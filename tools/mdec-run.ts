/**
 * MDEC verification helper: runs ps1-tests mdec programs, compares VRAM against the reference
 * dump with per-channel error histograms, and optionally captures the MDEC input stream.
 *
 *   npx vite-node tools/mdec-run.ts -- <exe path relative to roms/ps1-tests> [--ref vram.png] [--dump file.json]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { Mdec } from '../src/core/mdec';
import { decodePng, encodePng } from './png';

const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const exeRel = args[0];
let refPath = '';
let dump = '';
let frames = 400;
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--ref') refPath = args[++i];
  else if (args[i] === '--dump') dump = args[++i];
  else if (args[i] === '--frames') frames = Number(args[++i]);
}
const exePath = join(ROOT, 'roms', 'ps1-tests', exeRel);

const writes: number[] = [];
const reads: number[] = [];
if (dump) {
  const w = Mdec.prototype.dmaWrite;
  Mdec.prototype.dmaWrite = function (this: Mdec, v: number) {
    writes.push(v >>> 0);
    w.call(this, v);
  };
  const r = Mdec.prototype.dmaRead;
  Mdec.prototype.dmaRead = function (this: Mdec) {
    const v = r.call(this);
    reads.push(v >>> 0);
    return v;
  };
}

let cpuReads = 0;
{
  const r0 = Mdec.prototype.read;
  Mdec.prototype.read = function (this: Mdec, a: number, sz: number) {
    if ((a & 4) === 0) cpuReads++;
    return r0.call(this, a, sz);
  };
}
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const psx = new Psx(bios, { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(exePath)));
let log = '';
psx.cpu.hookPc = 0x80030000;
psx.cpu.onHook = () => {
  const dst = exe.loadAddr & 0x1fffff;
  psx.ram.set(exe.data.subarray(0, Math.min(exe.data.length, psx.ram.length - dst)), dst);
  psx.cpu.gpr[28] = exe.gp;
  if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
  psx.cpu.setPc(exe.pc);
  psx.cpu.hookPc = 0xb0;
  psx.cpu.onHook = () => {
    if ((psx.cpu.gpr[9] & 0xff) === 0x3d) log += String.fromCharCode(psx.cpu.gpr[4] & 0xff);
  };
};
for (let f = 0; f < frames; f++) psx.runFrame();
if (dump) writeFileSync(dump, JSON.stringify({ writes, reads }));

if (!refPath) {
  const d = dirname(exePath);
  const stem = exeRel.split('/').pop()!.replace(/\.exe$/, '');
  const suffix = stem.replace(/^(frame|movie)-/, '').replace(/-dma$/, '');
  refPath = /frame|movie/.test(stem) ? join(d, `vram-${suffix}.png`) : join(d, 'vram.png');
}
if (args.includes('--log')) console.log(log);
if (!existsSync(refPath)) process.exit(0);
const ref = decodePng(new Uint8Array(readFileSync(refPath)));
const v = psx.gpu.vram;
const hist = [new Map<number, number>(), new Map<number, number>(), new Map<number, number>()];
let diff = 0;
let minX = 1024, minY = 512, maxX = -1, maxY = -1;
for (let i = 0; i < 1024 * 512; i++) {
  const p = v[i];
  const ours = [p & 31, (p >> 5) & 31, (p >> 10) & 31];
  let bad = false;
  for (let c = 0; c < 3; c++) {
    const e = ours[c] - (ref.rgba[i * 4 + c] >> 3);
    hist[c].set(e, (hist[c].get(e) ?? 0) + 1);
    if (e) bad = true;
  }
  if (bad) {
    diff++;
    const x = i & 1023, y = i >> 10;
    minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y);
  }
}
{
  const img = new Uint8Array(1024 * 512 * 4);
  for (let i = 0; i < 1024 * 512; i++) {
    const p = v[i];
    img[i * 4] = (p & 31) << 3;
    img[i * 4 + 1] = ((p >> 5) & 31) << 3;
    img[i * 4 + 2] = ((p >> 10) & 31) << 3;
    img[i * 4 + 3] = 255;
  }
  writeFileSync(join(ROOT, 'out', 'mdec-' + exeRel.split('/').pop()!.replace(/\.exe$/, '') + '.png'), encodePng(img, 1024, 512));
}
console.log(`${exeRel}: cpu data reads ${cpuReads}`);
console.log(`${exeRel}: ${diff} pixels differ` + (diff ? ` in (${minX},${minY})-(${maxX},${maxY})` : ''));
for (let c = 0; c < 3; c++) {
  const e = [...hist[c].entries()].filter(([k]) => k !== 0).sort((a, b) => a[0] - b[0]);
  console.log(`  ${'RGB'[c]}: ` + e.map(([k, n]) => `${k > 0 ? '+' : ''}${k}:${n}`).join(' '));
}
if (args.includes('--state')) {
  const m = psx.mdec as unknown as Record<string, unknown>;
  const keys = ['state', 'remaining', 'written', 'inCount', 'inAvail', 'rleIdx', 'rleActive', 'rleDone', 'bufIdx', 'bufOutputting', 'stageLen', 'stagePos', 'pushed', 'readCnt', 'mbStart', 'dmaPull', 'enableIn', 'enableOut'];
  console.log(keys.map((k) => `${k}=${String(m[k])}`).join(' '), 'status', psx.mdec.status().toString(16), 'pc', psx.cpu.pc.toString(16));
}
