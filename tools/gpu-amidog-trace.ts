// Debug helper: Amidog psxtest_gpu menu item, logs GP0/GP1 writes and the test's own expected-value compares.
//   npx vite-node tools/gpu-amidog-trace.ts -- <downs> [maxFrames]     (env ALL=1: also every GPUSTAT/GPUREAD read)
// The test compares GPUSTAT at 0x80023650 (expected value in 16(sp)) and GPUREAD at 0x80023750 (24(sp)); a1 = s1 != 0
// ignores bit 31. Output goes to out/trace-<downs>.txt.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { Gpu } from '../src/core/gpu/gpu';
import { Dma } from '../src/core/dma';
import { PAD, drive } from './screen-test';
import type { Step } from './screen-test';
const ROOT = join(import.meta.dirname, '..');
const args = process.argv.slice(2).filter((a) => a !== '--');
const downs = Number(args[0]);
const max = Number(args[1] ?? 20000);
const all = !!process.env.ALL;
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const bytes = new Uint8Array(readFileSync(join(ROOT, 'roms/amidog/psxtest_gpu/psxtest_gpu.exe')));
// pc of the compared read -> [is GPUSTAT, offset of the expected value from sp, register holding the ignore-bit-31 flag]
const SITES: Record<number, [boolean, number, number]> = { 0x80023190: [true, 16, 18], 0x800232d0: [true, 16, 18], 0x80023414: [true, 16, 17], 0x80023554: [false, 24, 17], 0x80023650: [true, 16, 17], 0x80023750: [false, 24, 17] };
let cur: Psx | null = null;
let on = false;
const rf = Psx.prototype.runFrame;
Psx.prototype.runFrame = function (this: Psx) { cur = this; if (this.pads[0].buttons & 0x4000) on = true; rf.call(this); };
const lines: string[] = [];
const h8 = (v: number) => (v >>> 0).toString(16).padStart(8, '0');
const w32 = (psx: Psx, a: number) => { const o = a & 0x1fffff; return (psx.ram[o] | (psx.ram[o + 1] << 8) | (psx.ram[o + 2] << 16) | (psx.ram[o + 3] << 24)) >>> 0; };
const WLO = 0x6fe00, WHI = 0x6ff00;
const snap = new Uint32Array((WHI - WLO) >> 2);
let cnt = 0;
const chk = () => {
  if (!cur || (++cnt & 7)) return;
  const ram = cur.ram;
  for (let i = 0; i < snap.length; i++) {
    const o = WLO + i * 4;
    const v = (ram[o] | (ram[o + 1] << 8) | (ram[o + 2] << 16) | (ram[o + 3] << 24)) >>> 0;
    if (v !== snap[i]) { lines.push(`WATCH ${h8(0x80000000 + o)} ${h8(snap[i])} -> ${h8(v)} (pc ${h8(cur.cpu.pc)})`); snap[i] = v; }
  }
};
const r = Gpu.prototype.read, w = Gpu.prototype.write;
Gpu.prototype.read = function (a: number, s: number) {
  const v = r.call(this, a, s) >>> 0;
  if (on) chk();
  if (on && cur) {
    const pc = (cur.cpu.pc - 4) >>> 0;
    const site = SITES[pc];
    if (site) {
      const sp = cur.cpu.gpr[29];
      const [stat, off, ignReg] = site;
      const e = w32(cur, sp + off);
      const ign = cur.cpu.gpr[ignReg] !== 0;
      const bad = ign ? ((v ^ e) & 0x7fffffff) !== 0 : v !== e;
      lines.push(`${bad ? 'MISMATCH' : 'ok      '} ${stat ? 'STAT' : 'READ'}@${h8(pc)} got ${h8(v)} exp ${h8(e)}${ign ? ' (bit31 ignored)' : ''} ra? ${h8(w32(cur, sp + 36))} ${h8(w32(cur, sp + 44))}`);
    } else if (all) lines.push(`${h8(pc)} R ${(a & 4) ? 'STAT' : 'READ'} ${h8(v)}`);
  }
  return v;
};
const dw = Dma.prototype.write;
Dma.prototype.write = function (a: number, sz: number, v: number) {
  if (on && cur) lines.push(`${h8((cur.cpu.pc - 4) >>> 0)} DMA W ${h8(a)} ${h8(v)}`);
  dw.call(this, a, sz, v);
  if (on && cur && (a & 0xff) === 0xa8 && (v & 0x01000000)) pendingChk = (cur as any);
};
let dmaN = 0;
let pendingChk: Psx | null = null;
const checkDma = (g: any) => {
  const psx = pendingChk!;
  pendingChk = null;
  const base = 0x1717bc & 0x1fffff;
  let bad = 0, first = '';
  const n = g.rdW * Math.ceil(g.rdRemain >= 0 ? 0 : 0);
  void n;
  { const vram = (cur as any).gpu.vram as Uint16Array; const nw = 512; for (let i = 0; i < nw; i++) { const a = vram[((g.rdY + ((i * 2) >> 6)) << 10) + g.rdX + ((i * 2) & 63)] | (vram[((g.rdY + ((i * 2 + 1) >> 6)) << 10) + g.rdX + ((i * 2 + 1) & 63)] << 16); if ((a >>> 0) !== w32(psx, 0x801717bc + i * 4)) { bad++; if (!first) first = `word ${i}: ram ${h8(w32(psx, 0x801717bc + i * 4))} vram ${h8(a)}`; } } }
  if (process.env.FINDVRAM && dmaN < 400) { const ram = psx.ram; const h16 = (o: number) => ram[o] | (ram[o + 1] << 8); const row = ((): number => { for (let r = 0; r < 16; r++) { const o = 0x1717bc & 0x1fffff; let nz = 0; for (let i = 0; i < 64; i++) if (h16(o + (r * 64 + i) * 2) !== h16(o + (r * 64) * 2)) nz++; if (nz > 6) return r; } return -1; })(); if (row >= 0) { const o = (0x1717bc & 0x1fffff) + row * 128; const pat: number[] = []; for (let i = 0; i < 24; i++) pat.push(h16(o + i * 2)); const hits: string[] = []; for (let a = 0; a < ram.length - 64 && hits.length < 4; a += 2) { if (a >= (0x1717bc & 0x1fffff) - 64 && a < (0x1717bc & 0x1fffff) + 2048) continue; let k = 0; while (k < 24 && h16(a + k * 2) === pat[k]) k++; if (k === 24) hits.push(h8(0x80000000 + a)); } lines.push(`FINDVRAM row ${row} rd(${g.rdX},${g.rdY}) hits ${hits.join(' ')}`); } }
  if (process.env.FINDBASE) { const ram = psx.ram; const W = Number(process.env.W ?? 32); const H = Number(process.env.H ?? 16); const wpr = W >> 1; const ours = new Uint32Array(wpr * H); for (let i = 0; i < ours.length; i++) ours[i] = w32(psx, 0x801717bc + i * 4); const rows: number[] = []; for (let r = 0; r < H; r++) { let nz = 0; for (let i = 0; i < wpr; i++) if (ours[r * wpr + i]) nz++; if (nz >= 3) rows.push(r); } if (rows.length >= 3) { const r32 = (o: number) => (ram[o] | (ram[o + 1] << 8) | (ram[o + 2] << 16) | (ram[o + 3] << 24)) >>> 0; const found: string[] = []; for (let o = 0; o < ram.length - 2048 * H && found.length < 4; o += 4) { const r0 = rows[0]; let ok = true; for (let i = 0; i < wpr && ok; i++) if (r32(o + r0 * 2048 + i * 4) !== ours[r0 * wpr + i]) ok = false; if (!ok) continue; let diff = 0; for (const r of rows) for (let i = 0; i < wpr; i++) if (r32(o + r * 2048 + i * 4) !== ours[r * wpr + i]) diff++; if (diff <= 40) found.push(h8(0x80000000 + o) + ' diffwords ' + diff + ' rows ' + rows.length); if (diff > 0 && diff <= 40 && dmaN < 400) { const ds: string[] = []; for (let r = 0; r < H; r++) for (let i = 0; i < wpr; i++) { const m = r32(o + r * 2048 + i * 4); if (m !== ours[r * wpr + i]) ds.push(`(${i * 2},${g.rdY + r}) ours ${h8(ours[r * wpr + i])} model ${h8(m)}`); } if (dmaN < 400) { const m16 = (o2: number) => ram[o2] | (ram[o2 + 1] << 8); const o16 = (r: number, x: number) => ram[(0x1717bc & 0x1fffff) + (r * W + x) * 2] | (ram[(0x1717bc & 0x1fffff) + (r * W + x) * 2 + 1] << 8); const mp: string[] = []; for (let r = 0; r < H; r++) { let a = '', b = ''; for (let x = 0; x < W; x++) { a += o16(r, x) ? '#' : '.'; b += m16(o + r * 2048 + x * 2) ? '#' : '.'; } mp.push(String(g.rdY + r).padStart(3) + ' ' + a + '  ' + b); } lines.push('MAP ours | model\n' + mp.join('\n')); }
 lines.push('DIFFS base ' + h8(0x80000000 + o) + ' ' + ds.slice(0, 12).join('; ')); } } lines.push(`BASE rd(${g.rdX},${g.rdY}) ${found.join(' | ')}`); } }
  if (process.env.FINDMODEL) { const ram = psx.ram; const nwords = (process.env.NW ? Number(process.env.NW) : 512); const ours = new Uint32Array(nwords); let nz = 0; for (let i = 0; i < nwords; i++) { ours[i] = w32(psx, 0x801717bc + i * 4); if (ours[i]) nz++; } if (nz >= 10) { const r32 = (o: number) => (ram[o] | (ram[o + 1] << 8) | (ram[o + 2] << 16) | (ram[o + 3] << 24)) >>> 0; const nzi: number[] = []; for (let i = 0; i < nwords && nzi.length < 12; i++) if (ours[i]) nzi.push(i); const found: string[] = []; for (let o = 0; o < ram.length - nwords * 4 && found.length < 4; o += 4) { if (o >= (0x1717bc & 0x1fffff) - 8 && o <= (0x1717bc & 0x1fffff) + nwords * 4) continue; let eq = 0; for (const i of nzi) if (r32(o + i * 4) === ours[i]) eq++; if (eq >= 8) { let full = 0; for (let i = 0; i < nwords; i++) if (r32(o + i * 4) === ours[i]) full++; if (full >= nwords * 0.5) found.push(h8(0x80000000 + o) + ':' + full); } } lines.push(`MODEL nz=${nz} rd(${g.rdX},${g.rdY}) ${found.join(' ')}`); } }
  if (dmaN++ < 6 || bad) { const ram = psx.ram; const ours = new Uint32Array(512); for (let i = 0; i < 512; i++) ours[i] = w32(psx, 0x801717bc + i * 4); const found: string[] = []; for (let o = 0x10000; o < 0x1f0000 && found.length < 6; o += 4) { if (o >= 0x1717bc - 0x1fff && o <= 0x1717bc + 0x1fff) continue; let eq = 0; for (let i = 0; i < 512; i += 7) { const q = o + i * 4; if ((ram[q] | (ram[q + 1] << 8) | (ram[q + 2] << 16) | (ram[q + 3] << 24)) >>> 0 === ours[i]) eq++; } if (eq >= 40) found.push(h8(0x80000000 + o) + ':' + eq); } lines.push(`SIMILAR ${found.join(' ')}`); }
  lines.push(`DMACHECK bad=${bad} ${first} rd ${g.rdX},${g.rdY} ${g.rdW}x? rdActive=${g.rdActive} rdRemain=${g.rdRemain} first ram words: ${[0,1,2,3].map((i) => h8(w32(psx, 0x801717bc + i * 4))).join(' ')}`);
};
let lastW = '';
Gpu.prototype.write = function (a: number, s: number, v: number) {
  if (on) chk();
  const g = this as any;
  if (pendingChk) checkDma(g);
  lastW = `[mode ${g.mode} buf ${g.bufPos}/${g.bufNeed} op ${(((g.bufPos === 0 || g.mode !== 0 ? v : g.buf[0]) >>> 24)).toString(16)}]`;
  if (on && cur) lines.push(`${h8((cur.cpu.pc - 4) >>> 0)} W ${(a & 4) ? 'GP1' : 'GP0'} ${h8(v)} ${(a & 4) ? '' : lastW}`);
  w.call(this, a, s, v);
};
const steps: Step[] = [{ k: 'stable', n: 60, min: 60, max: 3000, content: true }];
for (let i = 0; i < downs; i++) steps.push({ k: 'press', mask: PAD.DOWN });
steps.push({ k: 'press', mask: PAD.CROSS }, { k: 'legend', on: true, max, quiet: 40 }, { k: 'cap', tag: 'x' });
const d = drive(bios, bytes, steps, max + 1500);
writeFileSync(join(ROOT, 'out', `trace-${downs}.txt`), lines.join('\n'));
console.log(lines.length, 'lines,', lines.filter((l) => l.startsWith('MISMATCH')).length, 'mismatches, frames', d.frames);
