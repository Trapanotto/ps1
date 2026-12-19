/** With the odd dequantisation: compare exact IDCT (various output roundings) against hardware. */
import { blocks, coefs, eval8, evaluate, evalFrame, scale, type Blk } from './mdec-search';
export const odd = (A: number) => { let x = Math.floor(A / 4); if (x % 2 === 0 && x !== 0) x -= Math.sign(x); return x; };
export function c12(b: Blk, dcOdd = true): Int32Array {
  const { A, qs, ci } = coefs(b); const c = new Int32Array(64);
  for (let i = 0; i < 64; i++) { let v = qs === 0 ? ci[i] * 4 : i === 0 ? (dcOdd ? odd(A[0] * 8) : A[0] * 2) : odd(A[i]); c[i] = v < -2048 ? -2048 : v > 2047 ? 2047 : v; }
  return c;
}
const C = (u: number, x: number) => scale[u * 8 + x] / 65536;
function exact(b: Blk, off: number, dcOdd: boolean) {
  const c = c12(b, dcOdd); const o = new Int32Array(64);
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { let e = 0; for (let v = 0; v < 8; v++) for (let u = 0; u < 8; u++) e += c[v * 8 + u] * C(v, y) * C(u, x);
    let r = Math.floor(e / 2 + off); r = (r << 23) >> 23; o[y * 8 + x] = r < -128 ? -128 : r > 127 ? 127 : r; }
  return o;
}
if (process.argv.includes('--run-odd')) {
  for (const dcOdd of [false, true]) for (const off of [0.5, 0.25, 0.375, 0.625]) {
    const f = (b: Blk) => exact(b, off, dcOdd);
    const [, bf] = evaluate(f);
    console.log(`dcOdd ${dcOdd} off ${off}: 8bit ${eval8(f)} yfull ${bf} frame24 ${evalFrame(f)}`);
  }
}
