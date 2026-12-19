// Dumps, at every VRAM->CPU read command of the Amidog FIFO item after the "run overflow/full" tests start, which of the 4x4
// grid of 16x16 blocks (x=32*(k%4), y=32*(k/4)) hold the colour the test model expects vs. what our VRAM holds.
//   npx vite-node tools/gpu-fifo-model.ts -- [maxFrames]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAD, drive } from './screen-test';
import type { Step } from './screen-test';
import { Psx } from '../src/core/psx';
import { Gpu } from '../src/core/gpu/gpu';
const ROOT = join(import.meta.dirname, '..');
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const bytes = new Uint8Array(readFileSync(join(ROOT, 'roms/amidog/psxtest_gpu/psxtest_gpu.exe')));
let cur: Psx | null = null;
const rf = Psx.prototype.runFrame;
Psx.prototype.runFrame = function (this: Psx) { cur = this; rf.call(this); };
const out: string[] = [];
const w = Gpu.prototype.write;
let n = 0;
Gpu.prototype.write = function (a: number, s: number, v: number) {
  const g = this as any;
  if ((a & 4) === 0 && g.mode === 0 && g.bufPos === 0 && v >>> 24 === 0xc0 && cur) {
    const ram = cur.ram;
    const mbase = 0x717b8;
    const model = (x: number, y: number) => ram[mbase + y * 2048 + x * 2] | (ram[mbase + y * 2048 + x * 2 + 1] << 8);
    const vram = g.vram as Uint16Array;
    const cells: string[] = [];
    for (let cy = 0; cy < 32; cy++) for (let cx = 0; cx < 64; cx++) {
      let d = 0, m0 = 0, r0 = 0;
      for (let y = cy * 16; y < cy * 16 + 16; y++) for (let x = cx * 16; x < cx * 16 + 16; x++) { const m = model(x, y), r = vram[(y << 10) + x]; if (m !== r) { if (!d) { m0 = m; r0 = r; } d++; } }
      if (d) cells.push(`(${cx},${cy})x${d}:${m0.toString(16)}/${r0.toString(16)}`);
    }
    if (cells.length) out.push(`#${n - 1} ${cells.length} cells: ${cells.slice(0, 40).join(' ')}`);
  }
  w.call(this, a, s, v);
};
const steps: Step[] = [{ k: 'stable', n: 60, min: 60, max: 3000, content: true }];
for (let i = 0; i < 13; i++) steps.push({ k: 'press', mask: PAD.DOWN });
steps.push({ k: 'press', mask: PAD.CROSS }, { k: 'legend', on: true, max: Number(process.argv[2] ?? 20000), quiet: 40 }, { k: 'cap', tag: 'x' });
drive(bios, bytes, steps, 22000);
writeFileSync(join(ROOT, 'out/fifo/model.txt'), out.join('\n'));
console.log(out.length, 'differing reads');
