/**
 * Runs a ps1-tests CD-ROM test EXE with a disc inserted (the references were captured with one).
 * Default disc: a synthetic single-track mode 2 data disc whose lead-out is at 70:25:16 (as on the capture
 * disc, see getloc/psx.log); --disc gt uses the Gran Turismo image. The lid is opened / closed on request
 * of the disc-swap test ("*** Open the shell now ***" / "*** Close the shell now ***").
 *
 *   npx vite-node tools/cdtest.ts -- <test> [--disc synth|gt|none] [--frames N] [--cd] [--verbose]
 * e.g. npx vite-node tools/cdtest.ts -- cdrom/getloc --cd
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { loadDisc } from '../src/core/disc';
import type { Disc } from '../src/core/types';

const ROOT = join(import.meta.dirname, '..');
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

function gtDisc() {
  const cue = join(ROOT, 'Gran Turismo (USA) (v1.1).cue');
  const list = [{ name: basename(cue), data: new Uint8Array(readFileSync(cue)) }];
  const m = /FILE\s+"([^"]+)"/i.exec(readFileSync(cue, 'utf8'));
  if (m) list.push({ name: m[1], data: new Uint8Array(readFileSync(join(dirname(cue), m[1]))) });
  return loadDisc(list);
}

/** Single data track, 2048-byte mode 2 form 1 sectors with valid headers, lead-out at 70:25:16 absolute. */
function synthDisc(): Disc {
  const bcd = (v: number) => (((v / 10) | 0) << 4) | v % 10;
  const leadOutLba = (70 * 60 + 25) * 75 + 16 - 150;
  return {
    tracks: [{ number: 1, isAudio: false, startLba: 0, length: leadOutLba }],
    leadOutLba,
    readSector(lba, out) {
      out.fill(0);
      if (lba < 0 || lba >= leadOutLba) return false;
      out.fill(0xff, 1, 11);
      const a = lba + 150;
      out[12] = bcd((a / 4500) | 0);
      out[13] = bcd(((a / 75) | 0) % 60);
      out[14] = bcd(a % 75);
      out[15] = 2;
      out[18] = out[22] = 0x08;
      for (let i = 0; i < 0x800; i++) out[24 + i] = (lba + i) & 0xff;
      return true;
    },
  };
}

function norm(s: string): string[] {
  return s.replace(/\r/g, '').split('\n').map((l) => l.trimEnd()).filter((l) => l.length > 0);
}
const hex = (v: number) => v.toString(16);

for (const name of names) {
  const exePath = join(TESTS, name, name.split('/').pop() + '.exe');
  const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
  const psx = new Psx(bios, { push() {} });
  if (discKind !== 'none') {
    psx.insertDisc(discKind === 'gt' ? gtDisc() : synthDisc());
    psx.reset();
  }
  let lidAction: { frame: number; open: boolean } | null = null;
  const exe = parseExe(new Uint8Array(readFileSync(exePath)));
  let log = '';
  let lastOut = -1;
  let frame = 0;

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
  psx.cpu.hookPc = 0x80030000;
  psx.cpu.onHook = () => {
    started = true;
    const dst = exe.loadAddr & 0x1fffff;
    psx.ram.set(exe.data.subarray(0, Math.min(exe.data.length, psx.ram.length - dst)), dst);
    psx.cpu.gpr[28] = exe.gp;
    if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
    psx.cpu.setPc(exe.pc);
    psx.cpu.hookPc = 0xb0;
    let line = '';
    psx.cpu.onHook = () => {
      if ((psx.cpu.gpr[9] & 0xff) === 0x3d) {
        const c = String.fromCharCode(psx.cpu.gpr[4] & 0xff);
        log += c;
        lastOut = frame;
        if (c === '\n') {
          if (line.includes('Open the shell now')) lidAction = { frame: frame + 20, open: true };
          else if (line.includes('Close the shell now')) lidAction = { frame: frame + 40, open: false };
        }
        if (c === '\n') {
          if (trace) console.log(`[tty] c${psx.sched.now} ${line}`);
          line = '';
        } else if (c !== '\r') line += c;
      }
    };
  };
  for (frame = 0; frame < maxFrames; frame++) {
    psx.runFrame();
    const act = lidAction as { frame: number; open: boolean } | null;
    if (act && frame >= act.frame) {
      if (act.open) psx.cdrom.openLid();
      else psx.cdrom.closeLid();
      lidAction = null;
    }
    if (lastOut >= 0 && frame - lastOut > 180) break;
  }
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
