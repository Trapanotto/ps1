// Debug helper: node tools/gtrace.ts <test-rel> [maxCmds]  -> prints GP0 commands executed by a ps1-test exe
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { decodePng } from './png';
const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const rel = args[0];
const maxCmds = Number(args[1] ?? 200);
const frames = Number(args[2] ?? 300);
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const psx = new Psx(bios, { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(join(ROOT, 'roms/ps1-tests', rel + '.exe'))));
psx.cpu.hookPc = 0x80030000;
psx.cpu.onHook = () => {
  const dst = exe.loadAddr & 0x1fffff;
  psx.ram.set(exe.data.subarray(0, Math.min(exe.data.length, psx.ram.length - dst)), dst);
  psx.cpu.gpr[28] = exe.gp;
  if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
  psx.cpu.setPc(exe.pc);
  psx.cpu.hookPc = 0xb0;
  psx.cpu.onHook = () => {};
};
const g: any = psx.gpu;
const orig = g.execute.bind(g);
if (process.env.POLY) { const pw = g.polylineWord.bind(g); g.polylineWord = (w: number) => { console.log("  poly word", (w>>>0).toString(16)); pw(w); }; }
let n = 0;
g.execute = () => {
  if (n++ < maxCmds) console.log(Array.from(g.buf.subarray(0, g.bufNeed)).map((v: number) => (v >>> 0).toString(16).padStart(8, '0')).join(' '));
  if (process.env.CLUTDBG && (g.buf[0] >>> 24) === 0x64) { const cl = (g.buf[2] >>> 16); const cy=(cl>>6)&511, cx=(cl&63)*16; console.log("  clut@", cx, cy, Array.from(g.vram.subarray(cy*1024+cx, cy*1024+cx+256)).filter((_:number,i:number)=>i%32<3).map((v:number)=>v.toString(16)).join(" "), "tex row", Array.from(g.vram.subarray(((g.buf[2]>>>8)&255)*1024, ((g.buf[2]>>>8)&255)*1024+4)).map((v:number)=>v.toString(16)).join(" ")); }
  orig();
};
for (let f = 0; f < frames; f++) psx.runFrame();
console.log('total cmds', n);
