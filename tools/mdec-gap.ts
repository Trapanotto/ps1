/** Measures CPU cycles between an MDEC data read and the following status read (frame-15bit PIO loop). */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { Mdec } from '../src/core/mdec';
const ROOT = join(import.meta.dirname, '..');
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const psx = new Psx(bios, { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(join(ROOT, 'roms/ps1-tests', process.argv.slice(2).filter((a) => a !== '--')[0]))));
let lastData = -1;
const gaps = new Map<number, number>();
const r0 = Mdec.prototype.read;
Mdec.prototype.read = function (this: Mdec, a: number, s: number) {
  if ((a & 4) === 0) lastData = psx.sched.now;
  else if (lastData >= 0) { const g = psx.sched.now - lastData; gaps.set(g, (gaps.get(g) ?? 0) + 1); lastData = -1; }
  return r0.call(this, a, s);
};
psx.cpu.hookPc = 0x80030000;
psx.cpu.onHook = () => {
  psx.ram.set(exe.data.subarray(0, Math.min(exe.data.length, psx.ram.length - (exe.loadAddr & 0x1fffff))), exe.loadAddr & 0x1fffff);
  psx.cpu.gpr[28] = exe.gp; if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp; psx.cpu.setPc(exe.pc); psx.cpu.hookPc = -1;
};
for (let f = 0; f < 200; f++) psx.runFrame();
console.log(JSON.stringify([...gaps.entries()].sort((a, b) => a[0] - b[0]).slice(0, 12)));
