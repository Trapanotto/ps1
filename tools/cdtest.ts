/**
 * Runs a ps1-tests CD-ROM test EXE with a disc inserted (the references were captured with one).
 * Default disc: a synthetic single-track mode 2 data disc whose lead-out is at 70:25:16 (as on the capture
 * disc, see getloc/psx.log); --disc gt uses the Gran Turismo image. The lid is opened / closed on request
 * of the disc-swap test (see cd-common.ts).
 *
 *   npx vite-node tools/cdtest.ts -- <test> [--disc synth|gt|none] [--frames N] [--cd] [--verbose]
 * e.g. npx vite-node tools/cdtest.ts -- cdrom/getloc --cd
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { ROOT, attachDisc, runExe } from './cd-common';

const TESTS = join(ROOT, 'roms', 'ps1-tests');
const OUT = join(ROOT, 'out', 'suite');
const args = process.argv.slice(2).filter((a) => a !== '--');
let maxFrames = 1500;
let trace = false;
let verbose = false;
let discKind = 'synth';
const names: string[] = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--frames') maxFrames = Number(args[++i]);
  else if (args[i] === '--cd') trace = true;
  else if (args[i] === '--verbose') verbose = true;
  else if (args[i] === '--disc') discKind = args[++i];
  else names.push(args[i]);
}

function norm(s: string): string[] {
  return s.replace(/\r/g, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);
}
const hex = (v: number) => v.toString(16);

for (const name of names) {
  const exePath = join(TESTS, name, name.split('/').pop() + '.exe');
  const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
  const psx = new Psx(bios, { push() {} });
  attachDisc(psx, discKind);

  let started = false;
  if (trace) {
    const cd = psx.cdrom as any;
    const origWrite = cd.write.bind(cd);
    let index = 0;
    let params: number[] = [];
    cd.write = (addr: number, size: number, value: number) => {
      const reg = addr & 3;
      if (reg === 0) index = value & 3;
      else if (reg === 2 && index === 0) params.push(value & 0xff);
      else if (reg === 1 && index === 0 && started) {
        console.log(`[cd] c${psx.sched.now} cmd ${hex(value)} (${params.map(hex).join(' ')})`);
        params = [];
      } else if (reg === 1 && index === 0) params = [];
      origWrite(addr, size, value);
    };
    const origRead = cd.read.bind(cd);
    cd.read = (addr: number, size: number) => {
      const v = origRead(addr, size);
      if (started && (addr & 3) <= 1) console.log(`[cd]   read${addr & 3} size ${size} -> ${hex(v)}`);
      return v;
    };
    const origDeliver = cd.deliver.bind(cd);
    cd.deliver = (type: number, bytes: number[]) => {
      if (started) console.log(`[cd]   INT${type} [${bytes.map(hex).join(' ')}] c${psx.sched.now}`);
      origDeliver(type, bytes);
    };
  }

  const exe = parseExe(new Uint8Array(readFileSync(exePath)));
  const run = runExe(psx, exe, {
    maxFrames,
    onStart: () => {
      started = true;
    },
    onLine: trace ? (line) => console.log(`[tty] c${psx.sched.now} ${line}`) : undefined,
  });
  const log = run.log;
  const frame = run.frames;

  mkdirSync(OUT, { recursive: true });
  const outBase = join(OUT, 'cdtest_' + name.replace(/\//g, '_'));
  writeFileSync(outBase + '.log', log);
  const refPath = join(TESTS, name, 'psx.log');
  if (existsSync(refPath)) {
    const exp = norm(readFileSync(refPath, 'utf8'));
    const act = norm(log);
    let ptr = 0;
    let diff = 0;
    for (const e of exp) {
      const at = act.indexOf(e, ptr);
      if (at >= 0) {
        ptr = at + 1;
        continue;
      }
      diff++;
      if (verbose) console.log(`   exp: ${e}\n   got: ${act[ptr] ?? '<none>'}`);
      if (ptr < act.length) ptr++;
    }
    console.log(`${name}: ${diff}/${exp.length} expected lines missing (${frame}f)`);
  } else console.log(`${name}: no reference; ${log.length} chars`);
}
