import { describe, expect, it } from 'vitest';
import { BIOS_SIZE, Psx } from '../src/core/psx';
import { CPU_HZ } from '../src/core/types';

/** Minimal fake BIOS: optional program at the reset vector, then an endless loop. */
function fakeBios(words: number[] = []): Uint8Array {
  const bios = new Uint8Array(BIOS_SIZE);
  const view = new DataView(bios.buffer);
  const loopIndex = words.length;
  const program = [
    ...words,
    0x08000000 | (((0xbfc00000 + loopIndex * 4) >>> 2) & 0x03ffffff), // j self
    0x00000000, // nop
  ];
  program.forEach((w, i) => view.setUint32(i * 4, w >>> 0, true));
  return bios;
}

describe('Psx integration', () => {
  it('runs whole frames with NTSC timing and produces audio at 44.1 kHz', () => {
    let samples = 0;
    const psx = new Psx(fakeBios(), { push: () => void samples++ });
    const frames = 60;
    psx.runFrame(); // align to the first vblank
    const start = psx.sched.now;
    const startSamples = samples;
    for (let i = 0; i < frames; i++) psx.runFrame();
    const elapsed = psx.sched.now - start;
    // NTSC: 263 lines * 3413 video cycles * 7/11 CPU cycles per frame.
    const expected = (frames * 263 * 3413 * 7) / 11;
    expect(Math.abs(elapsed - expected)).toBeLessThan(200);
    expect(Math.abs(samples - startSamples - elapsed / 768)).toBeLessThanOrEqual(1);
    expect(elapsed / CPU_HZ).toBeCloseTo(frames / 59.83, 1);
  });

  it('executes BIOS code that writes RAM and renders a frame', () => {
    const psx = new Psx(fakeBios([
      0x3c081234, // lui t0, 0x1234
      0x35085678, // ori t0, t0, 0x5678
      0x3c098001, // lui t1, 0x8001
      0xad280000, // sw t0, 0(t1)
    ]), { push: () => {} });
    psx.runFrame();
    const view = new DataView(psx.ram.buffer);
    expect(view.getUint32(0x10000, true)).toBe(0x12345678);
    const out = new Uint32Array(640 * 512);
    const frame = psx.renderFrame(out);
    expect(frame.width).toBeGreaterThan(0);
    expect(frame.height).toBeGreaterThan(0);
  });

  it('survives reset and keeps running', () => {
    const psx = new Psx(fakeBios(), { push: () => {} });
    psx.runFrame();
    psx.reset();
    expect(psx.sched.now).toBe(0);
    psx.runFrame();
    expect(psx.sched.now).toBeGreaterThan(0);
  });
});
