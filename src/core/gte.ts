/**
 * GTE (Geometry Transformation Engine, COP2).
 *
 * Register values returned by readData/readControl are UNSIGNED 32-bit
 * numbers (0..0xFFFFFFFF); 16-bit registers are sign- or zero-extended exactly
 * as the hardware does before being returned. Writes accept any 32-bit value
 * (signed or unsigned).
 *
 * Arithmetic: all intermediate results fit in 53 bits, so plain doubles are
 * exact. 44-bit MAC1..3 accumulation is emulated with explicit overflow checks
 * and sign extension to 44 bits after each partial sum, as on hardware.
 */

const T44 = 17592186044416; // 2^44
const H43 = 8796093022208; // 2^43

/** Sign-extend an exact integer to 44 bits. */
function se44(v: number): number {
  if (v >= -H43 && v < H43) return v;
  let r = v % T44;
  if (r >= H43) r -= T44;
  else if (r < -H43) r += T44;
  return r;
}

/** UNR reciprocal table (psx-spx): unr_table[i] = max(0, (40000h/(i+100h)+1)/2 - 101h), i=0..100h. */
export const UNR_TABLE: Uint8Array = (() => {
  const t = new Uint8Array(0x101);
  for (let i = 0; i <= 0x100; i++) {
    t[i] = Math.max(0, ((Math.floor(0x40000 / (i + 0x100)) + 1) >> 1) - 0x101);
  }
  return t;
})();

const lo = (x: number): number => (x << 16) >> 16;
const hi = (x: number): number => x >> 16;

/** FLAG bits that contribute to the error summary bit 31. */
const FLAG_ERROR_MASK = 0x7f87e000;

export class Gte {
  /** Data registers (cop2r0-31), stored as the value MFC2 returns (except 15, 28, 29). */
  private readonly d = new Int32Array(32);
  /** Control registers (cop2r32-63), stored as CFC2 returns them (except 31). */
  private readonly c = new Int32Array(32);
  private flag = 0;
  /** Scratch 3x3 matrix used by commands. */
  private readonly m = new Int32Array(9);

  reset(): void {
    this.d.fill(0);
    this.c.fill(0);
    this.flag = 0;
  }

  // ---------------------------------------------------------------- registers

  readData(reg: number): number {
    reg &= 31;
    switch (reg) {
      case 15:
        return this.d[14] >>> 0;
      case 28:
      case 29:
        return this.orgb();
      default:
        return this.d[reg] >>> 0;
    }
  }

  writeData(reg: number, value: number): void {
    reg &= 31;
    value |= 0;
    const d = this.d;
    switch (reg) {
      case 1:
      case 3:
      case 5:
      case 8:
      case 9:
      case 10:
      case 11:
        d[reg] = (value << 16) >> 16;
        break;
      case 7:
      case 16:
      case 17:
      case 18:
      case 19:
        d[reg] = value & 0xffff;
        break;
      case 15: // SXYP: push onto the screen XY FIFO
        d[12] = d[13];
        d[13] = d[14];
        d[14] = value;
        break;
      case 28: // IRGB -> IR1..3
        d[28] = value & 0x7fff;
        d[9] = (value & 0x1f) << 7;
        d[10] = ((value >> 5) & 0x1f) << 7;
        d[11] = ((value >> 10) & 0x1f) << 7;
        break;
      case 29: // ORGB read-only
      case 31: // LZCR read-only
        break;
      case 30: // LZCS
        d[30] = value;
        d[31] = Math.clz32(value < 0 ? ~value : value);
        break;
      default:
        d[reg] = value;
    }
  }

  readControl(reg: number): number {
    reg &= 31;
    if (reg === 31) return this.flag >>> 0;
    return this.c[reg] >>> 0;
  }

  writeControl(reg: number, value: number): void {
    reg &= 31;
    value |= 0;
    switch (reg) {
      case 4: // RT33
      case 12: // L33
      case 20: // LB3
      case 26: // H (unsigned in use, but reads back sign-extended)
      case 27: // DQA
      case 29: // ZSF3
      case 30: // ZSF4
        this.c[reg] = (value << 16) >> 16;
        break;
      case 31:
        this.flag = value & 0x7ffff000;
        if (this.flag & FLAG_ERROR_MASK) this.flag |= 0x80000000;
        break;
      default:
        this.c[reg] = value;
    }
  }

  private orgb(): number {
    const d = this.d;
    const c5 = (v: number): number => {
      v >>= 7;
      return v < 0 ? 0 : v > 0x1f ? 0x1f : v;
    };
    return c5(d[9]) | (c5(d[10]) << 5) | (c5(d[11]) << 10);
  }

  // ----------------------------------------------------------------- execute

  /** Execute a GTE command (25-bit command field). Returns its cycle count. */
  execute(command: number): number {
    const shift = command & (1 << 19) ? 12 : 0;
    const lm = (command & (1 << 10)) !== 0;
    const op = command & 0x3f;
    this.flag = 0;
    let cycles: number;
    switch (op) {
      case 0x01:
        this.rtps(0, shift, lm, true);
        cycles = 15;
        break;
      case 0x06:
        this.nclip();
        cycles = 8;
        break;
      case 0x0c:
        this.op(shift, lm);
        cycles = 6;
        break;
      case 0x10:
        this.dpcs(this.d[6], shift, lm);
        cycles = 8;
        break;
      case 0x11:
        this.intpl(shift, lm);
        cycles = 8;
        break;
      case 0x12:
        this.mvmva(command, shift, lm);
        cycles = 8;
        break;
      case 0x13:
        this.ncd(0, shift, lm);
        cycles = 19;
        break;
      case 0x14:
        this.cdp(shift, lm);
        cycles = 13;
        break;
      case 0x16:
        this.ncd(0, shift, lm);
        this.ncd(1, shift, lm);
        this.ncd(2, shift, lm);
        cycles = 44;
        break;
      case 0x1b:
        this.ncc(0, shift, lm);
        cycles = 17;
        break;
      case 0x1c:
        this.cc(shift, lm);
        cycles = 11;
        break;
      case 0x1e:
        this.nc(0, shift, lm);
        cycles = 14;
        break;
      case 0x20:
        this.nc(0, shift, lm);
        this.nc(1, shift, lm);
        this.nc(2, shift, lm);
        cycles = 30;
        break;
      case 0x28:
        this.sqr(shift, lm);
        cycles = 5;
        break;
      case 0x29:
        this.dcpl(shift, lm);
        cycles = 8;
        break;
      case 0x2a:
        this.dpcs(this.d[20], shift, lm);
        this.dpcs(this.d[20], shift, lm);
        this.dpcs(this.d[20], shift, lm);
        cycles = 17;
        break;
      case 0x2d:
        this.avsz3();
        cycles = 5;
        break;
      case 0x2e:
        this.avsz4();
        cycles = 6;
        break;
      case 0x30:
        this.rtps(0, shift, lm, false);
        this.rtps(1, shift, lm, false);
        this.rtps(2, shift, lm, true);
        cycles = 23;
        break;
      case 0x3d:
        this.gpf(shift, lm);
        cycles = 5;
        break;
      case 0x3e:
        this.gpl(shift, lm);
        cycles = 5;
        break;
      case 0x3f:
        this.ncc(0, shift, lm);
        this.ncc(1, shift, lm);
        this.ncc(2, shift, lm);
        cycles = 39;
        break;
      default:
        // Unknown opcode: no effect (FLAG cleared like any command).
        cycles = 2;
        break;
    }
    if (this.flag & FLAG_ERROR_MASK) this.flag |= 0x80000000;
    return cycles;
  }

  // ----------------------------------------------------- arithmetic helpers

  /** 44-bit overflow check of a MAC1..3 partial result; returns it sign-extended to 44 bits. */
  private macOv(i: number, v: number): number {
    if (v >= H43) this.flag |= 1 << (31 - i);
    else if (v < -H43) this.flag |= 1 << (28 - i);
    return se44(v);
  }

  /** Check, shift and store MACi (i=1..3). Returns the stored 32-bit value. */
  private setMac(i: number, v: number, shift: number): number {
    if (v >= H43) this.flag |= 1 << (31 - i);
    else if (v < -H43) this.flag |= 1 << (28 - i);
    if (shift) v = Math.floor(v / 4096);
    const r = v | 0;
    this.d[24 + i] = r;
    return r;
  }

  /** Saturate into IRi (i=1..3). */
  private setIr(i: number, v: number, lm: boolean): void {
    const min = lm ? 0 : -0x8000;
    if (v < min) {
      v = min;
      this.flag |= 1 << (25 - i);
    } else if (v > 0x7fff) {
      v = 0x7fff;
      this.flag |= 1 << (25 - i);
    }
    this.d[8 + i] = v;
  }

  private setMacIr(i: number, v: number, shift: number, lm: boolean): void {
    this.setIr(i, this.setMac(i, v, shift), lm);
  }

  private mac0Ov(v: number): void {
    if (v > 0x7fffffff) this.flag |= 1 << 16;
    else if (v < -0x80000000) this.flag |= 1 << 15;
  }

  private setMac0(v: number): void {
    this.mac0Ov(v);
    this.d[24] = v | 0;
  }

  private setIr0(v: number): void {
    if (v < 0) {
      v = 0;
      this.flag |= 1 << 12;
    } else if (v > 0x1000) {
      v = 0x1000;
      this.flag |= 1 << 12;
    }
    this.d[8] = v;
  }

  private pushSz(v: number): void {
    if (v < 0) {
      v = 0;
      this.flag |= 1 << 18;
    } else if (v > 0xffff) {
      v = 0xffff;
      this.flag |= 1 << 18;
    }
    const d = this.d;
    d[16] = d[17];
    d[17] = d[18];
    d[18] = d[19];
    d[19] = v;
  }

  private pushSxy(x: number, y: number): void {
    if (x < -0x400) {
      x = -0x400;
      this.flag |= 1 << 14;
    } else if (x > 0x3ff) {
      x = 0x3ff;
      this.flag |= 1 << 14;
    }
    if (y < -0x400) {
      y = -0x400;
      this.flag |= 1 << 13;
    } else if (y > 0x3ff) {
      y = 0x3ff;
      this.flag |= 1 << 13;
    }
    const d = this.d;
    d[12] = d[13];
    d[13] = d[14];
    d[14] = (x & 0xffff) | (y << 16);
  }

  private col(v: number, bit: number): number {
    v >>= 4;
    if (v < 0) {
      this.flag |= 1 << bit;
      return 0;
    }
    if (v > 0xff) {
      this.flag |= 1 << bit;
      return 0xff;
    }
    return v;
  }

  private pushRgbFromMac(): void {
    const d = this.d;
    const r = this.col(d[25], 21);
    const g = this.col(d[26], 20);
    const b = this.col(d[27], 19);
    d[20] = d[21];
    d[21] = d[22];
    d[22] = r | (g << 8) | (b << 16) | (d[6] & 0xff000000);
  }

  /** UNR division H/SZ3 used by RTPS/RTPT. */
  private divide(h: number, sz3: number): number {
    if (h < sz3 * 2) {
      const z = Math.clz32(sz3) - 16;
      const n = h * (1 << z);
      let dd = sz3 << z;
      const u = UNR_TABLE[(dd - 0x7fc0) >> 7] + 0x101;
      dd = (0x2000080 - dd * u) >> 8;
      dd = (0x80 + dd * u) >> 8;
      const q = Math.floor((n * dd + 0x8000) / 65536);
      return q > 0x1ffff ? 0x1ffff : q;
    }
    this.flag |= 1 << 17;
    return 0x1ffff;
  }

  /** Load matrix (0=RT, 1=LLM, 2=LCM, 3=garbage) into this.m. */
  private loadMatrix(mx: number): Int32Array {
    const m = this.m;
    const c = this.c;
    if (mx === 3) {
      const r = (this.d[6] & 0xff) << 4;
      m[0] = -r;
      m[1] = r;
      m[2] = this.d[8];
      m[3] = m[4] = m[5] = lo(c[1]); // RT13
      m[6] = m[7] = m[8] = lo(c[2]); // RT22
      return m;
    }
    const b = mx * 8;
    m[0] = lo(c[b]);
    m[1] = hi(c[b]);
    m[2] = lo(c[b + 1]);
    m[3] = hi(c[b + 1]);
    m[4] = lo(c[b + 2]);
    m[5] = hi(c[b + 2]);
    m[6] = lo(c[b + 3]);
    m[7] = hi(c[b + 3]);
    m[8] = lo(c[b + 4]);
    return m;
  }

  /** MAC/IR = (T*1000h + M*V) SAR shift, with 44-bit checks on every partial sum. */
  private mulMatVec(
    m: Int32Array,
    tx: number,
    ty: number,
    tz: number,
    vx: number,
    vy: number,
    vz: number,
    shift: number,
    lm: boolean,
  ): void {
    this.setMacIr(1, this.macOv(1, this.macOv(1, tx * 4096 + m[0] * vx) + m[1] * vy) + m[2] * vz, shift, lm);
    this.setMacIr(2, this.macOv(2, this.macOv(2, ty * 4096 + m[3] * vx) + m[4] * vy) + m[5] * vz, shift, lm);
    this.setMacIr(3, this.macOv(3, this.macOv(3, tz * 4096 + m[6] * vx) + m[7] * vy) + m[8] * vz, shift, lm);
  }

  /** MVMVA with cv=2 (far colour): hardware bug drops T*1000h+M?1*VX from the result (flags only). */
  private mulMatVecBuggy(
    m: Int32Array,
    tx: number,
    ty: number,
    tz: number,
    vx: number,
    vy: number,
    vz: number,
    shift: number,
    lm: boolean,
  ): void {
    const t = [tx, ty, tz];
    for (let i = 0; i < 3; i++) {
      let p = this.macOv(i + 1, t[i] * 4096 + m[i * 3] * vx);
      if (shift) p = Math.floor(p / 4096);
      this.setIr(i + 1, p | 0, false); // flag side effect only
      this.setMacIr(i + 1, this.macOv(i + 1, m[i * 3 + 1] * vy) + m[i * 3 + 2] * vz, shift, lm);
    }
  }

  /** [MAC1..3] = MAC + (FC - MAC) * IR0, then SAR shift. */
  private interpolate(m1: number, m2: number, m3: number, shift: number, lm: boolean): void {
    const c = this.c;
    const d = this.d;
    this.setMacIr(1, c[21] * 4096 - m1, shift, false);
    this.setMacIr(2, c[22] * 4096 - m2, shift, false);
    this.setMacIr(3, c[23] * 4096 - m3, shift, false);
    const ir0 = d[8];
    this.setMacIr(1, d[9] * ir0 + m1, shift, lm);
    this.setMacIr(2, d[10] * ir0 + m2, shift, lm);
    this.setMacIr(3, d[11] * ir0 + m3, shift, lm);
  }

  // ---------------------------------------------------------------- commands

  private rtps(vi: number, shift: number, lm: boolean, last: boolean): void {
    const d = this.d;
    const c = this.c;
    const vxy = d[vi * 2];
    const vx = lo(vxy);
    const vy = hi(vxy);
    const vz = d[vi * 2 + 1];
    const m = this.loadMatrix(0);

    const x = this.macOv(1, this.macOv(1, c[5] * 4096 + m[0] * vx) + m[1] * vy) + m[2] * vz;
    const y = this.macOv(2, this.macOv(2, c[6] * 4096 + m[3] * vx) + m[4] * vy) + m[5] * vz;
    const z = this.macOv(3, this.macOv(3, c[7] * 4096 + m[6] * vx) + m[7] * vy) + m[8] * vz;
    this.setMac(1, x, shift);
    this.setMac(2, y, shift);
    this.setMac(3, z, shift);
    this.setIr(1, d[25], lm);
    this.setIr(2, d[26], lm);

    // IR3: saturation flag judged on (MAC3 unshifted SAR 12), value saturated from MAC3.
    const zs = Math.floor(z / 4096) | 0;
    if (zs < -0x8000 || zs > 0x7fff) this.flag |= 1 << 22;
    const min = lm ? 0 : -0x8000;
    const m3 = d[27];
    d[11] = m3 < min ? min : m3 > 0x7fff ? 0x7fff : m3;

    this.pushSz(zs);
    const hd = this.divide(c[26] & 0xffff, d[19]);

    const sx = hd * d[9] + c[24];
    const sy = hd * d[10] + c[25];
    this.mac0Ov(sx);
    this.mac0Ov(sy);
    this.pushSxy(Math.floor(sx / 65536) | 0, Math.floor(sy / 65536) | 0);

    if (last) {
      const sz = hd * c[27] + c[28];
      this.setMac0(sz);
      this.setIr0(Math.floor(sz / 4096) | 0);
    }
  }

  private nclip(): void {
    const d = this.d;
    const x0 = lo(d[12]);
    const y0 = hi(d[12]);
    const x1 = lo(d[13]);
    const y1 = hi(d[13]);
    const x2 = lo(d[14]);
    const y2 = hi(d[14]);
    this.setMac0(x0 * y1 + x1 * y2 + x2 * y0 - x0 * y2 - x1 * y0 - x2 * y1);
  }

  private op(shift: number, lm: boolean): void {
    const c = this.c;
    const d = this.d;
    const d1 = lo(c[0]);
    const d2 = lo(c[2]);
    const d3 = lo(c[4]);
    const ir1 = d[9];
    const ir2 = d[10];
    const ir3 = d[11];
    this.setMacIr(1, d2 * ir3 - d3 * ir2, shift, lm);
    this.setMacIr(2, d3 * ir1 - d1 * ir3, shift, lm);
    this.setMacIr(3, d1 * ir2 - d2 * ir1, shift, lm);
  }

  private dpcs(rgb: number, shift: number, lm: boolean): void {
    this.interpolate((rgb & 0xff) * 65536, ((rgb >> 8) & 0xff) * 65536, ((rgb >> 16) & 0xff) * 65536, shift, lm);
    this.pushRgbFromMac();
  }

  private intpl(shift: number, lm: boolean): void {
    const d = this.d;
    this.interpolate(d[9] * 4096, d[10] * 4096, d[11] * 4096, shift, lm);
    this.pushRgbFromMac();
  }

  private dcpl(shift: number, lm: boolean): void {
    const d = this.d;
    const rgbc = d[6];
    this.interpolate(
      (rgbc & 0xff) * d[9] * 16,
      ((rgbc >> 8) & 0xff) * d[10] * 16,
      ((rgbc >> 16) & 0xff) * d[11] * 16,
      shift,
      lm,
    );
    this.pushRgbFromMac();
  }

  private mvmva(command: number, shift: number, lm: boolean): void {
    const mx = (command >> 17) & 3;
    const v = (command >> 15) & 3;
    const cv = (command >> 13) & 3;
    const d = this.d;
    const c = this.c;
    let vx: number, vy: number, vz: number;
    if (v === 3) {
      vx = d[9];
      vy = d[10];
      vz = d[11];
    } else {
      vx = lo(d[v * 2]);
      vy = hi(d[v * 2]);
      vz = d[v * 2 + 1];
    }
    const m = this.loadMatrix(mx);
    switch (cv) {
      case 0:
        this.mulMatVec(m, c[5], c[6], c[7], vx, vy, vz, shift, lm);
        break;
      case 1:
        this.mulMatVec(m, c[13], c[14], c[15], vx, vy, vz, shift, lm);
        break;
      case 2:
        this.mulMatVecBuggy(m, c[21], c[22], c[23], vx, vy, vz, shift, lm);
        break;
      default:
        this.mulMatVec(m, 0, 0, 0, vx, vy, vz, shift, lm);
        break;
    }
  }

  /** Light: IR = LLM*V; IR = BK + LCM*IR. */
  private light(vi: number, shift: number, lm: boolean): void {
    const d = this.d;
    const c = this.c;
    this.mulMatVec(this.loadMatrix(1), 0, 0, 0, lo(d[vi * 2]), hi(d[vi * 2]), d[vi * 2 + 1], shift, lm);
    this.mulMatVec(this.loadMatrix(2), c[13], c[14], c[15], d[9], d[10], d[11], shift, lm);
  }

  private nc(vi: number, shift: number, lm: boolean): void {
    this.light(vi, shift, lm);
    this.pushRgbFromMac();
  }

  private ncc(vi: number, shift: number, lm: boolean): void {
    this.light(vi, shift, lm);
    this.colorMul(shift, lm);
  }

  private ncd(vi: number, shift: number, lm: boolean): void {
    this.light(vi, shift, lm);
    const d = this.d;
    const rgbc = d[6];
    this.interpolate(
      (rgbc & 0xff) * d[9] * 16,
      ((rgbc >> 8) & 0xff) * d[10] * 16,
      ((rgbc >> 16) & 0xff) * d[11] * 16,
      shift,
      lm,
    );
    this.pushRgbFromMac();
  }

  private cc(shift: number, lm: boolean): void {
    const d = this.d;
    const c = this.c;
    this.mulMatVec(this.loadMatrix(2), c[13], c[14], c[15], d[9], d[10], d[11], shift, lm);
    this.colorMul(shift, lm);
  }

  private cdp(shift: number, lm: boolean): void {
    const d = this.d;
    const c = this.c;
    this.mulMatVec(this.loadMatrix(2), c[13], c[14], c[15], d[9], d[10], d[11], shift, lm);
    const rgbc = d[6];
    this.interpolate(
      (rgbc & 0xff) * d[9] * 16,
      ((rgbc >> 8) & 0xff) * d[10] * 16,
      ((rgbc >> 16) & 0xff) * d[11] * 16,
      shift,
      lm,
    );
    this.pushRgbFromMac();
  }

  /** MAC = [R*IR1, G*IR2, B*IR3] SHL 4 SAR shift; push colour. */
  private colorMul(shift: number, lm: boolean): void {
    const d = this.d;
    const rgbc = d[6];
    this.setMacIr(1, (rgbc & 0xff) * d[9] * 16, shift, lm);
    this.setMacIr(2, ((rgbc >> 8) & 0xff) * d[10] * 16, shift, lm);
    this.setMacIr(3, ((rgbc >> 16) & 0xff) * d[11] * 16, shift, lm);
    this.pushRgbFromMac();
  }

  private sqr(shift: number, lm: boolean): void {
    const d = this.d;
    const a = d[9];
    const b = d[10];
    const e = d[11];
    this.setMacIr(1, a * a, shift, lm);
    this.setMacIr(2, b * b, shift, lm);
    this.setMacIr(3, e * e, shift, lm);
  }

  private setOtz(v: number): void {
    if (v < 0) {
      v = 0;
      this.flag |= 1 << 18;
    } else if (v > 0xffff) {
      v = 0xffff;
      this.flag |= 1 << 18;
    }
    this.d[7] = v;
  }

  private avsz3(): void {
    const d = this.d;
    const r = this.c[29] * (d[17] + d[18] + d[19]);
    this.setMac0(r);
    this.setOtz(Math.floor(r / 4096) | 0);
  }

  private avsz4(): void {
    const d = this.d;
    const r = this.c[30] * (d[16] + d[17] + d[18] + d[19]);
    this.setMac0(r);
    this.setOtz(Math.floor(r / 4096) | 0);
  }

  private gpf(shift: number, lm: boolean): void {
    const d = this.d;
    const ir0 = d[8];
    const a = d[9];
    const b = d[10];
    const e = d[11];
    this.setMacIr(1, a * ir0, shift, lm);
    this.setMacIr(2, b * ir0, shift, lm);
    this.setMacIr(3, e * ir0, shift, lm);
    this.pushRgbFromMac();
  }

  private gpl(shift: number, lm: boolean): void {
    const d = this.d;
    const ir0 = d[8];
    const a = d[9];
    const b = d[10];
    const e = d[11];
    const k = shift ? 4096 : 1;
    const m1 = d[25] * k;
    const m2 = d[26] * k;
    const m3 = d[27] * k;
    this.setMacIr(1, a * ir0 + m1, shift, lm);
    this.setMacIr(2, b * ir0 + m2, shift, lm);
    this.setMacIr(3, e * ir0 + m3, shift, lm);
    this.pushRgbFromMac();
  }
}
