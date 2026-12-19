/** Least-squares effective coefficient values for sparse luma blocks of mdec/frame (from out/mdec-yfull.json). */
import { blocks, coefs, scale } from './mdec-search';
const C = (u: number, x: number) => scale[u * 8 + x] / 65536;
function solve(M: number[][], y: number[]): number[] {
  const n = M[0].length; const AtA = Array.from({ length: n }, () => new Array(n).fill(0)); const Aty = new Array(n).fill(0);
  for (let r = 0; r < M.length; r++) for (let i = 0; i < n; i++) { Aty[i] += M[r][i] * y[r]; for (let j = 0; j < n; j++) AtA[i][j] += M[r][i] * M[r][j]; }
  for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(AtA[r][i]) > Math.abs(AtA[p][i])) p = r; [AtA[i], AtA[p]] = [AtA[p], AtA[i]]; [Aty[i], Aty[p]] = [Aty[p], Aty[i]];
    for (let r = 0; r < n; r++) if (r !== i) { const f = AtA[r][i] / AtA[i][i]; for (let j = i; j < n; j++) AtA[r][j] -= f * AtA[i][j]; Aty[r] -= f * Aty[i]; } }
  return Aty.map((v, i) => v / AtA[i][i]);
}
const rows: string[] = [];
for (let bi = 1; bi < blocks.length; bi++) {
  const b = blocks[bi]; const { A, qs } = coefs(b);
  const nz: number[] = []; for (let i = 0; i < 64; i++) if (A[i] !== 0 || i === 0) nz.push(i);
  if (nz.length > 6) continue;
  const M: number[][] = [], y: number[] = [];
  for (let p = 0; p < 64; p++) { const h = b.hw[p]; if (h === null || Math.abs(h) > 120) continue;
    M.push(nz.map((k) => C(k >> 3, p >> 3) * C(k & 7, p & 7))); y.push(h); }
  if (y.length < 48) continue;
  const sol = solve(M, y);
  rows.push(`blk ${bi} qs ${qs} n ${y.length}: ` + nz.map((k, i) => `k${k} A/8=${(k === 0 ? A[0] : A[k] / 8).toFixed(3)} fit=${sol[i].toFixed(3)}`).join(' | '));
}
console.log(rows.length); console.log(rows.slice(0, 60).join('\n'));
// aggregate by A over blocks with <= 12 nonzero
const agg = new Map<number, number[]>();
let dcres: number[] = [];
for (let bi = 1; bi < blocks.length; bi++) {
  const b = blocks[bi]; const { A } = coefs(b);
  const nz: number[] = []; for (let i = 0; i < 64; i++) if (A[i] !== 0 || i === 0) nz.push(i);
  if (nz.length > 12) continue;
  const M: number[][] = [], y: number[] = [];
  for (let p = 0; p < 64; p++) { const h = b.hw[p]; if (h === null || Math.abs(h) > 120) continue; M.push(nz.map((k) => C(k >> 3, p >> 3) * C(k & 7, p & 7))); y.push(h); }
  if (y.length < 40) continue;
  const sol = solve(M, y);
  nz.forEach((k, i) => { if (k === 0) { dcres.push(sol[i] - A[0]); return; } const a = A[k]; if (!agg.has(a)) agg.set(a, []); agg.get(a)!.push(sol[i]); });
}
console.log('DC fit-A mean', (dcres.reduce((s, x) => s + x, 0) / dcres.length).toFixed(3), dcres.length);
for (const [a, v] of [...agg.entries()].sort((x, y) => x[0] - y[0])) if (v.length >= 4) {
  const m = v.reduce((s, x) => s + x, 0) / v.length;
  console.log(`A=${a} A/8=${(a / 8).toFixed(3)} n=${v.length} mean fit=${m.toFixed(3)} (x16-8 model ${(Math.floor(a / 8) - Math.sign(a) * 0.5).toFixed(2)}, trunc ${Math.trunc((a + 4) / 8)})`);
}
