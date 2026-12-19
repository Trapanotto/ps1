/**
 * Frame-time benchmark: npx vite-node tools/bench.ts -- <bios> <disc.cue> [--frames N] [--press-from A] [--press-to B] [--step N] [--png prefix] [--analog]
 * Prints mean and worst frame time per slice of N frames. Cross/Start are tapped
 * between frames A and B only, so the race is not paused by later presses.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Psx } from '../src/core/psx';
import { loadDisc } from '../src/core/disc';
import { encodePng } from './png';

const args = process.argv.slice(2).filter((a) => a !== '--');
const opt = (name: string, def: string) => {
  const i = args.indexOf(name);
  return i < 0 ? def : args.splice(i, 2)[1];
};
const frames = Number(opt('--frames', '7000'));
const from = Number(opt('--press-from', '3000'));
const to = Number(opt('--press-to', '4400'));
const step = Number(opt('--step', '500'));
const png = opt('--png', '');
const analogAt = args.indexOf('--analog');
if (analogAt >= 0) args.splice(analogAt, 1);
const [biosFile, cue] = args;

const psx = new Psx(new Uint8Array(readFileSync(biosFile)), { push() {} });
const text = readFileSync(cue, 'utf8');
const list = [{ name: basename(cue), data: new Uint8Array(readFileSync(cue)) }];
for (const m of text.matchAll(/FILE\s+"([^"]+)"/gi)) list.push({ name: m[1], data: new Uint8Array(readFileSync(join(dirname(cue), m[1]))) });
for (const ext of ['.sbi', '.lsd']) {
  const f = cue.replace(/\.cue$/i, ext);
  if (existsSync(f)) list.push({ name: basename(f), data: new Uint8Array(readFileSync(f)) });
}
psx.insertDisc(loadDisc(list));
psx.reset();
if (analogAt >= 0) psx.pads[0].analog = true;

const out = new Uint32Array(1024 * 512);
for (let f = 0; f < frames; ) {
  let sum = 0;
  let worst = 0;
  let over = 0;
  const end = Math.min(frames, f + step);
  const n = end - f;
  for (; f < end; f++) {
    psx.pads[0].buttons = f >= from && f < to && (f - from) % 60 < 5 ? (1 << 14) | (1 << 3) : 0;
    const t = performance.now();
    psx.runFrame();
    const d = performance.now() - t;
    sum += d;
    if (d > worst) worst = d;
    if (d > 16.7) over++;
  }
  console.log(`frames ${end - n}-${end}: ${(sum / n).toFixed(2)} ms mean, ${worst.toFixed(1)} ms worst, ${over}/${n} over 16.7 ms`);
  if (png) {
    const r = psx.renderFrame(out);
    writeFileSync(`${png}-${end}.png`, encodePng(new Uint8Array(out.buffer, 0, r.width * r.height * 4), r.width, r.height));
  }
}
