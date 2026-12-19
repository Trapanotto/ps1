/**
 * Assumes the die IDCT schedule is right and asks: which 12-bit coefficient values would make each
 * macroblock of mdec/frame match? Coordinate descent over per-coefficient deltas, then statistics.
 *   npx vite-node tools/mdec-coefdesc.ts -- [order] [pr] [sr1] [sr2]
 */
import { readFileSync } from 'node:fs';
import { decodePng } from './png';
const ZZ = [0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
const s10 = (v: number) => ((v & 0x3ff) << 22) >> 22;
const yd = JSON.parse(readFileSync('out/mdec-ydata.json', 'utf8'));
const sc: number[] = yd.sc;
const ref24 = decodePng(new Uint8Array(readFileSync('roms/ps1-tests/mdec/frame/vram-24bit.png')));
const args = process.argv.slice(2).filter((a) => a !== '--' && a !== 'cur').map(Number);
const [order = 0, prm = 0, sr1m = 0, sr2m = 0] = args;
const rnd: ((x: number) => number)[] = [Math.floor, Math.trunc, (x) => Math.floor(x + 0.5)];
const pr = rnd[prm], sr1 = rnd[sr1m], sr2 = rnd[sr2m];
const M1 = sc.map((v) => v >> 3), M2 = sc.map((v) => v >> 4);
const wrap = (v: number, bits: number) => { const m = 2 ** bits; return ((((v % m) + m) % m) + m / 2) % m - m / 2; };
const t = new Int32Array(64);
const M3 = sc.map((v) => v >> 3);
function idctCur(c: Int32Array, o: Int32Array) {
  for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) { let s = 0; for (let v = 0; v < 8; v++) s += c[v * 8 + x] * 8 * M3[v * 8 + y]; t[y * 8 + x] = s >> 14; }
  for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) { let s = 0; for (let u = 0; u < 8; u++) s += t[y * 8 + u] * M3[u * 8 + x]; let v = (s + 0x8000) >> 16; v = (v << 23) >> 23; o[y * 8 + x] = v < -128 ? -128 : v > 127 ? 127 : v; }
}
const idct = process.argv.includes('cur') ? idctCur : idctDie;
function idctDie(c: Int32Array, o: Int32Array) {
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
    let sum = 0;
    for (let z = 0; z < 8; z++) sum += pr(((order === 0 ? c[z * 8 + a] : c[a * 8 + z]) * M1[z * 8 + s]) / 128);
    const v = wrap(sr1(wrap(sum, 17) / 16), 13);
    if (order === 0) t[s * 8 + a] = v; else t[a * 8 + s] = v;
  }
  for (let a = 0; a < 8; a++) for (let s = 0; s < 8; s++) {
    let sum = 0;
    for (let z = 0; z < 8; z++) sum += pr(((order === 0 ? t[a * 8 + z] : t[z * 8 + a]) * M2[z * 8 + s]) / 128);
    let v = wrap(sr2(wrap(sum, 17) / 128), 10);
    v = (v + 1) >> 1;
    v = (v << 23) >> 23;
    v = v < -128 ? -128 : v > 127 ? 127 : v;
    if (order === 0) o[a * 8 + s] = v; else o[s * 8 + a] = v;
  }
}
// parse blocks
interface B { A: number[]; pos: number[]; ci: number[]; qs: number; c: Int32Array; o: Int32Array; qk: number[] }
const blks: B[] = [];
for (let i = 0; i < 1800; i++) {
  const raw: number[] = yd.blocks[i]; const qt: number[] = i % 6 < 2 ? yd.qtC : yd.qtY;
  const qs = raw[0] >> 10; const b: B = { A: [], pos: [], ci: [], qs, c: new Int32Array(64), o: new Int32Array(64), qk: [] };
  b.c[0] = s10(raw[0]) * qt[0] * 2;
  let k = 0;
  for (let j = 1; j < raw.length; j++) { const h = raw[j]; k += (h >> 10) + 1; if (k > 63) break; const ci = s10(h);
    const A = ci * qt[k] * qs; b.A.push(A); b.pos.push(ZZ[k]); b.ci.push(ci); b.qk.push(qt[k]);
    b.c[ZZ[k]] = 2 * Math.floor(A / 8) - Math.sign(A); if (k === 63) break; }
  blks.push(b);
}
const refHalf = (x: number, y: number) => { const i = (y * 1024 + x) * 4; return (ref24.rgba[i] >> 3) | ((ref24.rgba[i + 1] >> 3) << 5) | ((ref24.rgba[i + 2] >> 3) << 10); };
const sat8 = (v: number) => { v = (v << 23) >> 23; return v < -128 ? -128 : v > 127 ? 127 : v; };
function mbErr(m: number): number {
  const mx = Math.floor(m / 15) * 16, my = (m % 15) * 16;
  const cr = blks[m * 6].o, cb = blks[m * 6 + 1].o;
  let bad = 0;
  for (let py = 0; py < 16; py++) for (let px = 0; px < 16; px++) {
    const Y = blks[m * 6 + 2 + (py >> 3) * 2 + (px >> 3)].o[(py & 7) * 8 + (px & 7)];
    const ci = (py >> 1) * 8 + (px >> 1); const R = cr[ci], B = cb[ci];
    const ch = [sat8(Y + ((359 * R + 0x80) >> 8)), sat8(Y + (((((-88 * B) & ~0x1f) + ((-183 * R) & ~7)) + 0x80) >> 8)), sat8(Y + ((454 * B + 0x80) >> 8))];
    for (let c = 0; c < 3; c++) {
      const bi = (mx + px) * 3 + c; const h = refHalf(bi >> 1, my + py); const v = (ch[c] + 128) & 0xff;
      if (bi & 1 ? (v & 0x7f) !== ((h >> 8) & 0x7f) : v !== (h & 0xff)) bad++;
    }
  }
  return bad;
}
let before = 0, after = 0; const hist = new Map<number, number>();
const stats = new Map<string, number>();
for (let m = 0; m < 300; m++) {
  for (let j = 0; j < 6; j++) idct(blks[m * 6 + j].c, blks[m * 6 + j].o);
  let e = mbErr(m); before += e; hist.set(Math.min(e, 50), (hist.get(Math.min(e, 50)) ?? 0) + 1);
  for (let it = 0; it < 4 && e > 0; it++) {
    let improved = false;
    for (let j = 0; j < 6; j++) { const b = blks[m * 6 + j];
      for (let q = 0; q < b.pos.length; q++) { const p = b.pos[q]; const base = b.c[p];
        let best = base, bestE = e;
        for (const d of [-2, -1, 1, 2]) { b.c[p] = base + d; idct(b.c, b.o); const e2 = mbErr(m); if (e2 < bestE) { bestE = e2; best = base + d; } }
        b.c[p] = best; idct(b.c, b.o); if (bestE < e) { e = bestE; improved = true; }
      }
    }
    if (!improved) break;
  }
  after += e;
  if (e === 0) for (let j = 0; j < 6; j++) { const b = blks[m * 6 + j];
    for (let q = 0; q < b.pos.length; q++) { const d = b.c[b.pos[q]] - (2 * Math.floor(b.A[q] / 8) - Math.sign(b.A[q])); const key = `${d}`; stats.set(key, (stats.get(key) ?? 0) + 1); } }
}
console.log(`order ${order} pr ${prm} sr ${sr1m}/${sr2m}: bytes bad before ${before} after descent ${after}`);
console.log('delta histogram on fully-solved MBs', [...stats.entries()].sort().join(' '));
console.log('per-MB bad bytes hist', [...hist.entries()].sort((a, b) => a[0] - b[0]).join(' '));
