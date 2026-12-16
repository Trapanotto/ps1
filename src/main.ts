import { Psx } from './core/psx';
import { loadDisc } from './core/disc';
import { parseExe } from './core/exe';
import { AudioOutput } from './frontend/audio';
import { Display } from './frontend/display';
import { Input, inputOptions } from './frontend/input';
import * as storage from './frontend/storage';

const BIOS_SIZE = 512 * 1024;
const CYCLES_PER_MS = 33868.8;
/** Audio queue level (stereo frames, ~58 ms) the pacing steers towards, and its maximum speed correction. */
const AUDIO_TARGET = 2560;
const AUDIO_MAX_CORRECTION = 0.005;
const MAX_CATCHUP_FRAMES = 3;
const MAX_FRAME_GAP_MS = 250;
const CARD_SAVE_INTERVAL_MS = 1000;

function el<T extends HTMLElement>(id: string): T {
  const node = document.getElementById(id);
  if (!node) throw new Error(`Element #${id} fehlt`);
  return node as T;
}

const biosInput = el<HTMLInputElement>('file-bios');
const discInput = el<HTMLInputElement>('file-disc');
const exeInput = el<HTMLInputElement>('file-exe');
const runButton = el<HTMLButtonElement>('btn-run');
const resetButton = el<HTMLButtonElement>('btn-reset');
const fullscreenButton = el<HTMLButtonElement>('btn-fullscreen');
const screen = el<HTMLElement>('screen');
const statsEl = el<HTMLElement>('stats');
const messageEl = el<HTMLElement>('message');
const analogCheck = el<HTMLInputElement>('chk-analog');
inputOptions.analog = analogCheck.checked;
analogCheck.addEventListener('change', () => {
  inputOptions.analog = analogCheck.checked;
});

const audio = new AudioOutput();
const input = new Input();
const display = new Display(el<HTMLCanvasElement>('display'));

let psx: Psx | null = null;
let running = false;
let lastFrameTime = 0;
let accumulator = 0;
/** Emulated milliseconds run since statsStart. */
let statsEmulated = 0;
let lastCardSave = 0;
let statsStart = 0;
let statsFrames = 0;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function setMessage(text: string, isError = false): void {
  messageEl.textContent = text;
  messageEl.classList.toggle('error', isError);
}

/** Runs an async user action and reports any failure in the status line. */
function guarded(task: () => Promise<void>): void {
  task().catch((err: unknown) => setMessage(`Fehler: ${errorText(err)}`, true));
}

function requireBios(): Psx {
  if (!psx) throw new Error('Bitte zuerst ein BIOS laden.');
  return psx;
}

function updateControls(): void {
  runButton.disabled = psx === null;
  resetButton.disabled = psx === null;
  runButton.textContent = running ? 'Pause' : 'Start';
}

function saveCard(emu: Psx): void {
  const card = emu.memcards[0];
  card.dirty = false;
  lastCardSave = performance.now();
  storage.saveMemoryCard(card.data).catch((err: unknown) => {
    setMessage(`Speicherkarte konnte nicht gespeichert werden: ${errorText(err)}`, true);
  });
}

function start(): void {
  if (!psx) return;
  running = true;
  audio.init().catch((err: unknown) => setMessage(`Audio nicht verfügbar: ${errorText(err)}`, true));
  updateControls();
}

function pause(): void {
  running = false;
  audio.clear();
  if (psx?.memcards[0].dirty) saveCard(psx);
  statsEl.textContent = 'Pausiert';
  updateControls();
}

function fail(err: unknown): void {
  pause();
  setMessage(`Fehler: ${errorText(err)}`, true);
}

function onFrame(now: number): void {
  requestAnimationFrame(onFrame);
  const emu = psx;
  if (!emu || !running) {
    lastFrameTime = now;
    accumulator = 0;
    statsStart = now;
    statsFrames = 0;
    statsEmulated = 0;
    return;
  }

  // Paced by wall-clock time against emulated CPU time, not by the monitor refresh rate or a
  // nominal 60/50 Hz: a real NTSC frame is longer (59.29 Hz), and assuming 59.94 Hz overfills
  // the audio queue. A correction of at most 0.5 % absorbs sound card clock drift.
  const level = (AUDIO_TARGET - audio.bufferedSamples) / AUDIO_TARGET;
  const rate = audio.active ? 1 + Math.max(-1, Math.min(1, level)) * AUDIO_MAX_CORRECTION : 1;
  accumulator += Math.min(now - lastFrameTime, MAX_FRAME_GAP_MS) * rate;
  lastFrameTime = now;
  input.update(emu.pads[0]);

  let frames = 0;
  try {
    while (accumulator > 0) {
      if (frames === MAX_CATCHUP_FRAMES) {
        accumulator = 0; // too far behind: drop the remainder instead of spiralling
        break;
      }
      const before = emu.sched.now;
      emu.runFrame();
      const ran = (emu.sched.now - before) / CYCLES_PER_MS;
      accumulator -= ran;
      statsEmulated += ran;
      frames++;
    }
  } catch (err) {
    fail(err);
    return;
  }

  audio.flush();
  if (frames > 0) display.present(emu);

  const card = emu.memcards[0];
  if (card.dirty && now - lastCardSave >= CARD_SAVE_INTERVAL_MS) saveCard(emu);

  statsFrames += frames;
  const elapsed = now - statsStart;
  if (elapsed >= 1000) {
    const fps = (statsFrames * 1000) / elapsed;
    const speed = (statsEmulated * 100) / elapsed;
    statsEl.textContent = `${fps.toFixed(1)} FPS · ${speed.toFixed(0)} %`;
    statsStart = now;
    statsFrames = 0;
    statsEmulated = 0;
  }
}

/** Creates a fresh machine with the given BIOS and restores memory card 1 from storage. */
async function bootBios(bios: Uint8Array): Promise<void> {
  pause();
  const card = await storage.loadMemoryCard().catch(() => undefined);
  const emu = new Psx(bios, audio);
  if (card && card.length === emu.memcards[0].data.length) emu.memcards[0].data.set(card);
  psx = emu;
  start();
}

biosInput.addEventListener('change', () => {
  const file = biosInput.files?.[0];
  biosInput.value = '';
  if (!file) return;
  guarded(async () => {
    const data = new Uint8Array(await file.arrayBuffer());
    if (data.length !== BIOS_SIZE) {
      throw new Error(`BIOS muss ${BIOS_SIZE} Bytes groß sein, ist aber ${data.length}.`);
    }
    await bootBios(data);
    setMessage(`BIOS geladen: ${file.name}`);
    storage.saveBios(data).catch((err: unknown) => {
      setMessage(`BIOS konnte nicht gespeichert werden: ${errorText(err)}`, true);
    });
  });
});

discInput.addEventListener('change', () => {
  const files = Array.from(discInput.files ?? []);
  discInput.value = '';
  if (files.length === 0) return;
  guarded(async () => {
    const emu = requireBios();
    const data = await Promise.all(
      files.map(async (f) => ({ name: f.name, data: new Uint8Array(await f.arrayBuffer()) })),
    );
    emu.insertDisc(loadDisc(data));
    emu.reset();
    audio.clear();
    start();
    setMessage(`Disc geladen: ${files.map((f) => f.name).join(', ')}`);
  });
});

exeInput.addEventListener('change', () => {
  const file = exeInput.files?.[0];
  exeInput.value = '';
  if (!file) return;
  guarded(async () => {
    const emu = requireBios();
    const exe = parseExe(new Uint8Array(await file.arrayBuffer()));
    emu.loadExe(exe);
    audio.clear();
    start();
    setMessage(`EXE geladen: ${file.name}`);
  });
});

runButton.addEventListener('click', () => (running ? pause() : start()));

resetButton.addEventListener('click', () => {
  if (!psx) return;
  psx.reset();
  audio.clear();
  start();
  setMessage('Reset ausgeführt.');
});

fullscreenButton.addEventListener('click', () => {
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else {
    screen.requestFullscreen().catch((err: unknown) => setMessage(`Vollbild nicht möglich: ${errorText(err)}`, true));
  }
});

// Pause when the tab is hidden; do not auto-resume.
document.addEventListener('visibilitychange', () => {
  if (document.hidden && running) {
    pause();
    setMessage('Pausiert: Tab nicht sichtbar.');
  }
});

// Best effort: persist an unsaved memory card when the page goes away.
window.addEventListener('pagehide', () => {
  if (psx?.memcards[0].dirty) saveCard(psx);
});

// The AudioContext may only start after a user gesture.
const unlockAudio = () => {
  audio.init().catch((err: unknown) => setMessage(`Audio nicht verfügbar: ${errorText(err)}`, true));
};
window.addEventListener('pointerdown', unlockAudio, { once: true });
window.addEventListener('keydown', unlockAudio, { once: true });

updateControls();
requestAnimationFrame(onFrame);

/** BIOS file names tried in the web root when no BIOS is stored yet. */
const BIOS_FILES = ['SCPH1001.BIN', 'scph1001.bin', 'bios.bin'];

async function fetchBios(name: string): Promise<Uint8Array | null> {
  try {
    const res = await fetch(`/${name}`);
    if (!res.ok) return null;
    const data = new Uint8Array(await res.arrayBuffer());
    // The dev server answers unknown paths with index.html, so check the size.
    return data.length === BIOS_SIZE ? data : null;
  } catch {
    return null;
  }
}

// Restore the BIOS from the previous visit, if any.
storage
  .loadBios()
  .catch(() => undefined)
  .then(async (saved) => {
    if (saved && saved.length === BIOS_SIZE) {
      await bootBios(saved);
      setMessage('BIOS aus dem Speicher wiederhergestellt. Disc oder EXE laden.');
      return;
    }
    // Nothing stored yet: look for a BIOS image next to the app (project / web root).
    for (const name of BIOS_FILES) {
      const data = await fetchBios(name);
      if (!data) continue;
      await bootBios(data);
      setMessage(`BIOS automatisch geladen: ${name}. Disc oder EXE laden.`);
      storage.saveBios(data).catch(() => undefined);
      return;
    }
    setMessage('Bitte zuerst ein BIOS laden.');
  })
  .catch((err: unknown) => setMessage(`Fehler: ${errorText(err)}`, true));
