import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const [a, b] = process.argv.slice(2);
const A = decodePng(readFileSync(a)), B = decodePng(readFileSync(b));
let n = 0;
for (let y = 0; y < A.height; y++) for (let x = 0; x < A.width; x++) {
  const i = (y * A.width + x) * 4;
  const d = [0, 1, 2].some((c) => A.rgba[i + c] !== B.rgba[i + c]);
  if (d) { n++; console.log(x, y, 'ours', [...A.rgba.slice(i, i + 3)].join(','), 'ref', [...B.rgba.slice(i, i + 3)].join(',')); }
}
console.log('total', n);
