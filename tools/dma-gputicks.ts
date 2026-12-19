/**
 * gpu/bandwidth: per output line, the GP0 commands submitted, their total busy ticks and the CPU
 * cycles that elapsed (to separate GPU-bound from CPU-bound measurements).
 *   npx vite-node tools/dma-gputicks.ts
 */
import { readFileSync } from 'node:fs';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { runExe } from './cd-common';
const psx = new Psx(new Uint8Array(readFileSync('SCPH1001.BIN')), { push() {} });
const exe = parseExe(new Uint8Array(readFileSync('roms/ps1-tests/gpu/bandwidth/bandwidth.exe')));
const g = psx.gpu as any;
const st = new Map<string, { n: number; ticks: number }>();
let stallCycles = 0;
const orig = g.submit.bind(g);
g.submit = (words: number, ticks: number) => {
  const cmd = (g.buf[0] >>> 24).toString(16);
  const e = st.get(cmd) ?? { n: 0, ticks: 0 };
  e.n++;
  e.ticks += ticks;
  (e as any).pr = [g.pixAcc, g.rowAcc, g.texDepth];
  st.set(cmd, e);
  const t = psx.sched.now;
  orig(words, ticks);
  stallCycles += psx.sched.now - t;
};
let t0 = psx.sched.now;
runExe(psx, exe, {
  maxFrames: 3000,
  onLine: (l) => {
    const el = psx.sched.now - t0;
    console.log(l.slice(0, 30), `elapsed ${el.toFixed(0)}`, `stall ${stallCycles.toFixed(0)}`, JSON.stringify([...st.entries()].map(([k, v]) => [k, v.n, Math.round(v.ticks), (v as any).pr])));
    st.clear();
    stallCycles = 0;
    t0 = psx.sched.now;
  },
});
