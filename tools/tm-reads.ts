/**
 * Logs every CPU read of the given I/O halfwords (hex physical addresses) with the cycle time, the delta to the
 * previous logged read of the same address and the value read; only between the n-th and m-th logged read.
 *   npx vite-node tools/tm-reads.ts -- roms/ps1-tests/timers/timers.exe 1f801120,1f801124 [from] [count]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { ROOT, runExe } from './cd-common';

const args = process.argv.slice(2).filter((a) => a !== '--');
const addrs = args[1].split(',').map((a) => parseInt(a, 16) >>> 0);
const from = Number(args[2] ?? 0);
const count = Number(args[3] ?? 400);
const psx = new Psx(new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN'))), { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(args[0])));
const cpu = psx.cpu as unknown as { curPc: number };
const bus = psx.bus;
const last = new Map<number, number>();
let n = 0;
const wrap = (name: 'read16' | 'write16'): void => {
  const f = bus[name].bind(bus) as (a: number, v?: number) => number;
  (bus as unknown as Record<string, unknown>)[name] = (a: number, v?: number) => {
    const p = (a & 0x1fffffff) >>> 0;
    const t = psx.sched.now;
    const r = f(a, v);
    if (addrs.includes(p)) {
      if (n >= from && n < from + count) {
        const d = t - (last.get(p) ?? t);
        console.log(`${name === 'read16' ? 'R' : 'W'} ${p.toString(16)} t=${t} d=${d} ${name === 'read16' ? 'val' : 'wr'}=${name === 'read16' ? r : v} pc=${(cpu.curPc >>> 0).toString(16)}`);
      }
      last.set(p, t);
      n++;
    }
    return r;
  };
};
wrap('read16');
wrap('write16');
runExe(psx, exe, { maxFrames: 1500 });
