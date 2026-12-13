import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/core/scheduler';
import { Interrupts } from '../src/core/irq';
import { Sio0, SIO_ACK_DELAY } from '../src/core/sio';
import { Irq, PadButton } from '../src/core/types';
import type { MemoryCard, PadState } from '../src/core/types';

const DATA = 0x1f801040;
const STAT = 0x1f801044;
const MODE = 0x1f801048;
const CTRL = 0x1f80104a;
const BAUD = 0x1f80104e;
const BYTE_CYCLES = 8 * 0x88;

function setup() {
  const sched = new Scheduler();
  const irq = new Interrupts();
  irq.mask = 0xffff;
  const pads: PadState[] = [
    { connected: true, buttons: 0, analog: false, lx: 0x80, ly: 0x80, rx: 0x80, ry: 0x80, rumbleSmall: 0, rumbleLarge: 0 },
    { connected: false, buttons: 0, analog: false, lx: 0x80, ly: 0x80, rx: 0x80, ry: 0x80, rumbleSmall: 0, rumbleLarge: 0 },
  ];
  const cards: MemoryCard[] = [
    { connected: true, data: new Uint8Array(128 * 1024), dirty: false },
    { connected: false, data: new Uint8Array(128 * 1024), dirty: false },
  ];
  const sio = new Sio0(sched, irq, pads, cards);
  sio.write(MODE, 2, 0x000d);
  sio.write(BAUD, 2, 0x0088);
  const runTo = (t: number): void => {
    while (sched.next <= t) {
      sched.now = sched.next;
      sched.dispatch();
    }
    sched.now = t;
  };
  /** Send one byte, wait for the ACK pulse (if any) and return the received byte. */
  const xfer = (b: number, expectAck = true): number => {
    const t0 = sched.now;
    sio.write(DATA, 1, b);
    runTo(t0 + BYTE_CYCLES);
    expect(sio.read(STAT, 4) & 2).toBe(2);
    const rx = sio.read(DATA, 1);
    if (expectAck) {
      runTo(t0 + BYTE_CYCLES + SIO_ACK_DELAY);
      expect(irq.stat & (1 << Irq.SIO0)).not.toBe(0);
      sio.write(CTRL, 2, 0x1013); // acknowledge IRQ flag
      irq.stat = 0;
    } else {
      runTo(t0 + BYTE_CYCLES + SIO_ACK_DELAY + 200);
      expect(irq.stat & (1 << Irq.SIO0)).toBe(0);
    }
    return rx;
  };
  const select = (slot = 0): void => {
    sio.write(CTRL, 2, 0);
    sio.write(CTRL, 2, 0x1003 | (slot << 13));
  };
  return { sched, irq, pads, cards, sio, runTo, xfer, select };
}

describe('Sio0 pad', () => {
  it('has exact byte and ACK timing', () => {
    const { sched, irq, sio, runTo } = setup();
    sio.write(CTRL, 2, 0x1003);
    expect(sio.read(STAT, 4) & 7).toBe(5); // TX ready 1+2, RX empty
    sio.write(DATA, 1, 0x01);
    expect(sio.read(STAT, 4) & 4).toBe(0); // transmitting
    runTo(BYTE_CYCLES - 1);
    expect(sio.read(STAT, 4) & 2).toBe(0);
    runTo(BYTE_CYCLES);
    expect(sio.read(STAT, 4) & 2).toBe(2);
    expect(irq.stat).toBe(0);
    runTo(BYTE_CYCLES + SIO_ACK_DELAY - 1);
    expect(irq.stat).toBe(0);
    runTo(BYTE_CYCLES + SIO_ACK_DELAY);
    expect(irq.stat).toBe(1 << Irq.SIO0);
    expect(sio.read(STAT, 4) & 0x80).toBe(0x80); // /ACK low
    expect(sio.read(STAT, 4) & 0x200).toBe(0x200);
    expect(sio.read(DATA, 1)).toBe(0xff);
    runTo(sched.now + 200);
    expect(sio.read(STAT, 4) & 0x80).toBe(0);
  });

  it('answers a digital pad poll byte by byte', () => {
    const { pads, xfer, select, irq, sio } = setup();
    pads[0].buttons = PadButton.CROSS | PadButton.START | PadButton.LEFT;
    select();
    expect(xfer(0x01)).toBe(0xff);
    expect(xfer(0x42)).toBe(0x41);
    expect(xfer(0x00)).toBe(0x5a);
    const lo = ~(PadButton.START | PadButton.LEFT) & 0xff;
    const hi = ~(PadButton.CROSS >> 8) & 0xff;
    expect(xfer(0x00)).toBe(lo);
    expect(xfer(0x00, false)).toBe(hi); // last byte: no ACK
    expect(irq.stat).toBe(0);
    expect(sio.read(STAT, 4) & 0x200).toBe(0);
  });

  it('does not answer for unconnected ports', () => {
    const { xfer, select } = setup();
    select(1);
    expect(xfer(0x01, false)).toBe(0xff);
    expect(xfer(0x42, false)).toBe(0xff);
  });
});

describe('Sio0 DualShock', () => {
  /** Runs a full transaction; every byte but the last is ACKed. Returns all reply bytes. */
  const txn = (h: ReturnType<typeof setup>, tx: number[]): number[] => {
    h.select();
    return tx.map((b, i) => h.xfer(b, i < tx.length - 1));
  };
  const Z = [0, 0, 0, 0, 0, 0];

  it('polls in digital mode with ID 0x41 and masks L3/R3', () => {
    const h = setup();
    h.pads[0].analog = true;
    h.pads[0].buttons = PadButton.L3 | PadButton.CROSS;
    expect(txn(h, [1, 0x42, 0, 0, 0])).toEqual([0xff, 0x41, 0x5a, 0xff, ~(PadButton.CROSS >> 8) & 0xff]);
  });

  it('enters config, enables analog mode and reports axes', () => {
    const h = setup();
    const p = h.pads[0];
    p.analog = true;
    p.buttons = PadButton.L3 | PadButton.SQUARE;
    p.lx = 0x11;
    p.ly = 0x22;
    p.rx = 0x33;
    p.ry = 0x44;
    expect(txn(h, [1, 0x43, 0, 1, 0])[1]).toBe(0x41); // enter config: still the old ID
    expect(txn(h, [1, 0x44, 0, 1, 3, 0, 0, 0, 0])).toEqual([0xff, 0xf3, 0x5a, ...Z]);
    expect(txn(h, [1, 0x43, 0, 0, 0, 0, 0, 0, 0])).toEqual([0xff, 0xf3, 0x5a, ...Z]);
    const r = txn(h, [1, 0x42, 0, 0, 0, 0, 0, 0, 0]);
    const wire = ~p.buttons & 0xffff;
    expect(r).toEqual([0xff, 0x73, 0x5a, wire & 0xff, wire >> 8, 0x33, 0x44, 0x11, 0x22]);
    expect(wire & 2).toBe(0); // L3 reported in analog mode
    txn(h, [1, 0x43, 0, 1, 0, 0, 0, 0, 0]);
    expect(txn(h, [1, 0x45, 0, 0, 0, 0, 0, 0, 0])).toEqual([0xff, 0xf3, 0x5a, 1, 2, 1, 2, 1, 0]);
  });

  it('maps rumble via 0x4D and applies it on poll', () => {
    const h = setup();
    const p = h.pads[0];
    p.analog = true;
    txn(h, [1, 0x43, 0, 1, 0]);
    expect(txn(h, [1, 0x4d, 0, 0, 1, 0xff, 0xff, 0xff, 0xff]).slice(3)).toEqual([0, 1, 0xff, 0xff, 0xff, 0xff]);
    txn(h, [1, 0x43, 0, 0, 0, 0, 0, 0, 0]);
    txn(h, [1, 0x42, 0, 1, 0xc8]);
    expect(p.rumbleSmall).toBe(1);
    expect(p.rumbleLarge).toBe(0xc8);
    txn(h, [1, 0x42, 0, 0, 0]);
    expect(p.rumbleSmall).toBe(0);
    expect(p.rumbleLarge).toBe(0);
  });

  it('gives no ACK for unknown commands', () => {
    const h = setup();
    h.pads[0].analog = true;
    h.select();
    h.xfer(1);
    expect(h.xfer(0x99, false)).toBe(0x41);
  });
});

describe('Sio0 memory card', () => {
  it('writes a sector and reads it back', () => {
    const { cards, xfer, select, sched, sio } = setup();
    const data = new Uint8Array(128).map((_, i) => (i * 7 + 3) & 0xff);
    const sector = 0x123;
    const msb = sector >> 8;
    const lsb = sector & 0xff;

    select();
    xfer(0x81);
    expect(xfer(0x57)).toBe(0x08); // directory-not-read flag
    expect(xfer(0)).toBe(0x5a);
    expect(xfer(0)).toBe(0x5d);
    xfer(msb);
    expect(xfer(lsb)).toBe(msb);
    let chk = msb ^ lsb;
    let prev = lsb;
    for (const b of data) {
      expect(xfer(b)).toBe(prev);
      prev = b;
      chk ^= b;
    }
    expect(xfer(chk)).toBe(prev);
    expect(xfer(0)).toBe(0x5c);
    expect(xfer(0)).toBe(0x5d);
    expect(xfer(0, false)).toBe(0x47);
    expect(cards[0].dirty).toBe(true);
    expect(Array.from(cards[0].data.subarray(sector * 128, sector * 128 + 128))).toEqual(Array.from(data));

    // read back; the flag no longer has the "directory not read" bit
    select();
    xfer(0x81);
    expect(xfer(0x52)).toBe(0x00);
    expect(xfer(0)).toBe(0x5a);
    expect(xfer(0)).toBe(0x5d);
    xfer(msb);
    expect(xfer(lsb)).toBe(msb);
    expect(xfer(0)).toBe(0x5c);
    expect(xfer(0)).toBe(0x5d);
    expect(xfer(0)).toBe(msb);
    expect(xfer(0)).toBe(lsb);
    const got: number[] = [];
    for (let i = 0; i < 128; i++) got.push(xfer(0));
    expect(got).toEqual(Array.from(data));
    expect(xfer(0)).toBe(chk & 0xff);
    expect(xfer(0, false)).toBe(0x47);
    expect(sched.now).toBeGreaterThan(0);
    expect(sio.read(STAT, 4) & 0x200).toBe(0);
  });

  it('rejects a write with a bad checksum', () => {
    const { cards, xfer, select } = setup();
    select();
    xfer(0x81);
    xfer(0x57);
    xfer(0);
    xfer(0);
    xfer(0);
    xfer(1);
    for (let i = 0; i < 128; i++) xfer(0xaa);
    xfer(0x00); // wrong checksum
    xfer(0);
    xfer(0);
    expect(xfer(0, false)).toBe(0x4e);
    expect(cards[0].dirty).toBe(false);
    expect(cards[0].data[128]).toBe(0);
  });
});
