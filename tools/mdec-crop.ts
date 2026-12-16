/** Writes a crop of a VRAM png (ours and reference side by side, 2x) for viewing. Usage: ours.png ref.png x y w h out.png */
import { readFileSync, writeFileSync } from 'node:fs';
import { decodePng, encodePng } from './png';
const [a, b, xs, ys, ws, hs, outp] = process.argv.slice(2).filter((s) => s !== '--');
const A = decodePng(new Uint8Array(readFileSync(a))), B = decodePng(new Uint8Array(readFileSync(b)));
const x0 = +xs, y0 = +ys, w = +ws, h = +hs, S = 2;
const W = w * 2 * S + 4, H = h * S;
const o = new Uint8Array(W * H * 4);
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
  const d = (y * W + x) * 4; o[d + 3] = 255;
  const side = x < w * S ? 0 : x >= w * S + 4 ? 1 : -1; if (side < 0) continue;
  const sx = x0 + Math.floor((side ? x - w * S - 4 : x) / S), sy = y0 + Math.floor(y / S);
  const src = side ? B : A; const s = (sy * src.width + sx) * 4;
  o[d] = src.rgba[s]; o[d + 1] = src.rgba[s + 1]; o[d + 2] = src.rgba[s + 2];
}
writeFileSync(outp, encodePng(o, W, H));
