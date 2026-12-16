/**
 * Timing probe for the timers / CPU timing work: runs a ps1-tests EXE and, for every window from a write to a
 * timer mode register to the next read of that timer's counter, prints the elapsed cycles and the I-cache refills
 * done inside the window (address/words).
 *   npx vite-node tools/tm-probe.ts -- roms/ps1-tests/timers/timers.exe [maxWindows]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { ROOT, runExe } from './cd-common';

const args = process.argv.slice(2).filter((a) => a !== '--');
const maxWin = args[1] ? Number(args[1]) : 200;
const psx = new Psx(new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN'))), { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(args[0])));

const cpu = psx.cpu as unknown as { refill(p: number): number; curPc: number };
const bus = psx.bus;
let win = -1;
let t0 = 0;
let fills: string[] = [];
let shown = 0;
const origRefill = cpu.refill.bind(cpu);
cpu.refill = (p: number) => {
  const before = psx.sched.now;
  const r = origRefill(p);
  if (win >= 0) fills.push(`${(p >>> 0).toString(16)}/${4 - ((p >>> 2) & 3)}:${psx.sched.now - before}`);
  return r;
};
const w16 = bus.write16.bind(bus);
bus.write16 = (a: number, v: number) => {
  w16(a, v);
  const p = a & 0x1fffffff;
  if (p >= 0x1f801100 && p < 0x1f801130 && (p & 0xf) === 4) {
    win = (p >> 4) & 3;
    t0 = psx.sched.now;
    fills = [];
  }
};
const r16 = bus.read16.bind(bus);
bus.read16 = (a: number) => {
  const p = a & 0x1fffffff;
  if (win >= 0 && p === 0x1f801100 + win * 16) {
    const t = psx.sched.now;
    const v = r16(a);
    if (shown++ < maxWin) console.log(`T${win} mode->read ${t - t0} cy, value ${v}, pc=${(cpu.curPc >>> 0).toString(16)} fills ${fills.join(' ')}`);
    win = -1;
    return v;
  }
  return r16(a);
};
runExe(psx, exe, { maxFrames: 1500 });
