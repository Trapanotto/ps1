/** crop.ts in.png x y w h scale out.png */
import { readFileSync, writeFileSync } from 'node:fs';
import { decodePng, encodePng } from './png';
const a = process.argv.slice(2).filter((x) => x !== '--');
const i = decodePng(new Uint8Array(readFileSync(a[0])));
const [x0, y0, w, h, k] = a.slice(1, 6).map(Number);
const o = new Uint8Array(w * k * h * k * 4);
for (let y = 0; y < h * k; y++) for (let x = 0; x < w * k; x++) { const s = ((y0 + ((y / k) | 0)) * i.width + x0 + ((x / k) | 0)) * 4, d = (y * w * k + x) * 4; o[d] = i.rgba[s]; o[d + 1] = i.rgba[s + 1]; o[d + 2] = i.rgba[s + 2]; o[d + 3] = 255; }
writeFileSync(a[6], encodePng(o, w * k, h * k));
