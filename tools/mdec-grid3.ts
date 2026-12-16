/** Exhaustive search over IDCT models with per-product truncation in both passes. */
import { readFileSync } from 'node:fs';
const ZZ = [0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
const s10 = (v: number) => ((v & 0x3ff) << 22) >> 22;
interface Set { hw: number[]; qt: number[]; px: number[]; val: number[] }
const sets: Set[] = [];
{
  const w: number[] = JSON.parse(readFileSync('out/mdec-8bit.json', 'utf8')).writes;
  const qt: number[] = []; for (let j = 1; j <= 16; j++) for (let b = 0; b < 4; b++) qt.push((w[j] >>> (b * 8)) & 0xff);
  const hw: number[] = []; for (let j = 67; j < w.length; j++) hw.push(w[j] & 0xffff, w[j] >>> 16);
  const ref: number[] = [];
  for (const l of readFileSync('roms/ps1-tests/mdec/8bit/psx.log', 'utf8').split('\n')) { const m = /^\s+[0-9a-f]+: ((?:[0-9a-f]{2} )+)/.exec(l); if (m) ref.push(...m[1].trim().split(' ').map((x) => parseInt(x, 16) - 128)); }
  sets.push({ hw, qt, px: ref.map((_, i) => i), val: ref });
}
const yd = JSON.parse(readFileSync('out/mdec-ydata.json', 'utf8'));
const sc: number[] = yd.sc;
if (process.argv.includes('full')) {
  const yf: (number | null)[][] = JSON.parse(readFileSync('out/mdec-yfull.json', 'utf8'));
  const step = Number(process.env.STEP ?? 4);
  for (let m = 0; m < 300; m++) for (let yb = 0; yb < 4; yb++) {
    if ((m * 4 + yb) % step) continue;
    const px: number[] = [], val: number[] = [];
    yf[m * 4 + yb].forEach((v, i) => { if (v !== null) { px.push(i); val.push(v); } });
    sets.push({ hw: yd.blocks[m * 6 + 2 + yb], qt: yd.qtY, px, val });
  }
} else for (const e of yd.ydata) if (e.px.length) sets.push({ hw: e.blk, qt: yd.qtY, px: e.px, val: e.val });
console.log('points', sets.reduce((a, s) => a + s.px.length, 0));
// precompute raw dequant info: (index, ci, q*qs) lists
const raw = sets.map((s) => { const l: [number, number, number, boolean][] = []; let n = s.hw[0]; const qs = n >> 10; let k = 0;
  l.push([0, s10(n), s.qt[0], true]);
  for (let q = 1; q < s.hw.length; q++) { n = s.hw[q]; if (n === 0xfe00) break; k += (n >> 10) + 1; if (k > 63) break; l.push([ZZ[k], s10(n), s.qt[k] * qs, false]); }
  return l; });
const B = new Float64Array(64), T = new Float64Array(64), O = new Int32Array(64);
function score(p: number[]): number {
  const [dq, m, pp1, s1, r1, pp2, r2, tr, pr1, pr2] = p;
  const M = sc.map((v) => v >> m);
  // dequant -> coefficient in 1/16 units
  let bad = 0;
  for (let si = 0; si < sets.length; si++) {
    B.fill(0);
    for (const [idx, ci, q, dc] of raw[si]) {
      let t: number;
      if (dc) t = ci * q * 16 + (dq === 1 && ci ? (ci < 0 ? 8 : -8) : 0);
      else if (dq === 0) t = Math.trunc((ci * q + 4) / 8) * 16;
      else if (dq === 1) t = Math.floor(ci * q / 8) * 16 + (ci ? (ci < 0 ? 8 : -8) : 0);
      else if (dq === 3) t = Math.floor(ci * q / 4) * 8;
      else t = ci * q * 2;
      t = Math.max(-0x4000, Math.min(0x3fff, t));
      B[tr ? ((idx & 7) * 8 + (idx >> 3)) : idx] = t;
    }
    const d1 = 2 ** pp1, d2 = 2 ** pp2, e1 = 2 ** s1;
    const s2 = 36 - 2 * m - pp1 - s1 - pp2;
    const e2 = 2 ** s2;
    const a2 = r2 ? e2 / 2 : 0;
    for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) { let s = 0; for (let z = 0; z < 8; z++) s += Math.floor((B[y * 8 + z] * M[x + z * 8] + (pr1 && d1 > 1 ? d1 / 2 : 0)) / d1); T[x * 8 + y] = Math.floor((s + (r1 ? e1 / 2 : 0)) / e1); }
    for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) { let s = 0; for (let z = 0; z < 8; z++) s += Math.floor((T[y * 8 + z] * M[x + z * 8] + (pr2 && d2 > 1 ? d2 / 2 : 0)) / d2); let v = Math.floor((s + a2) / e2); v = ((v % 512) + 512) % 512; if (v >= 256) v -= 512; O[tr ? y * 8 + x : x * 8 + y] = v < -128 ? -128 : v > 127 ? 127 : v; }
    const st = sets[si];
    for (let i = 0; i < st.px.length; i++) if (O[st.px[i]] !== st.val[i]) bad++;
  }
  return bad;
}
const res: [number, string][] = [];
for (const dq of [1, 3]) for (const m of [3]) for (const tr of [0, 1]) for (let pp1 = 8; pp1 <= 16; pp1 += 1) for (let s1 = 0; s1 <= 4; s1 += 1) for (const r1 of [0, 1]) for (let pp2 = 8; pp2 <= 18; pp2 += 1) for (const r2 of [0, 1]) for (const pr1 of [0, 1]) for (const pr2 of [0, 1]) {
  const s2 = 36 - 2 * m - pp1 - s1 - pp2; if (s2 < 1) continue; if (s1 === 0 && r1) continue;
  const p = [dq, m, pp1, s1, r1, pp2, r2, tr, pr1, pr2];
  res.push([score(p), p.join(',')]);
}
res.sort((a, b) => a[0] - b[0]);
console.log('dq,m,pp1,s1,r1,pp2,r2,tr');
for (const r of res.slice(0, 15)) console.log(r[0], r[1]);
