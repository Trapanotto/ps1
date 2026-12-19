/**
 * Compact hardware-vs-emulator summary for dma/chopping and dma/chain-looping (run the suite first).
 *   npx vite-node tools/bus-cmp.ts
 * Prints per-window extra cycles (hardware / ours) for the chopping grid, the block-mode error,
 * and the chain-looping values.
 */
import { readFileSync } from 'node:fs';

const rd = (f: string): string[] => readFileSync(f, 'utf8').split(/\r?\n/);
const hw = rd('roms/ps1-tests/dma/chopping/psx.log');
const ours = rd('out/suite/dma_chopping_chopping.log');
const key = (l: string): string => l.replace(/took\s+\d+.*$/, '').trim();
const val = (l: string): number => Number(/took\s+(\d+)/.exec(l)?.[1] ?? NaN);
const om = new Map<string, number>();
for (const l of ours) if (/took/.test(l)) om.set(key(l), val(l));
let bsAbs = 0;
let bsN = 0;
let bsSum = 0;
const grid: string[] = [];
let dwAbs = 0;
let dwN = 0;
for (const l of hw) {
  if (!/took/.test(l)) continue;
  const h = val(l);
  const o = om.get(key(l)) ?? NaN;
  const m = /dmaWindow:\s+(\d+) words, cpuWindow:\s+(\d+)/.exec(l);
  if (m) {
    const dw = +m[1];
    const cw = +m[2];
    const W = 2048 / dw - 1;
    const cap = Math.min(cw, 32 * dw);
    const ex = (t: number): string => ((t - 2196) / W - cap - 6).toFixed(2).padStart(6);
    grid.push(`dw=${dw} cw=${cw}`.padEnd(14) + ` hw ${ex(h)} ours ${ex(o)}  diff ${String(o - h).padStart(6)}`);
    dwAbs += Math.abs(o - h);
    dwN++;
  } else if (/blockSize/.test(l)) {
    bsAbs += Math.abs(o - h);
    bsSum += o - h;
    bsN++;
  } else grid.push(`sync0 hw ${h} ours ${o}`);
}
console.log(grid.join('\n'));
console.log(`chopping grid mean |diff| ${(dwAbs / dwN).toFixed(1)}; block mode mean |diff| ${(bsAbs / bsN).toFixed(1)} mean diff ${(bsSum / bsN).toFixed(1)}`);
const cl = rd('out/suite/dma_chain-looping_chain-looping.log').filter((l) => /took/.test(l)).map((l) => /took (\d+)/.exec(l)?.[1]);
console.log(`chain-looping ${cl.join(' ')} (hw 16040 16032 25632 25640)`);
