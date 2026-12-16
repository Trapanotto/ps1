/** Per-16x16 macroblock count of differing pixels between our VRAM png and the reference (320x240). */
import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const [a, b] = process.argv.slice(2).filter((s) => s !== '--');
const A = decodePng(new Uint8Array(readFileSync(a))), B = decodePng(new Uint8Array(readFileSync(b)));
for (let my = 0; my < 15; my++) {
  let l = '';
  for (let mx = 0; mx < 20; mx++) {
    let n = 0, big = 0;
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) {
      const i = ((my * 16 + y) * 1024 + mx * 16 + x) * 4;
      let d = 0; for (let c = 0; c < 3; c++) d = Math.max(d, Math.abs((A.rgba[i + c] >> 3) - (B.rgba[i + c] >> 3)));
      if (d) n++; if (d > 1) big++;
    }
    l += String(big).padStart(4);
  }
  console.log(l);
}
