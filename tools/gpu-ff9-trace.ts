/**
 * GP0 primitive trace of one frame: npx vite-node tools/gpu-ff9-trace.ts -- <bios> <cue> <script> <traceFrame>
 * script as in tools/play.ts (button steps only). Logs every executed GP0 command in frame <traceFrame>
 * with the draw state (texpage, tex window, drawing area, offset, mask) at execution time.
 */
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Psx } from '../src/core/psx';
import { loadDisc } from '../src/core/disc';
import { PadButton } from '../src/core/types';

const [biosFile, cue, script, tf] = process.argv.slice(2).filter((a) => a !== '--');
const psx = new Psx(new Uint8Array(readFileSync(biosFile)), { push() {} });
const read = (f: string) => ({ name: basename(f), data: new Uint8Array(readFileSync(f)) });
const list = [read(cue)];
for (const m of readFileSync(cue, 'utf8').matchAll(/FILE\s+"([^"]+)"/gi)) list.push(read(join(dirname(cue), m[1])));
for (const ext of ['.sbi', '.lsd']) if (existsSync(cue.replace(/\.cue$/i, ext))) list.push(read(cue.replace(/\.cue$/i, ext)));
psx.insertDisc(loadDisc(list));
psx.reset();
const steps = script.split(',').map((s) => { const [f, a] = s.split(':'); return { frame: Number(f), action: a }; });
const traceFrame = Number(tf);
const g = psx.gpu as any;
let on = false;
const sx = (v: number) => (v << 21) >> 21;
const orig = g.execute.bind(g);
g.execute = function () {
  if (on) {
    const b: Uint32Array = this.buf;
    const cmd = b[0] >>> 24;
    const n = this.lenTable[cmd];
    const words = Array.from(b.slice(0, n)).map((w) => (w >>> 0).toString(16).padStart(8, '0')).join(' ');
    let d = '';
    if (cmd >= 0x20 && cmd < 0x40) {
      const tex = (cmd & 4) !== 0, quad = (cmd & 8) !== 0, gour = (cmd & 0x10) !== 0;
      const stride = (tex ? 1 : 0) + 1 + (gour ? 1 : 0);
      const pts: string[] = [];
      for (let i = 0; i < (quad ? 4 : 3); i++) { const v = b[(gour ? i * 2 : 1 + i * (tex ? 2 : 1)) + (gour ? 1 : 0)]; pts.push(`(${sx(v & 0xffff)},${sx(v >>> 16)})`); }
      d = `poly ${quad ? 'quad' : 'tri'} ${tex ? 'tex' : 'flat'}${gour ? ' gour' : ''}${cmd & 2 ? ' semi' : ''} ${pts.join('')}`;
      void stride;
    } else if (cmd >= 0x60 && cmd < 0x80) {
      const tex = (cmd & 4) !== 0, sz = (cmd >> 3) & 3;
      const v = b[1];
      let w = 0, h = 0;
      if (sz === 0) { w = b[tex ? 3 : 2] & 0xffff; h = b[tex ? 3 : 2] >>> 16; } else { w = h = sz === 1 ? 1 : sz === 2 ? 8 : 16; }
      d = `rect ${tex ? 'tex' : 'flat'}${cmd & 2 ? ' semi' : ''} at (${sx(v & 0xffff)},${sx(v >>> 16)}) ${w}x${h}${tex ? ` uv=${b[2] & 0xff},${(b[2] >> 8) & 0xff} clut=${b[2] >>> 16}` : ''}`;
    } else if (cmd === 0x02) d = `fill ${b[1] & 0xffff},${b[1] >>> 16} ${b[2] & 0xffff}x${b[2] >>> 16}`;
    else if (cmd >= 0x80 && cmd < 0xa0) d = `copy src ${b[1] & 0xffff},${b[1] >>> 16} dst ${b[2] & 0xffff},${b[2] >>> 16} ${b[3] & 0xffff}x${b[3] >>> 16}`;
    else if (cmd >= 0xa0 && cmd < 0xc0) d = `cpu->vram ${b[1] & 0xffff},${b[1] >>> 16} ${b[2] & 0xffff}x${b[2] >>> 16}`;
    else if (cmd >= 0xc0 && cmd < 0xe0) d = `vram->cpu ${b[1] & 0xffff},${b[1] >>> 16} ${b[2] & 0xffff}x${b[2] >>> 16}`;
    else d = `cmd ${cmd.toString(16)}`;
    console.log(`${words} | ${d} | tp=${this.texBaseX},${this.texBaseY} d${this.texDepth} sm${this.semiMode} tw=and${this.twAndU.toString(16)},${this.twAndV.toString(16)} or${this.twOrU.toString(16)},${this.twOrV.toString(16)} clip=${this.clipX1},${this.clipY1}-${this.clipX2},${this.clipY2} off=${this.offX},${this.offY} mask=${+this.maskSet}${+this.maskCheck}`);
  }
  return orig();
};
const origE = g.executeInner.bind(g);
g.executeInner = function () {
  const cmd = this.buf[0] >>> 24;
  if (on && cmd >= 0xe1 && cmd <= 0xe6) console.log(`env ${(this.buf[0] >>> 0).toString(16)}`);
  return origE();
};
const buttons = (a: string) => a.split('+').reduce((bits, n) => bits | PadButton[n.toUpperCase() as keyof typeof PadButton], 0);
let held = 0, until = -1;
for (let f = 0; f <= traceFrame + 1; f++) {
  for (const s of steps) if (s.frame === f) { held = buttons(s.action); until = f + 6; }
  psx.pads[0].buttons = f < until ? held : 0;
  on = f === traceFrame;
  if (on) console.log(`--- frame ${f} dispXY=${g.dispX},${g.dispY} vres480=${g.vres480} interlace=${g.interlace} hres=${g.hresSel}`);
  psx.runFrame();
}
