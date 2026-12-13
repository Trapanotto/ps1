import { describe, expect, it } from 'vitest';
import { Mdec } from '../src/core/mdec';

function scaleTable(): number[] {
  const t: number[] = [];
  for (let u = 0; u < 8; u++)
    for (let x = 0; x < 8; x++) t.push(u === 0 ? 0x5a82 : Math.round(0x8000 * Math.cos(((2 * x + 1) * u * Math.PI) / 16)));
  return t;
}

function loadTables(m: Mdec, colour: boolean) {
  m.dmaWrite((2 << 29) | (colour ? 1 : 0));
  for (let i = 0; i < (colour ? 32 : 16); i++) {
    const b = i * 4;
    const v = (j: number) => ((b + j) % 64 === 0 ? 8 : 1);
    m.dmaWrite((v(0) | (v(1) << 8) | (v(2) << 16) | (v(3) << 24)) >>> 0);
  }
  m.dmaWrite((3 << 29) >>> 0);
  const sc = scaleTable();
  for (let i = 0; i < 64; i += 2) m.dmaWrite(((sc[i] & 0xffff) | ((sc[i + 1] & 0xffff) << 16)) >>> 0);
}

describe('MDEC', () => {
  it('quant table command round trip and status', () => {
    const m = new Mdec();
    expect(m.status() >>> 0).toBe(0x8004ffff);
    m.dmaWrite((2 << 29) | 1);
    expect(m.status() & 0xffff).toBe(31);
    expect((m.status() >>> 29) & 1).toBe(1);
    for (let i = 0; i < 32; i++) m.dmaWrite((i * 4 + 0) | ((i * 4 + 1) << 8) | ((i * 4 + 2) << 16) | ((i * 4 + 3) << 24));
    expect(m.qtY[5]).toBe(5);
    expect(m.qtY[63]).toBe(63);
    expect(m.qtC[0]).toBe(64);
    expect(m.qtC[63]).toBe(127);
    expect(m.status() & 0xffff).toBe(0xffff);
    expect((m.status() >>> 29) & 1).toBe(0);
  });

  it('IDCT of a DC-only block (8-bit mono)', () => {
    const m = new Mdec();
    loadTables(m, false);
    m.dmaWrite((1 << 29) | (1 << 27) | 1);
    m.dmaWrite(((1 << 10) | 80 | (0xfe00 << 16)) >>> 0);
    for (let i = 0; i < 16; i++) expect(m.dmaRead()).toBe(0xd0d0d0d0);
    expect(m.status() >>> 31).toBe(1);
  });

  it('decodes a colour macroblock to 24-bit', () => {
    const m = new Mdec();
    loadTables(m, true);
    m.dmaWrite((1 << 29) | (2 << 27) | 6);
    const dc0 = 0x0400; // qscale 1, DC 0
    const dcY = 0x0400 | 80;
    m.dmaWrite((dc0 | (0xfe00 << 16)) >>> 0); // Cr
    m.dmaWrite((dc0 | (0xfe00 << 16)) >>> 0); // Cb
    for (let i = 0; i < 4; i++) m.dmaWrite((dcY | (0xfe00 << 16)) >>> 0);
    for (let i = 0; i < 192; i++) expect(m.dmaRead()).toBe(0xd0d0d0d0);
    expect(m.status() >>> 31).toBe(1);
  });

  it('15-bit output with bit15', () => {
    const m = new Mdec();
    loadTables(m, true);
    m.dmaWrite((1 << 29) | (3 << 27) | (1 << 25) | 6);
    for (let i = 0; i < 2; i++) m.dmaWrite((0x0400 | (0xfe00 << 16)) >>> 0);
    for (let i = 0; i < 4; i++) m.dmaWrite(((0x0400 | 80) | (0xfe00 << 16)) >>> 0);
    const px = 0x8000 | (26 << 10) | (26 << 5) | 26;
    expect(m.dmaRead()).toBe((px | (px << 16)) >>> 0);
  });

  it('ends a block at coefficient 63 without needing a further halfword', () => {
    const m = new Mdec();
    loadTables(m, false);
    m.dmaWrite((1 << 29) | (1 << 27) | 33);
    // DC, then 63 single-step ACs of zero value: block ends on the 63rd AC.
    const words: number[] = [0x0400 | 80];
    for (let i = 0; i < 63; i++) words.push(0x0400);
    words.push(0x0400 | 80); // next block's header
    for (let i = 0; i < words.length; i += 2) m.dmaWrite(((words[i] | ((words[i + 1] ?? 0xfe00) << 16)) >>> 0));
    expect(m.status() >>> 31).toBe(0);
    for (let i = 0; i < 16; i++) expect(m.dmaRead()).toBe(0xd0d0d0d0);
  });

  it('4-bit mono rounds to nearest', () => {
    const m = new Mdec();
    loadTables(m, false);
    m.dmaWrite((1 << 29) | (0 << 27) | 1);
    m.dmaWrite(((1 << 10) | 80 | (0xfe00 << 16)) >>> 0);
    expect(m.dmaRead()).toBe(0xdddddddd >>> 0);
  });
});
