/** Grid search over separable fixed-point IDCT variants incl. intermediate clamp/wrap. */
import { blocks, coefs, evaluate, scale, type Blk } from './mdec-search';

const dqs: [string, (A: number) => number][] = [
  ['trunc(A+4)/8', (A) => Math.trunc((A + 4) / 8)],
  ['floor(A+4)/8', (A) => Math.floor((A + 4) / 8)],
  ['symround', (A) => Math.sign(A) * Math.floor((Math.abs(A) + 4) / 8)],
  ['x16-8', (A) => (Math.floor(A / 8) * 16 + (A ? (A < 0 ? 8 : -8) : 0)) / 16],
  ['exact', (A) => A / 8],
];
const pre = blocks.map((b) => coefs(b));
const idx = new Map<Blk, number>(blocks.map((b, i) => [b, i]));

interface P { dq: number; ts: number; order: number; s1: number; r1: number; clamp: number; wrap: number; s2: number; r2: number }
function run(p: P) {
  const M = scale.map((v) => v >> p.ts);
  const tmp = new Float64Array(64), out = new Int32Array(64), c = new Float64Array(64);
  const dq = dqs[p.dq][1];
  return (b: Blk) => {
    const { A, qs, ci } = pre[idx.get(b)!];
    for (let i = 0; i < 64; i++) c[i] = i === 0 ? (qs === 0 ? ci[0] * 2 : A[0]) : qs === 0 ? ci[i] * 2 : dq(A[i]);
    for (let i = 0; i < 64; i++) { let v = c[i]; if (v < -1024) v = -1024; if (v > 1023) v = 1023; c[i] = v; }
    // pass1: order 0 = columns first (transform along v for each x)
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += (p.order === 0 ? c[z * 8 + a] : c[a * 8 + z]) * M[z * 8 + s];
      let v = Math.floor((sum + p.r1) / 2 ** p.s1);
      if (p.clamp) {
        if (p.wrap) { const m = 2 ** (p.clamp + 1); v = ((v % m) + m + m / 2) % m - m / 2; }
        else { const L = 2 ** p.clamp; v = v < -L ? -L : v > L - 1 ? L - 1 : v; }
      }
      if (p.order === 0) tmp[s * 8 + a] = v; else tmp[a * 8 + s] = v;
    }
    for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
      let sum = 0;
      for (let z = 0; z < 8; z++) sum += (p.order === 0 ? tmp[a * 8 + z] : tmp[z * 8 + a]) * M[z * 8 + s];
      let v = Math.floor((sum + p.r2) / 2 ** p.s2);
      v = (v << 23) >> 23; v = v < -128 ? -128 : v > 127 ? 127 : v;
      if (p.order === 0) out[a * 8 + s] = v; else out[s * 8 + a] = v;
    }
    return out;
  };
}

const results: [number, number, string][] = [];
for (let dq = 0; dq < dqs.length; dq++) for (const ts of [0, 3]) for (const order of [0, 1]) {
  const tot = 32 - 2 * ts;
  for (let s1 = 8; s1 <= tot - 8; s1++) {
    const s2 = tot - s1;
    for (const r1m of [0, 1]) for (const clamp of [0, 8, 9, 10, 11, 12, 13, 14, 15]) for (const wrap of clamp ? [0, 1] : [0]) {
      const p: P = { dq, ts, order, s1, r1: r1m ? 2 ** (s1 - 1) : 0, clamp, wrap, s2, r2: 2 ** (s2 - 1) };
      // clamp is in units of the pass-1 result; only meaningful relative to s1
      const f = run(p);
      const [b8] = evaluate(f);
      if (b8 > 6) continue;
      const [, bf] = evaluate(f);
      results.push([b8, bf, `${dqs[dq][0]} ts${ts} ord${order} s1=${s1} r1=${r1m} clamp=${clamp} wrap=${wrap}`]);
    }
  }
}
results.sort((a, b) => a[0] * 100000 + a[1] - (b[0] * 100000 + b[1]));
for (const r of results.slice(0, 30)) console.log(r[0], r[1], r[2]);
