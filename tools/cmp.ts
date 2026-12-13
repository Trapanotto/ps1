// node tools/cmp.ts <test-rel> : diff stats of out/suite png vs reference, bbox & first diffs; optional x0 y0 x1 y1 region
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png';
const ROOT = join(import.meta.dirname, '..');
const a = process.argv.slice(2).filter((x) => x !== '--');
const rel = a[0];
const [d, n] = rel.split('/');
const ref = decodePng(new Uint8Array(readFileSync(join(ROOT, 'roms/ps1-tests', rel.includes('/') ? rel.split('/')[0] + '/' + rel.split('/')[1] + '/vram.png' : rel))));
const act = decodePng(new Uint8Array(readFileSync(join(ROOT, 'out/suite', `${d}_${n}_${n}.png`))));
const x0 = +(a[1] ?? 0), y0 = +(a[2] ?? 0), x1 = +(a[3] ?? 1024), y1 = +(a[4] ?? 512);
let cnt = 0, bx0 = 1e9, by0 = 1e9, bx1 = -1, by1 = -1;
const shown: string[] = [];
for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
  const o = (y * 1024 + x) * 4;
  const r = [0, 1, 2].map((k) => ref.rgba[o + k] >> 3), c = [0, 1, 2].map((k) => act.rgba[o + k] >> 3);
  if (r[0] !== c[0] || r[1] !== c[1] || r[2] !== c[2]) {
    cnt++; bx0 = Math.min(bx0, x); by0 = Math.min(by0, y); bx1 = Math.max(bx1, x); by1 = Math.max(by1, y);
    if (shown.length < 40) shown.push(`(${x},${y}) ref ${r} got ${c}`);
  }
}
console.log('diff', cnt, 'bbox', bx0, by0, bx1, by1);
console.log(shown.join('\n'));
