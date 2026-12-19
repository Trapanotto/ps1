/** Frame-24 error classes for the die model (luma+chroma), per channel. */
import { readFileSync } from 'node:fs';
import { decodePng } from './png';
import { frameBlocks } from './mdec-search';
import { c12 } from './mdec-odd';
import { die } from './mdec-off';
const ref24 = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-24bit.png')));
const refHalf = (x: number, y: number) => { const i = (y * 1024 + x) * 4; return (ref24.rgba[i] >> 3) | ((ref24.rgba[i + 1] >> 3) << 5) | ((ref24.rgba[i + 2] >> 3) << 10); };
const sat8 = (v: number) => { v = (v << 23) >> 23; return v < -128 ? -128 : v > 127 ? 127 : v; };
const out = frameBlocks.map((b) => Int32Array.from(die(c12(b), 0, 12, 0)));
const cls = new Map<string, number>(); const ch = [new Map<number, number>(), new Map<number, number>(), new Map<number, number>()];
for (let m = 0; m < 300; m++) {
  const mx = Math.floor(m / 15) * 16, my = (m % 15) * 16; const cr = out[m * 6], cb = out[m * 6 + 1];
  for (let py = 0; py < 16; py++) for (let px = 0; px < 16; px++) {
    const Y = out[m * 6 + 2 + (py >> 3) * 2 + (px >> 3)][(py & 7) * 8 + (px & 7)]; const ci = (py >> 1) * 8 + (px >> 1); const R = cr[ci], B = cb[ci];
    const v = [sat8(Y + ((359 * R + 0x80) >> 8)), sat8(Y + (((((-88 * B) & ~0x1f) + ((-183 * R) & ~7)) + 0x80) >> 8)), sat8(Y + ((454 * B + 0x80) >> 8))];
    const e: number[] = [];
    for (let c = 0; c < 3; c++) { const bi = (mx + px) * 3 + c; const h = refHalf(bi >> 1, my + py); const ours = (v[c] + 128) & 0xff;
      let d = bi & 1 ? (ours & 0x7f) - ((h >> 8) & 0x7f) : ours - (h & 0xff); if (d > 64) d -= 128; if (d < -64) d += 128; e.push(d); ch[c].set(d, (ch[c].get(d) ?? 0) + 1); }
    const k = e.join('/'); cls.set(k, (cls.get(k) ?? 0) + 1);
  }
}
console.log([...cls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20).map(([k, n]) => `${k}:${n}`).join(' '));
for (let c = 0; c < 3; c++) console.log('RGB'[c], [...ch[c].entries()].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${k}:${n}`).join(' '));
