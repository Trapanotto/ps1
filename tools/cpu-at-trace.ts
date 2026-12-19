/**
 * cpu/access-time window tracer: for every timer-2 measurement window (counter write -> counter read) prints the
 * executed instruction addresses (loop iterations 2..99 collapsed) with I-cache misses marked, plus the cycle time.
 *   npx vite-node tools/cpu-at-trace.ts -- roms/ps1-tests/cpu/access-time/access-time.exe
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
const cpu = psx.cpu as unknown as { pc: number; nextPc: number; hookPc: number; onHook: (() => void) | null; icacheTag: Int32Array; gpr: Uint32Array; setPc(p: number): void };
let inWin = false;
let t0 = 0;
let trace: string[] = [];
let ttyHook: (() => void) | null = null;
const step = (): void => {
  const pc = cpu.pc >>> 0;
  if (pc === 0xb0 && ttyHook) ttyHook();
  if (inWin) {
    const phys = pc & 0x1fffffff;
    const miss = cpu.icacheTag[(phys >>> 2) & 0x3ff] !== phys;
    trace.push(`${(pc & 0xfffff).toString(16)}${miss ? '*' : ''}@${psx.sched.now - t0}`);
  }
  cpu.hookPc = inWin ? cpu.nextPc >>> 0 : 0xb0;
};
psx.cpu.hookPc = 0x80030000;
psx.cpu.onHook = () => {
  psx.ram.set(exe.data, exe.loadAddr & 0x1fffff);
  psx.cpu.gpr[28] = exe.gp;
  if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
  psx.cpu.setPc(exe.pc);
  ttyHook = () => {
    if ((psx.cpu.gpr[9] & 0xff) === 0x3d) log += String.fromCharCode(psx.cpu.gpr[4] & 0xff);
  };
  psx.cpu.hookPc = 0xb0;
  psx.cpu.onHook = step;
};
const bus = psx.bus;
const w16 = bus.write16.bind(bus);
bus.write16 = (a: number, v: number) => {
  w16(a, v);
  if ((a & 0x1fffffff) === 0x1f801120) {
    inWin = true;
    t0 = psx.sched.now;
    trace = [];
    cpu.hookPc = cpu.pc >>> 0;
  }
};
const r16 = bus.read16.bind(bus);
bus.read16 = (a: number) => {
  if (inWin && (a & 0x1fffffff) === 0x1f801120) {
    inWin = false;
    const t = psx.sched.now;
    // collapse repeated loop iterations: keep entries whose pc was not seen 2+ times before, plus the tail
    const seen = new Map<string, number>();
    const out: string[] = [];
    let skipped = 0;
    for (const e of trace) {
      const k = e.split('@')[0].replace('*', '');
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      if (n <= 1 || e.includes('*')) {
        if (skipped) out.push(`..(${skipped})`);
        skipped = 0;
        out.push(e);
      } else skipped++;
    }
    if (skipped) out.push(`..(${skipped})`);
    console.log(`win ${t - t0}: ${out.join(' ')}`);
    cpu.hookPc = 0xb0;
  }
  return r16(a);
};
for (let f = 0; f < 400 && !log.includes('Done.'); f++) psx.runFrame();
