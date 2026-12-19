/** Die schedule (floor everywhere) with constant offsets added to the pass sums. */
import { blocks, eval8, scale, type Blk } from './mdec-search';
import { c12 } from './mdec-odd';
const M1 = scale.map((v) => v >> 3), M2 = scale.map((v) => v >> 4);
const cs = blocks.map((b) => c12(b));
const t = new Int32Array(64), o = new Int32Array(64);
export function die(c: Int32Array, r1: number, r2: number, pm: number, out = o) {
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
    let sum = 0;
    for (let z = 0; z < 8; z++) { const pr = c[z * 8 + a] * M1[z * 8 + s]; sum += pm ? Math.trunc(pr / 128) : pr >> 7; }
    t[s * 8 + a] = (sum + r1) >> 4;
  }
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
    let sum = 0;
    for (let z = 0; z < 8; z++) { const pr = t[a * 8 + z] * M2[z * 8 + s]; sum += pm ? Math.trunc(pr / 128) : pr >> 7; }
    let v = (sum + r2) >> 7;
    v = (v + 1) >> 1; v = (v << 23) >> 23;
    out[a * 8 + s] = v < -128 ? -128 : v > 127 ? 127 : v;
  }
  return out;
}
function score(r1: number, r2: number, pm: number, lim = blocks.length) {
  let bad = 0;
  for (let bi = 1; bi < lim; bi++) { const b = blocks[bi]; const out = die(cs[bi], r1, r2, pm); for (let i = 0; i < 64; i++) { const h = b.hw[i]; if (h !== null && out[i] !== h) bad++; } }
  return bad;
}
const res: [number, number, number, number][] = [];
for (const pm of [0, 1]) for (let r1 = 0; r1 < 16; r1++) for (let r2 = 0; r2 < 128; r2 += 4) res.push([score(r1, r2, pm, 300), r1, r2, pm]);
res.sort((a, b) => a[0] - b[0]);
for (const r of res.slice(0, 8)) {
  const f = (bb: Blk) => die(c12(bb), r[1], r[2], r[3]);
  console.log(`r1 ${r[1]} r2 ${r[2]} pm ${r[3]}: sub ${r[0]} full ${score(r[1], r[2], r[3])} 8bit ${eval8(f)}`);
}
import { evalFrame } from './mdec-search';
for (const [r1, r2, pm] of [[0, 12, 0], [0, 8, 1], [0, 0, 0], [0, 64, 0]]) {
  const f = (bb: Blk) => die(c12(bb), r1, r2, pm);
  console.log(`r1 ${r1} r2 ${r2} pm ${pm}: frame24 ${evalFrame(f)}`);
}
