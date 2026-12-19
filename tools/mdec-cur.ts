/** Baseline: the model currently in src/core/mdec.ts (orig), evaluated with the search harness. */
import { blocks, frameBlocks, coefs, evaluate, evalFrame, scale, type Blk } from './mdec-search';
const ZZ = 0;
const M = scale.map((v) => v >> 3);
export function cur(b: Blk) {
  const { A, qs, ci } = coefs(b);
  const c = new Int32Array(64);
  for (let i = 0; i < 64; i++) { let t = qs === 0 ? ci[i] * 32 : (i === 0 ? A[0] : A[i] >> 3) * 16 + (ci[i] === 0 ? 0 : ci[i] < 0 ? 8 : -8); c[i] = t < -0x4000 ? -0x4000 : t > 0x3fff ? 0x3fff : t; }
  const t = new Int32Array(64), o = new Int32Array(64);
  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) { let s = 0; for (let v = 0; v < 8; v++) s += c[v * 8 + x] * M[v * 8 + y]; t[y * 8 + x] = s >> 14; }
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { let s = 0; for (let u = 0; u < 8; u++) s += t[y * 8 + u] * M[u * 8 + x]; let v = (s + 0x8000) >> 16; v = (v << 23) >> 23; o[y * 8 + x] = v < -128 ? -128 : v > 127 ? 127 : v; }
  return o;
}
evaluate(cur, true);
console.log('frame24 px', evalFrame(cur));
