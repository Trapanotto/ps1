/**
 * R3000A (LSI CW33300) interpreter with cycle timing.
 *
 * Pipeline model
 *  - `pc` is the address of the next instruction, `nextPc` the one after it.
 *    Branches write `nextPc`, which gives the architectural delay slot.
 *  - Load delay: a load (and MFC0/MFC2/CFC2) stores its result in the
 *    "next load" slot. After each instruction the previous pending load is
 *    committed, unless the instruction itself wrote the same register (the
 *    ALU result wins, the load is cancelled). Two consecutive loads to the same
 *    register drop the first one. LWL/LWR merge with the in-flight value.
 *  - Exceptions commit the pending load of the previous instruction and drop
 *    the faulting instruction's own effects.
 *
 * Timing model (sched.now is the only clock)
 *  - 1 cycle per instruction.
 *  - I-cache (4 KB, 256 lines x 4 words, per-word valid bits like the real
 *    tag/valid layout, enabled by cache control bit 11). Hit: no extra cost.
 *    Miss: the line is filled from the missing word to the end of the line
 *    (earlier words are invalidated), costing 2 + words extra cycles from RAM
 *    (Mednafen: 3 + 1 per word including the base cycle) or the region's word
 *    latency per word for other regions (approximation).
 *  - Uncached fetch (KSEG1 or cache disabled): RAM ~4 cycles total, other
 *    regions use the memory-control-derived word latency (see bus.ts).
 *  - Data access costs are added by the Bus.
 *  - MULT/MULTU: 6/9/13 cycles depending on rs magnitude, DIV/DIVU: 36
 *    cycles; MFHI/MFLO stall until the result is ready. Starting a new
 *    mult/div while one is running is not stalled (like DuckStation).
 *  - GTE commands run in parallel with the CPU: `gte.execute` returns the
 *    command latency, any following COP2 access or command stalls until the
 *    GTE is done (DuckStation's model). This is equivalent to adding the
 *    cycles to sched.now whenever the next GTE access comes sooner.
 *  - Coprocessors (ps1-tests cpu/cop): COP0 register moves work in kernel
 *    mode regardless of CU0, COP0 commands other than RFE are ignored,
 *    LWCn/SWCn raise CpU whenever CUn is clear (COP0 included) and are
 *    otherwise no-ops except for COP2.
 *  - Not modelled: write queue stalls, load-use interlocks beyond the access
 *    latency, hardware breakpoints (DCIC registers are storage only).
 */
import type { Scheduler } from '../scheduler';
import type { Interrupts } from '../irq';
import type { Bus } from '../bus';
import { Gte } from '../gte';

const EXC_INT = 0;
const EXC_ADEL = 4;
const EXC_ADES = 5;
const EXC_IBE = 6;
const EXC_DBE = 7;
const EXC_SYS = 8;
const EXC_BP = 9;
const EXC_RI = 10;
const EXC_CPU = 11;
const EXC_OV = 12;

/** Segment masks indexed by vaddr >>> 29 (KUSEG x4, KSEG0, KSEG1, KSEG2 x2). */
const SEG = new Int32Array([-1, -1, -1, -1, 0x1fffffff, 0x1fffffff, -1, -1]);

/** SR bits writable by MTC0 (CM/PE/TS and unused bits are read-only). */
const SR_WRITE_MASK = 0xf247ff3f;

const DIV_CYCLES = 36;

/** High 32 bits of the unsigned 64-bit product a*b (a, b unsigned 32-bit). */
function mulhu(a: number, b: number): number {
  const a0 = a & 0xffff;
  const a1 = a >>> 16;
  const b0 = b & 0xffff;
  const b1 = b >>> 16;
  const lo = a0 * b0;
  const m1 = a1 * b0;
  const m2 = a0 * b1;
  const carry = ((lo >>> 16) + (m1 & 0xffff) + (m2 & 0xffff)) >>> 16;
  return (a1 * b1 + (m1 >>> 16) + (m2 >>> 16) + carry) >>> 0;
}

/** MULT/MULTU result latency from the magnitude of rs (psx-spx). */
function multCycles(x: number): number {
  return x < 0x800 ? 6 : x < 0x100000 ? 9 : 13;
}

export class Cpu {
  readonly gpr = new Uint32Array(32);
  hi = 0;
  lo = 0;
  /** Address of the next instruction to execute. */
  pc = 0xbfc00000;
  /** Address of the instruction after `pc` (branch target once a branch executed). */
  nextPc = 0xbfc00004;

  /** PC at which `onHook` is called (-1 = none). */
  hookPc = -1;
  onHook: (() => void) | null = null;

  readonly gte = new Gte();

  // COP0
  sr = 0;
  cause = 0;
  epc = 0;
  badVaddr = 0;
  bpc = 0;
  bda = 0;
  tar = 0;
  dcic = 0;
  bdam = 0;
  bpcm = 0;

  /** I-cache: per-word tag (physical word address, -1 = invalid) and data. */
  readonly icacheTag = new Int32Array(1024);
  readonly icacheData = new Int32Array(1024);

  // Pipeline state
  private branchPending = false; // the instruction at pc is in a delay slot
  private branchTaken = false;
  private curPc = 0;
  private curDelay = false;
  private curTaken = false;
  private ldReg = 0; // pending load from the previous instruction (0 = none)
  private ldVal = 0;
  private nldReg = 0; // load issued by the current instruction
  private nldVal = 0;
  private muldivReady = 0;
  private gteReady = 0;

  private readonly sched: Scheduler;
  private readonly bus: Bus;
  private readonly irq: Interrupts;

  constructor(sched: Scheduler, bus: Bus, irq: Interrupts) {
    this.sched = sched;
    this.bus = bus;
    this.irq = irq;
    this.reset();
  }

  reset(): void {
    this.gpr.fill(0);
    this.hi = 0;
    this.lo = 0;
    this.sr = 0x00400000; // BEV=1, kernel mode, interrupts off
    this.cause = 0;
    this.epc = 0;
    this.badVaddr = 0;
    this.bpc = this.bda = this.tar = this.dcic = this.bdam = this.bpcm = 0;
    this.icacheTag.fill(-1);
    this.icacheData.fill(0);
    this.ldReg = this.ldVal = this.nldReg = this.nldVal = 0;
    this.muldivReady = 0;
    this.gteReady = 0;
    this.gte.reset();
    this.setPc(0xbfc00000);
  }

  /** Jump to `pc` immediately (no delay slot), cancelling any pending branch. */
  setPc(pc: number): void {
    this.pc = pc >>> 0;
    this.nextPc = (pc + 4) >>> 0;
    this.branchPending = false;
    this.branchTaken = false;
  }

  /** Execute instructions while sched.now < sched.next. */
  run(): void {
    const sched = this.sched;
    const bus = this.bus;
    const gpr = this.gpr;
    const tags = this.icacheTag;
    const data = this.icacheData;

    while (sched.now < sched.next) {
      // ---- interrupts (CAUSE bit 10 follows the interrupt controller line live)
      if ((this.sr & 1) !== 0 && ((this.cause & 0x300) | (this.irq.line ? 0x400 : 0)) & this.sr & 0x700) {
        this.interrupt();
        continue;
      }

      let pc = this.pc;
      if (pc === this.hookPc && this.onHook !== null) {
        this.onHook();
        if (this.pc !== pc) continue;
        pc = this.pc;
      }

      // ---- advance pipeline
      this.curPc = pc;
      this.curDelay = this.branchPending;
      this.curTaken = this.branchTaken;
      this.branchPending = false;
      this.branchTaken = false;
      this.pc = this.nextPc;
      this.nextPc = (this.nextPc + 4) >>> 0;

      // ---- fetch
      const seg = pc >>> 29;
      if ((pc & 3) !== 0 || (seg >= 4 && (this.sr & 2) !== 0)) {
        this.badVaddr = pc;
        this.exception(EXC_ADEL, 0);
        continue;
      }
      const phys = (pc & SEG[seg]) | 0;
      let instr: number;
      if (seg <= 4) {
        if ((bus.cacheCtrl & 0x800) !== 0) {
          const idx = (phys >>> 2) & 0x3ff;
          if (tags[idx] === phys) instr = data[idx];
          else instr = this.refill(phys >>> 0);
        } else {
          instr = bus.fetchWord(phys >>> 0);
          sched.now += bus.fetchCost(phys >>> 0);
        }
      } else {
        instr = bus.fetchWord(phys >>> 0);
        sched.now += bus.fetchCost(phys >>> 0);
      }
      if (bus.err) {
        bus.err = false;
        this.exception(EXC_IBE, 0);
        continue;
      }
      sched.now += 1;

      // ---- execute
      let wr = 0; // register written by this instruction (0 = none)
      let wv = 0;
      const rs = (instr >>> 21) & 31;
      const rt = (instr >>> 16) & 31;

      switch (instr >>> 26) {
        case 0x00: {
          const rd = (instr >>> 11) & 31;
          switch (instr & 0x3f) {
            case 0x00: // SLL
              wr = rd;
              wv = gpr[rt] << ((instr >>> 6) & 31);
              break;
            case 0x02: // SRL
              wr = rd;
              wv = gpr[rt] >>> ((instr >>> 6) & 31);
              break;
            case 0x03: // SRA
              wr = rd;
              wv = (gpr[rt] | 0) >> ((instr >>> 6) & 31);
              break;
            case 0x04: // SLLV
              wr = rd;
              wv = gpr[rt] << (gpr[rs] & 31);
              break;
            case 0x06: // SRLV
              wr = rd;
              wv = gpr[rt] >>> (gpr[rs] & 31);
              break;
            case 0x07: // SRAV
              wr = rd;
              wv = (gpr[rt] | 0) >> (gpr[rs] & 31);
              break;
            case 0x08: // JR
              this.nextPc = gpr[rs];
              this.branchPending = true;
              this.branchTaken = true;
              break;
            case 0x09: // JALR
              this.nextPc = gpr[rs];
              this.branchPending = true;
              this.branchTaken = true;
              wr = rd;
              wv = pc + 8;
              break;
            case 0x0c: // SYSCALL
              this.exception(EXC_SYS, 0);
              continue;
            case 0x0d: // BREAK
              this.exception(EXC_BP, 0);
              continue;
            case 0x10: // MFHI
              if (sched.now < this.muldivReady) sched.now = this.muldivReady;
              wr = rd;
              wv = this.hi;
              break;
            case 0x11: // MTHI
              this.hi = gpr[rs];
              break;
            case 0x12: // MFLO
              if (sched.now < this.muldivReady) sched.now = this.muldivReady;
              wr = rd;
              wv = this.lo;
              break;
            case 0x13: // MTLO
              this.lo = gpr[rs];
              break;
            case 0x18: {
              // MULT
              const a = gpr[rs] | 0;
              const b = gpr[rt] | 0;
              this.lo = Math.imul(a, b) >>> 0;
              this.hi = (mulhu(a >>> 0, b >>> 0) - (a < 0 ? b : 0) - (b < 0 ? a : 0)) >>> 0;
              this.muldivReady = sched.now + multCycles((a ^ (a >> 31)) >>> 0);
              break;
            }
            case 0x19: {
              // MULTU
              const a = gpr[rs];
              const b = gpr[rt];
              this.lo = Math.imul(a, b) >>> 0;
              this.hi = mulhu(a, b);
              this.muldivReady = sched.now + multCycles(a);
              break;
            }
            case 0x1a: {
              // DIV
              const n = gpr[rs] | 0;
              const d = gpr[rt] | 0;
              if (d === 0) {
                this.hi = n >>> 0;
                this.lo = n >= 0 ? 0xffffffff : 1;
              } else if (n === -0x80000000 && d === -1) {
                this.hi = 0;
                this.lo = 0x80000000;
              } else {
                this.lo = ((n / d) | 0) >>> 0;
                this.hi = (n % d) >>> 0;
              }
              this.muldivReady = sched.now + DIV_CYCLES;
              break;
            }
            case 0x1b: {
              // DIVU
              const n = gpr[rs];
              const d = gpr[rt];
              if (d === 0) {
                this.hi = n;
                this.lo = 0xffffffff;
              } else {
                this.lo = Math.floor(n / d) >>> 0;
                this.hi = n % d >>> 0;
              }
              this.muldivReady = sched.now + DIV_CYCLES;
              break;
            }
            case 0x20: {
              // ADD
              const a = gpr[rs] | 0;
              const b = gpr[rt] | 0;
              const r = (a + b) | 0;
              if (((a ^ r) & (b ^ r)) < 0) {
                this.exception(EXC_OV, 0);
                continue;
              }
              wr = rd;
              wv = r;
              break;
            }
            case 0x21: // ADDU
              wr = rd;
              wv = gpr[rs] + gpr[rt];
              break;
            case 0x22: {
              // SUB
              const a = gpr[rs] | 0;
              const b = gpr[rt] | 0;
              const r = (a - b) | 0;
              if (((a ^ b) & (a ^ r)) < 0) {
                this.exception(EXC_OV, 0);
                continue;
              }
              wr = rd;
              wv = r;
              break;
            }
            case 0x23: // SUBU
              wr = rd;
              wv = gpr[rs] - gpr[rt];
              break;
            case 0x24: // AND
              wr = rd;
              wv = gpr[rs] & gpr[rt];
              break;
            case 0x25: // OR
              wr = rd;
              wv = gpr[rs] | gpr[rt];
              break;
            case 0x26: // XOR
              wr = rd;
              wv = gpr[rs] ^ gpr[rt];
              break;
            case 0x27: // NOR
              wr = rd;
              wv = ~(gpr[rs] | gpr[rt]);
              break;
            case 0x2a: // SLT
              wr = rd;
              wv = (gpr[rs] | 0) < (gpr[rt] | 0) ? 1 : 0;
              break;
            case 0x2b: // SLTU
              wr = rd;
              wv = gpr[rs] < gpr[rt] ? 1 : 0;
              break;
            default:
              this.exception(EXC_RI, 0);
              continue;
          }
          break;
        }

        case 0x01: {
          // REGIMM: BLTZ/BGEZ/BLTZAL/BGEZAL. Only bit 0 of rt selects the
          // condition and link happens when rt[4:1] == 8 (CW33300 decoding).
          const v = gpr[rs] | 0;
          const taken = (rt & 1) !== 0 ? v >= 0 : v < 0;
          if ((rt & 0x1e) === 0x10) {
            wr = 31;
            wv = pc + 8;
          }
          this.branchPending = true;
          if (taken) {
            this.nextPc = (pc + 4 + (((instr << 16) >> 16) << 2)) >>> 0;
            this.branchTaken = true;
          }
          break;
        }
        case 0x02: // J
          this.nextPc = (((pc + 4) & 0xf0000000) | ((instr & 0x3ffffff) << 2)) >>> 0;
          this.branchPending = true;
          this.branchTaken = true;
          break;
        case 0x03: // JAL
          this.nextPc = (((pc + 4) & 0xf0000000) | ((instr & 0x3ffffff) << 2)) >>> 0;
          this.branchPending = true;
          this.branchTaken = true;
          wr = 31;
          wv = pc + 8;
          break;
        case 0x04: // BEQ
          this.branchPending = true;
          if (gpr[rs] === gpr[rt]) {
            this.nextPc = (pc + 4 + (((instr << 16) >> 16) << 2)) >>> 0;
            this.branchTaken = true;
          }
          break;
        case 0x05: // BNE
          this.branchPending = true;
          if (gpr[rs] !== gpr[rt]) {
            this.nextPc = (pc + 4 + (((instr << 16) >> 16) << 2)) >>> 0;
            this.branchTaken = true;
          }
          break;
        case 0x06: // BLEZ
          this.branchPending = true;
          if ((gpr[rs] | 0) <= 0) {
            this.nextPc = (pc + 4 + (((instr << 16) >> 16) << 2)) >>> 0;
            this.branchTaken = true;
          }
          break;
        case 0x07: // BGTZ
          this.branchPending = true;
          if ((gpr[rs] | 0) > 0) {
            this.nextPc = (pc + 4 + (((instr << 16) >> 16) << 2)) >>> 0;
            this.branchTaken = true;
          }
          break;
        case 0x08: {
          // ADDI
          const a = gpr[rs] | 0;
          const b = (instr << 16) >> 16;
          const r = (a + b) | 0;
          if (((a ^ r) & (b ^ r)) < 0) {
            this.exception(EXC_OV, 0);
            continue;
          }
          wr = rt;
          wv = r;
          break;
        }
        case 0x09: // ADDIU
          wr = rt;
          wv = gpr[rs] + ((instr << 16) >> 16);
          break;
        case 0x0a: // SLTI
          wr = rt;
          wv = (gpr[rs] | 0) < (instr << 16) >> 16 ? 1 : 0;
          break;
        case 0x0b: // SLTIU
          wr = rt;
          wv = gpr[rs] < ((instr << 16) >> 16) >>> 0 ? 1 : 0;
          break;
        case 0x0c: // ANDI
          wr = rt;
          wv = gpr[rs] & instr & 0xffff;
          break;
        case 0x0d: // ORI
          wr = rt;
          wv = gpr[rs] | (instr & 0xffff);
          break;
        case 0x0e: // XORI
          wr = rt;
          wv = gpr[rs] ^ (instr & 0xffff);
          break;
        case 0x0f: // LUI
          wr = rt;
          wv = instr << 16;
          break;

        case 0x10: {
          // COP0
          if ((this.sr & 0x10000002) === 2) {
            this.exception(EXC_CPU, 0);
            continue;
          }
          if (rs === 0) {
            // MFC0 (load delay)
            this.delayedLoad(rt, this.readCop0((instr >>> 11) & 31));
          } else if (rs === 4) {
            // MTC0
            this.writeCop0((instr >>> 11) & 31, gpr[rt]);
          } else if (rs >= 0x10) {
            // COP0 command: RFE; anything else (TLB ops, no TLB here) does nothing.
            if ((instr & 0x3f) === 0x10) this.sr = ((this.sr & ~0xf) | ((this.sr >>> 2) & 0xf)) >>> 0;
          } else {
            this.exception(EXC_RI, 0);
            continue;
          }
          break;
        }
        case 0x11: // COP1 (not present)
        case 0x13: // COP3 (not present)
          if ((this.sr & (1 << (28 + ((instr >>> 26) & 3)))) === 0) {
            this.exception(EXC_CPU, (instr >>> 26) & 3);
            continue;
          }
          break;
        case 0x12: {
          // COP2 (GTE)
          if ((this.sr & 0x40000000) === 0) {
            this.exception(EXC_CPU, 2);
            continue;
          }
          if (sched.now < this.gteReady) sched.now = this.gteReady;
          if ((instr & 0x02000000) !== 0) {
            this.gteReady = sched.now + this.gte.execute(instr & 0x1ffffff);
          } else if (rs === 0) {
            this.delayedLoad(rt, this.gte.readData((instr >>> 11) & 31));
          } else if (rs === 2) {
            this.delayedLoad(rt, this.gte.readControl((instr >>> 11) & 31));
          } else if (rs === 4) {
            this.gte.writeData((instr >>> 11) & 31, gpr[rt]);
          } else if (rs === 6) {
            this.gte.writeControl((instr >>> 11) & 31, gpr[rt]);
          } else {
            this.exception(EXC_RI, 0);
            continue;
          }
          break;
        }

        // ------------------------------------------------------------ loads
        case 0x20: {
          // LB
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if (addr > 0x7fffffff && (this.sr & 2) !== 0) {
            this.badVaddr = addr;
            this.exception(EXC_ADEL, 0);
            continue;
          }
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          const v = bus.read8(addr);
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          this.delayedLoad(rt, (v << 24) >> 24);
          break;
        }
        case 0x21: {
          // LH
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if ((addr & 1) !== 0 || (addr > 0x7fffffff && (this.sr & 2) !== 0)) {
            this.badVaddr = addr;
            this.exception(EXC_ADEL, 0);
            continue;
          }
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          const v = bus.read16(addr);
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          this.delayedLoad(rt, (v << 16) >> 16);
          break;
        }
        case 0x22: // LWL
        case 0x26: {
          // LWR
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if (addr > 0x7fffffff && (this.sr & 2) !== 0) {
            this.badVaddr = addr;
            this.exception(EXC_ADEL, 0);
            continue;
          }
          // Only the bytes that are merged are accessed (matters for I/O timing/side effects).
          const k = addr & 3;
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          const m = (instr >>> 26) === 0x22 ? bus.readPartial((addr & ~3) >>> 0, 0, k + 1) : bus.readPartial((addr & ~3) >>> 0, k, 4 - k);
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          // Merge with the value in flight from a previous load to the same register.
          const cur = rt === this.ldReg ? this.ldVal : gpr[rt];
          const sh = (addr & 3) << 3;
          const v =
            (instr >>> 26) === 0x22
              ? (cur & (0x00ffffff >>> sh)) | (m << (24 - sh))
              : (cur & (0xffffff00 << (24 - sh))) | (m >>> sh);
          this.delayedLoad(rt, v);
          break;
        }
        case 0x23: {
          // LW
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if ((addr & 3) !== 0 || (addr > 0x7fffffff && (this.sr & 2) !== 0)) {
            this.badVaddr = addr;
            this.exception(EXC_ADEL, 0);
            continue;
          }
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          const v = bus.read32(addr);
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          if (rt !== 0) {
            if (rt === this.ldReg) this.ldReg = 0;
            this.nldReg = rt;
            this.nldVal = v;
          }
          break;
        }
        case 0x24: {
          // LBU
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if (addr > 0x7fffffff && (this.sr & 2) !== 0) {
            this.badVaddr = addr;
            this.exception(EXC_ADEL, 0);
            continue;
          }
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          const v = bus.read8(addr);
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          this.delayedLoad(rt, v);
          break;
        }
        case 0x25: {
          // LHU
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if ((addr & 1) !== 0 || (addr > 0x7fffffff && (this.sr & 2) !== 0)) {
            this.badVaddr = addr;
            this.exception(EXC_ADEL, 0);
            continue;
          }
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          const v = bus.read16(addr);
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          this.delayedLoad(rt, v);
          break;
        }

        // ----------------------------------------------------------- stores
        case 0x28: {
          // SB
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if (addr > 0x7fffffff && (this.sr & 2) !== 0) {
            this.badVaddr = addr;
            this.exception(EXC_ADES, 0);
            continue;
          }
          if ((this.sr & 0x10000) !== 0) this.isolatedStore(addr, gpr[rt]);
          else {
            if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
            bus.write8(addr, gpr[rt]); // whole register on the data bus
            if (bus.err) {
              bus.err = false;
              this.exception(EXC_DBE, 0);
              continue;
            }
          }
          break;
        }
        case 0x29: {
          // SH
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if ((addr & 1) !== 0 || (addr > 0x7fffffff && (this.sr & 2) !== 0)) {
            this.badVaddr = addr;
            this.exception(EXC_ADES, 0);
            continue;
          }
          if ((this.sr & 0x10000) !== 0) this.isolatedStore(addr, gpr[rt]);
          else {
            if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
            bus.write16(addr, gpr[rt]);
            if (bus.err) {
              bus.err = false;
              this.exception(EXC_DBE, 0);
              continue;
            }
          }
          break;
        }
        case 0x2a: // SWL
        case 0x2e: {
          // SWR
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if (addr > 0x7fffffff && (this.sr & 2) !== 0) {
            this.badVaddr = addr;
            this.exception(EXC_ADES, 0);
            continue;
          }
          const aligned = (addr & ~3) >>> 0;
          const r = gpr[rt];
          if ((this.sr & 0x10000) !== 0) {
            this.isolatedStore(aligned, r);
            break;
          }
          // Byte-enable write: only the selected bytes are written.
          const k = addr & 3;
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          if ((instr >>> 26) === 0x2a) bus.writePartial(aligned, 0, k + 1, r >>> ((3 - k) << 3));
          else bus.writePartial(aligned, k, 4 - k, r << (k << 3));
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          break;
        }
        case 0x2b: {
          // SW
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if ((addr & 3) !== 0 || (addr > 0x7fffffff && (this.sr & 2) !== 0)) {
            this.badVaddr = addr;
            this.exception(EXC_ADES, 0);
            continue;
          }
          if ((this.sr & 0x10000) !== 0) this.isolatedStore(addr, gpr[rt]);
          else {
            if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
            bus.write32(addr, gpr[rt]);
            if (bus.err) {
              bus.err = false;
              this.exception(EXC_DBE, 0);
              continue;
            }
          }
          break;
        }

        // ------------------------------------------- coprocessor load/store
        case 0x32: {
          // LWC2
          if ((this.sr & 0x40000000) === 0) {
            this.exception(EXC_CPU, 2);
            continue;
          }
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if ((addr & 3) !== 0 || (addr > 0x7fffffff && (this.sr & 2) !== 0)) {
            this.badVaddr = addr;
            this.exception(EXC_ADEL, 0);
            continue;
          }
          if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
          const v = bus.read32(addr);
          if (bus.err) {
            bus.err = false;
            this.exception(EXC_DBE, 0);
            continue;
          }
          if (sched.now < this.gteReady) sched.now = this.gteReady;
          this.gte.writeData(rt, v >>> 0);
          break;
        }
        case 0x3a: {
          // SWC2
          if ((this.sr & 0x40000000) === 0) {
            this.exception(EXC_CPU, 2);
            continue;
          }
          const addr = (gpr[rs] + ((instr << 16) >> 16)) >>> 0;
          if ((addr & 3) !== 0 || (addr > 0x7fffffff && (this.sr & 2) !== 0)) {
            this.badVaddr = addr;
            this.exception(EXC_ADES, 0);
            continue;
          }
          if (sched.now < this.gteReady) sched.now = this.gteReady;
          const v = this.gte.readData(rt);
          if ((this.sr & 0x10000) !== 0) this.isolatedStore(addr, v);
          else {
            if ((bus.cacheCtrl & 0x800) !== 0) this.fetchAhead();
            bus.write32(addr, v);
            if (bus.err) {
              bus.err = false;
              this.exception(EXC_DBE, 0);
              continue;
            }
          }
          break;
        }
        case 0x30: // LWC0
        case 0x31: // LWC1
        case 0x33: // LWC3
        case 0x38: // SWC0
        case 0x39: // SWC1
        case 0x3b: {
          // SWC3: no such coprocessor data path; unusable unless enabled (even
          // COP0 in kernel mode), else ignored.
          const n = (instr >>> 26) & 3;
          if ((this.sr & (1 << (28 + n))) === 0) {
            this.exception(EXC_CPU, n);
            continue;
          }
          break;
        }

        default:
          this.exception(EXC_RI, 0);
          continue;
      }

      // ---- write back: commit the previous load unless overwritten, then the ALU result
      const lr = this.ldReg;
      if (lr !== 0 && lr !== wr) gpr[lr] = this.ldVal;
      if (wr !== 0) gpr[wr] = wv;
      this.ldReg = this.nldReg;
      this.ldVal = this.nldVal;
      this.nldReg = 0;
    }
  }

  /** Issue a load-delayed register write (loads, MFC0, MFC2, CFC2). */
  private delayedLoad(reg: number, value: number): void {
    if (reg === 0) return;
    if (reg === this.ldReg) this.ldReg = 0; // back-to-back loads: the first one is lost
    this.nldReg = reg;
    this.nldVal = value >>> 0;
  }

  /**
   * I-cache misses of the next two instructions (IF stage) are serviced before a load's or store's data access
   * (MEM stage): the access reaches the device after the refill, and an undriven bus half reads the refill's last
   * word (ps1-tests cpu/io-access-bitwidth: T0_TARGET 0x3c045678 after a refill at lw+8, I_MASK keeps 0x1234
   * when the refill comes before the sw). Uncached fetches are not reordered.
   */
  private fetchAhead(): void {
    const tags = this.icacheTag;
    let p = this.pc;
    for (let i = 0; i < 2; i++, p = this.nextPc) {
      const seg = p >>> 29;
      if (seg > 4 || (p & 3) !== 0 || (seg === 4 && (this.sr & 2) !== 0)) return;
      const phys = (p & SEG[seg]) | 0;
      if (tags[(phys >>> 2) & 0x3ff] !== phys) {
        this.refill(phys >>> 0);
        if (this.bus.err) {
          // The fetch itself raises the bus error when it is reached.
          this.bus.err = false;
          return;
        }
      }
    }
  }

  /** Fill an I-cache line starting at the missing word; returns the instruction. */
  private refill(phys: number): number {
    const tags = this.icacheTag;
    const data = this.icacheData;
    const bus = this.bus;
    const line = (phys >>> 2) & 0x3fc;
    const w = (phys >>> 2) & 3;
    const base = (phys & ~0xf) >>> 0;
    for (let i = 0; i < w; i++) tags[line + i] = -1;
    for (let i = w; i < 4; i++) {
      const a = (base + (i << 2)) >>> 0;
      // Each word of the refill is its own bus request: during a DMA every word waits for a
      // release point (with one request per burst the SCPH-1001 shell overtakes its own GPU
      // list and hangs with "GPU timeout").
      data[line + i] = bus.fetchWord(a);
      tags[line + i] = a | 0;
    }
    if (bus.err) {
      for (let i = 0; i < 4; i++) tags[line + i] = -1;
      return 0;
    }
    const n = 4 - w;
    this.sched.now += phys < 0x00800000 ? 2 + n : bus.fetchCost(phys) * n;
    bus.accEnd = this.sched.now;
    return data[line + w];
  }

  /**
   * Store with SR.IsC set: goes to the I-cache, not memory (Mednafen's model).
   * Cache control bit 2 (tag test) set: invalidates the line; otherwise the word
   * is written into the cache data (when bit 0 is clear).
   */
  private isolatedStore(addr: number, value: number): void {
    const cc = this.bus.cacheCtrl;
    if ((cc & 0x800) === 0) return;
    const idx = (addr >>> 2) & 0x3ff;
    if ((cc & 4) !== 0) {
      const line = idx & 0x3fc;
      this.icacheTag[line] = -1;
      this.icacheTag[line + 1] = -1;
      this.icacheTag[line + 2] = -1;
      this.icacheTag[line + 3] = -1;
    } else if ((cc & 1) === 0) {
      this.icacheData[idx] = value | 0;
    }
  }

  private interrupt(): void {
    const pc = this.pc;
    // Hardware quirk: a GTE command already in the pipeline executes even though
    // the interrupt is taken with EPC pointing at it (the BIOS handler skips it).
    if ((this.sr & 0x40000000) !== 0) {
      const instr = this.bus.peek32(pc);
      if (instr >>> 25 === 0x25) {
        const sched = this.sched;
        if (sched.now < this.gteReady) sched.now = this.gteReady;
        this.gteReady = sched.now + this.gte.execute(instr & 0x1ffffff);
      }
    }
    this.curPc = pc;
    this.curDelay = this.branchPending;
    this.curTaken = this.branchTaken;
    const target = this.nextPc;
    this.exception(EXC_INT, 0);
    if (this.curDelay && this.curTaken) this.tar = target;
  }

  private exception(code: number, ce: number): void {
    // The previous instruction's load completes; the faulting instruction's does not.
    const lr = this.ldReg;
    if (lr !== 0) this.gpr[lr] = this.ldVal;
    this.ldReg = 0;
    this.nldReg = 0;

    let cause = (this.cause & 0x300) | (code << 2) | (ce << 28);
    let epc = this.curPc;
    if (this.curDelay) {
      epc = (epc - 4) >>> 0;
      cause |= 0x80000000; // BD
      if (this.curTaken) {
        cause |= 0x40000000; // BT
        this.tar = this.pc; // branch target (pc was advanced to it)
      }
    }
    this.cause = cause >>> 0;
    this.epc = epc;
    const sr = this.sr;
    this.sr = ((sr & ~0x3f) | ((sr << 2) & 0x3f)) >>> 0;
    this.setPc((sr & 0x400000) !== 0 ? 0xbfc00180 : 0x80000080);
  }

  readCop0(r: number): number {
    switch (r) {
      case 3:
        return this.bpc;
      case 5:
        return this.bda;
      case 6:
        return this.tar;
      case 7:
        return this.dcic;
      case 8:
        return this.badVaddr;
      case 9:
        return this.bdam;
      case 11:
        return this.bpcm;
      case 12:
        return this.sr;
      case 13:
        return (this.cause | (this.irq.line ? 0x400 : 0)) >>> 0;
      case 14:
        return this.epc;
      case 15:
        return 0x00000002;
      default:
        return 0;
    }
  }

  writeCop0(r: number, v: number): void {
    switch (r) {
      case 3:
        this.bpc = v >>> 0;
        break;
      case 5:
        this.bda = v >>> 0;
        break;
      case 7:
        this.dcic = (v & 0xff80f03f) >>> 0;
        break;
      case 9:
        this.bdam = v >>> 0;
        break;
      case 11:
        this.bpcm = v >>> 0;
        break;
      case 12:
        this.sr = ((this.sr & ~SR_WRITE_MASK) | (v & SR_WRITE_MASK)) >>> 0;
        break;
      case 13:
        this.cause = ((this.cause & ~0x300) | (v & 0x300)) >>> 0;
        break;
      default:
        break;
    }
  }
}
