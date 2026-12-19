/**
 * PlayStation GPU: GP0/GP1 command processing, software rasterizer and
 * cycle-exact video timing (hblank / vblank events).
 */
import type { Scheduler, EventId } from '../scheduler';
import type { Interrupts } from '../irq';
import { Irq } from '../types';
import type { DisplayFrame, DmaPort, MmioDevice, VideoTimingSink } from '../types';

export const VRAM_W = 1024;
export const VRAM_H = 512;

const NTSC_CPL = 3413;
const NTSC_LINES = 263;
const PAL_CPL = 3406;
const PAL_LINES = 314;

/** Dither offsets, indexed [(y & 3) * 4 + (x & 3)]. */
const DITHER = new Int32Array([-4, 0, -3, 1, 2, -2, 3, -1, -3, 1, -4, 0, 3, -1, 2, -2]);

const HRES = [256, 320, 512, 640];
const HDIV = [10, 8, 5, 4];

const MODE_CMD = 0;
const MODE_VRAM_WRITE = 1;
const MODE_POLYLINE = 2;

/** CPU->VRAM data: FIFO words and CPU cycles per word the GPU takes out of it (see dmaWrite). */
const VRAM_FIFO_SIZE = 16;
const VRAM_FIFO_DRAIN = 1.25;

/** VRAM rectangle of a CPU-written fill (before it was drawn), so that a fill the hardware loses or aborts can be undone. */
interface FillRec {
  x: number;
  y: number;
  w: number;
  h: number;
  data: Uint16Array;
  /** CPU cycle at which the fill starts and ends executing, and its cost per row. */
  start: number;
  end: number;
  rowC: number;
}


function sx11(v: number): number {
  return (v << 21) >> 21;
}

export class Gpu implements MmioDevice, DmaPort {
  /** Called at the start of vertical blank. */
  onVblank: (() => void) | null = null;
  isPal = false;
  readonly vram = new Uint16Array(VRAM_W * VRAM_H);
  private readonly vram8 = new Uint8Array(this.vram.buffer);

  // ---- draw state ----
  private e1 = 0; // draw mode (GP0 E1) bits 0..13
  private texBaseX = 0;
  private texBaseY = 0;
  private semiMode = 0;
  private texDepth = 0;
  private ditherEnable = false;
  private flipX = false;
  private flipY = false;
  private e2 = 0;
  private e3 = 0;
  private e4 = 0;
  private e5 = 0;
  private twAndU = 0xff;
  private twOrU = 0;
  private twAndV = 0xff;
  private twOrV = 0;
  private clipX1 = 0;
  private clipY1 = 0;
  private clipX2 = 0;
  private clipY2 = 0;
  private offX = 0;
  private offY = 0;
  private maskSet = false;
  private maskCheck = false;
  private maskOr = 0;
  private texDisableAllowed = false;
  private texDisable = false;

  // per-primitive
  private ditherNow = false;
  private clutAttr = 0;
  private clutKey = -1;
  private clutCount = 0;
  private readonly clutCache = new Uint16Array(256);
  /**
   * Texture cache: 256 entries of 8 bytes (4 VRAM halfwords). Tag = VRAM halfword index of the entry
   * (-1 = invalid). Flushed only by GP0(01h): VRAM writes behind it are not seen (Amidog psxtest_gpu BLOCK).
   */
  private readonly texTag = new Int32Array(256).fill(-1);
  private readonly texData = new Uint16Array(1024);
  /** Texture page (E1 bits 0-4) and cache layout (0x20: 8/15 bit textures) the texture cache holds (-1 = none). */
  private texCachePage = -1;

  // ---- GPUSTAT / display state ----
  private irqFlag = false;
  private dmaDir = 0;
  private displayDisabled = true;
  private dispX = 0;
  private dispY = 0;
  private hx1Reg = 0x200;
  private hx2Reg = 0xc00;
  private vy1Reg = 0x10;
  private vy2Reg = 0x100;
  private hresSel = 0;
  private hres368 = false;
  private vres480 = false;
  private depth24 = false;
  private interlace = false;
  private reverse = false;
  private gpuReadLatch = 0;

  // ---- GP0 command FIFO ----
  private mode = MODE_CMD;
  private readonly buf = new Uint32Array(16);
  private bufPos = 0;
  private bufNeed = 0;
  private readonly lenTable = new Uint8Array(256);

  // CPU->VRAM
  private wX = 0;
  private wY = 0;
  private wW = 0;
  private wCol = 0;
  private wRow = 0;
  private wRemain = 0;
  // VRAM->CPU
  private rdActive = false;
  private rdX = 0;
  private rdY = 0;
  private rdW = 0;
  private rdCol = 0;
  private rdRow = 0;
  private rdRemain = 0;
  /** First word of the current VRAM->CPU transfer, the GPUREAD value before it, and its length in pixels. */
  private rdFirst = 0;
  private rdPrev = 0;
  private rdTotal = 0;
  /** GP0 words written while a VRAM->CPU transfer is active; they run once its last word has been read. */
  private readonly rdQueue = new Uint32Array(16);
  private rdQueued = 0;

  // polyline state
  private plGouraud = false;
  private plSemi = false;
  private plHaveColor = false;
  private plX = 0;
  private plY = 0;
  private plCol = 0;
  private plPrevCol = 0;
  private plStale = 0;

  // vertex scratch (up to 4 vertices)
  private readonly px = new Int32Array(4);
  private readonly py = new Int32Array(4);
  private readonly pu = new Int32Array(4);
  private readonly pv = new Int32Array(4);
  private readonly pr = new Int32Array(4);
  private readonly pg = new Int32Array(4);
  private readonly pb = new Int32Array(4);
  private readonly edge = new Int32Array(12);
  private readonly edgeBias = new Int32Array(3);
  private readonly copyLine = new Uint16Array(1024);
  private primTextured = false;
  /** Parity of the lines the current command skips (see updateIlSkip), -1 = none. */
  private ilSkip = -1;
  private primGouraud = false;
  private primSemi = false;
  private primRaw = false;
  private flatR = 0;
  private flatG = 0;
  private flatB = 0;

  // ---- command timing ----
  /** CPU cycle at which the GPU finishes everything queued so far. */
  private busyUntil = 0;
  /** Start times (CPU cycles) and word counts of commands still waiting in the 16-word FIFO. */
  private readonly fifoStart = new Float64Array(32);
  private readonly fifoWords = new Int32Array(32);
  private readonly fifoDur = new Float64Array(32);
  private readonly fifoRec: (FillRec | null)[] = new Array(32).fill(null);
  /** 1: a command that draws and cannot be undone (see pushOutTail). */
  private readonly fifoDraw = new Uint8Array(32);
  private fifoHead = 0;
  private fifoCount = 0;
  /** True while a word written by the CPU (not DMA) is processed. */
  private cpuPath = false;
  private curCmd = 0;
  private curRec: FillRec | null = null;
  /** The last fill that has started executing. */
  private runRec: FillRec | null = null;
  /** FIFO level (words) of DMA-fed CPU->VRAM data at time vramFifoAt (see dmaWrite). */
  private vramFifo = 0;
  private vramFifoAt = 0;
  private pixAcc = 0;
  private rowAcc = 0;
  private extraTicks = 0;

  // ---- video timing ----
  private readonly evId: EventId;
  private cpl = NTSC_CPL;
  private lines = NTSC_LINES;
  private frameLen = NTSC_CPL * NTSC_LINES;
  private originCpu = 0;
  private frameStartV = 0;
  private nextPos = 0;
  private hbl = false;
  private vbl = false;
  private field = 0;
  private hx1 = 0;
  private hx2 = 0;
  private vy1 = 0;
  private vy2 = 0;
  private dotDiv = 10;
  /** GPUSTAT bit 31 reads 0 before this time (GP1(00h) clears it until the next scanline). */
  private lineLsbFrom = 0;

  constructor(
    private readonly sched: Scheduler,
    private readonly irq: Interrupts,
    private readonly timers: VideoTimingSink,
  ) {
    this.evId = sched.register('gpu-video', () => this.advance());
    // Timer accesses first catch up with the video edges due by then.
    if (timers.bindVideoSync) timers.bindVideoSync(() => this.advance());
    this.buildLenTable();
    this.reset();
  }

  private buildLenTable(): void {
    const t = this.lenTable;
    t.fill(1);
    t[0x02] = 3;
    for (let c = 0x20; c < 0x40; c++) {
      const nv = c & 8 ? 4 : 3;
      const tex = c & 4 ? 1 : 0;
      const gou = c & 0x10 ? nv - 1 : 0;
      t[c] = 1 + nv + nv * tex + gou;
    }
    for (let c = 0x40; c < 0x60; c++) t[c] = c & 0x10 ? 4 : 3;
    for (let c = 0x60; c < 0x80; c++) {
      const size = (c >> 3) & 3;
      t[c] = 2 + (c & 4 ? 1 : 0) + (size === 0 ? 1 : 0);
    }
    for (let c = 0x80; c < 0xa0; c++) t[c] = 4;
    for (let c = 0xa0; c < 0xe0; c++) t[c] = 3;
  }

  // =====================================================================
  // Reset
  // =====================================================================

  reset(): void {
    this.vram.fill(0);
    this.gp1Reset();
    this.isPal = false;
    this.cpl = NTSC_CPL;
    this.lines = NTSC_LINES;
    this.frameLen = this.cpl * this.lines;
    this.originCpu = this.sched.now;
    this.frameStartV = 0;
    this.field = 0;
    this.updateRanges();
    this.hbl = 0 < this.hx1 || 0 >= this.hx2;
    this.vbl = 0 < this.vy1 || 0 >= this.vy2;
    this.timers.hblank(this.hbl);
    this.timers.vblank(this.vbl);
    this.nextPos = this.computeNext(0);
    this.sched.scheduleAt(this.evId, this.eventTime(this.nextPos));
    this.dotDiv = this.currentDivider();
    this.timers.setDotClockDivider(this.dotDiv);
  }

  /** GP1(00h). Does not clear VRAM or touch the raster position. */
  private gp1Reset(): void {
    this.mode = MODE_CMD;
    this.bufPos = 0;
    this.rdActive = false;
    this.rdQueued = 0;
    this.irqFlag = false;
    this.dmaDir = 0;
    this.displayDisabled = true;
    this.dispX = 0;
    this.dispY = 0;
    this.hx1Reg = 0x200;
    this.hx2Reg = 0xc00;
    this.vy1Reg = 0x10;
    this.vy2Reg = 0x100;
    this.hresSel = 0;
    this.hres368 = false;
    this.vres480 = false;
    this.depth24 = false;
    this.interlace = false;
    this.reverse = false;
    this.texDisableAllowed = false;
    this.texDisable = false;
    this.gpuReadLatch = 0;
    this.setE1(0);
    this.setE2(0);
    this.setE3(0);
    this.setE4(0);
    this.setE5(0);
    this.maskSet = this.maskCheck = false;
    this.maskOr = 0;
    this.clutKey = -1; // the CLUT is reloaded by the next textured primitive (Amidog psxtest_gpu TAG)
    this.plStale = 0;
  }

  // =====================================================================
  // MMIO / DMA
  // =====================================================================

  read(addr: number, size: number): number {
    if ((addr & 4) !== 0) this.advance(); // GPUSTAT bits 13/31 follow the raster
    const v = (addr & 4) === 0 ? this.gpuRead() : this.gpuStat();
    if (size === 4) return v >>> 0;
    const sh = (addr & 3) * 8;
    return size === 2 ? (v >>> sh) & 0xffff : (v >>> sh) & 0xff;
  }

  write(addr: number, _size: number, value: number): void {
    if ((addr & 4) === 0) {
      this.cpuPath = true;
      this.gp0(value >>> 0);
      this.cpuPath = false;
    } else this.gp1(value >>> 0);
  }

  dmaRead(): number {
    return this.gpuRead();
  }

  dmaWrite(value: number): void {
    if (this.mode === MODE_VRAM_WRITE) {
      // CPU->VRAM image data goes through the FIFO, which the GPU empties at VRAM_FIFO_DRAIN
      // cycles per word. DMA writes do not wait for room (sync mode 0 ignores DREQ, sync
      // mode 1 only checks it per block): a word arriving at a full FIFO is lost, so the
      // transfer never completes and GPUSTAT.26 stays 0 (ps1-tests dma/chopping: bursts of
      // >= 128 words report "GPU busy", bursts of <= 64 words do not).
      const now = this.sched.now;
      let lvl = this.vramFifo - (now - this.vramFifoAt) / VRAM_FIFO_DRAIN;
      if (lvl < 0) lvl = 0;
      this.vramFifoAt = now;
      if (lvl + 1 > VRAM_FIFO_SIZE) {
        this.vramFifo = lvl;
        return;
      }
      this.vramFifo = lvl + 1;
    }
    this.gp0(value >>> 0);
  }

  /** DREQ: earliest time the 16-word command FIFO has room for `words` more words. */
  dmaReadyAt(words: number): number {
    const now = this.sched.now;
    // Image data: DREQ is GPUSTAT.28, always set while image data is expected; a full FIFO loses words (see dmaWrite).
    if (this.mode === MODE_VRAM_WRITE) return now;
    if (this.mode !== MODE_CMD) return now; // parameters of a running command
    let queued = 0;
    let t = now;
    const starts = this.fifoStart;
    const sizes = this.fifoWords;
    for (let i = 0, h = this.fifoHead; i < this.fifoCount; i++, h = (h + 1) & 31) {
      if (starts[h] > now) queued += sizes[h];
    }
    for (let i = 0, h = this.fifoHead; i < this.fifoCount && queued + words > 16; i++, h = (h + 1) & 31) {
      if (starts[h] > now) {
        queued -= sizes[h];
        t = starts[h];
      }
    }
    return t;
  }

  private gpuRead(): number {
    if (this.rdActive) {
      const vram = this.vram;
      const lo = vram[(((this.rdY + this.rdRow) & 511) << 10) | ((this.rdX + this.rdCol) & 1023)];
      const first = this.rdRemain === this.rdTotal;
      const last = this.rdRemain === 1;
      this.stepRead();
      // The odd last pixel of a transfer is paired with the VRAM pixel right after it in its row.
      const hi = last
        ? vram[(((this.rdY + this.rdRow - 1) & 511) << 10) | ((this.rdX + this.rdW) & 1023)]
        : vram[(((this.rdY + this.rdRow) & 511) << 10) | ((this.rdX + this.rdCol) & 1023)];
      if (!last) this.stepRead();
      const w = ((hi << 16) | lo) >>> 0;
      if (first) this.rdFirst = w;
      if (this.rdRemain <= 0) {
        this.rdActive = false;
        // Amidog test_fifo_read: after the last word GPUREAD returns the first word of a multi-word
        // transfer, and keeps the value it had before a one-word transfer.
        this.gpuReadLatch = this.rdTotal > 2 ? this.rdFirst : this.rdPrev;
        this.drainRdQueue();
      } else this.gpuReadLatch = w;
      return w;
    }
    return this.gpuReadLatch;
  }

  private drainRdQueue(): void {
    const q = this.rdQueue;
    let i = 0;
    while (i < this.rdQueued && !this.rdActive) this.gp0(q[i++]);
    // A queued VRAM->CPU command that started again: the words behind it wait for its end.
    let n = 0;
    for (; i < this.rdQueued; i++) q[n++] = q[i];
    this.rdQueued = n;
  }

  private stepRead(): void {
    this.rdRemain--;
    if (++this.rdCol >= this.rdW) {
      this.rdCol = 0;
      this.rdRow++;
    }
  }

  /** Full GPUSTAT. */
  gpuStat(): number {
    let s = this.e1 & 0x7ff;
    if (this.maskSet) s |= 1 << 11;
    if (this.maskCheck) s |= 1 << 12;
    const il480 = this.interlace && this.vres480;
    // bit 13: interlace field (1 when interlace is off)
    if (!this.interlace || this.field === 1) s |= 1 << 13;
    if (this.reverse) s |= 1 << 14;
    if (this.texDisable) s |= 1 << 15;
    if (this.hres368) s |= 1 << 16;
    s |= this.hresSel << 17;
    if (this.vres480) s |= 1 << 19;
    if (this.isPal) s |= 1 << 20;
    if (this.depth24) s |= 1 << 21;
    if (this.interlace) s |= 1 << 22;
    if (this.displayDisabled) s |= 1 << 23;
    if (this.irqFlag) s |= 1 << 24;
    const idle = this.sched.now >= this.busyUntil;
    // bit 28 (ready for a DMA block) is also 0 while a command executes: PSn00bSDK DrawSync polls it,
    // and gpu/bandwidth then shows 400 x (draw time + loop) per line; with it set the draws
    // overlapped the CPU loop through the FIFO and "(semi)" lines diverged by up to 70 hblanks
    // from the identical non-semi ones (hardware: 0-1).
    // A command that is still missing words (or an open poly-line) is not ready for the next command either
    // (Amidog psxtest_gpu POLYLINE: bits 26 and 28 read 0 after the first word of a poly-line).
    // Bit 28 stays set while only the parameters of a not yet started command are missing (psxtest_gpu MOVE:
    // 1 after the 1st..3rd word of GP0(80h)); an open poly-line is executing, so it reads 0.
    // A line command counts as executing from its first word (psxtest_gpu POLYLINE: 0 after GP0(48h)).
    const cmdIdle = this.mode === MODE_CMD && idle && !(this.bufPos > 0 && this.buf[0] >>> 29 === 2);
    const readyRecv = this.mode === MODE_VRAM_WRITE || cmdIdle;
    const readyCmd = cmdIdle && this.bufPos === 0;
    const readyRead = this.rdActive && idle;
    if (readyCmd) s |= 1 << 26;
    if (readyRead) s |= 1 << 27;
    if (readyRecv) s |= 1 << 28;
    s |= this.dmaDir << 29;
    // bit 25: DMA data request
    let req = false;
    switch (this.dmaDir) {
      case 1:
        req = true;
        break;
      case 2:
        req = readyRecv;
        break;
      case 3:
        req = readyRead;
        break;
    }
    if (req) s |= 1 << 25;
    // bit 31: odd/even line (0 during vblank)
    if (!this.vbl) {
      if (il480) {
        if (this.field === 1) s |= 0x80000000;
      } else if (this.sched.now >= this.lineLsbFrom) {
        const line = Math.floor(this.currentPos() / this.cpl);
        if (line & 1) s |= 0x80000000;
      }
    }
    return s >>> 0;
  }

  // =====================================================================
  // GP1
  // =====================================================================

  private gp1(w: number): void {
    const cmd = w >>> 24;
    const p = w & 0xffffff;
    switch (cmd & 0x3f) {
      case 0x00:
        this.abortQueued();
        this.gp1Reset();
        this.isPal = false;
        this.applyMode();
        this.updateRanges();
        this.resync();
        this.clearLineLsb();
        break;
      case 0x01:
        this.mode = MODE_CMD;
        this.bufPos = 0;
        this.rdActive = false;
        this.rdQueued = 0;
        this.abortQueued();
        this.fifoCount = 0;
        this.plStale = 0; // see polylineWord (Amidog psxtest_gpu INTERLACE)
        break;
      case 0x02:
        this.irqFlag = false;
        break;
      case 0x03:
        this.displayDisabled = (p & 1) !== 0;
        break;
      case 0x04:
        this.dmaDir = p & 3;
        break;
      case 0x05:
        this.dispX = p & 0x3ff;
        this.dispY = (p >> 10) & 0x1ff;
        break;
      case 0x06:
        this.hx1Reg = p & 0xfff;
        this.hx2Reg = (p >> 12) & 0xfff;
        this.updateRanges();
        this.resync();
        break;
      case 0x07:
        this.vy1Reg = p & 0x3ff;
        this.vy2Reg = (p >> 10) & 0x3ff;
        this.updateRanges();
        this.resync();
        break;
      case 0x08: {
        this.hresSel = p & 3;
        this.vres480 = (p & 4) !== 0;
        const pal = (p & 8) !== 0;
        this.depth24 = (p & 0x10) !== 0;
        this.interlace = (p & 0x20) !== 0;
        this.hres368 = (p & 0x40) !== 0;
        this.reverse = (p & 0x80) !== 0;
        this.isPal = pal;
        this.applyMode();
        break;
      }
      case 0x09:
        this.texDisableAllowed = (p & 1) !== 0;
        break;
      case 0x10: {
        // The info word only replaces the bits it has (20 bits for E2..E4, 22 for E5); the rest of the
        // GPUREAD latch stays. Types 7/8 and every unused index (bit 3 set: no mirror of 0..7) give 0.
        const lat = this.gpuReadLatch;
        switch (p & 15) {
          case 2:
            this.gpuReadLatch = ((lat & 0xfff00000) | this.e2) >>> 0;
            break;
          case 3:
            this.gpuReadLatch = ((lat & 0xfff00000) | this.e3) >>> 0;
            break;
          case 4:
            this.gpuReadLatch = ((lat & 0xfff00000) | this.e4) >>> 0;
            break;
          case 5:
            this.gpuReadLatch = ((lat & 0xffc00000) | this.e5) >>> 0;
            break;
          case 7:
            this.gpuReadLatch = 2;
            break;
          default:
            this.gpuReadLatch = 0;
            break;
        }
        break;
      }
      default:
        break;
    }
  }

  private currentDivider(): number {
    return this.hres368 ? 7 : HDIV[this.hresSel];
  }

  /** Apply PAL/NTSC and resolution changes to timing. */
  private applyMode(): void {
    this.advance();
    const cpl = this.isPal ? PAL_CPL : NTSC_CPL;
    const lines = this.isPal ? PAL_LINES : NTSC_LINES;
    if (cpl !== this.cpl || lines !== this.lines) {
      const nowV = Math.floor(((this.sched.now - this.originCpu) * 11) / 7 + 1e-6);
      let pos = nowV - this.frameStartV;
      if (pos < 0) pos = 0;
      let line = Math.floor(pos / this.cpl);
      let r = pos - line * this.cpl;
      if (line >= lines) line = lines - 1;
      if (r >= cpl) r = cpl - 1;
      this.cpl = cpl;
      this.lines = lines;
      this.frameLen = cpl * lines;
      this.frameStartV = nowV - (line * cpl + r);
      this.updateRanges();
      this.resync();
    }
    const d = this.currentDivider();
    if (d !== this.dotDiv) {
      this.dotDiv = d;
      this.timers.setDotClockDivider(d);
    }
  }

  // =====================================================================
  // Video timing
  // =====================================================================

  private updateRanges(): void {
    const cpl = this.cpl;
    this.hx1 = Math.min(this.hx1Reg, cpl);
    this.hx2 = Math.min(this.hx2Reg, cpl);
    this.vy1 = Math.min(this.vy1Reg, this.lines);
    this.vy2 = Math.min(this.vy2Reg, this.lines);
  }

  private eventTime(pos: number): number {
    return this.originCpu + ((this.frameStartV + pos) * 7) / 11;
  }

  /** Current raster position (video cycles since frame start). */
  private currentPos(): number {
    const v = Math.floor(((this.sched.now - this.originCpu) * 11) / 7 + 1e-6);
    const p = v - this.frameStartV;
    return p < 0 ? 0 : p >= this.frameLen ? this.frameLen - 1 : p;
  }

  /** Recompute hblank/vblank state at pos (CPU time t), firing transitions. */
  private updateStates(p: number, t: number): void {
    const cpl = this.cpl;
    const line = Math.floor(p / cpl);
    const r = p - line * cpl;
    const h = r < this.hx1 || r >= this.hx2;
    const v = line < this.vy1 || line >= this.vy2;
    if (h !== this.hbl) {
      this.hbl = h;
      this.timers.hblank(h, t);
    }
    if (v !== this.vbl) {
      this.vbl = v;
      this.timers.vblank(v, t);
      if (v) {
        this.irq.raise(Irq.VBLANK);
        if (this.onVblank) this.onVblank();
      }
    }
  }

  /** Earliest state-change candidate strictly after p (<= frameLen). */
  private computeNext(p: number): number {
    const cpl = this.cpl;
    let best = this.frameLen;
    const line = Math.floor(p / cpl);
    const base = line * cpl;
    const x1 = this.hx1;
    const x2 = this.hx2;
    if (x1 < x2) {
      let c = base + x1;
      if (c > p && c < best) best = c;
      c = base + x2;
      if (c > p && c < best) best = c;
      c = base + cpl + x1;
      if (c < best) best = c;
    }
    let c = this.vy1 * cpl;
    if (c > p && c < best) best = c;
    c = this.vy2 * cpl;
    if (c > p && c < best) best = c;
    return best;
  }

  /**
   * Process all video events that are due and schedule the next one. Each
   * transition reaches the timers with its exact time (the event itself is
   * dispatched after the instruction that crossed it).
   */
  private advance(): void {
    const now = this.sched.now;
    for (;;) {
      const t = this.eventTime(this.nextPos);
      if (t > now) {
        if (this.sched.timeOf(this.evId) !== t) this.sched.scheduleAt(this.evId, t);
        return;
      }
      let p = this.nextPos;
      if (p >= this.frameLen) {
        this.frameStartV += this.frameLen;
        p -= this.frameLen;
        this.field ^= 1;
      }
      this.updateStates(p, t);
      this.nextPos = this.computeNext(p);
    }
  }

  /**
   * GP1(00h) makes GPUSTAT exactly 14802000h (psx-spx; ps1-tests
   * io-access-bitwidth reads it right after the reset): the odd-line bit is
   * clear until the next scanline starts.
   */
  private clearLineLsb(): void {
    const p = this.currentPos();
    this.lineLsbFrom = Math.ceil(this.eventTime((Math.floor(p / this.cpl) + 1) * this.cpl));
  }

  /** Re-derive state and the next event after a timing register change. */
  private resync(): void {
    this.advance();
    const p = this.currentPos();
    this.updateStates(p, this.sched.now);
    this.nextPos = this.computeNext(p);
    this.sched.scheduleAt(this.evId, this.eventTime(this.nextPos));
  }

  // =====================================================================
  // GP0
  // =====================================================================

  private gp0(w: number): void {
    if (this.rdActive) {
      // Amidog psxtest_gpu FIFO/FULL: a fill sent while read data is pending does not change that data;
      // it runs afterwards (a second read shows it).
      if (this.rdQueued < 16) this.rdQueue[this.rdQueued++] = w;
      return;
    }
    if (this.mode === MODE_VRAM_WRITE) {
      this.writeVramWord(w);
      return;
    }
    if (this.mode === MODE_POLYLINE) {
      this.polylineWord(w);
      return;
    }
    const buf = this.buf;
    if (this.bufPos === 0) {
      const cmd = w >>> 24;
      const need = this.lenTable[cmd];
      if (need === 1) {
        buf[0] = w;
        this.execute();
        return;
      }
      this.bufNeed = need;
    }
    buf[this.bufPos++] = w;
    if (this.bufPos >= this.bufNeed) {
      this.bufPos = 0;
      this.execute();
    }
  }

  private execute(): void {
    const cmd = this.buf[0] >>> 24;
    this.pixAcc = 0;
    this.rowAcc = 0;
    this.extraTicks = 0;
    this.curCmd = cmd;
    this.curRec = cmd === 0x02 && this.cpuPath ? this.snapFill() : null;
    this.updateIlSkip();
    this.executeInner();
    this.submit(this.lenTable[cmd], this.commandTicks(cmd));
  }

  /** GPU clock ticks (53.69 MHz) a command keeps the GPU busy; fitted to ps1-tests gpu/bandwidth. */
  private commandTicks(cmd: number): number {
    if (cmd < 0x20) return this.extraTicks;
    if (cmd >= 0xa0) return 0;
    if (cmd >= 0x80) return this.extraTicks;
    if (cmd >= 0x40 && cmd < 0x60) return 46 + this.pixAcc * ((cmd & 2) !== 0 ? 1.4 : 1);
    // Per pixel: flat 0.8225 (polygon) / 0.811 (rectangle), +0.43 semi-transparent (untextured) or
    // mask-checked, + texture fetch. Per span: 4.09 (polygon, from the 1/4 and 1/2 off-screen quads,
    // whose clipped rows cost nothing) / 7.8 (rectangle). All 320x240, gpu/bandwidth (GPUSTAT.28 serialises
    // the 400 draws, so each line is 400 x the command time plus a constant).
    const poly = cmd < 0x60;
    let rate = poly ? 0.8226 : 0.8114;
    if (((cmd & 2) !== 0 && (cmd & 4) === 0) || this.maskCheck) rate += poly ? 0.4354 : 0.4278;
    if ((cmd & 4) !== 0) rate += this.texDepth === 2 ? (poly ? 3.5823 : 1.7) : this.texDepth === 1 ? 1.2 : 0.8372;
    return 46 + this.rowAcc * (poly ? 4.09 : 7.8) + this.pixAcc * rate;
  }

  /**
   * Queue a command of `words` FIFO words that keeps the GPU busy for `ticks`. The CPU is stalled
   * while the 16-word command FIFO is full.
   */
  private submit(words: number, ticks: number): void {
    const cmd = this.curCmd;
    const rec = this.curRec;
    this.curRec = null;
    const cpu = this.cpuPath;
    const sched = this.sched;
    let now = sched.now;
    if (ticks <= 0) {
      if (!cpu || (cmd >= 0xa0 && cmd < 0xe0)) return;
      // A state word (or NOP) written by the CPU: it only takes a FIFO slot when it has to wait behind a
      // running or queued command; a NOP in front of the queue is discarded.
      this.popStarted(now);
      if (this.fifoCount === 0 && (cmd === 0 || (cmd >= 3 && cmd < 0x1f) || this.busyUntil <= now)) return;
    } else this.popStarted(now);
    for (;;) {
      // The command the GPU front end is holding (a fill or state word waiting for the running command) is not
      // part of the 16 words of the FIFO.
      const ex = cpu && this.fifoCount > 0 && this.simpleEntry(this.fifoHead);
      let queued = 0;
      for (let i = ex ? 1 : 0, h = (this.fifoHead + i) & 31; i < this.fifoCount; i++, h = (h + 1) & 31) queued += this.fifoWords[h];
      if (queued + words <= 16 || this.fifoCount === 0) break;
      // Amidog psxtest_gpu FIFO/OVERFLOW: words written to a full FIFO push out the oldest ones.
      if (ex && this.fifoCount > 1 && this.simpleEntry((this.fifoHead + 1) & 31)) {
        this.dropEntry((this.fifoHead + 1) & 31);
        continue;
      }
      const t = this.fifoStart[this.fifoHead];
      if (t > now) now = t;
      this.fifoRec[this.fifoHead] = null;
      this.fifoHead = (this.fifoHead + 1) & 31;
      this.fifoCount--;
    }
    if (now > sched.now) sched.now = now;
    const start = this.busyUntil > now ? this.busyUntil : now;
    const dur = (ticks * 7) / 11;
    this.busyUntil = start + dur;
    if (rec) {
      rec.start = start;
      rec.end = start + dur;
      rec.rowC = rec.h > 0 ? (dur - (46 * 7) / 11) / rec.h : 0;
    }
    if (this.fifoCount < 32) {
      const slot = (this.fifoHead + this.fifoCount) & 31;
      this.fifoStart[slot] = start;
      this.fifoWords[slot] = words;
      this.fifoDur[slot] = dur;
      this.fifoRec[slot] = rec;
      this.fifoDraw[slot] = ticks > 0 && !rec ? 1 : 0;
      this.fifoCount++;
    }
  }

  /** Commands that have started executing have left the FIFO. */
  private popStarted(now: number): void {
    while (this.fifoCount > 0 && this.fifoStart[this.fifoHead] <= now) {
      const r = this.fifoRec[this.fifoHead];
      if (r) this.runRec = r;
      this.fifoRec[this.fifoHead] = null;
      this.fifoHead = (this.fifoHead + 1) & 31;
      this.fifoCount--;
    }
  }

  /** A queued entry that can be lost without leaving a drawing behind that cannot be undone. */
  private simpleEntry(i: number): boolean {
    return this.fifoDraw[i] === 0;
  }

  /** Removes a queued entry that never reaches the GPU: undoes its fill and moves the later ones forward. */
  private dropEntry(i: number): void {
    const rec = this.fifoRec[i];
    if (rec) this.undoFill(rec, 0);
    let from = (i - this.fifoHead) & 31;
    for (let k = from; k + 1 < this.fifoCount; k++) {
      const d = (this.fifoHead + k) & 31;
      const n = (d + 1) & 31;
      this.fifoWords[d] = this.fifoWords[n];
      this.fifoDur[d] = this.fifoDur[n];
      this.fifoRec[d] = this.fifoRec[n];
      this.fifoDraw[d] = this.fifoDraw[n];
    }
    this.fifoCount--;
    let t = this.fifoStart[this.fifoHead];
    for (let k = 0; k < this.fifoCount; k++) {
      const d = (this.fifoHead + k) & 31;
      this.fifoStart[d] = t;
      const r = this.fifoRec[d];
      if (r) {
        r.start = t;
        r.end = t + this.fifoDur[d];
      }
      t += this.fifoDur[d];
    }
    this.busyUntil = t;
  }

  /**
   * 480-line interlace with drawing to the displayed area off (E1 bit 10 = 0): fill and the rasteriser skip
   * the lines of the field being displayed (Amidog psxtest_gpu INTERLACE). ilSkip = parity of the skipped
   * lines, -1 = none.
   */
  private updateIlSkip(): void {
    if (this.interlace && this.vres480 && (this.e1 & 0x400) === 0) {
      this.advance();
      this.ilSkip = (this.field ^ 1 ^ this.dispY) & 1; // parity relative to the display start
    } else this.ilSkip = -1;
  }

  private snapFill(): FillRec | null {
    const buf = this.buf;
    const x = buf[1] & 0x3f0;
    const y = (buf[1] >> 16) & 0x1ff;
    const w = (((buf[2] & 0x3ff) + 0xf) & ~0xf) | 0;
    const h = (buf[2] >> 16) & 0x1ff;
    if (w === 0 || h === 0) return null;
    const data = new Uint16Array(w * h);
    const vram = this.vram;
    for (let j = 0; j < h; j++) {
      const row = ((y + j) & 511) << 10;
      for (let i = 0; i < w; i++) data[j * w + i] = vram[row | ((x + i) & 1023)];
    }
    return { x, y, w, h, data, start: 0, end: 0, rowC: 0 };
  }

  /** Puts back the rows from `row` on of a fill. */
  private undoFill(r: FillRec, row: number): void {
    const vram = this.vram;
    for (let j = row; j < r.h; j++) {
      const base = ((r.y + j) & 511) << 10;
      for (let i = 0; i < r.w; i++) vram[base | ((r.x + i) & 1023)] = r.data[j * r.w + i];
    }
  }

  /**
   * GP1(00h/01h): commands still waiting in the FIFO never run, and a running fill stops after the rows it
   * has finished (Amidog psxtest_gpu FIFO/OVERFLOW).
   */
  private abortQueued(): void {
    const now = this.sched.now;
    this.popStarted(now);
    for (let k = 0; k < this.fifoCount; k++) {
      const r = this.fifoRec[(this.fifoHead + k) & 31];
      if (r) this.undoFill(r, 0);
    }
    if (this.fifoCount > 0) this.busyUntil = Math.min(this.busyUntil, this.fifoStart[this.fifoHead]);
    const run = this.runRec;
    if (run && run.end > now && run.start <= now) {
      const done = run.rowC > 0 ? Math.floor((now - run.start - (46 * 7) / 11) / run.rowC) : 0;
      this.undoFill(run, done < 0 ? 0 : done);
      this.busyUntil = Math.min(this.busyUntil, now);
    }
    this.runRec = null;
    for (let k = 0; k < 32; k++) this.fifoRec[k] = null;
    this.fifoCount = 0;
  }

  private executeInner(): void {
    const buf = this.buf;
    const w0 = buf[0];
    const cmd = w0 >>> 24;
    if (cmd < 0x20) {
      if (cmd === 0x02) this.cmdFill();
      else if (cmd === 0x01) {
        this.clutKey = -1;
        this.texTag.fill(-1);
      }
      else if (cmd === 0x1f) {
        if (!this.irqFlag) {
          this.irqFlag = true;
          this.irq.raise(Irq.GPU);
        }
      }
    } else if (cmd < 0x40) {
      this.cmdPolygon(cmd);
    } else if (cmd < 0x60) {
      this.cmdLine(cmd);
    } else if (cmd < 0x80) {
      this.cmdRect(cmd);
    } else if (cmd < 0xa0) {
      this.cmdCopy();
    } else if (cmd < 0xc0) {
      this.cmdCpuToVram();
    } else if (cmd < 0xe0) {
      this.cmdVramToCpu();
    } else {
      switch (cmd) {
        case 0xe1:
          this.setE1(w0);
          break;
        case 0xe2:
          this.setE2(w0);
          break;
        case 0xe3:
          this.setE3(w0);
          break;
        case 0xe4:
          this.setE4(w0);
          break;
        case 0xe5:
          this.setE5(w0);
          break;
        case 0xe6:
          this.maskSet = (w0 & 1) !== 0;
          this.maskCheck = (w0 & 2) !== 0;
          this.maskOr = this.maskSet ? 0x8000 : 0;
          break;
        default:
          break;
      }
    }
  }

  private setE1(w: number): void {
    this.e1 = w & 0x3fff;
    this.texDisable = this.texDisableAllowed && (w & 0x800) !== 0;
    this.applyE1();
  }

  private applyE1(): void {
    const v = this.e1;
    this.texBaseX = (v & 15) << 6;
    this.texBaseY = ((v >> 4) & 1) << 8;
    this.semiMode = (v >> 5) & 3;
    const d = (v >> 7) & 3;
    this.texDepth = d === 3 ? 2 : d;
    // A new texture page invalidates the texture cache, and so does switching between its two layouts:
    // 8 and 15 bit textures share one (blocks of 32 halfwords x 32 rows), 4 bit textures use another
    // (16 x 64). 8 <-> 15 bit alone keeps it (Amidog psxtest_gpu TAG).
    const layout = (v & 0x1f) | (d === 0 ? 0 : 0x20);
    if (layout !== this.texCachePage) {
      this.texCachePage = layout;
      this.texTag.fill(-1);
    }
    this.ditherEnable = (v & 0x200) !== 0;
    this.flipX = (v & 0x1000) !== 0;
    this.flipY = (v & 0x2000) !== 0;
  }

  private setE2(w: number): void {
    this.e2 = w & 0xfffff;
    const mx = w & 31;
    const my = (w >> 5) & 31;
    const ox = (w >> 10) & 31;
    const oy = (w >> 15) & 31;
    this.twAndU = ~(mx << 3) & 0xff;
    this.twAndV = ~(my << 3) & 0xff;
    this.twOrU = ((ox & mx) << 3) & 0xff;
    this.twOrV = ((oy & my) << 3) & 0xff;
  }

  private setE3(w: number): void {
    this.clipX1 = w & 0x3ff;
    this.clipY1 = (w >> 10) & 0x3ff; // v2 GPU (GP1(10h) 7 = 2): 10-bit Y, rows wrap in the 512-line VRAM (see plot)
    this.e3 = w & 0xfffff;
  }

  private setE4(w: number): void {
    this.e4 = w & 0xfffff;
    this.clipX2 = w & 0x3ff;
    this.clipY2 = (w >> 10) & 0x3ff;
  }

  private setE5(w: number): void {
    this.e5 = w & 0x3fffff;
    this.offX = sx11(w & 0x7ff);
    this.offY = sx11((w >> 11) & 0x7ff);
  }

  // ---- fill / copy / transfers ----

  private cmdFill(): void {
    const buf = this.buf;
    const c = buf[0];
    const val = ((c & 0xff) >> 3) | (((c >> 8) & 0xff) >> 3 << 5) | (((c >> 16) & 0xff) >> 3 << 10);
    const x = buf[1] & 0x3f0;
    const y = (buf[1] >> 16) & 0x1ff;
    const w = (((buf[2] & 0x3ff) + 0xf) & ~0xf) | 0;
    const h = (buf[2] >> 16) & 0x1ff;
    this.extraTicks = 46 + h * (w / 8 + 0.525);
    const vram = this.vram;
    for (let j = 0; j < h; j++) {
      if (((y + j) & 1) === this.ilSkip) continue;
      const row = ((y + j) & 511) << 10;
      if (x + w <= 1024) {
        vram.fill(val, row + x, row + x + w);
      } else {
        for (let i = 0; i < w; i++) vram[row | ((x + i) & 1023)] = val;
      }
    }
  }

  private cmdCopy(): void {
    const buf = this.buf;
    const sx = buf[1] & 0x3ff;
    const sy = (buf[1] >> 16) & 0x1ff;
    const dx = buf[2] & 0x3ff;
    const dy = (buf[2] >> 16) & 0x1ff;
    const w = ((((buf[3] & 0x3ff) - 1) & 0x3ff) + 1) | 0;
    const h = ((((buf[3] >> 16) & 0x1ff) - 1) & 0x1ff) + 1;
    const vram = this.vram;
    const check = this.maskCheck;
    const mo = this.maskOr;
    this.extraTicks = 46 + w * h * 2.1201;
    const line = this.copyLine;
    for (let j = 0; j < h; j++) {
      const srow = ((sy + j) & 511) << 10;
      const drow = ((dy + j) & 511) << 10;
      // Hardware latches a line before writing it back (matters for overlapping copies).
      for (let i = 0; i < w; i++) line[i] = vram[srow | ((sx + i) & 1023)];
      for (let i = 0; i < w; i++) {
        const di = drow | ((dx + i) & 1023);
        if (check && vram[di] & 0x8000) continue;
        vram[di] = line[i] | mo;
      }
    }
  }

  private cmdCpuToVram(): void {
    const buf = this.buf;
    this.wX = buf[1] & 0x3ff;
    this.wY = (buf[1] >> 16) & 0x1ff;
    const w = (((buf[2] & 0x3ff) - 1) & 0x3ff) + 1;
    const h = ((((buf[2] >> 16) & 0x1ff) - 1) & 0x1ff) + 1;
    this.wW = w;
    this.wCol = 0;
    this.wRow = 0;
    this.wRemain = w * h;
    this.mode = MODE_VRAM_WRITE;
  }

  private writeVramWord(w: number): void {
    this.writeVramPixel(w & 0xffff);
    if (this.wRemain > 0) this.writeVramPixel(w >>> 16);
    if (this.wRemain <= 0) this.mode = MODE_CMD;
  }

  private writeVramPixel(val: number): void {
    const i = (((this.wY + this.wRow) & 511) << 10) | ((this.wX + this.wCol) & 1023);
    const vram = this.vram;
    if (!(this.maskCheck && vram[i] & 0x8000)) vram[i] = val | this.maskOr;
    this.wRemain--;
    if (++this.wCol >= this.wW) {
      this.wCol = 0;
      this.wRow++;
    }
  }

  private cmdVramToCpu(): void {
    const buf = this.buf;
    this.rdX = buf[1] & 0x3ff;
    this.rdY = (buf[1] >> 16) & 0x1ff;
    const w = (((buf[2] & 0x3ff) - 1) & 0x3ff) + 1;
    const h = ((((buf[2] >> 16) & 0x1ff) - 1) & 0x1ff) + 1;
    this.rdW = w;
    this.rdCol = 0;
    this.rdRow = 0;
    this.rdRemain = w * h;
    this.rdTotal = w * h;
    this.rdPrev = this.gpuReadLatch;
    this.rdActive = true;
  }

  // =====================================================================
  // Primitive commands
  // =====================================================================

  private cmdPolygon(cmd: number): void {
    const buf = this.buf;
    const nv = cmd & 8 ? 4 : 3;
    const gouraud = (cmd & 0x10) !== 0;
    const textured = (cmd & 4) !== 0;
    const semi = (cmd & 2) !== 0;
    const raw = (cmd & 1) !== 0;
    const ox = this.offX;
    const oy = this.offY;
    let p = 1;
    const c0 = buf[0] & 0xffffff;
    for (let i = 0; i < nv; i++) {
      const col = i > 0 && gouraud ? buf[p++] : c0;
      const xy = buf[p++];
      // Polygon vertices + drawing offset do not wrap (Amidog psxtest_gpu OFFSET); rectangles do.
      this.px[i] = sx11(xy) + ox;
      this.py[i] = sx11(xy >> 16) + oy;
      this.pr[i] = col & 0xff;
      this.pg[i] = (col >> 8) & 0xff;
      this.pb[i] = (col >> 16) & 0xff;
      if (textured) {
        const uv = buf[p++];
        this.pu[i] = uv & 0xff;
        this.pv[i] = (uv >> 8) & 0xff;
        if (i === 0) {
          const clut = uv >>> 16;
          this.clutAttr = clut;
        } else if (i === 1) {
          this.e1 = (this.e1 & ~0x1ff) | ((uv >>> 16) & 0x1ff);
          this.texDisable = this.texDisableAllowed && ((uv >>> 16) & 0x800) !== 0;
          this.applyE1();
        }
      }
    }
    if (textured) this.updateClut();
    this.primTextured = textured;
    this.primGouraud = gouraud;
    this.primSemi = semi;
    this.primRaw = raw;
    this.flatR = c0 & 0xff;
    this.flatG = (c0 >> 8) & 0xff;
    this.flatB = (c0 >> 16) & 0xff;
    this.ditherNow = this.ditherEnable && (gouraud || (textured && !raw));
    this.drawTriangle(0, 1, 2);
    if (nv === 4) this.drawTriangle(1, 2, 3);
  }

  private drawTriangle(a: number, b: number, c: number): void {
    const px = this.px;
    const py = this.py;
    let x0 = px[a];
    let y0 = py[a];
    let x1 = px[b];
    let y1 = py[b];
    let x2 = px[c];
    let y2 = py[c];
    let area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
    if (area === 0) return;
    let minX = Math.min(x0, x1, x2);
    let maxX = Math.max(x0, x1, x2);
    let minY = Math.min(y0, y1, y2);
    let maxY = Math.max(y0, y1, y2);
    if (maxX - minX > 1023 || maxY - minY > 511) return;
    if (area < 0) {
      const t = b;
      b = c;
      c = t;
      x1 = px[b];
      y1 = py[b];
      x2 = px[c];
      y2 = py[c];
      area = -area;
    }
    const cx1 = this.clipX1;
    const cx2 = this.clipX2;
    // Pixel coordinates are compared with the drawing area modulo 2048 (Amidog psxtest_gpu OFFSET: vertex +
    // offset is not wrapped, so the size limit sees the true extent). A primitive (<= 1023 x 511) can only
    // meet the area in one 2048 period: move it there.
    const sx = maxX < cx1 ? 2048 : minX > cx2 ? -2048 : 0;
    const sy = maxY < this.clipY1 ? 2048 : minY > this.clipY2 ? -2048 : 0;
    if (sx !== 0 || sy !== 0) {
      x0 += sx;
      x1 += sx;
      x2 += sx;
      minX += sx;
      maxX += sx;
      y0 += sy;
      y1 += sy;
      y2 += sy;
      minY += sy;
      maxY += sy;
    }
    const yStart = Math.max(minY, this.clipY1);
    const yEnd = Math.min(maxY, this.clipY2);
    if (yStart > yEnd || Math.max(minX, cx1) > Math.min(maxX, cx2)) return;

    // edges v0->v1, v1->v2, v2->v0
    const ed = this.edge;
    const bias = this.edgeBias;
    ed[0] = x0;
    ed[1] = y0;
    ed[2] = x1 - x0;
    ed[3] = y1 - y0;
    ed[4] = x1;
    ed[5] = y1;
    ed[6] = x2 - x1;
    ed[7] = y2 - y1;
    ed[8] = x2;
    ed[9] = y2;
    ed[10] = x0 - x2;
    ed[11] = y0 - y2;
    for (let e = 0; e < 3; e++) {
      const dx = ed[e * 4 + 2];
      const dy = ed[e * 4 + 3];
      bias[e] = dy < 0 || (dy === 0 && dx > 0) ? 0 : -1;
    }

    const textured = this.primTextured;
    const gouraud = this.primGouraud;
    const raw = this.primRaw;

    // Attribute interpolation: 12.12 fixed point like the hardware (24 fractional bits, wrapping
    // 32-bit accumulators). Plane equations are evaluated relative to the leftmost ("core") vertex, the
    // first one of a, b, c with the minimum x (Amidog psxtest_gpu BLOCK: rounding at exact texel boundaries).
    const ia = x0 === minX ? a : x1 === minX ? b : c;
    const ib = ia === a ? b : a;
    const ic = ia === c ? b : c;
    const ax = px[ia] + sx, ay = py[ia] + sy;
    const bx = px[ib] + sx, by = py[ib] + sy;
    const cxx = px[ic] + sx, cyy = py[ic] + sy;
    const denom = (bx - ax) * (cyy - by) - (cxx - bx) * (by - ay);
    const bsx = bx - ax, bsy = by - ay, csx = cxx - bx, csy = cyy - by;
    let u = 0, v = 0, dudx = 0, dudy = 0, dvdx = 0, dvdy = 0, u00 = 0, v00 = 0;
    const pu = this.pu, pv = this.pv, pr = this.pr, pg = this.pg, pb = this.pb;
    if (textured) {
      const du1 = pu[ib] - pu[ia], du2 = pu[ic] - pu[ib];
      const dv1 = pv[ib] - pv[ia], dv2 = pv[ic] - pv[ib];
      dudx = (Math.trunc(((du1 * csy - du2 * bsy) * 4096) / denom) * 4096) | 0;
      dudy = (Math.trunc(((du1 * csx - du2 * bsx) * 4096) / -denom) * 4096) | 0;
      dvdx = (Math.trunc(((dv1 * csy - dv2 * bsy) * 4096) / denom) * 4096) | 0;
      dvdy = (Math.trunc(((dv1 * csx - dv2 * bsx) * 4096) / -denom) * 4096) | 0;
      u00 = ((pu[ia] << 24) + 0x800000) | 0;
      v00 = ((pv[ia] << 24) + 0x800000) | 0;
    }
    let r = 0, g = 0, bl = 0, drdx = 0, drdy = 0, dgdx = 0, dgdy = 0, dbdx = 0, dbdy = 0;
    let r0 = 0, g0 = 0, b0 = 0;
    if (gouraud) {
      const dr1 = pr[ib] - pr[ia], dr2 = pr[ic] - pr[ib];
      const dg1 = pg[ib] - pg[ia], dg2 = pg[ic] - pg[ib];
      const db1 = pb[ib] - pb[ia], db2 = pb[ic] - pb[ib];
      drdx = (Math.trunc(((dr1 * csy - dr2 * bsy) * 4096) / denom) * 4096) | 0;
      drdy = (Math.trunc(((dr1 * csx - dr2 * bsx) * 4096) / -denom) * 4096) | 0;
      dgdx = (Math.trunc(((dg1 * csy - dg2 * bsy) * 4096) / denom) * 4096) | 0;
      dgdy = (Math.trunc(((dg1 * csx - dg2 * bsx) * 4096) / -denom) * 4096) | 0;
      dbdx = (Math.trunc(((db1 * csy - db2 * bsy) * 4096) / denom) * 4096) | 0;
      dbdy = (Math.trunc(((db1 * csx - db2 * bsx) * 4096) / -denom) * 4096) | 0;
      r0 = ((pr[ia] << 24) + 0x800000) | 0;
      g0 = ((pg[ia] << 24) + 0x800000) | 0;
      b0 = ((pb[ia] << 24) + 0x800000) | 0;
    }
    const baseSemi = this.primSemi;
    const flatR = this.flatR, flatG = this.flatG, flatB = this.flatB;

    // Row order (only visible through the texture cache, Amidog psxtest_gpu BLOCK/TAG): rasterisation
    // starts at the row of the leftmost vertex; rows above it are drawn upwards, then the rest downwards.
    const coreY = x0 === minX ? y0 : x1 === minX ? y1 : y2;
    for (let pass = 0; pass < 2; pass++) {
    const up = pass === 0;
    const yFrom = up ? (coreY - 1 < yEnd ? coreY - 1 : yEnd) : coreY > yStart ? coreY : yStart;
    const yTo = up ? yStart - 1 : yEnd + 1;
    for (let y = yFrom; up ? y > yTo : y < yTo; y += up ? -1 : 1) {
      let xl = cx1;
      let xr = cx2;
      for (let e = 0; e < 3; e++) {
        const k = e << 2;
        const dyk = ed[k + 3];
        const C = ed[k + 2] * (y - ed[k + 1]) + dyk * ed[k] + bias[e];
        if (dyk > 0) {
          const t = Math.floor(C / dyk);
          if (t < xr) xr = t;
        } else if (dyk < 0) {
          const t = -Math.floor(C / -dyk);
          if (t > xl) xl = t;
        } else if (C < 0) {
          xl = 1;
          xr = 0;
          break;
        }
      }
      if (xl > xr) continue;
      this.rowAcc++;
      this.pixAcc += xr - xl + 1;
      const ox = xl - ax;
      const oy = y - ay;
      if (textured) {
        u = (u00 + Math.imul(dudx, ox) + Math.imul(dudy, oy)) | 0;
        v = (v00 + Math.imul(dvdx, ox) + Math.imul(dvdy, oy)) | 0;
      }
      if (gouraud) {
        r = (r0 + Math.imul(drdx, ox) + Math.imul(drdy, oy)) | 0;
        g = (g0 + Math.imul(dgdx, ox) + Math.imul(dgdy, oy)) | 0;
        bl = (b0 + Math.imul(dbdx, ox) + Math.imul(dbdy, oy)) | 0;
      }
      for (let x = xl; x <= xr; x++) {
        let cr: number, cg: number, cb: number;
        if (gouraud) {
          cr = r >>> 24;
          cg = g >>> 24;
          cb = bl >>> 24;
          r = (r + drdx) | 0;
          g = (g + dgdx) | 0;
          bl = (bl + dbdx) | 0;
        } else {
          cr = flatR;
          cg = flatG;
          cb = flatB;
        }
        if (textured) {
          const t = this.fetchTexel(u >>> 24, v >>> 24);
          u = (u + dudx) | 0;
          v = (v + dvdx) | 0;
          if (t === 0) continue;
          const semi = baseSemi && (t & 0x8000) !== 0;
          if (raw) {
            this.plot(x, y, (t & 31) << 3, ((t >> 5) & 31) << 3, ((t >> 10) & 31) << 3, semi, t & 0x8000);
          } else {
            let tr = ((t & 31) * cr) >> 4;
            let tg = (((t >> 5) & 31) * cg) >> 4;
            let tb = (((t >> 10) & 31) * cb) >> 4;
            if (tr > 255) tr = 255;
            if (tg > 255) tg = 255;
            if (tb > 255) tb = 255;
            this.plot(x, y, tr, tg, tb, semi, t & 0x8000);
          }
        } else {
          this.plot(x, y, cr, cg, cb, baseSemi);
        }
      }
    }
    }
  }

  /**
   * The GPU latches the CLUT when the CLUT attribute (or colour depth) changes or the texture
   * cache is cleared; later VRAM writes to the CLUT are not seen until it is reloaded.
   */
  private updateClut(): void {
    const d = this.texDepth;
    if (d === 2) return;
    const key = this.clutAttr & 0x7fff; // bit 15 is not part of the CLUT address (Amidog psxtest_gpu TAG)
    const n = d === 0 ? 16 : 256;
    if (key === this.clutKey && n <= this.clutCount) return;
    this.clutKey = key;
    this.clutCount = n;
    const x = (this.clutAttr & 0x3f) << 4;
    const row = ((this.clutAttr >> 6) & 0x1ff) << 10;
    const vram = this.vram;
    const cache = this.clutCache;
    for (let i = 0; i < n; i++) cache[i] = vram[row | ((x + i) & 1023)];
  }

  /** Fetch a texel (CLUT resolved) honouring the texture window. Returns the raw 16-bit colour. */
  private fetchTexel(u: number, v: number): number {
    u = (u & 0xff & this.twAndU) | this.twOrU;
    v = (v & 0xff & this.twAndV) | this.twOrV;
    const row = ((this.texBaseY + v) & 511) << 10;
    switch (this.texDepth) {
      case 0: {
        // 64x64 texel blocks, entry = 16 texels of one row
        const w = this.texWord(row, u >> 2, ((v & 63) << 2) | ((u >> 4) & 3));
        return this.clutCache[(w >> ((u & 3) << 2)) & 15];
      }
      case 1: {
        // 64x32 texel blocks (u x v), entry = 8 texels
        const w = this.texWord(row, u >> 1, ((v & 31) << 3) | ((u >> 3) & 7));
        return this.clutCache[(w >> ((u & 1) << 3)) & 255];
      }
      default:
        // 32x32 texel blocks, entry = 4 texels
        return this.texWord(row, u, ((v & 31) << 3) | ((u >> 2) & 7));
    }
  }

  /** VRAM halfword `hx` (relative to the texture page x) of row `row` through texture cache entry `e`. */
  private texWord(row: number, hx: number, e: number): number {
    const x = (this.texBaseX + hx) & 1023;
    const addr = row | (x & ~3);
    if (this.texTag[e] !== addr) {
      this.texTag[e] = addr;
      const vram = this.vram;
      const d = this.texData;
      const o = e << 2;
      d[o] = vram[addr];
      d[o + 1] = vram[addr + 1];
      d[o + 2] = vram[addr + 2];
      d[o + 3] = vram[addr + 3];
    }
    return this.texData[(e << 2) | (x & 3)];
  }

  /**
   * Final pixel write: mask check, dither, semi-transparency, mask set. r,g,b are 0..255.
   * `m` is the written bit 15 before E6 forcing: the texel's bit 15 for textured pixels, 0 otherwise.
   */
  private plot(x: number, y: number, r: number, g: number, b: number, semi: boolean, m = 0): void {
    const vram = this.vram;
    if ((y & 1) === this.ilSkip) return;
    const i = ((y & 511) << 10) | x;
    const d = vram[i];
    if (this.maskCheck && d & 0x8000) return;
    if (this.ditherNow) {
      const o = DITHER[((y & 3) << 2) | (x & 3)];
      r += o;
      g += o;
      b += o;
      if (r < 0) r = 0;
      else if (r > 255) r = 255;
      if (g < 0) g = 0;
      else if (g > 255) g = 255;
      if (b < 0) b = 0;
      else if (b > 255) b = 255;
    }
    r >>= 3;
    g >>= 3;
    b >>= 3;
    if (semi) {
      const br = d & 31;
      const bg = (d >> 5) & 31;
      const bb = (d >> 10) & 31;
      switch (this.semiMode) {
        case 0:
          r = (br + r) >> 1;
          g = (bg + g) >> 1;
          b = (bb + b) >> 1;
          break;
        case 1:
          r += br;
          g += bg;
          b += bb;
          if (r > 31) r = 31;
          if (g > 31) g = 31;
          if (b > 31) b = 31;
          break;
        case 2:
          r = br - r;
          g = bg - g;
          b = bb - b;
          if (r < 0) r = 0;
          if (g < 0) g = 0;
          if (b < 0) b = 0;
          break;
        default:
          r = br + (r >> 2);
          g = bg + (g >> 2);
          b = bb + (b >> 2);
          if (r > 31) r = 31;
          if (g > 31) g = 31;
          if (b > 31) b = 31;
          break;
      }
    }
    vram[i] = r | (g << 5) | (b << 10) | m | this.maskOr;
  }

  // ---- rectangles ----

  private cmdRect(cmd: number): void {
    const buf = this.buf;
    const textured = (cmd & 4) !== 0;
    const semi = (cmd & 2) !== 0;
    const raw = (cmd & 1) !== 0;
    const size = (cmd >> 3) & 3;
    const c = buf[0];
    const cr = c & 0xff;
    const cg = (c >> 8) & 0xff;
    const cb = (c >> 16) & 0xff;
    const xy = buf[1];
    const x = sx11(xy + this.offX);
    const y = sx11((xy >> 16) + this.offY);
    let p = 2;
    let u0 = 0;
    let v0 = 0;
    if (textured) {
      const uv = buf[p++];
      u0 = uv & 0xff;
      v0 = (uv >> 8) & 0xff;
      const clut = uv >>> 16;
      this.clutAttr = clut;
      this.updateClut();
    }
    let w: number;
    let h: number;
    if (size === 0) {
      const wh = buf[p];
      w = wh & 0x3ff;
      h = (wh >> 16) & 0x1ff;
    } else {
      w = h = size === 1 ? 1 : size === 2 ? 8 : 16;
    }
    this.ditherNow = false;
    let xs = x;
    let xe = x + w - 1;
    let ys = y;
    let ye = y + h - 1;
    if (xs < this.clipX1) xs = this.clipX1;
    if (xe > this.clipX2) xe = this.clipX2;
    if (ys < this.clipY1) ys = this.clipY1;
    if (ye > this.clipY2) ye = this.clipY2;
    if (xs > xe || ys > ye) return;
    this.rowAcc = ye - ys + 1;
    this.pixAcc = this.rowAcc * (xe - xs + 1);
    const flipX = this.flipX;
    const flipY = this.flipY;
    for (let py = ys; py <= ye; py++) {
      const dy = py - y;
      const v = (flipY ? v0 - dy : v0 + dy) & 0xff;
      for (let px = xs; px <= xe; px++) {
        if (!textured) {
          this.plot(px, py, cr, cg, cb, semi);
          continue;
        }
        const dx = px - x;
        const u = (flipX ? u0 + 1 - dx : u0 + dx) & 0xff; // hardware samples one texel to the right when flipped
        const t = this.fetchTexel(u, v);
        if (t === 0) continue;
        const s = semi && (t & 0x8000) !== 0;
        if (raw) {
          this.plot(px, py, (t & 31) << 3, ((t >> 5) & 31) << 3, ((t >> 10) & 31) << 3, s, t & 0x8000);
        } else {
          let tr = ((t & 31) * cr) >> 4;
          let tg = (((t >> 5) & 31) * cg) >> 4;
          let tb = (((t >> 10) & 31) * cb) >> 4;
          if (tr > 255) tr = 255;
          if (tg > 255) tg = 255;
          if (tb > 255) tb = 255;
          this.plot(px, py, tr, tg, tb, s, t & 0x8000);
        }
      }
    }
  }

  // ---- lines ----

  private cmdLine(cmd: number): void {
    const buf = this.buf;
    const gouraud = (cmd & 0x10) !== 0;
    const poly = (cmd & 8) !== 0;
    const semi = (cmd & 2) !== 0;
    const c0 = buf[0] & 0xffffff;
    let p = 1;
    const v0 = buf[p++];
    const c1 = gouraud ? buf[p++] & 0xffffff : c0;
    const v1 = buf[p++];
    const x0 = sx11(v0) + this.offX;
    const y0 = sx11(v0 >> 16) + this.offY;
    const x1 = sx11(v1) + this.offX;
    const y1 = sx11(v1 >> 16) + this.offY;
    this.ditherNow = this.ditherEnable;
    this.drawLine(x0, y0, c0, x1, y1, c1, semi);
    if (poly) {
      this.mode = MODE_POLYLINE;
      this.plGouraud = gouraud;
      this.plSemi = semi;
      this.plHaveColor = false;
      this.plX = x1;
      this.plY = y1;
      this.plPrevCol = c1;
      this.plCol = c1;
    }
  }

  private polylineWord(w: number): void {
    if (!(this.plGouraud && this.plHaveColor) && (w & 0xf000f000) >>> 0 === 0x50005000) {
      this.mode = MODE_CMD;
      return;
    }
    if (this.plGouraud && !this.plHaveColor) {
      // Observed on hardware (gpu/lines): an all-zero colour word does not load the colour
      // latch; the latch still holds the last vertex word of a flat poly-line. GP1(00h)/GP1(01h) clear it
      // (Amidog psxtest_gpu INTERLACE expects black after resets; assumption, fits both observations).
      this.plCol = (w & 0xffffff) !== 0 ? w & 0xffffff : this.plStale;
      this.plHaveColor = true;
      return;
    }
    if (!this.plGouraud) this.plStale = w & 0xffffff;
    this.plHaveColor = false;
    const x = sx11(w) + this.offX;
    const y = sx11(w >> 16) + this.offY;
    this.ditherNow = this.ditherEnable;
    const c1 = this.plGouraud ? this.plCol : this.plPrevCol;
    this.pixAcc = 0;
    this.updateIlSkip();
    this.drawLine(this.plX, this.plY, this.plPrevCol, x, y, c1, this.plSemi);
    this.submit(2, 46 + this.pixAcc * (this.plSemi ? 1.4 : 1));
    this.plX = x;
    this.plY = y;
    this.plPrevCol = c1;
  }

  private drawLine(x0: number, y0: number, c0: number, x1: number, y1: number, c1: number, semi: boolean): void {
    let dx = x1 - x0;
    let dy = y1 - y0;
    const adx = Math.abs(dx);
    const ady = Math.abs(dy);
    if (adx > 1023 || ady > 511) return;
    // Drawing area compared modulo 2048, as for polygons (see drawTriangle).
    const sx = (x0 > x1 ? x0 : x1) < this.clipX1 ? 2048 : (x0 < x1 ? x0 : x1) > this.clipX2 ? -2048 : 0;
    const sy = (y0 > y1 ? y0 : y1) < this.clipY1 ? 2048 : (y0 < y1 ? y0 : y1) > this.clipY2 ? -2048 : 0;
    x0 += sx;
    x1 += sx;
    y0 += sy;
    y1 += sy;
    // Hardware draws left to right.
    if (dx < 0) {
      let t = x0;
      x0 = x1;
      x1 = t;
      t = y0;
      y0 = y1;
      y1 = t;
      t = c0;
      c0 = c1;
      c1 = t;
      dx = -dx;
      dy = y1 - y0;
    }
    const k = Math.max(adx, ady);
    const r0 = c0 & 0xff;
    const g0 = (c0 >> 8) & 0xff;
    const b0 = (c0 >> 16) & 0xff;
    const cx1 = this.clipX1;
    const cx2 = this.clipX2;
    const cy1 = this.clipY1;
    const cy2 = this.clipY2;
    if (k === 0) {
      if (x0 >= cx1 && x0 <= cx2 && y0 >= cy1 && y0 <= cy2) this.plot(x0, y0, r0, g0, b0, semi);
      return;
    }
    // 32.32 fixed point coordinates, 12 fractional bits for the colours.
    const bk = BigInt(k);
    const bdx = (BigInt(dx) << 32n);
    const bdy = (BigInt(dy) << 32n);
    const stepX = Number((bdx + bk - 1n) / bk);
    const stepY = Number((bdy < 0n ? bdy - (bk - 1n) : bdy + (bk - 1n)) / bk);
    let fx = x0 * 4294967296 + 2147483648;
    let fy = y0 * 4294967296 + 2147483648;
    fx -= 1024;
    if (stepY < 0) fy -= 1024;
    const dr = Math.trunc((((c1 & 0xff) - r0) * 4096) / k);
    const dg = Math.trunc(((((c1 >> 8) & 0xff) - g0) * 4096) / k);
    const db = Math.trunc(((((c1 >> 16) & 0xff) - b0) * 4096) / k);
    let fr = r0 * 4096 + 2048;
    let fg = g0 * 4096 + 2048;
    let fb = b0 * 4096 + 2048;
    this.pixAcc += k + 1;
    for (let i = 0; i <= k; i++) {
      const x = Math.floor(fx / 4294967296);
      const y = Math.floor(fy / 4294967296);
      if (x >= cx1 && x <= cx2 && y >= cy1 && y <= cy2) this.plot(x, y, fr >> 12, fg >> 12, fb >> 12, semi);
      fx += stepX;
      fy += stepY;
      fr += dr;
      fg += dg;
      fb += db;
    }
  }

  // =====================================================================
  // Display output
  // =====================================================================

  renderFrame(out: Uint32Array): DisplayFrame {
    const div = this.currentDivider();
    const width = this.hres368 ? 368 : HRES[this.hresSel];
    const il = this.interlace && this.vres480;
    const scale = il ? 2 : 1;
    const height = (this.isPal ? 256 : 240) * scale;
    const total = width * height;
    out.fill(0xff000000, 0, total);
    if (this.displayDisabled) return { width, height, blank: true };

    const originX = 608;
    const originY = this.isPal ? 35 : 16;
    const cx0 = Math.floor((this.hx1Reg - originX) / div);
    const cx1 = Math.ceil((this.hx2Reg - originX) / div);
    const colStart = Math.max(0, cx0);
    const colEnd = Math.min(width, cx1);
    const ry0 = (this.vy1Reg - originY) * scale;
    const ry1 = (this.vy2Reg - originY) * scale;
    const rowStart = Math.max(0, ry0);
    const rowEnd = Math.min(height, ry1);
    if (colStart >= colEnd || rowStart >= rowEnd) return { width, height, blank: false };

    const vram = this.vram;
    const srcCol0 = this.dispX + (colStart - cx0);
    if (!this.depth24) {
      for (let r = rowStart; r < rowEnd; r++) {
        const vy = (this.dispY + r - ry0) & 511;
        const rowBase = vy << 10;
        let o = r * width + colStart;
        for (let c = colStart, sc = srcCol0; c < colEnd; c++, sc++) {
          const px = vram[rowBase | (sc & 1023)];
          const rr = px & 31;
          const gg = (px >> 5) & 31;
          const bb = (px >> 10) & 31;
          out[o++] =
            0xff000000 |
            (((bb << 3) | (bb >> 2)) << 16) |
            (((gg << 3) | (gg >> 2)) << 8) |
            ((rr << 3) | (rr >> 2));
        }
      }
    } else {
      const v8 = this.vram8;
      for (let r = rowStart; r < rowEnd; r++) {
        const vy = (this.dispY + r - ry0) & 511;
        const rowBase = vy << 11;
        let o = r * width + colStart;
        let bx = this.dispX * 2 + (colStart - cx0) * 3;
        for (let c = colStart; c < colEnd; c++, bx += 3) {
          const rr = v8[rowBase | (bx & 2047)];
          const gg = v8[rowBase | ((bx + 1) & 2047)];
          const bb = v8[rowBase | ((bx + 2) & 2047)];
          out[o++] = 0xff000000 | (bb << 16) | (gg << 8) | rr;
        }
      }
    }
    return { width, height, blank: false };
  }
}
