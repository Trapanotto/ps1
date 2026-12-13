/**
 * MDEC: macroblock decoder (RLE + dequant + IDCT + YUV->RGB).
 *
 * Decoding is instantaneous: decoded words are available in the output FIFO as
 * soon as the input halfwords of a block have been received. Behaviour pinned
 * down with the ps1-tests mdec programs (real console references):
 *  - a block ends when its 64th coefficient (k = 63) has been received or an
 *    EOB (0xFE00) arrives; 0xFE00 halfwords between blocks are skipped;
 *  - 15-bit output is block ordered (Y1..Y4 as consecutive 8x8 blocks, 32 words
 *    each), available as soon as each Y block is decoded; 24-bit output is a
 *    raster 16x16 macroblock (192 words) available after the last Y block;
 *  - 4-bit mono output rounds ((v + 8) >> 4, saturating).
 * The IDCT is a two pass fixed point matrix multiply fitted against real
 * hardware output (bit exact for most, not all, pixels: the exact hardware
 * rounding is not known).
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

/** Cycles after a CPU read that empties the output FIFO during which the empty flag still reads 0. */
const EMPTY_LAG = 2000;

function signed10(v: number): number {
  return ((v & 0x3ff) << 22) >> 22;
}

export class Mdec implements MmioDevice, DmaPort {
  /** Quantisation tables in zig-zag (stream) order. */
  readonly qtY = new Uint8Array(64);
  readonly qtC = new Uint8Array(64);
  /** IDCT scale table (64 signed halfwords). */
  readonly scale = new Int16Array(64);
  /** Pre-shifted copies of the scale table for the two IDCT passes. */
  private readonly sc1 = new Int32Array(64);
  private readonly sc2 = new Int32Array(64);

  // status
  private depth = 0; // 0=4bit 1=8bit 2=24bit 3=15bit
  private signed = false;
  private bit15 = false;
  private enableIn = false;
  private enableOut = false;

  // command state
  private state = ST_IDLE;
  private remaining = 0; // words
  private qtColor = false;
  private tblPos = 0; // bytes (qtable) or halfwords (scale) received

  // block decoder state
  private inBlock = false;
  private blockIdx = 0; // 0=Cr 1=Cb 2..5=Y1..Y4 (colour); 0 for mono
  private k = 0;
  private qs = 0;
  private curQt: Uint8Array = this.qtY;
  private readonly coef = new Int32Array(64);
  private readonly tmp = new Int32Array(64);
  private readonly yuv = new Int32Array(6 * 64);
  private readonly stage = new Uint8Array(768);

  // output FIFO (growable ring)
  private out = new Uint32Array(1 << 14);
  private outHead = 0;
  private outCount = 0;
  /** Words consumed from the FIFO (for macroblock position tracking). */
  private rdWords = 0;
  /** sched.now until which the empty flag still reads "not empty" after a CPU read. */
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
    this.sc1.fill(0);
    this.sc2.fill(0);
    this.emptyLagUntil = 0;
  }

  private softReset(): void {
    this.depth = 0;
    this.signed = false;
    this.bit15 = false;
    this.state = ST_IDLE;
    this.remaining = 0;
    this.inBlock = false;
    this.blockIdx = 0;
    this.outHead = 0;
    this.outCount = 0;
    this.rdWords = 0;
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

  status(): number {
    let s = this.state !== ST_IDLE && this.remaining > 0 ? (this.remaining - 1) & 0xffff : 0xffff;
    const b = this.blockIdx < 2 ? 4 + this.blockIdx : this.blockIdx - 2;
    s |= b << 16;
    if (this.bit15) s |= 1 << 23;
    if (this.signed) s |= 1 << 24;
    s |= this.depth << 25;
    // Data-out request: the real FIFO drops the request a few words before it runs dry.
    const cnt = this.outCount;
    if (this.enableOut && (this.state === ST_DECODE ? cnt >= 26 : cnt > 1)) s |= 1 << 27;
    if (this.enableIn && this.state !== ST_IDLE) s |= 1 << 28;
    if (this.state !== ST_IDLE || cnt > 0) s |= 1 << 29;
    if (cnt === 0 && !(this.sched !== null && this.sched.now < this.emptyLagUntil)) s |= 1 << 31;
    return s >>> 0;
  }

  /** DREQ for DMA channel 0 (MDEC in): the controller can accept words. */
  dmaInRequest(): boolean {
    return this.enableIn;
  }

  /** DREQ for DMA channel 1 (MDEC out): decoded words are available. */
  dmaOutRequest(): boolean {
    return this.enableOut && this.outCount > 0;
  }

  // ------------------------------------------------------------ DMA

  /** CPU read of the data register: the empty flag lags behind briefly. */
  private cpuDataRead(): number {
    let v: number;
    if (this.depth === 3 && this.outCount > 0) {
      // Observed on hardware: CPU reads of 15-bit data see 8x8 block order (Y1..Y4 as consecutive
      // blocks), DMA reads see the 16x16 raster. Re-map within the macroblock.
      const q = this.rdWords & 127;
      const blk = q >> 5;
      const m = ((((blk >> 1) * 8 + ((q >> 2) & 7)) * 8) + (blk & 1) * 4 + (q & 3)) - q;
      const mask = this.out.length - 1;
      v = this.out[(this.outHead + m) & mask];
      this.dmaRead();
    } else v = this.dmaRead();
    if (this.outCount === 0 && this.sched !== null) this.emptyLagUntil = this.sched.now + EMPTY_LAG;
    return v;
  }

  dmaRead(): number {
    if (this.outCount === 0) return 0;
    const v = this.out[this.outHead];
    this.rdWords++;
    this.outHead = (this.outHead + 1) & (this.out.length - 1);
    this.outCount--;
    return v;
  }

  dmaWrite(value: number): void {
    value >>>= 0;
    switch (this.state) {
      case ST_IDLE:
        this.command(value);
        return;
      case ST_DECODE:
        this.pushHalfword(value & 0xffff);
        this.pushHalfword(value >>> 16);
        break;
      case ST_QTABLE:
        this.writeQt(value);
        break;
      case ST_SCALE: {
        this.scale[this.tblPos++] = (value << 16) >> 16;
        this.scale[this.tblPos++] = value >> 16;
        break;
      }
      default:
        break;
    }
    if (--this.remaining <= 0) {
      if (this.state === ST_SCALE) this.scaleChanged();
      this.state = ST_IDLE;
      this.remaining = 0;
      this.inBlock = false;
    }
  }

  private scaleChanged(): void {
    for (let i = 0; i < 64; i++) {
      this.sc1[i] = this.scale[i] >> IDCT_SCS1;
      this.sc2[i] = this.scale[i] >> IDCT_SCS2;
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
        this.inBlock = false;
        this.blockIdx = 0;
        break;
      case 2:
        this.state = ST_QTABLE;
        this.qtColor = (w & 1) !== 0;
        this.remaining = this.qtColor ? 32 : 16;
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
  }

  // ------------------------------------------------------------ block decoding

  private store(val: number, idx: number): void {
    if (val < -0x400) val = -0x400;
    else if (val > 0x3ff) val = 0x3ff;
    this.coef[this.qs === 0 ? idx : ZIGZAG[idx]] = val;
  }

  private pushHalfword(h: number): void {
    if (!this.inBlock) {
      if (h === 0xfe00) return; // padding between blocks
      this.coef.fill(0);
      this.qs = (h >> 10) & 0x3f;
      const mono = this.depth < 2;
      this.curQt = !mono && this.blockIdx < 2 ? this.qtC : this.qtY;
      const val = this.qs === 0 ? signed10(h) * 2 : signed10(h) * this.curQt[0];
      this.k = 0;
      this.store(val, 0);
      this.inBlock = true;
      return;
    }
    this.k += ((h >> 10) & 0x3f) + 1;
    if (this.k >= 64) {
      this.inBlock = false;
      this.finishBlock();
      return;
    }
    const s = signed10(h);
    const val = this.qs === 0 ? s * 2 : (s * this.curQt[this.k] * this.qs) >> 3;
    this.store(val, this.k);
    if (this.k === 63) {
      this.inBlock = false;
      this.finishBlock();
    }
  }

  /** Two pass fixed point IDCT of this.coef into dst[dOff..dOff+63] (signed, saturated to -128..127). */
  private idct(dst: Int32Array, dOff: number): void {
    const coef = this.coef;
    const tmp = this.tmp;
    const s1 = this.sc1;
    const s2 = this.sc2;
    // Pass 1 runs on the transposed coefficient matrix.
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 8; y++) {
        let sum = 0;
        for (let z = 0; z < 8; z++) sum += (coef[y * 8 + z] * s1[x + z * 8]) >> IDCT_P1;
        let v = sum + IDCT_R1;
        v = v >= 0 ? v >> IDCT_S1 : -(-v >> IDCT_S1);
        tmp[x + y * 8] = v < -IDCT_CL ? -IDCT_CL : v > IDCT_CL - 1 ? IDCT_CL - 1 : v;
      }
    }
    for (let x = 0; x < 8; x++) {
      for (let y = 0; y < 8; y++) {
        let sum = 0;
        for (let z = 0; z < 8; z++) sum += (tmp[y + z * 8] * s2[x + z * 8]) >> IDCT_P2;
        let o = ((sum + IDCT_R2) >> IDCT_S2 << 23) >> 23;
        if (o < -128) o = -128;
        else if (o > 127) o = 127;
        dst[dOff + y + x * 8] = o;
      }
    }
  }

  private finishBlock(): void {
    if (this.depth < 2) {
      this.idct(this.yuv, 0);
      this.outputMono();
      return;
    }
    const bi = this.blockIdx;
    this.idct(this.yuv, bi * 64);
    if (bi === 5) {
      if (this.depth === 3) this.outputColour15();
      else this.outputColour24();
    }
    this.blockIdx = bi === 5 ? 0 : bi + 1;
  }

  private conv(c: number): number {
    return this.signed ? c & 0xff : c + 128;
  }

  private pushWord(w: number): void {
    if (this.outCount === this.out.length) {
      const n = new Uint32Array(this.out.length * 2);
      for (let i = 0; i < this.outCount; i++) n[i] = this.out[(this.outHead + i) & (this.out.length - 1)];
      this.out = n;
      this.outHead = 0;
    }
    this.out[(this.outHead + this.outCount) & (this.out.length - 1)] = w >>> 0;
    this.outCount++;
  }

  private outputMono(): void {
    const y = this.yuv;
    if (this.depth === 1) {
      for (let i = 0; i < 64; i += 4) {
        this.pushWord(
          this.conv(y[i]) | (this.conv(y[i + 1]) << 8) | (this.conv(y[i + 2]) << 16) | (this.conv(y[i + 3]) << 24),
        );
      }
    } else {
      for (let i = 0; i < 64; i += 8) {
        let w = 0;
        for (let j = 0; j < 8; j++) {
          let n = (this.conv(y[i + j]) + 8) >> 4;
          if (n > 15) n = 15;
          w |= n << (j * 4);
        }
        this.pushWord(w);
      }
    }
  }

  /** Colour conversion of one pixel; returns R | G << 8 | B << 16 (final 0..255 values). */
  private rgb(Y: number, cr: number, cb: number): number {
    let r = Y + ((359 * cr + 0x7f) >> 8);
    let g = Y + ((-88 * cb - 183 * cr + 0x7f) >> 8);
    let b = Y + ((454 * cb + 0x7f) >> 8);
    r = r < -128 ? -128 : r > 127 ? 127 : r;
    g = g < -128 ? -128 : g > 127 ? 127 : g;
    b = b < -128 ? -128 : b > 127 ? 127 : b;
    return this.conv(r) | (this.conv(g) << 8) | (this.conv(b) << 16);
  }

  /** 15-bit: one 8x8 luma block (0..3 = Y1..Y4) -> 32 words, block ordered. */
  private outputBlock15(yb: number): void {
    const yuv = this.yuv;
    const b15 = this.bit15 ? 0x8000 : 0;
    const cOff = (yb >> 1) * 32 + (yb & 1) * 4;
    const yOff = (2 + yb) * 64;
    for (let py = 0; py < 8; py++) {
      for (let px = 0; px < 8; px += 2) {
        let w = 0;
        for (let j = 0; j < 2; j++) {
          const ci = cOff + (py >> 1) * 8 + ((px + j) >> 1);
          const c = this.rgb(yuv[yOff + py * 8 + px + j], yuv[ci], yuv[64 + ci]);
          let r = ((c & 0xff) + 4) >> 3;
          let g = (((c >> 8) & 0xff) + 4) >> 3;
          let b = (((c >> 16) & 0xff) + 4) >> 3;
          if (r > 31) r = 31;
          if (g > 31) g = 31;
          if (b > 31) b = 31;
          w |= (r | (g << 5) | (b << 10) | b15) << (j * 16);
        }
        this.pushWord(w);
      }
    }
  }

  private outputColour15(): void {
    const yuv = this.yuv;
    const b15 = this.bit15 ? 0x8000 : 0;
    for (let py = 0; py < 16; py++) {
      for (let px = 0; px < 16; px += 2) {
        let w = 0;
        for (let j = 0; j < 2; j++) {
          const x = px + j;
          const yb = (py >> 3) * 2 + (x >> 3);
          const ci = (py >> 1) * 8 + (x >> 3) * 4 + ((x & 7) >> 1);
          const c = this.rgb(yuv[(2 + yb) * 64 + (py & 7) * 8 + (x & 7)], yuv[ci], yuv[64 + ci]);
          let r = ((c & 0xff) + 4) >> 3;
          let g = (((c >> 8) & 0xff) + 4) >> 3;
          let b = (((c >> 16) & 0xff) + 4) >> 3;
          if (r > 31) r = 31;
          if (g > 31) g = 31;
          if (b > 31) b = 31;
          w |= (r | (g << 5) | (b << 10) | b15) << (j * 16);
        }
        this.pushWord(w);
      }
    }
  }

  /** 24-bit: the whole 16x16 macroblock in raster order (768 bytes = 192 words). */
  private outputColour24(): void {
    const yuv = this.yuv;
    const st = this.stage;
    let o = 0;
    for (let py = 0; py < 16; py++) {
      for (let px = 0; px < 16; px++) {
        const yb = (py >> 3) * 2 + (px >> 3);
        const Y = yuv[(2 + yb) * 64 + (py & 7) * 8 + (px & 7)];
        const ci = (py >> 1) * 8 + ((px >> 3) * 4) + ((px & 7) >> 1);
        const c = this.rgb(Y, yuv[ci], yuv[64 + ci]);
        st[o++] = c & 0xff;
        st[o++] = (c >> 8) & 0xff;
        st[o++] = (c >> 16) & 0xff;
      }
    }
    for (let i = 0; i < o; i += 4) {
      this.pushWord(st[i] | (st[i + 1] << 8) | (st[i + 2] << 16) | (st[i + 3] << 24));
    }
  }
}

// IDCT fixed point parameters (see header comment).
const IDCT_SCS1 = 2;
const IDCT_SCS2 = 4;
const IDCT_P1 = 10;
const IDCT_S1 = 3;
const IDCT_R1 = 0;
const IDCT_P2 = 3;
const IDCT_S2 = 10;
const IDCT_R2 = 531;
const IDCT_CL = 8192;
