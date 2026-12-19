/**
 * dma/chopping: abstract bus model (CPU polling loop vs. chopped DMA), wider parameter search.
 *   npx vite-node tools/dma-chop-sim2.ts -- [P r h g tie capOff]
 * P: CPU loop period (read grant -> next read request), r: cycles the read keeps the bus,
 * h: grant latency of a CPU read that waited for a DMA window, g: gap (wake = end + cw + g),
 * tie: 1 = a CPU request at the DMA's wake goes first, capOff: CPU window for cw > 32*dw is
 * 32*dw - capOff.
 */
import { readFileSync } from 'node:fs';
const hw = new Map<string, number>();
for (const l of readFileSync('roms/ps1-tests/dma/chopping/psx.log', 'utf8').split(/\r?\n/)) {
  const m = /dmaWindow:\s+(\d+) words, cpuWindow:\s+(\d+) clks \.\.\. took\s+(\d+)/.exec(l);
  if (m) hw.set(`${m[1]},${m[2]}`, +m[3]);
}
function sim(dw: number, cw: number, P: number, r: number, h: number, g: number, tie: boolean, capOff: number): number {
  let frac = 0, q = 0, cpuFree = 0, wake = 0, left = 2048, t = 0;
  const cap = cw <= 32 * dw ? cw : 32 * dw - capOff;
  while (left > 0) {
    let s = wake > cpuFree ? wake : cpuFree;
    while (q < s || (tie && q === s)) {
      const gnt = q > cpuFree ? q : cpuFree;
      cpuFree = gnt + r;
      q = gnt + P;
      if (cpuFree > s) s = cpuFree;
    }
    let n = Math.min(dw, left);
    left -= n;
    let e = s;
    for (; n > 0; n--) { frac += 17; e += frac >> 4; frac &= 15; }
    if (q < e) { cpuFree = e + h + r; q = e + h + P; }
    t = e;
    wake = e + cap + g;
  }
  return t;
}
const dws = [1, 2, 4, 8, 16, 32, 64, 128], cws = [1, 2, 4, 8, 16, 32, 64, 128];
function score(p: number[], print: boolean): number {
  const [P, r, h, g, tie, capOff] = p;
  let err = 0;
  for (const dw of dws) {
    const row: string[] = [];
    for (const cw of cws) {
      const H = hw.get(`${dw},${cw}`)!;
      const W = 2048 / dw - 1;
      const cap = Math.min(cw, 32 * dw);
      const hx = (H - 2196) / W - cap - 6;
      const ex = (sim(dw, cw, P, r, h, g, tie === 1, capOff) - 2176) / W - cap - 6;
      const d = Math.abs(hx - ex) * W; // cycles
      err += Math.min(d, 400) ** 2;
      row.push(`${hx.toFixed(2).padStart(6)}/${ex.toFixed(2).padStart(5)}`);
    }
    if (print) console.log(`dw=${String(dw).padStart(3)} ${row.join(' ')}`);
  }
  return err;
}
const a = process.argv.slice(2).filter((x) => x !== '--').map(Number);
if (a.length >= 6) console.log('err', score(a, true).toFixed(0));
else {
  const res: [number, string][] = [];
  for (let P = 6; P <= 12; P++) for (let r = 1; r < Math.min(5, P); r++) for (let h = 0; h <= 3; h++)
    for (let g = 3; g <= 7; g++) for (const tie of [0, 1]) for (const co of [0, 1]) {
      const p = [P, r, h, g, tie, co];
      res.push([score(p, false), p.join(' ')]);
    }
  res.sort((x, y) => x[0] - y[0]);
  for (const [e, s] of res.slice(0, 20)) console.log(e.toFixed(0), s);
}
