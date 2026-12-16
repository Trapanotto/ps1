/**
 * Runs the ps1-tests hardware test programs and compares against the reference
 * logs / VRAM dumps captured on a real console.
 *
 *   npx vite-node tools/suite.ts -- [filter ...] [--frames N] [--verbose]
 *
 * Log tests: every reference line is classified after normalisation as
 *   exact   - identical to an actual line;
 *   close   - aligned with an actual line that has the same text once decimal numbers are replaced by
 *             placeholders, hex numbers are identical and each decimal differs by at most 5 % (2 absolute
 *             when |expected| < 40);
 *   missing - no aligned actual line.
 * PASS = no missing and no close; NEAR = no missing, some close; FAIL = otherwise.
 *
 * tools/suite-known.json (optional) maps a test name to a reason, printed next to its result line.
 * The result table and counts are also written to out/suite-summary.txt.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { decodePng, encodePng } from './png';
import { ROOT, attachDisc, defaultDiscFor, runExe } from './cd-common';

const TESTS = join(ROOT, 'roms', 'ps1-tests');
const OUT = join(ROOT, 'out', 'suite');
const SUMMARY = join(ROOT, 'out', 'suite-summary.txt');
const KNOWN_FILE = join(ROOT, 'tools', 'suite-known.json');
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

const known: Record<string, string> = existsSync(KNOWN_FILE) ? JSON.parse(readFileSync(KNOWN_FILE, 'utf8')) : {};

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

type Status = 'PASS' | 'NEAR' | 'FAIL' | 'SKIP';
interface Result {
  name: string;
  kind: string;
  status: Status;
  detail: string;
}
const results: Result[] = [];

function runTest(exePath: string, rel: string): { log: string; psx: Psx; frames: number } {
  const psx = new Psx(bios, { push() {} });
  attachDisc(psx, defaultDiscFor(rel));
  const exe = parseExe(new Uint8Array(readFileSync(exePath)));
  return { psx, ...runExe(psx, exe, { maxFrames }) };
}

function norm(s: string): string[] {
  return s
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/^% /, '').trimEnd()) // some reference captures prefix every line with "% "
    .filter((l) => l.length > 0);
}

// ---- log comparison -------------------------------------------------------------------------------------------

// Hex (0x... or bare 8 digits) or decimal numbers. Hex stays in the template (must match exactly); decimals are
// replaced by a placeholder and compared numerically.
const NUMBER = /0x[0-9a-fA-F]+|\b[0-9a-fA-F]{8}\b|-?\d+(?:\.\d+)?/g;
const PLACEHOLDER = '\u0001';

interface Parsed {
  raw: string;
  tpl: string;
  nums: number[];
}

function parse(raw: string): Parsed {
  const nums: number[] = [];
  const tpl = raw.replace(NUMBER, (m) => {
    if (m.startsWith('0x') || /^[0-9a-fA-F]{8}$/.test(m)) return m;
    nums.push(Number(m));
    return PLACEHOLDER;
  });
  return { raw, tpl, nums };
}

/** Same text with decimals replaced, hex identical, each decimal within tolerance of the expected value. */
function isClose(e: Parsed, a: Parsed): boolean {
  if (e.tpl !== a.tpl || e.nums.length !== a.nums.length) return false;
  for (let k = 0; k < e.nums.length; k++) {
    const x = e.nums[k];
    const tol = Math.abs(x) < 40 ? 2 : Math.abs(x) * 0.05;
    if (Math.abs(x - a.nums[k]) > tol) return false;
  }
  return true;
}

interface Pair {
  e: number;
  a: number;
  exact: boolean;
}

/**
 * Longest common subsequence of expected and actual lines, where a pair counts if it is exact or close.
 * Scores are weighted so that the number of matched lines is maximised first and exact pairs are preferred
 * among alignments with the same count.
 */
function align(exp: Parsed[], act: Parsed[]): Pair[] {
  const n = exp.length;
  const m = act.length;
  const W = Math.max(n, m) + 1;
  const M = m + 1;
  const cls = new Uint8Array(n * m); // 0 no match, 1 close, 2 exact
  const dp = new Int32Array((n + 1) * M);
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const e = exp[i - 1];
      const a = act[j - 1];
      const c = e.raw === a.raw ? 2 : isClose(e, a) ? 1 : 0;
      cls[(i - 1) * m + (j - 1)] = c;
      let best = Math.max(dp[(i - 1) * M + j], dp[i * M + j - 1]);
      if (c) best = Math.max(best, dp[(i - 1) * M + j - 1] + (c === 2 ? W + 1 : W));
      dp[i * M + j] = best;
    }
  }
  const pairs: Pair[] = [];
  let i = n;
  let j = m;
  while (i > 0 && j > 0) {
    const c = cls[(i - 1) * m + (j - 1)];
    if (c && dp[i * M + j] === dp[(i - 1) * M + j - 1] + (c === 2 ? W + 1 : W)) {
      pairs.push({ e: i - 1, a: j - 1, exact: c === 2 });
      i--;
      j--;
    } else if (dp[i * M + j] === dp[(i - 1) * M + j]) i--;
    else j--;
  }
  return pairs.reverse();
}

interface LogStats {
  exact: number;
  close: number;
  missing: number;
  total: number;
  samples: string[];
}

function compareLog(expRaw: string[], actRaw: string[]): LogStats {
  const pairs = align(expRaw.map(parse), actRaw.map(parse));
  const byExp = new Map<number, Pair>();
  let exact = 0;
  for (const p of pairs) {
    byExp.set(p.e, p);
    if (p.exact) exact++;
  }
  const close = pairs.length - exact;
  const missing = expRaw.length - pairs.length;
  const samples: string[] = [];
  const limit = verbose ? 60 : 3;
  let prevA = -1; // last actual line consumed by an alignment; a missing line is shown against the line after it
  for (let e = 0; e < expRaw.length; e++) {
    const p = byExp.get(e);
    if (p) {
      prevA = p.a;
      if (!p.exact && verbose && samples.length < limit) samples.push(`      close: ${expRaw[e]}\n      got:   ${actRaw[p.a]}`);
    } else if (samples.length < limit) {
      samples.push(`      exp: ${expRaw[e]}\n      got: ${actRaw[prevA + 1] ?? '<none>'}`);
    }
  }
  return { exact, close, missing, total: expRaw.length, samples };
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
    run = runTest(exePath, rel);
  } catch (e) {
    results.push({ name: rel, kind: 'crash', status: 'FAIL', detail: String(e) });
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
    const s = compareLog(norm(readFileSync(logRef, 'utf8')), norm(run.log));
    const status: Status = s.missing > 0 ? 'FAIL' : s.close > 0 ? 'NEAR' : 'PASS';
    results.push({
      name: rel,
      kind: 'log',
      status,
      detail: `exact ${s.exact}, close ${s.close}, missing ${s.missing} of ${s.total} (${run.frames}f, ${secs}s)${s.samples.length ? '\n' + s.samples.join('\n') : ''}`,
    });
  }
  if (vramRef) {
    compared = true;
    const ref = decodePng(new Uint8Array(readFileSync(vramRef)));
    if (ref.width !== 1024 || ref.height !== 512) {
      results.push({ name: rel, kind: 'vram', status: 'SKIP', detail: `reference is ${ref.width}x${ref.height}` });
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
      results.push({ name: rel, kind: 'vram', status: diff === 0 ? 'PASS' : 'FAIL', detail: `${diff} pixels differ (${run.frames}f, ${secs}s)` });
    }
  }
  if (!compared) results.push({ name: rel, kind: 'manual', status: 'SKIP', detail: `no reference; log ${run.log.length} chars (${secs}s)` });
}

// ---- report -----------------------------------------------------------------------------------------------------

const lines = results.map((r) => {
  const note = known[r.name] ? ` (known: ${known[r.name]})` : '';
  return `${r.status} ${r.name} [${r.kind}]${note} ${r.detail}`;
});
const count = (s: Status) => results.filter((r) => r.status === s).length;
lines.push('', `PASS ${count('PASS')}, NEAR ${count('NEAR')}, FAIL ${count('FAIL')}, no reference ${count('SKIP')} (${results.length} results)`);
const text = lines.join('\n') + '\n';
console.log(text);
writeFileSync(SUMMARY, text);
