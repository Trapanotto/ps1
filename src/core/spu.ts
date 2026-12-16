/**
 * SPU: 24 ADPCM voices, ADSR, sweep volumes, noise, pitch modulation, reverb,
 * CD audio mixing, capture buffers, sound RAM transfers. One sample every 768
 * CPU cycles.
 */
import { CYCLES_PER_SAMPLE, Irq } from './types';
import type { AudioSink, CdAudioSource, DmaPort, MmioDevice } from './types';
import type { Scheduler } from './scheduler';
import type { Interrupts } from './irq';

const RAM_BYTES = 0x80000;
const RAM_HALF = 0x40000;
const NVOICES = 24;
/** Transfer FIFO depth (halfwords). */
const FIFO_HALFWORDS = 32;
/**
 * CPU cycles the SPU needs to move one halfword between its transfer FIFO and
 * sound RAM. Not documented; chosen so a 16-word DMA block takes ~256 cycles
 * (ps1-tests spu/memory-transfer needs a 1 KiB DMA to still measure > 1638 cycles after the BIOS syscall latency before its timer starts, and to
 * leave the CPU running between blocks).
 */
const HALFWORD_CYCLES = 8;

// Register indices (offset >> 1)
const R_MAINVOL = 0xc0;
const R_REVVOL = 0xc2;
const R_KON = 0xc4;
const R_KOFF = 0xc6;
const R_PMON = 0xc8;
const R_NON = 0xca;
const R_EON = 0xcc;
const R_ENDX = 0xce;
const R_MBASE = 0xd1;
const R_IRQADDR = 0xd2;
const R_TADDR = 0xd3;
const R_FIFO = 0xd4;
const R_CNT = 0xd5;
const R_TCTRL = 0xd6;
const R_CDVOL = 0xd8;

const OFF = 0;
const ATTACK = 1;
const DECAY = 2;
const SUSTAIN = 3;
const RELEASE = 4;

const ADPCM_POS = [0, 60, 115, 98, 122];
const ADPCM_NEG = [0, 0, -52, -55, -60];

/** 4-point Gaussian interpolation table (psx-spx). */
export const GAUSS = new Int16Array([
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, 
  0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 3, 3, 
  3, 4, 4, 5, 5, 6, 7, 7, 8, 9, 9, 10, 11, 12, 13, 14, 
  15, 16, 17, 18, 19, 21, 22, 24, 25, 27, 28, 30, 32, 33, 35, 37, 
  39, 41, 44, 46, 48, 51, 53, 56, 58, 61, 64, 67, 70, 73, 77, 80, 
  84, 87, 91, 95, 99, 103, 107, 111, 116, 120, 125, 130, 135, 140, 145, 150, 
  156, 161, 167, 173, 179, 186, 192, 199, 205, 212, 219, 227, 234, 242, 250, 257, 
  266, 274, 283, 291, 300, 309, 319, 328, 338, 348, 358, 369, 379, 390, 401, 412, 
  424, 436, 448, 460, 473, 485, 498, 512, 525, 539, 553, 567, 582, 597, 612, 627, 
  643, 659, 675, 692, 708, 726, 743, 761, 779, 797, 816, 835, 854, 874, 894, 914, 
  935, 956, 977, 999, 1020, 1043, 1066, 1089, 1112, 1136, 1160, 1184, 1209, 1234, 1260, 1286, 
  1312, 1339, 1366, 1394, 1422, 1450, 1479, 1508, 1537, 1567, 1598, 1628, 1660, 1691, 1723, 1756, 
  1789, 1822, 1856, 1890, 1924, 1959, 1995, 2031, 2067, 2104, 2141, 2179, 2217, 2256, 2295, 2334, 
  2374, 2415, 2456, 2497, 2539, 2582, 2624, 2668, 2712, 2756, 2801, 2846, 2892, 2938, 2985, 3032, 
  3079, 3128, 3176, 3225, 3275, 3325, 3376, 3427, 3479, 3531, 3584, 3637, 3691, 3745, 3799, 3855, 
  3910, 3967, 4023, 4081, 4138, 4197, 4255, 4315, 4374, 4435, 4495, 4557, 4619, 4681, 4744, 4807, 
  4871, 4935, 5000, 5065, 5131, 5197, 5264, 5332, 5399, 5468, 5536, 5606, 5676, 5746, 5817, 5888, 
  5959, 6032, 6104, 6177, 6251, 6325, 6400, 6475, 6550, 6626, 6702, 6779, 6856, 6934, 7012, 7091, 
  7170, 7249, 7329, 7409, 7490, 7571, 7653, 7735, 7817, 7900, 7983, 8066, 8150, 8234, 8319, 8404, 
  8489, 8575, 8661, 8748, 8834, 8922, 9009, 9097, 9185, 9273, 9362, 9451, 9541, 9630, 9720, 9811, 
  9901, 9992, 10083, 10174, 10266, 10358, 10450, 10542, 10635, 10727, 10820, 10913, 11007, 11100, 11194, 11288, 
  11382, 11476, 11571, 11665, 11760, 11855, 11950, 12045, 12140, 12236, 12331, 12427, 12522, 12618, 12714, 12809, 
  12905, 13001, 13097, 13193, 13289, 13385, 13481, 13577, 13673, 13769, 13865, 13961, 14056, 14152, 14248, 14343, 
  14439, 14534, 14630, 14725, 14820, 14915, 15010, 15104, 15199, 15293, 15387, 15481, 15575, 15669, 15762, 15855, 
  15948, 16041, 16133, 16226, 16317, 16409, 16500, 16592, 16682, 16773, 16863, 16953, 17042, 17131, 17220, 17308, 
  17396, 17484, 17571, 17658, 17744, 17830, 17916, 18001, 18086, 18170, 18254, 18337, 18420, 18502, 18584, 18665, 
  18746, 18826, 18905, 18985, 19063, 19141, 19219, 19295, 19372, 19447, 19522, 19597, 19671, 19744, 19816, 19888, 
  19959, 20030, 20100, 20169, 20238, 20306, 20373, 20439, 20505, 20570, 20634, 20698, 20760, 20822, 20884, 20944, 
  21004, 21063, 21121, 21178, 21235, 21290, 21345, 21399, 21452, 21505, 21556, 21607, 21657, 21706, 21754, 21801, 
  21848, 21893, 21938, 21982, 22025, 22066, 22107, 22148, 22187, 22225, 22262, 22299, 22334, 22369, 22402, 22435, 
  22467, 22498, 22527, 22556, 22584, 22611, 22637, 22662, 22686, 22709, 22731, 22752, 22772, 22791, 22809, 22826, 
  22842, 22857, 22872, 22885, 22897, 22908, 22918, 22927, 22935, 22942, 22948, 22953, 22957, 22960, 22962, 22963
]);

/** 39-tap reverb resampling FIR (symmetric). */
const FIR = new Int16Array([
  -1, 0, 2, 0, -10, 0, 35, 0, -103, 0, 266, 0, -616, 0, 1332, 0, -2960, 0, 10246, 16384, 10246, 0, -2960, 0, 1332, 0,
  -616, 0, 266, 0, -103, 0, 35, 0, -10, 0, 2, 0, -1,
]);

function clamp16(v: number): number {
  return v > 32767 ? 32767 : v < -32768 ? -32768 : v;
}

export class Spu implements MmioDevice, DmaPort {
  readonly ram = new Uint8Array(RAM_BYTES);
  readonly ram16 = new Uint16Array(this.ram.buffer);
  readonly ramS = new Int16Array(this.ram.buffer);
  /** Register shadow, indexed by (offset >> 1) from 0x1F801C00. */
  readonly regs = new Uint16Array(0x200);
  readonly regsS = new Int16Array(this.regs.buffer);

  // voice state
  readonly vPhase = new Uint8Array(NVOICES);
  readonly vLevel = new Int32Array(NVOICES);
  readonly vAdsrCtr = new Int32Array(NVOICES);
  readonly vCounter = new Int32Array(NVOICES);
  readonly vAddr = new Int32Array(NVOICES); // byte address of current block
  readonly vRepeat = new Int32Array(NVOICES); // byte address
  readonly vFlags = new Uint8Array(NVOICES);
  /** Voice has been keyed on since reset: its ADPCM stream keeps running even when the envelope is Off. */
  readonly vStarted = new Uint8Array(NVOICES);
  /** Per voice 32 entries: 3 history samples + 28 decoded samples. */
  readonly vBuf = new Int16Array(NVOICES * 32);
  readonly vOut = new Int32Array(NVOICES);

  // sweep volumes: 0..47 voice L/R interleaved, 48/49 main L/R
  readonly swLevel = new Int32Array(50);
  private readonly swCtr = new Int32Array(50);
  private readonly swIdx = new Int32Array(50);

  private pendKon = 0;
  private pendKoff = 0;
  private statMode = 0;
  private irqFlag = false;
  private irqHalf = 0;
  private tAddr = 0;
  private capIdx = 0;
  /** Time (CPU cycles) at which the transfer FIFO has drained into sound RAM. */
  private fifoEnd = 0;

  private noiseLevel = 0;
  private noiseTimer = 0;

  // reverb
  private rvBase = 0;
  private rvSize = RAM_HALF;
  private rvCur = 0;
  private rvPhase = 0;
  private rvL = 0;
  private rvR = 0;
  private readonly dnL = new Int32Array(64);
  private readonly dnR = new Int32Array(64);
  private dnPos = 0;
  private readonly upL = new Int32Array(32);
  private readonly upR = new Int32Array(32);
  private upPos = 0;
  private outRevL = 0;
  private outRevR = 0;

  private readonly cdBuf = new Int16Array(2);
  private readonly evt: number;
  /** Number of samples produced since reset. */
  samples = 0;

  constructor(
    private readonly sched: Scheduler,
    private readonly irq: Interrupts,
    private readonly cd: CdAudioSource,
    private readonly audio: AudioSink,
  ) {
    for (let s = 0; s < 48; s++) this.swIdx[s] = (s >> 1) * 8 + (s & 1);
    this.swIdx[48] = R_MAINVOL;
    this.swIdx[49] = R_MAINVOL + 1;
    this.evt = sched.register('spu', (late) => {
      this.tick();
      this.sched.schedule(this.evt, CYCLES_PER_SAMPLE - late);
    });
  }

  reset(): void {
    this.ram.fill(0);
    this.regs.fill(0);
    this.vPhase.fill(0);
    this.vLevel.fill(0);
    this.vAdsrCtr.fill(0);
    this.vCounter.fill(0);
    this.vAddr.fill(0);
    this.vRepeat.fill(0);
    this.vFlags.fill(0);
    this.vStarted.fill(0);
    this.vBuf.fill(0);
    this.vOut.fill(0);
    this.swLevel.fill(0);
    this.swCtr.fill(0);
    this.pendKon = this.pendKoff = 0;
    this.statMode = 0;
    this.irqFlag = false;
    this.irqHalf = 0;
    this.tAddr = 0;
    this.capIdx = 0;
    this.fifoEnd = 0;
    this.noiseLevel = 0;
    this.noiseTimer = 0;
    this.rvBase = 0;
    this.rvSize = RAM_HALF;
    this.rvCur = 0;
    this.rvPhase = 0;
    this.rvL = this.rvR = 0;
    this.dnL.fill(0);
    this.dnR.fill(0);
    this.upL.fill(0);
    this.upR.fill(0);
    this.dnPos = this.upPos = 0;
    this.outRevL = this.outRevR = 0;
    this.samples = 0;
    this.sched.schedule(this.evt, CYCLES_PER_SAMPLE);
  }

  // ---------------------------------------------------------------- MMIO

  read(addr: number, size: number): number {
    const off = addr & 0x3ff;
    if (size === 4) {
      const o = off & ~1;
      return (this.read16(o) | (this.read16((o + 2) & 0x3ff) << 16)) >>> 0;
    }
    if (size === 2) return this.read16(off & ~1);
    const v = this.read16(off & ~1);
    return off & 1 ? v >> 8 : v & 0xff;
  }

  write(addr: number, size: number, value: number): void {
    const off = addr & 0x3ff;
    if (size === 4) {
      const o = off & ~1;
      this.write16(o, value & 0xffff);
      this.write16((o + 2) & 0x3ff, (value >>> 16) & 0xffff);
    } else if (size === 2) {
      this.write16(off & ~1, value & 0xffff);
    } else {
      const o = off & ~1;
      const cur = this.regs[o >> 1];
      const nv = off & 1 ? (cur & 0xff) | ((value & 0xff) << 8) : (cur & 0xff00) | (value & 0xff);
      this.write16(o, nv);
    }
  }

  private read16(off: number): number {
    if (off < 0x180) {
      const r = off & 0xf;
      const v = off >> 4;
      if (r === 0xc) return this.vLevel[v] & 0xffff;
      if (r === 0xe) return (this.vRepeat[v] >> 3) & 0xffff;
      return this.regs[off >> 1];
    }
    if (off >= 0x200 && off < 0x260) {
      return this.swLevel[(off - 0x200) >> 1] & 0xffff;
    }
    switch (off) {
      case 0x1ae: {
        const m = this.statMode;
        return (
          (m & 0x3f) |
          (this.irqFlag ? 0x40 : 0) |
          ((m >> 4) & 3 ? 0x80 : 0) |
          ((m & 0x30) === 0x20 ? 0x100 : 0) |
          ((m & 0x30) === 0x30 ? 0x200 : 0) |
          (this.sched.now < this.fifoEnd ? 0x400 : 0) |
          (this.capIdx >= 0x100 ? 0x800 : 0)
        );
      }
      case 0x1b8:
        return this.swLevel[48] & 0xffff;
      case 0x1ba:
        return this.swLevel[49] & 0xffff;
      case 0x1a6:
        return this.regs[R_TADDR];
      default:
        return this.regs[off >> 1];
    }
  }

  private write16(off: number, val: number): void {
    const regs = this.regs;
    if (off < 0x180) {
      const r = off & 0xf;
      const v = off >> 4;
      if (r === 0xc) return;
      regs[off >> 1] = val;
      if (r === 0xe) this.vRepeat[v] = (val * 8) & (RAM_BYTES - 1);
      else if (r === 0 || r === 2) {
        if (!(val & 0x8000)) this.swLevel[v * 2 + (r >> 1)] = ((val << 1) << 16) >> 16;
      }
      return;
    }
    if (off >= 0x1b8 && off < 0x1c0) {
      if (off < 0x1bc) return;
    }
    if (off >= 0x200 && off < 0x260) return;
    switch (off) {
      case 0x180:
      case 0x182:
        regs[off >> 1] = val;
        if (!(val & 0x8000)) this.swLevel[48 + ((off >> 1) & 1)] = ((val << 1) << 16) >> 16;
        return;
      case 0x188:
        this.pendKon |= val;
        break;
      case 0x18a:
        this.pendKon |= (val & 0xff) << 16;
        break;
      case 0x18c:
        this.pendKoff |= val;
        break;
      case 0x18e:
        this.pendKoff |= (val & 0xff) << 16;
        break;
      case 0x19c:
      case 0x19e:
      case 0x1ae:
        return; // read only
      case 0x1a2:
        this.rvBase = (val * 4) & (RAM_HALF - 1);
        this.rvSize = RAM_HALF - this.rvBase;
        this.rvCur = 0;
        break;
      case 0x1a4:
        this.irqHalf = (val * 4) & (RAM_HALF - 1);
        break;
      case 0x1a6:
        this.tAddr = (val * 4) & (RAM_HALF - 1);
        break;
      case 0x1a8:
        this.ramWrite16(val);
        break;
      case 0x1aa:
        if (!(val & 0x40)) this.irqFlag = false;
        break;
    }
    regs[off >> 1] = val;
  }

  // ---------------------------------------------------------------- RAM transfers / IRQ

  private triggerIrq(): void {
    if (!this.irqFlag) {
      this.irqFlag = true;
      this.irq.raise(Irq.SPU);
    }
  }

  private fifoPush(): void {
    const now = this.sched.now;
    this.fifoEnd = (this.fifoEnd > now ? this.fifoEnd : now) + HALFWORD_CYCLES;
  }

  /** DREQ: earliest time the transfer FIFO has room for `words` more words. */
  dmaReadyAt(words: number): number {
    return this.fifoEnd - (FIFO_HALFWORDS - words * 2) * HALFWORD_CYCLES;
  }

  private ramWrite16(v: number): void {
    this.fifoPush();
    const h = this.tAddr;
    this.ram16[h] = v;
    if (h === this.irqHalf && this.regs[R_CNT] & 0x40) this.triggerIrq();
    this.tAddr = (h + 1) & (RAM_HALF - 1);
  }

  private ramRead16(): number {
    this.fifoPush();
    const h = this.tAddr;
    const v = this.ram16[h];
    if (h === this.irqHalf && this.regs[R_CNT] & 0x40) this.triggerIrq();
    this.tAddr = (h + 1) & (RAM_HALF - 1);
    return v;
  }

  dmaWrite(value: number): void {
    this.ramWrite16(value & 0xffff);
    this.ramWrite16((value >>> 16) & 0xffff);
  }

  dmaRead(): number {
    const lo = this.ramRead16();
    const hi = this.ramRead16();
    return (lo | (hi << 16)) >>> 0;
  }

  // ---------------------------------------------------------------- voices

  private keyOn(v: number): void {
    this.vPhase[v] = ATTACK;
    this.vStarted[v] = 1;
    this.vLevel[v] = 0;
    this.vAdsrCtr[v] = 0;
    this.vCounter[v] = 0;
    const a = (this.regs[v * 8 + 3] * 8) & (RAM_BYTES - 1);
    this.vAddr[v] = a;
    this.vRepeat[v] = a;
    this.vBuf.fill(0, v * 32, v * 32 + 32);
    if (v < 16) this.regs[R_ENDX] &= ~(1 << v);
    else this.regs[R_ENDX + 1] &= ~(1 << (v - 16));
    this.decodeBlock(v);
  }

  private decodeBlock(v: number): void {
    const ram = this.ram;
    const buf = this.vBuf;
    const o = v * 32;
    const addr = this.vAddr[v];
    if (this.regs[R_CNT] & 0x40) {
      const h = addr >> 1;
      if (this.irqHalf >= h && this.irqHalf < h + 8) this.triggerIrq();
    }
    const hdr = ram[addr];
    let shift = hdr & 0xf;
    let filter = (hdr >> 4) & 7;
    if (filter > 4) filter = 4;
    if (shift > 12) shift = 9;
    const flags = ram[(addr + 1) & (RAM_BYTES - 1)];
    this.vFlags[v] = flags;
    if (flags & 4) this.vRepeat[v] = addr;
    buf[o] = buf[o + 28];
    buf[o + 1] = buf[o + 29];
    buf[o + 2] = buf[o + 30];
    let old = buf[o + 2];
    let older = buf[o + 1];
    const pos = ADPCM_POS[filter];
    const neg = ADPCM_NEG[filter];
    for (let i = 0; i < 28; i++) {
      const byte = ram[(addr + 2 + (i >> 1)) & (RAM_BYTES - 1)];
      const nib = i & 1 ? byte >> 4 : byte & 0xf;
      let s = (((nib << 12) << 16) >> 16) >> shift;
      s += ((old * pos + 32) >> 6) + ((older * neg + 32) >> 6);
      s = clamp16(s);
      buf[o + 3 + i] = s;
      older = old;
      old = s;
    }
  }

  private nextBlock(v: number): void {
    if (this.vFlags[v] & 1) {
      if (v < 16) this.regs[R_ENDX] |= 1 << v;
      else this.regs[R_ENDX + 1] |= 1 << (v - 16);
      this.vAddr[v] = this.vRepeat[v];
      if (!(this.vFlags[v] & 2)) {
        this.vPhase[v] = OFF;
        this.vLevel[v] = 0;
      }
    } else {
      this.vAddr[v] = (this.vAddr[v] + 16) & (RAM_BYTES - 1);
    }
    this.decodeBlock(v);
  }

  /** Shared ADSR / sweep envelope step. Returns the new level. */
  private envStep(ctr: Int32Array, ci: number, level: number, shift: number, step: number, dec: boolean, exp: boolean): number {
    let wait = 1 << (shift > 11 ? shift - 11 : 0);
    let s = dec ? step - 8 : 7 - step;
    s <<= shift < 11 ? 11 - shift : 0;
    if (exp) {
      if (dec) s = (s * level) >> 15;
      else if (level > 0x6000) {
        if (shift < 10) s >>= 2;
        else if (shift >= 11) wait <<= 2;
        else {
          s >>= 1;
          wait <<= 1;
        }
      }
    }
    const c = ctr[ci] + 1;
    if (c < wait) {
      ctr[ci] = c;
      return level;
    }
    ctr[ci] = 0;
    level += s;
    return level < 0 ? 0 : level > 0x7fff ? 0x7fff : level;
  }

  private tickAdsr(v: number): void {
    const regs = this.regs;
    const lo = regs[v * 8 + 4];
    const hi = regs[v * 8 + 5];
    let level = this.vLevel[v];
    const ctr = this.vAdsrCtr;
    switch (this.vPhase[v]) {
      case ATTACK:
        level = this.envStep(ctr, v, level, (lo >> 10) & 0x1f, (lo >> 8) & 3, false, (lo & 0x8000) !== 0);
        if (level >= 0x7fff) {
          this.vPhase[v] = DECAY;
          ctr[v] = 0;
        }
        break;
      case DECAY: {
        level = this.envStep(ctr, v, level, (lo >> 4) & 0xf, 0, true, true);
        const target = Math.min(((lo & 0xf) + 1) << 11, 0x7fff);
        if (level <= target) {
          this.vPhase[v] = SUSTAIN;
          ctr[v] = 0;
        }
        break;
      }
      case SUSTAIN:
        level = this.envStep(ctr, v, level, (hi >> 8) & 0x1f, (hi >> 6) & 3, (hi & 0x4000) !== 0, (hi & 0x8000) !== 0);
        break;
      case RELEASE:
        level = this.envStep(ctr, v, level, hi & 0x1f, 0, true, (hi & 0x20) !== 0);
        if (level <= 0) {
          level = 0;
          this.vPhase[v] = OFF;
        }
        break;
    }
    this.vLevel[v] = level;
  }

  private tickSweep(s: number): void {
    const ctl = this.regs[this.swIdx[s]];
    if (!(ctl & 0x8000)) {
      this.swLevel[s] = ((ctl << 1) << 16) >> 16;
      return;
    }
    const neg = (ctl & 0x1000) !== 0;
    const lvl = this.swLevel[s];
    let m = neg ? -lvl : lvl;
    if (m < 0) m = 0;
    m = this.envStep(this.swCtr, s, m, (ctl >> 2) & 0x1f, ctl & 3, (ctl & 0x2000) !== 0, (ctl & 0x4000) !== 0);
    this.swLevel[s] = neg ? -m : m;
  }

  // ---------------------------------------------------------------- reverb

  private rvA(reg: number, extra: number): number {
    const size = this.rvSize;
    let o = ((this.regs[reg] << 2) + this.rvCur + extra) % size;
    if (o < 0) o += size;
    return this.rvBase + o;
  }

  private rvA2(regM: number, regD: number): number {
    const size = this.rvSize;
    let o = ((this.regs[regM] << 2) - (this.regs[regD] << 2) + this.rvCur) % size;
    if (o < 0) o += size;
    return this.rvBase + o;
  }

  private rvRd(a: number): number {
    if (a === this.irqHalf && this.regs[R_CNT] & 0x40) this.triggerIrq();
    return this.ramS[a];
  }

  private rvWr(a: number, v: number): void {
    if (a === this.irqHalf && this.regs[R_CNT] & 0x40) this.triggerIrq();
    if (this.regs[R_CNT] & 0x80) this.ramS[a] = v;
  }

  private rvIir(src: number, dest: number, inp: number): void {
    const R = this.regsS;
    const vWALL = R[0xe7];
    const vIIR = R[0xe2];
    const x = clamp16(((this.rvRd(this.rvA(src, 0)) * vWALL) >> 15) + inp);
    const da = this.rvA(dest, 0);
    const prev = this.rvRd(this.rvA(dest, -1));
    const n = clamp16(((x * vIIR) >> 15) + ((prev * (0x8000 - vIIR)) >> 15));
    this.rvWr(da, n);
  }

  private rvApf(x: number, mReg: number, dReg: number, v: number): number {
    const old = this.rvRd(this.rvA2(mReg, dReg));
    const w = clamp16(x - ((v * old) >> 15));
    this.rvWr(this.rvA(mReg, 0), w);
    return clamp16(((w * v) >> 15) + old);
  }

  private reverbStep(inL: number, inR: number): void {
    const R = this.regsS;
    const lin = (inL * R[0xfe]) >> 15;
    const rin = (inR * R[0xff]) >> 15;
    this.rvIir(0xf0, 0xea, lin); // dLSAME -> mLSAME
    this.rvIir(0xf9, 0xf2, lin); // dRDIFF -> mLDIFF
    this.rvIir(0xf1, 0xeb, rin); // dRSAME -> mRSAME
    this.rvIir(0xf8, 0xf3, rin); // dLDIFF -> mRDIFF
    const c1 = R[0xe3];
    const c2 = R[0xe4];
    const c3 = R[0xe5];
    const c4 = R[0xe6];
    let l =
      ((c1 * this.rvRd(this.rvA(0xec, 0))) >> 15) +
      ((c2 * this.rvRd(this.rvA(0xee, 0))) >> 15) +
      ((c3 * this.rvRd(this.rvA(0xf4, 0))) >> 15) +
      ((c4 * this.rvRd(this.rvA(0xf6, 0))) >> 15);
    let r =
      ((c1 * this.rvRd(this.rvA(0xed, 0))) >> 15) +
      ((c2 * this.rvRd(this.rvA(0xef, 0))) >> 15) +
      ((c3 * this.rvRd(this.rvA(0xf5, 0))) >> 15) +
      ((c4 * this.rvRd(this.rvA(0xf7, 0))) >> 15);
    l = clamp16(l);
    r = clamp16(r);
    const vA1 = R[0xe8];
    const vA2 = R[0xe9];
    l = this.rvApf(l, 0xfa, 0xe0, vA1);
    r = this.rvApf(r, 0xfb, 0xe0, vA1);
    l = this.rvApf(l, 0xfc, 0xe1, vA2);
    r = this.rvApf(r, 0xfd, 0xe1, vA2);
    this.rvL = l;
    this.rvR = r;
    if (++this.rvCur >= this.rvSize) this.rvCur = 0;
  }

  // ---------------------------------------------------------------- sample tick

  /** Produce one 44.1 kHz sample. Public for tests. */
  tick(): void {
    const regs = this.regs;
    const cnt = regs[R_CNT];
    this.statMode = cnt & 0x3f;
    this.samples++;

    // key off / key on
    const koff = this.pendKoff;
    const kon = this.pendKon;
    if (koff | kon) {
      this.pendKoff = 0;
      this.pendKon = 0;
      for (let v = 0; v < NVOICES; v++) {
        const bit = 1 << v;
        if (koff & bit && this.vPhase[v] !== OFF) {
          this.vPhase[v] = RELEASE;
          this.vAdsrCtr[v] = 0;
        }
      }
      for (let v = 0; v < NVOICES; v++) if (kon & (1 << v)) this.keyOn(v);
    }

    // noise
    {
      const nshift = (cnt >> 10) & 0xf;
      const nstep = ((cnt >> 8) & 3) + 4;
      this.noiseTimer -= nstep;
      if (this.noiseTimer < 0) {
        const lvl = this.noiseLevel;
        const parity = ((lvl >> 15) ^ (lvl >> 12) ^ (lvl >> 11) ^ (lvl >> 10) ^ 1) & 1;
        this.noiseLevel = ((lvl << 1) | parity) & 0xffff;
        this.noiseTimer += 0x20000 >> nshift;
        if (this.noiseTimer < 0) this.noiseTimer += 0x20000 >> nshift;
      }
    }
    const noiseSample = (this.noiseLevel << 16) >> 16;

    const pmon = regs[R_PMON] | (regs[R_PMON + 1] << 16);
    const non = regs[R_NON] | (regs[R_NON + 1] << 16);
    const eon = regs[R_EON] | (regs[R_EON + 1] << 16);
    const buf = this.vBuf;
    const sw = this.swLevel;
    const vOut = this.vOut;

    let mixL = 0;
    let mixR = 0;
    let revL = 0;
    let revR = 0;
    let prevOut = 0;

    for (let v = 0; v < NVOICES; v++) {
      const bit = 1 << v;
      let out = 0;
      if (this.vStarted[v] !== 0) {
        // The ADPCM stream (address, ENDX, IRQ) advances even while the envelope is Off.
        if (this.vPhase[v] !== OFF) {
          let sample: number;
          if (non & bit) {
            sample = noiseSample;
          } else {
            const c = this.vCounter[v];
            const gi = (c >> 4) & 0xff;
            const b = v * 32 + (c >> 12);
            sample =
              ((GAUSS[0xff - gi] * buf[b]) >> 15) +
              ((GAUSS[0x1ff - gi] * buf[b + 1]) >> 15) +
              ((GAUSS[0x100 + gi] * buf[b + 2]) >> 15) +
              ((GAUSS[gi] * buf[b + 3]) >> 15);
            sample = clamp16(sample);
          }
          out = (sample * this.vLevel[v]) >> 15;
          this.tickAdsr(v);
        }

        let step = regs[v * 8 + 2];
        if (pmon & bit && v > 0) {
          step = ((((step << 16) >> 16) * (prevOut + 0x8000)) >> 15) & 0xffff;
        }
        if (step > 0x3fff) step = 0x4000;
        let c = this.vCounter[v] + step;
        if (c >= 0x1c000) {
          c -= 0x1c000;
          this.vCounter[v] = c;
          this.nextBlock(v);
        } else this.vCounter[v] = c;
      }
      vOut[v] = out;
      prevOut = out;
      const l = (out * sw[v * 2]) >> 15;
      const r = (out * sw[v * 2 + 1]) >> 15;
      mixL += l;
      mixR += r;
      if (eon & bit) {
        revL += l;
        revR += r;
      }
    }

    // sweeps (after use, so a write takes effect next sample)
    for (let s = 0; s < 50; s++) this.tickSweep(s);

    // CD audio
    const cdb = this.cdBuf;
    this.cd.nextCdSample(cdb);
    const cdRawL = cdb[0];
    const cdRawR = cdb[1];
    const regsS = this.regsS;
    let cdL = 0;
    let cdR = 0;
    if (cnt & 1) {
      const cl = (cdRawL * regsS[R_CDVOL]) >> 15;
      const cr = (cdRawR * regsS[R_CDVOL + 1]) >> 15;
      cdL = cl;
      cdR = cr;
      mixL += cl;
      mixR += cr;
      if (cnt & 4) {
        revL += cl;
        revR += cr;
      }
    }

    // capture buffers
    {
      const ci = this.capIdx;
      const r16 = this.ram16;
      r16[ci] = cdRawL & 0xffff;
      r16[0x200 + ci] = cdRawR & 0xffff;
      r16[0x400 + ci] = vOut[1] & 0xffff;
      r16[0x600 + ci] = vOut[3] & 0xffff;
      if (cnt & 0x40) {
        const ih = this.irqHalf;
        if (ih === ci || ih === 0x200 + ci || ih === 0x400 + ci || ih === 0x600 + ci) this.triggerIrq();
      }
      this.capIdx = (ci + 1) & 0x1ff;
    }

    // reverb (22050 Hz processing)
    {
      const p = (this.dnPos + 1) & 63;
      this.dnPos = p;
      this.dnL[p] = clamp16(revL);
      this.dnR[p] = clamp16(revR);
      if (this.rvPhase === 0) {
        let sl = 0;
        let sr = 0;
        for (let i = 0; i < 39; i++) {
          const k = FIR[i];
          if (k !== 0) {
            const idx = (p - i) & 63;
            sl += k * this.dnL[idx];
            sr += k * this.dnR[idx];
          }
        }
        this.reverbStep(clamp16(sl >> 15), clamp16(sr >> 15));
        const u = (this.upPos + 1) & 31;
        this.upPos = u;
        this.upL[u] = this.rvL;
        this.upR[u] = this.rvR;
        let ol = 0;
        let or = 0;
        for (let j = 0; j < 20; j++) {
          const k = FIR[2 * j];
          if (k !== 0) {
            const idx = (u - j) & 31;
            ol += k * this.upL[idx];
            or += k * this.upR[idx];
          }
        }
        this.outRevL = clamp16(ol >> 14);
        this.outRevR = clamp16(or >> 14);
        this.rvPhase = 1;
      } else {
        const idx = (this.upPos - 9) & 31;
        this.outRevL = this.upL[idx];
        this.outRevR = this.upR[idx];
        this.rvPhase = 0;
      }
    }

    let l = mixL + ((this.outRevL * regsS[R_REVVOL]) >> 15);
    let r = mixR + ((this.outRevR * regsS[R_REVVOL + 1]) >> 15);
    l = (clamp16(l) * sw[48]) >> 15;
    r = (clamp16(r) * sw[49]) >> 15;
    if ((cnt & 0xc000) !== 0xc000) {
      // SPU disabled / muted: voices and reverb are silent, CD audio is not affected (psx-spx).
      l = (clamp16(cdL) * sw[48]) >> 15;
      r = (clamp16(cdR) * sw[49]) >> 15;
    }
    this.audio.push(clamp16(l), clamp16(r));
  }
}
