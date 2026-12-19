/**
 * Shared by tools/suite.ts and tools/cdtest.ts: the synthetic / Gran Turismo test disc, the run loop that
 * side-loads a ps1-tests EXE and collects its TTY output, and the lid open/close requested by the disc-swap test
 * ("*** Open the shell now ***" / "*** Close the shell now ***").
 */
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Psx } from '../src/core/psx';
import { loadDisc } from '../src/core/disc';
import type { Disc, PsxExe } from '../src/core/types';

export const ROOT = join(import.meta.dirname, '..');

/** Disc a test runs with: the cdrom/ tests need one (the references were captured with a disc). */
export function defaultDiscFor(testName: string): string {
  return testName.startsWith('cdrom/') ? 'synth' : 'none';
}

/** Inserts the named disc ('synth', 'gt' or 'none') and resets the machine, as the references were captured. */
export function attachDisc(psx: Psx, kind: string): void {
  if (kind === 'none') return;
  psx.insertDisc(kind === 'gt' ? gtDisc() : synthDisc());
  psx.reset();
}

function gtDisc(): Disc {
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

export interface ExeRun {
  /** Every character printed through the BIOS putchar (B0h / 3Dh). */
  log: string;
  frames: number;
}

export interface RunOptions {
  maxFrames: number;
  /** Called when the EXE is about to be side-loaded. */
  onStart?: () => void;
  /** Called for each completed TTY line (without the newline and CR). */
  onLine?: (line: string) => void;
  /** Called after every frame; return true to stop. */
  onFrame?: (frame: number) => boolean | void;
  /** Frames of TTY silence (after something was printed) that end the run; default 180, 0 = never. */
  silenceFrames?: number;
}

/**
 * Side-loads the EXE at the shell entry point, then collects the TTY output. Stops once the program has been
 * silent for 3 seconds after printing something, or at maxFrames.
 */
export function runExe(psx: Psx, exe: PsxExe, opts: RunOptions): ExeRun {
  let log = '';
  let lastOut = -1;
  let frame = 0;
  const lid: { pending: { at: number; open: boolean } | null } = { pending: null };
  psx.cpu.hookPc = 0x80030000;
  psx.cpu.onHook = () => {
    opts.onStart?.();
    const dst = exe.loadAddr & 0x1fffff;
    psx.ram.set(exe.data.subarray(0, Math.min(exe.data.length, psx.ram.length - dst)), dst);
    psx.cpu.gpr[28] = exe.gp;
    if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
    psx.cpu.setPc(exe.pc);
    psx.cpu.hookPc = 0xb0;
    let line = '';
    psx.cpu.onHook = () => {
      if ((psx.cpu.gpr[9] & 0xff) !== 0x3d) return;
      const c = String.fromCharCode(psx.cpu.gpr[4] & 0xff);
      log += c;
      lastOut = frame;
      if (c === '\n') {
        if (line.includes('Open the shell now')) lid.pending = { at: frame + 20, open: true };
        else if (line.includes('Close the shell now')) lid.pending = { at: frame + 40, open: false };
        opts.onLine?.(line);
        line = '';
      } else if (c !== '\r') line += c;
    };
  };
  for (frame = 0; frame < opts.maxFrames; frame++) {
    psx.runFrame();
    const p = lid.pending;
    if (p && frame >= p.at) {
      if (p.open) psx.cdrom.openLid();
      else psx.cdrom.closeLid();
      lid.pending = null;
    }
    if (opts.onFrame?.(frame)) break;
    const silence = opts.silenceFrames ?? 180;
    if (silence > 0 && lastOut >= 0 && frame - lastOut > silence) break;
  }
  return { log, frames: frame };
}
