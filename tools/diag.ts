import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const a = process.argv.slice(2).filter((x) => x !== '--');
const r = decodePng(new Uint8Array(readFileSync(a[0])));
const g = decodePng(new Uint8Array(readFileSync(a[1])));
const [x0, y0, n, dx, dy] = a.slice(2).map(Number);
for (let i = 0; i < n; i++) {
  const x = x0 + i * dx, y = y0 + i * dy, o = (y * 1024 + x) * 4;
  console.log(x, y, 'ref', [0,1,2].map(k=>r.rgba[o+k]>>3).join(','), 'got', [0,1,2].map(k=>g.rgba[o+k]>>3).join(','));
}
