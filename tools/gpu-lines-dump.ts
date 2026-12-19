import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const [f, x0, y0, x1, y1] = process.argv.slice(2);
const A = decodePng(readFileSync(f));
for (let y = +y0; y <= +y1; y++) {
  let s = y + ': ';
  for (let x = +x0; x <= +x1; x++) { const i = (y * A.width + x) * 4; s += [A.rgba[i], A.rgba[i + 1], A.rgba[i + 2]].map((v) => (v >> 3).toString(16).padStart(2, '0')).join('') + ' '; }
  console.log(s);
}
