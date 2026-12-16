/** Prints the exact (real valued) IDCT output of the mdec/8bit block next to the hardware result. */
import { readFileSync } from 'node:fs';
const ZZ = [0,1,8,16,9,2,3,10,17,24,32,25,18,11,4,5,12,19,26,33,40,48,41,34,27,20,13,6,7,14,21,28,35,42,49,56,57,50,43,36,29,22,15,23,30,37,44,51,58,59,52,45,38,31,39,46,53,60,61,54,47,55,62,63];
const w: number[] = JSON.parse(readFileSync('out/mdec-8bit.json', 'utf8')).writes;
const qt: number[] = []; for (let j = 1; j <= 16; j++) for (let b = 0; b < 4; b++) qt.push((w[j] >>> (b * 8)) & 0xff);
const sc: number[] = []; for (let j = 34; j < 66; j++) sc.push((w[j] << 16) >> 16, w[j] >> 16);
const hw: number[] = [];
for (let j = 67; j < w.length; j++) hw.push(w[j] & 0xffff, w[j] >>> 16);
console.log('cmd', w[66].toString(16), 'scale row0..', sc.slice(0, 16).join(','));
console.log('halfwords', hw.map((h) => h.toString(16)).join(' '));
const s10 = (v: number) => ((v & 0x3ff) << 22) >> 22;
const blk = new Array(64).fill(0);
let n = hw[0]; const qs = n >> 10; let k = 0; blk[0] = s10(n) * qt[0];
for (let p = 1; p < hw.length; p++) { n = hw[p]; if (n === 0xfe00) break; k += (n >> 10) + 1; if (k > 63) break; blk[ZZ[k]] = Math.trunc((s10(n) * qt[k] * qs + 4) / 8); }
console.log('qs', qs, 'coef', blk.join(','));
const ref: number[] = [];
for (const l of readFileSync('roms/ps1-tests/mdec/8bit/psx.log', 'utf8').split('\n')) { const m = /^\s+[0-9a-f]+: ((?:[0-9a-f]{2} )+)/.exec(l); if (m) ref.push(...m[1].trim().split(' ').map((x) => parseInt(x, 16))); }
const tmp = new Array(64).fill(0); const out = new Array(64).fill(0);
for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) { let s = 0; for (let z = 0; z < 8; z++) s += blk[y * 8 + z] * sc[x + z * 8]; tmp[x * 8 + y] = s; }
for (let x = 0; x < 8; x++) for (let y = 0; y < 8; y++) { let s = 0; for (let z = 0; z < 8; z++) s += tmp[y * 8 + z] * sc[x + z * 8]; out[x * 8 + y] = s / 2 ** 32; }
let line = '';
for (let i = 0; i < 64; i++) { const r = ref[i] - 128; line += `${out[i].toFixed(3).padStart(9)}/${String(r).padStart(4)}${Math.round(out[i]) !== r && Math.abs(out[i]) < 128 ? '*' : ' '}`; if ((i & 7) === 7) { console.log(line); line = ''; } }
// residuals (hw - exact) for unsaturated, and exact pass1 intermediate
console.log('residuals');
for (let y = 0; y < 8; y++) { let l = ''; for (let x = 0; x < 8; x++) { const i = y * 8 + x; const r = ref[i] - 128; l += (Math.abs(out[i]) < 127 ? (r - out[i]).toFixed(2) : '  sat').padStart(7); } console.log(l); }
console.log('pass1 (row transform, /2^16)');
for (let y = 0; y < 8; y++) { let l = ''; for (let x = 0; x < 8; x++) l += (tmp[x * 8 + y] / 65536).toFixed(1).padStart(8); console.log(l); }
console.log('pass1 column-first: row y = spatial y, col u = horizontal freq, /2^16');
for (let y = 0; y < 8; y++) { let l = ''; for (let u = 0; u < 8; u++) { let s = 0; for (let v = 0; v < 8; v++) s += blk[v * 8 + u] * sc[y + v * 8]; l += (s / 65536).toFixed(1).padStart(8); } console.log(l); }
