import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const a = process.argv.slice(2).filter((x) => x !== '--');
const r = decodePng(new Uint8Array(readFileSync(a[0])));
for (let i = 1; i + 1 < a.length; i += 2) {
  const x = +a[i], y = +a[i + 1];
  const o = (y * r.width + x) * 4;
  console.log(x, y, r.rgba[o].toString(16), r.rgba[o + 1].toString(16), r.rgba[o + 2].toString(16));
}
