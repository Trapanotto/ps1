import { blocks, coefs, scale } from './mdec-search';
import { model } from './mdec-die2';
import { cur } from './mdec-cur';
const f = model({ dq: 3, pr: 0, sr1: 0, sr2: 0, order: 0, m2: 4, fin: 0 });
const C = (u: number, x: number) => scale[u * 8 + x] / 65536;
let n = 0, s = 0, s2 = 0, sc = 0;
for (const b of blocks.slice(1, 200)) {
  const { A, qs } = coefs(b); const c = Array.from(A, (a, i) => (i === 0 ? a : (2 * Math.floor(a / 8) - Math.sign(a)) / 2));
  const o = f(b); const oc = cur(b);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { let e = 0; for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) e += c[v * 8 + u] * C(v, y) * C(u, x);
    if (Math.abs(e) < 120) { n++; s += o[y * 8 + x] - e; s2 += (o[y * 8 + x] - e) ** 2; sc += (oc[y * 8 + x] - e) ** 2; } }
}
console.log('die mean', (s / n).toFixed(3), 'rms', Math.sqrt(s2 / n).toFixed(3), 'cur rms', Math.sqrt(sc / n).toFixed(3));
