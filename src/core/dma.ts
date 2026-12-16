/**
 * DMA controller, 0x1F801080-0x1F8010FF.
 *
 * Timing model: while a transfer runs the CPU is stalled. Each word adds the
 * channel's per-word cost (psx-spx "DMA Transfer Rates", kept exact with a
 * 1/256-cycle accumulator) to sched.now, but only while sched.now <
 * sched.next. When another event becomes due, the transfer schedules its own
 * "dma resume" event at the current time and returns, so the CPU loop exits,
 * the due events are dispatched, and the transfer continues in the resume
 * callback (which always moves at least one word, guaranteeing progress).
 * Since a resume event is pending at <= now for as long as a transfer is
 * runnable, the CPU cannot execute in between. Completion (CHCR bit 24 clear,
 * DICR flag, IRQ) happens at the exact cycle the last word ends.
 *
 * Device DREQ is treated as always ready, so sync mode 0 starts without the
 * start/trigger bit on every channel except OTC (ps1-tests dma/chopping runs
 * GPU sync-mode-0 transfers with bit 28 clear on hardware; otc-test shows OTC
 * needs it).
 *
 * Timings fitted to ps1-tests dma/chopping (GPU, 2048 words, hardware):
 *  - sync mode 0: 1.0625 clk/word (2196 clks incl. measurement overhead);
 *  - sync mode 1 (GPU): 1.125 clk/word plus ~10 clks between blocks
 *    (block size 1: 11.1 clks/block, 128: 154 clks/block);
 *  - chopping: after (1 << dmaWindow) words the CPU gets (1 << cpuWindow)
 *    clks plus ~6 clks of re-arbitration; the CPU window is limited to
 *    32 << dmaWindow clks (dmaWindow 1 word: cpuWindow 32/64/128 all give
 *    ~39 clks per word; 2 words: 64/128 both ~72 clks per 2 words).
 */
import type { Interrupts } from './irq';
import type { EventId, Scheduler } from './scheduler';
import { Irq, type DmaPort, type MmioDevice } from './types';

/** Cycles per 256 words, per channel (psx-spx). CDROM uses the 40 clk/word game setting. */
const COST256 = [0x110, 0x110, 0x110, 0x2800, 0x420, 0x1400, 0x110];

/** Sync mode 1: cycles per 256 words (GPU is slower than in sync mode 0, see above). */
const COST256_BLOCK = [0x110, 0x110, 0x120, 0x2800, 0x420, 0x1400, 0x110];

/** CPU cycles the bus is released between sync-mode-1 blocks. */
const BLOCK_GAP = 10;
/** Cycles added to the CPU window of a chopped transfer (bus re-arbitration). */
const CHOP_GAP = 6;
/**
 * Linked list: a node's header fetch holds the bus for 1 cycle, then the bus is
 * released for LIST_GAP (5/3) CPU cycles before the next node. Derived from two
 * hardware facts:
 *  - ps1-tests dma/chain-looping: an endless empty chain slows the CPU by a factor
 *    of 1.6 ((1 + 5/3) / (5/3)); with these values the test prints the exact
 *    hardware tick count.
 *  - The SCPH-1001 BIOS shell rewrites a primitive of the list being drawn ~3150
 *    cycles after starting DrawOTag (node 1024 of its ordering table); on hardware
 *    the DMA has already passed it. With 1.2 + 2 cycles per node the DMA arrived
 *    4 % too late and the BIOS hung in an endless chain; 1 + 5/3 arrives 13 % early.
 * The CPU can only yield between instructions, so the gap is kept as a time budget:
 * an instruction that overruns its gap is paid for by the following nodes.
 */
const LIST_GAP = 5 / 3;
/**
 * The CPU time owed for walked nodes is only handed over in slices of this many
 * cycles (i.e. after ~3000 nodes); shorter lists run in one piece with the CPU
 * halted. The per-node model above cannot be right at fine granularity: when its
 * scene changes, the BIOS shell rewrites node 1024 of the list being drawn only
 * ~1000 cycles after starting the transfer, and on hardware that never corrupts
 * the list, so a 1024-entry ordering table must be walked without the CPU running.
 * The slice size itself is not measured; only the 1.6 ratio is (dma/chain-looping).
 */
const LIST_MIN_YIELD = 5000;
/** How often a transfer waiting for the MDEC's request line re-checks it (cycles). */
const MDEC_DREQ_POLL = 256;
/** Bus cycles (x256) of a linked-list header fetch. */
const LIST_HEADER256 = 0x100;
/**
 * When a channel resumes after a gap, the CPU has usually overrun the gap end
 * by part of an instruction (it only yields between instructions). On the
 * real bus the DMA takes over as soon as the gap ends, overlapping that
 * instruction, so up to this many overrun cycles are credited to the DMA.
 * Without this the results jump in steps of the CPU's loop length.
 */
const MAX_CREDIT = 8;

export class Dma implements MmioDevice {
  private readonly madr = new Uint32Array(7);
  private readonly bcr = new Uint32Array(7);
  private readonly chcr = new Uint32Array(7);
  private dpcr = 0x07654321;
  private dicr = 0;
  private unk1 = 0x7ffac68b;
  private unk2 = 0x00fffff7;

  // Transfer state
  private readonly active = new Uint8Array(7);
  private readonly addr = new Uint32Array(7);
  /** Words left in the current burst / block / linked-list packet. */
  private readonly remain = new Uint32Array(7);
  private readonly blocks = new Uint32Array(7);
  private readonly blockSize = new Uint32Array(7);
  /** Linked list: address of the next header. */
  private readonly next = new Uint32Array(7);
  /** Linked list: true while the next word to read is a header. */
  private readonly atHeader = new Uint8Array(7);
  private readonly chop = new Uint32Array(7);
  private readonly wake = new Float64Array(7);
  /** Fractional cycle accumulator in 1/256 cycle units. */
  private frac = 0;
  /** Cycles of CPU overrun the DMA may still use without advancing time (see MAX_CREDIT). */
  private credit = 0;
  /** Channel is waiting for the end of a gap (block / node / chopping window). */
  private readonly inGap = new Uint8Array(7);
  private inRun = false;

  private readonly ram32: Uint32Array;
  private readonly ramMask: number;
  /** MDEC request lines, when the MDEC port provides them. */
  private mdecReq: { dmaInRequest(): boolean; dmaOutRequest(): boolean } | null = null;
  /** Total cycles DMA has held the bus (the CPU's write buffer cannot drain meanwhile). */
  held = 0;
  private readonly portOf: (DmaPort | null)[];
  /** Linked list: CPU cycles still owed to the CPU (negative: the CPU overran its gap). */
  private listBudget = 0;
  /** Time the bus was last released between list nodes, or -1. */
  private listYieldAt = -1;
  private readonly ev: EventId;

  constructor(
    private readonly sched: Scheduler,
    private readonly irq: Interrupts,
    ram: Uint8Array,
    ports: { gpu: DmaPort; cdrom: DmaPort; spu: DmaPort; mdec: DmaPort },
  ) {
    this.ram32 = new Uint32Array(ram.buffer, ram.byteOffset, ram.byteLength >>> 2);
    this.ramMask = (ram.byteLength - 1) & ~3;
    this.portOf = [ports.mdec, ports.mdec, ports.gpu, ports.cdrom, ports.spu, null, null];
    const m = ports.mdec as unknown as { dmaInRequest?: () => boolean; dmaOutRequest?: () => boolean };
    if (typeof m.dmaInRequest === 'function' && typeof m.dmaOutRequest === 'function') {
      this.mdecReq = m as { dmaInRequest(): boolean; dmaOutRequest(): boolean };
    }
    this.ev = sched.register('dma', () => {
      // Cancel first: recomputes sched.next so it no longer includes this event.
      this.sched.cancel(this.ev);
      this.run(true);
    });
  }

  reset(): void {
    this.madr.fill(0);
    this.bcr.fill(0);
    this.chcr.fill(0);
    this.chcr[6] = 2;
    this.dpcr = 0x07654321;
    this.dicr = 0;
    this.unk1 = 0x7ffac68b;
    this.unk2 = 0x00fffff7;
    this.active.fill(0);
    this.frac = 0;
    this.credit = 0;
    this.inGap.fill(0);
    this.inRun = false;
    this.sched.cancel(this.ev);
  }

  // ------------------------------------------------------------------- MMIO

  read(addr: number, size: number): number {
    const off = addr & 0x7f;
    let v: number;
    if (off < 0x70) {
      const ch = off >> 4;
      switch (off & 0xc) {
        case 0:
          v = this.madr[ch];
          break;
        case 4:
          v = this.bcr[ch];
          break;
        case 8:
          v = this.chcr[ch];
          break;
        default:
          v = 0;
      }
    } else {
      switch (off & 0xc) {
        case 0:
          v = this.dpcr;
          break;
        case 4:
          v = this.dicr;
          break;
        case 8:
          v = this.unk1;
          break;
        default:
          v = this.unk2;
      }
    }
    v >>>= (addr & 3) * 8;
    return size === 4 ? v >>> 0 : size === 2 ? v & 0xffff : v & 0xff;
  }

  write(addr: number, size: number, value: number): void {
    const off = addr & 0x7f;
    const sh = (addr & 3) * 8;
    const m = size === 4 ? 0xffffffff : ((size === 2 ? 0xffff : 0xff) << sh) >>> 0;
    const v = (value << sh) >>> 0;
    const merge = (old: number): number => ((old & ~m) | (v & m)) >>> 0;

    if (off < 0x70) {
      const ch = off >> 4;
      switch (off & 0xc) {
        case 0:
          this.madr[ch] = merge(this.madr[ch]) & 0xffffff;
          break;
        case 4:
          this.bcr[ch] = merge(this.bcr[ch]);
          break;
        case 8: {
          let c = merge(this.chcr[ch]);
          c = ch === 6 ? (c & 0x51000000) | 2 : c & 0x71770703;
          this.chcr[ch] = c;
          if (this.active[ch] && !(c & 0x01000000)) this.active[ch] = 0; // stopped by software
          this.tryStart(ch);
          break;
        }
      }
      return;
    }
    switch (off & 0xc) {
      case 0:
        this.dpcr = merge(this.dpcr);
        for (let ch = 0; ch < 7; ch++) this.tryStart(ch);
        break;
      case 4: {
        // Untouched bytes must not acknowledge flags.
        const full = ((this.dicr & 0x00ffffff & ~m) | (v & m)) >>> 0;
        const prev = this.dicr >>> 31;
        const flags = this.dicr & 0x7f000000 & ~full;
        this.dicr = (flags | (full & 0x00ff803f)) >>> 0;
        this.updateDicr(prev);
        break;
      }
      case 8:
        this.unk1 = merge(this.unk1);
        break;
      default:
        this.unk2 = merge(this.unk2);
    }
  }

  // --------------------------------------------------------------- internal

  /** Recompute DICR bit 31; raise Irq.DMA on its 0 -> 1 edge. `prev` is the bit before the change. */
  private updateDicr(prev: number): void {
    const d = this.dicr;
    const b31 = (d & 0x8000) !== 0 || ((d & 0x800000) !== 0 && ((d >>> 24) & (d >>> 16) & 0x7f) !== 0);
    this.dicr = ((d & 0x7fffffff) | (b31 ? 0x80000000 : 0)) >>> 0;
    if (b31 && !prev) this.irq.raise(Irq.DMA);
  }

  private tryStart(ch: number): void {
    if (this.active[ch]) return;
    let c = this.chcr[ch];
    if (!(c & 0x01000000)) return;
    if (!(this.dpcr & (8 << (ch * 4)))) return;
    const sync = (c >>> 9) & 3;
    if (ch === 6 && !(c & 0x10000000)) return; // OTC has no DREQ: needs the trigger bit
    c &= ~0x10000000;
    this.chcr[ch] = c >>> 0;

    this.addr[ch] = this.madr[ch] & 0xfffffc;
    if (sync === 1) {
      const bs = this.bcr[ch] & 0xffff || 0x10000;
      this.blockSize[ch] = bs;
      this.remain[ch] = bs;
      this.blocks[ch] = this.bcr[ch] >>> 16 || 0x10000;
    } else if (sync === 2) {
      this.atHeader[ch] = 1;
      this.remain[ch] = 0;
      this.listBudget = 0;
      this.listYieldAt = -1;
    } else {
      this.remain[ch] = this.bcr[ch] & 0xffff || 0x10000;
    }
    this.chop[ch] = 0;
    this.inGap[ch] = 0;
    this.wake[ch] = this.sched.now;
    this.active[ch] = 1;
    this.run(false);
  }

  /** Highest-priority runnable channel, or -1. */
  private pick(now: number): number {
    let best = -1;
    let bestP = 8;
    const dpcr = this.dpcr;
    for (let ch = 0; ch < 7; ch++) {
      if (!this.active[ch] || this.wake[ch] > now) continue;
      const p = (dpcr >>> (ch * 4)) & 7;
      if (p <= bestP) {
        bestP = p;
        best = ch;
      }
    }
    return best;
  }

  private run(force: boolean): void {
    if (this.inRun) return;
    this.inRun = true;
    const sched = this.sched;
    try {
      for (;;) {
        const ch = this.pick(sched.now);
        if (ch < 0) {
          let w = Infinity;
          for (let i = 0; i < 7; i++) if (this.active[i] && this.wake[i] < w) w = this.wake[i];
          if (w !== Infinity) sched.scheduleAt(this.ev, w);
          return;
        }
        if (!force && sched.now >= sched.next) {
          sched.scheduleAt(this.ev, sched.now);
          return;
        }
        force = false;
        if (this.inGap[ch]) {
          this.inGap[ch] = 0;
          const late = sched.now - this.wake[ch];
          this.credit = late < MAX_CREDIT ? late : MAX_CREDIT;
        }
        this.step(ch);
      }
    } finally {
      this.inRun = false;
    }
  }

  private charge(cost256: number): void {
    const f = this.frac + cost256;
    this.frac = f & 0xff;
    this.spend(f >>> 8);
  }

  /** Advance time by n bus cycles, using up overrun credit first. */
  private spend(n: number): void {
    const c = this.credit;
    if (c > 0) {
      if (c >= n) {
        this.credit = c - n;
        return;
      }
      this.credit = 0;
      n -= c;
    }
    this.sched.now += n;
    this.held += n;
  }

  /** Release the bus for `cycles` cycles before channel ch continues. */
  private gap(ch: number, cycles: number): void {
    this.credit = 0;
    this.wake[ch] = this.sched.now + cycles;
    this.inGap[ch] = 1;
  }

  /** Transfer one word on channel ch. */
  private step(ch: number): void {
    const ram = this.ram32;
    const mask = this.ramMask;
    const c = this.chcr[ch];

    if (ch === 6) {
      // OTC: reverse-linked ordering table clear.
      const a = this.addr[ch];
      const left = this.remain[ch];
      ram[(a & mask) >>> 2] = left === 1 ? 0x00ffffff : (a - 4) & 0x1ffffc;
      this.addr[ch] = (a - 4) & 0xfffffc;
      this.remain[ch] = left - 1;
      this.charge(COST256[ch]);
      if (left === 1) this.finish(ch);
      return;
    }

    const sync = (c >>> 9) & 3;
    const port = this.portOf[ch];

    if (sync === 2) {
      if (this.listYieldAt >= 0) {
        // Charge the CPU time actually used since the bus was released.
        const b = this.listBudget - (this.sched.now - this.listYieldAt);
        this.listBudget = b < -64 ? -64 : b;
        this.listYieldAt = -1;
      }
      const a = this.addr[ch];
      const wasHeader = this.atHeader[ch] !== 0;
      if (wasHeader) {
        const hdr = ram[(a & mask) >>> 2];
        const len = hdr >>> 24;
        this.next[ch] = hdr & 0xffffff;
        this.remain[ch] = len;
        this.addr[ch] = (a + 4) & 0xfffffc;
        this.atHeader[ch] = 0;
        // DREQ: the header (next pointer, length) is latched now; while the device cannot
        // take the node's data words the bus is released and the CPU keeps running
        // (it is NOT stalled by a busy GPU).
        if (len !== 0 && port !== null && port.dmaReadyAt !== undefined) {
          const t = port.dmaReadyAt(len > 16 ? 16 : len);
          if (t > this.sched.now) {
            this.charge(LIST_HEADER256);
            this.credit = 0;
            this.wake[ch] = t;
            return;
          }
        }
      } else {
        const w = ram[(a & mask) >>> 2];
        if (port) port.dmaWrite(w);
        this.addr[ch] = (a + 4) & 0xfffffc;
        this.remain[ch]--;
      }
      this.charge(wasHeader ? LIST_HEADER256 : COST256[ch]);
      if (!this.atHeader[ch] && this.remain[ch] === 0) {
        const nx = this.next[ch];
        this.madr[ch] = nx;
        if (nx & 0x800000) {
          this.finish(ch);
        } else {
          this.addr[ch] = nx & 0xfffffc;
          this.atHeader[ch] = 1;
          // Between nodes the controller holds the bus a little longer, then releases
          // it so the CPU runs (fitted to ps1-tests dma/chain-looping on hardware:
          // an endless empty chain slows the CPU by a factor of ~1.6, it does not stop it).
          this.credit = 0;
          this.listBudget += LIST_GAP;
          if (this.listBudget >= LIST_MIN_YIELD) {
            this.listYieldAt = this.sched.now;
            this.wake[ch] = this.sched.now + this.listBudget;
          }
        }
      }
      return;
    }

    if (ch <= 1 && sync === 1 && this.remain[ch] === this.blockSize[ch]) {
      // MDEC DREQ: a block only starts while the MDEC requests data-in (channel 0) or
      // has decoded data to hand out (channel 1). Otherwise the transfer stays pending
      // with the bus released; without this an over-long DMA1 would fill RAM with zeros.
      const m = this.mdecReq;
      if (m !== null && !(ch === 0 ? m.dmaInRequest() : m.dmaOutRequest())) {
        this.credit = 0;
        this.wake[ch] = this.sched.now + MDEC_DREQ_POLL;
        return;
      }
    }
    if (ch === 4 && sync === 1 && port !== null && port.dmaReadyAt !== undefined && this.remain[ch] === this.blockSize[ch]) {
      // SPU DREQ: the next block starts once the SPU's transfer FIFO has room for it.
      const t = port.dmaReadyAt(this.blockSize[ch] > 16 ? 16 : this.blockSize[ch]);
      if (t > this.sched.now) {
        this.credit = 0;
        this.wake[ch] = t;
        return;
      }
    }
    const a = this.addr[ch];
    const idx = (a & mask) >>> 2;
    if (c & 1) {
      const w = ram[idx];
      if (port) port.dmaWrite(w);
    } else {
      ram[idx] = port ? port.dmaRead() : 0xffffffff;
    }
    this.addr[ch] = (c & 2 ? a - 4 : a + 4) & 0xfffffc;
    const left = --this.remain[ch];
    this.charge(sync === 1 ? COST256_BLOCK[ch] : COST256[ch]);

    if (sync === 1) {
      if (left === 0) {
        const b = --this.blocks[ch];
        this.madr[ch] = this.addr[ch];
        this.bcr[ch] = ((this.bcr[ch] & 0xffff) | ((b & 0xffff) << 16)) >>> 0;
        if (b === 0) this.finish(ch);
        else {
          this.remain[ch] = this.blockSize[ch];
          // The bus is released between blocks (DREQ handshake).
          this.gap(ch, BLOCK_GAP);
        }
      }
      return;
    }

    // Sync mode 0 (and reserved mode 3): burst, optionally chopped.
    if (left === 0) {
      if (c & 0x100) this.madr[ch] = this.addr[ch];
      this.finish(ch);
    } else if (c & 0x100) {
      const dw = (c >>> 16) & 7;
      if (++this.chop[ch] >= 1 << dw) {
        this.chop[ch] = 0;
        this.madr[ch] = this.addr[ch];
        const cw = (c >>> 20) & 7;
        this.gap(ch, (1 << (cw < dw + 5 ? cw : dw + 5)) + CHOP_GAP);
      }
    }
  }

  private finish(ch: number): void {
    this.active[ch] = 0;
    this.credit = 0;
    this.chcr[ch] = (this.chcr[ch] & ~0x01000000) >>> 0;
    const prev = this.dicr >>> 31;
    if (this.dicr & (1 << (16 + ch))) this.dicr = (this.dicr | (1 << (24 + ch))) >>> 0;
    this.updateDicr(prev);
  }
}
