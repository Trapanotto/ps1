/** Run one test exe with a hook on SPU DMA words: npx vite-node tools/spu-run.ts -- <exe> [frames] */
import { readFileSync } from 'node:fs';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
const a = process.argv.slice(2).filter((x) => x !== '--');
const psx = new Psx(new Uint8Array(readFileSync('SCPH1001.BIN')), { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(a[0])));
const frames = Number(a[1] ?? 400);
let log = '';
const spu = psx.spu as any;
let n = 0, first = 0, last = 0;
const ow = spu.dmaWrite.bind(spu), or = spu.dmaRead.bind(spu);
const sched = (psx as any).sched;
spu.dmaWrite = (v: number) => { if (n++ === 0) first = sched.now; if (n < 300 && sched.now - last > 12 && n>1) console.log("gap", n, last, sched.now); last = sched.now;  ow(v); };
spu.dmaRead = () => { if (n++ === 0) first = sched.now; last = sched.now; return or(); };
const tm = psx.timers as any; const otr = tm.read.bind(tm); const otw = tm.write.bind(tm);
tm.read = (ad: number, sz: number) => { const v = otr(ad, sz); if ((ad & 0xff) >= 0x20 && (ad & 0xff) < 0x30 && process.env.TT) console.log("T read", (ad&0xff).toString(16), v, sched.now); return v; };
tm.write = (ad: number, sz: number, v: number) => { if ((ad & 0xff) >= 0x20 && (ad & 0xff) < 0x30 && process.env.TT) console.log("T write", (ad&0xff).toString(16), v.toString(16), sched.now); otw(ad, sz, v); };
psx.cpu.hookPc = 0x80030000;
psx.cpu.onHook = () => {
  psx.ram.set(exe.data.subarray(0, exe.data.length), exe.loadAddr & 0x1fffff);
  psx.cpu.gpr[28] = exe.gp;
  if (exe.sp !== 0) psx.cpu.gpr[29] = psx.cpu.gpr[30] = exe.sp;
  psx.cpu.setPc(exe.pc);
  psx.cpu.hookPc = 0xb0;
  psx.cpu.onHook = () => { if ((psx.cpu.gpr[9] & 0xff) === 0x3d) { const c = String.fromCharCode(psx.cpu.gpr[4] & 0xff); log += c; if (c === '\n') { console.log(`[${sched.now}] dma words=${n} first=${first} last=${last} | ${log.trim().split('\n').pop()}`); n = 0; } } };
};
for (let f = 0; f < frames; f++) psx.runFrame();
