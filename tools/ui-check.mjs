/**
 * Drives the real page in headless Edge into a Gran Turismo race and logs speed and audio buffer.
 * node tools/ui-check.mjs [--seconds N] [--png out/ui.png]   (needs the dev server)
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const arg = (n, d) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1]; };
const seconds = Number(arg('--seconds', '165'));
const png = arg('--png', 'out/ui.png');
const exe = arg('--browser', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const dir = mkdtempSync(join(tmpdir(), 'ps1-ui-'));
const child = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--window-size=1000,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => { let s = ''; child.stderr.on('data', (d) => { s += d; const m = /ws:\/\/\S+/.exec(s); if (m) res(m[0]); }); child.on('exit', () => rej(new Error(s))); });
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0, sessionId;
const pending = new Map();
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') console.log('EXCEPTION', m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p[1](new Error(m.error.message)) : p[0](m.result); }
};
const send = (method, params = {}) => new Promise((res, rej) => { pending.set(++id, [res, rej]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
try {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }); await send('Runtime.enable'); await send('Page.enable');
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    // A headless window can be reported as hidden (locked or sleeping screen), which pauses the app.
    Object.defineProperty(document, 'hidden', { get: () => false });
    window.m = { fills: [], n: 0, busy: 0, worst: 0 }; let port = null;
    const post = MessagePort.prototype.postMessage;
    MessagePort.prototype.postMessage = function (...a) { if (!port && a[0] && a[0].type === 'samples') { port = this; this.addEventListener('message', (e) => e.data && 'fill' in e.data && window.m.fills.push(e.data.fill)); } return post.apply(this, a); };
    // Fixed 60 Hz instead of the display's vsync, which stops while the screen is off.
    let next = performance.now(); const raf = (cb) => { next = Math.max(next + 1000 / 60, performance.now()); setTimeout(() => cb(performance.now()), next - performance.now()); return 0; };
    window.requestAnimationFrame = (cb) => raf((t) => { const a = performance.now(); cb(t); const d = performance.now() - a; const m = window.m; m.n++; m.busy += d; m.worst = Math.max(m.worst, d); });` });
  await send('Page.navigate', { url: 'http://localhost:5173/' });
  await sleep(3000);
  console.log('bios:', await run(`document.getElementById('message').textContent`));
  console.log('disc:', await run(`(async () => { const base = 'Gran Turismo (USA) (v1.1)', dt = new DataTransfer();
    for (const x of ['.cue', '.bin']) dt.items.add(new File([await (await fetch('/' + encodeURIComponent(base + x))).blob()], base + x));
    const i = document.getElementById('file-disc'); i.files = dt.files; i.dispatchEvent(new Event('change'));
    for (let k = 0; k < 200 && !document.getElementById('message').textContent.startsWith('Disc'); k++) await new Promise((r) => setTimeout(r, 100));
    return document.getElementById('message').textContent; })()`));
  const keyEv = (type, key) => send('Input.dispatchKeyEvent', { type, key });
  const t0 = Date.now();
  let nextLog = 5;
  await run('m.fills.length = 0; m.n = m.busy = m.worst = 0');
  for (let s = 0; s < seconds; s = (Date.now() - t0) / 1000) {
    if (s > 50) { await keyEv('keyDown', 'z'); if (s < 60) await keyEv('keyDown', 'Enter'); await sleep(s > 110 ? 700 : 90); await keyEv('keyUp', 'z'); await keyEv('keyUp', 'Enter'); }
    if (s >= nextLog) {
      nextLog += 5;
      writeFileSync(png.replace('.png', '-' + Math.round(s) + '.png'), Buffer.from((await send('Page.captureScreenshot', {})).data, 'base64'));
      console.log(`${Math.round(s)}s ` + await run(`(() => { const x = window.m, f = x.fills; const r = document.getElementById('stats').textContent + ' | callbacks ' + (x.n / 5).toFixed(0) + '/s, busy ' + (x.busy / 50).toFixed(0) + '%, worst ' + x.worst.toFixed(0) + ' ms | audio fill ' + Math.min(...f) + '..' + Math.max(...f) + ', empty ' + f.filter((v) => v === 0).length + '/' + f.length; x.fills = []; x.n = x.busy = x.worst = 0; return r; })()`));
    }
    await sleep(900);
  }
  console.log('message:', await run(`document.getElementById('message').textContent`));
  writeFileSync(png, Buffer.from((await send('Page.captureScreenshot', {})).data, 'base64'));
  sessionId = undefined; await send('Browser.close');
} finally {
  child.kill();
  await sleep(1500);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still locked */ }
  process.exit();
}
