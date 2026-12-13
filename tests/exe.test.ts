import { describe, it, expect } from 'vitest';
import { parseExe } from '../src/core/exe';

function writeU32(d: Uint8Array, off: number, v: number): void {
  d[off] = v & 0xff;
  d[off + 1] = (v >>> 8) & 0xff;
  d[off + 2] = (v >>> 16) & 0xff;
  d[off + 3] = (v >>> 24) & 0xff;
}

function makeExe(payload: Uint8Array, fields: Partial<Record<'pc' | 'gp' | 'loadAddr' | 'fileSize' | 'stackBase' | 'stackOffset', number>> = {}): Uint8Array {
  const d = new Uint8Array(0x800 + payload.length);
  const magic = 'PS-X EXE';
  for (let i = 0; i < magic.length; i++) d[i] = magic.charCodeAt(i);
  writeU32(d, 0x10, fields.pc ?? 0x80010000);
  writeU32(d, 0x14, fields.gp ?? 0x80020000);
  writeU32(d, 0x18, fields.loadAddr ?? 0x80010000);
  writeU32(d, 0x1c, fields.fileSize ?? payload.length);
  writeU32(d, 0x30, fields.stackBase ?? 0x801fff00);
  writeU32(d, 0x34, fields.stackOffset ?? 0x00000100);
  d.set(payload, 0x800);
  return d;
}

describe('parseExe', () => {
  it('parses header fields and payload', () => {
    const payload = Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const exe = parseExe(makeExe(payload));
    expect(exe.pc).toBe(0x80010000);
    expect(exe.gp).toBe(0x80020000);
    expect(exe.loadAddr).toBe(0x80010000);
    expect(exe.sp).toBe(0x801fff00 + 0x100);
    expect(Array.from(exe.data)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('leaves sp at 0 when the stack base is 0', () => {
    const exe = parseExe(makeExe(new Uint8Array(4), { stackBase: 0, stackOffset: 0x1234 }));
    expect(exe.sp).toBe(0);
  });

  it('keeps unsigned values for high addresses', () => {
    const exe = parseExe(makeExe(new Uint8Array(4), { pc: 0xbfc00000, gp: 0xffffffff }));
    expect(exe.pc).toBe(0xbfc00000);
    expect(exe.gp).toBe(0xffffffff);
  });

  it('truncates the payload to the file size field', () => {
    const payload = new Uint8Array(16).map((_, i) => i);
    const exe = parseExe(makeExe(payload, { fileSize: 5 }));
    expect(Array.from(exe.data)).toEqual([0, 1, 2, 3, 4]);
  });

  it('limits the payload to the bytes actually present', () => {
    const d = makeExe(new Uint8Array(8), { fileSize: 0x1000 });
    const exe = parseExe(d);
    expect(exe.data.length).toBe(8);
  });

  it('rejects a bad magic', () => {
    const d = makeExe(new Uint8Array(4));
    d[0] = 0x50 ^ 0x20; // corrupt the 'P'
    expect(() => parseExe(d)).toThrow();
  });

  it('rejects data shorter than the header', () => {
    expect(() => parseExe(new Uint8Array(0x100))).toThrow();
  });
});
