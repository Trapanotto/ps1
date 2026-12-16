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

/** One parameter word holding a whole block: DC (qscale 1) then a run of 62 zeros ending at k = 63. */
const blockWord = (dc: number) => ((0x0400 | (dc & 0x3ff)) | (0xf800 << 16)) >>> 0;

/** Status register fields. */
function st(m: Mdec) {
  const s = m.status();
  return {
    empty: s >>> 31,
    full: (s >>> 30) & 1,
    busy: (s >>> 29) & 1,
    reqIn: (s >>> 28) & 1,
    reqOut: (s >>> 27) & 1,
    block: (s >>> 16) & 7,
    low: s & 0xffff,
  };
}

describe('MDEC', () => {
  it('reset status and quant table command', () => {
    const m = new Mdec();
    expect(m.status() >>> 0).toBe(0x80040000);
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
    m.write(4, 4, 0x80000000);
    expect(m.status() >>> 0).toBe(0x80040000);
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

  // Behaviour below follows ps1-tests mdec/step-by-step-log (CPU fed, 15-bit).
  it('input becomes visible to the decoder in groups of 32 words', () => {
    const m = new Mdec();
    loadTables(m, true);
    m.write(4, 4, 0x60000000);
    m.dmaWrite((1 << 29) | (3 << 27) | 0x100);
    expect(m.status() >>> 0).toBe(0xb60400ff);
    for (let i = 0; i < 31; i++) m.dmaWrite(blockWord(i));
    // 31 complete blocks written, nothing decoded yet.
    expect(st(m)).toMatchObject({ empty: 1, full: 0, block: 4, low: 0xff - 31 });
    m.dmaWrite(blockWord(31));
    // Y1 is in the FIFO, Y2 holds the block buffer while it is output, Y3 cannot enter: "full".
    expect(st(m)).toMatchObject({ empty: 0, full: 1, reqIn: 0, reqOut: 1, block: 1, low: 0xff - 32 });
  });

  it('block buffer and output FIFO hand-over (CPU reads)', () => {
    const m = new Mdec();
    loadTables(m, true);
    m.write(4, 4, 0x60000000);
    m.dmaWrite((1 << 29) | (3 << 27) | 0x100);
    for (let i = 0; i < 32; i++) m.dmaWrite(blockWord(i));
    const blocks: number[] = [];
    let reads = 0;
    while (!st(m).empty && reads < 200) {
      m.read(0, 4);
      reads++;
      blocks.push(st(m).block);
    }
    // Y2 enters output after 15 reads, Y3 after 47, Y4 after 79; Cr of the next macroblock
    // must wait until Y4 has been written completely (8 reads later).
    expect(blocks[13]).toBe(1);
    expect(blocks[14]).toBe(2);
    expect(blocks[46]).toBe(3);
    expect(blocks[78]).toBe(4);
    expect(blocks[85]).toBe(4);
    expect(blocks[86]).not.toBe(4);
  });

  it('15-bit: CPU reads are block ordered, DMA reads are raster ordered', () => {
    const feed = (m: Mdec) => {
      loadTables(m, true);
      m.write(4, 4, 0x60000000);
      m.dmaWrite((1 << 29) | (3 << 27) | 6);
      m.dmaWrite(blockWord(0));
      m.dmaWrite(blockWord(0));
      for (let i = 0; i < 4; i++) m.dmaWrite(blockWord(-40 + i * 30));
    };
    const cpu = new Mdec();
    feed(cpu);
    const c: number[] = [];
    for (let i = 0; i < 128; i++) c.push(cpu.read(0, 4));
    const dma = new Mdec();
    feed(dma);
    expect(dma.dmaOutRequest()).toBe(true);
    const d: number[] = [];
    for (let i = 0; i < 128; i++) d.push(dma.dmaRead());
    // Block order: 32 words of Y1, then Y2, ...
    expect(new Set(c.slice(0, 32)).size).toBe(1);
    expect(c[32]).not.toBe(c[0]);
    // Raster order: each 16-pixel row is 4 words of the left block and 4 of the right one.
    for (let row = 0; row < 16; row++)
      for (let w = 0; w < 8; w++) expect(d[row * 8 + w]).toBe(c[((row >> 3) * 2 + (w >> 2)) * 32 + (row & 7) * 4 + (w & 3)]);
  });
});
