/**
 * Side-by-side hardware vs. emulator numbers for dma/chopping (run the suite first).
 *   npx vite-node tools/dma-cmp.ts
 */
import { readFileSync } from 'node:fs';

const hw = readFileSync('roms/ps1-tests/dma/chopping/psx.log', 'utf8').split(/\r?\n/);
const ours = readFileSync('out/suite/dma_chopping_chopping.log', 'utf8').split(/\r?\n/);
const key = (l: string) => l.replace(/took\s+\d+.*$/, '').trim();
const val = (l: string) => Number(/took\s+(\d+)/.exec(l)?.[1] ?? NaN);
const om = new Map<string, number>();
for (const l of ours) if (/took/.test(l)) om.set(key(l), val(l));
const grid: string[] = [];
let sum = 0;
let n = 0;
for (const l of hw) {
  if (!/took/.test(l)) continue;
  const k = key(l);
  const h = val(l);
  const o = om.get(k) ?? NaN;
  const d = o - h;
  sum += Math.abs(d);
  n++;
  const m = /dmaWindow:\s+(\d+) words, cpuWindow:\s+(\d+)/.exec(k);
  const b = /blockSize:\s+(\d+)/.exec(k);
  const tag = m ? `dw=${m[1]} cw=${m[2]}` : b ? `bs=${b[1]}` : 'sync0';
  grid.push(`${tag.padEnd(16)} hw ${String(h).padStart(6)} ours ${String(o).padStart(6)} diff ${String(d).padStart(6)} (${((d / h) * 100).toFixed(2)}%)`);
}
console.log(grid.join('\n'));
console.log(`mean |diff| ${(sum / n).toFixed(1)}`);
