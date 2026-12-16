/**
 * System bus: virtual -> physical translation, RAM / scratchpad / BIOS, I/O
 * dispatch and per-region access timing.
 *
 * The CPU is the only bus master that goes through this class (DMA talks to RAM
 * directly). Every read adds its latency to `sched.now` *before* the device is
 * accessed, so lazily-synchronised devices see the exact access time.
 *
 * Bus errors do not throw: the access sets `err = true` and returns 0; the CPU
 * checks and clears the flag after each access and raises IBE/DBE.
 *
 * Timing model (fitted to the ps1-tests cpu/access-time hardware log, which
 * measures the total cycles of one load instruction):
 *  - Main RAM data read: 5 cycles total (RAM_READ_CYCLES = 4 extra).
 *  - Scratchpad and cache control: 1 cycle total (no extra).
 *  - Internal I/O (memory control, SIO, IRQ, DMA, timers, GPU, MDEC): 3 cycles
 *    total (IO_READ_CYCLES = 2 extra).
 *  - BIOS / EXP1 / EXP2 / EXP3 / SPU / CD-ROM: from the delay/size registers
 *    and COM_DELAY. The nocash formula does not reproduce the measurements;
 *    this fit reproduces all six regions at their BIOS settings:
 *        first = read_delay + 4
 *        seq   = read_delay + 2 (+ COM0 if bit 8) (+ COM2 if bit 10)
 *        (COM3 minimums of bit 11 as in nocash)
 *    8-bit bus: byte = first, half = first + seq, word = first + 3*seq;
 *    16-bit bus: byte = half = first, word = first + seq.
 *  - LWL/LWR/SWL/SWR access only the bytes they need (timing and I/O).
 *  - Stores go into the write buffer and cost the CPU nothing by themselves.
 *    Each RAM write keeps RAM busy for RAM_WRITE_CYCLES; it has left the
 *    buffer WB_HANDOFF_CYCLES after it starts. A RAM load waits for RAM to be
 *    free; any other non-scratchpad load (I/O, BIOS, EXP) waits until the
 *    buffer is empty; scratchpad and KSEG2 loads never wait. Instruction
 *    fetches do not wait. A full buffer (4 entries) is not modelled.
 *
 * I/O data path (from the cpu/io-access-bitwidth hardware log):
 *  - SB/SH put the whole register on the data bus. Internal 32-bit-bus
 *    devices (memory control, RAM_SIZE, IRQ, DMA, timers, GPU, MDEC) latch it
 *    all: a word-aligned SB/SH is a full word write (unaligned sub-word
 *    writes, not covered by the log, keep byte-enable merging); every read
 *    reads the whole word.
 *  - IRQ and timer registers drive only the low 16 data lines; the upper half
 *    of a 32-bit read is whatever was last on the bus.
 *  - SIO registers at +8..+F are 16-bit: a write only reaches the addressed one.
 *  - SPU is a 16-bit device; CD-ROM is an 8-bit device whose 16/32-bit accesses
 *    repeat the byte access at the same address.
 *  - EXP3 (nothing connected): reads return the bus keeper's last value; the
 *    upper byte floats high after one cycle.
 *  - Instruction fetch from I/O works for mapped registers; a fetch from an
 *    unmapped I/O hole or the scratchpad is a bus error.
 */
import type { Scheduler } from './scheduler';
import type { MmioDevice } from './types';

export interface BusDevices {
  ram: Uint8Array;
  bios: Uint8Array;
  irq: MmioDevice;
  timers: MmioDevice;
  gpu: MmioDevice;
  cdrom: MmioDevice;
  spu: MmioDevice;
  mdec: MmioDevice;
  sio: MmioDevice;
  dma: MmioDevice;
}

/** Segment masks indexed by vaddr >>> 29 (KUSEG x4, KSEG0, KSEG1, KSEG2 x2). */
const SEG = new Int32Array([-1, -1, -1, -1, 0x1fffffff, 0x1fffffff, -1, -1]);

export const RAM_READ_CYCLES = 4;
/**
 * Bus cycles one buffered RAM write takes. Fitted to ps1-tests dma/chain-looping:
 * its loop (lw, nop, addu, addiu, sw, bne, nop) takes 16 cycles per iteration on
 * hardware, i.e. the lw waits for the previous iteration's sw to leave the buffer.
 */
export const RAM_WRITE_CYCLES = 8;
/**
 * Cycles after a buffered RAM write starts until it has left the write buffer
 * (RAM itself stays busy for RAM_WRITE_CYCLES). Non-RAM reads wait for the
 * buffer to be empty. Fitted to the ps1-tests timers histogram loop (I/O read
 * right after a store, see header).
 */
export const WB_HANDOFF_CYCLES = 4;
export const IO_READ_CYCLES = 2;
/** Uncached instruction fetch from RAM: total ~4 cycles per instruction (Mednafen measurement), i.e. 3 extra. */
export const RAM_FETCH_CYCLES = 3;

// Timing region indices (each has 3 entries: byte, half, word).
const R_EXP1 = 0;
const R_EXP3 = 1;
const R_BIOS = 2;
const R_SPU = 3;
const R_CDROM = 4;
const R_EXP2 = 5;

const MEMCTRL_RESET = [
  0x1f000000, // 1F801000 Expansion 1 base
  0x1f802000, // 1F801004 Expansion 2 base
  0x0013243f, // 1F801008 Expansion 1 delay/size
  0x00003022, // 1F80100C Expansion 3 delay/size
  0x0013243f, // 1F801010 BIOS ROM delay/size
  0x200931e1, // 1F801014 SPU delay/size
  0x00020843, // 1F801018 CD-ROM delay/size
  0x00070777, // 1F80101C Expansion 2 delay/size
  0x00031125, // 1F801020 COM_DELAY
];

const SIZE_IDX = [0, 0, 1, 1, 2];
const SIZE_MASK = [0, 0xff, 0xffff, 0, 0xffffffff];

/** True when an instruction can be fetched from I/O offset `off` (0x1F801000 + off). */
function ioFetchable(off: number): boolean {
  if (off >= 0xc00) return true; // SPU
  if (off >= 0x800) return off < 0x804 || (off >= 0x810 && off < 0x818) || (off >= 0x820 && off < 0x828);
  if (off >= 0x80) return off < 0x130; // DMA, timers 0-2
  if (off >= 0x40) return off < 0x64 || (off >= 0x70 && off < 0x78);
  return off < 0x24;
}

export class Bus {
  readonly ram: Uint8Array;
  readonly ram16: Uint16Array;
  readonly ram32: Int32Array;
  readonly bios: Uint8Array;
  readonly bios16: Uint16Array;
  readonly bios32: Int32Array;
  readonly scratch = new Uint8Array(1024);
  readonly scratch16 = new Uint16Array(this.scratch.buffer);
  readonly scratch32 = new Int32Array(this.scratch.buffer);

  /** Set by an access that caused a bus error; the CPU clears it. */
  err = false;
  /** Cache control register 0xFFFE0130 (BIU/cache config). Bit 11 = I-cache enable. */
  cacheCtrl = 0;
  /** Memory control registers 0x1F801000-0x1F801020. */
  readonly memCtrl = new Uint32Array(9);
  ramSize = 0x00000b88;
  /** Last value written to the POST register 0x1F802041. */
  post = 0;

  /** Read latency per region/size (extra cycles). */
  readonly regionCost = new Int32Array(18);

  /** Last word on the internal I/O data bus (upper half of 16-bit register reads). */
  private ioLatch = 0;
  /** Bus keeper of the (unconnected) expansion 3 region, 16 bits. */
  private exp3Latch = 0xffff;
  // SIO1 (serial port) stub registers: nothing is connected.
  private sio1Mode = 0;
  private sio1Ctrl = 0;
  private sio1Baud = 0;

  private readonly sched: Scheduler;
  private readonly irq: MmioDevice;
  private readonly timers: MmioDevice;
  private readonly gpu: MmioDevice;
  private readonly cdrom: MmioDevice;
  private readonly spu: MmioDevice;
  private readonly mdec: MmioDevice;
  private readonly sio: MmioDevice;
  private readonly dma: MmioDevice;

  constructor(sched: Scheduler, d: BusDevices) {
    this.sched = sched;
    this.ram = d.ram;
    this.ram16 = new Uint16Array(d.ram.buffer, d.ram.byteOffset, d.ram.length >> 1);
    this.ram32 = new Int32Array(d.ram.buffer, d.ram.byteOffset, d.ram.length >> 2);
    this.bios = d.bios;
    this.bios16 = new Uint16Array(d.bios.buffer, d.bios.byteOffset, d.bios.length >> 1);
    this.bios32 = new Int32Array(d.bios.buffer, d.bios.byteOffset, d.bios.length >> 2);
    this.irq = d.irq;
    this.timers = d.timers;
    this.gpu = d.gpu;
    this.cdrom = d.cdrom;
    this.spu = d.spu;
    this.mdec = d.mdec;
    this.sio = d.sio;
    this.dma = d.dma;
    const held = (d.dma as unknown as { held?: number }).held;
    this.dmaHold = typeof held === 'number' ? (d.dma as unknown as { held: number }) : null;
    this.reset();
  }

  reset(): void {
    for (let i = 0; i < 9; i++) this.memCtrl[i] = MEMCTRL_RESET[i];
    this.recomputeTiming();
    this.cacheCtrl = 0;
    this.wbUntil = 0;
    this.wbHeld = this.dmaHold ? this.dmaHold.held : 0;
    this.ramSize = 0x00000b88;
    this.post = 0;
    this.err = false;
    this.ioLatch = 0;
    this.exp3Latch = 0xffff;
    this.sio1Mode = this.sio1Ctrl = this.sio1Baud = 0;
    this.scratch.fill(0);
  }

  // ---------------------------------------------------------------- CPU reads

  /** 32-bit read at a (word aligned) virtual address. Returns a signed int32. */
  read32(a: number): number {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramReadTime();
      return this.ram32[(p & 0x1fffff) >>> 2];
    }
    return this.slowRead(p, 4, a) | 0;
  }

  /** 16-bit read, returns unsigned. */
  read16(a: number): number {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramReadTime();
      return this.ram16[(p & 0x1fffff) >>> 1];
    }
    return this.slowRead(p, 2, a);
  }

  /** 8-bit read, returns unsigned. */
  read8(a: number): number {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramReadTime();
      return this.ram[p & 0x1fffff];
    }
    return this.slowRead(p, 1, a);
  }

  /**
   * LWL/LWR read of the word at aligned virtual address `a`, of which only the
   * `n` bytes starting at byte `lo` are used: only those bytes are accessed.
   * Returns the word (signed int32) with the used bytes in their lanes.
   */
  readPartial(a: number, lo: number, n: number): number {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramReadTime();
      return this.ram32[(p & 0x1fffff) >>> 2];
    }
    if (n === 1) return this.slowRead(p + lo, 1, a) << (lo << 3);
    if (n === 2 && (lo & 1) === 0) return this.slowRead(p + lo, 2, a) << (lo << 3);
    return this.slowRead(p, 4, a) | 0;
  }

  // ------------------------------------------------------------ write buffer

  /** Time until which the bus is busy draining the CPU's write buffer. */
  private wbUntil = 0;

  /** DMA bus-hold total (see Dma.held) at the last write-buffer update. */
  private wbHeld = 0;
  private dmaHold: { held: number } | null = null;

  /** The write buffer cannot drain while DMA owns the bus: push its end time back. */
  private wbSync(): void {
    const d = this.dmaHold;
    if (d === null) return;
    const h = d.held;
    const delta = h - this.wbHeld;
    if (delta !== 0) {
      this.wbHeld = h;
      if (this.wbUntil > this.sched.now - delta) this.wbUntil += delta;
    }
  }

  /**
   * RAM read: waits for the write buffer to drain (a load cannot overtake pending
   * stores), then costs RAM_READ_CYCLES.
   */
  private ramReadTime(): void {
    const sched = this.sched;
    this.wbSync();
    if (this.wbUntil > sched.now) sched.now = this.wbUntil;
    sched.now += RAM_READ_CYCLES;
  }

  /** Non-RAM read: waits until the write buffer is empty (reads cannot overtake queued writes). */
  private wbWaitEmpty(): void {
    this.wbSync();
    const t = this.wbUntil - (RAM_WRITE_CYCLES - WB_HANDOFF_CYCLES);
    if (t > this.sched.now) this.sched.now = t;
  }

  /**
   * RAM write: goes into the 4-entry write buffer and is written in the background,
   * RAM_WRITE_CYCLES per entry. The CPU only stalls when the buffer is full.
   */
  private ramWriteTime(): void {
    const sched = this.sched;
    this.wbSync();
    const now = sched.now;
    const until = (this.wbUntil > now ? this.wbUntil : now) + RAM_WRITE_CYCLES;
    this.wbUntil = until;
    if (until - now > 4 * RAM_WRITE_CYCLES) sched.now = until - 4 * RAM_WRITE_CYCLES;
  }

  // --------------------------------------------------------------- CPU writes
  // write8/write16 may receive the whole register: SB/SH drive all data lines.

  write32(a: number, v: number): void {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramWriteTime();
      this.ram32[(p & 0x1fffff) >>> 2] = v;
      return;
    }
    this.slowWrite(p, 4, v >>> 0, a);
  }

  write16(a: number, v: number): void {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramWriteTime();
      this.ram16[(p & 0x1fffff) >>> 1] = v;
      return;
    }
    this.slowWrite(p, 2, v >>> 0, a);
  }

  write8(a: number, v: number): void {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramWriteTime();
      this.ram[p & 0x1fffff] = v;
      return;
    }
    this.slowWrite(p, 1, v >>> 0, a);
  }

  /**
   * SWL/SWR write to the word at aligned virtual address `a`: only the `n`
   * bytes of `v` starting at byte `lo` (already in their lanes) are written.
   */
  writePartial(a: number, lo: number, n: number, v: number): void {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) {
      this.ramWriteTime();
      const b = p & 0x1fffff;
      for (let i = lo; i < lo + n; i++) this.ram[b + i] = v >>> (i << 3);
      return;
    }
    if (n === 4) this.slowWrite(p, 4, v >>> 0, a);
    else if (n === 1) this.slowWrite(p + lo, 1, (v >>> (lo << 3)) & 0xff, a);
    else if (n === 2 && (lo & 1) === 0) this.slowWrite(p + lo, 2, (v >>> (lo << 3)) & 0xffff, a);
    else if (lo === 0) {
      this.slowWrite(p, 2, v & 0xffff, a);
      if (!this.err) this.slowWrite(p + 2, 1, (v >>> 16) & 0xff, a);
    } else {
      this.slowWrite(p + 1, 1, (v >>> 8) & 0xff, a);
      if (!this.err) this.slowWrite(p + 2, 2, v >>> 16, a);
    }
  }

  // ------------------------------------------------------- side-effect free

  /** Word read without timing or I/O side effects (memories only, else 0). */
  peek32(a: number): number {
    const p = (a & SEG[a >>> 29]) >>> 0;
    if (p < 0x00800000) return this.ram32[(p & 0x1fffff) >>> 2];
    if (p >= 0x1fc00000 && p < 0x1fc80000) return this.bios32[(p & 0x7ffff) >>> 2];
    if (p >= 0x1f800000 && p < 0x1f800400) return this.scratch32[(p & 0x3ff) >>> 2];
    return 0;
  }

  // ------------------------------------------------------ instruction fetch

  /**
   * Instruction word at physical address `p`. No timing, except for I/O
   * fetches which go through the I/O read path (and its latency). Sets `err`
   * for regions that cannot supply instructions (scratchpad, I/O holes, unmapped).
   */
  fetchWord(p: number): number {
    if (p < 0x00800000) return this.ram32[(p & 0x1fffff) >>> 2];
    if (p >= 0x1fc00000 && p < 0x1fc80000) return this.bios32[(p & 0x7ffff) >>> 2];
    if (p >= 0x1f000000 && p < 0x1f800000) return -1; // EXP1 open bus
    if (p >= 0x1fa00000 && p < 0x1fc00000) return -1; // EXP3 open bus
    if (p >= 0x1f801000 && p < 0x1f802000 && ioFetchable(p & 0xffc)) return this.ioRead(p, 4) | 0;
    this.err = true;
    return 0;
  }

  /** Extra cycles for one uncached instruction word fetch from physical `p` (I/O: charged by fetchWord). */
  fetchCost(p: number): number {
    if (p < 0x00800000) return RAM_FETCH_CYCLES;
    if (p >= 0x1fc00000 && p < 0x1fc80000) return this.regionCost[R_BIOS * 3 + 2];
    if (p >= 0x1f000000 && p < 0x1f800000) return this.regionCost[R_EXP1 * 3 + 2];
    if (p >= 0x1fa00000 && p < 0x1fc00000) return this.regionCost[R_EXP3 * 3 + 2];
    return 0;
  }

  // ---------------------------------------------------------------- slow path

  private slowRead(p: number, size: number, a: number): number {
    const sched = this.sched;
    if (p >= 0x1f800000 && p < 0x1f800400) {
      if (a >>> 29 === 5) {
        // Scratchpad is not reachable through KSEG1.
        this.err = true;
        return 0;
      }
      const o = p & 0x3ff;
      return size === 4 ? this.scratch32[o >>> 2] >>> 0 : size === 2 ? this.scratch16[o >>> 1] : this.scratch[o];
    }
    if (p >= 0xfffe0000) {
      // KSEG2 cache control area (inside the CPU: no bus cycle).
      return p === 0xfffe0130 ? this.cacheCtrl >>> 0 : 0;
    }
    this.wbWaitEmpty();
    if (p >= 0x1f801000 && p < 0x1f802000) return this.ioRead(p, size);
    const si = SIZE_IDX[size];
    if (p >= 0x1fc00000 && p < 0x1fc80000) {
      sched.now += this.regionCost[R_BIOS * 3 + si];
      const o = p & 0x7ffff;
      return size === 4 ? this.bios32[o >>> 2] >>> 0 : size === 2 ? this.bios16[o >>> 1] : this.bios[o];
    }
    if (p >= 0x1f000000 && p < 0x1f800000) {
      // Expansion 1 (parallel port): nothing connected, open bus reads all ones.
      sched.now += this.regionCost[R_EXP1 * 3 + si];
      return SIZE_MASK[size];
    }
    if (p >= 0x1f802000 && p < 0x1f804000) {
      sched.now += this.regionCost[R_EXP2 * 3 + si];
      return SIZE_MASK[size];
    }
    if (p >= 0x1fa00000 && p < 0x1fc00000) {
      sched.now += this.regionCost[R_EXP3 * 3 + si];
      return this.exp3Read(p, size);
    }
    this.err = true;
    return 0;
  }

  private slowWrite(p: number, size: number, v: number, a: number): void {
    if (p >= 0x1f800000 && p < 0x1f800400) {
      if (a >>> 29 === 5) {
        this.err = true;
        return;
      }
      const o = p & 0x3ff;
      if (size === 4) this.scratch32[o >>> 2] = v;
      else if (size === 2) this.scratch16[o >>> 1] = v;
      else this.scratch[o] = v;
      return;
    }
    if (p >= 0x1f801000 && p < 0x1f802000) {
      this.ioWrite(p, size, v);
      return;
    }
    if (p >= 0x1fc00000 && p < 0x1fc80000) return; // ROM
    if (p >= 0x1f000000 && p < 0x1f800000) return; // EXP1
    if (p >= 0x1f802000 && p < 0x1f804000) {
      if (p === 0x1f802041) this.post = v & 0xff; // POST (7-segment display)
      return;
    }
    if (p >= 0x1fa00000 && p < 0x1fc00000) {
      // EXP3: nothing connected, the 16-bit bus keeper holds the last value.
      this.exp3Latch = size === 4 ? v >>> 16 : v & 0xffff;
      return;
    }
    if (p >= 0xfffe0000) {
      if (p === 0xfffe0130) this.cacheCtrl = v >>> 0;
      return;
    }
    this.err = true;
  }

  private exp3Read(p: number, size: number): number {
    const l = this.exp3Latch;
    // After one bus cycle the undriven upper byte has floated high.
    this.exp3Latch = 0xff00 | (l & 0xff);
    if (size === 4) return ((this.exp3Latch << 16) | l) >>> 0;
    if (size === 2) return l;
    return (l >>> ((p & 1) << 3)) & 0xff;
  }

  /** Low 16 bits from a 16-bit register, upper half from the bus latch. */
  private half(v: number): number {
    return ((v & 0xffff) | (this.ioLatch & 0xffff0000)) >>> 0;
  }

  private ioRead(p: number, size: number): number {
    const off = p & 0xfff;
    const sched = this.sched;
    if (off >= 0xc00) {
      sched.now += this.regionCost[R_SPU * 3 + SIZE_IDX[size]];
      return this.spu.read(p, size);
    }
    let w: number;
    if (off >= 0x800) {
      if (off < 0x804) {
        sched.now += this.regionCost[R_CDROM * 3 + SIZE_IDX[size]];
        if (size === 1) return this.cdrom.read(p, 1);
        // 8-bit device: a wider access repeats the byte access at the same address.
        let v = 0;
        for (let i = 0; i < size; i++) v |= (this.cdrom.read(p, 1) & 0xff) << (i << 3);
        return v >>> 0;
      }
      sched.now += IO_READ_CYCLES;
      if (off >= 0x810 && off < 0x818) w = this.gpu.read(p & ~3, 4);
      else if (off >= 0x820 && off < 0x828) w = this.mdec.read(p & ~3, 4);
      else return 0;
    } else {
      sched.now += IO_READ_CYCLES;
      if (off >= 0x100) {
        if (off >= 0x130) return 0;
        w = this.half(this.timers.read(p & ~3, 4));
      } else if (off >= 0x80) w = this.dma.read(p & ~3, 4);
      else if (off >= 0x70) {
        if (off >= 0x78) return 0;
        w = this.half(this.irq.read(p & ~3, 4));
      } else if (off >= 0x60) {
        if (off >= 0x64) return 0;
        w = this.ramSize;
      } else if (off >= 0x50) return this.sio1Read(p, size);
      else if (off >= 0x40) return this.sio.read(p, size);
      else if (off < 0x24) w = this.memCtrl[off >>> 2];
      else return 0;
    }
    this.ioLatch = w;
    return size === 4 ? w >>> 0 : (w >>> ((p & 3) << 3)) & SIZE_MASK[size];
  }

  /** `v` is the whole register for 8/16-bit stores (see header). */
  private ioWrite(p: number, size: number, v: number): void {
    const off = p & 0xfff;
    if (off >= 0xc00) {
      // SPU: 16-bit device.
      if (size === 4) this.spu.write(p, 4, v >>> 0);
      else if (size === 2 || (p & 1) === 0) this.spu.write(p & ~1, 2, v & 0xffff);
      else this.spu.write(p, 1, v & 0xff);
      return;
    }
    if (off >= 0x800 && off < 0x804) {
      // CD-ROM: 8-bit device, a wider write is a sequence of byte writes to the same address.
      for (let i = 0; i < size; i++) this.cdrom.write(p, 1, (v >>> (i << 3)) & 0xff);
      return;
    }
    if (off >= 0x40 && off < 0x50) {
      if (off < 0x48) this.sio.write(p, size, size === 4 ? v >>> 0 : v & SIZE_MASK[size]);
      else if (size === 1 && (p & 1) !== 0) this.sio.write(p, 1, v & 0xff);
      else this.sio.write(p & ~1, 2, v & 0xffff); // 16-bit registers
      return;
    }
    if (off >= 0x50 && off < 0x60) {
      this.sio1Write(p, v);
      return;
    }
    // Internal 32-bit bus devices. A word-aligned SB/SH writes the whole
    // register (hardware log). Unaligned sub-word writes are not covered by
    // the log and keep byte-enable semantics (devices merge the bytes).
    let w: number;
    let sz: number;
    if (size === 4 || (p & 3) === 0) {
      w = v >>> 0;
      sz = 4;
      this.ioLatch = w;
    } else {
      w = v & SIZE_MASK[size];
      sz = size;
      this.ioLatch = (w << ((p & 3) << 3)) >>> 0;
    }
    if (off >= 0x800) {
      if (off >= 0x810 && off < 0x818) this.gpu.write(p, sz, w);
      else if (off >= 0x820 && off < 0x828) this.mdec.write(p, sz, w);
      return;
    }
    if (off >= 0x100) {
      if (off < 0x130) this.timers.write(p, sz, w);
      return;
    }
    if (off >= 0x80) return this.dma.write(p, sz, w);
    if (off >= 0x70) {
      if (off < 0x78) this.irq.write(p, sz, w);
      return;
    }
    if (off >= 0x60) {
      if (off < 0x64) this.ramSize = this.mergeSubWord(this.ramSize, p, sz, w);
      return;
    }
    if (off < 0x24) {
      const i = off >>> 2;
      let r = this.mergeSubWord(this.memCtrl[i], p, sz, w);
      if (i < 2) r = (r & 0x00ffffff) | 0x1f000000;
      else if (i < 8) r &= 0xaf1fffff;
      this.memCtrl[i] = r >>> 0;
      this.recomputeTiming();
    }
  }

  private mergeSubWord(reg: number, p: number, size: number, v: number): number {
    if (size === 4) return v >>> 0;
    const sh = (p & 3) << 3;
    const m = SIZE_MASK[size] << sh;
    return ((reg & ~m) | ((v << sh) & m)) >>> 0;
  }

  private sio1Read(p: number, size: number): number {
    // SIO1 (serial port) stub: nothing connected. STAT reports TX ready / TX idle.
    const g = p & 0xc;
    let w: number;
    if (g === 0) return SIZE_MASK[size]; // RX data: empty FIFO reads open bus
    else if (g === 4) w = 0x00000005;
    else if (g === 8) w = this.sio1Mode | (this.sio1Ctrl << 16);
    else w = this.sio1Baud << 16;
    return size === 4 ? w >>> 0 : (w >>> ((p & 3) << 3)) & SIZE_MASK[size];
  }

  private sio1Write(p: number, v: number): void {
    const r = p & 0xe;
    if (r === 8) this.sio1Mode = v & 0xff;
    else if (r === 0xa) {
      if (v & 0x40) {
        // Reset: clears the control and mode registers.
        this.sio1Ctrl = 0;
        this.sio1Mode = 0;
      } else this.sio1Ctrl = v & 0xffef; // bit 4 (acknowledge) is write-only
    } else if (r === 0xe) this.sio1Baud = v & 0xffff;
  }

  /** Recompute per-region access latencies from the delay/size + COM_DELAY registers (fit, see header). */
  private recomputeTiming(): void {
    const com = this.memCtrl[8];
    const com0 = com & 0xf;
    const com2 = (com >>> 8) & 0xf;
    const com3 = (com >>> 12) & 0xf;
    // memCtrl index for each timing region: EXP1=2, EXP3=3, BIOS=4, SPU=5, CDROM=6, EXP2=7
    for (let r = 0; r < 6; r++) {
      const d = this.memCtrl[r + 2];
      const access = (d >>> 4) & 0xf;
      let first = access + 4;
      let seq = access + 2;
      if (d & 0x100) seq += com0;
      if (d & 0x400) seq += com2;
      if (d & 0x800) {
        if (first < com3 + 6) first = com3 + 6;
        if (seq < com3 + 2) seq = com3 + 2;
      }
      const bus16 = (d & 0x1000) !== 0;
      const b = first;
      const h = bus16 ? first : first + seq;
      const w = bus16 ? first + seq : first + 3 * seq;
      this.regionCost[r * 3] = b - 1;
      this.regionCost[r * 3 + 1] = h - 1;
      this.regionCost[r * 3 + 2] = w - 1;
    }
  }
}
