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

  it('textured pixels write the texel bit 15 as mask bit, which a later mask-checked primitive respects', () => {
    const { gpu } = make();
    w0(gpu, 0xe3000000, 0xe4000000 | (255 | (255 << 10)));
    // 15-bit texture at texpage x=64: texel 0 opaque white with STP, texel 1 red without STP
    gpu.vram[64] = 0xffff;
    gpu.vram[65] = 0x001f;
    w0(gpu, 0xe1000100 | 1); // texpage x=64, 15bpp
    w0(gpu, 0x65000000, xy(10, 10), 0, xy(2, 1)); // raw textured rect 2x1, not semi-transparent
    expect(gpu.vram[10 * 1024 + 10]).toBe(0xffff);
    expect(gpu.vram[10 * 1024 + 11]).toBe(0x001f);
    // untextured pixels never carry a mask bit unless E6 forces it
    w0(gpu, 0x6000ff00, xy(12, 10), xy(1, 1));
    expect(gpu.vram[10 * 1024 + 12]).toBe(0x03e0);
    // mask check: the pixel with the texel-copied mask bit is kept
    w0(gpu, 0xe6000002);
    w0(gpu, 0x60ff0000, xy(10, 10), xy(3, 1));
    expect(gpu.vram[10 * 1024 + 10]).toBe(0xffff);
    expect(gpu.vram[10 * 1024 + 11]).toBe(0x7c00);
    expect(gpu.vram[10 * 1024 + 12]).toBe(0x7c00);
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

  it('centres the 224-line PAL range 0x33..0x113 in the 256-line frame', () => {
    const { gpu } = make();
    gpu.write(GP1, 4, 0x03000000);
    gpu.write(GP1, 4, 0x08000009); // 320 wide, PAL
    gpu.write(GP1, 4, 0x06000000 | 0x270 | (0xc70 << 12));
    gpu.write(GP1, 4, 0x07000000 | 0x33 | (0x113 << 10));
    for (let i = 0; i < 320 * 256; i++) gpu.vram[(i >> 8) * 1024 + (i & 255)] = 0x001f;
    const out = new Uint32Array(640 * 512);
    const f = gpu.renderFrame(out);
    expect([f.width, f.height]).toEqual([320, 256]);
    const rowSet = (y: number) => out[y * 320 + 160] === 0xff0000ff;
    expect(rowSet(15)).toBe(false);
    expect(rowSet(16)).toBe(true);
    expect(rowSet(239)).toBe(true);
    expect(rowSet(240)).toBe(false);
  });

  it('480-line output only with interlace + 480 lines (GP1(08h) bits 5 and 2), both fields woven from VRAM', () => {
    const { gpu } = make();
    gpu.write(GP1, 4, 0x03000000);
    gpu.write(GP1, 4, 0x06000000 | 0x260 | (0xc60 << 12));
    gpu.write(GP1, 4, 0x07000000 | 0x10 | (0x100 << 10)); // NTSC lines 16..256 = whole 240-line frame
    for (let y = 0; y < 512; y++) gpu.vram[y * 1024] = y & 1 ? 0x03e0 : 0x001f; // even rows red, odd green
    const out = new Uint32Array(640 * 512);
    gpu.write(GP1, 4, 0x08000027); // 640, 480 lines, interlace
    let f = gpu.renderFrame(out);
    expect([f.width, f.height]).toEqual([640, 480]);
    expect(out[0]).toBe(0xff0000ff);
    expect(out[640]).toBe(0xff00ff00);
    expect(out[479 * 640]).toBe(0xff00ff00);
    gpu.write(GP1, 4, 0x08000007); // 480-line bit without interlace: 240 lines
    f = gpu.renderFrame(out);
    expect([f.width, f.height]).toEqual([640, 240]);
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

describe('GPU poly-lines', () => {
  it('an all-zero colour word in a gouraud poly-line keeps the colour latch (last flat poly-line vertex word)', () => {
    const { gpu } = make();
    // flat poly-line leaves its last vertex word (colour 0x6400d2) behind
    w0(gpu, 0xe3000000, 0xe4000000 | (511 << 10) | 1023);
    w0(gpu, 0x4e0000aa, xy(0xd2, 0x64), xy(0xf2, 0x64), xy(0xf2, 0x84), xy(0xd2, 0x64), 0x55555555);
    // gouraud poly-line whose last colour word is zero
    w0(gpu, 0x5c0000ff, xy(10, 10), 0x00ff00, xy(10, 20), 0x000000, xy(20, 20), 0x55555555);
    // end vertex (20,20) takes the latched colour R=0xd2 (26 in 5 bit), not black
    expect(gpu.vram[20 * 1024 + 19] & 31).toBeGreaterThan(20);
  });
});

describe('GPU DMA / busy timing', () => {
  it('a DMA burst faster than the CPU->VRAM FIFO drains loses words: the transfer stays open (GPUSTAT.26 = 0)', () => {
    const fill = (gap: number) => {
      const { gpu, sched } = make();
      w0(gpu, 0xa0000000, xy(0, 0), xy(256, 1)); // 128 words
      for (let i = 0; i < 128; i++) {
        gpu.dmaWrite(0x7fff7fff);
        sched.now += gap;
      }
      sched.now += 1000;
      return gpu.gpuStat() & (1 << 26);
    };
    expect(fill(1.0625)).toBe(0); // sync mode 0 rate: 128 x (1 - 1.0625/1.25) = 19 > 16 words
    expect(fill(1.25)).not.toBe(0); // drained as fast as it arrives: complete
  });

  it('DREQ for an image-data block does not wait for the CPU->VRAM FIFO (a full FIFO loses words)', () => {
    const { gpu, sched } = make();
    w0(gpu, 0xa0000000, xy(0, 0), xy(64, 1));
    for (let i = 0; i < 16; i++) gpu.dmaWrite(0);
    expect(gpu.dmaReadyAt(16)).toBe(sched.now);
    expect(gpu.dmaReadyAt(4)).toBe(sched.now);
  });

  it('GPUSTAT.28 is 0 while a command executes', () => {
    const { gpu, sched } = make();
    expect(gpu.gpuStat() & (1 << 28)).not.toBe(0);
    w0(gpu, 0x02000000, xy(0, 0), xy(320, 240));
    expect(gpu.gpuStat() & (1 << 28)).toBe(0);
    sched.now += 10000;
    expect(gpu.gpuStat() & (1 << 28)).not.toBe(0);
  });

  it('320x240 draw times match gpu/bandwidth (GPU ticks x 7/11 CPU clks)', () => {
    const busy = (...words: number[]) => {
      const { gpu, sched } = make();
      w0(gpu, 0xe3000000, 0xe4000000 | (511 << 10) | 1023);
      const t0 = sched.now;
      w0(gpu, ...words);
      let t = t0;
      while (!(gpu.gpuStat() & (1 << 26))) sched.now = ++t;
      return ((t - t0) * 11) / 7;
    };
    // flat rectangle: 46 + 240 x 7.8 + 76800 x 0.8114
    expect(busy(0x60000000, xy(0, 0), xy(320, 240))).toBeCloseTo(64235, -1);
    // flat quad: 46 + 479 spans x 4.09 + 76800 x 0.8226
    expect(busy(0x28000000, xy(0, 0), xy(320, 0), xy(0, 240), xy(320, 240))).toBeCloseTo(65181, -1);
    // fill: 46 + 240 x (320/8 + 0.525)
    expect(busy(0x02000000, xy(0, 0), xy(320, 240))).toBeCloseTo(9772, -1);
  });
});

describe('GPU register level (Amidog psxtest_gpu)', () => {
  const rd = (g: Gpu) => g.read(GP0, 4) >>> 0;
  const stat = (g: Gpu) => g.read(GP1, 4) >>> 0;
  const info = (g: Gpu, n: number) => g.write(GP1, 4, 0x10000000 | n);
  const latch = (g: Gpu, pix: number) => {
    // VRAM write of two words, then read them back through GPUREAD: once a multi-word transfer is done the
    // GPUREAD latch holds its first word (a one-word transfer leaves the old value)
    w0(g, 0xa0000000, xy(0, 0), xy(4, 1), pix >>> 0, pix >>> 0);
    w0(g, 0xc0000000, xy(0, 0), xy(4, 1));
    expect(rd(g)).toBe(pix >>> 0);
    expect(rd(g)).toBe(pix >>> 0);
  };

  it('GP1(10h) E2..E4 info replaces only its 20 bits of the GPUREAD latch, E5 its 22 bits', () => {
    const { gpu } = make();
    w0(gpu, 0xe2000000 | 0x12345, 0xe3000000 | 0xabcde, 0xe4000000 | 0x54321, 0xe5000000 | 0x155555);
    latch(gpu, 0xffffffff);
    info(gpu, 2);
    expect(rd(gpu)).toBe(0xfff12345 >>> 0);
    latch(gpu, 0xffffffff);
    info(gpu, 3);
    expect(rd(gpu)).toBe(0xfffabcde);
    latch(gpu, 0xffffffff);
    info(gpu, 4);
    expect(rd(gpu)).toBe(0xfff54321);
    latch(gpu, 0xffffffff);
    info(gpu, 5);
    expect(rd(gpu)).toBe((0xffc00000 | 0x155555) >>> 0);
  });

  it('GP1(10h) index uses 4 bits: 7 is the GPU type, 8 and every unused index read 0, 10h..1Fh mirror 0..Fh only for 2..7', () => {
    const { gpu } = make();
    w0(gpu, 0xe2000000 | 0x12345);
    for (const n of [0, 1, 6, 8, 9, 0xa, 0xf, 0x10, 0x18, 0x1f]) {
      latch(gpu, 0x12345678);
      info(gpu, n);
      expect(rd(gpu), `index ${n}`).toBe(0);
    }
    for (const n of [7, 0x17]) {
      latch(gpu, 0x12345678);
      info(gpu, n);
      expect(rd(gpu)).toBe(2);
    }
    latch(gpu, 0);
    info(gpu, 0x12);
    expect(rd(gpu)).toBe(0x12345);
  });

  it('GPUSTAT bits 26 and 28: not ready after the first word of a poly-line, still not ready while it is open', () => {
    const { gpu, sched } = make();
    expect((stat(gpu) >>> 26) & 1).toBe(1);
    expect((stat(gpu) >>> 28) & 1).toBe(1);
    w0(gpu, 0x48ffffff); // flat poly-line: waiting for its first two vertices
    expect((stat(gpu) >>> 26) & 1).toBe(0);
    expect((stat(gpu) >>> 28) & 1).toBe(0);
    w0(gpu, xy(0, 0), xy(4, 4)); // line drawn, poly-line stays open for more vertices
    expect((stat(gpu) >>> 26) & 1).toBe(0);
    expect((stat(gpu) >>> 28) & 1).toBe(0);
    w0(gpu, 0x55555555); // terminator
    sched.now += 100000; // the drawn line has finished
    expect((stat(gpu) >>> 26) & 1).toBe(1);
    expect((stat(gpu) >>> 28) & 1).toBe(1);
  });

  it('GPUSTAT bit 28 stays set while only parameters of a VRAM copy are missing, bit 26 does not', () => {
    const { gpu } = make();
    w0(gpu, 0x80000000);
    expect((stat(gpu) >>> 26) & 1).toBe(0);
    expect((stat(gpu) >>> 28) & 1).toBe(1);
    w0(gpu, xy(0, 0), xy(8, 8));
    expect((stat(gpu) >>> 26) & 1).toBe(0);
    expect((stat(gpu) >>> 28) & 1).toBe(1);
    w0(gpu, xy(1, 1)); // 4th word: executes
  });
});

describe('GPU FIFO / GPUREAD (Amidog psxtest_gpu FIFO)', () => {
  const rd = (g: Gpu) => g.read(GP0, 4) >>> 0;
  const vramAt = (g: Gpu, x: number, y: number) => (g as unknown as { vram: Uint16Array }).vram[(y << 10) | x];
  const fill = (g: Gpu, x: number, y: number, w: number, h: number, c: number) => w0(g, 0x02000000 | c, xy(x, y), xy(w, h));
  const put = (g: Gpu, x: number, y: number, v: number) => w0(g, 0xa0000000, xy(x, y), xy(2, 1), v);

  it('an odd-width VRAM read pairs its last pixel with the next pixel of the row', () => {
    const { gpu } = make();
    put(gpu, 0, 0, 0x02020101);
    put(gpu, 2, 0, 0x04040303);
    w0(gpu, 0xc0000000, xy(0, 0), xy(3, 1));
    expect(rd(gpu)).toBe(0x02020101);
    expect(rd(gpu)).toBe(0x04040303);
  });

  it('after a transfer of several words GPUREAD returns its first word, after a one-word transfer the old value', () => {
    const { gpu } = make();
    put(gpu, 0, 0, 0x11111111);
    put(gpu, 2, 0, 0x22222222);
    w0(gpu, 0xc0000000, xy(0, 0), xy(4, 1));
    expect(rd(gpu)).toBe(0x11111111);
    expect(rd(gpu)).toBe(0x22222222);
    expect(rd(gpu)).toBe(0x11111111);
    expect(rd(gpu)).toBe(0x11111111);
    w0(gpu, 0xc0000000, xy(2, 0), xy(2, 1));
    expect(rd(gpu)).toBe(0x22222222);
    expect(rd(gpu)).toBe(0x11111111);
  });

  it('a fill sent while read data is pending runs only after the last word was read', () => {
    const { gpu } = make();
    put(gpu, 0, 0, 0x01010101);
    w0(gpu, 0xc0000000, xy(0, 0), xy(2, 1));
    fill(gpu, 0, 0, 16, 1, 0xffffff);
    expect(rd(gpu)).toBe(0x01010101);
    expect(vramAt(gpu, 0, 0)).toBe(0x7fff);
    w0(gpu, 0xc0000000, xy(0, 0), xy(2, 1));
    expect(rd(gpu)).toBe(0x7fff7fff);
  });

  it('writes beyond the 16 words of a full FIFO push out the oldest queued fills', () => {
    const { gpu } = make();
    fill(gpu, 0, 256, 1023, 256, 0xffffff); // long fill keeps the GPU busy
    for (let k = 1; k <= 15; k++) {
      fill(gpu, 32 * (k & 3), 32 * (k >> 2), 16, 16, 8 * k * 0x010101);
      w0(gpu, 0);
    }
    expect(vramAt(gpu, 32, 4)).toBe(0x0421); // held by the front end
    expect(vramAt(gpu, 64, 4)).toBe(0); // lost
    expect(vramAt(gpu, 32 * 3, 32 * 3 + 4)).toBe(0x3def); // among the last 16 words
  });

  it('GP1(01h) drops the queued fills and stops the running one after its finished rows', () => {
    const { gpu, sched } = make();
    fill(gpu, 0, 256, 1023, 256, 0xffffff);
    fill(gpu, 0, 0, 16, 16, 0x080808);
    sched.now += 400;
    gpu.write(GP1, 4, 0x01000000);
    expect(vramAt(gpu, 4, 4)).toBe(0);
    expect(vramAt(gpu, 4, 256)).toBe(0x7fff);
    expect(vramAt(gpu, 4, 300)).toBe(0);
  });
});

describe('GPU rasteriser vs Amidog psxtest_gpu model (OFFSET, AREA, BLOCK, TAG, INTERLACE)', () => {
  const at = (g: Gpu, x: number, y: number) => g.vram[(y << 10) | x];
  const full = (g: Gpu) => w0(g, 0xe3000000, 0xe40fffff, 0xe5000000);
  // 4 bit texture page 4 (x 256), CLUT at (0, 254) with entry i = i + 1
  const setupTex = (g: Gpu) => {
    full(g);
    w0(g, 0xa0000000, xy(0, 254), xy(16, 1));
    for (let i = 0; i < 8; i++) w0(g, (((2 * i + 2) << 16) | (2 * i + 1)) >>> 0);
    w0(g, 0xe1000404, 0x01000000);
  };
  const texFill = (g: Gpu, idx: number) => w0(g, 0x02000000 | (idx << 3), xy(256, 0), xy(64, 64)); // nibbles 1,0,0,0

  it('textured primitives read through the texture cache until GP0(01h)', () => {
    const { gpu } = make();
    setupTex(gpu);
    texFill(gpu, 1);
    w0(gpu, 0x7d808080, xy(0, 0), 0x3f800000); // 16x16 raw textured rect, uv (0,0)
    expect(at(gpu, 0, 0)).toBe(2); // index 1 -> CLUT 2
    texFill(gpu, 2);
    w0(gpu, 0x7d808080, xy(16, 0), 0x3f800000);
    expect(at(gpu, 16, 0)).toBe(2); // still the cached texels
    w0(gpu, 0x01000000, 0x7d808080, xy(32, 0), 0x3f800000);
    expect(at(gpu, 32, 0)).toBe(3); // reloaded after the flush
  });

  it('a new texture page or a 4 bit <-> 8/15 bit switch invalidates the texture cache, 8 <-> 15 bit does not', () => {
    const { gpu } = make();
    setupTex(gpu);
    texFill(gpu, 1);
    w0(gpu, 0x7d808080, xy(0, 0), 0x3f800000);
    texFill(gpu, 2);
    w0(gpu, 0xe1000405, 0xe1000404, 0x7d808080, xy(16, 0), 0x3f800000);
    expect(at(gpu, 16, 0)).toBe(3);
    // 15 bit: cache 21f8-style raw texels, switch to 8 bit and back keeps them
    w0(gpu, 0x01000000, 0xe1000504, 0x7d808080, xy(0, 32), 0x3f800000);
    const before = at(gpu, 0, 32);
    w0(gpu, 0x02000000 | (5 << 3), xy(256, 0), xy(64, 64));
    w0(gpu, 0xe1000484, 0xe1000504, 0x7d808080, xy(16, 32), 0x3f800000);
    expect(at(gpu, 16, 32)).toBe(before);
    w0(gpu, 0xe1000404, 0xe1000504, 0x7d808080, xy(32, 32), 0x3f800000);
    expect(at(gpu, 32, 32)).not.toBe(before);
  });

  it('8 bit textures use 64x32 texel cache blocks', () => {
    const { gpu } = make();
    setupTex(gpu);
    w0(gpu, 0xe1000484);
    texFill(gpu, 1);
    // u 0..63 of row 0 cached, then overwritten texture: all of u 0..63 still hit (8 entries per row)
    w0(gpu, 0x7c808080, xy(0, 0), 0x3f800000, xy(64, 1));
    const first = at(gpu, 40, 0);
    texFill(gpu, 2);
    w0(gpu, 0x7c808080, xy(0, 1), 0x3f800000, xy(64, 1));
    expect(at(gpu, 40, 1)).toBe(first);
  });

  it('rectangle position + drawing offset wraps at 11 bits, polygons keep the true extent', () => {
    const { gpu } = make();
    full(gpu);
    w0(gpu, 0xe5000402); // x offset -1022
    w0(gpu, 0x60ffffff, xy(0x420, 2), xy(128, 4)); // x -992 - 1022 = -2014 -> 34
    expect(at(gpu, 34, 2)).toBe(0x7fff);
    expect(at(gpu, 33, 2)).toBe(0);
    expect(at(gpu, 161, 2)).toBe(0x7fff);
    // triangle (290,10) (1265,10) (290,42): 975 wide, drawn up to the right edge of VRAM
    w0(gpu, 0xe5000102, 0x20ffffff, xy(0x20, 10), xy(0x3ef, 10), xy(0x20, 42));
    expect(at(gpu, 290, 11)).toBe(0x7fff);
    expect(at(gpu, 1023, 11)).toBe(0x7fff);
    // triangle entirely at x -2014..-1886 is drawn at 34..161 (coordinates modulo 2048)
    w0(gpu, 0xe5000402, 0x20ffffff, xy(0x420, 50), xy(0x4a0, 50), xy(0x420, 80));
    expect(at(gpu, 34, 51)).toBe(0x7fff);
    expect(at(gpu, 33, 51)).toBe(0);
  });

  it('drawing area Y has 10 bits; rows wrap in the 512-line VRAM', () => {
    const { gpu } = make();
    full(gpu);
    w0(gpu, 0xe5001000); // y offset 2
    w0(gpu, 0x60ffffff, xy(2, 0x220), xy(32, 8)); // y 546 -> row 34
    expect(at(gpu, 2, 34)).toBe(0x7fff);
  });

  it('480i with drawing to the displayed field off skips that field\'s lines (fill and primitives)', () => {
    const { gpu } = make();
    full(gpu);
    gpu.write(GP1, 4, 0x08000024); // 480 lines, interlaced
    w0(gpu, 0xe1000000, 0x02ffffff, xy(0, 0), xy(16, 4));
    const rows = [0, 1, 2, 3].map((y) => at(gpu, 0, y));
    expect(rows[0] === 0).not.toBe(rows[1] === 0);
    expect(rows[0]).toBe(rows[2]);
    w0(gpu, 0x60ffffff, xy(32, 0), xy(4, 4));
    expect(at(gpu, 32, 0) === 0).toBe(rows[0] === 0);
    w0(gpu, 0xe1000400, 0x02ffffff, xy(64, 0), xy(16, 4)); // drawing to the display area allowed
    expect([0, 1, 2, 3].every((y) => at(gpu, 64, y) === 0x7fff)).toBe(true);
  });
});
