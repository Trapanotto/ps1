import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const A = decodePng(readFileSync('out/suite/gpu_transparency_transparency.png'));
const B = decodePng(readFileSync('roms/ps1-tests/gpu/transparency/vram.png'));
const W = A.width;
const px = (I: typeof A, x: number, y: number) => { const i = (y * W + x) * 4; return (I.rgba[i] >> 3) | ((I.rgba[i + 1] >> 3) << 5) | ((I.rgba[i + 2] >> 3) << 10); };
function bbox(I: typeof A, bg: number) { let x0 = 9999, y0 = 9999, x1 = -1, y1 = -1, n = 0; for (let y = 0; y < 512; y++) for (let x = 0; x < 1024; x++) if (px(I, x, y) !== bg) { n++; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); } return { x0, y0, x1, y1, n }; }
// histogram of most common colours
for (const [name, I] of [['ours', A], ['ref', B]] as const) {
  const h = new Map<number, number>(); for (let y = 0; y < 512; y++) for (let x = 0; x < 1024; x++) { const c = px(I, x, y); h.set(c, (h.get(c) ?? 0) + 1); }
  const top = [...h.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);
  console.log(name, top.map(([c, n]) => c.toString(16) + ':' + n).join(' '));
  for (const [c] of top.slice(0, 2)) console.log(' bbox non-', c.toString(16), JSON.stringify(bbox(I, c)));
}
// diff bbox and per 64x64 block counts
let blocks = new Map<string, number>(); let dn = 0;
for (let y = 0; y < 512; y++) for (let x = 0; x < 1024; x++) if (px(A, x, y) !== px(B, x, y)) { dn++; const k = `${x >> 7},${y >> 6}`; blocks.set(k, (blocks.get(k) ?? 0) + 1); }
console.log('diff', dn); console.log([...blocks.entries()].map(([k, n]) => k + '=' + n).join(' '));
let inn = 0, inBoth = 0, same = 0; const bl = new Map<string, number>();
for (let y = 0; y < 240; y++) for (let x = 0; x < 320; x++) { const a = px(A, x, y), b = px(B, x, y); if (a !== b) { inn++; const k = `${x >> 5},${y >> 5}`; bl.set(k, (bl.get(k) ?? 0) + 1); } }
console.log('inside 320x240 differ', inn);
console.log([...bl.entries()].map(([k, n]) => k + '=' + n).join(' '));
// background-relative: pixels where ours==0 and ref==7fff
let bgp = 0, other = 0; const ex: string[] = [];
for (let y = 0; y < 240; y++) for (let x = 0; x < 320; x++) { const a = px(A, x, y), b = px(B, x, y); if (a !== b) { if (a === 0 && b === 0x7fff) bgp++; else { other++; if (ex.length < 15) ex.push(`${x},${y} ours ${a.toString(16)} ref ${b.toString(16)}`); } } }
console.log('bg-only diffs', bgp, 'other', other, ex);
let o0 = 0, oth = 0, tot = 0;
for (let y = 0; y < 512; y++) for (let x = 0; x < 1024; x++) { if (x < 320 && y < 240) continue; tot++; const a = px(A, x, y), b = px(B, x, y); if (a !== b) { if (a === 0 && b === 0x7fff) o0++; else oth++; } }
console.log('outside total', tot, 'ours0/ref7fff', o0, 'other', oth);
