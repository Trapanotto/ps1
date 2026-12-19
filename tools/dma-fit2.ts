/** Per-dmaWindow fit of dma/chopping: T = A + (W-1)*(min(cw,cap) + g) for cw >= minCw. */
import { readFileSync } from 'node:fs';
const minCw = Number(process.argv.slice(2).filter((a) => a !== '--')[0] ?? 8);
const hw = readFileSync('roms/ps1-tests/dma/chopping/psx.log', 'utf8').split(/\r?\n/);
const rows: { dw: number; cw: number; t: number }[] = [];
for (const l of hw) {
  const m = /dmaWindow:\s+(\d+) words, cpuWindow:\s+(\d+) clks \.\.\. took\s+(\d+)/.exec(l);
  if (m) rows.push({ dw: +m[1], cw: +m[2], t: +m[3] });
}
for (const dw of [1, 2, 4, 8, 16, 32, 64, 128]) {
  const rs = rows.filter((r) => r.dw === dw && r.cw >= minCw && r.cw <= 32 * dw);
  const W1 = 2048 / dw - 1;
  // y = t - W1*cw = A + W1*g ; single x value, so only A + W1*g determinable: print per-window total
  const ys = rs.map((r) => r.t - W1 * r.cw);
  const mean = ys.reduce((a, b) => a + b, 0) / ys.length;
  console.log(`dw=${dw} W-1=${W1} (t - (W-1)*cw): ${ys.join(' ')}  mean ${mean.toFixed(0)}  => if A=2196: g=${((mean - 2196) / W1).toFixed(3)}`);
}
