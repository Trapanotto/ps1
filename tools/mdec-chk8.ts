import { blocks, coefs, scale } from './mdec-search';
import { model } from './mdec-die2';
import { cur } from './mdec-cur';
const b = blocks[0];
const f = model({ dq: 3, pr: 0, sr1: 0, sr2: 0, order: Number(process.argv[2] ?? 0), m2: 4, fin: 0 });
const o = f(b), oc = cur(b);
const { A } = coefs(b); const c = Array.from(A, (a, i) => (i === 0 ? a : (2 * Math.floor(a / 8) - Math.sign(a)) / 2));
const C = (u: number, x: number) => scale[u * 8 + x] / 65536;
for (let i = 0; i < 64; i++) { const y = i >> 3, x = i & 7; let e = 0; for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) e += c[v * 8 + u] * C(v, y) * C(u, x);
  if (o[i] !== b.hw[i] || oc[i] !== b.hw[i]) console.log(`(${y},${x}) hw ${b.hw[i]} die ${o[i]} cur ${oc[i]} exact ${e.toFixed(3)}`); }
