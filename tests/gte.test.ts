import { describe, expect, it } from 'vitest';
import { Gte, UNR_TABLE } from '../src/core/gte';

const SF = 1 << 19;
const LM = 1 << 10;
const RTPS = 0x01;
const NCLIP = 0x06;
const MVMVA = 0x12;
const SQR = 0x28;
const AVSZ3 = 0x2d;
const GPF = 0x3d;
const RTPT = 0x30;
const OP = 0x0c;
const DPCS = 0x10;

const mvmva = (mx: number, v: number, cv: number): number => MVMVA | (mx << 17) | (v << 15) | (cv << 13);
const xy = (x: number, y: number): number => ((x & 0xffff) | (y << 16)) >>> 0;
const s32 = (v: number): number => v | 0;

function identity(g: Gte): void {
  g.writeControl(0, xy(0x1000, 0));
  g.writeControl(1, xy(0, 0));
  g.writeControl(2, xy(0x1000, 0));
  g.writeControl(3, xy(0, 0));
  g.writeControl(4, 0x1000);
}

describe('GTE registers', () => {
  it('sign/zero extends 16-bit data registers', () => {
    const g = new Gte();
    g.writeData(1, 0x12348000);
    expect(g.readData(1)).toBe(0xffff8000);
    g.writeData(9, 0x7fff);
    expect(g.readData(9)).toBe(0x7fff);
    g.writeData(10, 0xffff);
    expect(g.readData(10)).toBe(0xffffffff);
    g.writeData(7, 0x12345678);
    expect(g.readData(7)).toBe(0x5678);
    g.writeData(19, 0xffff8000);
    expect(g.readData(19)).toBe(0x8000);
  });

  it('SXYP pushes the FIFO and reads SXY2', () => {
    const g = new Gte();
    g.writeData(12, 1);
    g.writeData(13, 2);
    g.writeData(14, 3);
    g.writeData(15, 4);
    expect([g.readData(12), g.readData(13), g.readData(14), g.readData(15)]).toEqual([2, 3, 4, 4]);
  });

  it('IRGB/ORGB conversion', () => {
    const g = new Gte();
    g.writeData(28, (3 << 10) | (0x1f << 5) | 1);
    expect(g.readData(9)).toBe(1 << 7);
    expect(g.readData(10)).toBe(0x1f << 7);
    expect(g.readData(11)).toBe(3 << 7);
    expect(g.readData(29)).toBe((3 << 10) | (0x1f << 5) | 1);
    expect(g.readData(28)).toBe(g.readData(29));
    // saturation of ORGB
    g.writeData(9, 0x7fff);
    g.writeData(10, -5);
    g.writeData(11, 0x80);
    expect(g.readData(29)).toBe(0x1f | (0 << 5) | (1 << 10));
    g.writeData(29, 0); // read-only
    expect(g.readData(29)).toBe(0x1f | (1 << 10));
  });

  it('LZCS/LZCR', () => {
    const g = new Gte();
    const lz = (v: number): number => {
      g.writeData(30, v);
      return g.readData(31);
    };
    expect(lz(0)).toBe(32);
    expect(lz(-1)).toBe(32);
    expect(lz(1)).toBe(31);
    expect(lz(0x80000000)).toBe(1);
    expect(lz(0xff000000)).toBe(8);
    expect(lz(0x00ffffff)).toBe(8);
    g.writeData(31, 5);
    expect(g.readData(31)).toBe(8);
    expect(g.readData(30)).toBe(0x00ffffff);
  });

  it('control register read-back masks', () => {
    const g = new Gte();
    g.writeControl(4, 0x12348765);
    expect(g.readControl(4)).toBe(0xffff8765);
    g.writeControl(26, 0x8000); // H reads sign-extended
    expect(g.readControl(26)).toBe(0xffff8000);
    g.writeControl(27, 0x00018000);
    expect(g.readControl(27)).toBe(0xffff8000);
    g.writeControl(28, 0x80000000);
    expect(g.readControl(28)).toBe(0x80000000);
    g.writeControl(31, 0xffffffff);
    expect(g.readControl(31)).toBe(0xfffff000);
    g.writeControl(31, 0x00001000); // IR0 flag only: not part of error summary
    expect(g.readControl(31)).toBe(0x00001000);
    g.writeControl(31, 0x00002000);
    expect(g.readControl(31)).toBe(0x80002000);
  });
});

describe('GTE UNR division', () => {
  it('table matches psx-spx', () => {
    expect(UNR_TABLE.length).toBe(0x101);
    expect(UNR_TABLE[0]).toBe(0xff);
    expect(UNR_TABLE[1]).toBe(0xfd);
    expect(UNR_TABLE[9]).toBe(0xee);
    expect(UNR_TABLE[0x10]).toBe(0xe1);
    expect(UNR_TABLE[0x80]).toBe(0x54);
    expect(UNR_TABLE[0xff]).toBe(0x00);
    expect(UNR_TABLE[0x100]).toBe(0x00);
  });

  it('division overflow sets FLAG 17 and 31', () => {
    const g = new Gte();
    identity(g);
    g.writeControl(26, 0x100);
    g.writeData(0, 0);
    g.writeData(1, 0); // SZ3 = 0
    g.execute(RTPS | SF);
    expect((g.readControl(31) & 0x80020000) >>> 0).toBe(0x80020000);
    g.writeData(1, 0x81); // 100h < 2*81h
    g.execute(RTPS | SF);
    expect(g.readControl(31) & (1 << 17)).toBe(0);
    g.writeData(1, 0x80); // 100h == 2*80h -> overflow
    g.execute(RTPS | SF);
    expect(g.readControl(31) & (1 << 17)).not.toBe(0);
  });
});

describe('GTE commands', () => {
  it('RTPS perspective transform', () => {
    const g = new Gte();
    identity(g);
    g.writeControl(24, 160 << 16); // OFX
    g.writeControl(25, 120 << 16); // OFY
    g.writeControl(26, 0x1000); // H
    g.writeControl(27, 0); // DQA
    g.writeControl(28, 0x1000000); // DQB
    g.writeData(0, xy(0x100, -0x200));
    g.writeData(1, 0x1000);
    const cycles = g.execute(RTPS | SF);
    expect(cycles).toBe(15);
    expect(g.readData(25)).toBe(0x100);
    expect(s32(g.readData(26))).toBe(-0x200);
    expect(g.readData(27)).toBe(0x1000);
    expect(g.readData(19)).toBe(0x1000);
    // H/SZ3 = 1.0 -> SX = 0x100 + 160, SY = -0x200 + 120
    expect(g.readData(14)).toBe(xy(0x100 + 160, -0x200 + 120));
    expect(g.readData(24)).toBe(0x1000000);
    expect(g.readData(8)).toBe(0x1000);
    expect(g.readControl(31)).toBe(0);
  });

  it('RTPS saturates SX/SY and IR0 with flags', () => {
    const g = new Gte();
    identity(g);
    g.writeControl(26, 0x1000);
    g.writeControl(28, -1);
    g.writeData(0, xy(0x7000, -0x7000));
    g.writeData(1, 0x1000);
    g.execute(RTPS | SF);
    expect(g.readData(14)).toBe(xy(0x3ff, -0x400));
    expect(g.readData(8)).toBe(0);
    const f = g.readControl(31);
    expect(f & (1 << 14)).not.toBe(0);
    expect(f & (1 << 13)).not.toBe(0);
    expect(f & (1 << 12)).not.toBe(0);
    expect(f >>> 31).toBe(1);
  });

  it('RTPS sf=0 IR3 flag uses MAC3 SAR 12', () => {
    const g = new Gte();
    identity(g);
    g.writeControl(26, 0);
    g.writeData(0, 0);
    g.writeData(1, 0x10); // MAC3 = 0x10000 (sf=0) -> IR3 saturated, but MAC3>>12 = 0x10 -> no flag
    g.execute(RTPS);
    expect(g.readData(27)).toBe(0x10000);
    expect(g.readData(11)).toBe(0x7fff);
    expect(g.readControl(31) & (1 << 22)).toBe(0);
    expect(g.readData(19)).toBe(0x10);
  });

  it('RTPT pushes three vertices', () => {
    const g = new Gte();
    identity(g);
    g.writeControl(26, 0x1000);
    g.writeData(0, xy(1, 2));
    g.writeData(1, 0x1000);
    g.writeData(2, xy(3, 4));
    g.writeData(3, 0x1000);
    g.writeData(4, xy(5, 6));
    g.writeData(5, 0x1000);
    expect(g.execute(RTPT | SF)).toBe(23);
    expect(g.readData(12)).toBe(xy(1, 2));
    expect(g.readData(13)).toBe(xy(3, 4));
    expect(g.readData(14)).toBe(xy(5, 6));
  });

  it('NCLIP', () => {
    const g = new Gte();
    g.writeData(12, xy(0, 0));
    g.writeData(13, xy(10, 0));
    g.writeData(14, xy(0, 10));
    expect(g.execute(NCLIP)).toBe(8);
    expect(g.readData(24)).toBe(100);
    g.writeData(13, xy(0, 10));
    g.writeData(14, xy(10, 0));
    g.execute(NCLIP);
    expect(s32(g.readData(24))).toBe(-100);
  });

  it('AVSZ3 and OTZ saturation', () => {
    const g = new Gte();
    g.writeControl(29, 0x555);
    g.writeData(17, 0x100);
    g.writeData(18, 0x100);
    g.writeData(19, 0x100);
    expect(g.execute(AVSZ3)).toBe(5);
    expect(g.readData(24)).toBe(0x555 * 0x300);
    expect(g.readData(7)).toBe((0x555 * 0x300) >> 12);
    g.writeControl(29, -0x1000);
    g.execute(AVSZ3);
    expect(g.readData(7)).toBe(0);
    expect(g.readControl(31)).toBe(0x80040000);
  });

  it('SQR', () => {
    const g = new Gte();
    g.writeData(9, 0x1000);
    g.writeData(10, 0x2000);
    g.writeData(11, -0x1000);
    g.execute(SQR | SF);
    expect([g.readData(25), g.readData(26), g.readData(27)]).toEqual([0x1000, 0x4000, 0x1000]);
    g.writeData(9, 0x7fff);
    g.execute(SQR);
    expect(g.readData(25)).toBe(0x7fff * 0x7fff);
    expect(g.readData(9)).toBe(0x7fff);
    expect(g.readControl(31)).toBe(0x81c00000);
  });

  it('OP outer product', () => {
    const g = new Gte();
    g.writeControl(0, 2); // D1
    g.writeControl(2, 3); // D2
    g.writeControl(4, 4); // D3
    g.writeData(9, 5);
    g.writeData(10, 6);
    g.writeData(11, 7);
    g.execute(OP);
    expect(s32(g.readData(25))).toBe(3 * 7 - 4 * 6);
    expect(s32(g.readData(26))).toBe(4 * 5 - 2 * 7);
    expect(s32(g.readData(27))).toBe(2 * 6 - 3 * 5);
    g.writeData(9, 5);
    g.writeData(10, 6);
    g.writeData(11, 7);
    g.execute(OP | LM);
    expect(s32(g.readData(9))).toBe(0); // -3 saturated to 0 with lm
    expect(g.readControl(31) & (1 << 24)).not.toBe(0);
  });

  it('MVMVA with lm and 44-bit MAC overflow', () => {
    const g = new Gte();
    identity(g);
    g.writeControl(5, 0x7fffffff); // TRX
    g.writeControl(6, -10); // TRY
    g.writeData(0, xy(0x7fff, 0));
    g.writeData(1, 0);
    g.execute(mvmva(0, 0, 0) | SF | LM);
    const f = g.readControl(31);
    expect(f & (1 << 30)).not.toBe(0); // MAC1 positive 44-bit overflow
    expect(f & (1 << 24)).not.toBe(0); // IR1 saturated
    expect(f & (1 << 23)).not.toBe(0); // IR2 = -10 saturated to 0 with lm
    expect(g.readData(10)).toBe(0);
    expect(s32(g.readData(26))).toBe(-10);
    expect(f >>> 31).toBe(1);
    // MAC1 wraps: (0x7FFFFFFF*1000h + 1000h*7FFFh) sign-extended to 44 bits SAR 12
    const exact = 0x7fffffff * 4096 + 0x1000 * 0x7fff - 2 ** 44;
    expect(s32(g.readData(25))).toBe(Math.floor(exact / 4096) | 0);
  });

  it('MVMVA cv=2 far-colour bug', () => {
    const g = new Gte();
    identity(g);
    g.writeControl(21, 0x8000); // RFC
    g.writeControl(22, 0x10);
    g.writeControl(23, 0x10);
    g.writeData(0, xy(0x1000, 0x1000));
    g.writeData(1, 0x1000);
    g.execute(mvmva(0, 0, 2) | SF);
    // Only M?2*VY + M?3*VZ survives.
    expect([g.readData(25), g.readData(26), g.readData(27)]).toEqual([0, 0x1000, 0x1000]);
    expect(g.readData(9)).toBe(0);
    // first partial (8000h + 1000h) > 7FFFh -> IR1 flag set even though IR1 = 0
    expect(g.readControl(31)).toBe(0x81000000);
  });

  it('GPF colour saturation and code byte', () => {
    const g = new Gte();
    g.writeData(6, 0xab000000);
    g.writeData(8, 0x1000);
    g.writeData(9, 0x7fff);
    g.writeData(10, 0x800);
    g.writeData(11, -0x100);
    expect(g.execute(GPF | SF)).toBe(5);
    expect(g.readData(22)).toBe(0xab0080ff);
    expect(g.readControl(31)).toBe((1 << 21) | (1 << 19));
  });

  it('DPCS with IR0=0 returns the input colour', () => {
    const g = new Gte();
    g.writeData(6, 0x12345678);
    g.writeData(8, 0);
    g.writeControl(21, 0);
    g.writeControl(22, 0);
    g.writeControl(23, 0);
    g.execute(DPCS | SF);
    expect(g.readData(22)).toBe(0x12345678);
    // IR0=1000h -> far colour
    g.writeData(8, 0x1000);
    g.writeControl(21, 0x10 << 4);
    g.writeControl(22, 0x20 << 4);
    g.writeControl(23, 0x30 << 4);
    g.execute(DPCS | SF);
    expect(g.readData(22)).toBe(0x12302010);
  });
});
