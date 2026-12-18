/** Page side: controls, controller input and status. The machine itself runs in src/worker/worker.ts. */
import { AudioOutput } from './frontend/audio';
import { Input, inputOptions } from './frontend/input';
import * as storage from './frontend/storage';
import type { FromWorker, PadInput, ToWorker } from './worker/protocol';

const BIOS_SIZE = 512 * 1024;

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

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function setMessage(text: string, isError = false): void {
  messageEl.textContent = text;
  messageEl.classList.toggle('error', isError);
}

// --- worker ---

const worker = new Worker(new URL('./worker/worker.ts', import.meta.url), { type: 'module' });
const send = (msg: ToWorker, transfer: Transferable[] = []) => worker.postMessage(msg, transfer);

let ready = false;
let running = false;
let rumbleSmall = 0;
let rumbleLarge = 0;

function updateControls(): void {
  runButton.disabled = !ready;
  resetButton.disabled = !ready;
  runButton.textContent = running ? 'Pause' : 'Start';
}

worker.onmessage = (e: MessageEvent<FromWorker>) => {
  const msg = e.data;
  switch (msg.type) {
    case 'state':
      ready = msg.ready;
      running = msg.running;
      if (ready && !running) statsEl.textContent = 'Pausiert';
      updateControls();
      break;
    case 'stats':
      if (running) statsEl.textContent = `${msg.fps.toFixed(1)} FPS · ${msg.speed.toFixed(0)} %`;
      break;
    case 'message':
      setMessage(msg.text, msg.error);
      break;
    case 'rumble':
      rumbleSmall = msg.small;
      rumbleLarge = msg.large;
      break;
  }
};
worker.onerror = (e) => {
  ready = running = false;
  updateControls();
  setMessage(`Fehler im Emulator: ${e.message || 'Worker konnte nicht gestartet werden'}`, true);
};

const audio = new AudioOutput((port) => send({ type: 'audio', port }, [port]));

/** The AudioContext may only start after a user gesture; later calls just resume it. */
function unlockAudio(): void {
  audio.init().catch((err: unknown) => setMessage(`Audio nicht verfügbar: ${errorText(err)}`, true));
}

// --- controller ---

let lastPad: PadInput | null = null;

/** Sends the controller state if it changed. Keys report at once, the gamepad has to be polled. */
function sendPad(): void {
  const pad = input.read();
  const last = lastPad;
  if (last && (Object.keys(pad) as (keyof PadInput)[]).every((k) => pad[k] === last[k])) return;
  lastPad = pad;
  send({ type: 'pad', pad });
}

const input = new Input(sendPad);

function pollInput(): void {
  requestAnimationFrame(pollInput);
  sendPad();
  input.applyRumble(rumbleSmall, rumbleLarge);
}

// --- controls ---

/** Passes the chosen files on and clears the input, so the same file can be picked again. */
function onFiles(element: HTMLInputElement, handle: (files: File[]) => void): void {
  element.addEventListener('change', () => {
    const files = Array.from(element.files ?? []);
    element.value = '';
    if (files.length > 0) handle(files);
  });
}

async function loadBiosFile(file: File): Promise<void> {
  const data = new Uint8Array(await file.arrayBuffer());
  if (data.length !== BIOS_SIZE) {
    throw new Error(`BIOS muss ${BIOS_SIZE} Bytes groß sein, ist aber ${data.length}.`);
  }
  send({ type: 'bios', data, text: `BIOS geladen: ${file.name}` });
  await storage.saveBios(data).catch((err: unknown) => {
    throw new Error(`BIOS konnte nicht gespeichert werden: ${errorText(err)}`);
  });
}

onFiles(biosInput, ([file]) => {
  loadBiosFile(file).catch((err: unknown) => setMessage(`Fehler: ${errorText(err)}`, true));
});
onFiles(discInput, (files) => send({ type: 'disc', files }));
onFiles(exeInput, ([file]) => send({ type: 'exe', file }));

runButton.addEventListener('click', () => send({ type: running ? 'pause' : 'run' }));
resetButton.addEventListener('click', () => send({ type: 'reset' }));

fullscreenButton.addEventListener('click', () => {
  if (document.fullscreenElement) {
    void document.exitFullscreen();
  } else {
    screen.requestFullscreen().catch((err: unknown) => setMessage(`Vollbild nicht möglich: ${errorText(err)}`, true));
  }
});

inputOptions.analog = analogCheck.checked;
analogCheck.addEventListener('change', () => {
  inputOptions.analog = analogCheck.checked;
  sendPad();
});

// Pause when the tab is hidden; do not auto-resume. Pausing also saves the memory card.
document.addEventListener('visibilitychange', () => {
  if (document.hidden) send({ type: 'pause', text: 'Pausiert: Tab nicht sichtbar.' });
});

window.addEventListener('pointerdown', unlockAudio);
window.addEventListener('keydown', unlockAudio, { once: true });

// --- startup ---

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

async function restoreBios(): Promise<void> {
  const saved = await storage.loadBios().catch(() => undefined);
  if (saved && saved.length === BIOS_SIZE) {
    send({ type: 'bios', data: saved, text: 'BIOS aus dem Speicher wiederhergestellt. Disc oder EXE laden.' });
    return;
  }
  // Nothing stored yet: look for a BIOS image next to the app (project / web root).
  for (const name of BIOS_FILES) {
    const data = await fetchBios(name);
    if (!data) continue;
    send({ type: 'bios', data, text: `BIOS automatisch geladen: ${name}. Disc oder EXE laden.` });
    storage.saveBios(data).catch(() => undefined);
    return;
  }
  setMessage('Bitte zuerst ein BIOS laden.');
}

updateControls();
const canvas = el<HTMLCanvasElement>('display');
if (typeof canvas.transferControlToOffscreen === 'function') {
  const offscreen = canvas.transferControlToOffscreen();
  send({ type: 'canvas', canvas: offscreen }, [offscreen]);
  requestAnimationFrame(pollInput);
  unlockAudio();
  void restoreBios();
} else {
  setMessage('Dieser Browser wird nicht unterstützt (OffscreenCanvas fehlt). Bitte einen aktuellen Browser verwenden.', true);
}
