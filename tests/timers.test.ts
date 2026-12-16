import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/core/scheduler';
import { Interrupts } from '../src/core/irq';
import { READ_FREEZE, Timers } from '../src/core/timers';

const BASE = 0x1f801100;
const CNT = (i: number): number => BASE + i * 0x10;
const MODE = (i: number): number => BASE + i * 0x10 + 4;
const TGT = (i: number): number => BASE + i * 0x10 + 8;

function setup() {
  const sched = new Scheduler();
  const irq = new Interrupts();
  const timers = new Timers(sched, irq);
  timers.reset();
  const hits: number[][] = [[], [], []];
  const raise = irq.raise.bind(irq);
  irq.raise = (n: number): void => {
    if (n >= 4 && n <= 6) hits[n - 4].push(sched.now);
    raise(n);
  };
  /** Idle CPU: advance time to t, dispatching events exactly when due. */
  const runTo = (t: number): void => {
    while (sched.next <= t) {
      sched.now = Math.max(sched.now, sched.next);
      sched.dispatch();
    }
    sched.now = t;
  };
  return { sched, irq, timers, hits, runTo };
}

describe('Timers', () => {
  it('target IRQ, reset at target, repeat: system clock period is target+2 (0 lasts 2 cycles)', () => {
    const { timers, hits, runTo } = setup();
    timers.write(TGT(2), 2, 100);
    timers.write(MODE(2), 2, 0x08 | 0x10 | 0x40);
    runTo(400);
    expect(hits[2]).toEqual([100, 202, 304]);
    expect(timers.read(CNT(2), 2)).toBe(400 - 306);
  });

  it('system clock reset at target: histogram matches hardware (ps1-tests timers)', () => {
    const { timers, runTo } = setup();
    timers.write(TGT(2), 2, 10);
    timers.write(MODE(2), 2, 0x08);
    const ticks = new Array<number>(12).fill(0);
    // Sampled like the test's 19-cycle read loop (each read hides 2 ticks: stride 17).
    for (let t = 1; t <= 1200; t++) {
      runTo(t * 19);
      ticks[timers.read(CNT(2), 2)]++;
    }
    expect(ticks[0]).toBe(200);
    for (let v = 1; v <= 10; v++) expect(ticks[v]).toBe(100);
    expect(ticks[11]).toBe(0);
  });

  it('overflow IRQ at 0xFFFF and wrap', () => {
    const { timers, hits, runTo } = setup();
    runTo(5);
    timers.write(MODE(0), 2, 0x20 | 0x40);
    runTo(5 + 0x30000);
    expect(hits[0]).toEqual([5 + 0xffff, 5 + 0xffff + 0x10000, 5 + 0xffff + 0x20000]);
    expect(timers.read(MODE(0), 2) & 0x1800).toBe(0x1000);
  });

  it('timer 2 system clock / 8', () => {
    const { timers, hits, runTo } = setup();
    runTo(3);
    timers.write(TGT(2), 2, 10);
    timers.write(MODE(2), 2, 0x200 | 0x08 | 0x10 | 0x40);
    runTo(200);
    // Slow sources: the reset happens between ticks, period = target ticks.
    expect(hits[2]).toEqual([80, 160]);
    expect(timers.read(CNT(2), 2)).toBe(Math.floor(200 / 8) - 20);
    // The read froze the clock and its /8 prescaler for 2 cycles: tick 30 at 242.
    runTo(242);
    expect(timers.read(CNT(2), 2)).toBe(10); // target visible for one cycle
    runTo(243);
    expect(timers.read(CNT(2), 2)).toBe(0);
  });

  it('reached flags are cleared on read; mode write resets counter and sets bit 10', () => {
    const { timers, runTo } = setup();
    timers.write(TGT(1), 2, 50);
    timers.write(MODE(1), 2, 0);
    runTo(60);
    expect(timers.read(CNT(1), 2)).toBe(60);
    const m = timers.read(MODE(1), 2);
    expect(m & 0x800).toBe(0x800);
    expect(m & 0x400).toBe(0x400);
    expect(timers.read(MODE(1), 2) & 0x800).toBe(0);
    timers.write(MODE(1), 2, 0);
    expect(timers.read(CNT(1), 2)).toBe(0);
    runTo(70);
    expect(timers.read(CNT(1), 2)).toBe(10 - READ_FREEZE); // the read at 60 hid 2 ticks
  });

  it('one-shot pulse fires once', () => {
    const { timers, hits, runTo } = setup();
    timers.write(TGT(0), 2, 10);
    timers.write(MODE(0), 2, 0x08 | 0x10);
    runTo(1000);
    expect(hits[0]).toEqual([10]);
    expect(timers.read(MODE(0), 2) & 0x800).toBe(0x800);
  });

  it('toggle mode flips bit 10 and fires on 1->0', () => {
    const { timers, hits, runTo } = setup();
    timers.write(TGT(0), 2, 10);
    timers.write(MODE(0), 2, 0x08 | 0x10 | 0x40 | 0x80);
    runTo(15);
    expect(timers.read(MODE(0), 2) & 0x400).toBe(0);
    runTo(25);
    expect(timers.read(MODE(0), 2) & 0x400).toBe(0x400);
    runTo(40);
    // Period 12 (target + 2); the reads at 15 and 25 each delay the clock by 2.
    expect(hits[0]).toEqual([10, 34 + 2 * READ_FREEZE]);
  });

  it('one-shot toggle mode flips bit 10 once (timer-dump 0x0998 -> 0x0198)', () => {
    const { timers, hits, runTo } = setup();
    timers.write(TGT(0), 2, 10);
    timers.write(MODE(0), 2, 0x08 | 0x10 | 0x80);
    expect(timers.read(MODE(0), 2) & 0x400).toBe(0x400);
    runTo(15);
    expect(timers.read(MODE(0), 2) & 0xc00).toBe(0x800);
    runTo(100);
    expect(timers.read(MODE(0), 2) & 0xc00).toBe(0x800);
    expect(hits[0]).toEqual([10 + READ_FREEZE]); // the mode read at 0 froze the clock
  });

  it('timer 1 counts hblanks', () => {
    const { timers, hits, runTo } = setup();
    timers.write(TGT(1), 2, 3);
    timers.write(MODE(1), 2, 0x100 | 0x08 | 0x10 | 0x40);
    for (let line = 0; line < 5; line++) {
      runTo(line * 2000 + 1800);
      timers.hblank(true);
      runTo(line * 2000 + 2000);
      timers.hblank(false);
    }
    expect(hits[1]).toEqual([2 * 2000 + 1800]);
    expect(timers.read(CNT(1), 2)).toBe(2);
  });

  it('sync mode 0 pauses during hblank; sync mode 1 resets at hblank', () => {
    const { timers, runTo } = setup();
    timers.write(MODE(0), 2, 0x1);
    runTo(100);
    timers.hblank(true);
    runTo(150);
    timers.hblank(false);
    runTo(200);
    expect(timers.read(CNT(0), 2)).toBe(150);

    timers.write(MODE(0), 2, 0x3); // reset on hblank
    runTo(300);
    timers.hblank(true);
    runTo(310);
    expect(timers.read(CNT(0), 2)).toBe(10);
  });

  it('sync mode 2 counts only inside hblank and reads 0 outside', () => {
    const { timers, runTo } = setup();
    timers.write(MODE(0), 2, 0x5);
    runTo(100);
    expect(timers.read(CNT(0), 2)).toBe(0);
    timers.hblank(true);
    runTo(150);
    expect(timers.read(CNT(0), 2)).toBe(50 - READ_FREEZE); // the read at 100 froze the clock
    timers.hblank(false);
    runTo(200);
    expect(timers.read(CNT(0), 2)).toBe(0);
  });

  it('timer 2 sync modes 0/3 stop the counter', () => {
    const { timers, runTo } = setup();
    timers.write(MODE(2), 2, 0x1);
    runTo(100);
    expect(timers.read(CNT(2), 2)).toBe(0);
    timers.write(MODE(2), 2, 0x3);
    runTo(200);
    expect(timers.read(CNT(2), 2)).toBe(100);
  });

  it('sync mode 3 waits for the first vblank', () => {
    const { timers, runTo } = setup();
    timers.write(MODE(1), 2, 0x7);
    runTo(100);
    expect(timers.read(CNT(1), 2)).toBe(0);
    timers.vblank(true);
    runTo(130);
    timers.vblank(false);
    runTo(150);
    expect(timers.read(CNT(1), 2)).toBe(50 - READ_FREEZE); // the read at 100 froze the clock
  });

  it('dot clock = CPU*11/7/divider, IRQ at the exact cycle', () => {
    const { timers, hits, runTo } = setup();
    timers.setDotClockDivider(10);
    timers.write(TGT(0), 2, 110);
    timers.write(MODE(0), 2, 0x100 | 0x08 | 0x10 | 0x40);
    runTo(1000);
    // tick 110 at ceil(110*70/11) = 700
    expect(hits[0][0]).toBe(700);
    // second hit at tick 220 -> ceil(220*70/11) = 1400
    runTo(1500);
    expect(hits[0]).toEqual([700, 1400]);
    expect(timers.read(CNT(0), 2)).toBe(Math.floor((1500 * 11) / 70) - 220);
  });

  it('dot clock restarts every scanline: floor(3413/8) = 426 dots per line', () => {
    const { timers, runTo } = setup();
    timers.setDotClockDivider(8);
    const line = (3413 * 7) / 11;
    runTo(10);
    timers.hblank(true);
    timers.write(MODE(0), 2, 0x100);
    for (let l = 1; l <= 263; l++) {
      runTo(Math.ceil(10 + l * line - 300));
      timers.hblank(false);
      runTo(Math.ceil(10 + l * line));
      timers.hblank(true);
    }
    const v = timers.read(CNT(0), 2) + (timers.read(MODE(0), 2) & 0x1000 ? 0x10000 : 0);
    expect(v).toBe(263 * 426);
  });

  it('a register read hides 2 ticks of that timer only (ps1-tests timers: 1011 for 1010 instr + 3-cycle read)', () => {
    const { timers, runTo } = setup();
    timers.write(MODE(2), 2, 0);
    timers.write(MODE(0), 2, 0);
    runTo(100);
    expect(timers.read(CNT(2), 2)).toBe(100);
    runTo(1113);
    expect(timers.read(CNT(2), 2)).toBe(1111);
    expect(timers.read(CNT(0), 2)).toBe(1113);
  });

  it('video edges take effect at their exact time, also when delivered late', () => {
    const { timers, runTo } = setup();
    timers.write(MODE(0), 2, 0x1); // pause during hblank
    runTo(1000);
    timers.hblank(true, 900.5);
    timers.hblank(false, 950.25);
    // counts 0..900, paused for ticks 901..950, counts 951..1000
    expect(timers.read(CNT(0), 2)).toBe(1000 - 50);
  });

  it('long idle stretches without IRQ stay exact', () => {
    const { timers, runTo } = setup();
    timers.write(TGT(2), 2, 1);
    timers.write(MODE(2), 2, 0x08);
    runTo(10_000_001);
    expect(timers.read(CNT(2), 2)).toBe(10_000_001 % 3 === 1 ? 1 : 0);
    timers.write(MODE(2), 2, 0);
    runTo(10_000_001 + 0x10000 * 300 + 7);
    expect(timers.read(CNT(2), 2)).toBe(7);
    expect(timers.read(MODE(2), 2) & 0x1000).toBe(0x1000);
  });
});
