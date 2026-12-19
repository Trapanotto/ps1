/**
 * Timeline of DMA units and CPU bus accesses at the start of a transfer in a test exe.
 *   npx vite-node tools/bus-trace.ts -- <exe> <nth transfer start on ch> [ch=2] [cycles=200]
 * A transfer start is a CHCR write that sets bit 24 on channel `ch`.
 */
import { readFileSync } from 'node:fs';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { runExe } from './cd-common';

const args = process.argv.slice(2).filter((a) => a !== '--');
const exe = parseExe(new Uint8Array(readFileSync(args[0])));
const nth = Number(args[1] ?? 1);
const chSel = Number(args[2] ?? 2);
const span = Number(args[3] ?? 200);
const chcrSel = args[4] ? parseInt(args[4], 16) : -1;
const psx = new Psx(new Uint8Array(readFileSync('SCPH1001.BIN')), { push() {} });
const dma = psx.dma as any;
const bus = psx.bus as any;
const cpu = psx.cpu as any;
const sched = psx.sched;
let starts = 0;
let t0 = -1;
const log: string[] = [];
const on = (): boolean => t0 >= 0 && sched.now - t0 < span;
const rel = (t: number): string => (t - t0).toFixed(2);

const w = dma.write.bind(dma);
dma.write = (a: number, s: number, v: number) => {
  const off = a & 0x7f;
  if (off === chSel * 0x10 + 8 && v & 0x01000000 && (chcrSel < 0 || (v >>> 0) === chcrSel)) {
    starts++;
    if (starts === nth) {
      t0 = sched.now;
      log.push(`start chcr=${(v >>> 0).toString(16)} bcr=${(dma.bcr[chSel] >>> 0).toString(16)} at ${t0}`);
    }
  }
  w(a, s, v);
};
const unit = dma.unit.bind(dma);
dma.unit = (ch: number) => {
  const s = sched.now;
  unit(ch);
  if (on()) log.push(`  DMA ch${ch} unit ${rel(s)} .. ${rel(sched.now)}  next ${rel(dma.wake[ch])}`);
};
for (const fn of ['slowRead', 'ramReadTime', 'ramWriteTime', 'fetchWord']) {
  const o = bus[fn].bind(bus);
  bus[fn] = (...a: number[]) => {
    const s = sched.now;
    const hold = dma.holdUntil;
    const r = o(...a);
    if (on() && (fn !== 'slowRead' || ((a[0] >>> 0) & 0x1fffffff) >= 0x1f801000))
      log.push(`    CPU ${fn}${fn === 'slowRead' || fn === 'fetchWord' ? ' ' + (a[0] >>> 0).toString(16) : ''} pc=${(cpu.curPc >>> 0).toString(16)} ${rel(s)} -> ${rel(sched.now)} (hold ${rel(hold)})`);
    return r;
  };
}
runExe(psx, exe, { maxFrames: 2000 });
console.log(log.join('\n'));
