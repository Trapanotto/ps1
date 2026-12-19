/**
 * Experiment: does an internal-I/O load have a load-use latency beyond its 3-cycle cost?
 * (dma/chopping hypothesis: the CHCR polling loop `lw; nop; srl; andi; bne; nop` takes 10 clks
 * on hardware instead of 8.)
 *
 *   npx vite-node tools/bus-iolat-exp.ts -- <extra> <mode> <suite args...>
 *
 * Patches Bus.ioRead (internal registers 0x1F801000-0x1F801BFF except CD-ROM / SPU) to add
 * `extra` cycles to the load when
 *   mode "use":  the instruction two after the load (first one allowed to see the value)
 *                reads the loaded register (a load-use interlock);
 *   mode "all":  always (plain extra latency, what cpu/access-time measures);
 *   mode "dma":  only DMA registers (0x1F801080-0x1F8010FF), always.
 * then runs tools/suite.ts with the remaining arguments in the same process.
 */
import { Bus } from '../src/core/bus';
import { Cpu } from '../src/core/cpu/cpu';

const argv = process.argv.slice(2).filter((a) => a !== '--');
const EXTRA = Number(argv[0]);
const MODE = argv[1];
process.argv = [process.argv[0], process.argv[1], ...argv.slice(2)];

let cpu: any = null;
const run = (Cpu.prototype as any).run;
(Cpu.prototype as any).run = function (this: any) {
  cpu = this;
  return run.call(this);
};

function readsReg(i: number, r: number): boolean {
  const op = i >>> 26;
  const rs = (i >>> 21) & 31;
  const rt = (i >>> 16) & 31;
  if (op === 0) {
    const f = i & 0x3f;
    if (f <= 7) return f <= 3 ? rt === r : rs === r || rt === r; // shifts
    if (f === 8 || f === 9) return rs === r; // jr / jalr
    if (f >= 0x10 && f <= 0x13) return (f & 1) === 1 && rs === r; // mthi/mtlo
    return rs === r || rt === r;
  }
  if (op === 1) return rs === r;
  if (op === 4 || op === 5) return rs === r || rt === r;
  if (op >= 6 && op <= 0x0f) return rs === r && op !== 0x0f;
  if (op >= 0x20 && op <= 0x26) return rs === r || ((op === 0x22 || op === 0x26) && rt === r);
  if (op >= 0x28 && op <= 0x2e) return rs === r || rt === r;
  return false;
}

const ioRead = (Bus.prototype as any).ioRead;
(Bus.prototype as any).ioRead = function (this: any, p: number, size: number) {
  const v = ioRead.call(this, p, size);
  const off = p & 0xfff;
  const internal = off < 0x800 || (off >= 0x810 && off < 0x828);
  if (!internal || cpu === null) return v;
  let add = false;
  if (MODE === 'all') add = true;
  else if (MODE === 'dma') add = off >= 0x80 && off < 0x100;
  else if (MODE === 'use') {
    const pc = cpu.curPc >>> 0;
    const ram = this.ram32 as Int32Array;
    const ph = pc & 0x1fffffff;
    if (ph < 0x800000) {
      const ld = ram[(ph & 0x1ffffc) >>> 2];
      const rt = (ld >>> 16) & 31;
      const n2 = ram[((ph + 8) & 0x1ffffc) >>> 2];
      add = rt !== 0 && readsReg(n2, rt);
    }
  }
  if (add) this.sched.now += EXTRA;
  return v;
};

await import('./suite.ts');
