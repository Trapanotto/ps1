import { describe, it, expect } from 'vitest';
import { Scheduler } from '../src/core/scheduler';
import { Interrupts } from '../src/core/irq';
import { Gpu } from '../src/core/gpu/gpu';
import { Irq } from '../src/core/types';
import type { VideoTimingSink } from '../src/core/types';

class Sink implements VideoTimingSink {
  hb: boolean[] = [];
  vb: boolean[] = [];
  div = 0;
  hblank(a: boolean) {
    this.hb.push(a);
  }
  vblank(a: boolean) {
    this.vb.push(a);
  }
  setDotClockDivider(d: number) {
    this.div = d;
  }
}

function make() {
  const sched = new Scheduler();
  const irq = new Interrupts();
  const sink = new Sink();
  const gpu = new Gpu(sched, irq, sink);
  return { sched, irq, sink, gpu };
}

const GP0 = 0x1f801810;
const GP1 = 0x1f801814;
const xy = (x: number, y: number) => ((y & 0xffff) << 16) | (x & 0xffff);

function w0(g: Gpu, ...words: number[]) {
  for (const w of words) g.write(GP0, 4, w >>> 0);
}

describe('GPU rasterizer', () => {
  it('fill rect', () => {
    const { gpu } = make();
    w0(gpu, 0x02ff0000, xy(16, 8), xy(32, 4)); // blue-ish: r=0,g=0,b=0xff
    expect(gpu.vram[8 * 1024 + 16]).toBe(31 << 10);
    expect(gpu.vram[11 * 1024 + 47]).toBe(31 << 10);
    expect(gpu.vram[12 * 1024 + 16]).toBe(0);
    expect(gpu.vram[8 * 1024 + 48]).toBe(0);
  });

  it('flat triangle obeys top-left fill rule', () => {
    const { gpu } = make();
    w0(gpu, 0xe3000000, 0xe4000000 | (255 | (255 << 10))); // area 0..255
    w0(gpu, 0x20ffffff, xy(0, 0), xy(4, 0), xy(0, 4));
    const v = gpu.vram;
    // row 0: x 0..3 (top edge included, right edge hypotenuse x+y<4 -> x<4)
    expect(v[0]).toBe(0x7fff);
    expect(v[3]).toBe(0x7fff);
    expect(v[4]).toBe(0);
    // row 3: only x=0 (hypotenuse x+y=4 excluded)
    expect(v[3 * 1024 + 0]).toBe(0x7fff);
    expect(v[3 * 1024 + 1]).toBe(0);
    // row 4 is the bottom edge: excluded
    expect(v[4 * 1024]).toBe(0);
    // total pixel count = 4+3+2+1 = 10
    let n = 0;
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) if (v[y * 1024 + x]) n++;
    expect(n).toBe(10);
  });

  it('CPU->VRAM->CPU round trip', () => {
    const { gpu } = make();
    w0(gpu, 0xa0000000, xy(100, 50), xy(3, 2));
    w0(gpu, 0x00020001, 0x00040003, 0x00060005);
    expect(gpu.vram[50 * 1024 + 100]).toBe(1);
    expect(gpu.vram[51 * 1024 + 102]).toBe(6);
    w0(gpu, 0xc0000000, xy(100, 50), xy(3, 2));
    expect((gpu.read(GP1, 4) >>> 27) & 1).toBe(1);
    expect(gpu.read(GP0, 4)).toBe(0x00020001);
    expect(gpu.read(GP0, 4)).toBe(0x00040003);
    expect(gpu.read(GP0, 4)).toBe(0x00060005);
    expect((gpu.read(GP1, 4) >>> 27) & 1).toBe(0);
  });

  it('textured rect with 4bpp CLUT', () => {
    const { gpu } = make();
    // CLUT at (0,480): index1 = red, index2 = green
    gpu.vram[480 * 1024 + 1] = 0x001f; // red
    gpu.vram[480 * 1024 + 2] = 0x03e0; // green
    // texture at texpage x=64 y=0, 4bpp: u=0..3 -> indices 1,2,0,2 in the first halfword
    gpu.vram[64] = 0x2021;
    w0(gpu, 0xe3000000, 0xe4000000 | (255 | (255 << 10)));
    w0(gpu, 0xe1000001); // texpage x=64, 4bpp
    const clut = (480 << 6) | 0;
    w0(gpu, 0x64808080, xy(10, 10), (clut << 16) | 0x0000, xy(4, 1));
    const v = gpu.vram;
    // 0x808080 modulation: texel*128>>4>>3 == texel (5-bit) -> unchanged
    expect(v[10 * 1024 + 10]).toBe(0x001f);
    expect(v[10 * 1024 + 11]).toBe(0x03e0);
    expect(v[10 * 1024 + 12]).toBe(0x0000); // idx 0 transparent
    expect(v[10 * 1024 + 13]).toBe(0x03e0);
  });

  it('semi-transparency modes', () => {
    const modes: [number, number][] = [
      [0, (10 + 20) >> 1],
      [1, 30],
      [2, 10],
      [3, 20 + (10 >> 2)],
    ];
    for (const [m, exp] of modes) {
      const { gpu } = make();
      gpu.vram[0] = 20 | (20 << 5) | (20 << 10);
      w0(gpu, 0xe1000000 | (m << 5));
      // flat semi rect 1x1 at 0,0 with colour 10<<3
      const c = 10 << 3;
      w0(gpu, 0x62000000 | c | (c << 8) | (c << 16), xy(0, 0), xy(1, 1));
      // size variable: rect with w=1 h=1
      const p = gpu.vram[0];
      expect(p & 31).toBe(exp);
      expect((p >> 10) & 31).toBe(exp);
    }
  });

  it('mask bit set / check', () => {
    const { gpu } = make();
    w0(gpu, 0xe3000000, 0xe4000000 | (255 | (255 << 10)));
    w0(gpu, 0xe6000003);
    w0(gpu, 0x60ffffff, xy(5, 5), xy(2, 1));
    expect(gpu.vram[5 * 1024 + 5]).toBe(0xffff);
    gpu.vram[5 * 1024 + 6] = 0x8000 | 0x1234;
    w0(gpu, 0x600000ff, xy(5, 5), xy(2, 1));
    expect(gpu.vram[5 * 1024 + 6]).toBe(0x9234);
    expect(gpu.vram[5 * 1024 + 5]).toBe(0xffff);
  });

  it('gouraud triangle and drawing offset', () => {
    const { gpu } = make();
    w0(gpu, 0xe5000000 | 10 | (20 << 11));
    w0(gpu, 0xe3000000, 0xe4000000 | (255 | (255 << 10)));
    w0(gpu, 0x300000ff, xy(0, 0), 0x0000ff00, xy(8, 0), 0x00ff0000, xy(0, 8));
    expect(gpu.vram[20 * 1024 + 10] & 31).toBeGreaterThan(24);
  });
});

describe('GPU timing', () => {
  it('vblank IRQ spacing is exact with no drift', () => {
    const { sched, irq, gpu, sink } = make();
    const times: number[] = [];
    gpu.onVblank = () => times.push(sched.now);
    irq.mask = 1;
    // advance in odd chunks like a CPU would
    const end = 571212.0909 * 60 * 1 + 100;
    while (sched.now < end) {
      sched.now += 7;
      if (sched.now >= sched.next) sched.dispatch();
    }
    expect(times.length).toBeGreaterThanOrEqual(60);
    expect(irq.stat & (1 << Irq.VBLANK)).not.toBe(0);
    const frameCpu = (3413 * 263 * 7) / 11;
    // vblank starts at line 256 of the 263-line frame
    const first = (256 * 3413 * 7) / 11;
    for (let i = 0; i < 60; i++) {
      const exp = first + i * frameCpu;
      expect(times[i]).toBeGreaterThanOrEqual(exp);
      expect(times[i]).toBeLessThan(exp + 8);
    }
    expect(sink.vb.filter((v) => v).length).toBeGreaterThanOrEqual(60);
    // hblank toggles twice per line
    expect(sink.hb.length).toBeGreaterThan(263 * 2 * 59);
    expect(sink.div).toBe(10);
  });

  it('hblank edges reach the timers with their exact time even when dispatched late', () => {
    const sched = new Scheduler();
    const irq = new Interrupts();
    const edges: [boolean, number][] = [];
    const sink: VideoTimingSink = {
      hblank: (a, t) => edges.push([a, t ?? NaN]),
      vblank: () => {},
      setDotClockDivider: () => {},
    };
    new Gpu(sched, irq, sink);
    edges.length = 0;
    while (sched.now < 30000) {
      sched.now += 37; // a long instruction: dispatch comes up to 36 cycles late
      if (sched.now >= sched.next) sched.dispatch();
    }
    const starts = edges.filter((e) => e[0]).map((e) => e[1]);
    const line = (3413 * 7) / 11;
    expect(starts.length).toBeGreaterThan(10);
    for (let i = 1; i < starts.length; i++) expect(starts[i] - starts[i - 1]).toBeCloseTo(line, 6);
    for (const [, t] of edges) expect(t).toBeLessThanOrEqual(sched.now);
  });

  it('GP1(00h) makes GPUSTAT 14802000h: the odd-line bit is clear until the next scanline', () => {
    const { gpu, sched } = make();
    const line = (3413 * 7) / 11;
    sched.now = Math.ceil(line * 21 + 100); // inside odd line 21
    expect(gpu.read(GP1, 4) >>> 31).toBe(1);
    gpu.write(GP1, 4, 0);
    expect(gpu.read(GP1, 4) >>> 0).toBe(0x14802000);
    sched.now = Math.ceil(line * 23 + 100);
    expect(gpu.read(GP1, 4) >>> 31).toBe(1);
  });

  it('dot clock divider follows display mode', () => {
    const { gpu, sink } = make();
    gpu.write(GP1, 4, 0x08000001);
    expect(sink.div).toBe(8);
    gpu.write(GP1, 4, 0x08000040);
    expect(sink.div).toBe(7);
    gpu.write(GP1, 4, 0x08000003);
    expect(sink.div).toBe(4);
    gpu.write(GP1, 4, 0x08000008);
    expect(gpu.isPal).toBe(true);
  });

  it('renders 15-bit display', () => {
    const { gpu } = make();
    gpu.write(GP1, 4, 0x03000000);
    gpu.write(GP1, 4, 0x06000000 | 0x260 | (0xc60 << 12));
    gpu.write(GP1, 4, 0x07000000 | 0x10 | (0x100 << 10));
    gpu.vram[0] = 0x001f;
    const out = new Uint32Array(640 * 512);
    const f = gpu.renderFrame(out);
    expect(f.width).toBe(256);
    expect(f.blank).toBe(false);
    expect(out[0]).toBe(0xff0000ff);
  });
});

describe('GPU hardware quirks', () => {
  it('overlapping VRAM copy latches whole lines', () => {
    const { gpu } = make();
    for (let i = 0; i < 8; i++) gpu.vram[i] = i + 1;
    w0(gpu, 0x80000000, xy(0, 0), xy(1, 0), xy(8, 1)); // shift right by one
    expect(Array.from(gpu.vram.subarray(0, 9))).toEqual([1, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('CLUT is cached until the CLUT attribute changes or the cache is cleared', () => {
    const { gpu } = make();
    gpu.vram[10 * 1024 + 0] = 0x001f; // CLUT at y=10: entry 0 red
    w0(gpu, 0xe4000000 | 1023 | (511 << 10));
    const clut = (10 << 6) | 0;
    const draw = () => w0(gpu, 0x65808080, xy(100, 100), (clut << 16) | 0, xy(1, 1));
    gpu.vram[0] = 0;
    draw();
    expect(gpu.vram[100 * 1024 + 100]).toBe(0x001f);
    gpu.vram[10 * 1024 + 0] = 0x03e0;
    w0(gpu, 0x65808080, xy(101, 100), (clut << 16) | 0, xy(1, 1));
    expect(gpu.vram[100 * 1024 + 101]).toBe(0x001f); // stale red, not green
    w0(gpu, 0x01000000);
    w0(gpu, 0x65808080, xy(102, 100), (clut << 16) | 0, xy(1, 1));
    expect(gpu.vram[100 * 1024 + 102]).toBe(0x03e0);
  });

  it('texture-disable bit appears in GPUSTAT only when allowed', () => {
    const { gpu } = make();
    w0(gpu, 0xe1000800);
    expect(gpu.gpuStat() & 0x8000).toBe(0);
    gpu.write(GP1, 4, 0x09000001);
    w0(gpu, 0xe1000800);
    expect(gpu.gpuStat() & 0x8000).toBe(0x8000);
  });

  it('busy time makes GPUSTAT not ready and stalls on a full FIFO', () => {
    const { gpu, sched } = make();
    w0(gpu, 0x02000000, xy(0, 0), xy(1024, 512));
    expect(gpu.gpuStat() & (1 << 26)).toBe(0);
    sched.now += 100000;
    expect(gpu.gpuStat() & (1 << 26)).not.toBe(0);
  });
});
