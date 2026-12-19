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
 * Two more collections of homebrew tests are run on the same side-loaded way (see "screen tests" below):
 *   amidog/<exe>              roms/amidog/<dir>/<exe>   Amidog's psxtest_cpu / cpx / gte / gpu (run by default)
 *   peterlemon/<path>         roms/peterlemon/ (recursive)    PeterLemon/PSX (run only with --all or when a filter matches the name)
 * A filter is a substring of the test name, as before. `--all` runs every collection.
 *
 * Screen tests: these programs show their results on screen only. The displayed frame is saved to out/suite/<name>.png.
 *   amidog: the programs print a grid of colour coded letters (brown N/A, green OK, cyan info, yellow warning, red
 *     error) above a legend line. The suite drives their menus with the pad (psxtest_gpu / psxtest_gte one menu item
 *     at a time, psxtest_cpx with START = run all), waits until the picture has been stable for a while after the TTY
 *     went quiet and counts the red / yellow letters: any red = FAIL, only yellow = NEAR, green only = PASS, nothing
 *     verifiable (all N/A) = VIEW. psxtest_cpx also prints every wrong exception on the TTY.
 *   peterlemon: the frame is compared with the reference screenshot next to the exe (<name>.png). The reference is
 *     an emulator screenshot (e.g. 320x224 of our 320x240), so the best vertical offset is searched; each of our colour levels is first mapped to the level the reference most often shows for it
 *     (the reference emulator's 15 bit levels differ from ours). 0 differing pixels = PASS, <0.5 % = NEAR, else FAIL. No/undecodable reference, a size that does not match or
 *     a picture that never settles (animation) = VIEW (look at the PNG yourself).
 * Exceptions thrown by the core are caught per test and reported as ERROR.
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
import { PAD, analyze, compareFrames, describeLetters, drive } from './screen-test';
import type { Cap, Step } from './screen-test';

const TESTS = join(ROOT, 'roms', 'ps1-tests');
const AMIDOG = join(ROOT, 'roms', 'amidog');
const PETERLEMON = join(ROOT, 'roms', 'peterlemon');
const OUT = join(ROOT, 'out', 'suite');
const SUMMARY = join(ROOT, 'out', 'suite-summary.txt');
const KNOWN_FILE = join(ROOT, 'tools', 'suite-known.json');
const BIOS = join(ROOT, 'SCPH1001.BIN');

const args = process.argv.slice(2).filter((a) => a !== '--');
let maxFrames = 1500;
let verbose = false;
let runAll = false;
let framesGiven = false;
const filters: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--frames') {
    maxFrames = Number(args[++i]);
    framesGiven = true;
  } else if (args[i] === '--all') runAll = true;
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

type Status = 'PASS' | 'NEAR' | 'FAIL' | 'SKIP' | 'VIEW' | 'ERROR';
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
  // Column padding depends on the number of digits printed, so runs of blanks count as one.
  return { raw, tpl: tpl.replace(/\s+/g, ' ').trim(), nums };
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

// ---- screen tests (amidog, peterlemon) ----------------------------------------------------------------------------

function findAll(dir: string, out: string[] = []): string[] {
  if (!existsSync(dir)) return out;
  for (const e of readdirSync(dir).sort()) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) findAll(p, out);
    else if (e.toLowerCase().endsWith('.exe')) out.push(p);
  }
  return out;
}

const wanted = (name: string, collection: string): boolean => (filters.length ? filters.some((f) => name.includes(f)) : runAll || collection === 'amidog');

function savePng(name: string, c: { w: number; h: number; rgba: Uint8Array }, suffix = ''): string {
  const p = join(OUT, name.replace(/\//g, '_') + suffix + '.png');
  writeFileSync(p, encodePng(c.rgba, c.w, c.h));
  return relative(ROOT, p).replace(/\\/g, '/');
}

const MENU_WAIT: Step = { k: 'stable', n: 60, min: 60, max: 3000, content: true };

/** Judges an Amidog result screen by its coloured letters. */
function judgeAmidog(name: string, cap: Cap, extra: string, frames: number, secs: string): Result {
  const png = savePng(name, cap);
  const a = analyze(cap.rgba, cap.w, cap.h);
  const where = `[${png}]`;
  const base = `red ${a.red.length}, yellow ${a.yellow.length}, ok ${a.green}, n/a ${a.brown} letters${extra} (${frames}f, ${secs}s) ${where}`;
  if (cap.timedOut) return { name, kind: 'screen', status: 'VIEW', detail: `no result screen within the frame budget ${where}` };
  if (!a.hasLegend) return { name, kind: 'screen', status: 'VIEW', detail: `no result screen found ${where}` };
  const letters = describeLetters(a, verbose ? 60 : 8);
  const detail = base + (letters ? `\n      ${letters}` : '');
  if (a.red.length) return { name, kind: 'screen', status: 'FAIL', detail };
  if (a.yellow.length) return { name, kind: 'screen', status: 'NEAR', detail };
  if (a.green === 0) return { name, kind: 'screen', status: 'VIEW', detail: `nothing verified (only N/A letters): ${base}` };
  return { name, kind: 'screen', status: 'PASS', detail };
}

function runAmidog(exePath: string): void {
  const stem = basename(exePath, '.exe');
  const name = `amidog/${stem}`;
  if (!wanted(name, 'amidog') && !filters.some((f) => f.includes(`${name}/`) || f.includes(`/${stem}/`) || f.startsWith(`${stem}/`))) return;
  const bytes = new Uint8Array(readFileSync(exePath));
  const budget = (n: number) => (framesGiven ? maxFrames : n);
  const t0 = performance.now();
  const secs = () => ((performance.now() - t0) / 1000).toFixed(1);
  try {
    if (stem === 'psxtest_cpu') {
      const d = drive(bios, bytes, [{ k: 'stable', n: 60, min: 100, max: 3000, content: true }, { k: 'cap', tag: 'result' }], budget(4000));
      writeFileSync(join(OUT, `amidog_${stem}.log`), d.log);
      const c = d.caps[0];
      results.push(judgeAmidog(name, c, '', d.frames, secs()));
    } else if (stem === 'psxtest_cpx' || stem === 'psxtest_gte' || stem === 'psxtest_gpu') {
      // [menu item name, number of Down presses from the top, max frames]
      const items: [string, number, number][] =
        stem === 'psxtest_gte'
          ? [['REG', 0, 4000], ['REG-complex', 1, 4000], ['TIMING', 2, 20000], ['OPCODE', 3, 150000]]
          : stem === 'psxtest_gpu'
            ? [['REG', 0, 20000], ['IRQ', 1, 20000], ['FBRECT', 2, 20000], ['POLYLINE', 3, 20000], ['TPAGE', 4, 20000], ['MOVE', 5, 45000], ['OFFSET', 9, 45000], ['POSITION', 10, 45000], ['SIZE', 11, 45000], ['AREA', 12, 45000], ['FIFO', 13, 20000], ['INTERLACE', 14, 20000], ['TAG', 16, 20000], ['BLOCK', 17, 20000]]
            : [];
      if (stem === 'psxtest_cpx') {
        const d = drive(bios, bytes, [MENU_WAIT, { k: 'press', mask: PAD.START }, { k: 'stable', n: 15000, min: 60, max: 80000 }, { k: 'cap', tag: 'result' }], budget(90000));
        writeFileSync(join(OUT, `amidog_${stem}.log`), d.log);
        const wrong = (d.log.match(/ wanted:/g) ?? []).length;
        const first = d.log.split('\n').find((l) => l.includes(' wanted:'))?.trim().slice(0, 100);
        results.push(judgeAmidog(name, d.caps[0], `, ${wrong} wrong values on TTY${first ? ` (first: ${first})` : ''}`, d.frames, secs()));
        return;
      }
      // One fresh run per menu item, so that an item that does not finish does not hide the others.
      for (const [item, downs, max] of items) {
        const n = `${name}/${item}`;
        if (filters.length && !filters.some((f) => n.includes(f) || name.includes(f))) continue;
        const t1 = performance.now();
        const steps: Step[] = [MENU_WAIT];
        for (let i = 0; i < downs; i++) steps.push({ k: 'press', mask: PAD.DOWN });
        steps.push({ k: 'press', mask: PAD.CROSS }, { k: 'legend', on: true, max, quiet: item === 'OPCODE' ? 2500 : stem === 'psxtest_gte' ? 150 : 40 }, { k: 'cap', tag: item });
        const d = drive(bios, bytes, steps, budget(max + 1500));
        writeFileSync(join(OUT, `amidog_${stem}_${item}.log`), d.log);
        const c = d.caps[0];
        results.push(judgeAmidog(n, c, '', c.frame, ((performance.now() - t1) / 1000).toFixed(1)));
      }
      if (stem === 'psxtest_gpu') results.push({ name: `${name}/(VRAM, PRIMITIVE, XYFLIP, DUMP sub-menus)`, kind: 'screen', status: 'SKIP', detail: 'not driven by the suite' });
    }
  } catch (e) {
    results.push({ name, kind: 'screen', status: 'ERROR', detail: String((e as Error).stack ?? e).split('\n').slice(0, 3).join(' | ') });
  }
}

function runPeterLemon(exePath: string): void {
  const rel = relative(PETERLEMON, exePath).replace(/\\/g, '/').replace(/\.exe$/i, '');
  const name = `peterlemon/${rel}`;
  if (!wanted(name, 'peterlemon')) return;
  const t0 = performance.now();
  const budget = framesGiven ? maxFrames : 1500;
  try {
    const d = drive(bios, new Uint8Array(readFileSync(exePath)), [{ k: 'stable', n: 60, min: 20, max: budget - 100, content: true }, { k: 'cap', tag: 'result' }], budget);
    const secs = ((performance.now() - t0) / 1000).toFixed(1);
    writeFileSync(join(OUT, name.replace(/\//g, '_') + '.log'), d.log);
    const cap = d.caps[0];
    const png = savePng(name, cap);
    const dir = dirname(exePath);
    const stem = basename(exePath, '.exe');
    const refPath = readdirSync(dir).find((f) => f.toLowerCase() === stem.toLowerCase() + '.png');
    const tail = `(${d.frames}f, ${secs}s) [${png}]`;
    if (cap.timedOut) return void results.push({ name, kind: 'screen', status: 'VIEW', detail: `picture never settled (animation?) ${tail}` });
    if (!refPath) return void results.push({ name, kind: 'screen', status: 'VIEW', detail: `no reference screenshot ${tail}` });
    let ref;
    try {
      ref = decodePng(new Uint8Array(readFileSync(join(dir, refPath))));
    } catch {
      return void results.push({ name, kind: 'screen', status: 'VIEW', detail: `reference ${refPath} cannot be decoded ${tail}` });
    }
    const cmp = compareFrames(ref, cap);
    if (cmp.diff < 0) return void results.push({ name, kind: 'screen', status: 'VIEW', detail: `reference is ${ref.width}x${ref.height}, frame ${cap.w}x${cap.h} ${tail}` });
    if (cmp.diff > 0 && cmp.diffImg) savePng(name, { w: ref.width, h: ref.height, rgba: cmp.diffImg }, '.diff');
    const frac = cmp.diff / cmp.total;
    const status: Status = cmp.diff === 0 ? 'PASS' : frac < 0.005 ? 'NEAR' : 'FAIL';
    results.push({ name, kind: 'screen', status, detail: `${cmp.diff} of ${cmp.total} pixels differ (${(frac * 100).toFixed(2)} %, offset ${cmp.offset}${cmp.diff === 0 && cmp.strictDiff > 0 ? `, colour levels differ in ${cmp.strictDiff}` : ''}) ${tail}` });
  } catch (e) {
    results.push({ name, kind: 'screen', status: 'ERROR', detail: String((e as Error).stack ?? e).split('\n').slice(0, 3).join(' | ') });
  }
}

for (const p of findAll(AMIDOG)) runAmidog(p);
for (const p of findAll(PETERLEMON)) runPeterLemon(p);

// ---- report -----------------------------------------------------------------------------------------------------

const lines = results.map((r) => {
  const note = known[r.name] ? ` (known: ${known[r.name]})` : '';
  return `${r.status} ${r.name} [${r.kind}]${note} ${r.detail}`;
});
const count = (s: Status) => results.filter((r) => r.status === s).length;
const extra = (['VIEW', 'ERROR'] as Status[]).filter((k) => count(k) > 0).map((k) => `, ${k} ${count(k)}`).join('');
lines.push('', `PASS ${count('PASS')}, NEAR ${count('NEAR')}, FAIL ${count('FAIL')}${extra}, no reference ${count('SKIP')} (${results.length} results)`);
const text = lines.join('\n') + '\n';
console.log(text);
writeFileSync(SUMMARY, text);
