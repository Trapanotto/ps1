/** dma/chopping sync mode 1: least-squares T = words*c + blocks*o per block-size range (hardware and ours). */
import { readFileSync } from 'node:fs';
const rd = (f: string) => {
  const m = new Map<number, number>();
  for (const l of readFileSync(f, 'utf8').split(/\r?\n/)) {
    const r = /blockSize:\s+(\d+)\s+\.\.\. took\s+(\d+)/.exec(l);
    if (r) m.set(+r[1], +r[2]);
  }
  return m;
};
const hw = rd('roms/ps1-tests/dma/chopping/psx.log');
const us = rd('out/suite/dma_chopping_chopping.log');
function fit(m: Map<number, number>, lo: number, hi: number) {
  let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0;
  for (const [bs, t] of m) {
    if (bs < lo || bs > hi) continue;
    const B = Math.floor(2048 / bs), w = B * bs;
    a11 += w * w; a12 += w * B; a22 += B * B; b1 += w * t; b2 += B * t;
  }
  const det = a11 * a22 - a12 * a12;
  return [(b1 * a22 - b2 * a12) / det, (a11 * b2 - a12 * b1) / det];
}
for (const [lo, hi] of [[1, 16], [17, 64], [17, 32], [33, 64], [1, 64]]) {
  const h = fit(hw, lo, hi), o = fit(us, lo, hi);
  console.log(`bs ${lo}-${hi}: hw c=${h[0].toFixed(3)} o=${h[1].toFixed(2)}   ours c=${o[0].toFixed(3)} o=${o[1].toFixed(2)}`);
}
