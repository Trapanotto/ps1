/** Which single coefficient change explains the mdec/8bit residuals best? */
import { blocks, coefs, scale } from './mdec-search';
const b = blocks[0]; const { A } = coefs(b);
const c = Array.from(A, (a, i) => (i === 0 ? a : Math.trunc((a + 4) / 8)));
const C = (u: number, x: number) => scale[u * 8 + x] / 65536;
const ex = (co: number[]) => { const o: number[] = []; for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { let s = 0; for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) s += co[v * 8 + u] * C(v, y) * C(u, x); o.push(s); } return o; };
const e = ex(c);
const known: number[] = []; for (let i = 0; i < 64; i++) { const h = b.hw[i]!; if (h > -128 && h < 127) known.push(i); }
const r = known.map((i) => b.hw[i]! - e[i]);
console.log('known', known.length, 'rms', Math.sqrt(r.reduce((a, x) => a + x * x, 0) / r.length).toFixed(3));
const res: [number, number, number][] = [];
for (let k = 0; k < 64; k++) { const bk = new Array(64).fill(0); bk[k] = 1; const B = ex(bk); const bv = known.map((i) => B[i]);
  const d = bv.reduce((a, x, j) => a + x * r[j], 0) / bv.reduce((a, x) => a + x * x, 0);
  const rr = r.map((x, j) => x - d * bv[j]); res.push([k, d, Math.sqrt(rr.reduce((a, x) => a + x * x, 0) / rr.length)]); }
res.sort((a, b) => a[2] - b[2]); for (const x of res.slice(0, 8)) console.log(`k=${x[0]} (v${x[0] >> 3},u${x[0] & 7}) coef ${c[x[0]]} delta ${x[1].toFixed(2)} rms ${x[2].toFixed(3)}`);
console.log('coefs'); for (let v = 0; v < 8; v++) console.log(c.slice(v * 8, v * 8 + 8).map((x) => String(x).padStart(6)).join(''));
