/** dma/chopping: lines whose "(GPU busy)" suffix differs between hardware and our log. */
import { readFileSync } from 'node:fs';
const hw = readFileSync('roms/ps1-tests/dma/chopping/psx.log', 'utf8').split(/\r?\n/).filter((l) => /took/.test(l));
const ours = readFileSync('out/suite/dma_chopping_chopping.log', 'utf8').split(/\r?\n/).filter((l) => /took/.test(l));
const key = (l: string) => l.replace(/took.*$/, '').trim();
const om = new Map(ours.map((l) => [key(l), l]));
let hb = 0, ob = 0, both = 0;
for (const l of hw) {
  const o = om.get(key(l)) ?? '';
  const a = /busy/.test(l), b = /busy/.test(o);
  if (a) hb++; if (b) ob++; if (a && b) both++;
  const t = Number(/took\s+(\d+)/.exec(l)![1]), u = Number(/took\s+(\d+)/.exec(o)?.[1]);
  const bad = a !== b || Math.abs(u - t) > 0.05 * t;
  if (bad) console.log(`${key(l).replace(/DMA2, SyncMode: /, 'm')}  hw ${t}${a ? ' busy' : ''}  ours ${u}${b ? ' busy' : ''}`);
}
console.log(`busy: hw ${hb}, ours ${ob}, both ${both}`);
