/**
 * Minimal MIPS R3000 disassembler for PS-X EXE files (debugging helper).
 *   npx vite-node tools/disasm.ts -- <file.exe> [startHex endHex]
 */
import { readFileSync } from 'node:fs';
import { parseExe } from '../src/core/exe';

const args = process.argv.slice(2).filter((a) => a !== '--');
const exe = parseExe(new Uint8Array(readFileSync(args[0])));
const base = exe.loadAddr >>> 0;
const dv = new DataView(exe.data.buffer, exe.data.byteOffset, exe.data.byteLength);
const start = args[1] ? parseInt(args[1], 16) >>> 0 : base;
const end = args[2] ? parseInt(args[2], 16) >>> 0 : base + exe.data.length;

const R = ['zero', 'at', 'v0', 'v1', 'a0', 'a1', 'a2', 'a3', 't0', 't1', 't2', 't3', 't4', 't5', 't6', 't7', 's0', 's1', 's2', 's3', 's4', 's5', 's6', 's7', 't8', 't9', 'k0', 'k1', 'gp', 'sp', 'fp', 'ra'];
const h = (n: number) => '0x' + (n >>> 0).toString(16);

function dis(pc: number, i: number): string {
  const op = i >>> 26;
  const rs = R[(i >>> 21) & 31];
  const rt = R[(i >>> 16) & 31];
  const rd = R[(i >>> 11) & 31];
  const sa = (i >>> 6) & 31;
  const imm = i & 0xffff;
  const simm = (i << 16) >> 16;
  const br = h(pc + 4 + (simm << 2));
  if (op === 0) {
    const f = i & 0x3f;
    const names: Record<number, string> = { 0: 'sll', 2: 'srl', 3: 'sra' };
    if (i === 0) return 'nop';
    if (f in names) return `${names[f]} ${rd}, ${rt}, ${sa}`;
    const n3: Record<number, string> = { 4: 'sllv', 6: 'srlv', 7: 'srav' };
    if (f in n3) return `${n3[f]} ${rd}, ${rt}, ${rs}`;
    if (f === 8) return `jr ${rs}`;
    if (f === 9) return `jalr ${rd}, ${rs}`;
    if (f === 12) return 'syscall';
    if (f === 13) return 'break';
    if (f === 16) return `mfhi ${rd}`;
    if (f === 17) return `mthi ${rs}`;
    if (f === 18) return `mflo ${rd}`;
    if (f === 19) return `mtlo ${rs}`;
    const md: Record<number, string> = { 24: 'mult', 25: 'multu', 26: 'div', 27: 'divu' };
    if (f in md) return `${md[f]} ${rs}, ${rt}`;
    const al: Record<number, string> = { 32: 'add', 33: 'addu', 34: 'sub', 35: 'subu', 36: 'and', 37: 'or', 38: 'xor', 39: 'nor', 42: 'slt', 43: 'sltu' };
    if (f in al) return `${al[f]} ${rd}, ${rs}, ${rt}`;
    return `special? ${h(i)}`;
  }
  if (op === 1) return `${['bltz', 'bgez'][(i >>> 16) & 1]}${((i >>> 16) & 0x1e) === 0x10 ? 'al' : ''} ${rs}, ${br}`;
  if (op === 2 || op === 3) return `${op === 2 ? 'j' : 'jal'} ${h(((pc + 4) & 0xf0000000) | ((i & 0x3ffffff) << 2))}`;
  const b: Record<number, string> = { 4: 'beq', 5: 'bne' };
  if (op in b) return `${b[op]} ${rs}, ${rt}, ${br}`;
  if (op === 6) return `blez ${rs}, ${br}`;
  if (op === 7) return `bgtz ${rs}, ${br}`;
  const im: Record<number, string> = { 8: 'addi', 9: 'addiu', 10: 'slti', 11: 'sltiu' };
  if (op in im) return `${im[op]} ${rt}, ${rs}, ${simm}`;
  const iu: Record<number, string> = { 12: 'andi', 13: 'ori', 14: 'xori' };
  if (op in iu) return `${iu[op]} ${rt}, ${rs}, ${h(imm)}`;
  if (op === 15) return `lui ${rt}, ${h(imm)}`;
  if (op >= 16 && op <= 19) {
    const c = op & 3;
    const sub = (i >>> 21) & 31;
    if (sub & 0x10) return `cop${c} ${h(i & 0x1ffffff)}`;
    const nm = ['mfc', '?', 'cfc', '?', 'mtc', '?', 'ctc'][sub] ?? '?';
    return `${nm}${c} ${rt}, $${(i >>> 11) & 31}`;
  }
  const ls: Record<number, string> = { 32: 'lb', 33: 'lh', 34: 'lwl', 35: 'lw', 36: 'lbu', 37: 'lhu', 38: 'lwr', 40: 'sb', 41: 'sh', 42: 'swl', 43: 'sw', 46: 'swr', 48: 'lwc0', 49: 'lwc1', 50: 'lwc2', 51: 'lwc3', 56: 'swc0', 57: 'swc1', 58: 'swc2', 59: 'swc3' };
  if (op in ls) return `${ls[op]} ${op >= 48 ? '$' + ((i >>> 16) & 31) : rt}, ${simm}(${rs})`;
  return `??? ${h(i)}`;
}

for (let pc = start; pc < end; pc += 4) {
  const i = dv.getUint32(pc - base, true);
  console.log(`${pc.toString(16)}: ${i.toString(16).padStart(8, '0')}  ${dis(pc, i)}`);
}
