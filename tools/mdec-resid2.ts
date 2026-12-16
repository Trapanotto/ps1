/** Spread of (hardware - real IDCT) for parametric dequantisation variants (smaller = closer). */
import { readFileSync } from 'node:fs';
const ZZ = [0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
const yd = JSON.parse(readFileSync('out/mdec-ydata.json', 'utf8'));
const yf: (number | null)[][] = JSON.parse(readFileSync('out/mdec-yfull.json', 'utf8'));
const s10 = (v: number) => ((v & 0x3ff) << 22) >> 22;
const C = (u: number, x: number) => (u === 0 ? Math.SQRT1_2 : Math.cos(((2 * x + 1) * u * Math.PI) / 16)) / 2;
const items: { A: number[]; idx: number[]; dc: number; hw: (number | null)[] }[] = [];
for (let m = 0; m < 300; m++) for (let yb = 0; yb < 4; yb++) {
  const b: number[] = yd.blocks[m * 6 + 2 + yb]; const qs = b[0] >> 10; let k = 0;
  const A: number[] = [], idx: number[] = [];
  for (let i = 1; i < b.length; i++) { const h2 = b[i]; if (h2 === 0xfe00) break; k += (h2 >> 10) + 1; if (k > 63) break; A.push(s10(h2) * yd.qtY[k] * qs); idx.push(ZZ[k]); }
  items.push({ A, idx, dc: s10(b[0]) * yd.qtY[0], hw: yf[m * 4 + yb] });
}
function spread(f: (A: number) => number): string {
  let out = 0, s2 = 0, n = 0;
  for (const it of items) {
    const co = new Array(64).fill(0); co[0] = it.dc;
    it.A.forEach((a, i) => (co[it.idx[i]] = f(a)));
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) {
      const v = it.hw[y * 8 + x]; if (v === null) continue;
      let s = 0; for (let v2 = 0; v2 < 8; v2++) for (let u = 0; u < 8; u++) s += co[v2 * 8 + u] * C(v2, y) * C(u, x);
      const r = v - s; if (Math.abs(r) > 0.5) out++; s2 += r * r; n++;
    }
  }
  return `out=${out} rms=${Math.sqrt(s2 / n).toFixed(4)}`;
}
const fs: [string, (A: number) => number][] = [];
for (let f = 0; f <= 6; f++) {
  const d = 2 ** f;
  fs.push([`floor f${f}`, (A) => Math.floor(A / d) * d / 8]);
  fs.push([`floor+half f${f}`, (A) => (Math.floor(A / d) + 0.5) * d / 8]);
  fs.push([`trunc f${f}`, (A) => Math.trunc(A / d) * d / 8]);
  fs.push([`trunc+half(sm) f${f}`, (A) => A === 0 ? 0 : Math.sign(A) * (Math.floor(Math.abs(A) / d) + 0.5) * d / 8]);
  fs.push([`round f${f}`, (A) => Math.round(A / d) * d / 8]);
}
const odd = (t: number) => (t !== 0 && (t & 1) === 0 ? t - Math.sign(t) : t);
fs.push(['mpeg trunc+odd', (A) => odd(Math.trunc(A / 8))]);
fs.push(['mpeg round+odd', (A) => odd(Math.trunc((A + 4 * Math.sign(A)) / 8))]);
fs.push(['mpeg floor+odd', (A) => odd(Math.floor(A / 8))]);
fs.push(['mpeg round+odd(away)', (A) => { const t = Math.trunc((A + 4 * Math.sign(A)) / 8); return t !== 0 && (t & 1) === 0 ? t + Math.sign(t) : t; }]);
fs.push(['mednafen', (A) => Math.floor(A / 8) + (A ? (A < 0 ? 0.5 : -0.5) : 0)]);
for (const [n, f] of fs) console.log(n.padEnd(22), spread(f));
{
  const sum = new Array(64).fill(0), cnt = new Array(64).fill(0);
  for (const it of items) {
    const co = new Array(64).fill(0); co[0] = it.dc; it.A.forEach((a, i) => (co[it.idx[i]] = Math.floor(a / 4) * 4 / 8));
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { const v = it.hw[y * 8 + x]; if (v === null) continue;
      let s = 0; for (let v2 = 0; v2 < 8; v2++) for (let u = 0; u < 8; u++) s += co[v2 * 8 + u] * C(v2, y) * C(u, x);
      sum[y * 8 + x] += v - s; cnt[y * 8 + x]++; }
  }
  console.log('mean residual per pixel position (floor f2)');
  for (let y = 0; y < 8; y++) console.log(Array.from({ length: 8 }, (_, x) => (sum[y * 8 + x] / cnt[y * 8 + x]).toFixed(3).padStart(7)).join(''));
}
