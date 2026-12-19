/** Chroma: estimate hardware Cr/Cb per sample from R-Y, B-Y (luma from the die model), then LSQ-fit coefficients per A. */
import { readFileSync } from 'node:fs';
import { decodePng } from './png';
import { frameBlocks, coefs, scale } from './mdec-search';
import { c12 } from './mdec-odd';
import { die } from './mdec-off';
const ref24 = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-24bit.png')));
const refHalf = (x: number, y: number) => { const i = (y * 1024 + x) * 4; return (ref24.rgba[i] >> 3) | ((ref24.rgba[i + 1] >> 3) << 5) | ((ref24.rgba[i + 2] >> 3) << 10); };
const out = frameBlocks.map((b) => Int32Array.from(die(c12(b), 0, 12, 0)));
const byteAt = (bi: number, y: number): number | null => { const h = refHalf(bi >> 1, y); return bi & 1 ? null : (h & 0xff) - 128; };
const C = (u: number, x: number) => scale[u * 8 + x] / 65536;
function solve(M: number[][], y: number[]): number[] {
  const n = M[0].length; const A = Array.from({ length: n }, () => new Array(n).fill(0)); const b = new Array(n).fill(0);
  for (let r = 0; r < M.length; r++) for (let i = 0; i < n; i++) { b[i] += M[r][i] * y[r]; for (let j = 0; j < n; j++) A[i][j] += M[r][i] * M[r][j]; }
  for (let i = 0; i < n; i++) { let p = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[p][i])) p = r; [A[i], A[p]] = [A[p], A[i]]; [b[i], b[p]] = [b[p], b[i]];
    for (let r = 0; r < n; r++) if (r !== i) { const f = A[r][i] / A[i][i]; for (let j = i; j < n; j++) A[r][j] -= f * A[i][j]; b[r] -= f * b[i]; } }
  return b.map((v, i) => v / A[i][i]);
}
const agg = new Map<number, number[]>(); const dc: number[] = [];
for (let m = 0; m < 300; m++) {
  const mx = Math.floor(m / 15) * 16, my = (m % 15) * 16;
  for (const which of [0, 1]) {
    const k = which === 0 ? 1.40234375 : 1.7734375; const ch = which === 0 ? 0 : 2;
    const est: (number | null)[] = new Array(64).fill(null);
    for (let ci = 0; ci < 64; ci++) {
      const cy = ci >> 3, cx = ci & 7; let s = 0, n = 0;
      for (let d = 0; d < 4; d++) { const py = cy * 2 + (d >> 1), px = cx * 2 + (d & 1);
        const Y = out[m * 6 + 2 + (py >> 3) * 2 + (px >> 3)][(py & 7) * 8 + (px & 7)]; const v = byteAt((mx + px) * 3 + ch, my + py);
        if (v === null || v <= -127 || v >= 126) continue; s += (v - Y) / k; n++; }
      if (n) est[ci] = s / n;
    }
    const b = frameBlocks[m * 6 + which]; const { A } = coefs(b);
    const nz: number[] = []; for (let i = 0; i < 64; i++) if (A[i] !== 0 || i === 0) nz.push(i);
    if (nz.length > 12) continue;
    const M: number[][] = [], y: number[] = [];
    for (let p = 0; p < 64; p++) { if (est[p] === null) continue; M.push(nz.map((kk) => C(kk >> 3, p >> 3) * C(kk & 7, p & 7))); y.push(est[p]!); }
    if (y.length < 40) continue;
    const sol = solve(M, y);
    nz.forEach((kk, i) => { if (kk === 0) { dc.push(sol[i] - A[0]); return; } if (!agg.has(A[kk])) agg.set(A[kk], []); agg.get(A[kk])!.push(sol[i]); });
  }
}
console.log('DC fit-A mean', (dc.reduce((s, x) => s + x, 0) / dc.length).toFixed(3), dc.length);
for (const [a, v] of [...agg.entries()].sort((x, y) => x[0] - y[0])) if (v.length >= 3) {
  const m = v.reduce((s, x) => s + x, 0) / v.length; let x = Math.floor(a / 4); if (x % 2 === 0 && x) x -= Math.sign(x);
  console.log(`A=${a} A/8=${(a / 8).toFixed(3)} n=${v.length} mean fit=${m.toFixed(3)} odd-model ${(x / 2).toFixed(1)}`);
}
