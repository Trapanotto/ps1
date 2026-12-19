/**
 * Drives the real page in headless Edge into a Gran Turismo race and logs speed and audio buffer.
 * node tools/ui-check.mjs [--seconds N] [--png out/ui.png] [--url http://localhost:5173/]
 * Needs the dev or preview server, and BIOS and disc image in the current folder.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
const arg = (n, d) => { const i = process.argv.indexOf(n); return i < 0 ? d : process.argv[i + 1]; };
const seconds = Number(arg('--seconds', '170'));
const profile = arg('--profile', ''); // writes a CPU profile of the worker
const url = arg('--url', 'http://localhost:5173/');
const png = arg('--png', 'out/ui.png');
const discArg = arg('--disc', 'Gran Turismo (USA) (v1.1).cue,Gran Turismo (USA) (v1.1).bin'); // comma separated; add the .sbi for LibCrypt games
const pal = process.argv.includes('--pal'); // prints the canvas size for the PAL check
const ff9 = process.argv.includes('--ff9'); // Final Fantasy IX intro instead of the Gran Turismo race
const exe = arg('--browser', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
const dir = mkdtempSync(join(tmpdir(), 'ps1-ui-'));
const child = spawn(exe, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${dir}`, '--no-first-run', '--disable-background-timer-throttling', '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-features=CalculateNativeWinOcclusion', '--mute-audio', '--autoplay-policy=no-user-gesture-required', '--window-size=1000,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
const wsUrl = await new Promise((res, rej) => { let s = ''; child.stderr.on('data', (d) => { s += d; const m = /ws:\/\/\S+/.exec(s); if (m) res(m[0]); }); child.on('exit', () => rej(new Error(s))); });
const ws = new WebSocket(wsUrl);
await new Promise((r) => (ws.onopen = r));
let id = 0, sessionId;
const pending = new Map();
let workerSession;
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') console.log('EXCEPTION', m.params.exceptionDetails.exception?.description ?? m.params.exceptionDetails.text);
  if (m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker') workerSession = m.params.sessionId;
  const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p[1](new Error(m.error.message)) : p[0](m.result); }
};
const send = (method, params = {}, session = sessionId) => new Promise((res, rej) => { pending.set(++id, [res, rej]); ws.send(JSON.stringify({ id, method, params, sessionId: session })); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = async (expression) => { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text); return r.result.value; };
try {
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  sessionId = (await send('Target.attachToTarget', { targetId, flatten: true })).sessionId;
  await send('Emulation.setFocusEmulationEnabled', { enabled: true }); await send('Runtime.enable'); await send('Page.enable');
  await send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `
    // A headless window can be reported as hidden (locked or sleeping screen), which pauses the app.
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    // Fixed 60 Hz instead of the display's vsync, which stops while the screen is off.
    window.requestAnimationFrame = (cb) => setTimeout(() => cb(performance.now()), 16);
    // Collect the statistics the emulation worker sends to the page.
    window.stats = [];
    window.Worker = class extends Worker { constructor(...a) { super(...a); this.addEventListener('message', (e) => e.data.type === 'stats' && window.stats.push(e.data)); } };` });
  await send('Page.navigate', { url });
  await sleep(2000);
  const { root } = await send('DOM.getDocument');
  const choose = async (selector, files) => send('DOM.setFileInputFiles', { nodeId: (await send('DOM.querySelector', { nodeId: root.nodeId, selector })).nodeId, files });
  const text = (sel) => run(`document.querySelector('${sel}').textContent`);
  const until = async (what) => { for (let k = 0; k < 300; k++) { if ((await text('#message')).startsWith(what)) return; await sleep(100); } throw new Error('timeout: ' + what + ' / ' + (await text('#message'))); };
  await choose('#file-bios', [resolve('SCPH1001.BIN')]);
  await until('BIOS geladen');
  await choose('#file-disc', discArg.split(',').map((f) => resolve(f)));
  await until('Disc geladen');
  console.log(await text('#message'));
  // Reads the canvas itself: a page screenshot can wait a long time for a frame in a headless window.
  const shot = async (file) => { const t = Date.now(); writeFileSync(file, Buffer.from((await run(`document.getElementById('display').toDataURL('image/png')`)).split(',')[1], 'base64')); if (Date.now() - t > 2000) console.log('slow screenshot: ' + (Date.now() - t) + ' ms'); };
  const report = async (label) => console.log(label + await run(`(() => { const s = window.stats.splice(0); if (!s.length) return 'no stats'; const f = (k) => s.map((x) => x[k]); const avg = (k) => f(k).reduce((a, b) => a + b, 0) / s.length;
    return 'fps ' + avg('fps').toFixed(2) + ', status "' + document.getElementById('stats').textContent + '", speed ' + avg('speed').toFixed(1) + ' % (min ' + Math.min(...f('speed')).toFixed(0) + '), load ' + avg('load').toFixed(0) + ' %, worst frame ' + Math.max(...f('worstMs')).toFixed(0) + ' ms, audio ' + Math.min(...f('audioMin')) + '..' + Math.max(...f('audioMax')) + ', underruns ' + f('underruns').reduce((a, b) => a + b, 0); })()`));
  const keyEv = (type, key) => send('Input.dispatchKeyEvent', { type, key });
  if (profile) {
    await sleep(Number(arg('--profile-at', '20')) * 1000);
    await send('Profiler.enable', {}, workerSession);
    await send('Profiler.start', {}, workerSession);
    await sleep(8000);
    writeFileSync(profile, JSON.stringify((await send('Profiler.stop', {}, workerSession)).profile));
    await report('profiled: ');
  }
  if (process.argv.includes('--card')) {
    // Saves through the game's own menu and looks for the card in IndexedDB.
    const tap = async (key, wait = 700) => { await keyEv('keyDown', key); await sleep(120); await keyEv('keyUp', key); await sleep(wait); };
    const card = () => run(`new Promise((res) => { const r = indexedDB.open('ps1-web', 1); r.onsuccess = () => { const g = r.result.transaction('files').objectStore('files').get('memcard1'); g.onsuccess = () => { const d = g.result; res(d ? d.length + ' bytes, ' + d.reduce((n, b) => n + (b !== 0), 0) + ' non-zero, starts "' + String.fromCharCode(d[0], d[1]) + '"' : 'not stored'); }; }; })`);
    console.log('card before:', await card());
    await sleep(50000); await tap('Enter', 2000); await tap('Enter', 9000);
    await shot(png.replace('.png', '-cardT.png'));
    await tap('z', 12000);
    await shot(png.replace('.png', '-card0.png'));
    for (let i = 0; i < 5; i++) await tap('ArrowDown', 400);
    for (let i = 1; i <= 10; i++) { await tap('ArrowLeft', 300); await tap('z', 6000); await shot(png.replace('.png', '-card' + i + '.png')); console.log('card after press ' + i + ':', await card()); }
    await report('');
    throw new Error('card check done');
  }
  const t0 = Date.now();
  let nextLog = 10;
  await run('stats.length = 0');
  // Tap Cross/Start through the menus, then hold Cross (accelerate).
  for (let s = 0; s < seconds; s = (Date.now() - t0) / 1000) {
    if (ff9) {
      // Title screen after about 52 s emulated: Start, then Cross through the menus.
      if (s > 55 && s < 58) { await keyEv('keyDown', 'Enter'); await sleep(120); await keyEv('keyUp', 'Enter'); }
      else if (s > 60 && s < 80) { await keyEv('keyDown', 'z'); await sleep(120); await keyEv('keyUp', 'z'); }
    } else if (s > 50 && s < 125) { await keyEv('keyDown', 'z'); if (s < 60) await keyEv('keyDown', 'Enter'); await sleep(90); await keyEv('keyUp', 'z'); await keyEv('keyUp', 'Enter'); }
    else if (s >= 125 && !ff9) await keyEv('keyDown', 'z');
    if (s >= nextLog) { nextLog += 10; await report(Math.round(s) + 's '); await shot(png.replace('.png', '-' + Math.round(s) + '.png')); }
    await sleep(900);
  }
  // The page's main thread is blocked 80 % of the time: the emulation must not notice.
  await run('stats.length = 0; window.block = setInterval(() => { const t = performance.now(); while (performance.now() - t < 400); }, 500); 0');
  await sleep(10000);
  await run('clearInterval(window.block); 0');
  await report('page blocked 80 %: ');
  await shot(png);
  if (pal) console.log('canvas ' + await run(`(() => { const c = document.getElementById('display'); const r = c.getBoundingClientRect(); return c.width + 'x' + c.height + ', shown ' + r.width.toFixed(0) + 'x' + r.height.toFixed(0); })()`));
  const click = async (sel) => { await run(`document.querySelector('${sel}').click()`); await sleep(1500); return (await text('#btn-run')) + ' | ' + (await text('#stats')) + ' | ' + (await text('#message')); };
  console.log('pause:  ', await click('#btn-run'));
  console.log('resume: ', await click('#btn-run'));
  console.log('reset:  ', await click('#btn-reset'));
  console.log('hidden: ', await run(`(async () => { Object.defineProperty(document, 'hidden', { get: () => true }); document.dispatchEvent(new Event('visibilitychange')); await new Promise((r) => setTimeout(r, 500)); return document.getElementById('btn-run').textContent + ' | ' + document.getElementById('message').textContent; })()`));
  sessionId = undefined; await send('Browser.close');
} finally {
  child.kill();
  await sleep(1500);
  try { rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* still locked */ }
  process.exit();
}
