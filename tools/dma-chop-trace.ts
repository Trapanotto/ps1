/**
 * dma/chopping: trace DMA unit starts / ends and CPU bus accesses during one chopped transfer.
 *   npx vite-node tools/dma-chop-trace.ts -- <dwLog2> <cwLog2> [count]
 */
import { readFileSync } from 'node:fs';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { runExe } from './cd-common';

const a = process.argv.slice(2).filter((x) => x !== '--').map(Number);
const DW = a[0] ?? 0, CW = a[1] ?? 1, COUNT = a[2] ?? 40;
const psx = new Psx(new Uint8Array(readFileSync('SCPH1001.BIN')), { push() {} });
const exe = parseExe(new Uint8Array(readFileSync('roms/ps1-tests/dma/chopping/chopping.exe')));
const dma = psx.dma as any;
const bus = psx.bus as any;
const sched = psx.sched;
const want = (c: number) => (c & 0x100) !== 0 && ((c >>> 16) & 7) === DW && ((c >>> 20) & 7) === CW && ((c >>> 9) & 3) === 0;
const ev: string[] = [];
let on = false;
let t0 = 0;
let units = 0;
const ou = dma.unit.bind(dma);
dma.unit = (ch: number) => {
  on = want(dma.chcr[2]) && dma.active[2];
  if (on && units === 0) t0 = sched.now;
  const s = sched.now;
  ou(ch);
  if (on && units++ < COUNT) ev.push(`unit ${s - t0} -> ${sched.now - t0}  wake ${dma.wake[2] - t0}`);
};
for (const name of ['slowRead', 'ramReadTime', 'fetchWord', 'ramWriteTime']) {
  const o = bus[name].bind(bus);
  bus[name] = (...args: any[]) => {
    const s = sched.now;
    const r = o(...args);
    if (on && units > 0 && units <= COUNT) ev.push(`  cpu ${name} ${args[0]?.toString?.(16) ?? ''} ${s - t0} -> ${sched.now - t0} pc ${(psx.cpu as any).pc?.toString(16)}`);
    return r;
  };
}
let done = false;
runExe(psx, exe, {
  maxFrames: 2500,
  onLine: (l) => {
    if (on && !done && /took/.test(l)) {
      console.log(l);
      done = true;
    }
  },
});
console.log(ev.join('\n'));
