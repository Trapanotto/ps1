/**
 * MDEC: macroblock decoder (RLE + dequantisation + IDCT + YUV->RGB).
 *
 * Arithmetic (bit-exact against the ps1-tests mdec/frame 15/24-bit VRAM dumps, the mdec/4bit,
 * mdec/8bit hex dumps and the mdec/step-by-step-log pixel dump from a real console):
 *  - dequantisation yields 12-bit coefficients with one fractional bit: p = c*q[k]*qscale (AC) or
 *    c*q[0]*8 (DC); value = p >> 2, made odd towards zero when even and non-zero (MPEG-style
 *    mismatch control), saturated to -0x800..0x7ff; qscale 0 stores c*4 without zig-zag
 *    (not covered by the hardware tests). Established by least-squares fitting the effective
 *    coefficient values of sparse blocks of mdec/frame.
 *  - the IDCT datapath follows the published die analysis of the chip (13x12-bit multipliers,
 *    17-bit accumulators): pass 1 over the columns multiplies with the upper 13 bits of the scale
 *    table, floors every product (>> 7), keeps the upper 13 bits of the 17-bit sum (>> 4); pass 2
 *    over the rows multiplies with the upper 12 bits of the table, floors every product (>> 7)
 *    and keeps the upper 10 bits of the 17-bit sum (>> 7); the final stage halves rounding up
 *    ((v + 1) >> 1) and saturates to -128..127. No other rounding anywhere.
 *  - colour: R = Y + ((359*Cr + 0x80) >> 8), G = Y + ((-88*Cb & ~0x1f) + (-183*Cr & ~7) + 0x80) >> 8,
 *    B = Y + ((454*Cb + 0x80) >> 8), saturated to -128..127 (+128 when unsigned). 15-bit output
 *    rounds once from the unrounded sum: (Y*256 + term + 0x8000 + 0x400) >> 11, saturated to 31.
 *  - 4-bit mono output: (unsigned8 + 8) >> 4 saturated to 15.
 *
 * Data flow (pinned down against ps1-tests mdec/step-by-step-log, which feeds the MDEC by CPU
 * writes and dumps the status register after every word):
 *  - input words only become visible to the decoder in groups of 32 (the DMA0 block size,
 *    counted from the first parameter word) or when the last parameter word has arrived;
 *  - the run-length stage decodes one block at a time into a coefficient buffer; a finished
 *    block moves through the IDCT into a single block buffer. When the block buffer is still
 *    occupied the run-length stage stalls: that is the "data-in FIFO full" flag (bit 30);
 *  - Cr/Cb leave the block buffer into the chroma store once the previous macroblock's last
 *    luma block has been completely written to the output FIFO;
 *  - a luma block leaves the block buffer into the output stage once the output stage is empty;
 *    it frees the block buffer when 8 words of it are left to output;
 *  - the output stage writes into the data-out FIFO, which holds 41 words when read by the CPU;
 *  - 15-bit colour output is produced block by block (Y1..Y4, 32 words each, 8x8 pixels).
 *    CPU reads see exactly that order. DMA1 reorders a macroblock into 16x16 raster order
 *    (on hardware by address; here by serving the raster word), and the decoder then runs
 *    without the 41-word limit since the DMA drains the FIFO at once;
 *  - 24-bit colour output is a 16x16 raster macroblock (192 words) after Y4, for CPU and DMA;
 *  - current block (bits 18-16) is the block in the block buffer, else the block the
 *    run-length stage is working on (always 4 for mono).
 */
import type { Scheduler } from './scheduler';
import type { DmaPort, MmioDevice } from './types';

const ZIGZAG = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
]);

const ST_IDLE = 0;
const ST_DECODE = 1;
const ST_QTABLE = 2;
const ST_SCALE = 3;
const ST_IGNORE = 4;

/** Words the data-out FIFO (plus its output latch) holds when drained by the CPU. */
const OUT_CAP = 41;
/** The block buffer is freed when this many words of the block being output are left. */
const BUF_RELEASE = 8;
/**
 * CPU cycles after a CPU read that empties the data-out FIFO during which the empty flag still
 * reads 0. Bracketed by hardware: mdec/frame (PIO) polls for "not empty" ~1820 cycles after
 * reading the final word (after copying a block) and must see it clear; mdec/step-by-step-log
 * reads the status ~42000 cycles after a read and sees it set. The value inside is a guess.
 */
const EMPTY_LAG = 8192;
/** Input words become visible to the decoder in groups of this size. */
const IN_GROUP = 32;

/** Block indices of the run-length stage (colour order); mono uses B_Y1 for every block. */
const B_CR = 0;
const B_CB = 1;
const B_Y1 = 2;
const B_Y4 = 5;

function signed10(v: number): number {
  return ((v & 0x3ff) << 22) >> 22;
}

function sat8(v: number): number {
  v = (v << 23) >> 23; // 9-bit signed
  return v < -128 ? -128 : v > 127 ? 127 : v;
}

export class Mdec implements MmioDevice, DmaPort {
  /** Quantisation tables in zig-zag (stream) order. */
  readonly qtY = new Uint8Array(64);
  readonly qtC = new Uint8Array(64);
  /** IDCT scale table (64 signed halfwords). */
  readonly scale = new Int16Array(64);
  /** Upper 13 bits of the scale table (IDCT pass 1). */
  private readonly mat = new Int32Array(64);
  /** Upper 12 bits of the scale table (IDCT pass 2). */
  private readonly mat2 = new Int32Array(64);

  // control / status
  private depth = 0; // 0=4bit 1=8bit 2=24bit 3=15bit
  private signed = false;
  private bit15 = false;
  private enableIn = false;
  private enableOut = false;

  // command state
  private state = ST_IDLE;
  private remaining = 0; // parameter words still expected
  private tblPos = 0; // bytes (qtable) or halfwords (scale) received
  private written = 0; // parameter words received by the current decode command
  /** Status bits 15-0 (parameter words remaining minus 1): 0 after reset, 0xffff once a command is done. */
  private lowField = 0;

  // input FIFO (words of the current decode command not yet consumed)
  private inQ = new Uint32Array(1 << 10);
  private inHead = 0;
  private inCount = 0;
  /** Words at the head of inQ visible to the decoder. */
  private inAvail = 0;
  /** Next halfword of the head word (0 = low, 1 = high). */
  private inHalf = 0;

  // run-length stage
  private rleIdx = B_CR;
  private rleActive = false;
  private rleDone = false;
  private k = 0;
  private qs = 0;
  private curQt: Uint8Array = this.qtY;
  private readonly coef = new Int32Array(64);

  // block buffer (IDCT output)
  private bufIdx = -1;
  private bufOutputting = false;
  private readonly buf = new Int32Array(64);
  private readonly tmp = new Int32Array(64);
  private readonly cr = new Int32Array(64);
  private readonly cb = new Int32Array(64);
  /** 24-bit: luma of the macroblock being assembled (16x16). */
  private readonly ymb = new Int32Array(256);

  // output stage
  private readonly stage = new Uint32Array(192);
  private stageLen = 0;
  private stagePos = 0;

  // data-out FIFO: growable ring addressed by absolute word counters
  private out = new Uint32Array(1 << 12);
  private pushed = 0;
  private readCnt = 0;
  /** Absolute index of the first word of the macroblock being read (DMA raster remap). */
  private mbStart = 0;
  /** DMA1 is draining the FIFO: no 41-word limit, 15-bit served in raster order. */
  private dmaPull = false;
  /** sched.now until which the empty flag still reads 0 after a CPU read emptied the FIFO. */
  private emptyLagUntil = 0;

  constructor(private readonly sched: Scheduler | null = null) {
    this.reset();
  }

  reset(): void {
    this.softReset();
    this.enableIn = false;
    this.enableOut = false;
    this.qtY.fill(0);
    this.qtC.fill(0);
    this.scale.fill(0);
    this.mat.fill(0);
    this.mat2.fill(0);
    this.emptyLagUntil = 0;
  }

  private softReset(): void {
    this.depth = 0;
    this.signed = false;
    this.bit15 = false;
    this.state = ST_IDLE;
    this.remaining = 0;
    this.written = 0;
    this.lowField = 0;
    this.inHead = 0;
    this.inCount = 0;
    this.inAvail = 0;
    this.inHalf = 0;
    this.rleIdx = B_CR;
    this.rleActive = false;
    this.rleDone = false;
    this.bufIdx = -1;
    this.bufOutputting = false;
    this.stageLen = 0;
    this.stagePos = 0;
    this.pushed = 0;
    this.readCnt = 0;
    this.mbStart = 0;
    this.dmaPull = false;
  }

  // ------------------------------------------------------------ MMIO

  read(addr: number, size: number): number {
    const word = (addr & 4) === 0 ? this.cpuDataRead() : this.status();
    const sh = (addr & 3) * 8;
    if (size === 4) return word >>> 0;
    return (word >>> sh) & (size === 2 ? 0xffff : 0xff);
  }

  write(addr: number, size: number, value: number): void {
    if (size !== 4) return;
    if ((addr & 4) === 0) this.dmaWrite(value);
    else this.control(value);
  }

  private control(v: number): void {
    if (v & 0x80000000) this.softReset();
    this.enableIn = (v & 0x40000000) !== 0;
    this.enableOut = (v & 0x20000000) !== 0;
  }

  private get mono(): boolean {
    return this.depth < 2;
  }

  private outCount(): number {
    return this.pushed - this.readCnt;
  }

  /** The run-length stage holds a finished block it cannot hand on. */
  private stalled(): boolean {
    return this.rleDone;
  }

  /** More output can still appear without new input words. */
  private pipelineBusy(): boolean {
    return this.rleActive || this.rleDone || this.bufIdx >= 0 || this.stagePos < this.stageLen;
  }

  status(): number {
    const active = this.state !== ST_IDLE;
    let s = this.lowField;
    let blk = 4;
    if (!this.mono) {
      const b = this.bufIdx >= 0 ? this.bufIdx : this.rleIdx;
      blk = b === B_CR ? 4 : b === B_CB ? 5 : b - B_Y1;
    }
    s |= blk << 16;
    if (this.bit15) s |= 1 << 23;
    if (this.signed) s |= 1 << 24;
    s |= this.depth << 25;
    const cnt = this.outCount();
    // Data-out request: while more input is expected it drops with 25 words still in the FIFO.
    if (this.enableOut && (this.state === ST_DECODE ? cnt > 25 : cnt > 1)) s |= 1 << 27;
    const full = this.stalled();
    if (this.enableIn && active && !full) s |= 1 << 28;
    if (active || cnt > 0 || this.pipelineBusy()) s |= 1 << 29;
    if (full) s |= 1 << 30;
    if (cnt === 0 && !(this.sched !== null && this.sched.now < this.emptyLagUntil)) s |= 1 << 31;
    return s >>> 0;
  }

  /** DREQ for DMA channel 0 (MDEC in): the controller can accept words. */
  dmaInRequest(): boolean {
    return this.enableIn && !this.stalled();
  }

  /** DREQ for DMA channel 1 (MDEC out): the next 32-word DMA block can be served. */
  dmaOutRequest(): boolean {
    if (!this.enableOut) return false;
    if (!this.dmaPull) {
      this.dmaPull = true;
      this.advance();
    }
    const avail = this.outCount();
    if (avail <= 0) return false;
    if (this.depth === 3) {
      // Raster order: every word of the next DMA block must already be decoded.
      const rel = this.readCnt - this.mbStart;
      let need = 0;
      for (let j = rel; j < rel + 32; j++) {
        const f = j < 128 ? Mdec.raster15(j) : j;
        if (f + 1 > need) need = f + 1;
      }
      if (this.mbStart + need <= this.pushed) return true;
    } else if (avail >= 32) return true;
    return !this.pipelineBusy() && this.state !== ST_DECODE;
  }

  /** 15-bit macroblock: block-order index of raster word j (16x16 pixels, 8 words per row). */
  private static raster15(j: number): number {
    const row = j >> 3;
    const c = j & 7;
    return ((row >> 3) * 2 + (c >> 2)) * 32 + (row & 7) * 4 + (c & 3);
  }

  // ------------------------------------------------------------ data out

  private cpuDataRead(): number {
    this.dmaPull = false;
    if (this.outCount() <= 0) return 0;
    const v = this.out[this.readCnt & (this.out.length - 1)];
    this.consumed();
    if (this.outCount() === 0 && this.sched !== null) this.emptyLagUntil = this.sched.now + EMPTY_LAG;
    return v;
  }

  dmaRead(): number {
    if (this.outCount() <= 0) return 0;
    let idx = this.readCnt;
    if (this.depth === 3) {
      const rel = this.readCnt - this.mbStart;
      if (rel < 128) idx = this.mbStart + Mdec.raster15(rel);
      if (idx >= this.pushed) idx = this.readCnt;
    }
    const v = this.out[idx & (this.out.length - 1)];
    this.consumed();
    return v;
  }

  private consumed(): void {
    this.readCnt++;
    const mbWords = this.depth === 3 ? 128 : this.depth === 2 ? 192 : 1;
    if (this.readCnt - this.mbStart >= mbWords) this.mbStart = this.readCnt;
    this.advance();
  }

  private pushWord(w: number): void {
    if (this.pushed - this.mbStart >= this.out.length) {
      const n = new Uint32Array(this.out.length * 2);
      for (let i = this.mbStart; i < this.pushed; i++) n[i & (n.length - 1)] = this.out[i & (this.out.length - 1)];
      this.out = n;
    }
    this.out[this.pushed & (this.out.length - 1)] = w >>> 0;
    this.pushed++;
  }

  // ------------------------------------------------------------ data in

  dmaWrite(value: number): void {
    value >>>= 0;
    switch (this.state) {
      case ST_IDLE:
        this.command(value);
        return;
      case ST_DECODE:
        this.pushInput(value);
        break;
      case ST_QTABLE:
        this.writeQt(value);
        break;
      case ST_SCALE:
        this.scale[this.tblPos++] = (value << 16) >> 16;
        this.scale[this.tblPos++] = value >> 16;
        break;
      default:
        break;
    }
    this.lowField = (--this.remaining - 1) & 0xffff;
    if (this.remaining <= 0) {
      if (this.state === ST_SCALE) {
        for (let i = 0; i < 64; i++) {
          this.mat[i] = this.scale[i] >> 3;
          this.mat2[i] = this.scale[i] >> 4;
        }
      }
      this.state = ST_IDLE;
      this.remaining = 0;
      this.inAvail = this.inCount; // last word received: the partial group becomes visible
      this.advance();
    }
  }

  private pushInput(w: number): void {
    if (this.inCount === this.inQ.length) {
      const n = new Uint32Array(this.inQ.length * 2);
      for (let i = 0; i < this.inCount; i++) n[i] = this.inQ[(this.inHead + i) & (this.inQ.length - 1)];
      this.inQ = n;
      this.inHead = 0;
    }
    this.inQ[(this.inHead + this.inCount) & (this.inQ.length - 1)] = w;
    this.inCount++;
    if (++this.written % IN_GROUP === 0) {
      this.inAvail = this.inCount;
      this.advance();
    }
  }

  private writeQt(w: number): void {
    for (let i = 0; i < 4; i++) {
      const p = this.tblPos++;
      const b = (w >>> (i * 8)) & 0xff;
      if (p < 64) this.qtY[p] = b;
      else this.qtC[p - 64] = b;
    }
  }

  private command(w: number): void {
    const cmd = w >>> 29;
    const count = w & 0xffff;
    switch (cmd) {
      case 1:
        this.depth = (w >>> 27) & 3;
        this.signed = (w & (1 << 26)) !== 0;
        this.bit15 = (w & (1 << 25)) !== 0;
        this.state = ST_DECODE;
        this.remaining = count;
        this.written = 0;
        // Leftovers of a previous command (padding) are dropped.
        this.inHead = 0;
        this.inCount = 0;
        this.inAvail = 0;
        this.inHalf = 0;
        if (this.rleActive) this.rleActive = false;
        if (this.mono) this.rleIdx = B_Y1;
        else if (this.rleIdx >= B_Y1 && !this.rleDone && this.bufIdx < 0) this.rleIdx = B_CR;
        break;
      case 2:
        this.state = ST_QTABLE;
        this.remaining = w & 1 ? 32 : 16;
        this.tblPos = 0;
        break;
      case 3:
        this.state = ST_SCALE;
        this.remaining = 32;
        this.tblPos = 0;
        break;
      default:
        this.state = ST_IGNORE;
        this.remaining = count;
        this.depth = (w >>> 27) & 3;
        this.signed = (w & (1 << 26)) !== 0;
        this.bit15 = (w & (1 << 25)) !== 0;
        break;
    }
    if (this.remaining <= 0) {
      this.state = ST_IDLE;
      this.remaining = 0;
    }
    this.lowField = (this.remaining - 1) & 0xffff;
  }

  // ------------------------------------------------------------ pipeline

  /** Moves data through the pipeline as far as the buffers allow. */
  private advance(): void {
    for (;;) {
      let progress = false;
      // Output stage -> data-out FIFO.
      while (this.stagePos < this.stageLen && (this.dmaPull || this.outCount() < OUT_CAP)) {
        this.pushWord(this.stage[this.stagePos++]);
        progress = true;
      }
      const stageEmpty = this.stagePos >= this.stageLen;
      // Block buffer.
      if (this.bufIdx >= 0) {
        if (this.bufOutputting) {
          if (this.stageLen - this.stagePos <= BUF_RELEASE) {
            this.bufIdx = -1;
            this.bufOutputting = false;
            progress = true;
          }
        } else if (!this.mono && this.bufIdx < B_Y1) {
          if (stageEmpty) {
            (this.bufIdx === B_CR ? this.cr : this.cb).set(this.buf);
            this.bufIdx = -1;
            progress = true;
          }
        } else if (stageEmpty) {
          this.startOutput();
          progress = true;
        }
      }
      // Run-length stage -> IDCT -> block buffer.
      if (this.rleDone && this.bufIdx < 0) {
        this.idct();
        this.bufIdx = this.rleIdx;
        this.bufOutputting = false;
        this.rleDone = false;
        if (!this.mono) this.rleIdx = this.rleIdx === B_Y4 ? B_CR : this.rleIdx + 1;
        progress = true;
      }
      if (!this.rleDone && this.inAvail > 0) {
        this.runLength();
        progress = true;
      }
      if (!progress) return;
    }
  }

  /** Consumes visible input halfwords until a block is complete or the input runs dry. */
  private runLength(): void {
    while (this.inAvail > 0 && !this.rleDone) {
      const w = this.inQ[this.inHead];
      const h = this.inHalf === 0 ? w & 0xffff : w >>> 16;
      if (this.inHalf === 0) this.inHalf = 1;
      else {
        this.inHalf = 0;
        this.inHead = (this.inHead + 1) & (this.inQ.length - 1);
        this.inCount--;
        this.inAvail--;
      }
      this.rleHalfword(h);
    }
  }

  /**
   * Stores a 12-bit coefficient (one fractional bit). p is the raw product c*q*qscale (AC) or
   * c*q*8 (DC): the value is p >> 2, made odd towards zero when even and non-zero.
   * qscale 0 stores c*4 unchanged in stream (non-zig-zag) order.
   */
  private store(idx: number, ci: number, p: number): void {
    let t: number;
    if (this.qs === 0) t = ci * 4;
    else {
      t = p >> 2;
      if ((t & 1) === 0 && t !== 0) t += t < 0 ? 1 : -1;
    }
    if (t < -0x800) t = -0x800;
    else if (t > 0x7ff) t = 0x7ff;
    this.coef[this.qs === 0 ? idx : ZIGZAG[idx]] = t;
  }

  private rleHalfword(h: number): void {
    if (!this.rleActive) {
      if (h === 0xfe00) return; // padding between blocks
      this.coef.fill(0);
      this.qs = (h >> 10) & 0x3f;
      this.curQt = !this.mono && this.rleIdx < B_Y1 ? this.qtC : this.qtY;
      const ci = signed10(h);
      this.k = 0;
      this.store(0, ci, ci * this.curQt[0] * 8);
      this.rleActive = true;
      return;
    }
    this.k += ((h >> 10) & 0x3f) + 1;
    if (this.k <= 63) {
      const ci = signed10(h);
      this.store(this.k, ci, ci * this.curQt[this.k] * this.qs);
    }
    if (this.k >= 63) {
      this.rleActive = false;
      this.rleDone = true;
    }
  }

  /** IDCT of this.coef into this.buf (signed 8-bit samples, raster order). */
  private idct(): void {
    const c = this.coef;
    const t = this.tmp;
    const m1 = this.mat;
    const m2 = this.mat2;
    // Pass 1: columns (vertical frequencies). 12-bit coefficient x 13-bit table, each product
    // floored to drop 7 bits, 17-bit sum, upper 13 bits kept.
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 8; y++) {
        let sum = 0;
        for (let v = 0; v < 8; v++) sum += (c[v * 8 + x] * m1[v * 8 + y]) >> 7;
        t[y * 8 + x] = ((sum << 15) >> 15) >> 4;
      }
    }
    // Pass 2: rows (horizontal frequencies). 13-bit value x 12-bit table, products floored
    // (>> 7), 17-bit sum, upper 10 bits kept; then halved rounding up and saturated.
    const o = this.buf;
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        let sum = 0;
        for (let u = 0; u < 8; u++) sum += (t[y * 8 + u] * m2[u * 8 + x]) >> 7;
        const v10 = ((sum << 15) >> 15) >> 7;
        const v = (v10 + 1) >> 1;
        o[y * 8 + x] = v < -128 ? -128 : v > 127 ? 127 : v;
      }
    }
  }

  // ------------------------------------------------------------ output

  private conv(v: number): number {
    return this.signed ? v & 0xff : v + 128;
  }

  /** Converts the luma block in the block buffer into output words (output stage). */
  private startOutput(): void {
    const y = this.buf;
    const st = this.stage;
    let n = 0;
    this.bufOutputting = true;
    if (this.depth === 1) {
      for (let i = 0; i < 64; i += 4) {
        st[n++] = (this.conv(y[i]) | (this.conv(y[i + 1]) << 8) | (this.conv(y[i + 2]) << 16) | (this.conv(y[i + 3]) << 24)) >>> 0;
      }
    } else if (this.depth === 0) {
      for (let i = 0; i < 64; i += 8) {
        let w = 0;
        for (let j = 0; j < 8; j++) {
          let q = this.signed ? ((y[i + j] + 8) >> 4) & 15 : (this.conv(y[i + j]) + 8) >> 4;
          if (q > 15) q = 15;
          w |= q << (j * 4);
        }
        st[n++] = w >>> 0;
      }
    } else if (this.depth === 3) {
      const yb = this.bufIdx - B_Y1;
      const b15 = this.bit15 ? 0x8000 : 0;
      for (let py = 0; py < 8; py++) {
        for (let px = 0; px < 8; px += 2) {
          let w = 0;
          for (let j = 0; j < 2; j++) {
            const ci = ((yb >> 1) * 8 + py) >> 1 << 3 | (((yb & 1) * 8 + px + j) >> 1);
            w |= (this.rgb15(y[py * 8 + px + j], this.cr[ci], this.cb[ci]) | b15) << (j * 16);
          }
          st[n++] = w >>> 0;
        }
      }
    } else {
      // 24-bit: Y1..Y3 are collected, Y4 emits the whole macroblock in raster order.
      const yb = this.bufIdx - B_Y1;
      for (let py = 0; py < 8; py++)
        for (let px = 0; px < 8; px++) this.ymb[((yb >> 1) * 8 + py) * 16 + (yb & 1) * 8 + px] = y[py * 8 + px];
      if (this.bufIdx !== B_Y4) {
        this.stageLen = 0;
        this.stagePos = 0;
        return;
      }
      let acc = 0;
      let nb = 0;
      for (let i = 0; i < 256; i++) {
        const ci = ((i >> 5) << 3) | ((i & 15) >> 1);
        const c = this.rgb24(this.ymb[i], this.cr[ci], this.cb[ci]);
        for (let b = 0; b < 3; b++) {
          acc |= ((c >> (b * 8)) & 0xff) << (nb * 8);
          if (++nb === 4) {
            st[n++] = acc >>> 0;
            acc = 0;
            nb = 0;
          }
        }
      }
    }
    this.stageLen = n;
    this.stagePos = 0;
  }

  private static gTerm(cr: number, cb: number): number {
    return ((-88 * cb) & ~0x1f) + ((-183 * cr) & ~0x07);
  }

  /** 24-bit pixel: R | G << 8 | B << 16. */
  private rgb24(y: number, cr: number, cb: number): number {
    const r = sat8(y + ((359 * cr + 0x80) >> 8));
    const g = sat8(y + ((Mdec.gTerm(cr, cb) + 0x80) >> 8));
    const b = sat8(y + ((454 * cb + 0x80) >> 8));
    return this.conv(r) | (this.conv(g) << 8) | (this.conv(b) << 16);
  }

  /** 15-bit pixel (without bit 15): one rounding from the unrounded colour sum. */
  private rgb15(y: number, cr: number, cb: number): number {
    return this.c5(y, 359 * cr) | (this.c5(y, Mdec.gTerm(cr, cb)) << 5) | (this.c5(y, 454 * cb) << 10);
  }

  private c5(y: number, term: number): number {
    let v = y * 256 + term;
    if (v < -0x8000) v = -0x8000;
    else if (v > 0x7fff) v = 0x7fff;
    if (this.signed) return ((v + 0x400) >> 11) & 31;
    const q = (v + 0x8400) >> 11;
    return q > 31 ? 31 : q;
  }
}
