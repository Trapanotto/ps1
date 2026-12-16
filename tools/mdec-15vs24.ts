/** Compares hardware 15-bit output with hardware 24-bit output of the same frame (8 -> 5 bit conversion). */
import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const r24 = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-24bit.png')));
const r15 = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-15bit.png')));
const half = (x: number, y: number) => { const j = (y * 1024 + x) * 4; return (r24.rgba[j] >> 3) | ((r24.rgba[j + 1] >> 3) << 5) | ((r24.rgba[j + 2] >> 3) << 10); };
const tab = new Map<number, Map<number, number>>();
for (let y = 0; y < 240; y++) for (let x = 0; x < 320; x++) for (let c = 0; c < 3; c++) {
  const bi = x * 3 + c; if (bi & 1) continue;
  const v = half(bi >> 1, y) & 0xff;
  const f = r15.rgba[(y * 1024 + x) * 4 + c] >> 3;
  if (!tab.has(v)) tab.set(v, new Map());
  const m = tab.get(v)!; m.set(f, (m.get(f) ?? 0) + 1);
}
for (const v of [...tab.keys()].sort((a, b) => a - b)) console.log(v, [...tab.get(v)!.entries()].sort((a, b) => a[0] - b[0]).map(([k, n]) => `${k}:${n}`).join(' '));
