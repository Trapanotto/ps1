/**
 * Core frame-time benchmark (plus a fixed reference loop that exposes machine load) inside a real Chromium (headless Edge/Chrome, own temp profile).
 * node tools/bench-browser.mjs [--frames N] [--prof-from A] [--url http://localhost:5173] [--browser path] [--out file.cpuprofile]
 * Needs the dev server, with BIOS and Gran Turismo image in the project root.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const arg = (n, d) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1]; };
const frames = Number(arg('--frames', '6500'));
const profFrom = Number(arg('--prof-from', '-1'));
const url = arg('--url', 'http://localhost:5173');
const exe = arg('--browser', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const outFile = arg('--out', 'out/browser.cpuprofile');

const dir = mkdtempSync(join(tmpdir(), 'ps1-bench-'));
const child = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => {
  let s = '';
  child.stderr.on('data', (d) => { s += d; const m = /ws:\/\/\S+/.exec(s); if (m) res(m[0]); });
  child.on('exit', () => rej(new Error('browser exited: ' + s)));
});
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0;
const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p[1](new Error(m.error.message)) : p[0](m.result); } };
let sessionId;
const send = (method, params = {}) => new Promise((res, rej) => { pending.set(++id, [res, rej]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
try {
  const { targetId } = await send('Target.createTarget', { url: `${url}/audio-worklet.js` });
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await new Promise((r) => setTimeout(r, 1000));
  const run = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  await run(`(async () => {
    const { Psx } = await import('/src/core/psx.ts'); const { loadDisc } = await import('/src/core/disc.ts');
    const get = async (n) => new Uint8Array(await (await fetch('/' + encodeURIComponent(n))).arrayBuffer());
    const base = 'Gran Turismo (USA) (v1.1)';
    const p = window.p = new Psx(await get('SCPH1001.BIN'), { push() {} });
    p.insertDisc(loadDisc([{ name: base + '.cue', data: await get(base + '.cue') }, { name: base + '.bin', data: await get(base + '.bin') }])); p.reset();
    const cal = () => { let x = 1, s = 0; const t = performance.now(); for (let i = 0; i < 6e7; i++) { x = (Math.imul(x, 1103515245) + 12345) | 0; if (x & 64) s = (s + x) | 0; } window.sink = s; return performance.now() - t; };
    cal();
    let f = 0;
    window.slice = (n) => { let sum = 0, worst = 0, over = 0; const a = f;
      for (let i = 0; i < n; i++, f++) { p.pads[0].buttons = f >= 3000 && f < 4400 && (f - 3000) % 60 < 5 ? 0x4008 : 0;
        const t = performance.now(); p.runFrame(); const d = performance.now() - t; sum += d; if (d > worst) worst = d; if (d > 16.7) over++; }
      return 'frames ' + a + '-' + f + ': ' + (sum / n).toFixed(2) + ' ms mean, ' + worst.toFixed(1) + ' ms worst, ' + over + '/' + n + ' over 16.7 ms, reference loop ' + cal().toFixed(0) + ' ms'; };
  })()`);
  let prof = false;
  for (let f = 0; f < frames; f += 500) {
    if (profFrom >= 0 && f >= profFrom && !prof) { prof = true; await send('Profiler.enable'); await send('Profiler.start'); }
    console.log(await run('slice(500)'));
  }
  if (prof) { writeFileSync(outFile, JSON.stringify((await send('Profiler.stop')).profile)); console.log('wrote ' + outFile); }
  sessionId = undefined;
  await send('Browser.close');
} finally {
  child.kill();
  await new Promise((r) => setTimeout(r, 1500));
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still locked */ }
  process.exit();
}
