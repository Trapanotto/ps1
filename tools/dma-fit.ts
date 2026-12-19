/**
 * Least-squares fit of the dma/chopping hardware grid:
 *   T(dw, cw) = O + N*c + (W-1)*(min(cw, cap(dw)) + g)        W = N/dw windows
 * Prints the fitted constants and the residual per grid cell.
 *   npx vite-node tools/dma-fit.ts [minCw]
 */
import { readFileSync } from 'node:fs';

const minCw = Number(process.argv.slice(2).filter((a) => a !== '--')[0] ?? 8);
const hw = readFileSync('roms/ps1-tests/dma/chopping/psx.log', 'utf8').split(/\r?\n/);
const N = 2048;
type Row = { dw: number; cw: number; t: number };
const rows: Row[] = [];
for (const l of hw) {
  const m = /dmaWindow:\s+(\d+) words, cpuWindow:\s+(\d+) clks \.\.\. took\s+(\d+)/.exec(l);
  if (m) rows.push({ dw: +m[1], cw: +m[2], t: +m[3] });
}
const eff = (r: Row) => Math.min(r.cw, 32 * r.dw);
// Remove the known CPU-window part, then fit t' = O + (W-1)*g  (N*c folds into O).
const use = rows.filter((r) => r.cw >= minCw);
let sx = 0, sy = 0, sxx = 0, sxy = 0;
for (const r of use) {
  const x = N / r.dw - 1;
  const y = r.t - x * eff(r);
  sx += x; sy += y; sxx += x * x; sxy += x * y;
}
const n = use.length;
const g = (n * sxy - sx * sy) / (n * sxx - sx * sx);
const O = (sy - g * sx) / n;
console.log(`fit over cw>=${minCw}: per-window overhead g=${g.toFixed(3)}  constant (O + N*c)=${O.toFixed(1)}  -> c=${((O) / N).toFixed(4)} if O=0`);
for (const r of rows) {
  const x = N / r.dw - 1;
  const p = O + x * (eff(r) + g);
  console.log(`dw=${String(r.dw).padStart(3)} cw=${String(r.cw).padStart(3)} hw ${String(r.t).padStart(6)} model ${p.toFixed(0).padStart(6)} resid ${(r.t - p).toFixed(0).padStart(5)}  per-window resid ${((r.t - p) / Math.max(x, 1)).toFixed(2)}`);
}
