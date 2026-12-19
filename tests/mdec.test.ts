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

  it('IDCT matches a real console bit for bit (ps1-tests mdec/8bit block)', () => {
    // Input stream of ps1-tests mdec/8bit (quant table, scale table, one 8-bit decode) and the
    // bytes the console produced (its psx.log). Exercises the odd dequantisation and every
    // truncation step of the IDCT (many samples saturate, many sit next to a rounding edge).
    const words = [
      0x40000001, 0x13101002, 0x16161310, 0x16161616, 0x1b1a181a, 0x1a1a1b1b, 0x1b1b1a1a, 0x1d1d1d1b, 0x1d222222,
      0x1b1b1d1d, 0x20201d1d, 0x26252222, 0x22232325, 0x28262623, 0x30302828, 0x38382e2e, 0x5345453a, 0x13101002,
      0x16161310, 0x16161616, 0x1b1a181a, 0x1a1a1b1b, 0x1b1b1a1a, 0x1d1d1d1b, 0x1d222222, 0x1b1b1d1d, 0x20201d1d,
      0x26252222, 0x22232325, 0x28262623, 0x30302828, 0x38382e2e, 0x5345453a, 0x60000000, 0x5a825a82, 0x5a825a82,
      0x5a825a82, 0x5a825a82, 0x6a6d7d8a, 0x18f8471c, 0xb8e3e707, 0x82759592, 0x30fb7641, 0x89becf04, 0xcf0489be,
      0x764130fb, 0xe7076a6d, 0xb8e38275, 0x7d8a471c, 0x959218f8, 0xa57d5a82, 0x5a82a57d, 0xa57d5a82, 0x5a82a57d,
      0x8275471c, 0x6a6d18f8, 0xe7079592, 0xb8e37d8a, 0x89be30fb, 0xcf047641, 0x7641cf04, 0x30fb89be, 0xb8e318f8,
      0x82756a6d, 0x95927d8a, 0xe707471c, 0x28000020, 0x0074041e, 0x039300bd, 0x032b0024, 0x03f90015, 0x03da03e9,
      0x03fe03ee, 0x003f002b, 0x03fe03c0, 0x03fe03be, 0x03fd03ca, 0x03f303f3, 0x000703fd, 0x000003d7, 0x03f503e0,
      0x00020005, 0x000703ec, 0x0008000c, 0x03f703fe, 0x03f903ff, 0x03dd0001, 0x000903d8, 0x00010016, 0x03ca0013,
      0x03fa0004, 0x03fe03fc, 0x00090000, 0x0006000f, 0x03fc03fe, 0x03fa03f2, 0x000803f6, 0x001503fa, 0x03f50001,
    ];
    const expected = [
      0x00, 0xff, 0xff, 0x00, 0xff, 0xff, 0x04, 0x00, 0xc9, 0xec, 0xef, 0xed, 0xef, 0xfc, 0xf2, 0x00,
      0xd5, 0xdb, 0xfa, 0xe8, 0xfe, 0xe8, 0xff, 0x00, 0xb7, 0xf3, 0xec, 0xef, 0xeb, 0xff, 0xe3, 0x00,
      0x00, 0xfb, 0xff, 0xf5, 0xf2, 0xff, 0x03, 0x00, 0x00, 0x05, 0xff, 0xfc, 0xff, 0x08, 0x1a, 0x00,
      0x0f, 0x28, 0x1e, 0xff, 0x05, 0x2a, 0x23, 0x00, 0x10, 0x38, 0x40, 0x29, 0x32, 0x32, 0x16, 0x0f,
    ];
    const m = new Mdec();
    for (const w of words) m.dmaWrite(w);
    const got: number[] = [];
    for (let i = 0; i < 16; i++) {
      const w = m.dmaRead();
      for (let b = 0; b < 4; b++) got.push((w >>> (b * 8)) & 0xff);
    }
    expect(got).toEqual(expected);
  });
});
