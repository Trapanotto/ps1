/** Residual analysis of a model on yfull: error vs exact-value fraction, sign, position. */
import { blocks, scale } from './mdec-search';
import { c12 } from './mdec-odd';
import { mk } from './mdec-search4';
const p = JSON.parse(process.argv.slice(2).filter((a) => a !== '--')[0]);
const f = mk(p);
const C = (u: number, x: number) => scale[u * 8 + x] / 65536;
const byFrac = new Map<number, [number, number, number]>(); // bucket -> [n, +err, -err]
const pos = new Array(64).fill(0), posN = new Array(64).fill(0);
let nErr = 0, n = 0;
for (let bi = 1; bi < blocks.length; bi++) {
  const b = blocks[bi]; const o = f(b); const c = c12(b);
  for (let i = 0; i < 64; i++) { const h = b.hw[i]; if (h === null) continue;
    const y = i >> 3, x = i & 7; let e = 0; for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) e += c[v * 8 + u] * C(v, y) * C(u, x); e /= 2;
    if (Math.abs(e) > 126) continue;
    n++; const fr = Math.floor((e - Math.floor(e)) * 20); const s = byFrac.get(fr) ?? [0, 0, 0]; s[0]++;
    const d = h - o[i]; if (d > 0) s[1]++; else if (d < 0) s[2]++; byFrac.set(fr, s);
    posN[i]++; if (d) { pos[i]++; nErr++; }
  }
}
console.log('errors', nErr, 'of', n);
for (const [k, v] of [...byFrac.entries()].sort((a, b) => a[0] - b[0])) console.log(`frac ${(k / 20).toFixed(2)}: n ${v[0]} hw>model ${v[1]} hw<model ${v[2]}`);
for (let y = 0; y < 8; y++) console.log(pos.slice(y * 8, y * 8 + 8).map((v, x) => (v / posN[y * 8 + x] * 100).toFixed(1).padStart(6)).join(''));
