/**
 * Debug helper for the ps1-tests cpu/access-time measurements: runs a test EXE
 * and, for every window between a write to the timer 2 counter and the next read
 * of it, prints the elapsed cycles and the I-cache refills done in the window.
 *   npx vite-node tools/cpu-probe.ts -- roms/ps1-tests/cpu/access-time/access-time.exe
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';

const args = process.argv.slice(2).filter((a) => a !== '--');
const bios = new Uint8Array(readFileSync(join(import.meta.dirname, '..', 'SCPH1001.BIN')));
const psx = new Psx(bios, { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(args[0])));
let log = '';
psx.cpu.hookPc = 0x80030000;
psx.cpu.onHook = () => {
  const dst = exe.loadAddr & 0x1fffff;
  psx.ram.set(exe.data, dst);
  psx.cpu.gpr[28] = exe.gp;
  if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
  psx.cpu.setPc(exe.pc);
  psx.cpu.hookPc = 0xb0;
  psx.cpu.onHook = () => {
    if ((psx.cpu.gpr[9] & 0xff) === 0x3d) log += String.fromCharCode(psx.cpu.gpr[4] & 0xff);
  };
};

const cpu = psx.cpu as unknown as { refill(p: number): number; curPc: number };
const bus = psx.bus;
let inWin = false;
let t0 = 0;
let fills: string[] = [];
const origRefill = cpu.refill.bind(cpu);
cpu.refill = (p: number) => {
  if (inWin) fills.push(`${(p >>> 0).toString(16)}/${4 - ((p >>> 2) & 3)}`);
  return origRefill(p);
};
const w16 = bus.write16.bind(bus);
bus.write16 = (a: number, v: number) => {
  w16(a, v);
  if ((a & 0x1fffffff) === 0x1f801120) {
    inWin = true;
    t0 = psx.sched.now;
    fills = [];
  }
};
const r16 = bus.read16.bind(bus);
bus.read16 = (a: number) => {
  if (inWin && (a & 0x1fffffff) === 0x1f801120) {
    inWin = false;
    const t = psx.sched.now;
    const v = r16(a);
    console.log(`win end pc=${(cpu.curPc >>> 0).toString(16)} cycles=${t - t0} timer=${v} fills=${fills.join(' ')}`);
    return v;
  }
  return r16(a);
};
for (let f = 0; f < 400 && !log.includes('Done.'); f++) psx.runFrame();
console.log(log);
