import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/core/scheduler';
import { Interrupts } from '../src/core/irq';
import { Spu, GAUSS } from '../src/core/spu';
import { Irq } from '../src/core/types';

const B = 0x1f801c00;

function setup() {
  const sched = new Scheduler();
  const irq = new Interrupts();
  const pushes: number[] = [];
  const spu = new Spu(
    sched,
    irq,
    { nextCdSample: (o) => { o[0] = 0; o[1] = 0; } },
    { push: (l, r) => { pushes.push(l, r); } },
  );
  spu.reset();
  return { sched, irq, spu, pushes };
}

function upload(spu: Spu, byteAddr: number, bytes: number[]) {
  spu.write(B + 0x1a6, 2, byteAddr >> 3);
  for (let i = 0; i < bytes.length; i += 4) {
    spu.dmaWrite(((bytes[i] ?? 0) | ((bytes[i + 1] ?? 0) << 8) | ((bytes[i + 2] ?? 0) << 16) | ((bytes[i + 3] ?? 0) << 24)) >>> 0);
  }
}

describe('SPU', () => {
  it('gauss table sanity', () => {
    expect(GAUSS.length).toBe(512);
    expect(GAUSS[511]).toBe(0x59b3);
    for (let i = 0; i < 256; i++) {
      const s = GAUSS[0xff - i] + GAUSS[0x1ff - i] + GAUSS[0x100 + i] + GAUSS[i];
      expect(s).toBeGreaterThanOrEqual(0x7f7f);
      expect(s).toBeLessThanOrEqual(0x7f81);
    }
  });

  it('decodes an ADPCM block (filter 0 and 1)', () => {
    const { spu } = setup();
    // header shift 0 filter 0, flags 0, nibbles 1,2,3,4...
    const blk = [0x00, 0x00, 0x21, 0x43, 0x65, 0x87];
    upload(spu, 0x1000, blk);
    spu.write(B + 0x06, 2, 0x1000 >> 3);
    spu.write(B + 0x188, 2, 1);
    spu.tick();
    expect(spu.vBuf[3]).toBe(0x1000);
    expect(spu.vBuf[4]).toBe(0x2000);
    expect(spu.vBuf[5]).toBe(0x3000);
    // filter 1 (old * 60/64)
    upload(spu, 0x2000, [0x10, 0x00, 0x21, 0x43]);
    spu.write(B + 0x06, 2, 0x2000 >> 3);
    spu.write(B + 0x188, 2, 1);
    spu.tick();
    expect(spu.vBuf[3]).toBe(0x1000);
    expect(spu.vBuf[4]).toBe(0x2000 + ((0x1000 * 60 + 32) >> 6));
  });

  it('ADSR attack, release progression', () => {
    const { spu } = setup();
    upload(spu, 0x1000, [0x00, 0x00, 0x11, 0x11]);
    spu.write(B + 0x06, 2, 0x1000 >> 3);
    spu.write(B + 0x04, 2, 0x1000);
    spu.write(B + 0x08, 2, 0x000f); // linear attack shift 0 step 0, SL=15
    spu.write(B + 0x0a, 2, 0x0000); // sustain linear inc shift 0 step 0, release linear shift 0
    spu.write(B + 0x188, 2, 1);
    spu.tick();
    expect(spu.read(B + 0x0c, 2)).toBe(7 << 11);
    spu.tick();
    expect(spu.read(B + 0x0c, 2)).toBe(14 << 11);
    spu.tick();
    expect(spu.read(B + 0x0c, 2)).toBe(0x7fff);
    spu.write(B + 0x18c, 2, 1);
    spu.tick(); // enters release, level decreases by 8<<11 per tick
    spu.tick();
    const l1 = spu.read(B + 0x0c, 2);
    expect(l1).toBeLessThan(0x7fff);
    spu.tick();
    spu.tick();
    spu.tick();
    expect(spu.read(B + 0x0c, 2)).toBe(0);
  });

  it('emits one sample every 768 cycles without drift', () => {
    const { sched, spu, pushes } = setup();
    let t = 0;
    while (t < 768 * 1000 + 5) {
      t += 997; // odd step to exercise `late`
      sched.now = t;
      sched.dispatch();
    }
    expect(pushes.length / 2).toBe(Math.floor(t / 768));
    // next event time is an exact multiple of 768
    expect(sched.next % 768).toBe(0);
  });

  it('raises IRQ on sound RAM address match', () => {
    const { spu, irq } = setup();
    spu.write(B + 0x1aa, 2, 0xc040);
    spu.write(B + 0x1a4, 2, 0x100); // byte 0x800
    upload(spu, 0x7f8, new Array(16).fill(0xaa));
    expect(irq.stat & (1 << Irq.SPU)).toBeTruthy();
    expect(spu.read(B + 0x1ae, 2) & 0x40).toBe(0x40);
    spu.write(B + 0x1aa, 2, 0xc000);
    expect(spu.read(B + 0x1ae, 2) & 0x40).toBe(0);
  });

  it('DMA read returns what DMA write stored', () => {
    const { spu } = setup();
    upload(spu, 0x3000, [1, 2, 3, 4, 5, 6, 7, 8]);
    spu.write(B + 0x1a6, 2, 0x3000 >> 3);
    expect(spu.dmaRead()).toBe(0x04030201);
    expect(spu.dmaRead()).toBe(0x08070605);
  });

  it('transfer FIFO: busy flag and DREQ pacing', () => {
    const { sched, spu } = setup();
    expect(spu.read(B + 0x1ae, 2) & 0x400).toBe(0);
    expect(spu.dmaReadyAt(16)).toBeLessThanOrEqual(sched.now);
    for (let i = 0; i < 16; i++) spu.dmaWrite(0);
    expect(spu.read(B + 0x1ae, 2) & 0x400).toBe(0x400);
    const t = spu.dmaReadyAt(16);
    expect(t).toBeGreaterThan(sched.now + 100);
    sched.now = t - 1;
    expect(spu.read(B + 0x1ae, 2) & 0x400).toBe(0x400);
    sched.now = t;
    expect(spu.read(B + 0x1ae, 2) & 0x400).toBe(0);
  });

  it('ADPCM stream keeps running (ENDX) after the envelope is Off', () => {
    const { spu } = setup();
    // one block, flags = loop end + repeat (3): voice loops forever
    upload(spu, 0x1000, [0x00, 0x03, 0x11, 0x11]);
    spu.write(B + 0x04, 2, 0x4000); // pitch 1.0
    spu.write(B + 0x06, 2, 0x1000 >> 3);
    spu.write(B + 0x08, 2, 0x000f);
    spu.write(B + 0x0a, 2, 0x0000);
    spu.write(B + 0x188, 2, 1);
    spu.tick();
    spu.write(B + 0x18c, 2, 1);
    for (let i = 0; i < 20; i++) spu.tick();
    expect(spu.read(B + 0x0c, 2)).toBe(0);
    spu.write(B + 0x188, 2, 0); // no-op
    spu.regs[0xce] = 0;
    for (let i = 0; i < 40; i++) spu.tick();
    expect(spu.regs[0xce] & 1).toBe(1);
  });
});
