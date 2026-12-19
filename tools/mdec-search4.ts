/** Die-schedule rounding-mode search on odd-dequantised 12-bit coefficients. */
import { eval8, evaluate, evalFrame, scale, type Blk } from './mdec-search';
import { c12 } from './mdec-odd';
const pre = new Map<Blk, Int32Array>();
const getc = (b: Blk) => { let c = pre.get(b); if (!c) { c = c12(b); pre.set(b, c); } return c; };
const R: ((x: number) => number)[] = [Math.floor, Math.trunc, (x) => Math.floor(x + 0.5), (x) => Math.sign(x) * Math.floor(Math.abs(x) + 0.5)];
export interface P { order: number; m2: number; pd1: number; pd2: number; pm1: number; pm2: number; sr1: number; sr2: number; fin: number }
export function mk(p: P) {
  const M1 = scale.map((v) => v >> 3), M2 = scale.map((v) => v >> p.m2);
  const s1 = 14 - p.pd1 - 7 + 0; // pass1 out exponent target 3 -> 1+13-pd1-s1 = 3
  const sh1 = 1 + 13 - p.pd1 - 3;
  const sh2 = 3 + (16 - p.m2) - p.pd2 - 1;
  const t = new Int32Array(64), o = new Int32Array(64);
  const pm1 = R[p.pm1], pm2 = R[p.pm2], sr1 = R[p.sr1], sr2 = R[p.sr2];
  void s1;
  return (b: Blk) => {
    const c = getc(b);
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += pm1(((p.order === 0 ? c[z * 8 + a] : c[a * 8 + z]) * M1[z * 8 + s]) / 2 ** p.pd1);
      const v = sr1(sum / 2 ** sh1);
      if (p.order === 0) t[s * 8 + a] = v; else t[a * 8 + s] = v;
    }
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += pm2(((p.order === 0 ? t[a * 8 + z] : t[z * 8 + a]) * M2[z * 8 + s]) / 2 ** p.pd2);
      let v = sr2(sum / 2 ** sh2);
      v = p.fin === 0 ? (v + 1) >> 1 : p.fin === 1 ? v >> 1 : p.fin === 2 ? Math.trunc((v + Math.sign(v)) / 2) : Math.trunc(v / 2);
      v = (v << 23) >> 23; v = v < -128 ? -128 : v > 127 ? 127 : v;
      if (p.order === 0) o[a * 8 + s] = v; else o[s * 8 + a] = v;
    }
    return o;
  };
}
if (process.argv.includes('--run')) {
  const res: [number, number, string][] = [];
  for (const order of [0, 1]) for (const m2 of [3, 4]) for (const pd1 of [6, 7, 8]) for (const pd2 of [6, 7, 8])
    for (let pm1 = 0; pm1 < 4; pm1++) for (let pm2 = 0; pm2 < 4; pm2++) for (let sr1 = 0; sr1 < 4; sr1++) for (let sr2 = 0; sr2 < 4; sr2++) for (let fin = 0; fin < 4; fin++) {
      const p: P = { order, m2, pd1, pd2, pm1, pm2, sr1, sr2, fin };
      const f = mk(p); const b8 = eval8(f); if (b8 > 2) continue;
      res.push([b8, -1, JSON.stringify(p)]);
    }
  console.log('candidates', res.length);
  for (const r of res) r[1] = evaluate(mk(JSON.parse(r[2])))[1];
  res.sort((a, b) => a[1] - b[1]);
  for (const r of res.slice(0, 20)) console.log(r[0], r[1], r[2]);
}
