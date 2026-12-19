// Runs one Amidog psxtest_gpu menu item with a long frame budget (suite.ts caps items at 20000 frames).
//   npx vite-node tools/gpu-amidog-run.ts -- <downs> <maxFrames> [name]
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PAD, analyze, describeLetters, drive } from './screen-test';
import type { Step } from './screen-test';
import { encodePng } from './png';
import { Psx } from '../src/core/psx';
let last: Psx | null = null;
const rf = Psx.prototype.runFrame;
Psx.prototype.runFrame = function (this: Psx) { last = this; rf.call(this); };
const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const downs = Number(args[0]);
const max = Number(args[1]);
const name = args[2] ?? String(downs);
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const bytes = new Uint8Array(readFileSync(join(ROOT, 'roms/amidog/psxtest_gpu/psxtest_gpu.exe')));
const steps: Step[] = [{ k: 'stable', n: 60, min: 60, max: 3000, content: true }];
for (let i = 0; i < downs; i++) steps.push({ k: 'press', mask: PAD.DOWN });
steps.push({ k: 'press', mask: PAD.CROSS }, { k: 'legend', on: true, max, quiet: 40 });
// SCROLL=n: hold L2 and press D-pad down n times (moves the display so that rows cut off at the top become visible)
for (let i = 0; i < Number(process.env.SCROLL ?? 0); i++) steps.push({ k: 'press', mask: Number(process.env.PADMASK ?? 0x140) });
steps.push({ k: 'cap', tag: name });
const t0 = Date.now();
const d = drive(bios, bytes, steps, max + 1500);
const c = d.caps[0];
writeFileSync(join(ROOT, 'out', `run-${name}.png`), encodePng(c.rgba, c.w, c.h));
const a = analyze(c.rgba, c.w, c.h);
console.log(`${name}: frame ${c.frame} timedOut=${c.timedOut} legend=${a.hasLegend} red ${a.red.length} yellow ${a.yellow.length} ok ${a.green} n/a ${a.brown} ${describeLetters(a, 20)} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);

// Whole VRAM (15 bit -> RGB) so that result rows outside the display window can be read: out/vram-<name>.png
if (last) {
  const v = (last as Psx).gpu.vram;
  const rgba = new Uint8Array(1024 * 512 * 4);
  for (let i = 0; i < 1024 * 512; i++) {
    rgba[i * 4] = (v[i] & 31) << 3;
    rgba[i * 4 + 1] = ((v[i] >> 5) & 31) << 3;
    rgba[i * 4 + 2] = ((v[i] >> 10) & 31) << 3;
    rgba[i * 4 + 3] = 255;
  }
  writeFileSync(join(ROOT, 'out', `vram-${name}.png`), encodePng(rgba, 1024, 512));
}
