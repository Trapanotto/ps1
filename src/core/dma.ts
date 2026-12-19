/**
 * DMA controller, 0x1F801080-0x1F8010FF, and the bus arbitration between DMA and CPU.
 *
 * Bus ownership. A transfer is a sequence of units, each ending at a point where the
 * controller releases the bus: a linked-list node (sync mode 2), a block (sync mode 1), a
 * chopping DMA window (sync mode 0 with chopping), or the whole transfer (sync mode 0 without
 * chopping, OTC). While a unit runs the DMA owns the bus; the CPU keeps executing as long as
 * it needs no bus cycle (I-cache hits, scratchpad, GTE, registers, stores into a write buffer
 * with room). Its first bus access (RAM or I/O access, I-cache refill, uncached fetch, write
 * buffer drain) waits for the release point; there the CPU's pending bus work is done before the
 * next unit starts (the next unit starts at max(its own start, end of the CPU's bus work)).
 *
 * Implementation in the single-clock scheduler design:
 *  - A unit runs in real time: sched.now advances word by word with the transfer cost, devices
 *    see every word at its exact time, and events that come due inside the unit are dispatched
 *    as they come.
 *  - Units run when their start time comes up in the scheduler (event `dma`), or when the CPU
 *    starts a transfer. The CPU is then at its own time `cpuAt` (it stops at the first
 *    instruction boundary >= the unit start). If the unit ends after cpuAt, sched.now goes back
 *    to cpuAt and `holdUntil` = unit end: the CPU executes the part of the unit it could run
 *    from the cache, and the Bus moves any bus access before holdUntil to holdUntil. This is
 *    consistent because nothing the CPU does without the bus is visible to a device, and every
 *    event before holdUntil has already been dispatched (time never goes back for a device).
 *    The only side effect seen early is the interrupt line (an IRQ raised during the unit can
 *    be taken before its time, never before the CPU's next bus access sees the unit's results).
 *  - A unit starts at max(scheduled start, end of the CPU's bus work), so a CPU access in
 *    flight when the release ends, and writes still in the write buffer, are done first. If
 *    that work ends after the CPU's current time, the CPU may not queue more bus work before
 *    the unit: holdUntil = Infinity and the Bus runs the unit first (catchUp()).
 *
 * Unit costs (cycles per word, kept exact with a 1/256-cycle accumulator), fitted to ps1-tests
 * dma/chopping (GPU, 2048 words), gpu/bandwidth and dma/chain-looping (hardware):
 *  - sync mode 0: 17 clks per 16 words (DRAM hyper-page mode, psx-spx; 2196 clks incl.
 *    measurement overhead);
 *  - sync mode 1 (GPU): 1.09 clk/word plus 10 clks between blocks; a block only starts once
 *    the GPU FIFO has room for it (Gpu.dmaReadyAt). gpu/bandwidth: 400 x 2400 blocks of 16
 *    words in 12195 hblanks = 27.4 clks per block;
 *  - GPU -> RAM: +0.5 clk/word (GPU_READ_EXTRA256);
 *  - sync mode 1 (GPU), blocks longer than 16 words: +1 clk per further 16 words
 *    (GPU_BURST_EXTRA256, fitted);
 *  - chopping: after (1 << dmaWindow) words the bus is released for (1 << cpuWindow) clks
 *    plus CHOP_GAP clks of re-arbitration; the CPU window is limited to 32 << dmaWindow clks.
 *    This rule (2 fitted numbers: CHOP_GAP = 6 and the cap) puts 61 of the 64 hardware cells
 *    within 1 % (tools/dma-chop-exp.ts). The rest are +1 clk per window on hardware:
 *    dmaWindow 1 / cpuWindow 2 (+9.8 %), 2 / 1 (+11 %), 1 / 32 (+2.4 %). Their DMA period
 *    (words + cpuWindow + 6) is 9 or 39 clks; an abstract model of the test's CHCR polling loop
 *    (tools/dma-chop-sim2.ts) reproduces exactly these cells when the loop takes 10 clks from
 *    bus grant to its next read, a CPU read that waited for a window gets the bus 1 clk after
 *    the release, and a CPU request in the cycle the DMA wants the bus back goes first. Our
 *    CPU runs that loop in 8 clks (lw of a DMA register 3 + 5 instructions), and with 8 no
 *    arbitration rule produces the pattern, so it is left unmodelled. An extra latency of
 *    I/O loads is ruled out (tools/bus-iolat-exp.ts): as plain load cost it breaks
 *    cpu/access-time (DMAC_CTRL 3.1 clks), as a load-use interlock it changes ps1-tests timers
 *    "1000 cycles delay" from 1011 (= hardware) to 1013 and the sync-mode sample step from 123
 *    (= hardware) to 127; that same model also predicts +0.94 per window for dmaWindow 1 /
 *    cpuWindow 64 and 128, where hardware has +0.04. Not explained either: hardware dmaWindow 1
 *    with cpuWindow >= 64 is 0.9 clk per window shorter than with cpuWindow 32, although the
 *    capped windows are identical.
 *  - linked list: 1 clk per header and LIST_HOLD (below).
 *
 * Device DREQ is treated as always ready, so sync mode 0 starts without the start/trigger
 * bit on every channel except OTC (ps1-tests dma/chopping runs GPU sync-mode-0 transfers with
 * bit 28 clear on hardware; otc-test shows OTC needs it).
 */
import type { Interrupts } from './irq';
import type { EventId, Scheduler } from './scheduler';
import { Irq, type DmaPort, type MmioDevice } from './types';

/** Cycles per 256 words, per channel (psx-spx). CDROM uses the 40 clk/word game setting. */
const COST256 = [0x110, 0x110, 0x110, 0x2800, 0x420, 0x1400, 0x110];

/** Sync mode 1: cycles per 256 words (see the header). */
const COST256_BLOCK = [0x110, 0x110, 0x117, 0x2800, 0x420, 0x1400, 0x110];

/**
 * GPU -> RAM (VRAMtoCPU data) costs this much more per word (x256) than RAM -> GPU: ps1-tests
 * gpu/bandwidth reads 400 x 38400 words with sync mode 1 in 3575 hblanks (0.506 clk/word) more
 * than it writes them.
 */
const GPU_READ_EXTRA256 = 129;
/**
 * Sync mode 1, GPU: cycles (x256) added before every further 16 words of a block longer than
 * 16 words (one 16-word DMA burst fills the GPU FIFO; the next burst starts one cycle later).
 * Fitted, not derived: ps1-tests dma/chopping blockSize 17..64 grows by 1.13-1.15 clk per word
 * on hardware against 1.10 for blockSize <= 16 (least squares, tools/dma-m1fit.ts); with 1 cycle
 * per further burst the six block sizes that were more than 5 % fast (38, 46, 49, 53, 55, 61)
 * come within 5 %. gpu/bandwidth (16-word blocks) is unaffected.
 */
const GPU_BURST_EXTRA256 = 0x100;
/** CPU cycles the bus is released between sync-mode-1 blocks. */
const BLOCK_GAP = 10;
/** Cycles added to the CPU window of a chopped transfer (bus re-arbitration). */
const CHOP_GAP = 6;
/** How often a transfer waiting for the MDEC's request line re-checks it (cycles). */
const MDEC_DREQ_POLL = 256;
/** Bus cycles (x256) of a linked-list header fetch. */
const LIST_HEADER256 = 0x100;
/**
 * Linked list: once the controller has the bus it keeps it for this many cycles, walking as
 * many nodes as fit (a node with a packet can run longer), then releases it; if the CPU is
 * waiting it gets the bus then, otherwise the walk continues at once. Fitted to two hardware
 * facts:
 *  - ps1-tests dma/chain-looping: a cached loop with one load and one store per iteration
 *    (16 clks alone) needs both through the bus, i.e. two releases per iteration:
 *    12 + 2 x LIST_HOLD = 25.54 clks per iteration (hardware 25632 / 25640 ticks for 1000
 *    iterations incl. measurement overhead; 6.75 gives 25600, 6.8 gives 25696).
 *  - SCPH-1001 shell (tools/bus-bios.ts): about 6.8 empty ordering-table nodes go by per
 *    CPU bus request (each word of an I-cache refill is one request, see Cpu.refill), so the
 *    DMA passes node 1024 of the list the shell is drawing before the shell's code rewrites
 *    that node's packet. With one node per request (release after every node), or with one
 *    request per refill burst, the shell overtakes the list and it runs into address 0
 *    forever ("GPU timeout").
 */
const LIST_HOLD = 6.77;

/** The CPU side of the bus, as the arbiter sees it. */
export interface CpuBusSide {
  /** End of the CPU's bus work issued so far (last access, write-buffer drain). */
  busyUntil(): number;
}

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
  /** Start time of the channel's next unit. */
  private readonly wake = new Float64Array(7);
  /** Fractional cycle accumulator in 1/256 cycle units. */
  private frac = 0;
  private inRun = false;

  private readonly ram32: Uint32Array;
  private readonly ramMask: number;
  /** MDEC request lines, when the MDEC port provides them. */
  private mdecReq: { dmaInRequest(): boolean; dmaOutRequest(): boolean } | null = null;
  /** Total cycles DMA has held the bus (statistics / tools). */
  held = 0;
  /**
   * Bus ownership, read by the Bus on every CPU bus access. holdUntil: the CPU's bus access
   * before this time waits until it (end of the current unit plus the hand-over). reqAt: start
   * of the next unit (the DMA's bus request); a CPU access issued at or after it runs the unit
   * first (catchUp()). Infinity when no transfer is pending.
   */
  holdUntil = 0;
  reqAt = Infinity;
  private cpuBus: CpuBusSide | null = null;
  private readonly portOf: (DmaPort | null)[];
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
    this.ev = sched.register('dma', () => this.advance(false));
  }

  /** Called by the Bus: lets the arbiter see the CPU's pending bus work. */
  attachCpuBus(bus: CpuBusSide): void {
    this.cpuBus = bus;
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
    this.inRun = false;
    this.holdUntil = 0;
    this.reqAt = Infinity;
    this.sched.cancel(this.ev);
  }

  /**
   * The CPU needs the bus after the DMA requested it (sched.now >= reqAt): run the DMA's next
   * unit first. Afterwards holdUntil is the time the bus is free again.
   */
  catchUp(): void {
    if (!this.inRun) this.advance(true);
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
    } else {
      this.remain[ch] = this.bcr[ch] & 0xffff || 0x10000;
    }
    this.wake[ch] = this.sched.now;
    this.active[ch] = 1;
    this.advance(false);
  }

  /**
   * Channel whose unit comes next, or -1: the earliest start; among channels due by then
   * (also counting the CPU's bus work) the highest DPCR priority.
   */
  private pick(busy: number): number {
    let w = Infinity;
    for (let ch = 0; ch < 7; ch++) if (this.active[ch] && this.wake[ch] < w) w = this.wake[ch];
    if (w === Infinity) return -1;
    if (busy > w) w = busy;
    let best = -1;
    let bestP = 8;
    const dpcr = this.dpcr;
    for (let ch = 0; ch < 7; ch++) {
      if (!this.active[ch] || this.wake[ch] > w) continue;
      const p = (dpcr >>> (ch * 4)) & 7;
      if (p <= bestP) {
        bestP = p;
        best = ch;
      }
    }
    return best;
  }

  /**
   * Run every unit that starts before the CPU's current time (with `catchUp`, also the first
   * one after it), then give the CPU its time back (see the header).
   */
  private advance(catchUp: boolean): void {
    if (this.inRun) return;
    const sched = this.sched;
    const cpuAt = sched.now;
    this.inRun = true;
    sched.cancel(this.ev);
    let end = -1;
    this.reqAt = Infinity;
    try {
      for (let first = catchUp; ; first = false) {
        const busy = this.cpuBus !== null ? this.cpuBus.busyUntil() : 0;
        const ch = this.pick(busy);
        if (ch < 0) break;
        const w = this.wake[ch];
        const start = w > busy ? w : busy;
        if (start > cpuAt && !first) {
          // Not due yet. The DMA's request time is w (the CPU's bus work issued before it
          // still goes first).
          this.reqAt = w;
          sched.scheduleAt(this.ev, start);
          break;
        }
        this.timeTo(start);
        this.unit(ch);
        if (sched.now > start) end = sched.now; // a DREQ wait holds nothing
      }
    } finally {
      this.inRun = false;
    }
    sched.now = cpuAt;
    if (end >= 0) this.holdUntil = end;
  }

  /** Move sched.now to `t`; going forward, dispatch the events due on the way. */
  private timeTo(t: number): void {
    const sched = this.sched;
    while (sched.next < t && sched.now < t) {
      if (sched.next > sched.now) sched.now = sched.next;
      sched.dispatch();
    }
    sched.now = t;
  }

  private charge(cost256: number): void {
    const f = this.frac + cost256;
    this.frac = f & 0xff;
    const n = f >>> 8;
    if (n === 0) return;
    const sched = this.sched;
    sched.now += n;
    this.held += n;
    if (sched.now >= sched.next) sched.dispatch();
  }

  /** Run one unit of channel ch from sched.now: up to the controller's next bus release. */
  private unit(ch: number): void {
    const ram = this.ram32;
    const mask = this.ramMask;
    const c = this.chcr[ch];
    const sched = this.sched;

    if (ch === 6) {
      // OTC: reverse-linked ordering table clear, one burst.
      while (this.active[ch]) {
        const a = this.addr[ch];
        const left = this.remain[ch];
        ram[(a & mask) >>> 2] = left === 1 ? 0x00ffffff : (a - 4) & 0x1ffffc;
        this.addr[ch] = (a - 4) & 0xfffffc;
        this.remain[ch] = left - 1;
        this.charge(COST256[ch]);
        if (left === 1) this.finish(ch);
      }
      return;
    }

    const sync = (c >>> 9) & 3;
    const port = this.portOf[ch];

    if (sync === 2) {
      // Linked list: nodes until the bus has been held for LIST_HOLD cycles, then the bus is released.
      const t0 = sched.now;
      const end = t0 + LIST_HOLD;
      do this.node(ch, port);
      while (this.active[ch] && this.wake[ch] <= sched.now && sched.now + 1 <= end);
      if (this.active[ch] && this.wake[ch] <= sched.now && sched.now < end) {
        // The rest of the hold window: no further node fits, the bus stays with the DMA.
        this.timeTo(end);
        this.wake[ch] = end;
      }
      return;
    }
    this.blockOrBurst(ch, c, port);
  }

  /** One linked-list node (header + packet). Sets wake[ch] to the time the next node can start. */
  private node(ch: number, port: DmaPort | null): void {
    const ram = this.ram32;
    const mask = this.ramMask;
    const sched = this.sched;
    {
      if (this.atHeader[ch]) {
        const a = this.addr[ch];
        const hdr = ram[(a & mask) >>> 2];
        const len = hdr >>> 24;
        this.next[ch] = hdr & 0xffffff;
        this.remain[ch] = len;
        this.addr[ch] = (a + 4) & 0xfffffc;
        this.atHeader[ch] = 0;
        this.charge(LIST_HEADER256);
        // DREQ: the header (next pointer, length) is latched now; while the device cannot
        // take the node's data words the bus is released and the CPU keeps running.
        if (len !== 0 && port !== null && port.dmaReadyAt !== undefined) {
          const t = port.dmaReadyAt(len > 16 ? 16 : len);
          if (t > sched.now) {
            this.wake[ch] = t;
            return;
          }
        }
      }
      while (this.remain[ch] !== 0) {
        const a = this.addr[ch];
        const w = ram[(a & mask) >>> 2];
        if (port) port.dmaWrite(w);
        this.addr[ch] = (a + 4) & 0xfffffc;
        this.remain[ch]--;
        this.charge(COST256[ch]);
      }
      const nx = this.next[ch];
      this.madr[ch] = nx;
      if (nx & 0x800000) {
        this.finish(ch);
      } else {
        this.addr[ch] = nx & 0xfffffc;
        this.atHeader[ch] = 1;
        this.wake[ch] = sched.now;
      }
    }
  }

  /** One block (sync mode 1) or burst / chopping window (sync mode 0) of channel ch. */
  private blockOrBurst(ch: number, c: number, port: DmaPort | null): void {
    const sched = this.sched;
    const sync = (c >>> 9) & 3;
    if (sync === 1) {
      const bs = this.blockSize[ch];
      if (ch <= 1) {
        // MDEC DREQ: a block only starts while the MDEC requests data-in (channel 0) or
        // has decoded data to hand out (channel 1). Otherwise the transfer stays pending
        // with the bus released; without this an over-long DMA1 would fill RAM with zeros.
        const m = this.mdecReq;
        if (m !== null && !(ch === 0 ? m.dmaInRequest() : m.dmaOutRequest())) {
          this.wake[ch] = sched.now + MDEC_DREQ_POLL;
          return;
        }
      } else if ((ch === 4 || ch === 2) && port !== null && port.dmaReadyAt !== undefined) {
        // SPU / GPU DREQ: the next block starts once the device FIFO has room for it.
        const t = port.dmaReadyAt(bs > 16 ? 16 : bs);
        if (t > sched.now) {
          this.wake[ch] = t;
          return;
        }
      }
      const cost = COST256_BLOCK[ch] + (ch === 2 && !(c & 1) ? GPU_READ_EXTRA256 : 0);
      const burst = ch === 2 ? GPU_BURST_EXTRA256 : 0;
      for (let left = this.remain[ch], i = 0; left > 0; left--, i++) {
        // Every 16 words past the first 16 of a GPU block cost one more cycle (see GPU_BURST_EXTRA256).
        if (burst !== 0 && i >= 16 && (i & 15) === 0) this.charge(burst);
        this.word(ch, c, port);
        this.remain[ch] = left - 1;
        this.charge(cost);
      }
      const b = --this.blocks[ch];
      this.madr[ch] = this.addr[ch];
      this.bcr[ch] = ((this.bcr[ch] & 0xffff) | ((b & 0xffff) << 16)) >>> 0;
      if (b === 0) this.finish(ch);
      else {
        this.remain[ch] = bs;
        // The bus is released between blocks (DREQ handshake).
        this.wake[ch] = sched.now + BLOCK_GAP;
      }
      return;
    }

    // Sync mode 0 (and reserved mode 3): burst, optionally chopped.
    const cost = COST256[ch] + (ch === 2 && !(c & 1) ? GPU_READ_EXTRA256 : 0);
    const chop = (c & 0x100) !== 0;
    const dw = (c >>> 16) & 7;
    let n = chop ? 1 << dw : this.remain[ch];
    if (n > this.remain[ch]) n = this.remain[ch];
    for (; n > 0; n--) {
      this.word(ch, c, port);
      this.remain[ch]--;
      this.charge(cost);
    }
    if (this.remain[ch] === 0) {
      if (chop) this.madr[ch] = this.addr[ch];
      this.finish(ch);
    } else {
      this.madr[ch] = this.addr[ch];
      const cw = (c >>> 20) & 7;
      this.wake[ch] = sched.now + (1 << (cw < dw + 5 ? cw : dw + 5)) + CHOP_GAP;
    }
  }

  /** Move one word of a block / burst transfer. */
  private word(ch: number, c: number, port: DmaPort | null): void {
    const a = this.addr[ch];
    const idx = (a & this.ramMask) >>> 2;
    if (c & 1) {
      const w = this.ram32[idx];
      if (port) port.dmaWrite(w);
    } else {
      this.ram32[idx] = port ? port.dmaRead() : 0xffffffff;
    }
    this.addr[ch] = (c & 2 ? a - 4 : a + 4) & 0xfffffc;
  }

  private finish(ch: number): void {
    this.active[ch] = 0;
    this.chcr[ch] = (this.chcr[ch] & ~0x01000000) >>> 0;
    const prev = this.dicr >>> 31;
    if (this.dicr & (1 << (16 + ch))) this.dicr = (this.dicr | (1 << (24 + ch))) >>> 0;
    this.updateDicr(prev);
  }
}
