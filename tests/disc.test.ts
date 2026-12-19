import { describe, it, expect } from 'vitest';
import { loadDisc, parseSubQFile, lbaToMsf, msfToLba, toBcd, fromBcd } from '../src/core/disc';
import type { Disc } from '../src/core/types';

const RAW = 2352;
const COOKED = 2048;
const enc = (s: string) => new TextEncoder().encode(s);

/** Raw image where byte j of sector s is (tag + s*31 + j) & 0xff. */
function makeBin(sectors: number, tag = 0): Uint8Array {
  const b = new Uint8Array(sectors * RAW);
  for (let s = 0; s < sectors; s++) {
    for (let j = 0; j < RAW; j++) b[s * RAW + j] = (tag + s * 31 + j) & 0xff;
  }
  return b;
}

function readRaw(disc: Disc, lba: number): { ok: boolean; out: Uint8Array } {
  const out = new Uint8Array(RAW).fill(0xaa);
  const ok = disc.readSector(lba, out);
  return { ok, out };
}

function expectSectorOf(out: Uint8Array, bin: Uint8Array, sector: number): void {
  expect(Array.from(out)).toEqual(Array.from(bin.subarray(sector * RAW, (sector + 1) * RAW)));
}

describe('MSF helpers', () => {
  it('maps LBA 0 to 00:02:00', () => {
    expect(lbaToMsf(0)).toEqual([0, 2, 0]);
    expect(msfToLba(0, 2, 0)).toBe(0);
  });

  it('handles second and minute boundaries', () => {
    expect(lbaToMsf(73)).toEqual([0, 2, 73]);
    expect(lbaToMsf(75)).toEqual([0, 3, 0]);
    expect(lbaToMsf(4500 - 150)).toEqual([1, 0, 0]);
    expect(msfToLba(1, 0, 0)).toBe(4350);
  });

  it('round-trips LBA and MSF', () => {
    for (const lba of [-150, -1, 0, 1, 74, 75, 1234, 333000]) {
      const [m, s, f] = lbaToMsf(lba);
      expect(msfToLba(m, s, f)).toBe(lba);
    }
  });

  it('converts BCD both ways', () => {
    expect(toBcd(0)).toBe(0x00);
    expect(toBcd(7)).toBe(0x07);
    expect(toBcd(59)).toBe(0x59);
    expect(fromBcd(0x59)).toBe(59);
    expect(fromBcd(0x07)).toBe(7);
    for (let v = 0; v < 100; v++) expect(fromBcd(toBcd(v))).toBe(v);
  });
});

describe('loadDisc with cue sheets', () => {
  it('handles a single-bin cue with data and audio tracks and INDEX 00/01', () => {
    const bin = makeBin(20, 5);
    const cue = [
      'FILE "game.bin" BINARY',
      'TRACK 01 MODE2/2352',
      '  INDEX 01 00:00:00',
      'TRACK 02 AUDIO',
      '  INDEX 00 00:00:12',
      '  INDEX 01 00:00:15',
      '',
    ].join('\r\n');
    const disc = loadDisc([
      { name: 'game.cue', data: enc(cue) },
      { name: 'game.bin', data: bin },
    ]);

    expect(disc.leadOutLba).toBe(20);
    expect(disc.tracks).toEqual([
      { number: 1, isAudio: false, startLba: 0, length: 15 },
      { number: 2, isAudio: true, startLba: 15, length: 5 },
    ]);

    for (const lba of [0, 5, 13, 14, 15, 19]) {
      const { ok, out } = readRaw(disc, lba);
      expect(ok).toBe(true);
      expectSectorOf(out, bin, lba);
    }
  });

  it('lays out multiple bin files with a virtual PREGAP and case/directory-insensitive names', () => {
    const a = makeBin(10, 1);
    const b = makeBin(8, 2);
    const cue = [
      'FILE "sub/Track_A.BIN" BINARY',
      'TRACK 01 MODE1/2352',
      '  INDEX 01 00:00:00',
      'FILE "TRACK_B.bin" BINARY',
      'TRACK 02 MODE2/2352',
      '  PREGAP 00:00:02',
      '  INDEX 01 00:00:00',
    ].join('\n');
    const disc = loadDisc([
      { name: 'track_a.bin', data: a },
      { name: 'track_b.BIN', data: b },
      { name: 'multi.cue', data: enc(cue) },
    ]);

    expect(disc.leadOutLba).toBe(20);
    expect(disc.tracks).toEqual([
      { number: 1, isAudio: false, startLba: 0, length: 12 },
      { number: 2, isAudio: false, startLba: 12, length: 8 },
    ]);

    expectSectorOf(readRaw(disc, 0).out, a, 0);
    expectSectorOf(readRaw(disc, 9).out, a, 9);

    // Pregap sectors exist on disc but are not in any file: zero and false.
    for (const lba of [10, 11]) {
      const { ok, out } = readRaw(disc, lba);
      expect(ok).toBe(false);
      expect(out.every((v) => v === 0)).toBe(true);
    }

    expectSectorOf(readRaw(disc, 12).out, b, 0);
    expectSectorOf(readRaw(disc, 19).out, b, 7);
  });

  it('uses the single supplied file when the cue names a missing file', () => {
    const bin = makeBin(4, 9);
    const cue = 'FILE "nope.bin" BINARY\nTRACK 01 MODE1/2352\nINDEX 01 00:00:00\n';
    const disc = loadDisc([
      { name: 'x.cue', data: enc(cue) },
      { name: 'real.bin', data: bin },
    ]);
    expect(disc.leadOutLba).toBe(4);
    expectSectorOf(readRaw(disc, 3).out, bin, 3);
  });

  it('throws a clear error when a referenced file is missing', () => {
    const cue = 'FILE "missing.bin" BINARY\nTRACK 01 MODE1/2352\nINDEX 01 00:00:00\n';
    expect(() =>
      loadDisc([
        { name: 'x.cue', data: enc(cue) },
        { name: 'one.bin', data: makeBin(2) },
        { name: 'two.bin', data: makeBin(2) },
      ]),
    ).toThrow(/missing\.bin/);
  });

  it('places LBA 0 at INDEX 01 when track 1 starts with an INDEX 00 pregap in the file', () => {
    const bin = makeBin(200, 3);
    const cue = 'FILE "d.bin" BINARY\nTRACK 01 MODE2/2352\nINDEX 00 00:00:00\nINDEX 01 00:02:00\n';
    const disc = loadDisc([
      { name: 'd.cue', data: enc(cue) },
      { name: 'd.bin', data: bin },
    ]);
    expect(disc.tracks[0].startLba).toBe(0);
    expect(disc.leadOutLba).toBe(50);
    expectSectorOf(readRaw(disc, 0).out, bin, 150);
    expect(readRaw(disc, -1).ok).toBe(false);
  });
});

describe('loadDisc without a cue sheet', () => {
  it('treats a raw .bin as one MODE2/2352 data track', () => {
    const bin = makeBin(4, 7);
    const disc = loadDisc([{ name: 'disc.bin', data: bin }]);
    expect(disc.tracks).toEqual([{ number: 1, isAudio: false, startLba: 0, length: 4 }]);
    expect(disc.leadOutLba).toBe(4);
    for (let s = 0; s < 4; s++) {
      const { ok, out } = readRaw(disc, s);
      expect(ok).toBe(true);
      expectSectorOf(out, bin, s);
    }
  });

  it('synthesises raw sectors for a 2048-byte ISO', () => {
    const sectors = 80;
    const data = new Uint8Array(sectors * COOKED);
    for (let s = 0; s < sectors; s++) {
      for (let j = 0; j < COOKED; j++) data[s * COOKED + j] = (s * 13 + j) & 0xff;
    }
    const disc = loadDisc([{ name: 'game.iso', data }]);
    expect(disc.leadOutLba).toBe(sectors);
    expect(disc.tracks).toEqual([{ number: 1, isAudio: false, startLba: 0, length: sectors }]);

    const { ok, out } = readRaw(disc, 0);
    expect(ok).toBe(true);
    // Sync pattern.
    expect(out[0]).toBe(0x00);
    for (let i = 1; i <= 10; i++) expect(out[i]).toBe(0xff);
    expect(out[11]).toBe(0x00);
    // MSF of LBA 0 is 00:02:00 (BCD), mode 2.
    expect([out[12], out[13], out[14]]).toEqual([0x00, 0x02, 0x00]);
    expect(out[15]).toBe(2);
    // Mode 2 Form 1 subheader, repeated twice.
    expect(Array.from(out.subarray(16, 24))).toEqual([0, 0, 8, 0, 0, 0, 8, 0]);
    // Data, then zero fill.
    expect(Array.from(out.subarray(24, 24 + COOKED))).toEqual(Array.from(data.subarray(0, COOKED)));
    expect(out.subarray(24 + COOKED).every((v) => v === 0)).toBe(true);

    // LBA 75 is MSF 00:03:00.
    const r75 = readRaw(disc, 75);
    expect([r75.out[12], r75.out[13], r75.out[14]]).toEqual([0x00, 0x03, 0x00]);
    expect(Array.from(r75.out.subarray(24, 24 + COOKED))).toEqual(
      Array.from(data.subarray(75 * COOKED, 76 * COOKED)),
    );
    // LBA 74 is MSF 00:02:74.
    const r74 = readRaw(disc, 74);
    expect([r74.out[12], r74.out[13], r74.out[14]]).toEqual([0x00, 0x02, 0x74]);
  });

  it('rejects an image whose size is not a sector multiple', () => {
    expect(() => loadDisc([{ name: 'bad.bin', data: new Uint8Array(1000) }])).toThrow();
  });
});

describe('readSector range handling', () => {
  it('returns false and zero-fills out-of-range sectors', () => {
    const disc = loadDisc([{ name: 'disc.bin', data: makeBin(3) }]);
    for (const lba of [-1, -150, 3, 1000]) {
      const { ok, out } = readRaw(disc, lba);
      expect(ok).toBe(false);
      expect(out.every((v) => v === 0)).toBe(true);
    }
    expect(readRaw(disc, 2).ok).toBe(true);
  });
});

describe('subchannel files', () => {
  const sbi = new Uint8Array([0x53, 0x42, 0x49, 0, 0x03, 0x08, 0x05, 1, ...new Array(10).fill(0xff), 0x03, 0x09, 0x56, 1, ...new Array(10).fill(0)]);

  it('lists the sectors of an .sbi file', () => {
    expect([...parseSubQFile('game.sbi', sbi)]).toEqual([msfToLba(3, 8, 5), msfToLba(3, 9, 56)]);
  });

  it('lists the sectors of an .lsd file', () => {
    const lsd = new Uint8Array([0x03, 0x08, 0x05, ...new Array(12).fill(0xff)]);
    expect([...parseSubQFile('game.lsd', lsd)]).toEqual([msfToLba(3, 8, 5)]);
  });

  it('rejects a file that is not SBI', () => {
    expect(() => parseSubQFile('game.sbi', new Uint8Array([1, 2, 3, 4, 5]))).toThrow();
  });

  it('attaches the list to the disc and keeps the image loadable', () => {
    const disc = loadDisc([{ name: 'game.bin', data: makeBin(4) }, { name: 'game.sbi', data: sbi }]);
    expect(disc.badSubQ?.has(msfToLba(3, 8, 5))).toBe(true);
    expect(readRaw(disc, 0).ok).toBe(true);
    expect(loadDisc([{ name: 'game.bin', data: makeBin(4) }]).badSubQ).toBeUndefined();
  });
});
