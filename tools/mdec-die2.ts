/**
 * Die datapath model with fixed widths (12-bit coef, 13-bit table pass 1, 12-bit table pass 2,
 * product >> 7, 17-bit sums, >> 4 to 13 bits, >> 7 to 10 bits, final (v+1)>>1) and searchable
 * rounding modes for the dequantisation, the product truncation and the sum truncation.
 */
import { blocks, coefs, eval8, evaluate, evalFrame, scale, type Blk } from './mdec-search';

const wrap = (v: number, bits: number) => { const m = 2 ** bits; return ((((v % m) + m) % m) + m / 2) % m - m / 2; };
const rnd: ((x: number) => number)[] = [Math.floor, Math.trunc, (x) => Math.floor(x + 0.5), (x) => Math.sign(x) * Math.floor(Math.abs(x) + 0.5), Math.ceil];
const dqs: [string, (A: number) => number][] = [
  ['trunc A/4', (A) => Math.trunc(A / 4)],
  ['floor A/4', (A) => Math.floor(A / 4)],
  ['round A/4', (A) => Math.floor(A / 4 + 0.5)],
  ['2fl(A/8)-sgn', (A) => 2 * Math.floor(A / 8) - Math.sign(A)],
  ['2tr(A/8)', (A) => 2 * Math.trunc(A / 8)],
  ['2tr((A+4)/8)', (A) => 2 * Math.trunc((A + 4) / 8)],
  ['2tr(A/8)+sgn', (A) => 2 * Math.trunc(A / 8) + Math.sign(A)],
  ['2fl(A/8)+1', (A) => (A ? 2 * Math.floor(A / 8) + 1 : 0)],
  ['2tr(A/8)-sgn', (A) => 2 * Math.trunc(A / 8) - Math.sign(A)],
  ['odd fl(A/4)', (A) => { let x = Math.floor(A / 4); if (x % 2 === 0 && x !== 0) x -= Math.sign(x); return x; }],
];
export interface P { dq: number; pr: number; sr1: number; sr2: number; order: number; m2: number; fin: number }
export function model(p: P) {
  const M1 = scale.map((v) => v >> 3), M2 = scale.map((v) => v >> p.m2);
  const c = new Int32Array(64), t = new Int32Array(64), o = new Int32Array(64);
  const pr = rnd[p.pr], sr1 = rnd[p.sr1], sr2 = rnd[p.sr2], dq = dqs[p.dq][1];
  const ps2 = 7 - (4 - p.m2);
  return (b: Blk) => {
    const { A, qs, ci } = coefs(b);
    for (let i = 0; i < 64; i++) {
      const v = qs === 0 ? ci[i] * 4 : i === 0 ? A[0] * 2 : dq(A[i]);
      c[i] = v < -2048 ? -2048 : v > 2047 ? 2047 : v;
    }
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += pr(((p.order === 0 ? c[z * 8 + a] : c[a * 8 + z]) * M1[z * 8 + s]) / 128);
      const v = wrap(sr1(wrap(sum, 17) / 16), 13);
      if (p.order === 0) t[s * 8 + a] = v; else t[a * 8 + s] = v;
    }
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += pr(((p.order === 0 ? t[a * 8 + z] : t[z * 8 + a]) * M2[z * 8 + s]) / 2 ** ps2);
      let v = wrap(sr2(wrap(sum, 17) / 128), 10);
      v = p.fin === 0 ? (v + 1) >> 1 : p.fin === 1 ? v >> 1 : Math.trunc((v + Math.sign(v)) / 2);
      v = (v << 23) >> 23;
      v = v < -128 ? -128 : v > 127 ? 127 : v;
      if (p.order === 0) o[a * 8 + s] = v; else o[s * 8 + a] = v;
    }
    return o;
  };
}

if (process.argv.includes('--search')) {
  const res: [number, number, string][] = [];
  for (let dq = 0; dq < dqs.length; dq++) for (let pr = 0; pr < rnd.length; pr++) for (let sr1 = 0; sr1 < rnd.length; sr1++)
    for (let sr2 = 0; sr2 < rnd.length; sr2++) for (const order of [0, 1]) for (const m2 of [3, 4]) for (const fin of [0, 1, 2]) {
      const p: P = { dq, pr, sr1, sr2, order, m2, fin };
      const b8 = eval8(model(p));
      res.push([b8, -1, JSON.stringify(p)]);
    }
  res.sort((a, b) => a[0] - b[0]);
  const top = res.slice(0, 40);
  for (const r of top) { r[1] = evalFrame(model(JSON.parse(r[2]))); }
  top.sort((a, b) => a[0] * 1e6 + a[1] - b[0] * 1e6 - b[1]);
  for (const r of top) console.log(r[0], r[1], r[2]);
}
