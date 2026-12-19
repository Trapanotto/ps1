/**
 * Scripted headless run: npx vite-node tools/play.ts -- <bios> <disc.cue> <out-prefix> <script>
 * Script: comma-separated steps, each `<frame>:<action>`; actions are `shot` (PNG of the display) or
 * button names joined by + (cross, circle, square, triangle, start, select, up, down, left, right,
 * l1, r1, l2, r2), held for 6 frames. Example: "2600:shot,2700:cross,3000:shot".
 * The last step's frame ends the run. An .sbi/.lsd next to the cue is used.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Psx } from '../src/core/psx';
import { loadDisc } from '../src/core/disc';
import { PadButton } from '../src/core/types';
import { encodePng } from './png';

const [biosFile, cue, prefix, script] = process.argv.slice(2).filter((a) => a !== '--');
const psx = new Psx(new Uint8Array(readFileSync(biosFile)), { push() {} });
const read = (f: string) => ({ name: basename(f), data: new Uint8Array(readFileSync(f)) });
const list = [read(cue)];
for (const m of readFileSync(cue, 'utf8').matchAll(/FILE\s+"([^"]+)"/gi)) list.push(read(join(dirname(cue), m[1])));
for (const ext of ['.sbi', '.lsd']) if (existsSync(cue.replace(/\.cue$/i, ext))) list.push(read(cue.replace(/\.cue$/i, ext)));
psx.insertDisc(loadDisc(list));
psx.reset();

let tty = '';
psx.cpu.hookPc = 0xb0;
psx.cpu.onHook = () => {
  if ((psx.cpu.gpr[9] & 0xff) !== 0x3d) return;
  const c = String.fromCharCode(psx.cpu.gpr[4] & 0xff);
  if (c === '\n') {
    if (/timeout|error|fail/i.test(tty)) console.log(`[tty] ${tty}`);
    tty = '';
  } else tty += c;
};

const steps = script.split(',').map((s) => {
  const [f, a] = s.split(':');
  return { frame: Number(f), action: a };
});
const buttons = (a: string) => a.split('+').reduce((bits, n) => {
  const b = PadButton[n.toUpperCase() as keyof typeof PadButton];
  if (b === undefined) throw new Error(`unknown button ${n}`);
  return bits | b;
}, 0);
const out = new Uint32Array(1024 * 512);
const end = steps[steps.length - 1].frame;
let held = 0;
let until = -1;
const t0 = performance.now();
for (let f = 0; f <= end; f++) {
  for (const s of steps) {
    if (s.frame !== f) continue;
    if (s.action === 'shot') {
      const r = psx.renderFrame(out);
      const file = `${prefix}-${f}.png`;
      writeFileSync(file, encodePng(new Uint8Array(out.buffer, 0, r.width * r.height * 4), r.width, r.height));
      console.log(`${file} ${r.width}x${r.height}${r.blank ? ' blank' : ''}`);
    } else {
      held = buttons(s.action);
      until = f + 6;
    }
  }
  psx.pads[0].buttons = f < until ? held : 0;
  psx.runFrame();
}
console.log(`${end} frames, ${((performance.now() - t0) / end).toFixed(2)} ms/frame`);
