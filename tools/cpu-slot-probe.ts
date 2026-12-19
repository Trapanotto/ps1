/**
 * Probe for Amidog psxtest_cpx row "SLOT BR": runs the test with START (run all) and logs every AdEL / AdES
 * exception raised while the row runs (branch in the delay slot, EPC, CAUSE BD/BT, TAR, BadVaddr, ra).
 *   npx vite-node tools/cpu-slot-probe.ts -- [--dump hexStart hexEnd] [--trace excIndex count]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { runExe } from './cd-common';

const args = process.argv.slice(2).filter((a) => a !== '--');
const ROOT = join(import.meta.dirname, '..');
const bios = new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN')));
const exe = parseExe(new Uint8Array(readFileSync(join(ROOT, 'roms', 'amidog', 'psxtest_cpx', 'psxtest_cpx.exe'))));
const psx = new Psx(bios, { push() {} });
const R = ['zero', 'at', 'v0', 'v1', 'a0', 'a1', 'a2', 'a3', 't0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 's0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 't8', 't9', 'k0', 'k1', 'gp', 'sp', 'fp', 'ra'];
const h = (n: number) => (n >>> 0).toString(16).padStart(8, '0');
const rd32 = (a: number) => {
  const p = a & 0x1ffffc;
  return (psx.ram[p] | (psx.ram[p + 1] << 8) | (psx.ram[p + 2] << 16) | (psx.ram[p + 3] << 24)) >>> 0;
};

function dis(pc: number, i: number): string {
  const op = i >>> 26;
  const rs = R[(i >>> 21) & 31];
  const rt = R[(i >>> 16) & 31];
  const rd = R[(i >>> 11) & 31];
  const simm = (i << 16) >> 16;
  const br = h(pc + 4 + (simm << 2));
  if (op === 0) {
    const f = i & 0x3f;
    if (i === 0) return 'nop';
    if (f === 8) return `jr ${rs}`;
    if (f === 9) return `jalr ${rd}, ${rs}`;
    const al: Record<number, string> = { 32: 'add', 33: 'addu', 34: 'sub', 35: 'subu', 36: 'and', 37: 'or', 38: 'xor', 39: 'nor', 42: 'slt', 43: 'sltu' };
    if (f in al) return `${al[f]} ${rd}, ${rs}, ${rt}`;
    if (f === 0) return `sll ${rd}, ${rt}, ${(i >>> 6) & 31}`;
    return `special ${h(i)}`;
  }
  if (op === 1) return `${['bltz', 'bgez'][(i >>> 16) & 1]}${((i >>> 16) & 0x1e) === 0x10 ? 'al' : ''}(rt=${(i >>> 16) & 31}) ${rs}, ${br}`;
  if (op === 2 || op === 3) return `${op === 2 ? 'j' : 'jal'} ${h(((pc + 4) & 0xf0000000) | ((i & 0x3ffffff) << 2))}`;
  const b: Record<number, string> = { 4: 'beq', 5: 'bne', 6: 'blez', 7: 'bgtz' };
  if (op in b) return `${b[op]} ${rs}, ${rt}, ${br}`;
  const im: Record<number, string> = { 8: 'addi', 9: 'addiu', 10: 'slti', 11: 'sltiu', 12: 'andi', 13: 'ori', 14: 'xori' };
  if (op in im) return `${im[op]} ${rt}, ${rs}, ${simm}`;
  if (op === 15) return `lui ${rt}, ${h(i & 0xffff)}`;
  if (op >= 16 && op <= 19) {
    const sub = (i >>> 21) & 31;
    if (sub & 0x10) return `cop${op & 3} ${h(i & 0x1ffffff)}`;
    return `${['mfc', '?', 'cfc', '?', 'mtc', '?', 'ctc'][sub] ?? '?'}${op & 3} ${rt}, $${(i >>> 11) & 31}`;
  }
  const ls: Record<number, string> = { 32: 'lb', 33: 'lh', 34: 'lwl', 35: 'lw', 36: 'lbu', 37: 'lhu', 38: 'lwr', 40: 'sb', 41: 'sh', 42: 'swl', 43: 'sw', 46: 'swr' };
  if (op in ls) return `${ls[op]} ${rt}, ${simm}(${rs})`;
  return `??? ${h(i)}`;
}

let dump: [number, number] | null = null;
let trace: [number, number] | null = null;
let watch: Set<number> | null = null;
let rows: [number, number] | null = null;
let rowPc = 0x8002b43c;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--dump') dump = [parseInt(args[++i], 16), parseInt(args[++i], 16)];
  else if (args[i] === '--trace') trace = [Number(args[++i]), Number(args[++i])];
  else if (args[i] === "--watch") watch = new Set(args[++i].split(",").map((s) => parseInt(s, 16)));
  else if (args[i] === '--rows') rows = [Number(args[++i]), Number(args[++i])];
  else if (args[i] === '--rowpc') rowPc = parseInt(args[++i], 16);
}
let rowCount = 0;
/** Row mode: hook the end of each result row (8002b43c, a1 = row flags) instead of the TTY; trace row `rows[0]`. */
function rowHook(): void {
  rowCount++;
  let str = '';
  for (let a = cpu.gpr[4] & 0x1fffff, n = 0; n < 24 && a < psx.ram.length && psx.ram[a] >= 32 && psx.ram[a] < 127; a++, n++) str += String.fromCharCode(psx.ram[a]);
  console.log(`hit ${rowCount} f${frame} a0=${h(cpu.gpr[4])} "${str}" a1=${h(cpu.gpr[5])} v0=${h(cpu.gpr[2])} ra=${h(cpu.gpr[31])}`);
  if (rows && rowCount === rows[0] - 1) {
    startTrace(rows[1]);
    if (dump) for (let a = dump[0]; a < dump[1]; a += 4) console.log(`${h(a)}: ${h(rd32(a))}  ${dis(a, rd32(a))}`);
    psx.cpu.hookPc = cpuX.nextPc; // called from inside a hook: the current instruction runs without one
  }
}

const cpu = psx.cpu as unknown as {
  exception(code: number, instr: number): void;
  gpr: Uint32Array;
  curPc: number;
  curDelay: boolean;
  epc: number;
  cause: number;
  tar: number;
  badVaddr: number;
  pc: number;
};
const exc = cpu.exception.bind(cpu);
let tracing = 0;
let ttyHook: (() => void) | null = null;
const cpuX = psx.cpu as unknown as { nextPc: number };
/** Single-steps through hookPc for n instructions, printing each instruction and a few registers. */
function startTrace(n: number): void {
  tracing = n;
  ttyHook = psx.cpu.onHook;
  const savedPc = psx.cpu.hookPc;
  const step = () => {
    const pc = cpu.pc;
    if (pc === savedPc && ttyHook) ttyHook();
    if (tracing <= 0) {
      psx.cpu.onHook = ttyHook;
      psx.cpu.hookPc = savedPc;
      return;
    }
    tracing--;
    const i = rd32(pc);
    const g = cpu.gpr;
    if (pc === 0x8002b3e4 && g[5] === g[2]) {
      /* value matches */
    } else if (pc === 0x8002b1e8 && g[3] === g[22]) {
      /* path matches */
    } else if (!watch || watch.has(pc))
    console.log(
      `  f${frame} ${h(pc)}: ${dis(pc, i).padEnd(30)} v0=${h(g[2])} v1=${h(g[3])} a0=${h(g[4])} a1=${h(g[5])} t0=${h(g[8])} t1=${h(g[9])} t3=${h(g[11])} t4=${h(g[12])} t5=${h(g[13])} t6=${h(g[14])} k0=${h(g[26])} k1=${h(g[27])} ra=${h(g[31])} a2=${h(g[6])} s2=${h(g[18])} s3=${g[19]} s4=${g[20]} s5=${g[21]} s6=${g[22]} s7=${h(g[23])}`,
    );
    psx.cpu.hookPc = cpuX.nextPc;
  };
  psx.cpu.onHook = step;
  psx.cpu.hookPc = cpu.pc;
}
let count = 0;
let active = false;
cpu.exception = (code: number, instr: number) => {
  const raBefore = cpu.gpr[31];
  const delay = cpu.curDelay;
  exc(code, instr);
  if (tracing > 0) psx.cpu.hookPc = cpu.pc;
  if (!active || (code !== 4 && code !== 5)) return;
  if (count++ > 400) return;
  if (trace && count === trace[0]) startTrace(trace[1]);
  if (count === 1 && dump && !rows) for (let a = dump[0]; a < dump[1]; a += 4) console.log(`${h(a)}: ${h(rd32(a))}  ${dis(a, rd32(a))}`);
  const epc = cpu.epc;
  const bd = (cpu.cause >>> 31) & 1;
  const bt = (cpu.cause >>> 30) & 1;
  const bi = rd32(epc);
  const si = rd32(epc + 4);
  console.log(
    `#${count} code=${code} epc=${h(epc)} cause=${h(cpu.cause)} BD=${bd} BT=${bt} tar=${h(cpu.tar)} bad=${h(cpu.badVaddr)} ra=${h(raBefore)} delay=${delay}` +
      `\n     [epc] ${dis(epc, bi)}   ${bd ? `[slot] ${dis(epc + 4, si)}` : ''}` +
      `  t0=${h(cpu.gpr[8])} t1=${h(cpu.gpr[9])} t2=${h(cpu.gpr[10])} a0=${h(cpu.gpr[4])} v0=${h(cpu.gpr[2])}`,
  );
};

let frame = 0;
let started = -1;
let lastLine = '';
runExe(psx, exe, {
  maxFrames: 30000,
  silenceFrames: 0,
  onStart: () => (started = frame),
  onLine: (l) => {
    lastLine = l;
    console.log(`TTY f${frame}: ${l}`);
  },
  onFrame: (f) => {
    frame = f;
    if (started < 0) return false;
    const since = f - started;
    // menu settles after a few hundred frames; press START
    if (since === 400) psx.pads[0].buttons = 0x8;
    else if (since === 405) psx.pads[0].buttons = 0;
    if (since === 405) {
      active = true;
      if (trace && trace[0] === 0) startTrace(trace[1]);
      if (rows) {
        psx.cpu.onHook = rowHook;
        psx.cpu.hookPc = rowPc;
      }
    }
    if (rows) return rowCount >= rows[0] || f > 30000;
    return (dump ? count > 3 : !trace && count > 400) || f > 25000 || (trace !== null && tracing <= 0 && count > 0);
  },
});
void lastLine;
void trace;
console.log(`end frame ${frame} tracing=${tracing} count=${count}`);
