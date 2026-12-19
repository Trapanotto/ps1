import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/core/scheduler';
import { Interrupts } from '../src/core/irq';
import { Dma } from '../src/core/dma';
import { Irq, type DmaPort } from '../src/core/types';

const CH = (ch: number, reg: number): number => 0x1f801080 + ch * 0x10 + reg;
const DPCR = 0x1f8010f0;
const DICR = 0x1f8010f4;

class StubPort implements DmaPort {
  written: number[] = [];
  next = 0x1000;
  dmaRead(): number {
    return this.next++;
  }
  dmaWrite(value: number): void {
    this.written.push(value >>> 0);
  }
}

function setup() {
  const sched = new Scheduler();
  const irq = new Interrupts();
  const ram = new Uint8Array(2 * 1024 * 1024);
  const ram32 = new Uint32Array(ram.buffer);
  const gpu = new StubPort();
  const cdrom = new StubPort();
  const spu = new StubPort();
  const mdec = new StubPort();
  const dma = new Dma(sched, irq, ram, { gpu, cdrom, spu, mdec });
  dma.reset();
  const dmaIrqs: number[] = [];
  const raise = irq.raise.bind(irq);
  irq.raise = (n: number): void => {
    if (n === Irq.DMA) dmaIrqs.push(sched.now);
    raise(n);
  };
  const runTo = (t: number): void => {
    while (sched.next <= t) {
      sched.now = Math.max(sched.now, sched.next);
      sched.dispatch();
    }
    sched.now = Math.max(sched.now, t);
  };
  return { sched, irq, ram32, gpu, cdrom, spu, mdec, dma, dmaIrqs, runTo };
}

describe('DMA', () => {
  it('OTC clears an ordering table', () => {
    const { dma, ram32, sched } = setup();
    dma.write(DPCR, 4, 0x08000000 | 0x07654321);
    dma.write(CH(6, 0), 4, 0x10c);
    dma.write(CH(6, 4), 4, 4);
    dma.write(CH(6, 8), 4, 0x11000002);
    expect(ram32[0x10c >> 2]).toBe(0x108);
    expect(ram32[0x108 >> 2]).toBe(0x104);
    expect(ram32[0x104 >> 2]).toBe(0x100);
    expect(ram32[0x100 >> 2]).toBe(0x00ffffff);
    expect(dma.read(CH(6, 8), 4)).toBe(0x00000002);
    expect(dma.read(CH(6, 0), 4)).toBe(0x10c); // MADR unchanged in sync mode 0
    // The burst holds the bus for 4 * 1.0625 cycles (fraction carried); the CPU keeps its time.
    expect(sched.now).toBe(0);
    expect(dma.holdUntil).toBe(4);
  });

  it('OTC CHCR write mask', () => {
    const { dma } = setup();
    dma.write(CH(6, 8), 4, 0xffffffff & ~0x01000000);
    expect(dma.read(CH(6, 8), 4)).toBe(0x50000002);
  });

  it('GPU linked list', () => {
    const { dma, ram32, gpu, runTo } = setup();
    ram32[0x100 >> 2] = 0x02000200;
    ram32[0x104 >> 2] = 0xaaaa0001;
    ram32[0x108 >> 2] = 0xaaaa0002;
    ram32[0x200 >> 2] = 0x00000300; // empty packet
    ram32[0x300 >> 2] = 0x01ffffff;
    ram32[0x304 >> 2] = 0xbbbb0001;
    dma.write(DPCR, 4, 0x07654321 | 0x800);
    dma.write(CH(2, 0), 4, 0x100);
    dma.write(CH(2, 8), 4, 0x01000401);
    runTo(1000); // the bus is released between nodes
    expect(gpu.written).toEqual([0xaaaa0001, 0xaaaa0002, 0xbbbb0001]);
    expect(dma.read(CH(2, 0), 4)).toBe(0x00ffffff);
    expect(dma.read(CH(2, 8), 4) & 0x01000000).toBe(0);
  });

  it('does not start when disabled in DPCR or without trigger in mode 0', () => {
    const { dma, ram32 } = setup();
    dma.write(DPCR, 4, 0);
    dma.write(CH(6, 0), 4, 0x10);
    dma.write(CH(6, 4), 4, 1);
    dma.write(CH(6, 8), 4, 0x11000002);
    expect(ram32[4]).toBe(0);
    expect(dma.read(CH(6, 8), 4) & 0x01000000).toBe(0x01000000);
    dma.write(DPCR, 4, 0x08000000);
    expect(ram32[4]).toBe(0x00ffffff);
  });

  it('block mode SPU write updates MADR and BCR', () => {
    const { dma, ram32, spu, sched, runTo } = setup();
    for (let i = 0; i < 32; i++) ram32[0x400 + i] = i;
    dma.write(DPCR, 4, 0x07654321 | 0x80000);
    dma.write(CH(4, 0), 4, 0x1000);
    dma.write(CH(4, 4), 4, (4 << 16) | 8);
    dma.write(CH(4, 8), 4, 0x01000201);
    // first block runs immediately, then the bus is released between blocks
    expect(spu.written.length).toBe(8);
    const done: number[] = [];
    while (dma.read(CH(4, 8), 4) & 0x01000000) {
      runTo(sched.next);
      done.push(sched.now);
    }
    expect(spu.written).toEqual(Array.from({ length: 32 }, (_, i) => i));
    expect(dma.read(CH(4, 0), 4)).toBe(0x1080);
    expect(dma.read(CH(4, 4), 4)).toBe(8);
    // 32 words at 0x420/256 clks plus 3 gaps of 10 clks between the 4 blocks
    expect(dma.holdUntil).toBe(Math.floor((32 * 0x420) / 256) + 3 * 10);
  });

  it('device to RAM, backwards step', () => {
    const { dma, ram32, cdrom } = setup();
    dma.write(DPCR, 4, 0x07654321 | 0x8000);
    dma.write(CH(3, 0), 4, 0x20c);
    dma.write(CH(3, 4), 4, 3);
    dma.write(CH(3, 8), 4, 0x11000002);
    expect([ram32[0x20c >> 2], ram32[0x208 >> 2], ram32[0x204 >> 2]]).toEqual([0x1000, 0x1001, 0x1002]);
    expect(cdrom.next).toBe(0x1003);
  });

  it('DICR flags, master enable and IRQ edge', () => {
    const { dma, dmaIrqs, sched } = setup();
    dma.write(DPCR, 4, 0x08000000);
    dma.write(DICR, 4, 0x00800000 | (1 << 22)); // master + ch6 enable
    dma.write(CH(6, 0), 4, 0x1000);
    dma.write(CH(6, 4), 4, 256);
    sched.now = 1000;
    dma.write(CH(6, 8), 4, 0x11000002);
    expect(dma.holdUntil).toBe(1000 + 0x110);
    expect(dmaIrqs).toEqual([1000 + 0x110]);
    expect(dma.read(DICR, 4) >>> 0).toBe(0xc0c00000);
    // second completion while bit 31 is still set: no new edge
    dma.write(CH(6, 8), 4, 0x11000002);
    expect(dmaIrqs.length).toBe(1);
    // acknowledge
    dma.write(DICR, 4, 0x40c00000);
    expect(dma.read(DICR, 4) >>> 0).toBe(0x00c00000);
    // flag not set when channel IRQ disabled
    dma.write(DICR, 4, 0x00800000);
    dma.write(CH(6, 8), 4, 0x11000002);
    expect(dma.read(DICR, 4) >>> 0).toBe(0x00800000);
    // force bit
    dma.write(DICR, 4, 0x00008000);
    expect(dmaIrqs.length).toBe(2);
    expect(dma.read(DICR, 4) >>> 0).toBe(0x80008000);
    // byte write to bits 0-7 must not ack flags
    dma.write(DICR, 4, 0x00c00000);
    dma.write(CH(6, 8), 4, 0x11000002);
    expect(dma.read(DICR, 4) >>> 0).toBe(0xc0c00000);
    dma.write(DICR, 1, 0x3f);
    expect(dma.read(DICR, 4) >>> 0).toBe(0xc0c0003f);
  });

  it('dispatches events due inside a unit and completes at the exact cycle', () => {
    const { dma, dmaIrqs, sched } = setup();
    const fired: number[] = [];
    const ev = sched.register('other', () => fired.push(sched.now));
    sched.scheduleAt(ev, 1100);
    dma.write(DPCR, 4, 0x08000000);
    dma.write(DICR, 4, 0x00800000 | (1 << 22));
    dma.write(CH(6, 0), 4, 0x1000);
    dma.write(CH(6, 4), 4, 256);
    sched.now = 1000;
    dma.write(CH(6, 8), 4, 0x11000002);
    // the event fired at its time inside the burst (at most one word late)
    expect(fired.length).toBe(1);
    expect(fired[0]).toBeGreaterThanOrEqual(1100);
    expect(fired[0]).toBeLessThan(1102);
    // the CPU is still at its own time; the bus is the DMA's until the burst ends
    expect(sched.now).toBe(1000);
    expect(dma.holdUntil).toBe(1000 + 0x110);
    expect(dmaIrqs).toEqual([1000 + 0x110]);
    expect(dma.read(CH(6, 8), 4) & 0x01000000).toBe(0);
  });

  it('sync mode 0 starts without the trigger bit except on OTC', () => {
    const { dma, gpu, ram32 } = setup();
    ram32[0x40] = 0x12345678;
    dma.write(DPCR, 4, 0x07654321 | 0x800 | 0x08000000);
    dma.write(CH(2, 0), 4, 0x100);
    dma.write(CH(2, 4), 4, 1);
    dma.write(CH(2, 8), 4, 0x01000001);
    expect(gpu.written).toEqual([0x12345678]);
    dma.write(CH(6, 0), 4, 0x10);
    dma.write(CH(6, 4), 4, 1);
    dma.write(CH(6, 8), 4, 0x01000002);
    expect(dma.read(CH(6, 8), 4) & 0x01000000).toBe(0x01000000);
  });

  it('chopping CPU window is limited to 32 << dmaWindow clks', () => {
    const { dma, sched } = setup();
    dma.write(DPCR, 4, 0x07654321 | 0x800);
    dma.write(CH(2, 0), 4, 0x100);
    dma.write(CH(2, 4), 4, 8);
    // DMA window 1 word, CPU window 128 clks -> 32 clks
    dma.write(CH(2, 8), 4, 0x01000101 | (0 << 16) | (7 << 20));
    expect(sched.next - dma.holdUntil).toBe(32 + 6);
  });

  it('chopping lets the CPU run between windows', () => {
    const { dma, sched, runTo, ram32 } = setup();
    dma.write(DPCR, 4, 0x07654321 | 0x80000);
    dma.write(CH(4, 0), 4, 0x100);
    dma.write(CH(4, 4), 4, 8);
    // chopping, DMA window 2^1 = 2 words, CPU window 2^4 = 16 clks, from RAM
    dma.write(CH(4, 8), 4, 0x11000101 | (1 << 16) | (4 << 20));
    expect(dma.read(CH(4, 8), 4) & 0x01000000).toBe(0x01000000);
    expect(dma.read(CH(4, 0), 4)).toBe(0x108);
    const t0 = dma.holdUntil;
    expect(sched.next).toBe(t0 + 16 + 6); // CPU window + re-arbitration
    expect(dma.reqAt).toBe(t0 + 16 + 6);
    runTo(t0 + 200);
    expect(dma.read(CH(4, 8), 4) & 0x01000000).toBe(0);
    expect(dma.read(CH(4, 0), 4)).toBe(0x120);
    void ram32;
  });
  it('VRAM->CPU (GPU to RAM) costs 0.5 clk/word more than CPU->VRAM in sync mode 1', () => {
    const write = setup();
    write.dma.write(DPCR, 4, 0x07654321 | 0x800);
    write.dma.write(CH(2, 0), 4, 0x100);
    write.dma.write(CH(2, 4), 4, (1 << 16) | 16);
    write.dma.write(CH(2, 8), 4, 0x01000201);
    const read = setup();
    read.dma.write(DPCR, 4, 0x07654321 | 0x800);
    read.dma.write(CH(2, 0), 4, 0x100);
    read.dma.write(CH(2, 4), 4, (1 << 16) | 16);
    read.dma.write(CH(2, 8), 4, 0x01000200);
    expect(write.dma.holdUntil).toBe(17); // 16 x 0x117/256
    expect(read.dma.holdUntil).toBe(25); // 16 x (0x117 + 129)/256
  });

  it('GPU sync mode 1: each further 16 words of a block cost one more clk', () => {
    const run = (bs: number): number => {
      const { dma } = setup();
      dma.write(DPCR, 4, 0x07654321 | 0x800);
      dma.write(CH(2, 0), 4, 0x100);
      dma.write(CH(2, 4), 4, (1 << 16) | bs);
      dma.write(CH(2, 8), 4, 0x01000201);
      return dma.holdUntil;
    };
    expect(run(16)).toBe(17); // 16 x 0x117/256
    expect(run(64)).toBe(Math.floor((64 * 0x117) / 256) + 3);
  });

  it('linked list: the bus is held for 6.77 clks of nodes at a time, then released', () => {
    const { dma, ram32, sched, runTo } = setup();
    // 3000 empty nodes in a chain
    for (let i = 0; i < 3000; i++) ram32[(0x1000 >> 2) + i] = i === 2999 ? 0x00ffffff : 0x1000 + (i + 1) * 4;
    dma.write(DPCR, 4, 0x07654321 | 0x800);
    dma.write(CH(2, 0), 4, 0x1000);
    dma.write(CH(2, 8), 4, 0x01000401);
    // 6 one-clk headers fit in the hold window; the bus is released at its end
    expect(dma.read(CH(2, 0), 4)).toBe(0x1000 + 6 * 4);
    expect(dma.holdUntil).toBeCloseTo(6.77, 9);
    expect(dma.reqAt).toBeCloseTo(6.77, 9); // the walk goes on at once
    expect(sched.now).toBe(0);
    // nobody else wants the bus: 3000 nodes in 3000 / 6 windows
    runTo(1e6);
    expect(dma.read(CH(2, 8), 4) & 0x01000000).toBe(0);
    expect(dma.holdUntil).toBeCloseTo(499 * 6.77 + 6, 6);
  });
});
