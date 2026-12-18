/**
 * Emulation worker: owns the machine, its pacing, the visible canvas and the memory card,
 * so that nothing the page does can stall the emulation (and vice versa).
 */
import { Psx } from '../core/psx';
import { loadDisc } from '../core/disc';
import { parseExe } from '../core/exe';
import * as storage from '../frontend/storage';
import { WorkerAudio } from './audio';
import { Display } from './display';
import { Pacer } from './pacer';
import type { FromWorker, PadInput, ToWorker } from './protocol';

const CYCLES_PER_MS = 33868.8;
const CARD_SAVE_INTERVAL_MS = 250;
const STATS_INTERVAL_MS = 1000;
/** While catching up, frames are still shown at least this often. */
const MAX_PRESENT_GAP_MS = 50;

const scope = self as unknown as {
  postMessage(msg: FromWorker): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
};
const post = (msg: FromWorker) => scope.postMessage(msg);

const audio = new WorkerAudio();
const pacer = new Pacer();
let display: Display | null = null;
let psx: Psx | null = null;
let running = false;
let pad: PadInput | null = null;
let rumble = 0;

let lastPresent = 0;
let lastCardSave = 0;
let statsStart = 0;
let frames = 0;
let emulatedMs = 0;
let busyMs = 0;
let worstMs = 0;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function message(text: string, error = false): void {
  post({ type: 'message', text, error });
}

function postState(): void {
  post({ type: 'state', ready: psx !== null, running });
}

// --- main loop ---

let timer = 0;
/** Bumped on every start and pause, so that a wake-up from before is ignored. */
let generation = 0;
// setTimeout(0) is clamped to 4 ms when nested; a message round trip yields without that loss.
const immediate = new MessageChannel();
immediate.port1.onmessage = (e: MessageEvent<number>) => tick(e.data);

function scheduleTick(delay: number): void {
  const g = generation;
  if (delay <= 0) immediate.port2.postMessage(g);
  else timer = self.setTimeout(() => tick(g), delay);
}

/** Runs at most one frame and returns to the event loop, so input is never more than a frame late. */
function tick(g: number): void {
  const emu = psx;
  if (g !== generation || !running || !emu) return;
  try {
    pacer.advance(performance.now(), audio.level(performance.now()));
    if (pacer.delay === 0) runFrame(emu);
  } catch (err) {
    pause();
    message(`Fehler: ${errorText(err)}`, true);
    return;
  }
  const now = performance.now();
  if (emu.memcards[0].dirty && now - lastCardSave >= CARD_SAVE_INTERVAL_MS) saveCard(emu);
  if (now - statsStart >= STATS_INTERVAL_MS) reportStats(now);
  scheduleTick(pacer.delay);
}

function runFrame(emu: Psx): void {
  if (pad) Object.assign(emu.pads[0], pad);
  const start = performance.now();
  const before = emu.sched.now;
  emu.runFrame();
  const ran = (emu.sched.now - before) / CYCLES_PER_MS;
  pacer.ran(ran);
  audio.flush();

  let now = performance.now();
  if (pacer.delay > 0 || now - lastPresent >= MAX_PRESENT_GAP_MS) {
    display?.present(emu);
    lastPresent = now;
    now = performance.now();
  }
  frames++;
  emulatedMs += ran;
  busyMs += now - start;
  worstMs = Math.max(worstMs, now - start);
  postRumble(emu.pads[0].rumbleSmall, emu.pads[0].rumbleLarge);
}

function postRumble(small: number, large: number): void {
  const key = (small ? 256 : 0) | large;
  if (key === rumble) return;
  rumble = key;
  post({ type: 'rumble', small, large });
}

function reportStats(now: number): void {
  const elapsed = now - statsStart;
  const silent = audio.max < 0;
  post({
    type: 'stats',
    fps: (frames * 1000) / elapsed,
    speed: (emulatedMs * 100) / elapsed,
    load: (busyMs * 100) / elapsed,
    worstMs,
    audioMin: silent ? -1 : audio.min,
    audioMax: audio.max,
    underruns: audio.underruns,
  });
  resetStats(now);
}

function resetStats(now: number): void {
  statsStart = now;
  frames = emulatedMs = busyMs = worstMs = 0;
  audio.resetStats();
}

// --- control ---

function start(): void {
  if (!psx) return;
  clearTimeout(timer);
  generation++;
  running = true;
  const now = performance.now();
  pacer.restart(now);
  resetStats(now);
  scheduleTick(0);
  postState();
}

function pause(): void {
  clearTimeout(timer);
  generation++;
  running = false;
  audio.clear();
  postRumble(0, 0);
  if (psx?.memcards[0].dirty) saveCard(psx);
  postState();
}

function saveCard(emu: Psx): void {
  const card = emu.memcards[0];
  card.dirty = false;
  lastCardSave = performance.now();
  storage.saveMemoryCard(card.data).catch((err: unknown) => {
    message(`Speicherkarte konnte nicht gespeichert werden: ${errorText(err)}`, true);
  });
}

function requireBios(): Psx {
  if (!psx) throw new Error('Bitte zuerst ein BIOS laden.');
  return psx;
}

const readFile = async (f: File) => new Uint8Array(await f.arrayBuffer());

/** Creates a fresh machine with the given BIOS and restores memory card 1 from storage. */
async function bootBios(bios: Uint8Array): Promise<void> {
  pause();
  const card = await storage.loadMemoryCard().catch(() => undefined);
  const emu = new Psx(bios, audio);
  if (card && card.length === emu.memcards[0].data.length) emu.memcards[0].data.set(card);
  psx = emu;
  start();
}

async function load(msg: ToWorker): Promise<void> {
  if (msg.type === 'bios') {
    await bootBios(msg.data);
    message(msg.text);
  } else if (msg.type === 'disc') {
    requireBios();
    const names = msg.files.map((f) => f.name).join(', ');
    message(`Disc wird gelesen: ${names}`);
    const disc = loadDisc(await Promise.all(msg.files.map(async (f) => ({ name: f.name, data: await readFile(f) }))));
    const emu = requireBios();
    emu.insertDisc(disc);
    emu.reset();
    audio.clear();
    start();
    message(`Disc geladen: ${names}`);
  } else if (msg.type === 'exe') {
    const exe = parseExe(await readFile(msg.file));
    requireBios().loadExe(exe);
    audio.clear();
    start();
    message(`EXE geladen: ${msg.file.name}`);
  }
}

/** Loads run one after another, in the order they were requested. */
let loading: Promise<void> = Promise.resolve();

scope.onmessage = (e) => {
  const msg = e.data;
  switch (msg.type) {
    case 'canvas':
      display = new Display(msg.canvas);
      break;
    case 'audio':
      audio.connect(msg.port);
      break;
    case 'bios':
    case 'disc':
    case 'exe':
      loading = loading.then(() => load(msg)).catch((err: unknown) => message(`Fehler: ${errorText(err)}`, true));
      break;
    case 'pad':
      pad = msg.pad;
      break;
    case 'run':
      if (!running) start();
      break;
    case 'pause':
      if (running && msg.text) message(msg.text);
      pause();
      break;
    case 'reset':
      if (!psx) break;
      psx.reset();
      audio.clear();
      start();
      message('Reset ausgeführt.');
      break;
  }
};
