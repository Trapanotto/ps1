/**
 * dma/chopping experiment: run the test with optional monkey patches and print hardware vs. ours
 * for every chopping cell (cycles, % diff) and the "(GPU busy)" flags.
 *   npx vite-node tools/dma-chop-exp.ts -- [--ioextra N] [--all]
 * --ioextra N: a CPU read of a DMA register stalls the CPU N more cycles after its bus cycle
 *              (hypothesis: load-use latency of an I/O read, see the report in dma.ts).
 */
import { readFileSync } from 'node:fs';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { runExe } from './cd-common';

const args = process.argv.slice(2).filter((a) => a !== '--');
const opt = (n: string, d: number) => {
  const i = args.indexOf(n);
  return i >= 0 ? Number(args[i + 1]) : d;
};
const ioExtra = opt('--ioextra', 0);
const all = args.includes('--all');
const psx = new Psx(new Uint8Array(readFileSync('SCPH1001.BIN')), { push() {} });
const exe = parseExe(new Uint8Array(readFileSync('roms/ps1-tests/dma/chopping/chopping.exe')));
const bus = psx.bus as any;
if (ioExtra) {
  const o = bus.slowRead.bind(bus);
  bus.slowRead = (p: number, size: number, a: number) => {
    const v = o(p, size, a);
    if (p >= 0x1f801080 && p < 0x1f801100) psx.sched.now += ioExtra;
    return v;
  };
}
const ours: string[] = [];
runExe(psx, exe, { maxFrames: 2500, onLine: (l) => ours.push(l) });
const hw = readFileSync('roms/ps1-tests/dma/chopping/psx.log', 'utf8').split(/\r?\n/);
const key = (l: string) => l.replace(/took.*$/, '').trim();
const om = new Map(ours.filter((l) => /took/.test(l)).map((l) => [key(l), l]));
let bad = 0, n = 0, sum = 0;
for (const l of hw) {
  if (!/took/.test(l)) continue;
  if (!all && !/dmaWindow/.test(l)) continue;
  const o = om.get(key(l)) ?? '';
  const t = Number(/took\s+(\d+)/.exec(l)![1]);
  const u = Number(/took\s+(\d+)/.exec(o)?.[1]);
  const hb = /busy/.test(l), ob = /busy/.test(o);
  const d = ((u - t) / t) * 100;
  const flag = Math.abs(d) > 5 || hb !== ob ? ' <<' : '';
  if (flag) bad++;
  n++;
  sum += Math.abs(u - t);
  const k = key(l).replace(/DMA2, SyncMode: (\d), 8192 bytes, /, 'm$1 ').replace(/\s+\.\.\.$/, '');
  console.log(`${k.padEnd(48)} hw ${String(t).padStart(6)}${hb ? '*' : ' '} ours ${String(u).padStart(6)}${ob ? '*' : ' '} ${d.toFixed(2).padStart(6)}%${flag}`);
}
console.log(`cells ${n}, outside 5 % or busy mismatch: ${bad}, mean |diff| ${(sum / n).toFixed(1)}  (* = GPU busy)`);
