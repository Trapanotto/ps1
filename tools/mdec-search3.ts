/** Separable fixed-point IDCT grid on 12-bit odd-dequantised coefficients. */
import { blocks, eval8, evaluate, evalFrame, scale, type Blk } from './mdec-search';
import { c12 } from './mdec-odd';
const pre = new Map<Blk, Int32Array>();
const getc = (b: Blk) => { let c = pre.get(b); if (!c) { c = c12(b); pre.set(b, c); } return c; };
interface P { order: number; m1: number; m2: number; pd1: number; pd2: number; pm: number; s1: number; r1: number; s2: number; r2: number; fin: number }
const rnd: ((x: number) => number)[] = [Math.floor, Math.trunc, (x) => Math.floor(x + 0.5)];
export function mk(p: P) {
  const M1 = scale.map((v) => v >> p.m1), M2 = scale.map((v) => v >> p.m2);
  const t = new Int32Array(64), o = new Int32Array(64); const pm = rnd[p.pm];
  return (b: Blk) => {
    const c = getc(b);
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += pm(((p.order === 0 ? c[z * 8 + a] : c[a * 8 + z]) * M1[z * 8 + s]) / 2 ** p.pd1);
      const v = Math.floor((sum + p.r1) / 2 ** p.s1);
      if (p.order === 0) t[s * 8 + a] = v; else t[a * 8 + s] = v;
    }
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += pm(((p.order === 0 ? t[a * 8 + z] : t[z * 8 + a]) * M2[z * 8 + s]) / 2 ** p.pd2);
      let v = Math.floor((sum + p.r2) / 2 ** p.s2);
      if (p.fin) v = (v + 1) >> 1;
      v = (v << 23) >> 23; v = v < -128 ? -128 : v > 127 ? 127 : v;
      if (p.order === 0) o[a * 8 + s] = v; else o[s * 8 + a] = v;
    }
    return o;
  };
}
if (process.argv.includes('--run')) {
  const res: [number, number, string][] = [];
  for (const order of [0, 1]) for (const m1 of [0, 3, 4]) for (const m2 of [0, 3, 4]) for (const pd1 of [0, 7]) for (const pd2 of [0, 7]) for (const pm of pd1 || pd2 ? [0, 1, 2] : [0]) for (const fin of [0, 1]) {
    // total scale: 1 (coef frac) + (16-m1) + (16-m2) - pd1 - pd2 - s1 - s2 - fin = 0
    const tot = 1 + 32 - m1 - m2 - pd1 - pd2 - fin;
    for (let s1 = 0; s1 <= tot; s1++) {
      const s2 = tot - s1;
      // pass-1 result must fit sensible range: require at least 2 fractional bits kept... allow all
      for (const r1 of s1 ? [0, 2 ** (s1 - 1)] : [0]) for (const r2 of s2 ? [0, 2 ** (s2 - 1)] : [0]) {
        const p: P = { order, m1, m2, pd1, pd2, pm, s1, r1, s2, r2, fin };
        const b8 = eval8(mk(p)); if (b8 > 3) continue;
        res.push([b8, evaluate(mk(p))[1], JSON.stringify(p)]);
      }
    }
  }
  res.sort((a, b) => a[1] - b[1]);
  for (const r of res.slice(0, 25)) console.log(r[0], r[1], r[2]);
}
