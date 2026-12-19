/** gpu/bandwidth: hardware vs. our hblanks per line, and the difference (run the suite first). */
import { readFileSync } from 'node:fs';
const p = (f: string) => readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => /hblanks/.test(l)).map((l) => [l.slice(0, 30).trim(), Number(/hblanks:\s*(\d+)/.exec(l)![1])] as const);
const h = p('roms/ps1-tests/gpu/bandwidth/psx.log');
const o = new Map(p('out/suite/gpu_bandwidth_bandwidth.log'));
let prev = 0, prevO = 0;
for (const [k, v] of h) {
  const w = o.get(k) ?? NaN;
  console.log(`${k.padEnd(30)} hw ${String(v).padStart(6)} ours ${String(w).padStart(6)} diff ${String(w - v).padStart(5)}   step hw ${v - prev} ours ${w - prevO}`);
  prev = v; prevO = w;
}
