/** Die schedule with sign-magnitude style options + offsets. */
import { blocks } from './mdec-search';
import { c12 } from './mdec-odd';
import { scale } from './mdec-search';
const M1 = scale.map((v) => v >> 3), M2 = scale.map((v) => v >> 4);
const cs = blocks.map((b) => c12(b));
const t = new Int32Array(64), o = new Int32Array(64);
const tr = (x: number, s: number) => (x >= 0 ? x >> s : -((-x) >> s));
export interface Q { pm1: number; pm2: number; s1: number; s2: number; r1: number; r2: number; fin: number }
export function run(c: Int32Array, q: Q, out = o) {
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
    let sum = 0;
    for (let z = 0; z < 8; z++) { const p = c[z * 8 + a] * M1[z * 8 + s]; sum += q.pm1 ? tr(p, 7) : p >> 7; }
    sum += q.r1 * (sum < 0 && q.s1 === 2 ? -1 : 1);
    t[s * 8 + a] = q.s1 ? tr(sum, 4) : sum >> 4;
  }
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
    let sum = 0;
    for (let z = 0; z < 8; z++) { const p = t[a * 8 + z] * M2[z * 8 + s]; sum += q.pm2 ? tr(p, 7) : p >> 7; }
    sum += q.r2 * (sum < 0 && q.s2 === 2 ? -1 : 1);
    let v = q.s2 ? tr(sum, 7) : sum >> 7;
    v = q.fin === 0 ? (v + 1) >> 1 : q.fin === 1 ? v >> 1 : q.fin === 2 ? tr(v + Math.sign(v), 1) : tr(v, 1);
    v = (v << 23) >> 23;
    out[a * 8 + s] = v < -128 ? -128 : v > 127 ? 127 : v;
  }
  return out;
}
export function score(q: Q, lim = blocks.length): [number, number, number, number] {
  let bad = 0, pos = 0, neg = 0, b8 = 0;
  for (let bi = 0; bi < lim; bi++) { const b = blocks[bi]; const out = run(cs[bi], q);
    for (let i = 0; i < 64; i++) { const h = b.hw[i]; if (h === null || out[i] === h) continue; if (bi === 0) { b8++; continue; } bad++; if (h < out[i]) pos++; else neg++; } }
  return [bad, b8, pos, neg];
}
if (process.argv.includes('--run')) {
  const res: [number[], string][] = [];
  for (const pm1 of [0, 1]) for (const pm2 of [0, 1]) for (const s1 of [0, 1, 2]) for (const s2 of [0, 1, 2]) for (const fin of [0, 1, 2, 3])
    for (const r1 of [0, 4, 8, 12, 15]) for (const r2 of [0, 16, 32, 48, 64, 80, 96, 112, 127]) {
      const q: Q = { pm1, pm2, s1, s2, r1, r2, fin };
      res.push([score(q, 250), JSON.stringify(q)]);
    }
  res.sort((a, b) => a[0][0] - b[0][0]);
  for (const r of res.slice(0, 15)) console.log(score(JSON.parse(r[1])).join(' '), r[1]);
}
