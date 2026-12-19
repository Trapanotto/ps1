/**
 * IDCT model search on the mdec/8bit block (exact bytes) and the mdec/frame inferred luma (out/mdec-yfull.json).
 *   npx vite-node tools/mdec-search.ts
 */
import { readFileSync } from 'node:fs';
const ZZ = [0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
const s10 = (v: number) => ((v & 0x3ff) << 22) >> 22;

export interface Blk { raw: number[]; qt: number[]; hw: (number | null)[] }
export const blocks: Blk[] = [];
// 8bit test block
{
  const w: number[] = JSON.parse(readFileSync('out/mdec-8bit.json', 'utf8')).writes;
  const qt: number[] = []; for (let j = 1; j <= 16; j++) for (let b = 0; b < 4; b++) qt.push((w[j] >>> (b * 8)) & 0xff);
  const hw: number[] = []; for (let j = 67; j < w.length; j++) hw.push(w[j] & 0xffff, w[j] >>> 16);
  const ref: number[] = [];
  for (const l of readFileSync('roms/ps1-tests/mdec/8bit/psx.log', 'utf8').split('\n')) { const m = /^\s+[0-9a-f]+: ((?:[0-9a-f]{2} )+)/.exec(l); if (m) ref.push(...m[1].trim().split(' ').map((x) => parseInt(x, 16))); }
  blocks.push({ raw: hw, qt, hw: ref.map((r) => r - 128) });
}
export const scale: number[] = [];
{
  const w: number[] = JSON.parse(readFileSync('out/mdec-8bit.json', 'utf8')).writes;
  for (let j = 34; j < 66; j++) scale.push((w[j] << 16) >> 16, w[j] >> 16);
}
{
  const yd = JSON.parse(readFileSync('out/mdec-ydata.json', 'utf8'));
  const yf: (number | null)[][] = JSON.parse(readFileSync('out/mdec-yfull.json', 'utf8'));
  for (let m = 0; m < 300; m++) for (let yb = 0; yb < 4; yb++) blocks.push({ raw: yd.blocks[m * 6 + 2 + yb], qt: yd.qtY, hw: yf[m * 4 + yb] });
}

/** Dequantised coefficients: raw products A (c*q*qs) for AC, DC c*q0; returned in raster order. */
export function coefs(b: Blk): { A: Int32Array; qs: number; ci: Int32Array } {
  const A = new Int32Array(64), ci = new Int32Array(64);
  const qs = b.raw[0] >> 10;
  A[0] = s10(b.raw[0]) * b.qt[0]; ci[0] = s10(b.raw[0]);
  let k = 0;
  for (let i = 1; i < b.raw.length; i++) {
    const h = b.raw[i]; if (h === 0xfe00) break;
    k += (h >> 10) + 1; if (k > 63) break;
    A[ZZ[k]] = s10(h) * b.qt[k] * qs; ci[ZZ[k]] = s10(h);
    if (k === 63) break;
  }
  return { A, qs, ci };
}

export function evaluate(f: (b: Blk) => ArrayLike<number>, verbose = false): [number, number] {
  let bad8 = 0, badF = 0, n = 0;
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]; const o = f(b);
    for (let j = 0; j < 64; j++) {
      const h = b.hw[j]; if (h === null || h === undefined) continue;
      if (i > 0) n++;
      if (o[j] !== h) { if (i === 0) bad8++; else badF++; }
    }
  }
  if (verbose) console.log(`8bit ${bad8}/64  frame ${badF}/${n}`);
  return [bad8, badF];
}

// ---- full-frame evaluation against the 24-bit VRAM reference (all blocks incl. chroma)
import { decodePng } from './png';
const ref24 = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-24bit.png')));
export const frameBlocks: Blk[] = [];
{
  const yd = JSON.parse(readFileSync('out/mdec-ydata.json', 'utf8'));
  for (let i = 0; i < 1800; i++) frameBlocks.push({ raw: yd.blocks[i], qt: i % 6 < 2 ? yd.qtC : yd.qtY, hw: [] });
}
const refHalf = (x: number, y: number) => { const i = (y * 1024 + x) * 4; return (ref24.rgba[i] >> 3) | ((ref24.rgba[i + 1] >> 3) << 5) | ((ref24.rgba[i + 2] >> 3) << 10); };
const sat8 = (v: number) => { v = (v << 23) >> 23; return v < -128 ? -128 : v > 127 ? 127 : v; };
/** Returns number of 24-bit pixels with any differing known bit. */
export function evalFrame(f: (b: Blk) => ArrayLike<number>): number {
  const out = frameBlocks.map((b) => Int32Array.from(f(b)));
  let bad = 0;
  for (let m = 0; m < 300; m++) {
    const mx = Math.floor(m / 15) * 16, my = (m % 15) * 16;
    const cr = out[m * 6], cb = out[m * 6 + 1];
    for (let py = 0; py < 16; py++) for (let px = 0; px < 16; px++) {
      const Y = out[m * 6 + 2 + (py >> 3) * 2 + (px >> 3)][(py & 7) * 8 + (px & 7)];
      const ci = (py >> 1) * 8 + (px >> 1); const R = cr[ci], B = cb[ci];
      const ch = [sat8(Y + ((359 * R + 0x80) >> 8)), sat8(Y + (((((-88 * B) & ~0x1f) + ((-183 * R) & ~7)) + 0x80) >> 8)), sat8(Y + ((454 * B + 0x80) >> 8))];
      let pb = false;
      for (let c = 0; c < 3; c++) {
        const bi = (mx + px) * 3 + c; const h = refHalf(bi >> 1, my + py); const v = (ch[c] + 128) & 0xff;
        if (bi & 1 ? (v & 0x7f) !== ((h >> 8) & 0x7f) : v !== (h & 0xff)) pb = true;
      }
      if (pb) bad++;
    }
  }
  return bad;
}

/** Mismatches on the mdec/8bit block only. */
export function eval8(f: (b: Blk) => ArrayLike<number>): number {
  const b = blocks[0]; const o = f(b); let bad = 0;
  for (let j = 0; j < 64; j++) if (o[j] !== b.hw[j]) bad++;
  return bad;
}
