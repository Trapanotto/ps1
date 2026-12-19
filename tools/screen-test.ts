/**
 * Helpers of tools/suite.ts for the test programs that only show their result on screen (Amidog's psxtest_*,
 * PeterLemon/PSX): a scripted run (pad presses, waiting for a settled / result screen), analysis of the colour coded
 * result letters, and the comparison with a reference screenshot.
 */
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { runExe } from './cd-common';

export const PAD = { SELECT: 0x1, START: 0x8, UP: 0x10, DOWN: 0x40, CROSS: 0x4000 };

export type Step =
  /** Picture unchanged and TTY quiet for n frames (after at least min frames in this step). */
  | { k: 'stable'; n: number; min: number; max: number; content?: boolean }
  /** Hold the buttons for 5 frames, release for 25 (the menus ignore quick successive presses). */
  | { k: 'press'; mask: number }
  /** Wait for the Amidog result screen (legend visible and picture stable) or for a settled picture without it (the menu). */
  | { k: 'legend'; on: boolean; max: number; quiet?: number }
  /** Record the current frame under a tag. */
  | { k: 'cap'; tag: string };

export interface Cap {
  tag: string;
  w: number;
  h: number;
  rgba: Uint8Array;
  frame: number;
  /** The step that should have led to this capture ran out of frames. */
  timedOut: boolean;
  /** Picture was unchanged for the last 60 frames. */
  settled: boolean;
}

export interface Drive {
  log: string;
  frames: number;
  caps: Cap[];
  /** Steps were abandoned (timeout or frame budget). */
  aborted: boolean;
}

function hashFrame(a: Uint32Array, n: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < n; i++) h = Math.imul(h ^ a[i], 0x01000193);
  return h >>> 0;
}

/** Side-loads the EXE and executes the steps; the final frame is always captured as tag 'final'. */
export function drive(bios: Uint8Array, exeBytes: Uint8Array, steps: Step[], maxFrames: number): Drive {
  const psx = new Psx(bios, { push() {} });
  const out = new Uint32Array(1024 * 512);
  const caps: Cap[] = [];
  let si = 0;
  let stepStart = 0;
  let lastHash = -1;
  let lastChange = 0;
  let lastLine = 0;
  let cur = 0;
  let aborted = false;
  let started = false;

  const grab = (tag: string, timedOut: boolean, frame: number): Cap => {
    const f = psx.renderFrame(out);
    const rgba = new Uint8Array(out.buffer.slice(0, f.width * f.height * 4));
    return { tag, w: f.width, h: f.height, rgba, frame, timedOut, settled: frame - lastChange >= 60 };
  };
  const hasContent = (w: number, h: number): boolean => {
    for (let i = 0; i < w * h; i++) if ((out[i] & 0xffffff) !== 0) return true;
    return false;
  };
  const look = (frame: number): { w: number; h: number } => {
    const f = psx.renderFrame(out);
    const h = hashFrame(out, f.width * f.height) ^ (f.width << 16) ^ f.height;
    if (h !== lastHash) {
      lastHash = h;
      lastChange = frame;
    }
    return { w: f.width, h: f.height };
  };

  const r = runExe(psx, parseExe(exeBytes), {
    maxFrames,
    silenceFrames: 0,
    onStart: () => {
      started = true;
      stepStart = cur + 1;
      lastChange = lastLine = cur;
    },
    onLine: () => (lastLine = cur),
    onFrame: (frame) => {
      cur = frame;
      if (!started) return false;
      if (si >= steps.length) return true;
      const s = steps[si];
      const since = frame - stepStart;
      const advance = () => {
        if (process.env.DRIVE_DEBUG) console.log(`[drive] f${frame} step ${si} ${JSON.stringify(s)} done`);
        si++;
        stepStart = frame + 1;
        lastChange = frame;
      };
      const timeout = () => {
        caps.push(grab('timeout', true, frame));
        aborted = true;
        return true;
      };
      switch (s.k) {
        case 'press':
          if (since === 0) psx.pads[0].buttons = s.mask;
          else if (since === 5) psx.pads[0].buttons = 0;
          else if (since >= 30) advance();
          break;
        case 'cap':
          caps.push(grab(s.tag, false, frame));
          advance();
          break;
        case 'stable':
          if (frame % 4 !== 0) break;
          const d = look(frame);
          if (s.content && !hasContent(d.w, d.h)) lastChange = frame;
          if (since >= s.min && frame - lastChange >= s.n && frame - lastLine >= s.n) advance();
          else if (since > s.max) return timeout();
          break;
        case 'legend': {
          if (frame % 4 !== 0) break;
          const d = look(frame);
          const a = analyze(new Uint8Array(out.buffer, 0, d.w * d.h * 4), d.w, d.h);
          const quiet = frame - lastChange >= (s.quiet ?? 40);
          if (s.on ? a.hasLegend && quiet : !a.hasLegend && hasContent(d.w, d.h) && quiet) advance();
          else if (since > s.max) return timeout();
          break;
        }
      }
      return false;
    },
  });
  if (si < steps.length) aborted = true;
  caps.push(grab('final', false, r.frames));
  return { log: r.log, frames: r.frames, caps, aborted };
}

// ---- Amidog result screens ----------------------------------------------------------------------------------------

const COL = { red: 0xff0000, yellow: 0xffff00, green: 0x00ff00, brown: 0x844200 };

export interface Letter {
  color: 'red' | 'yellow' | 'green';
  /** Top-left corner of the letter in frame pixels. */
  x: number;
  y: number;
}

export interface Analysis {
  /** The legend ("N/A OK INFO WARNING ERROR") is on screen. */
  hasLegend: boolean;
  footer: number;
  red: Letter[];
  yellow: Letter[];
  green: number;
  brown: number;
}

/** Counts the coloured result letters above the footer separator line (connected components of pure colour). */
export function analyze(rgba: Uint8Array, w: number, h: number): Analysis {
  const px = (i: number) => (rgba[i * 4] << 16) | (rgba[i * 4 + 1] << 8) | rgba[i * 4 + 2];
  // Footer: the last (nearly) full-width dashed white line.
  let footer = h;
  for (let y = h - 1; y >= 0; y--) {
    let white = 0;
    for (let x = 0; x < w; x++) if (px(y * w + x) === 0xffffff) white++;
    if (white >= w * 0.3) {
      footer = y;
      break;
    }
  }
  let legRed = 0;
  let legYel = 0;
  for (let y = Math.min(footer + 1, h); y < h; y++) {
    for (let x = 0; x < w; x++) {
      const c = px(y * w + x);
      if (c === COL.red) legRed++;
      else if (c === COL.yellow) legYel++;
    }
  }
  const hasLegend = footer < h && legRed >= 60 && legYel >= 60;
  const res: Analysis = { hasLegend, footer, red: [], yellow: [], green: 0, brown: 0 };
  if (!hasLegend) return res;
  const seen = new Uint8Array(w * footer);
  const stack: number[] = [];
  for (let start = 0; start < w * footer; start++) {
    if (seen[start]) continue;
    const c = px(start);
    const color = c === COL.red ? 'red' : c === COL.yellow ? 'yellow' : c === COL.green ? 'green' : c === COL.brown ? 'brown' : null;
    if (!color) continue;
    // flood fill (8-connected) over the same colour
    let minX = w;
    let minY = footer;
    let n = 0;
    stack.push(start);
    seen[start] = 1;
    while (stack.length) {
      const p = stack.pop()!;
      const x = p % w;
      const y = (p / w) | 0;
      n++;
      if (x < minX) minX = x;
      if (y < minY) minY = y;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= footer) continue;
          const q = ny * w + nx;
          if (!seen[q] && px(q) === c) {
            seen[q] = 1;
            stack.push(q);
          }
        }
      }
    }
    if (n < 3) continue;
    if (color === 'brown') res.brown++;
    else if (color === 'green') res.green++;
    else res[color].push({ color, x: minX, y: minY });
  }
  return res;
}

export function describeLetters(a: Analysis, max = 10): string {
  const fmt = (l: Letter) => `(${l.x},${l.y})`;
  const parts: string[] = [];
  if (a.red.length) parts.push(`red ${a.red.slice(0, max).map(fmt).join('')}${a.red.length > max ? '...' : ''}`);
  if (a.yellow.length) parts.push(`yellow ${a.yellow.slice(0, max).map(fmt).join('')}${a.yellow.length > max ? '...' : ''}`);
  return parts.join('; ');
}

// ---- reference screenshot comparison ------------------------------------------------------------------------------

export interface FrameCmp {
  /** Pixels that differ at the best alignment (after the colour level mapping); -1 when the sizes cannot be aligned. */
  diff: number;
  /** Pixels that differ when the channels are compared directly (tolerance 12). */
  strictDiff: number;
  offset: number;
  total: number;
  diffImg?: Uint8Array;
}

/**
 * Aligns the reference with the frame (same width, reference not taller: the best vertical offset is searched by the
 * lit / unlit pattern) and counts differing pixels. The reference comes from some emulator whose colour levels need not
 * equal ours (e.g. a 15 bit 0x80 green shows as 183 there, 132 here), so each of our channel values is first mapped to
 * the reference value it most often corresponds to; a pixel differs when its reference value is not that one.
 */
export function compareFrames(ref: { width: number; height: number; rgba: Uint8Array }, cap: { w: number; h: number; rgba: Uint8Array }): FrameCmp {
  if (ref.width !== cap.w || ref.height > cap.h) return { diff: -1, strictDiff: -1, offset: 0, total: 0 };
  const lit = (a: Uint8Array, i: number) => (a[i] | a[i + 1] | a[i + 2]) > 24;
  let bestOff = 0;
  let best = Infinity;
  for (let off = 0; off <= cap.h - ref.height; off++) {
    let d = 0;
    for (let y = 0; y < ref.height; y++) {
      for (let x = 0; x < ref.width; x++) if (lit(ref.rgba, (y * ref.width + x) * 4) !== lit(cap.rgba, ((y + off) * cap.w + x) * 4)) d++;
    }
    if (d < best) {
      best = d;
      bestOff = off;
    }
  }
  // value mapping per channel: hist[c][ours * 256 + ref]
  const hist = [0, 1, 2].map(() => new Uint32Array(256 * 256));
  for (let y = 0; y < ref.height; y++) {
    for (let x = 0; x < ref.width; x++) {
      const r = (y * ref.width + x) * 4;
      const c = ((y + bestOff) * cap.w + x) * 4;
      for (let k = 0; k < 3; k++) hist[k][cap.rgba[c + k] * 256 + ref.rgba[r + k]]++;
    }
  }
  const map = hist.map((h) => {
    const m = new Uint8Array(256).fill(0);
    for (let v = 0; v < 256; v++) {
      let bi = 0;
      let bc = -1;
      for (let rv = 0; rv < 256; rv++) if (h[v * 256 + rv] > bc) {
        bc = h[v * 256 + rv];
        bi = rv;
      }
      m[v] = bi;
    }
    return m;
  });
  const diffImg = new Uint8Array(ref.width * ref.height * 4);
  let diff = 0;
  let strict = 0;
  for (let y = 0; y < ref.height; y++) {
    for (let x = 0; x < ref.width; x++) {
      const r = (y * ref.width + x) * 4;
      const c = ((y + bestOff) * cap.w + x) * 4;
      let bad = false;
      let sbad = false;
      for (let k = 0; k < 3; k++) {
        if (Math.abs(ref.rgba[r + k] - map[k][cap.rgba[c + k]]) > 4) bad = true;
        if (Math.abs(ref.rgba[r + k] - cap.rgba[c + k]) > 12) sbad = true;
      }
      if (bad) diff++;
      if (sbad) strict++;
      diffImg[r] = bad ? 255 : cap.rgba[c] >> 2;
      diffImg[r + 1] = bad ? 0 : cap.rgba[c + 1] >> 2;
      diffImg[r + 2] = bad ? 0 : cap.rgba[c + 2] >> 2;
      diffImg[r + 3] = 255;
    }
  }
  return { diff, strictDiff: strict, offset: bestOff, total: ref.width * ref.height, diffImg };
}
