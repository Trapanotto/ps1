// Debug helper: Amidog psxtest_gpu VRAM compares. Logs the GP0 packets of each sub-case and, after every
// VRAM->CPU readback, the first CPU loads (pc, address, value) so that the model's buffer can be located.
//   npx vite-node tools/gpu-amidog-cmp.ts -- <downs> [maxFrames]
// env LOADS=n: loads to log after each readback (default 24). MODEL=hexaddr STRIDE=bytes: compare the readback
// region of our VRAM with the model buffer (model pixel (x,y) of the readback at MODEL + y*STRIDE + x*2) and log
// the differing pixels. MAXCASES=n: stop logging after n readbacks with differences.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { Gpu } from '../src/core/gpu/gpu';
import { Bus } from '../src/core/bus';
import { PAD, drive } from './screen-test';
import type { Step } from './screen-test';
const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const downs = Number(args[0]);
const max = Number(args[1] ?? 20000);
const LOADS = Number(process.env.LOADS ?? 24);
const MODEL = process.env.MODEL ? parseInt(process.env.MODEL, 16) & 0x1fffff : -1;
const STRIDE = Number(process.env.STRIDE ?? 2048);
const MAXCASES = Number(process.env.MAXCASES ?? 30);
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const bytes = new Uint8Array(readFileSync(join(ROOT, 'roms/amidog/psxtest_gpu/psxtest_gpu.exe')));
let cur: Psx | null = null;
let on = false;
const rf = Psx.prototype.runFrame;
Psx.prototype.runFrame = function (this: Psx) { cur = this; if (this.pads[0].buttons & 0x4000) on = true; rf.call(this); };
const out: string[] = [];
const h8 = (v: number) => (v >>> 0).toString(16).padStart(8, '0');
const h4 = (v: number) => (v & 0xffff).toString(16).padStart(4, '0');
let pkt: string[] = [];
let loadsLeft = 0;
let rd: { x: number; y: number; w: number; h: number } | null = null;
let cases = 0, badCases = 0;
const w = Gpu.prototype.write;
Gpu.prototype.write = function (a: number, s: number, v: number) {
  const g = this as any;
  if (on) {
    if (a & 4) pkt.push(`GP1 ${h8(v)}`);
    else if (g.mode === 0 && g.bufPos === 0) pkt.push(`GP0 ${h8(v)}`);
    else if (g.mode === 0 || g.mode === 2) pkt[pkt.length - 1] += ` ${h8(v)}`;
  }
  w.call(this, a, s, v);
  if (on && !(a & 4) && g.rdActive && g.mode === 0 && g.bufPos === 0 && g.buf[0] >>> 29 === 6 && g.rdRow === 0 && g.rdCol === 0) {
    rd = { x: g.rdX, y: g.rdY, w: g.rdW, h: g.rdRemain / g.rdW };
    loadsLeft = LOADS;
  }
};
const report = (psx: Psx) => {
  if (!rd) return;
  cases++;
  const g = psx.gpu as any;
  const vram = g.vram as Uint16Array;
  const lines: string[] = [];
  if (MODEL >= 0) {
    let bad = 0;
    for (let y = 0; y < rd.h; y++) for (let x = 0; x < rd.w; x++) {
      const o = MODEL + ((rd.y + y) & 511) * STRIDE + ((rd.x + x) & 1023) * 2;
      const m = psx.ram[o] | (psx.ram[o + 1] << 8);
      const our = vram[(((rd.y + y) & 511) << 10) | ((rd.x + x) & 1023)];
      if (m !== our) { if (bad < 40) lines.push(`  (${rd.x + x},${rd.y + y}) ours ${h4(our)} model ${h4(m)}`); bad++; }
    }
    if ((bad || process.env.MAP === "2") && (bad ? badCases++ : badCases) < MAXCASES && cases <= Number(process.env.UPTO ?? 1e9)) {
      out.push(`=== case ${cases} readback ${rd.x},${rd.y} ${rd.w}x${rd.h}: ${bad} differing pixels`, ...pkt.filter((l) => !l.startsWith("GP0 a0") && (process.env.ALLGP1 || !l.startsWith("GP1 01"))).slice(-Number(process.env.HIST ?? 60)), ...lines);
      if (process.env.MAP) {
        for (let y = 0; y < rd.h; y++) { let s = ''; for (let x = 0; x < rd.w; x++) { const o = MODEL + ((rd.y + y) & 511) * STRIDE + ((rd.x + x) & 1023) * 2; const m = psx.ram[o] | (psx.ram[o + 1] << 8); const our = vram[(((rd.y + y) & 511) << 10) | ((rd.x + x) & 1023)]; s += m === our ? (our ? '#' : '.') : our ? 'O' : 'M'; } out.push('  ' + String(rd.y + y).padStart(3) + ' ' + s); }
      }
    }
  }
  // PROBE=1 (TAG): per sub-test, the packets between the 3rd and 4th textured rect and whether the 4th rect
  // (drawn at 16,16 after the texture was overwritten) hit the cache: pixel (16,16) equal to (16,0).
  if (process.env.PROBE && MODEL >= 0 && rd.y === 16 && rd.x === 0) {
    const m = (x: number, y: number) => psx.ram[MODEL + y * STRIDE + x * 2] | (psx.ram[MODEL + y * STRIDE + x * 2 + 1] << 8);
    const o = (x: number, y: number) => vram[(y << 10) | x];
    const k = pkt.lastIndexOf('--- readback');
    const sub = pkt.slice(0, k >= 0 ? k : pkt.length);
    let i3 = -1;
    for (let i = sub.length - 1; i >= 0; i--) if (sub[i].startsWith('GP0 64808080 00100000')) { i3 = i; break; }
    const probe = sub.slice(i3 + 1).filter((l) => !l.startsWith('GP1') && !l.startsWith('GP0 c0'));
    const r4 = probe.pop();
    const e1 = sub.filter((l) => l.startsWith('GP0 e1')).slice(-1 - probe.filter((l) => l.startsWith('GP0 e1')).length)[0];
    out.push(`PROBE model ${m(16, 16) === m(16, 0) ? 'hit ' : 'miss'} ours ${o(16, 16) === o(16, 0) ? 'hit ' : 'miss'} | ${e1} | ${probe.slice(-12).join(' | ')} || ${r4}`);
  }
  pkt.push("--- readback"); if (pkt.length > 4000) pkt = pkt.slice(-2000);
  rd = null;
};
const r32 = Bus.prototype.read32, r16 = Bus.prototype.read16;
const logLoad = (a: number, v: number, n: number) => {
  if (loadsLeft > 0 && cur && (a & 0x1fffffff) < 0x800000) {
    loadsLeft--;
    out.push(`  load${n} pc ${h8(cur.cpu.pc)} [${h8(a)}] = ${h8(v)}`);
  }
};
Bus.prototype.read32 = function (a: number) { const v = r32.call(this, a); if (loadsLeft) logLoad(a, v, 32); return v; };
Bus.prototype.read16 = function (a: number) { const v = r16.call(this, a); if (loadsLeft) logLoad(a, v, 16); return v; };
const gr = Gpu.prototype.write;
void gr;
// A readback is complete when the next GP0/GP1 write after it happens (the test compares in between).
const w2 = Gpu.prototype.write;
Gpu.prototype.write = function (a: number, s: number, v: number) {
  const g = this as any;
  if (on && rd && !g.rdActive && cur) {
    if (MODEL < 0 && cases < 40) out.push(`=== readback ${rd.x},${rd.y} ${rd.w}x${rd.h}`, ...pkt.slice(-30));
    report(cur);
  }
  w2.call(this, a, s, v);
};
const steps: Step[] = [{ k: 'stable', n: 60, min: 60, max: 3000, content: true }];
for (let i = 0; i < downs; i++) steps.push({ k: 'press', mask: PAD.DOWN });
steps.push({ k: 'press', mask: PAD.CROSS }, { k: 'legend', on: true, max, quiet: 40 }, { k: 'cap', tag: 'x' });
const d = drive(bios, bytes, steps, max + 1500);
writeFileSync(join(ROOT, 'out', `cmp-${downs}.txt`), out.join('\n'));
console.log(`cases ${cases}, cases with differences ${badCases}, frames ${d.frames}`);
