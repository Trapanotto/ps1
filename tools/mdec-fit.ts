/**
 * Offline MDEC model experiments: decodes captured MDEC input streams (from tools/mdec-run.ts --dump)
 * with a parameterised decoder and compares against the real-console references:
 *  - mdec/frame 24-bit and 15-bit VRAM dumps (300 macroblocks, 320x240),
 *  - mdec/8bit and mdec/4bit hex dumps in psx.log.
 *
 *   npx vite-node tools/mdec-fit.ts
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { decodePng } from './png';

const ROOT = join(import.meta.dirname, '..');
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47,
  55, 62, 63,
];
const s10 = (v: number) => ((v & 0x3ff) << 22) >> 22;

export interface Opt {
  [k: string]: number;
}

interface Stream {
  qtY: number[];
  qtC: number[];
  scale: number[];
  cmd: number;
  data: number[]; // halfwords
}

function parseStream(file: string): Stream {
  const w: number[] = JSON.parse(readFileSync(file, 'utf8')).writes;
  const s: Stream = { qtY: [], qtC: [], scale: [], cmd: 0, data: [] };
  let i = 0;
  while (i < w.length) {
    const c = w[i] >>> 29;
    if (c === 2) {
      const n = w[i] & 1 ? 32 : 16;
      const bytes: number[] = [];
      for (let j = 1; j <= n; j++) for (let b = 0; b < 4; b++) bytes.push((w[i + j] >>> (b * 8)) & 0xff);
      s.qtY = bytes.slice(0, 64);
      if (n === 32) s.qtC = bytes.slice(64);
      i += n + 1;
    } else if (c === 3) {
      for (let j = 1; j <= 32; j++) s.scale.push((w[i + j] << 16) >> 16, w[i + j] >> 16);
      i += 33;
    } else if (c === 1) {
      s.cmd = w[i];
      const n = w[i] & 0xffff;
      for (let j = 1; j <= n; j++) s.data.push(w[i + j] & 0xffff, w[i + j] >>> 16);
      i += n + 1;
    } else i++;
  }
  return s;
}

/** Decodes all blocks of the stream into int8 (pre-colour) 8x8 blocks. */
function decodeBlocks(s: Stream, o: Opt, colour: boolean): Int32Array[] {
  const out: Int32Array[] = [];
  const d = s.data;
  let p = 0;
  let bi = 0;
  const M = s.scale.map((v) => v >> o.mshift);
  while (p < d.length) {
    let n = d[p++];
    if (n === 0xfe00) continue;
    const qt = colour && bi < 2 ? s.qtC : s.qtY;
    bi = bi === 5 ? 0 : bi + 1;
    const blk = new Int32Array(64);
    const qs = (n >> 10) & 0x3f;
    let k = 0;
    const put = (ci: number, v: number) => {
      if (o.mode === 1) {
        // mednafen-style: x16 with +-8 bias towards zero
        let t = v * 16 + (ci === 0 || !o.bias ? 0 : ci < 0 ? 8 : -8);
        if (qs === 0) t = ci * 2 * 16;
        if (t < -0x4000) t = -0x4000;
        if (t > o.cmax) t = o.cmax;
        blk[qs === 0 ? k : ZIGZAG[k]] = t;
      } else {
        if (qs === 0) v = ci * 2;
        if (v < -0x400) v = -0x400;
        if (v > 0x3ff) v = 0x3ff;
        blk[qs === 0 ? k : ZIGZAG[k]] = v;
      }
    };
    let ci = s10(n);
    put(ci, ci * qt[0]);
    for (;;) {
      if (p >= d.length) break;
      n = d[p++];
      k += ((n >> 10) & 0x3f) + 1;
      if (k > 63) break;
      ci = s10(n);
      const v = o.mode === 1 ? (ci * qt[k] * qs) >> 3 : Math.trunc((ci * qt[k] * qs + o.qr) / 8);
      put(ci, v);
      if (k === 63) break;
    }
    // IDCT
    const tmp = new Int32Array(64);
    const res = new Int32Array(64);
    for (let pass = 0; pass < 2; pass++) {
      const src = pass === 0 ? (o.tr ? blk.map((_, i) => blk[(i & 7) * 8 + (i >> 3)]) : blk) : tmp;
      const dst = pass === 0 ? tmp : res;
      for (let x = 0; x < 8; x++)
        for (let y = 0; y < 8; y++) {
          let sum = 0;
          for (let z = 0; z < 8; z++) sum += src[y * 8 + z] * M[x + z * 8];
          let v: number;
          if (pass === 0) v = Math.floor((sum + o.r1) / 2 ** o.s1);
          else v = Math.floor((sum + o.r2) / 2 ** o.s2);
          if (pass === 0 && o.c1) v = v < -o.c1 ? -o.c1 : v > o.c1 - 1 ? o.c1 - 1 : v;
          if (pass === 1) {
            if (o.wrap9) v = (v << 23) >> 23;
            v = v < -128 ? -128 : v > 127 ? 127 : v;
          }
          dst[x * 8 + y] = v;
        }
    }
    out.push(o.tr ? res.map((_, i) => res[(i & 7) * 8 + (i >> 3)]) : res);
  }
  return out;
}

function clamp8(v: number, o: Opt): number {
  if (o.cwrap) v = (v << 23) >> 23;
  return v < -128 ? -128 : v > 127 ? 127 : v;
}

/** Colour macroblocks -> 16x16 RGB (unsigned bytes) per macroblock. */
function colourMBs(blocks: Int32Array[], o: Opt): Uint8Array[] {
  const mbs: Uint8Array[] = [];
  for (let m = 0; m + 6 <= blocks.length; m += 6) {
    const cr = blocks[m];
    const cb = blocks[m + 1];
    const img = new Uint8Array(16 * 16 * 3);
    for (let py = 0; py < 16; py++)
      for (let px = 0; px < 16; px++) {
        const Y = blocks[m + 2 + (py >> 3) * 2 + (px >> 3)][(py & 7) * 8 + (px & 7)];
        const ci = (py >> 1) * 8 + (px >> 1);
        const R = cr[ci];
        const B = cb[ci];
        let r: number, g: number, b: number;
        if (o.cmode === 0) {
          r = Y + ((359 * R + o.cr0) >> 8);
          g = Y + ((((-88 * B) & o.gmb) + ((-183 * R) & o.gmr) + o.cr0) >> 8);
          b = Y + ((454 * B + o.cr0) >> 8);
        } else {
          r = Y + (o.cmode === 2 ? Math.trunc(Math.fround(1.402) * R) : Math.round(1.402 * R));
          g = Y + (o.cmode === 2 ? Math.trunc(Math.fround(-0.3437) * B + Math.fround(-0.7143) * R) : Math.round(-0.3437 * B - 0.7143 * R));
          b = Y + (o.cmode === 2 ? Math.trunc(Math.fround(1.772) * B) : Math.round(1.772 * B));
        }
        const i = (py * 16 + px) * 3;
        if (o.f15) {
          const f5 = (t: number) => {
            let v = Y * 256 + t;
            if (v < -128 * 256) v = -128 * 256;
            if (v > 127 * 256 + o.f15hi) v = 127 * 256 + o.f15hi;
            return Math.min(31, (v + 128 * 256 + o.o15) >> 11) << 3;
          };
          img[i] = f5(359 * R);
          img[i + 1] = f5(((-88 * B) & o.gmb) + ((-183 * R) & o.gmr));
          img[i + 2] = f5(454 * B);
          continue;
        }
        img[i] = clamp8(r, o) ^ 0x80;
        img[i + 1] = clamp8(g, o) ^ 0x80;
        img[i + 2] = clamp8(b, o) ^ 0x80;
      }
    mbs.push(img);
  }
  return mbs;
}

const ref24 = decodePng(new Uint8Array(readFileSync(join(ROOT, 'roms/ps1-tests/mdec/frame/vram-24bit.png'))));
const ref15 = decodePng(new Uint8Array(readFileSync(join(ROOT, 'roms/ps1-tests/mdec/frame/vram-15bit.png'))));
const st24 = parseStream(join(ROOT, 'out/mdec-frame-24bit.json'));
const st15 = parseStream(join(ROOT, 'out/mdec-frame-15bit.json'));

/** 15 known bits of VRAM halfword i of the 24-bit reference. */
function refHalf(img: { rgba: Uint8Array }, x: number, y: number): number {
  const i = (y * 1024 + x) * 4;
  return (img.rgba[i] >> 3) | ((img.rgba[i + 1] >> 3) << 5) | ((img.rgba[i + 2] >> 3) << 10);
}

function hist(): Map<number, number>[] {
  return [new Map(), new Map(), new Map()];
}
function add(h: Map<number, number>, e: number) {
  h.set(e, (h.get(e) ?? 0) + 1);
}
function fmt(h: Map<number, number>): string {
  return [...h.entries()]
    .filter(([k]) => k !== 0)
    .sort((a, b) => a[0] - b[0])
    .map(([k, n]) => `${k > 0 ? '+' : ''}${k}:${n}`)
    .join(' ');
}

export function eval24(o: Opt, verbose = false): number {
  const mbs = colourMBs(decodeBlocks(st24, o, true), o);
  const h = hist();
  const cls = new Map<string, number>();
  let bad = 0;
  for (let m = 0; m < mbs.length; m++) {
    const mx = Math.floor(m / 15) * 16;
    const my = (m % 15) * 16;
    for (let py = 0; py < 16; py++)
      for (let px = 0; px < 16; px++) {
        const X = mx + px;
        const Y = my + py;
        let pixBad = false;
        const ev: number[] = [];
        for (let c = 0; c < 3; c++) {
          const byteIdx = X * 3 + c;
          const half = refHalf(ref24, byteIdx >> 1, Y);
          const ours = mbs[m][(py * 16 + px) * 3 + c];
          let refB: number;
          let ourB = ours;
          if (byteIdx & 1) {
            refB = (half >> 8) & 0x7f;
            ourB &= 0x7f;
          } else refB = half & 0xff;
          const e = ourB - refB;
          add(h[c], e > 64 ? e - 128 : e < -64 ? e + 128 : e);
          ev.push(e > 64 ? e - 128 : e < -64 ? e + 128 : e);
          if (e) pixBad = true;
        }
        if (pixBad) { bad++; const k = ev[0] === ev[1] && ev[1] === ev[2] ? 'Y' + ev[0] : ev.join('/'); cls.set(k, (cls.get(k) ?? 0) + 1); }
      }
  }
  if (verbose) {
    console.log(`24bit: ${bad} pixels differ`);
    for (let c = 0; c < 3; c++) console.log(`  ${'RGB'[c]}: ${fmt(h[c])}`);
    console.log('  classes: ' + [...cls.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25).map(([k, n]) => `${k}:${n}`).join(' '));
  }
  return bad;
}

export function eval15(o: Opt, verbose = false): number {
  const mbs = colourMBs(decodeBlocks(st15, o, true), o);
  const h = hist();
  let bad = 0;
  for (let m = 0; m < mbs.length; m++) {
    const mx = Math.floor(m / 15) * 16;
    const my = (m % 15) * 16;
    for (let py = 0; py < 16; py++)
      for (let px = 0; px < 16; px++) {
        const i = ((my + py) * 1024 + mx + px) * 4;
        let pixBad = false;
        for (let c = 0; c < 3; c++) {
          const v = mbs[m][(py * 16 + px) * 3 + c];
          const ours = Math.min(31, (v + (o.r15 ?? 0)) >> 3);
          const e = ours - (ref15.rgba[i + c] >> 3);
          add(h[c], e);
          if (e) pixBad = true;
        }
        if (pixBad) bad++;
      }
  }
  if (verbose) {
    console.log(`15bit: ${bad} pixels differ`);
    for (let c = 0; c < 3; c++) console.log(`  ${'RGB'[c]}: ${fmt(h[c])}`);
  }
  return bad;
}

function logBytes(path: string): number[] {
  const out: number[] = [];
  for (const l of readFileSync(path, 'utf8').split('\n')) {
    const m = /^\s+[0-9a-f]+: ((?:[0-9a-f]{2} )+)/.exec(l);
    if (m) out.push(...m[1].trim().split(' ').map((x) => parseInt(x, 16)));
  }
  return out;
}

export function evalMono(o: Opt, verbose = false): number {
  let bad = 0;
  for (const depth of [8, 4]) {
    const st = parseStream(join(ROOT, `out/mdec-${depth}bit.json`));
    const blk = decodeBlocks(st, o, false)[0];
    const ref = logBytes(join(ROOT, `roms/ps1-tests/mdec/${depth}bit/psx.log`));
    const ours: number[] = [];
    if (depth === 8) for (let i = 0; i < 64; i++) ours.push((blk[i] + 128) & 0xff);
    else
      for (let i = 0; i < 64; i += 2) {
        const n = (v: number) => (o.r4 ? Math.min(15, (((v + 128) & 0xff) + 8) >> 4) : ((v + 128) & 0xff) >> 4);
        ours.push(n(blk[i]) | (n(blk[i + 1]) << 4));
      }
    const diffs: string[] = [];
    for (let i = 0; i < ref.length; i++)
      if (ours[i] !== ref[i]) {
        bad++;
        diffs.push(`${i}:${ours[i].toString(16)}/${ref[i].toString(16)}`);
      }
    if (verbose) console.log(`${depth}bit: ${diffs.length} bytes differ ${diffs.join(' ')}`);
  }
  return bad;
}

const base: Opt = {
  mode: 1, bias: 1, cmax: 0x3fff, qr: 4, mshift: 3, r1: 0x4000, s1: 15, c1: 0, r2: 0x4000, s2: 15, wrap9: 1,
  cmode: 0, cr0: 0x80, gmb: ~0x1f, gmr: ~0x07, cwrap: 1, r15: 0, r4: 0,
};

if (import.meta.url.endsWith(process.argv[1]?.replace(/\\/g, '/').split('/').pop() ?? '')) {
  // main
}
const extra = process.argv.slice(2).filter((a) => a !== '--');
const o: Opt = { ...base };
for (const e of extra) {
  const [k, v] = e.split('=');
  o[k] = Number(v);
}
eval24(o, true);
eval15(o, true);
evalMono(o, true);

if (o.ydump) {
  // Infer hardware luma: pixels whose three channel errors are equal (pure luma error) and unsaturated.
  const blocks = decodeBlocks(st24, o, true);
  const mbs = colourMBs(blocks, o);
  const yfull: (number | null)[][] = [];
  for (let m = 0; m < mbs.length; m++) {
    const mx = Math.floor(m / 15) * 16;
    const my = (m % 15) * 16;
    for (let yb = 0; yb < 4; yb++) {
      const arr: (number | null)[] = [];
      for (let py = 0; py < 8; py++)
        for (let px = 0; px < 8; px++) {
          const X = mx + (yb & 1) * 8 + px, Y = my + (yb >> 1) * 8 + py;
          const lp = ((yb >> 1) * 8 + py) * 16 + (yb & 1) * 8 + px;
          const ev: number[] = [];
          let sat = false;
          for (let c = 0; c < 3; c++) {
            const byteIdx = X * 3 + c;
            const half = refHalf(ref24, byteIdx >> 1, Y);
            const ours = mbs[m][lp * 3 + c];
            if (ours <= 2 || ours >= 253) sat = true;
            let e = byteIdx & 1 ? (ours & 0x7f) - ((half >> 8) & 0x7f) : ours - (half & 0xff);
            if (e > 64) e -= 128; else if (e < -64) e += 128;
            ev.push(e);
          }
          arr.push(!sat && ev[0] === ev[1] && ev[1] === ev[2] ? blocks[m * 6 + 2 + yb][py * 8 + px] - ev[0] : null);
        }
      yfull.push(arr);
    }
  }
  writeFileSync(join(ROOT, 'out/mdec-yfull.json'), JSON.stringify(yfull));
  console.log('known', yfull.flat().filter((v) => v !== null).length);
}
