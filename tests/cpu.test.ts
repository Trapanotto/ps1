import { describe, it, expect, beforeEach, vi } from 'vitest';

// Deterministic GTE stand-in: counts commands, stores registers.
vi.mock('../src/core/gte', () => {
  class Gte {
    data = new Uint32Array(32);
    ctrl = new Uint32Array(32);
    commands: number[] = [];
    readData(r: number): number {
      return this.data[r];
    }
    writeData(r: number, v: number): void {
      this.data[r] = v;
    }
    readControl(r: number): number {
      return this.ctrl[r];
    }
    writeControl(r: number, v: number): void {
      this.ctrl[r] = v;
    }
    execute(cmd: number): number {
      this.commands.push(cmd);
      return 20;
    }
    reset(): void {
      this.data.fill(0);
      this.ctrl.fill(0);
      this.commands.length = 0;
    }
  }
  return { Gte };
});

import { Scheduler } from '../src/core/scheduler';
import { Interrupts } from '../src/core/irq';
import { Bus } from '../src/core/bus';
import { Cpu } from '../src/core/cpu/cpu';
import { Dma } from '../src/core/dma';
import type { MmioDevice } from '../src/core/types';

// ------------------------------------------------------------------ assembler
const R = (rs: number, rt: number, rd: number, sh: number, fn: number) =>
  ((rs << 21) | (rt << 16) | (rd << 11) | (sh << 6) | fn) >>> 0;
const I = (op: number, rs: number, rt: number, imm: number) =>
  ((op << 26) | (rs << 21) | (rt << 16) | (imm & 0xffff)) >>> 0;
const nop = 0;
const addiu = (rt: number, rs: number, imm: number) => I(9, rs, rt, imm);
const addi = (rt: number, rs: number, imm: number) => I(8, rs, rt, imm);
const ori = (rt: number, rs: number, imm: number) => I(0xd, rs, rt, imm);
const lui = (rt: number, imm: number) => I(0xf, 0, rt, imm);
const lw = (rt: number, off: number, base: number) => I(0x23, base, rt, off);
const lb = (rt: number, off: number, base: number) => I(0x20, base, rt, off);
const lwl = (rt: number, off: number, base: number) => I(0x22, base, rt, off);
const lwr = (rt: number, off: number, base: number) => I(0x26, base, rt, off);
const swl = (rt: number, off: number, base: number) => I(0x2a, base, rt, off);
const swr = (rt: number, off: number, base: number) => I(0x2e, base, rt, off);
const sw = (rt: number, off: number, base: number) => I(0x2b, base, rt, off);
const beq = (rs: number, rt: number, off: number) => I(4, rs, rt, off);
const bne = (rs: number, rt: number, off: number) => I(5, rs, rt, off);
const bgezal = (rs: number, off: number) => I(1, rs, 0x11, off);
const j = (target: number) => ((2 << 26) | ((target >>> 2) & 0x3ffffff)) >>> 0;
const jal = (target: number) => ((3 << 26) | ((target >>> 2) & 0x3ffffff)) >>> 0;
const jr = (rs: number) => R(rs, 0, 0, 0, 8);
const addu = (rd: number, rs: number, rt: number) => R(rs, rt, rd, 0, 0x21);
const add = (rd: number, rs: number, rt: number) => R(rs, rt, rd, 0, 0x20);
const sll = (rd: number, rt: number, sa: number) => R(0, rt, rd, sa, 0);
const sra = (rd: number, rt: number, sa: number) => R(0, rt, rd, sa, 3);
const mult = (rs: number, rt: number) => R(rs, rt, 0, 0, 0x18);
const multu = (rs: number, rt: number) => R(rs, rt, 0, 0, 0x19);
const div = (rs: number, rt: number) => R(rs, rt, 0, 0, 0x1a);
const divu = (rs: number, rt: number) => R(rs, rt, 0, 0, 0x1b);
const mflo = (rd: number) => R(0, 0, rd, 0, 0x12);
const mfhi = (rd: number) => R(0, 0, rd, 0, 0x10);
const syscall = 0x0000000c;
const mtc0 = (rt: number, rd: number) => ((0x10 << 26) | (4 << 21) | (rt << 16) | (rd << 11)) >>> 0;
const mfc0 = (rt: number, rd: number) => ((0x10 << 26) | (0 << 21) | (rt << 16) | (rd << 11)) >>> 0;
const mfc2 = (rt: number, rd: number) => ((0x12 << 26) | (0 << 21) | (rt << 16) | (rd << 11)) >>> 0;
const mtc2 = (rt: number, rd: number) => ((0x12 << 26) | (4 << 21) | (rt << 16) | (rd << 11)) >>> 0;
const cop2cmd = (cmd: number) => ((0x12 << 26) | (1 << 25) | (cmd & 0x1ffffff)) >>> 0;
const rfe = 0x42000010;
const self = beq(0, 0, -1); // b .

// ------------------------------------------------------------------ harness
class StubDevice implements MmioDevice {
  reads: Array<[number, number]> = [];
  writes: Array<[number, number, number]> = [];
  value = 0;
  read(addr: number, size: number): number {
    this.reads.push([addr, size]);
    return this.value;
  }
  write(addr: number, size: number, value: number): void {
    this.writes.push([addr, size, value]);
  }
}

interface Machine {
  sched: Scheduler;
  irq: Interrupts;
  ram: Uint8Array;
  bios: Uint8Array;
  bus: Bus;
  cpu: Cpu;
  devs: Record<string, StubDevice>;
  stopId: number;
}

function machine(): Machine {
  const sched = new Scheduler();
  const irq = new Interrupts();
  const ram = new Uint8Array(2 * 1024 * 1024);
  const bios = new Uint8Array(512 * 1024);
  const devs: Record<string, StubDevice> = {};
  for (const n of ['timers', 'gpu', 'cdrom', 'spu', 'mdec', 'sio', 'dma']) devs[n] = new StubDevice();
  const bus = new Bus(sched, {
    ram,
    bios,
    irq,
    timers: devs.timers,
    gpu: devs.gpu,
    cdrom: devs.cdrom,
    spu: devs.spu,
    mdec: devs.mdec,
    sio: devs.sio,
    dma: devs.dma,
  });
  const cpu = new Cpu(sched, bus, irq);
  const stopId = sched.register('stop', () => {});
  return { sched, irq, ram, bios, bus, cpu, devs, stopId };
}

const PROG = 0x80010000;

function load(m: Machine, addr: number, code: number[]): void {
  const dv = new DataView(m.ram.buffer);
  code.forEach((w, i) => dv.setUint32(((addr & 0x1fffff) + i * 4) >>> 0, w >>> 0, true));
}

function poke32(m: Machine, addr: number, v: number): void {
  new DataView(m.ram.buffer).setUint32(addr & 0x1fffff, v >>> 0, true);
}

function peek32(m: Machine, addr: number): number {
  return new DataView(m.ram.buffer).getUint32(addr & 0x1fffff, true);
}

/** Load program at PROG, start there in kernel mode with BEV=0, run `cycles`. */
function start(m: Machine, code: number[], at = PROG): void {
  load(m, at, code);
  m.cpu.sr = 0;
  m.cpu.setPc(at);
}

function runCycles(m: Machine, cycles: number): void {
  const end = m.sched.now + cycles;
  m.sched.scheduleAt(m.stopId, end);
  while (m.sched.now < end) {
    m.cpu.run();
    m.sched.dispatch();
  }
}

/** Run until pc reaches `stopPc`; returns cycles elapsed until then. */
function runUntil(m: Machine, stopPc: number, max = 100000): number {
  const t0 = m.sched.now;
  let t = -1;
  m.cpu.hookPc = stopPc >>> 0;
  m.cpu.onHook = () => {
    if (t < 0) t = m.sched.now;
    m.sched.next = m.sched.now; // stop after this instruction
  };
  m.sched.schedule(m.stopId, max);
  while (t < 0 && m.sched.now < t0 + max) {
    m.cpu.run();
    m.sched.dispatch();
  }
  m.cpu.hookPc = -1;
  m.cpu.onHook = null;
  m.sched.cancel(m.stopId);
  if (t < 0) throw new Error('stop pc not reached');
  return t - t0;
}

// ---------------------------------------------------------------------- tests
describe('Cpu basics', () => {
  let m: Machine;
  beforeEach(() => {
    m = machine();
  });

  it('resets to the BIOS entry with BEV set', () => {
    expect(m.cpu.pc).toBe(0xbfc00000);
    expect(m.cpu.sr & 0x400000).toBe(0x400000);
    expect(m.cpu.readCop0(15)).toBe(2);
  });

  it('executes ALU ops and branch delay slots', () => {
    start(m, [
      addiu(1, 0, 5),
      beq(0, 0, 2), // -> +3 words
      addiu(2, 0, 7), // delay slot executes
      addiu(3, 0, 9), // skipped
      addiu(4, 1, -6),
      lui(5, 0x1234),
      ori(5, 5, 0x5678),
      sra(6, 4, 4),
      sll(7, 1, 30),
      self,
      nop,
    ]);
    runCycles(m, 200);
    const g = m.cpu.gpr;
    expect(g[1]).toBe(5);
    expect(g[2]).toBe(7);
    expect(g[3]).toBe(0);
    expect(g[4]).toBe(0xffffffff);
    expect(g[5]).toBe(0x12345678);
    expect(g[6]).toBe(0xffffffff);
    expect(g[7]).toBe(0x40000000);
    expect(g[0]).toBe(0);
  });

  it('JAL links pc+8 and the delay slot runs; BGEZAL links even when not taken', () => {
    const sub = PROG + 0x100;
    start(m, [jal(sub), addiu(1, 0, 1), addiu(2, 0, 2), addiu(9, 0, -1), bgezal(9, 4), nop, self, nop]);
    load(m, sub, [jr(31), addiu(3, 0, 3)]);
    runCycles(m, 300);
    const g = m.cpu.gpr;
    expect(g[1]).toBe(1);
    expect(g[2]).toBe(2);
    expect(g[3]).toBe(3);
    expect(g[31]).toBe((PROG + 0x10 + 8) >>> 0); // last link from bgezal
  });

  it('a branch in the delay slot of a taken branch is relative to the first target (Amidog SLOT BR)', () => {
    // b1 at +0x00 -> +0x40; b2 in its slot (offset 4). b2's delay slot is the instruction at +0x40, and b2
    // continues at +0x40 + 4 + 16 = +0x54 (not +0x04 + 4 + 16 = +0x18).
    const code = new Array(32).fill(nop);
    code[0] = beq(0, 0, 15); // -> +0x40
    code[1] = beq(0, 0, 4);
    code[6] = addiu(2, 0, 0x18); // +0x18: target relative to b2 (wrong)
    code[7] = self;
    code[16] = addiu(1, 0, 1); // +0x40: b2's delay slot
    code[17] = addiu(3, 0, 0x44); // +0x44: never reached
    code[21] = addiu(2, 0, 0x54); // +0x54: target relative to the first target
    code[22] = self;
    start(m, code);
    runCycles(m, 300);
    const g = m.cpu.gpr;
    expect(g[1]).toBe(1);
    expect(g[2]).toBe(0x54);
    expect(g[3]).toBe(0);
  });

  it('a link in the delay slot of a taken branch is first target + 4; J takes its region from there', () => {
    const code = new Array(16).fill(nop);
    code[0] = beq(0, 0, 7); // -> +0x20
    code[1] = bgezal(0, 2); // taken: -> +0x20 + 4 + 8 = +0x2c, links +0x24
    code[8] = addiu(1, 0, 1); // +0x20: bgezal's delay slot
    code[9] = addiu(3, 0, 3); // +0x24: skipped
    code[11] = addiu(4, 0, 4); // +0x2c
    code[12] = self;
    start(m, code);
    runCycles(m, 300);
    expect(m.cpu.gpr[1]).toBe(1);
    expect(m.cpu.gpr[3]).toBe(0);
    expect(m.cpu.gpr[31]).toBe((PROG + 0x24) >>> 0);
    expect(m.cpu.gpr[4]).toBe(4);

    // JAL in the delay slot of a JR into another 256 MB region: region and link follow the JR target.
    const m2 = machine();
    const far = 0xa0001000; // KSEG1
    load(m2, far, [nop, self, nop]); // KSEG0 and KSEG1 share this RAM: the segment of pc tells them apart
    start(m2, [lui(4, 0xa000), ori(4, 4, 0x1000), jr(4), jal(0x80001000), nop]);
    runCycles(m2, 300);
    expect(m2.cpu.gpr[31]).toBe((far + 4) >>> 0);
    expect(m2.cpu.pc >>> 29).toBe(5);
  });

  it('implements the load delay slot', () => {
    poke32(m, 0x1000, 0xcafebabe);
    start(m, [
      addiu(5, 0, 1),
      lw(5, 0x1000, 0),
      addu(6, 5, 0), // sees old value
      addu(7, 5, 0), // sees loaded value
      self,
      nop,
    ]);
    runCycles(m, 200);
    expect(m.cpu.gpr[6]).toBe(1);
    expect(m.cpu.gpr[7]).toBe(0xcafebabe);
  });

  it('an ALU write in the load delay slot cancels the load', () => {
    poke32(m, 0x1000, 0xcafebabe);
    start(m, [lw(5, 0x1000, 0), addiu(5, 0, 3), addu(6, 5, 0), self, nop]);
    runCycles(m, 200);
    expect(m.cpu.gpr[5]).toBe(3);
    expect(m.cpu.gpr[6]).toBe(3);
  });

  it('back-to-back loads to the same register drop the first one', () => {
    poke32(m, 0x1000, 0x11111111);
    poke32(m, 0x1004, 0x22222222);
    start(m, [addiu(5, 0, 9), lw(5, 0x1000, 0), lw(5, 0x1004, 0), addu(6, 5, 0), addu(7, 5, 0), self, nop]);
    runCycles(m, 200);
    expect(m.cpu.gpr[6]).toBe(9);
    expect(m.cpu.gpr[7]).toBe(0x22222222);
  });

  it('LWL/LWR assemble an unaligned word, even back-to-back in the delay slot', () => {
    for (let i = 0; i < 8; i++) m.ram[0x2000 + i] = 0x10 + i;
    start(m, [lwr(1, 0x2001, 0), lwl(1, 0x2004, 0), nop, lwl(2, 0x2003, 0), lwr(2, 0x2000, 0), nop, self, nop]);
    runCycles(m, 200);
    expect(m.cpu.gpr[1]).toBe(0x14131211);
    expect(m.cpu.gpr[2]).toBe(0x13121110);
  });

  it('SWL/SWR store an unaligned word', () => {
    start(m, [lui(1, 0xaabb), ori(1, 1, 0xccdd), swr(1, 0x3001, 0), swl(1, 0x3004, 0), self, nop]);
    runCycles(m, 200);
    expect(peek32(m, 0x3000)).toBe(0xbbccdd00);
    expect(peek32(m, 0x3004)).toBe(0x000000aa);
  });

  it('LB sign-extends', () => {
    m.ram[0x2000] = 0x80;
    start(m, [lb(1, 0x2000, 0), nop, self, nop]);
    runCycles(m, 100);
    expect(m.cpu.gpr[1]).toBe(0xffffff80);
  });
});

describe('Exceptions', () => {
  let m: Machine;
  const handler = [
    mfc0(26, 13), // k0 = cause
    mfc0(27, 14), // k1 = epc
    nop,
    self,
    nop,
  ];
  beforeEach(() => {
    m = machine();
    load(m, 0x80000080, handler);
  });

  it('SYSCALL: EPC, cause code, SR stack and vector', () => {
    start(m, [addiu(1, 0, 1), syscall, addiu(2, 0, 2), self, nop]);
    m.cpu.sr = 0x0000000d; // KUo.. pattern: IEc=1, KUp=1, IEp=1? (bits 0,2,3)
    runCycles(m, 200);
    expect(m.cpu.gpr[2]).toBe(0);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(8);
    expect(m.cpu.gpr[27]).toBe(PROG + 4);
    expect(m.cpu.sr & 0x3f).toBe(0x34);
  });

  it('BEV selects the boot vector', () => {
    start(m, [syscall, nop]);
    m.cpu.sr = 0x400000;
    runUntil(m, 0xbfc00180);
    expect(m.cpu.pc).toBe(0xbfc00184 >>> 0);
  });

  it('exception in a branch delay slot sets BD/BT and EPC to the branch', () => {
    start(m, [j(PROG + 0x40), syscall, nop]);
    runCycles(m, 200);
    expect(m.cpu.gpr[27]).toBe(PROG);
    expect(m.cpu.gpr[26] >>> 30).toBe(3);
    expect(m.cpu.readCop0(6)).toBe(PROG + 0x40);
  });

  it('BD without BT for a not-taken branch', () => {
    start(m, [bne(0, 0, 4), syscall, nop]);
    runCycles(m, 200);
    expect(m.cpu.gpr[27]).toBe(PROG);
    expect(m.cpu.gpr[26] >>> 30).toBe(2);
  });

  it('ADD overflow traps without writing the destination', () => {
    start(m, [lui(1, 0x7fff), ori(1, 1, 0xffff), addiu(3, 0, 5), add(3, 1, 1), nop, self]);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(12);
    expect(m.cpu.gpr[3]).toBe(5);
    expect(m.cpu.gpr[27]).toBe(PROG + 12);
  });

  it('ADDI overflow traps', () => {
    start(m, [lui(1, 0x8000), addi(2, 1, -1), nop, self, nop]);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(12);
    expect(m.cpu.gpr[2]).toBe(0);
  });

  it('misaligned LW raises AdEL with BADVADDR', () => {
    start(m, [addiu(1, 0, 0x1002), lw(2, 0, 1), nop, self, nop]);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(4);
    expect(m.cpu.badVaddr).toBe(0x1002);
  });

  it('misaligned SW raises AdES', () => {
    start(m, [addiu(1, 0, 0x1001), sw(2, 0, 1), nop, self, nop]);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(5);
  });

  it('jump to a misaligned address raises AdEL at the target', () => {
    start(m, [lui(1, 0x8001), ori(1, 1, 0x0102), jr(1), nop, nop]);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(4);
    expect(m.cpu.gpr[27]).toBe(0x80010102);
    expect(m.cpu.badVaddr).toBe(0x80010102);
  });

  it('reserved instruction and coprocessor unusable', () => {
    start(m, [0xfc000000, nop, self, nop]);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(10);

    const m2 = machine();
    load(m2, 0x80000080, handler);
    start(m2, [mfc2(1, 0), nop, self, nop]);
    runCycles(m2, 200);
    expect((m2.cpu.gpr[26] >>> 2) & 0x1f).toBe(11);
    expect((m2.cpu.gpr[26] >>> 28) & 3).toBe(2);
  });

  it('bus error on unmapped physical memory raises DBE', () => {
    start(m, [lui(1, 0x8100), lw(2, 0, 1), nop, self, nop]);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(7);
  });

  it('scratchpad via KSEG1 is a bus error, via KSEG0 works', () => {
    start(m, [lui(1, 0x1f80), addiu(2, 0, 77), sw(2, 0x10, 1), lw(3, 0x10, 1), lui(4, 0xbf80), lw(5, 0, 4), nop, self]);
    runCycles(m, 300);
    expect(m.cpu.gpr[3]).toBe(77);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(7);
  });

  it('RFE pops the KU/IE stack', () => {
    start(m, [rfe, self, nop]);
    m.cpu.sr = 0x24; // KUo=1, IEp=1 (KUc stays 0 so the test keeps running in kernel mode)
    runCycles(m, 100);
    expect(m.cpu.sr & 0x3f).toBe(0x29);
  });
});

describe('Interrupts', () => {
  let m: Machine;
  beforeEach(() => {
    m = machine();
    load(m, 0x80000080, [mfc0(26, 13), mfc0(27, 14), nop, self, nop]);
  });

  it('takes an interrupt when SR.IEc, IM2 and the irq line are set; CAUSE bit 10 is live', () => {
    start(m, [addiu(1, 0, 1), addiu(2, 0, 2), addiu(3, 0, 3), self, nop]);
    m.cpu.sr = 0x401; // IM2 + IEc
    m.irq.write(0x1f801074, 4, 1);
    m.irq.raise(0);
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(0);
    expect(m.cpu.gpr[26] & 0x400).toBe(0x400);
    expect(m.cpu.gpr[27]).toBe(PROG);
    expect(m.cpu.gpr[1]).toBe(0);
    m.irq.write(0x1f801070, 4, 0);
    expect(m.cpu.readCop0(13) & 0x400).toBe(0);
  });

  it('no interrupt while masked', () => {
    start(m, [addiu(1, 0, 1), self, nop]);
    m.cpu.sr = 0x001; // IEc but IM2 clear
    m.irq.write(0x1f801074, 4, 1);
    m.irq.raise(0);
    runCycles(m, 100);
    expect(m.cpu.gpr[1]).toBe(1);
    expect(m.cpu.gpr[27]).toBe(0);
  });

  it('software interrupt via CAUSE bits 8-9', () => {
    start(m, [addiu(1, 0, 0x100), mtc0(1, 13), addiu(2, 0, 2), self, nop]);
    m.cpu.sr = 0x101;
    runCycles(m, 200);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(0);
    expect(m.cpu.gpr[27]).toBe(PROG + 8);
  });

  it('a pending GTE command still executes when the interrupt is taken (quirk)', () => {
    start(m, [cop2cmd(0x0180001), nop, self, nop]);
    m.cpu.sr = 0x40000401;
    m.irq.write(0x1f801074, 4, 1);
    m.irq.raise(0);
    runCycles(m, 200);
    const gte = m.cpu.gte as unknown as { commands: number[] };
    expect(m.cpu.gpr[27]).toBe(PROG);
    expect(gte.commands).toEqual([0x0180001]);
  });
});

describe('COP2 access', () => {
  it('MTC2/MFC2 with load delay, GTE command stall', () => {
    const m = machine();
    start(m, [addiu(1, 0, 42), mtc2(1, 9), mfc2(2, 9), addu(3, 2, 0), addu(4, 2, 0), cop2cmd(1), mfc2(5, 9), self, nop]);
    m.cpu.sr = 0x40000000;
    runCycles(m, 300);
    expect(m.cpu.gpr[3]).toBe(0);
    expect(m.cpu.gpr[4]).toBe(42);
  });

  it('GTE latency is charged on the next COP2 access', () => {
    const m = machine();
    start(m, [cop2cmd(1), mfc2(5, 9), self, nop]);
    m.cpu.sr = 0x40000000;
    const fast = runUntil(m, PROG + 8);
    const m2 = machine();
    start(m2, [cop2cmd(1), nop, self, nop]);
    m2.cpu.sr = 0x40000000;
    const noStall = runUntil(m2, PROG + 8);
    expect(fast - noStall).toBe(17); // command latency + 1 (a stalled access resumes one cycle after the GTE is done, see psxtest_gte TIMING)
  });
});

describe('Multiply / divide', () => {
  it('computes MULT/MULTU/DIV/DIVU results including edge cases', () => {
    const m = machine();
    start(m, [
      addiu(1, 0, -3),
      addiu(2, 0, 7),
      mult(1, 2),
      mflo(3),
      mfhi(4),
      multu(1, 2),
      mflo(5),
      mfhi(6),
      div(1, 2),
      mflo(7),
      mfhi(8),
      divu(2, 0),
      mflo(9),
      mfhi(10),
      lui(11, 0x8000),
      addiu(12, 0, -1),
      div(11, 12),
      mflo(13),
      mfhi(14),
      div(1, 0),
      mflo(15),
      self,
      nop,
    ]);
    runCycles(m, 2000);
    const g = m.cpu.gpr;
    expect(g[3]).toBe(0xffffffeb);
    expect(g[4]).toBe(0xffffffff);
    expect(g[5]).toBe(0xffffffeb); // 0xFFFFFFFD * 7 = 0x6_FFFFFFEB
    expect(g[6]).toBe(6);
    expect(g[7]).toBe(0); // -3 / 7
    expect(g[8]).toBe(0xfffffffd);
    expect(g[9]).toBe(0xffffffff);
    expect(g[10]).toBe(7);
    expect(g[13]).toBe(0x80000000);
    expect(g[14]).toBe(0);
    expect(g[15]).toBe(1); // negative / 0 -> 1
  });

  it('MFLO stalls until the result is ready; latency depends on rs', () => {
    const time = (rsHi: number) => {
      const m = machine();
      start(m, [lui(1, rsHi), addiu(2, 0, 3), mult(1, 2), mflo(3), self, nop]);
      return runUntil(m, PROG + 16);
    };
    const small = time(0);
    const large = time(0x4000);
    expect(large - small).toBe(7); // 13 vs 6 cycles

    const m = machine();
    start(m, [addiu(1, 0, 100), addiu(2, 0, 3), div(1, 2), mflo(3), self, nop]);
    const d = runUntil(m, PROG + 16);
    const m2 = machine();
    start(m2, [addiu(1, 0, 100), addiu(2, 0, 3), div(1, 2), nop, self, nop]);
    const d2 = runUntil(m2, PROG + 16);
    expect(d - d2).toBe(32); // 36 minus the 4-cycle mflo
  });
});

describe('Instruction cache and timing', () => {
  const loop = (base: number) => [
    addiu(1, 0, 50),
    addiu(1, 1, -1),
    bne(1, 0, -2),
    nop,
    self,
    nop,
  ];

  it('cached KSEG0 code runs much faster than uncached KSEG1 code', () => {
    const m = machine();
    m.bus.write32(0xfffe0130, 0x800);
    start(m, loop(PROG), PROG);
    const cached = runUntil(m, PROG + 16);

    const m2 = machine();
    m2.bus.write32(0xfffe0130, 0x800);
    start(m2, loop(0xa0010000), 0xa0010000);
    const uncached = runUntil(m2, 0xa0010000 + 16);
    expect(cached).toBeLessThan(uncached / 2);
    // 1 + 50*3 instructions; first pass misses one line (+2+4)
    expect(cached).toBe(151 + 6);
  });

  /** Cycles per iteration of a cached loop body: difference between 200 and 100 iterations. */
  const perIteration = (body: (n: number) => number[], stopIdx: number): number => {
    const t = [100, 200].map((n) => {
      const m = machine();
      m.bus.write32(0xfffe0130, 0x800);
      start(m, body(n), PROG);
      return runUntil(m, PROG + stopIdx * 4);
    });
    return (t[1] - t[0]) / 100;
  };
  const lhu = (rt: number, off: number, base: number) => I(0x25, base, rt, off);
  const sh = (rt: number, off: number, base: number) => I(0x29, base, rt, off);
  const andi = (rt: number, rs: number, imm: number) => I(0xc, rs, rt, imm);

  it('write buffer: a RAM load after a store waits for RAM (dma/chain-looping: 16 cycles per iteration)', () => {
    const body = (n: number) => [
      addiu(3, 0, 0),
      addiu(6, 0, n),
      lui(5, 0x8010),
      lw(4, 0, 5), // loop:
      nop,
      addu(4, 3, 4),
      addiu(3, 3, 1),
      sw(4, 0, 5),
      bne(3, 6, -6),
      nop,
      self,
      nop,
    ];
    expect(perIteration(body, 10)).toBe(16);
  });

  it('write buffer: an I/O load right after a store waits for the buffer (timers histogram loop: 19 cycles)', () => {
    // ps1-tests timers readTimerValues: lhu io, addiu, andi, sll, addu, lhu ram, andi, addiu, bne, sh
    const body = (n: number) => [
      addiu(3, 0, n),
      lui(5, 0x1f80),
      lui(15, 0x8010),
      lhu(2, 0x1120, 5), // loop:
      addiu(3, 3, -1),
      andi(2, 2, 0xffff),
      sll(2, 2, 1),
      addu(2, 15, 2),
      lhu(4, 0, 2),
      andi(3, 3, 0xffff),
      addiu(4, 4, 1),
      bne(3, 0, -9),
      sh(4, 0, 2),
      self,
      nop,
    ];
    expect(perIteration(body, 13)).toBe(19);
  });

  it('cache disabled in cache control means uncached fetches', () => {
    const m = machine();
    start(m, loop(PROG), PROG);
    const t = runUntil(m, PROG + 16);
    expect(t).toBe(151 * 4);
  });

  it('stale cache lines persist until invalidated through isolated stores', () => {
    const m = machine();
    m.bus.write32(0xfffe0130, 0x800);
    // Run a routine once so it is cached, patch RAM, run it again: old code runs.
    const sub = PROG + 0x200;
    load(m, sub, [jr(31), addiu(2, 0, 1)]);
    start(m, [jal(sub), nop, self, nop]);
    runCycles(m, 200);
    expect(m.cpu.gpr[2]).toBe(1);
    load(m, sub, [jr(31), addiu(2, 0, 2)]);
    m.cpu.setPc(PROG);
    runCycles(m, 200);
    expect(m.cpu.gpr[2]).toBe(1);
    // Invalidate: tag-test mode + isolate cache, store to the line.
    m.bus.write32(0xfffe0130, 0x804);
    load(m, PROG + 0x100, [
      lui(1, 0x0001),
      ori(1, 1, 0x0001), // SR = IsC (bit 16) | IEc
      mtc0(1, 12),
      lui(3, 0x8001),
      sw(0, 0x200, 3),
      mtc0(0, 12),
      nop,
      self,
      nop,
    ]);
    // Execute the invalidation from uncached space.
    m.cpu.setPc(0xa0010100);
    runCycles(m, 400);
    expect(peek32(m, sub + 4)).toBe(addiu(2, 0, 2)); // memory untouched by isolated store
    m.bus.write32(0xfffe0130, 0x800);
    m.cpu.setPc(PROG);
    runCycles(m, 200);
    expect(m.cpu.gpr[2]).toBe(2);
  });

  it('BIOS uncached fetch uses memory control timing', () => {
    const m = machine();
    // b . at reset vector
    new DataView(m.bios.buffer).setUint32(0, self, true);
    new DataView(m.bios.buffer).setUint32(4, nop, true);
    m.cpu.reset();
    const t0 = m.sched.now;
    runCycles(m, 1000);
    // 8-bit BIOS with 0x0013243F/0x31125: 24 extra cycles per word + 1 base
    expect(m.bus.regionCost[2 * 3 + 2]).toBe(24);
    expect((m.sched.now - t0) % 25).toBe(0);
  });
});

describe('Bus', () => {
  it('mirrors RAM through 8 MB and KSEG0/KSEG1/KUSEG', () => {
    const m = machine();
    m.bus.write32(0x80000100, 0x12345678);
    expect(m.bus.read32(0x00600100) >>> 0).toBe(0x12345678);
    expect(m.bus.read16(0xa0200102)).toBe(0x1234);
    expect(m.bus.read8(0x00000100)).toBe(0x78);
  });

  it('BIOS is read-only', () => {
    const m = machine();
    m.bios[0] = 0xaa;
    m.bus.write8(0xbfc00000, 0x55);
    expect(m.bus.read8(0xbfc00000)).toBe(0xaa);
    expect(m.bus.err).toBe(false);
  });

  it('dispatches I/O with full physical addresses and sizes', () => {
    const m = machine();
    m.bus.write16(0xbf801c00, 0xbeef);
    expect(m.devs.spu.writes[0]).toEqual([0x1f801c00, 2, 0xbeef]);
    m.bus.write32(0x1f801810, 0xe1000000);
    expect(m.devs.gpu.writes[0]).toEqual([0x1f801810, 4, 0xe1000000]);
    m.bus.read8(0x9f801801);
    expect(m.devs.cdrom.reads[0]).toEqual([0x1f801801, 1]);
    m.bus.read32(0x1f801104);
    expect(m.devs.timers.reads[0]).toEqual([0x1f801104, 4]);
    m.bus.read32(0x1f8010f0);
    expect(m.devs.dma.reads[0]).toEqual([0x1f8010f0, 4]);
    m.bus.write8(0x1f801040, 0x01);
    expect(m.devs.sio.writes[0]).toEqual([0x1f801040, 1, 1]);
    m.bus.write32(0x1f801824, 0x80000000);
    expect(m.devs.mdec.writes[0]).toEqual([0x1f801824, 4, 0x80000000]);
    // irq
    m.bus.write32(0x1f801074, 0x5);
    expect(m.irq.mask).toBe(5);
    expect(m.bus.read32(0x1f801074) >>> 0).toBe(5);
  });

  it('memory control, RAM_SIZE, expansion and POST', () => {
    const m = machine();
    expect(m.bus.read32(0x1f801010) >>> 0).toBe(0x0013243f);
    expect(m.bus.read32(0x1f801060) >>> 0).toBe(0xb88);
    expect(m.bus.read8(0x1f000000)).toBe(0xff);
    m.bus.write8(0x1f802041, 0x07);
    expect(m.bus.post).toBe(7);
    expect(m.bus.err).toBe(false);
    // SPU at the BIOS setting: 18/18/39 cycles total (ps1-tests cpu/access-time)
    expect([0, 1, 2].map((i) => m.bus.regionCost[3 * 3 + i] + 1)).toEqual([18, 18, 39]);
    // CD-ROM 8/14/26, EXP2 11/26/56, EXP3 6/6/10
    expect([0, 1, 2].map((i) => m.bus.regionCost[4 * 3 + i] + 1)).toEqual([8, 14, 26]);
    expect([0, 1, 2].map((i) => m.bus.regionCost[5 * 3 + i] + 1)).toEqual([11, 26, 56]);
    expect([0, 1, 2].map((i) => m.bus.regionCost[1 * 3 + i] + 1)).toEqual([6, 6, 10]);
    // Changing the SPU delay (dropping COM0) changes the sequential access time
    const before = m.bus.regionCost[3 * 3 + 2];
    m.bus.write32(0x1f801014, 0x200930e1);
    expect(m.bus.regionCost[3 * 3 + 2]).not.toBe(before);
  });

  it('external-bus reads wait for the recovery period (COM0 when delay bit 8 is set; cpu/access-time SPU)', () => {
    const m = machine();
    const cost = m.bus.regionCost[3 * 3 + 1]; // SPU halfword
    let t = m.sched.now;
    m.bus.read16(0x1f801c00);
    m.bus.read16(0x1f801c00);
    // BIOS SPU delay 0x200931E1 has bit 8 set; COM_DELAY 0x31125 -> COM0 = 5.
    expect(m.sched.now - t).toBe(2 * cost + 5);
    // Without bit 8 there is no recovery period.
    m.bus.write32(0x1f801014, 0x200930e1);
    const cost2 = m.bus.regionCost[3 * 3 + 1];
    m.sched.now += 100;
    t = m.sched.now;
    m.bus.read16(0x1f801c00);
    m.bus.read16(0x1f801c00);
    expect(m.sched.now - t).toBe(2 * cost2);
  });

  it('SIO1 MISC (1F80105C) reads C0C0h, writes are ignored (cpu/io-access-bitwidth)', () => {
    const m = machine();
    m.bus.write16(0x1f80105c, 0);
    expect(m.bus.read16(0x1f80105c)).toBe(0xc0c0);
    expect(m.bus.read32(0x1f80105c) & 0xffff).toBe(0xc0c0);
  });

  it('RAM data accesses drive the latch read back in the upper half of 16-bit I/O registers', () => {
    const m = machine();
    m.devs.timers.value = 0x5678;
    m.bus.write32(0x80000100, 0xabcd0000);
    expect(m.bus.read32(0x1f801100) >>> 0).toBe(0xabcd5678);
    poke32(m, 0x80000200, 0x12340000);
    m.bus.read32(0x80000200);
    expect(m.bus.read32(0x1f801100) >>> 0).toBe(0x12345678);
  });

  it('RAM read cost is charged to the scheduler', () => {
    const m = machine();
    const t = m.sched.now;
    m.bus.read32(0x80000000);
    expect(m.sched.now - t).toBeGreaterThan(0);
    const t2 = m.sched.now;
    m.bus.read32(0x1f800000);
    expect(m.sched.now - t2).toBe(0);
  });
});

describe('Coprocessors and I/O data path (ps1-tests cpu/cop, io-access-bitwidth, code-in-io)', () => {
  const handler = [mfc0(26, 13), mfc0(27, 14), nop, self, nop];
  const swc0 = (rt: number, off: number, base: number) => I(0x38, base, rt, off);
  const sb = (rt: number, off: number, base: number) => I(0x28, base, rt, off);

  it('unknown COP0 commands are ignored, SWC0 only traps when CU0 is clear', () => {
    const m = machine();
    load(m, 0x80000080, handler);
    start(m, [0x43e00000, addiu(2, 0, 1), self, nop]);
    m.cpu.sr = 0x10000000;
    runCycles(m, 200);
    expect(m.cpu.gpr[2]).toBe(1);

    const m2 = machine();
    load(m2, 0x80000080, handler);
    start(m2, [lui(1, 0x8002), swc0(1, 0, 1), addiu(2, 0, 1), self, nop]);
    m2.cpu.sr = 0x10000000;
    runCycles(m2, 200);
    expect(m2.cpu.gpr[2]).toBe(1);

    const m3 = machine();
    load(m3, 0x80000080, handler);
    start(m3, [lui(1, 0x8002), swc0(1, 0, 1), addiu(2, 0, 1), self, nop]);
    runCycles(m3, 200);
    expect(m3.cpu.gpr[2]).toBe(0);
    expect((m3.cpu.gpr[26] >>> 2) & 0x1f).toBe(11);
  });

  it('SB to a 32-bit I/O register writes the whole register', () => {
    const m = machine();
    start(m, [lui(1, 0x1f80), lui(2, 0x1234), ori(2, 2, 0x5678), sb(2, 0x1080, 1), sb(2, 0x1081, 1), self, nop]);
    runCycles(m, 200);
    expect(m.devs.dma.writes[0]).toEqual([0x1f801080, 4, 0x12345678]);
    expect(m.devs.dma.writes[1]).toEqual([0x1f801081, 1, 0x78]); // unaligned: byte enables kept
  });

  it('16/32-bit CD-ROM accesses repeat the byte access at the same address', () => {
    const m = machine();
    m.devs.cdrom.value = 0x18;
    expect(m.bus.read32(0x1f801800) >>> 0).toBe(0x18181818);
    expect(m.devs.cdrom.reads.every(([a, s]) => a === 0x1f801800 && s === 1)).toBe(true);
    m.bus.write16(0x1f801800, 0x5678);
    expect(m.devs.cdrom.writes).toEqual([
      [0x1f801800, 1, 0x78],
      [0x1f801800, 1, 0x56],
    ]);
  });

  it('LWL/LWR/SWL/SWR only access the bytes they use on I/O', () => {
    const m = machine();
    m.devs.spu.value = 0xabcd;
    // lwr at +2 reads the upper halfword only, swl at +1 writes the lower halfword only
    start(m, [lui(1, 0x1f80), lwr(2, 0x1daa, 1), swl(0, 0x1dad, 1), nop, self, nop]);
    runCycles(m, 200);
    expect(m.devs.spu.reads).toEqual([[0x1f801daa, 2]]);
    expect(m.devs.spu.writes).toEqual([[0x1f801dac, 2, 0]]);
    expect(m.cpu.gpr[2] & 0xffff).toBe(0xabcd);
  });

  it('upper half of a 32-bit IRQ/timer register read is the last bus value', () => {
    const m = machine();
    m.bus.write32(0x1f801074, 0x12345678);
    expect(m.irq.mask).toBe(0x678);
    expect(m.bus.read32(0x1f801074) >>> 0).toBe(0x12340678);
    expect(m.bus.read16(0x1f801074)).toBe(0x678);
  });

  it('I-cache refills of pc+4/pc+8 happen before a load data access (io-access-bitwidth T0_TARGET 0x3C045678)', () => {
    // lw at +8: pc+8 (+0x10) starts a new cache line, refilled from +0x10 to +0x1C before the timer read;
    // the last refilled word (lui $4,0xABCD = 0x3C04ABCD) is the latch the timer's upper half reads.
    const m = machine();
    m.devs.timers.value = 0x5678;
    m.bus.write32(0xfffe0130, 0x800);
    start(m, [lui(1, 0x1f80), nop, lw(2, 0x1100, 1), nop, nop, self, nop, lui(4, 0xabcd)]);
    runCycles(m, 200);
    expect(m.cpu.gpr[2] >>> 0).toBe(0x3c045678);
  });

  it('EXP3 bus keeper: intact right after the drive, high lane floats later, one read cycle floats it (io-access-bitwidth)', () => {
    const E3 = 0x1fa00000;
    const m = machine();
    // Immediately after a byte or halfword store the keeper is intact; a 32-bit read's upper half is its low
    // byte with the high lane floated.
    m.bus.write8(E3, 0x12345678);
    expect(m.bus.read32(E3) >>> 0).toBe(0xff785678);
    m.bus.write32(E3, 0x12345678);
    expect(m.bus.read32(E3) >>> 0).toBe(0xff341234);
    // After a pause the undriven high lane has floated: byte store -> all bits, halfword store -> all but D15.
    m.bus.write8(E3, 0x12345678);
    m.sched.now += 7;
    expect(m.bus.read16(E3)).toBe(0xff78);
    m.bus.write16(E3, 0x12345678);
    m.sched.now += 7;
    expect(m.bus.read16(E3)).toBe(0x7f78);
    // The low lane keeps its value.
    expect(m.bus.read8(E3)).toBe(0x78);
  });

  it('code runs from mapped I/O registers; I/O holes and the scratchpad give IBE', () => {
    const m = machine();
    load(m, 0x80000080, handler);
    m.devs.dma.value = 0; // nop
    m.bus.write32(0xfffe0130, 0x800); // I-cache on
    start(m, [lui(1, 0x1f80), ori(1, 1, 0x1084), jr(1), nop]);
    runCycles(m, 100);
    expect(m.devs.dma.reads.length).toBeGreaterThan(0);
    expect((m.cpu.gpr[26] >>> 2) & 0x1f).toBe(0); // no exception yet
    const m2 = machine();
    load(m2, 0x80000080, handler);
    start(m2, [lui(1, 0x1f80), ori(1, 1, 0x1078), jr(1), nop]);
    runCycles(m2, 200);
    expect((m2.cpu.gpr[26] >>> 2) & 0x1f).toBe(6);
  });
});

describe('Bus ownership during DMA', () => {
  /** Machine with the real DMA controller on the bus (GPU port accepts everything). */
  function dmaMachine() {
    const sched = new Scheduler();
    const irq = new Interrupts();
    const ram = new Uint8Array(2 * 1024 * 1024);
    const bios = new Uint8Array(512 * 1024);
    const devs: Record<string, StubDevice> = {};
    for (const n of ['timers', 'gpu', 'cdrom', 'spu', 'mdec', 'sio']) devs[n] = new StubDevice();
    const port = { dmaRead: () => 0, dmaWrite: () => {} };
    const dma = new Dma(sched, irq, ram, { gpu: port, cdrom: port, spu: port, mdec: port });
    dma.reset();
    const bus = new Bus(sched, { ram, bios, irq, ...devs, dma } as unknown as ConstructorParameters<typeof Bus>[1]);
    const cpu = new Cpu(sched, bus, irq);
    const stopId = sched.register('stop', () => {});
    const m: Machine = { sched, irq, ram, bios, bus, cpu, devs, stopId };
    m.bus.write32(0xfffe0130, 0x800);
    return { m, dma };
  }
  /** Linked list of n empty nodes at 0x100000. */
  function startList(m: Machine, n: number): void {
    for (let i = 0; i < n; i++) poke32(m, 0x100000 + i * 4, i === n - 1 ? 0x00ffffff : 0x100000 + (i + 1) * 4);
    m.bus.write32(0x1f8010f0, 0x07654321 | 0x800);
    m.bus.write32(0x1f8010a0, 0x100000);
    m.bus.write32(0x1f8010a8, 0x01000401);
  }
  const madr = (m: Machine): number => m.bus.read32(0x1f8010a0) >>> 0;

  const aluLoop = [addiu(1, 0, 200), addiu(1, 1, -1), bne(1, 0, -2), nop, self, nop];

  it('cached code keeps running at full speed while a list transfer owns the bus', () => {
    const quiet = dmaMachine();
    start(quiet.m, aluLoop);
    runUntil(quiet.m, PROG + 4); // warm the cache lines
    const ref = runUntil(quiet.m, PROG + 16);

    const busy = dmaMachine();
    start(busy.m, aluLoop);
    runUntil(busy.m, PROG + 4);
    const t0 = busy.m.sched.now;
    startList(busy.m, 3000);
    expect(busy.m.sched.now).toBe(t0); // the CHCR write does not halt the CPU
    expect(runUntil(busy.m, PROG + 16)).toBe(ref);
    expect(madr(busy.m)).toBeGreaterThan(0x100000); // ... and the list went on meanwhile
  });

  it('a RAM read waits for the release point of the list window', () => {
    const { m, dma } = dmaMachine();
    start(m, [lui(5, 0x8000), nop, lw(4, 0x40, 5), nop, self, nop]);
    runUntil(m, PROG + 16); // all lines cached
    m.cpu.setPc(PROG + 8); // the lw is next
    const t0 = m.sched.now;
    startList(m, 3000);
    const release = dma.holdUntil;
    expect(release).toBeCloseTo(t0 + 6.77, 6);
    const dt = runUntil(m, PROG + 12);
    // the load could not start before the window ended, then costs its 4 RAM clks
    expect(t0 + dt).toBeCloseTo(release + 4, 6);
  });

  it('a CPU doing nothing but bus accesses does not overtake the list', () => {
    const { m } = dmaMachine();
    // uncached loop: every instruction fetch is a bus access
    const at = 0xa0010000;
    start(m, [addiu(1, 0, 100), addiu(1, 1, -1), bne(1, 0, -2), nop, self, nop], at);
    startList(m, 3000);
    runUntil(m, at + 16, 1e6);
    // 3 fetches per iteration, at least 6 nodes per window between them
    const nodes = (madr(m) - 0x100000) / 4;
    expect(nodes).toBeGreaterThanOrEqual(6 * 300);
  });
});

describe('Exception details and hardware breakpoints (Amidog psxtest_cpx)', () => {
  const handler = [mfc0(26, 13), mfc0(27, 14), mfc0(25, 7), mfc0(24, 6), nop, self, nop];
  const lwc0 = (rt: number, off: number, base: number) => I(0x30, base, rt, off);
  const swc1 = (rt: number, off: number, base: number) => I(0x39, base, rt, off);
  const lh = (rt: number, off: number, base: number) => I(0x21, base, rt, off);
  const sh = (rt: number, off: number, base: number) => I(0x29, base, rt, off);
  let m: Machine;
  beforeEach(() => {
    m = machine();
    load(m, 0x80000080, handler);
    load(m, 0x80000040, [addiu(23, 0, 0x40), ...handler]); // debug vector: marks r23
  });
  const code = () => (m.cpu.gpr[26] >>> 2) & 0x1f;
  const ce = () => (m.cpu.gpr[26] >>> 28) & 3;

  it('CAUSE.CE holds opcode bits 26-27 for address errors (LW 3, SH 1), bus errors leave it 0', () => {
    start(m, [addiu(1, 0, 0x1002), lw(2, 0, 1), nop, self, nop]);
    runCycles(m, 200);
    expect(code()).toBe(4);
    expect(ce()).toBe(3);

    m = machine();
    load(m, 0x80000080, handler);
    start(m, [addiu(1, 0, 0x1001), sh(2, 0, 1), nop, self, nop]);
    runCycles(m, 200);
    expect(code()).toBe(5);
    expect(ce()).toBe(1);

    m = machine();
    load(m, 0x80000080, handler);
    start(m, [lui(1, 0x8100), lw(2, 0, 1), nop, self, nop]);
    runCycles(m, 200);
    expect(code()).toBe(7);
    expect(ce()).toBe(0);
  });

  it('exception in the delay slot of a not-taken branch sets TAR to branch + 8', () => {
    start(m, [bne(0, 0, 4), syscall, nop, self, nop]);
    m.cpu.tar = 0x12345678;
    runCycles(m, 200);
    expect(m.cpu.gpr[26] >>> 30).toBe(2); // BD, no BT
    expect(m.cpu.gpr[24]).toBe(PROG + 8);
  });

  it('an interrupt enabled by MTC0 SR is taken one instruction later', () => {
    start(m, [addiu(1, 0, 0x101), addiu(3, 0, 0x100), mtc0(3, 13), mtc0(1, 12), addiu(2, 0, 2), addiu(4, 0, 4), self, nop]);
    runCycles(m, 200);
    expect(code()).toBe(0);
    expect(m.cpu.gpr[2]).toBe(2); // the instruction after the MTC0 still runs
    expect(m.cpu.gpr[4]).toBe(0);
    expect(m.cpu.gpr[27]).toBe(PROG + 20);
  });

  it('LWC0/SWC1 with the coprocessor enabled do the word access: AdEL/AdES/DBE', () => {
    start(m, [addiu(1, 0, 0x1002), lwc0(2, 0, 1), nop, self, nop]);
    m.cpu.sr = 0x10000000;
    runCycles(m, 200);
    expect(code()).toBe(4);
    expect(m.cpu.badVaddr).toBe(0x1002);
    expect(ce()).toBe(0);

    m = machine();
    load(m, 0x80000080, handler);
    start(m, [addiu(1, 0, 0x1001), swc1(2, 0, 1), nop, self, nop]);
    m.cpu.sr = 0x20000000;
    runCycles(m, 200);
    expect(code()).toBe(5);
    expect(ce()).toBe(1);

    m = machine();
    load(m, 0x80000080, handler);
    start(m, [lui(1, 0x4000), lwc0(2, 0, 1), nop, self, nop]);
    m.cpu.sr = 0x10000000;
    runCycles(m, 200);
    expect(code()).toBe(7);
  });

  /** Arms a data breakpoint on BDA with mask BDAM and DCIC `dcic`, then runs `body`. */
  const dataBreak = (dcic: number, bda: number, bdam: number, body: number[]) => {
    start(m, body);
    m.cpu.writeCop0(5, bda);
    m.cpu.writeCop0(9, bdam);
    m.cpu.writeCop0(7, dcic);
    runCycles(m, 300);
  };

  it('data read breakpoint: BP exception at 80000040h with DCIC status 0Dh, before the bus access', () => {
    dataBreak(0xe6800000, 0x40001000, 0xffffffff, [lui(1, 0x4000), lw(2, 0x1000, 1), addiu(3, 0, 3), self, nop]);
    expect(m.cpu.gpr[23]).toBe(0x40);
    expect(code()).toBe(9);
    expect(ce()).toBe(0);
    expect(m.cpu.gpr[27]).toBe(PROG + 4);
    expect(m.cpu.gpr[25] & 0x3f).toBe(0x0d);
    expect(m.cpu.gpr[3]).toBe(0);
  });

  it('data breakpoint without DCIC bit 31 only sets the status bits; writes need DCIC bit 27', () => {
    dataBreak(0x2a800000, 0x80002000, 0xfffffff0, [lui(1, 0x8000), addiu(2, 0, 7), sw(2, 0x2004, 1), lw(3, 0x2004, 1), self, nop]);
    expect(m.cpu.gpr[23]).toBe(0);
    expect(peek32(m, 0x2004)).toBe(7);
    expect(m.cpu.dcic & 0x3f).toBe(0x15); // the load does not hit: reads are not enabled
  });

  it('a misaligned access raises AdEL even with a matching data breakpoint, which still sets the status', () => {
    dataBreak(0xe6800000, 0x80002000, 0xfffffff0, [lui(1, 0x8000), lh(2, 0x2001, 1), nop, self, nop]);
    expect(m.cpu.gpr[23]).toBe(0);
    expect(code()).toBe(4);
    expect(m.cpu.gpr[25] & 0x3f).toBe(0x0d);
  });

  it('DCIC bit 30 arms addresses below 80000000h, bit 29 the ones above', () => {
    // bit 29 only: a trap-enabled match at a KUSEG address neither traps nor sets the status
    dataBreak(0xa6800000, 0x00002000, 0xffffffff, [lw(2, 0x2000, 0), nop, self, nop]);
    expect(m.cpu.gpr[23]).toBe(0);
    expect(m.cpu.dcic & 0x3f).toBe(0);
    m = machine();
    load(m, 0x80000040, [addiu(23, 0, 0x40), ...handler]);
    dataBreak(0xc6800000, 0x00002000, 0xffffffff, [lw(2, 0x2000, 0), nop, self, nop]);
    expect(m.cpu.gpr[23]).toBe(0x40);
  });

  it('LWL compares the word address, LWR the byte address', () => {
    dataBreak(0xe6800000, 0x80002001, 0xffffffff, [lui(1, 0x8000), lwl(2, 0x2001, 1), lwr(3, 0x2001, 1), nop, self, nop]);
    expect(m.cpu.gpr[23]).toBe(0x40);
    expect(m.cpu.gpr[27]).toBe(PROG + 8); // the LWR
  });

  it('MFC0 of an unimplemented register (r0) is a reserved instruction', () => {
    start(m, [mfc0(2, 0), nop, self, nop]);
    runCycles(m, 200);
    expect(code()).toBe(10);
  });

  it('execution breakpoint: BP at 80000040h with DCIC status 03h, EPC = the instruction', () => {
    start(m, [addiu(1, 0, 1), addiu(2, 0, 2), addiu(3, 0, 3), self, nop]);
    m.cpu.writeCop0(3, PROG + 4);
    m.cpu.writeCop0(11, 0xffffffff);
    m.cpu.writeCop0(7, 0xe1800000);
    runCycles(m, 200);
    expect(m.cpu.gpr[23]).toBe(0x40);
    expect(code()).toBe(9);
    expect(m.cpu.gpr[27]).toBe(PROG + 4);
    expect(m.cpu.gpr[1]).toBe(1);
    expect(m.cpu.gpr[2]).toBe(0);
    expect(m.cpu.gpr[25] & 0x3f).toBe(0x03);
  });
});
