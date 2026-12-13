/**
 * Runs the ps1-tests hardware test programs and compares against the reference
 * logs / VRAM dumps captured on a real console.
 *
 *   npx vite-node tools/suite.ts -- [filter ...] [--frames N] [--verbose]
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { decodePng, encodePng } from './png';

const ROOT = join(import.meta.dirname, '..');
const TESTS = join(ROOT, 'roms', 'ps1-tests');
const OUT = join(ROOT, 'out', 'suite');
const BIOS = join(ROOT, 'SCPH1001.BIN');

const args = process.argv.slice(2).filter((a) => a !== '--');
let maxFrames = 1500;
let verbose = false;
const filters: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--frames') maxFrames = Number(args[++i]);
  else if (args[i] === '--verbose') verbose = true;
  else filters.push(args[i].replace(/\\/g, '/'));
}

function findExes(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) {
      if (e !== 'tools') findExes(p, out);
    } else if (e.toLowerCase().endsWith('.exe')) out.push(p);
  }
  return out;
}

const bios = new Uint8Array(readFileSync(BIOS));
mkdirSync(OUT, { recursive: true });

interface Result {
  name: string;
  kind: string;
  ok: boolean | null;
  detail: string;
}
const results: Result[] = [];

function runTest(exePath: string): { log: string; psx: Psx; frames: number } {
  const psx = new Psx(bios, { push() {} });
  const exe = parseExe(new Uint8Array(readFileSync(exePath)));
  let log = '';
  let lastOutputFrame = -1;
  let frame = 0;
  // Side-load at the shell entry point, then switch the single PC hook to the BIOS putchar.
  psx.cpu.hookPc = 0x80030000;
  psx.cpu.onHook = () => {
    const dst = exe.loadAddr & 0x1fffff;
    psx.ram.set(exe.data.subarray(0, Math.min(exe.data.length, psx.ram.length - dst)), dst);
    psx.cpu.gpr[28] = exe.gp;
    if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
    psx.cpu.setPc(exe.pc);
    psx.cpu.hookPc = 0xb0;
    psx.cpu.onHook = () => {
      if ((psx.cpu.gpr[9] & 0xff) === 0x3d) {
        log += String.fromCharCode(psx.cpu.gpr[4] & 0xff);
        lastOutputFrame = frame;
      }
    };
  };
  for (frame = 0; frame < maxFrames; frame++) {
    psx.runFrame();
    // Stop once the program has been silent for 3 seconds after printing something.
    if (lastOutputFrame >= 0 && frame - lastOutputFrame > 180) break;
  }
  return { log, psx, frames: frame };
}

function norm(s: string): string[] {
  return s
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/^% /, '').trimEnd()) // some reference captures prefix every line with "% "
    .filter((l) => l.length > 0);
}

function vramRgba(psx: Psx): Uint8Array {
  const v = psx.gpu.vram;
  const out = new Uint8Array(1024 * 512 * 4);
  for (let i = 0; i < 1024 * 512; i++) {
    const p = v[i];
    out[i * 4] = (p & 31) << 3;
    out[i * 4 + 1] = ((p >> 5) & 31) << 3;
    out[i * 4 + 2] = ((p >> 10) & 31) << 3;
    out[i * 4 + 3] = 255;
  }
  return out;
}

const exes = findExes(TESTS).sort();
for (const exePath of exes) {
  const dir = dirname(exePath);
  const rel = relative(TESTS, exePath).replace(/\\/g, '/').replace(/\.exe$/i, '');
  if (filters.length && !filters.some((f) => rel.includes(f))) continue;
  const outBase = join(OUT, rel.replace(/\//g, '_'));
  const t0 = performance.now();
  let run;
  try {
    run = runTest(exePath);
  } catch (e) {
    results.push({ name: rel, kind: 'crash', ok: false, detail: String(e) });
    continue;
  }
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  writeFileSync(outBase + '.log', run.log);
  const actualVram = vramRgba(run.psx);
  writeFileSync(outBase + '.png', encodePng(actualVram, 1024, 512));

  const logRef = join(dir, 'psx.log');
  // Several exes may share a directory; pick the matching vram reference when there is one.
  const stem = basename(exePath, '.exe');
  const suffix = stem.replace(/^(frame|movie)-/, '').replace(/-dma$/, '');
  const vramRef = [join(dir, 'vram.png'), join(dir, `vram-${suffix}.png`)].find((p) => existsSync(p));
  let compared = false;

  if (existsSync(logRef) && readdirSync(dir).filter((f) => f.endsWith('.exe')).length === 1) {
    compared = true;
    const exp = norm(readFileSync(logRef, 'utf8'));
    const act = norm(run.log);
    // Expected lines must appear in order; extra lines (debug chatter, newer sub-tests) are ignored.
    let diff = 0;
    const n = exp.length;
    const samples: string[] = [];
    let ptr = 0;
    for (let i = 0; i < exp.length; i++) {
      const at = act.indexOf(exp[i], ptr);
      if (at >= 0) {
        ptr = at + 1;
        continue;
      }
      diff++;
      if (samples.length < (verbose ? 60 : 3)) samples.push(`      exp: ${exp[i]}\n      got: ${act[ptr] ?? '<none>'}`);
      if (ptr < act.length) ptr++;
    }
    results.push({ name: rel, kind: 'log', ok: diff === 0, detail: `${diff}/${n} expected lines missing (${run.frames}f, ${secs}s)${samples.length ? '\n' + samples.join('\n') : ''}` });
  }
  if (vramRef) {
    compared = true;
    const ref = decodePng(new Uint8Array(readFileSync(vramRef)));
    if (ref.width !== 1024 || ref.height !== 512) {
      results.push({ name: rel, kind: 'vram', ok: null, detail: `reference is ${ref.width}x${ref.height}` });
    } else {
      let diff = 0;
      const diffImg = new Uint8Array(1024 * 512 * 4);
      for (let i = 0; i < 1024 * 512; i++) {
        const d = i * 4;
        const same = ref.rgba[d] >> 3 === actualVram[d] >> 3 && ref.rgba[d + 1] >> 3 === actualVram[d + 1] >> 3 && ref.rgba[d + 2] >> 3 === actualVram[d + 2] >> 3;
        if (!same) diff++;
        diffImg[d] = same ? 0 : 255;
        diffImg[d + 1] = same ? actualVram[d + 1] >> 2 : 0;
        diffImg[d + 2] = same ? actualVram[d + 2] >> 2 : 0;
        diffImg[d + 3] = 255;
      }
      if (diff) writeFileSync(outBase + '.diff.png', encodePng(diffImg, 1024, 512));
      results.push({ name: rel, kind: 'vram', ok: diff === 0, detail: `${diff} pixels differ (${run.frames}f, ${secs}s)` });
    }
  }
  if (!compared) results.push({ name: rel, kind: 'manual', ok: null, detail: `no reference; log ${run.log.length} chars (${secs}s)` });
}

let pass = 0;
let fail = 0;
for (const r of results) {
  const tag = r.ok === null ? 'SKIP' : r.ok ? 'PASS' : 'FAIL';
  if (r.ok === true) pass++;
  if (r.ok === false) fail++;
  console.log(`${tag} ${r.name} [${r.kind}] ${r.detail}`);
}
console.log(`\n${pass} passed, ${fail} failed, ${results.length - pass - fail} without reference`);
