import type { PsxExe } from './types';

const HEADER_SIZE = 0x800;
const MAGIC = 'PS-X EXE';

function u32(d: Uint8Array, o: number): number {
  return (d[o] | (d[o + 1] << 8) | (d[o + 2] << 16) | (d[o + 3] << 24)) >>> 0;
}

/** Parses a PS-X EXE file (2 KiB header followed by the program image). */
export function parseExe(data: Uint8Array): PsxExe {
  if (data.length < HEADER_SIZE) {
    throw new Error(`PS-X EXE too short: ${data.length} bytes`);
  }
  for (let i = 0; i < MAGIC.length; i++) {
    if (data[i] !== MAGIC.charCodeAt(i)) {
      throw new Error('Not a PS-X EXE file (bad magic)');
    }
  }

  const pc = u32(data, 0x10);
  const gp = u32(data, 0x14);
  const loadAddr = u32(data, 0x18);
  const fileSize = u32(data, 0x1c);
  const stackBase = u32(data, 0x30);
  const stackOffset = u32(data, 0x34);
  const sp = stackBase !== 0 ? (stackBase + stackOffset) >>> 0 : 0;

  const length = Math.min(fileSize, data.length - HEADER_SIZE);
  const image = data.slice(HEADER_SIZE, HEADER_SIZE + length);

  return { pc, gp, sp, loadAddr, data: image };
}
