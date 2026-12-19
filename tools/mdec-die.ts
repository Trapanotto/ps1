/**
 * Die-analysis datapath model (emu-russia notes): 12-bit coefficients, 13x12/13-bit products with
 * the low 7 bits dropped, 17-bit sums, 13-bit intermediate, 10-bit result, final (v+1)>>1.
 */
import { blocks, coefs, evaluate, scale, type Blk } from './mdec-search';

const pre = blocks.map((b) => coefs(b));
const idx = new Map<Blk, number>(blocks.map((b, i) => [b, i]));
const wrap = (v: number, bits: number) => { const m = 2 ** bits; return ((((v % m) + m) % m) + m / 2) % m - m / 2; };

interface P { dqf: number; dqmode: number; order: number; m1: number; m2: number; pd: number; s1: number; s2: number; w: number; fin: number }
function model(p: P) {
  const M1 = scale.map((v) => v >> p.m1), M2 = scale.map((v) => v >> p.m2);
  const c = new Int32Array(64), t = new Int32Array(64), o = new Int32Array(64);
  return (b: Blk) => {
    const { A, qs, ci } = pre[idx.get(b)!];
    for (let i = 0; i < 64; i++) {
      let v: number;
      if (qs === 0) v = ci[i] * 2 * 2 ** p.dqf;
      else if (i === 0) v = A[0] * 2 ** p.dqf;
      else {
        const d = 8 / 2 ** p.dqf;
        v = p.dqmode === 0 ? Math.trunc(A[i] / d) : p.dqmode === 1 ? Math.floor(A[i] / d) : Math.trunc((A[i] + Math.sign(A[i]) * d / 2) / d);
      }
      const L = 2 ** (10 + p.dqf);
      c[i] = v < -L ? -L : v > L - 1 ? L - 1 : v;
    }
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += Math.floor(((p.order === 0 ? c[z * 8 + a] : c[a * 8 + z]) * M1[z * 8 + s]) / 2 ** p.pd);
      if (p.w) sum = wrap(sum, 17);
      const v = wrap(Math.floor(sum / 2 ** p.s1), 13);
      if (p.order === 0) t[s * 8 + a] = v; else t[a * 8 + s] = v;
    }
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += Math.floor(((p.order === 0 ? t[a * 8 + z] : t[z * 8 + a]) * M2[z * 8 + s]) / 2 ** p.pd);
      if (p.w) sum = wrap(sum, 17);
      let v = wrap(Math.floor(sum / 2 ** p.s2), 10);
      v = p.fin === 0 ? (v + 1) >> 1 : p.fin === 1 ? v >> 1 : Math.trunc((v + Math.sign(v)) / 2);
      v = (v << 23) >> 23;
      v = v < -128 ? -128 : v > 127 ? 127 : v;
      if (p.order === 0) o[a * 8 + s] = v; else o[s * 8 + a] = v;
    }
    return o;
  };
}

const res: [number, number, string][] = [];
for (const dqf of [0, 1, 2]) for (const dqmode of [0, 1, 2]) for (const order of [0, 1]) for (const m1 of [3, 4]) for (const m2 of [3, 4])
  for (const pd of [6, 7, 8]) for (const fin of [0, 1, 2]) for (const w of [0, 1]) {
    // total shift: dqf + (16-m1) + (16-m2) - 2pd - s1 - s2 - 1(final) = 0
    const tot = dqf + 32 - m1 - m2 - 2 * pd - 1;
    for (let s1 = 2; s1 <= 6; s1++) {
      const s2 = tot - s1; if (s2 < 0) continue;
      const p: P = { dqf, dqmode, order, m1, m2, pd, s1, s2, w, fin };
      const f = model(p);
      const [b8, bf] = evaluate(f);
      res.push([b8, bf, JSON.stringify(p)]);
    }
  }
res.sort((a, b) => a[0] + a[1] - b[0] - b[1]);
for (const r of res.slice(0, 25)) console.log(r[0], r[1], r[2]);
