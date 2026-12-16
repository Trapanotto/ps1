/** Builds a luma-only dataset from the mdec/frame 24-bit reference: pixels where R == G == B. */
import { readFileSync, writeFileSync } from 'node:fs';
import { decodePng } from './png';
const ref = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-24bit.png')));
const w: number[] = JSON.parse(readFileSync('out/mdec-frame-24bit.json', 'utf8')).writes;
let i = 0; const qtY: number[] = [], qtC: number[] = [], sc: number[] = []; let data: number[] = [];
while (i < w.length) { const c = w[i] >>> 29;
  if (c === 2) { const b: number[] = []; for (let j = 1; j <= 32; j++) for (let k = 0; k < 4; k++) b.push((w[i + j] >>> (k * 8)) & 0xff); qtY.push(...b.slice(0, 64)); qtC.push(...b.slice(64)); i += 33; }
  else if (c === 3) { for (let j = 1; j <= 32; j++) sc.push((w[i + j] << 16) >> 16, w[i + j] >> 16); i += 33; }
  else if (c === 1) { const n = w[i] & 0xffff; for (let j = 1; j <= n; j++) data.push(w[i + j] & 0xffff, w[i + j] >>> 16); i += n + 1; } else i++; }
// split into blocks (halfword lists)
const blocks: number[][] = []; let p = 0;
while (p < data.length) { if (data[p] === 0xfe00) { p++; continue; } const b = [data[p++]]; let k = 0;
  while (p < data.length) { const n = data[p++]; k += (n >> 10) + 1; if (k > 63) { b.push(n); break; } b.push(n); if (k === 63) break; } blocks.push(b); }
const half = (x: number, y: number) => { const j = (y * 1024 + x) * 4; return (ref.rgba[j] >> 3) | ((ref.rgba[j + 1] >> 3) << 5) | ((ref.rgba[j + 2] >> 3) << 10); };
const byteAt = (bi: number, y: number) => { const h = half(bi >> 1, y); return bi & 1 ? [(h >> 8) & 0x7f, 0x7f] : [h & 0xff, 0xff]; };
const out: { blk: number[]; qt: number; px: number[]; val: number[] }[] = [];
const rgb: { mb: number; vals: number[][] }[] = [];
for (let m = 0; m < 300; m++) {
  const mx = Math.floor(m / 15) * 16, my = (m % 15) * 16;
  const full: number[][] = [];
  for (let yb = 0; yb < 4; yb++) {
    const e = { blk: blocks[m * 6 + 2 + yb], qt: 0, px: [] as number[], val: [] as number[] };
    for (let py = 0; py < 8; py++) for (let px = 0; px < 8; px++) {
      const X = mx + (yb & 1) * 8 + px, Y = my + (yb >> 1) * 8 + py;
      const ch = [0, 1, 2].map((c) => byteAt(X * 3 + c, Y));
      // compare known bits
      const r = ch[0][0], g = ch[1][0], b = ch[2][0];
      const m7 = ch[0][1] & ch[1][1] & ch[2][1];
      if ((r & m7) === (g & m7) && (g & m7) === (b & m7)) {
        // recover full value from a channel with all 8 bits
        const full8 = ch.find((c) => c[1] === 0xff);
        if (full8) { e.px.push(py * 8 + px); e.val.push(full8[0] - 128); }
      }
    }
    out.push(e);
  }
}
writeFileSync('out/mdec-ydata.json', JSON.stringify({ qtY, qtC, sc, blocks, ydata: out }));
console.log('blocks', blocks.length, 'ypix', out.reduce((a, e) => a + e.px.length, 0));
