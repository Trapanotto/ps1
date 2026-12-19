/** Colour conversion search on 10-bit (half-unit) IDCT outputs, against the frame-24 reference. */
import { readFileSync } from 'node:fs';
import { decodePng } from './png';
import { frameBlocks, scale } from './mdec-search';
import { c12 } from './mdec-odd';
const ref24 = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-24bit.png')));
const refHalf = (x: number, y: number) => { const i = (y * 1024 + x) * 4; return (ref24.rgba[i] >> 3) | ((ref24.rgba[i + 1] >> 3) << 5) | ((ref24.rgba[i + 2] >> 3) << 10); };
const M1 = scale.map((v) => v >> 3), M2 = scale.map((v) => v >> 4);
const R2 = Number(process.env.R2 ?? 12);
function die10(c: Int32Array): Int32Array {
  const t = new Int32Array(64), o = new Int32Array(64);
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) { let sum = 0; for (let z = 0; z < 8; z++) sum += (c[z * 8 + a] * M1[z * 8 + s]) >> 7; t[s * 8 + a] = sum >> 4; }
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) { let sum = 0; for (let z = 0; z < 8; z++) sum += (t[a * 8 + z] * M2[z * 8 + s]) >> 7; o[a * 8 + s] = ((sum + R2) >> 7 << 22) >> 22; }
  return o;
}
const out = frameBlocks.map((b) => die10(c12(b)));
// reference bytes
const refB = new Int16Array(300 * 256 * 3); const known = new Uint8Array(300 * 256 * 3);
for (let m = 0; m < 300; m++) { const mx = Math.floor(m / 15) * 16, my = (m % 15) * 16;
  for (let py = 0; py < 16; py++) for (let px = 0; px < 16; px++) for (let c = 0; c < 3; c++) { const bi = (mx + px) * 3 + c; const h = refHalf(bi >> 1, my + py);
    const j = (m * 256 + py * 16 + px) * 3 + c; if (bi & 1) { refB[j] = (h >> 8) & 0x7f; known[j] = 0x7f; } else { refB[j] = h & 0xff; known[j] = 0xff; } } }
const sat = (v: number) => { v = (v << 23) >> 23; return v < -128 ? -128 : v > 127 ? 127 : v; };
type F = (y: number, cr: number, cb: number) => [number, number, number];
function score(f: F): [number, number[]] {
  let bad = 0; const per = [0, 0, 0];
  for (let m = 0; m < 300; m++) { const cr = out[m * 6], cb = out[m * 6 + 1];
    for (let py = 0; py < 16; py++) for (let px = 0; px < 16; px++) {
      const Y = out[m * 6 + 2 + (py >> 3) * 2 + (px >> 3)][(py & 7) * 8 + (px & 7)]; const ci = (py >> 1) * 8 + (px >> 1);
      const v = f(Y, cr[ci], cb[ci]); let pb = false;
      for (let c = 0; c < 3; c++) { const j = (m * 256 + py * 16 + px) * 3 + c; if ((((v[c] + 128) & 0xff) & known[j]) !== refB[j]) { pb = true; per[c]++; } }
      if (pb) bad++;
    } }
  return [bad, per];
}
const h = (v: number) => (v + 1) >> 1;
const variants: [string, F][] = [
  ['old: 8-bit inputs', (y, r, b) => { const Y = h(y), R = sat(h(r)), B = sat(h(b)); Y; return [sat(Y + ((359 * R + 0x80) >> 8)), sat(Y + (((((-88 * B) & ~0x1f) + ((-183 * R) & ~7)) + 0x80) >> 8)), sat(Y + ((454 * B + 0x80) >> 8))]; }],
];
for (const off of [0, 128, 256, 384]) for (const sh of [8, 12]) {
  const k = sh === 8 ? [359, -88, -183, 454] : [5744, -1408, -2928, 7264];
  const o = sh === 8 ? off : off * 16;
  variants.push([`10bit sum off ${off} sh ${sh}`, (y, r, b) => [sat(h(y + ((k[0] * r + o) >> sh))), sat(h(y + ((k[1] * b + k[2] * r + o) >> sh))), sat(h(y + ((k[3] * b + o) >> sh)))]]);
  variants.push([`10bit sep off ${off} sh ${sh}`, (y, r, b) => [sat(h(y + ((k[0] * r + o) >> sh))), sat(h(y + ((k[1] * b + o) >> sh) + ((k[2] * r + o) >> sh))), sat(h(y + ((k[3] * b + o) >> sh)))]]);
  variants.push([`10bit full off ${off} sh ${sh}`, (y, r, b) => [sat((((y << sh) + k[0] * r + o) >> (sh + 1))), sat((((y << sh) + k[1] * b + k[2] * r + o) >> (sh + 1))), sat((((y << sh) + k[3] * b + o) >> (sh + 1)))]]);
}
for (const [n, f] of variants) { const [bad, per] = score(f); console.log(n.padEnd(28), bad, per.join('/')); }
{ const m = 5; const cr = out[m * 6], cb = out[m * 6 + 1]; const Y = out[m * 6 + 2][0];
  console.log('Y', Y, 'cr', cr[0], 'cb', cb[0], variants[0][1](Y, cr[0], cb[0]), variants[1][1](Y, cr[0], cb[0]), 'ref', refB.slice(m * 768, m * 768 + 3)); }
{ let shown = 0; for (let m = 0; m < 300 && shown < 8; m++) { const cr = out[m * 6], cb = out[m * 6 + 1];
  for (let p = 0; p < 256 && shown < 8; p++) { const py = p >> 4, px = p & 15; const Y = out[m * 6 + 2 + (py >> 3) * 2 + (px >> 3)][(py & 7) * 8 + (px & 7)]; const ci = (py >> 1) * 8 + (px >> 1);
    const a = variants[0][1](Y, cr[ci], cb[ci]), b = variants[1][1](Y, cr[ci], cb[ci]); if (a.join() !== b.join()) { shown++; console.log(m, p, Y, cr[ci], cb[ci], a, b); } } } }
{ // infer Cr from R and Cb from B (even bytes only) given model luma; compare with model chroma
  const st = [new Map<string, number>(), new Map<string, number>()];
  for (let m = 0; m < 300; m++) for (const w of [0, 1]) { const chb = out[m * 6 + w];
    for (let ci = 0; ci < 64; ci++) { const cy = ci >> 3, cx = ci & 7; const ours = (chb[ci] + 1) >> 1; let cands: number[] | null = null;
      for (let d = 0; d < 4; d++) { const py = cy * 2 + (d >> 1), px = cx * 2 + (d & 1); const j = (m * 256 + py * 16 + px) * 3 + (w === 0 ? 0 : 2); if (known[j] !== 0xff) continue;
        const Y = (out[m * 6 + 2 + (py >> 3) * 2 + (px >> 3)][(py & 7) * 8 + (px & 7)] + 1) >> 1; const target = refB[j] - 128; if (target <= -127 || target >= 126) continue;
        const ok: number[] = []; for (let c = -128; c < 128; c++) { const v = sat(Y + (w === 0 ? (359 * c + 0x80) >> 8 : (454 * c + 0x80) >> 8)); if (v === target) ok.push(c); }
        cands = cands === null ? ok : cands.filter((x) => ok.includes(x)); }
      if (cands && cands.length === 1) { const key = `${Math.sign(ours)} d=${cands[0] - ours}`; st[w].set(key, (st[w].get(key) ?? 0) + 1); } } }
  for (const w of [0, 1]) console.log(w ? 'Cb' : 'Cr', [...st[w].entries()].sort().map(([k, n]) => `${k}:${n}`).join('  '));
}
