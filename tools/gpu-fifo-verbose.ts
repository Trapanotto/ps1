// Runs the Amidog psxtest_gpu FIFO item with its verbose flag forced on (the test prints every mismatch to the TTY).
//   npx vite-node tools/gpu-fifo-verbose.ts -- [downs=13] [maxFrames=20000]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAD, drive } from './screen-test';
import type { Step } from './screen-test';
import { Psx } from '../src/core/psx';
import { Gpu } from '../src/core/gpu/gpu';
const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const downs = Number(args[0] ?? 13);
const max = Number(args[1] ?? 20000);
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const bytes = new Uint8Array(readFileSync(join(ROOT, 'roms/amidog/psxtest_gpu/psxtest_gpu.exe')));
let cur: Psx | null = null;
const rf = Psx.prototype.runFrame;
Psx.prototype.runFrame = function (this: Psx) { cur = this; rf.call(this); };
const gr = Gpu.prototype.read;
Gpu.prototype.read = function (a: number, s: number) {
  const c = cur;
  if (c) { const pc = c.cpu.pc >>> 0; const s4 = c.cpu.gpr[20] >>> 0; if (!(globalThis as any).dbg && pc >= 0x80030000) { (globalThis as any).dbg = 1; console.log("first", pc.toString(16), s4.toString(16)); }
  if (pc >= 0x80030000 && pc < 0x80032000 && s4 >= 0x80010000 && s4 < 0x80200000) c.ram[(s4 + 24) & 0x1fffff] = 1; }
  return gr.call(this, a, s);
};
const steps: Step[] = [{ k: 'stable', n: 60, min: 60, max: 3000, content: true }];
for (let i = 0; i < downs; i++) steps.push({ k: 'press', mask: PAD.DOWN });
steps.push({ k: 'press', mask: PAD.CROSS }, { k: 'legend', on: true, max, quiet: 40 }, { k: 'cap', tag: 'x' });
const d = drive(bios, bytes, steps, max + 1500);
writeFileSync(join(ROOT, 'out', 'fifo-verbose.txt'), d.log);
console.log(d.log.length, 'chars; frames', d.frames);
