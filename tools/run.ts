/**
 * Headless runner for debugging: npx vite-node tools/run.ts -- <bios> [disc.cue|bin ...] [--frames N] [--png out.png] [--cd] [--trace-every N]
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { Psx } from '../src/core/psx';
import { loadDisc } from '../src/core/disc';

const args = process.argv.slice(2).filter((a) => a !== '--');
const files: string[] = [];
let frames = 600;
let png = '';
let logCd = false;
let traceEvery = 0;
let pressAt = -1;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--frames') frames = Number(args[++i]);
  else if (a === '--png') png = args[++i];
  else if (a === '--cd') logCd = true;
  else if (a === '--trace-every') traceEvery = Number(args[++i]);
  else if (a === '--press-at') pressAt = Number(args[++i]);
  else files.push(a);
}
if (files.length === 0) throw new Error('usage: run.ts <bios> [disc files] [--frames N] [--png file] [--cd]');

const bios = new Uint8Array(readFileSync(files[0]));
const psx = new Psx(bios, { push() {} });

if (files.length > 1) {
  const list: { name: string; data: Uint8Array }[] = [];
  for (const f of files.slice(1)) {
    list.push({ name: basename(f), data: new Uint8Array(readFileSync(f)) });
    if (f.toLowerCase().endsWith('.cue')) {
      const m = /FILE\s+"([^"]+)"/i.exec(readFileSync(f, 'utf8'));
      if (m && !files.some((x) => basename(x) === m[1])) {
        const p = join(dirname(f), m[1]);
        list.push({ name: m[1], data: new Uint8Array(readFileSync(p)) });
      }
    }
  }
  for (const f of files.slice(1)) {
    for (const ext of ['.sbi', '.lsd']) {
      const p = f.replace(/\.cue$/i, ext);
      if (p !== f && existsSync(p)) list.push({ name: basename(p), data: new Uint8Array(readFileSync(p)) });
    }
  }
  psx.insertDisc(loadDisc(list));
  psx.reset();
}

// BIOS TTY: B0h function 3Dh = putchar(a0).
let tty = '';
const hookTty = () => {
  psx.cpu.hookPc = 0xb0;
  psx.cpu.onHook = () => {
    if ((psx.cpu.gpr[9] & 0xff) === 0x3d) {
      const c = String.fromCharCode(psx.cpu.gpr[4] & 0xff);
      if (c === '\n') {
        console.log(`[tty] ${tty}`);
        tty = '';
      } else if (c !== '\r') tty += c;
    }
  };
};
hookTty();

let frame = 0;
if (logCd) {
  const cd = psx.cdrom as unknown as { write(a: number, s: number, v: number): void; read(a: number, s: number): number };
  const origWrite = cd.write.bind(cd);
  let index = 0;
  let params: number[] = [];
  cd.write = (addr, size, value) => {
    const reg = addr & 3;
    if (reg === 0) index = value & 3;
    else if (reg === 2 && index === 0) params.push(value & 0xff);
    else if (reg === 1 && index === 0) {
      console.log(`[cd] f${frame} c${psx.sched.now} cmd ${value.toString(16).padStart(2, '0')} (${params.map((p) => p.toString(16)).join(' ')}) pc=${hex(psx.cpu.pc)}`);
      params = [];
    }
    if (reg === 3 && index === 1) console.log('[cd]   ack ' + value.toString(16) + ' c' + psx.sched.now);
    origWrite(addr, size, value);
  };
  const anyCd = psx.cdrom as any;
  const origDeliver = anyCd.deliver.bind(anyCd);
  anyCd.deliver = (type: number, bytes: number[]) => {
    console.log('[cd]   INT' + type + ' [' + bytes.map((b: number) => b.toString(16)).join(' ') + '] c' + psx.sched.now + ' en=' + anyCd.intEnable.toString(16));
    origDeliver(type, bytes);
  };
}

function hex(v: number): string {
  return (v >>> 0).toString(16).padStart(8, '0');
}

const t0 = performance.now();
for (frame = 0; frame < frames; frame++) {
  if (pressAt >= 0) psx.pads[0].buttons = frame >= pressAt && (frame - pressAt) % 60 < 5 ? (1 << 14) | (1 << 3) : 0;
  psx.runFrame();
  if (traceEvery && frame % traceEvery === 0) {
    console.log(
      `[f${frame}] pc=${hex(psx.cpu.pc)} istat=${psx.irq.stat.toString(16)} imask=${psx.irq.mask.toString(16)} ra=${hex(psx.cpu.gpr[31])} dma=${Array.from((psx.dma as any).active).join('')} chcr2=${(psx.dma as any).chcr[2].toString(16)} madr2=${(psx.dma as any).madr[2].toString(16)} wake2-now=${((psx.dma as any).wake[2] - psx.sched.now).toFixed(0)} gpustat=${(psx.gpu as any).gpuStat().toString(16)}`,
    );
  }
}
const ms = performance.now() - t0;
console.log(`ran ${frames} frames in ${ms.toFixed(0)} ms (${(ms / frames).toFixed(2)} ms/frame), pc=${hex(psx.cpu.pc)}`);

if (png) {
  const out = new Uint32Array(640 * 512);
  const f = psx.renderFrame(out);
  writeFileSync(png, encodePng(new Uint8Array(out.buffer, 0, f.width * f.height * 4), f.width, f.height));
  console.log(`wrote ${png} ${f.width}x${f.height} blank=${f.blank}`);
}

function encodePng(rgba: Uint8Array, w: number, h: number): Uint8Array {
  const raw = new Uint8Array((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) raw.set(rgba.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  const crc = (b: Uint8Array) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i++) c = table[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const dv = new DataView(out.buffer);
    dv.setUint32(0, data.length);
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
    out.set(data, 8);
    dv.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const dv = new DataView(ihdr.buffer);
  dv.setUint32(0, w);
  dv.setUint32(4, h);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', new Uint8Array(0))];
  const total = parts.reduce((n, p) => n + p.length, 0);
  const res = new Uint8Array(total);
  let o = 0;
  for (const p of parts) {
    res.set(p, o);
    o += p.length;
  }
  return res;
}
