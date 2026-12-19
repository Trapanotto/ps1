import { describe, expect, it } from 'vitest';
import { Scheduler } from '../src/core/scheduler';
import { Interrupts } from '../src/core/irq';
import { CD_FIRST_DELAY, GETSTAT_FIRST_DELAY, CD_IRQ_DELAY, PAUSE_FIRST_DELAY, READ_FIRST_DELAY, CD_SECTOR_1X, CD_SECTOR_2X, Cdrom } from '../src/core/cdrom';
import { Irq } from '../src/core/types';
import type { Disc } from '../src/core/types';

const R0 = 0x1f801800;
const bcd = (v: number): number => ((v / 10) | 0) * 16 + (v % 10);

function dataSector(lba: number, out: Uint8Array): void {
  out.fill(0);
  out.fill(0xff, 1, 11);
  const a = lba + 150;
  out[12] = bcd((a / 4500) | 0);
  out[13] = bcd(((a / 75) | 0) % 60);
  out[14] = bcd(a % 75);
  out[15] = 2;
  out[18] = out[22] = 0x08; // submode: data
  for (let i = 0; i < 0x800; i++) out[24 + i] = (lba + i) & 0xff;
}

function makeDisc(gen: (lba: number, out: Uint8Array) => void = dataSector, audioFrom = -1): Disc {
  const tracks = [{ number: 1, isAudio: false, startLba: 0, length: audioFrom >= 0 ? audioFrom : 2000 }];
  if (audioFrom >= 0) tracks.push({ number: 2, isAudio: true, startLba: audioFrom, length: 1000 });
  return {
    tracks,
    leadOutLba: audioFrom >= 0 ? audioFrom + 1000 : 2000,
    readSector(lba, out) {
      gen(lba, out);
      return true;
    },
  };
}

function setup(disc: Disc | null = makeDisc()) {
  const sched = new Scheduler();
  const irq = new Interrupts();
  irq.mask = 0xffff;
  const cd = new Cdrom(sched, irq);
  cd.setDisc(disc);
  cd.reset();
  const wr = (idx: number, reg: number, v: number): void => {
    cd.write(R0, 1, idx);
    cd.write(R0 + reg, 1, v);
  };
  const rd = (idx: number, reg: number): number => {
    cd.write(R0, 1, idx);
    return cd.read(R0 + reg, 1);
  };
  const flag = (): number => rd(1, 3) & 7;
  const ack = (): void => wr(1, 3, 0x1f);
  const resp = (): number[] => {
    const r: number[] = [];
    while (rd(0, 0) & 0x20) r.push(rd(0, 1));
    return r;
  };
  const runTo = (t: number): void => {
    while (sched.next <= t) {
      sched.now = sched.next;
      sched.dispatch();
    }
    sched.now = t;
  };
  /** Advance to the next interrupt; returns [type, response, time]. */
  const nextInt = (): [number, number[], number] => {
    let guard = 0;
    while (flag() === 0) {
      if (sched.next === Infinity || guard++ > 100) throw new Error('no interrupt');
      sched.now = sched.next;
      sched.dispatch();
    }
    return [flag(), resp(), sched.now];
  };
  const cmd = (c: number, ...params: number[]): void => {
    for (const p of params) wr(0, 2, p);
    wr(0, 1, c);
  };
  wr(1, 2, 0x1f); // enable all interrupts
  return { sched, irq, cd, wr, rd, flag, ack, resp, runTo, nextInt, cmd };
}

describe('Cdrom command timing', () => {
  it('GetStat answers INT3 at the exact cycle', () => {
    const { sched, irq, runTo, cmd, flag, resp } = setup();
    const t0 = sched.now;
    cmd(0x01);
    runTo(t0 + GETSTAT_FIRST_DELAY - 1);
    expect(flag()).toBe(0);
    expect(irq.stat & (1 << Irq.CDROM)).toBe(0);
    runTo(t0 + GETSTAT_FIRST_DELAY);
    expect(flag()).toBe(3);
    expect(irq.stat & (1 << Irq.CDROM)).not.toBe(0);
    expect(resp()).toEqual([0x02]);
  });

  it('GetID returns a licensed-disc response (INT3 then INT2)', () => {
    const t = setup();
    t.cd.region = 'SCEE';
    t.cmd(0x1a);
    const [i1, r1, t1] = t.nextInt();
    expect([i1, r1]).toEqual([3, [0x02]]);
    t.ack();
    const [i2, r2, t2] = t.nextInt();
    expect(i2).toBe(2);
    expect(r2).toEqual([0x02, 0x00, 0x20, 0x00, 0x53, 0x43, 0x45, 0x45]);
    expect(t2 - t1).toBe(0x4a00);
  });

  it('GetID without disc / with an audio disc', () => {
    const a = setup(null);
    a.cmd(0x1a);
    a.nextInt();
    a.ack();
    expect(a.nextInt().slice(0, 2)).toEqual([5, [0x08, 0x40, 0, 0, 0, 0, 0, 0]]);

    const b = setup({ tracks: [{ number: 1, isAudio: true, startLba: 0, length: 500 }], leadOutLba: 500, readSector: () => true });
    b.cmd(0x1a);
    b.nextInt();
    b.ack();
    const [t, r] = b.nextInt();
    expect(t).toBe(5);
    expect(r[1]).toBe(0x90);
  });

  it('holds the second interrupt until the first is acknowledged', () => {
    const t = setup();
    t.cmd(0x1a);
    const [, , t1] = t.nextInt();
    t.runTo(t1 + 0x4a00 + 5000); // second response is due but INT3 not acked
    expect(t.flag()).toBe(3);
    t.ack();
    t.runTo(t.sched.now + CD_IRQ_DELAY - 1);
    expect(t.flag()).toBe(0);
    t.runTo(t.sched.now + 1);
    expect(t.flag()).toBe(2);
  });

  it('reports errors with INT5', () => {
    const t = setup();
    t.cmd(0xff);
    expect(t.nextInt().slice(0, 2)).toEqual([5, [0x03, 0x40]]);
    t.ack();
    t.cmd(0x02, 0x00); // SetLoc needs 3 parameters
    expect(t.nextInt().slice(0, 2)).toEqual([5, [0x03, 0x20]]);
    t.ack();
    const n = setup(null);
    n.cmd(0x06);
    expect(n.nextInt().slice(0, 2)).toEqual([5, [0x01, 0x80]]);
  });

  it('GetTN / GetTD / Test 0x20', () => {
    const t = setup(makeDisc(dataSector, 1000));
    t.cmd(0x13);
    expect(t.nextInt()[1]).toEqual([0x02, 0x01, 0x02]);
    t.ack();
    t.cmd(0x14, 0x02);
    // track 2 at LBA 1000 -> 1150 frames = 00:15:25
    expect(t.nextInt()[1]).toEqual([0x02, 0x00, 0x15]);
    t.ack();
    t.cmd(0x19, 0x20);
    expect(t.nextInt()[1]).toEqual([0x98, 0x06, 0x10, 0xc3]);
  });
});

describe('Cdrom reading', () => {
  it('ReadN delivers sectors with exact spacing and data', () => {
    const t = setup();
    t.cmd(0x0e, 0x80); // SetMode: double speed, 0x800 byte sectors
    t.nextInt();
    t.ack();
    t.cmd(0x02, 0x00, 0x02, 0x10); // SetLoc 00:02:10 -> LBA 10
    t.nextInt();
    t.ack();
    const t0 = t.sched.now;
    t.cmd(0x06);
    const [i3, , t3] = t.nextInt();
    expect(i3).toBe(3);
    expect(t3 - t0).toBe(READ_FIRST_DELAY);
    t.ack();

    const times: number[] = [];
    for (let s = 0; s < 4; s++) {
      const [i, r, tm] = t.nextInt();
      expect(i).toBe(1);
      expect(r).toEqual([0x22]);
      times.push(tm);
      if (s === 0) {
        // request data and pull it through the FIFO / DMA path
        t.wr(0, 3, 0x80);
        expect(t.rd(0, 0) & 0x40).toBe(0x40);
        const w = t.cd.dmaRead();
        expect(w).toBe((10 | (11 << 8) | (12 << 16) | (13 << 24)) >>> 0);
        expect(t.rd(0, 2)).toBe(14);
        t.wr(0, 3, 0x00);
        expect(t.rd(0, 0) & 0x40).toBe(0);
      }
      t.ack();
    }
    for (let i = 1; i < times.length; i++) expect(times[i] - times[i - 1]).toBe(CD_SECTOR_2X);

    // GetLocL reports the header of the last sector (LBA 13 = 00:02:13)
    t.cmd(0x10);
    const [, loc] = t.nextInt();
    expect(loc.slice(0, 4)).toEqual([0x00, 0x02, 0x13, 0x02]);
  });

  it('single speed spacing and Pause', () => {
    const t = setup();
    t.cmd(0x0e, 0x20);
    t.nextInt();
    t.ack();
    t.cmd(0x06);
    t.nextInt();
    t.ack();
    const a = t.nextInt()[2];
    t.ack();
    const b = t.nextInt()[2];
    t.ack();
    expect(b - a).toBe(CD_SECTOR_1X);
    const tp = t.sched.now;
    t.cmd(0x09);
    // a pending INT1 might precede the INT3; pause response must still come
    let got = false;
    for (let i = 0; i < 4 && !got; i++) {
      const [ty, r, tm] = t.nextInt();
      t.ack();
      if (ty === 3) {
        expect(r[0] & 0x20).toBe(0x20);
        expect(tm - tp).toBe(PAUSE_FIRST_DELAY);
        got = true;
      }
    }
    expect(got).toBe(true);
    const [ty2, r2] = t.nextInt();
    expect(ty2).toBe(2);
    expect(r2).toEqual([0x02]);
  });

  it('GetLocP keeps the last good position on a sector with corrupted subchannel Q (LibCrypt)', () => {
    const disc = makeDisc(dataSector, 1000);
    disc.badSubQ = new Set([1008, 1007]); // the seek below lands on LBA 1008
    const t = setup(disc);
    t.cmd(0x02, 0x00, 0x15, 0x30);
    t.nextInt();
    t.ack();
    t.cmd(0x16);
    t.nextInt();
    t.ack();
    expect(t.nextInt()[0]).toBe(2);
    t.ack();
    t.cmd(0x11);
    expect(t.nextInt()[1]).toEqual([0x02, 0x01, 0x00, 0x00, 0x06, 0x00, 0x15, 0x31]);
  });

  it('GetLocP reports track-relative and absolute position', () => {
    const t = setup(makeDisc(dataSector, 1000));
    t.cmd(0x02, 0x00, 0x15, 0x30); // 00:15:30 -> LBA 1005 (track 2, rel 5)
    t.nextInt();
    t.ack();
    t.cmd(0x16); // SeekP
    t.nextInt();
    t.ack();
    expect(t.nextInt()[0]).toBe(2);
    t.ack();
    t.cmd(0x11);
    // a long seek lands 3 sectors past the target (hardware, ps1-tests cdrom/getloc)
    expect(t.nextInt()[1]).toEqual([0x02, 0x01, 0x00, 0x00, 0x08, 0x00, 0x15, 0x33]);
  });

  it('GetlocL / GetlocP after short and long seeks, and after Pause', () => {
    const t = setup();
    const seek = (m: number, s: number, f: number): void => {
      t.cmd(0x02, m, s, f);
      t.nextInt();
      t.ack();
      t.cmd(0x15);
      t.nextInt();
      t.ack();
      expect(t.nextInt()[0]).toBe(2);
      t.ack();
    };
    seek(0x00, 0x02, 0x16); // LBA 16, 16 sectors from the head: short seek
    t.cmd(0x10);
    expect(t.nextInt()[1].slice(0, 4)).toEqual([0x00, 0x02, 0x16, 0x02]);
    t.ack();
    t.cmd(0x11);
    expect(t.nextInt()[1]).toEqual([0x01, 0x01, 0x00, 0x00, 0x11, 0x00, 0x02, 0x11]);
    t.ack();
    seek(0x00, 0x08, 0x00); // LBA 450: long seek, header 1 behind, subchannel 3 ahead
    t.cmd(0x10);
    expect(t.nextInt()[1].slice(0, 4)).toEqual([0x00, 0x07, 0x74, 0x02]);
    t.ack();
    t.cmd(0x11);
    expect(t.nextInt()[1].slice(5)).toEqual([0x00, 0x08, 0x03]);
  });

  it('a seek beyond the end of the head travel fails with INT5, stat 04, and stops the motor', () => {
    const t = setup();
    t.cmd(0x02, 0x74, 0x30, 0x00);
    t.nextInt();
    t.ack();
    t.cmd(0x15);
    t.nextInt();
    t.ack();
    const [ty, r] = t.nextInt();
    expect(ty).toBe(5);
    expect(r).toEqual([0x04, 0x04]);
    t.ack();
    for (const c of [0x10, 0x11]) {
      t.cmd(c);
      const [ty2, r2] = t.nextInt();
      expect(ty2).toBe(5);
      expect(r2).toEqual([0x05, 0x80]);
      t.ack();
    }
  });

  it('Pause backs the header up, Init returns the head to the pregap', () => {
    const t = setup();
    t.cmd(0x02, 0x00, 0x02, 0x40);
    t.nextInt();
    t.ack();
    t.cmd(0x06);
    t.nextInt();
    t.ack();
    expect(t.nextInt()[0]).toBe(1);
    t.ack();
    t.cmd(0x09);
    t.nextInt();
    t.ack();
    t.nextInt();
    t.ack();
    t.cmd(0x10);
    expect(t.nextInt()[1].slice(0, 3)).toEqual([0x00, 0x02, 0x37]); // sector 40 - 3 = 37 (BCD)
    t.ack();
    t.cmd(0x0a);
    t.nextInt();
    t.ack();
    t.nextInt();
    t.ack();
    t.cmd(0x11);
    expect(t.nextInt()[1]).toEqual([0x01, 0x00, 0x00, 0x00, 0x07, 0x00, 0x01, 0x67]);
  });
});

describe('Cdrom lid', () => {
  it('open -> INT5, motor coasts, close -> latched shell bit, spin-up later', () => {
    const t = setup();
    const stat = (): number => {
      t.cmd(0x01);
      const r = t.nextInt()[1][0];
      t.ack();
      return r;
    };
    expect(stat()).toBe(0x02);
    t.cd.openLid();
    expect(t.nextInt().slice(0, 2)).toEqual([5, [0x01, 0x08]]);
    t.ack();
    expect(stat()).toBe(0x12); // motor still coasting, lid open
    t.runTo(t.sched.now + 20_000_000);
    expect(stat()).toBe(0x10);
    t.cd.closeLid();
    expect(stat()).toBe(0x10); // latched "was opened"
    expect(stat()).toBe(0x00); // motor not yet spinning
    t.runTo(t.sched.now + 40_000_000);
    expect(stat()).toBe(0x02);
  });
});

describe('Cdrom audio', () => {
  it('decodes 4-bit stereo XA-ADPCM and resamples it', () => {
    const gen = (lba: number, out: Uint8Array): void => {
      dataSector(lba, out);
      out[16] = out[20] = 1; // file
      out[17] = out[21] = 2; // channel
      out[18] = out[22] = 0x64; // real-time audio form 2
      out[19] = out[23] = 0x01; // stereo, 37800 Hz, 4 bit
      for (let g = 0; g < 18; g++) {
        const b = 24 + g * 128;
        out.fill(0, b, b + 16); // range 0, filter 0
        out.fill(0x44, b + 16, b + 128); // every nibble = 4 -> 0x4000
      }
    };
    const t = setup(makeDisc(gen));
    t.cmd(0x0e, 0x40 | 0x20);
    t.nextInt();
    t.ack();
    t.cmd(0x1b);
    t.nextInt();
    t.ack();
    // XA sectors never raise INT1
    t.runTo(t.sched.now + CD_SECTOR_1X * 3);
    expect(t.flag()).toBe(0);
    const out = new Int16Array(2);
    let nonZero = 0;
    let last = 0;
    for (let i = 0; i < 2352; i++) {
      t.cd.nextCdSample(out);
      if (out[0] !== 0 || out[1] !== 0) nonZero++;
      if (i === 200) last = out[0];
      expect(out[0]).toBe(out[1]);
    }
    expect(nonZero).toBeGreaterThan(2200);
    // the psx-spx zig-zag tables have a DC gain of ~29700/32768
    expect(Math.abs(last - 0x4000 * (29700 / 32768))).toBeLessThan(150);
  });

  it('applies the CD volume matrix and mute to CD-DA', () => {
    const gen = (_lba: number, out: Uint8Array): void => {
      for (let i = 0; i < 588; i++) {
        out[i * 4] = 1000 & 0xff;
        out[i * 4 + 1] = 1000 >> 8;
        const r = -2000 & 0xffff;
        out[i * 4 + 2] = r & 0xff;
        out[i * 4 + 3] = r >> 8;
      }
    };
    const t = setup({ tracks: [{ number: 1, isAudio: true, startLba: 0, length: 500 }], leadOutLba: 500, readSector: (l, o) => (gen(l, o), true) });
    t.cmd(0x03);
    t.nextInt();
    t.ack();
    t.runTo(t.sched.now + 300_000);
    const out = new Int16Array(2);
    t.cd.nextCdSample(out);
    expect([out[0], out[1]]).toEqual([1000, -2000]);

    // swap channels: L->R = 0x80, R->L = 0x80, straight paths 0
    t.wr(2, 2, 0);
    t.wr(2, 3, 0x80);
    t.wr(3, 1, 0);
    t.wr(3, 2, 0x80);
    t.wr(3, 3, 0x20);
    t.cd.nextCdSample(out);
    expect([out[0], out[1]]).toEqual([-2000, 1000]);

    t.cmd(0x0b); // Mute
    t.nextInt();
    t.cd.nextCdSample(out);
    expect([out[0], out[1]]).toEqual([0, 0]);
  });
});

describe('Cdrom seek timing', () => {
  it('delays the INT2 of a zero-distance SeekL well past its INT3', async () => {
    const { Scheduler } = await import('../src/core/scheduler');
    const { Interrupts } = await import('../src/core/irq');
    const { Cdrom, CD_FIRST_DELAY } = await import('../src/core/cdrom');
    const sched = new Scheduler();
    const irq = new Interrupts();
    const cd = new Cdrom(sched, irq);
    cd.setDisc({ tracks: [{ number: 1, isAudio: false, startLba: 0, length: 500 }], leadOutLba: 500, readSector: () => true });
    const run = (until: number): void => {
      while (sched.next <= until) {
        sched.now = sched.next;
        sched.dispatch();
      }
      sched.now = until;
    };
    const flag = (): number => {
      cd.write(0x1f801800, 1, 1);
      return cd.read(0x1f801803, 1) & 7;
    };
    cd.write(0x1f801800, 1, 0);
    cd.write(0x1f801801, 1, 0x15); // SeekL to the current position
    run(CD_FIRST_DELAY);
    expect(flag()).toBe(3);
    cd.write(0x1f801803, 1, 7); // acknowledge
    // The BIOS handler acknowledges I_STAT a few thousand cycles later; INT2 must not arrive before that.
    run(CD_FIRST_DELAY + 50_000);
    expect(flag()).toBe(0);
    run(CD_FIRST_DELAY + 200_000);
    expect(flag()).toBe(2);
  });
});
