/**
 * CD-ROM controller + drive (0x1F801800-0x1F801803).
 *
 * All timing is expressed in CPU cycles and driven by scheduler events:
 *   evFirst  - first response (INT3 / INT5) of the command in flight
 *   evSecond - second response (INT2 ...) of the command in flight
 *   evSector - sector tick while reading / playing
 *   evIrq    - delayed delivery of the next queued interrupt after an ack
 */
import { CPU_HZ, Irq } from './types';
import type { CdAudioSource, Disc, DiscTrack, DmaPort, MmioDevice } from './types';
import type { EventId, Scheduler } from './scheduler';
import type { Interrupts } from './irq';

// ------------------------------------------------------------------ timing
export const CD_SECTOR_1X = CPU_HZ / 75; // 451584
export const CD_SECTOR_2X = CPU_HZ / 150; // 225792
/**
 * Cycles from command write to the first response of simple commands (GetStat, Setloc, SetMode ...).
 * ps1-tests cdrom/timing on hardware: 24k-180k, mean 46k-58k depending on the command.
 */
export const CD_FIRST_DELAY = 0xc4e1;
/**
 * Per-command means of the same measurement (cdrom/timing, 100 runs each, includes ~85 cycles of the test's own
 * interrupt latency). The hardware spread around these (min ~24k, max 140k-180k) is controller / mechanical
 * jitter that is not modelled; only the mean is.
 */
export const GETSTAT_FIRST_DELAY = 45_908;
const MUTE_FIRST_DELAY = 49_463;
const DEMUTE_FIRST_DELAY = 49_123;
const SETLOC_FIRST_DELAY = 57_870;
const SETMODE_FIRST_DELAY = 48_157;
/** ReadN / ReadS / Play acknowledge: hardware shows a bimodal 34k / 110k+ with a mean of ~78k. */
export const READ_FIRST_DELAY = 77_000;
/** Pause acknowledge while reading (hardware: 28.6k - 43.8k). */
export const PAUSE_FIRST_DELAY = 35_600;
/** Init acknowledge (hardware: min 69.5k, mean 75.1k). */
const INIT_FIRST_DELAY = 74_980;
/** Init INT3 -> INT2 (hardware: mean 476k, min 138k, max 600k). */
const INIT_SECOND_DELAY = 476_000;
const GETID_SECOND_DELAY = 0x4a00;
/** ReadN INT3 -> first INT1 is ~825k on hardware for both speeds (short seek + rotational latency). */
const FIRST_SECTOR_MIN = 825_000;
/** Pause INT3 -> INT2 while reading: ~1.012M at 1x, ~2.085M at 2x (hardware, aliased by the test's 19-bit timer). */
const PAUSE_SECOND_1X = 1_012_000;
const PAUSE_SECOND_2X = 2_085_000;
/** Lid handling: the motor coasts for a while after opening, and spins up / identifies after closing. */
const SPINDOWN_DELAY = Math.floor(CPU_HZ * 0.4);
const SPINUP_DELAY = Math.floor(CPU_HZ * 0.6);
/** Mechanical limit of the head: seeks beyond this absolute position fail (hardware: 74:00:00 works, 74:30:00 fails). */
const SEEK_LIMIT_ABS_FRAMES = (74 * 60 + 10) * 75;
/** Seeks over at most this many sectors land directly on the target. */
const NEAR_SEEK = 75;
/** Delay between an acknowledge and the delivery of the next queued interrupt. */
export const CD_IRQ_DELAY = 1000;
const MAX_QUEUED = 6;

// ---------------------------------------------------------- drive states
const D_IDLE = 0;
const D_SEEK = 1;
const D_READ = 2;
const D_PLAY = 3;
// what a D_SEEK leads to
const P_SEEK = 0;
const P_READ = 1;
const P_PLAY = 2;

// stat bits
const ST_ERROR = 0x01;
const ST_MOTOR = 0x02;
const ST_SEEKERR = 0x04;
const ST_SHELL = 0x10;
const ST_READ = 0x20;
const ST_SEEK = 0x40;
const ST_PLAY = 0x80;

// error codes (second byte of INT5)
const ERR_BAD_VALUE = 0x10;
const ERR_BAD_PARAMS = 0x20;
const ERR_BAD_CMD = 0x40;
const ERR_NOT_READY = 0x80;

/** [min, max] parameter count per command, undefined = invalid command. */
const PARAMS: Array<[number, number] | undefined> = [];
PARAMS[0x01] = [0, 0];
PARAMS[0x02] = [3, 3];
PARAMS[0x03] = [0, 1];
PARAMS[0x04] = [0, 0];
PARAMS[0x05] = [0, 0];
PARAMS[0x06] = [0, 0];
PARAMS[0x07] = [0, 0];
PARAMS[0x08] = [0, 0];
PARAMS[0x09] = [0, 0];
PARAMS[0x0a] = [0, 0];
PARAMS[0x0b] = [0, 0];
PARAMS[0x0c] = [0, 0];
PARAMS[0x0d] = [2, 2];
PARAMS[0x0e] = [1, 1];
PARAMS[0x0f] = [0, 0];
PARAMS[0x10] = [0, 0];
PARAMS[0x11] = [0, 0];
PARAMS[0x12] = [1, 1];
PARAMS[0x13] = [0, 0];
PARAMS[0x14] = [1, 1];
PARAMS[0x15] = [0, 0];
PARAMS[0x16] = [0, 0];
PARAMS[0x19] = [1, 16];
PARAMS[0x1a] = [0, 0];
PARAMS[0x1b] = [0, 0];
PARAMS[0x1e] = [0, 0];

// -------------------------------------------------------------- XA tables
const XA_POS = [0, 60, 115, 98];
const XA_NEG = [0, 0, -52, -55];
/** ZigZag interpolation tables, [table 0..6][tap 1..29] (psx-spx). */
const ZIGZAG: number[][] = [
  [0, 0, 0, 0, 0, -2, 10, -34, 65, -84, 52, 9, -266, 1024, -2680, 9036, 26516, -6016, 3021, -1571, 848, -365, 107, 10, -16, 17, -8, 3, -1],
  [0, 0, 0, -2, 0, 3, -19, 60, -75, 162, -227, 306, -67, -615, 3229, 29883, -4532, 2488, -1471, 882, -424, 166, -27, 5, 6, -8, 3, -1, 0],
  [0, 0, -1, 3, -2, -5, 31, -74, 179, -402, 689, -926, 1272, -1446, 31033, -1446, 1272, -926, 689, -402, 179, -74, 31, -5, -2, 3, -1, 0, 0],
  [0, -1, 3, -8, 6, 5, -27, 166, -424, 882, -1471, 2488, -4532, 29883, 3229, -615, -67, 306, -227, 162, -75, 60, -19, 3, 0, -2, 0, 0, 0],
  [-1, 3, -8, 17, -16, 10, 107, -365, 848, -1571, 3021, -6016, 26516, 9036, -2680, 1024, -266, 9, 52, -84, 65, -34, 10, -1, 0, 1, 0, 0, 0],
  [2, -8, 16, -35, 43, 26, -235, 635, -1352, 2810, -5882, 21472, 15367, -4681, 2062, -839, 347, -68, -23, 70, -35, 17, -5, 0, 0, 0, 0, 0, 0],
  [-5, 17, -35, 70, -23, -68, 347, -839, 2062, -4681, 15367, 21472, -5882, 2810, -1352, 635, -235, 26, 43, -35, 16, -8, 2, 0, 0, 0, 0, 0, 0],
];

const XA_FIFO_PAIRS = 32768;

interface QueuedInt {
  type: number;
  bytes: number[];
}

const bcd = (v: number): number => (((v / 10) | 0) << 4) | v % 10;
const unbcd = (v: number): number => (v >> 4) * 10 + (v & 15);
const isBcd = (v: number): boolean => (v & 15) <= 9 && v >> 4 <= 9;

export class Cdrom implements MmioDevice, DmaPort, CdAudioSource {
  /** Region reported by GetID / Test 0x22. */
  region: 'SCEA' | 'SCEE' | 'SCEI' = 'SCEA';

  private disc: Disc | null = null;

  private readonly evFirst: EventId;
  private readonly evSecond: EventId;
  private readonly evSector: EventId;
  private readonly evIrq: EventId;
  private readonly evMotor: EventId;

  // register file
  private index = 0;
  private readonly params = new Uint8Array(16);
  private paramCount = 0;
  private readonly resp = new Uint8Array(16);
  private respPos = 0;
  private respLen = 0;
  private intEnable = 0;
  private intFlag = 0;
  private busy = false;
  private readonly queue: QueuedInt[] = [];

  // command in flight
  private firstType = 0;
  private firstBytes: number[] = [];
  private secondFn: (() => void) | null = null;

  // data FIFO / sector buffer
  private readonly raw = new Uint8Array(2352);
  private readonly sectorBuf = new Uint8Array(2352);
  private sectorOff = 0;
  private sectorSize = 0;
  private readonly dataBuf = new Uint8Array(2352);
  private dataPos = 0;
  private dataLen = 0;

  // drive
  private motorOn = false;
  private shellOpen = false; // latched "lid was opened" bit, cleared by GetStat
  private lidOpen = false; // lid physically open
  private seekError = false;
  private spinReadyAt = 0;
  private errorBit = false;
  private drive = D_IDLE;
  private purpose = P_SEEK;
  private mode = 0x20;
  private headLba = 0; // where the head currently is
  private curLba = 0; // last sector delivered / played
  private readLba = 0; // next sector to read / play
  private seekLba = 0;
  private setlocPending = false;
  private nextSectorTime = 0;
  private filterFile = 0;
  private filterChan = 0;
  private playTrack = 0;
  private playDir = 0;
  private reportCount = 0;
  private hasHeader = false;
  private readonly lastLoc = new Uint8Array(8);
  private peak = 0;

  // audio
  private muted = false;
  private adpcmMuted = false;
  private atv = [0x80, 0, 0x80, 0]; // L->L, L->R, R->R, R->L
  private atvLatched = [0x80, 0, 0x80, 0];
  private readonly cdda = new Int16Array(1176);
  private cddaPos = 588;
  private readonly xaFifo = new Int16Array(XA_FIFO_PAIRS * 2);
  private xaR = 0;
  private xaW = 0;
  private xaCount = 0;
  private readonly xaOld = [0, 0];
  private readonly xaOlder = [0, 0];
  private readonly ringL = new Int32Array(32);
  private readonly ringR = new Int32Array(32);
  private ringP = 0;
  private sixStep = 6;
  private readonly tmpL = new Int32Array(28);
  private readonly tmpR = new Int32Array(28);

  constructor(
    private readonly sched: Scheduler,
    private readonly irq: Interrupts,
  ) {
    this.evFirst = sched.register('cd.first', () => this.onFirst());
    this.evSecond = sched.register('cd.second', () => this.onSecond());
    this.evSector = sched.register('cd.sector', () => this.onSector());
    this.evIrq = sched.register('cd.irq', () => this.onIrqDelay());
    this.evMotor = sched.register('cd.motor', () => this.onMotor());
  }

  // ------------------------------------------------------------ lifecycle

  reset(): void {
    this.sched.cancel(this.evFirst);
    this.sched.cancel(this.evSecond);
    this.sched.cancel(this.evSector);
    this.sched.cancel(this.evIrq);
    this.sched.cancel(this.evMotor);
    this.index = 0;
    this.paramCount = 0;
    this.respPos = this.respLen = 0;
    this.intEnable = 0;
    this.intFlag = 0;
    this.busy = false;
    this.queue.length = 0;
    this.secondFn = null;
    this.dataPos = this.dataLen = 0;
    this.sectorSize = 0;
    this.motorOn = this.disc !== null;
    this.shellOpen = false;
    this.lidOpen = false;
    this.seekError = false;
    this.spinReadyAt = 0;
    this.errorBit = false;
    this.drive = D_IDLE;
    this.mode = 0x20;
    this.headLba = this.curLba = this.readLba = this.seekLba = 0;
    this.setlocPending = false;
    this.filterFile = this.filterChan = 0;
    this.playDir = 0;
    this.hasHeader = false;
    this.muted = false;
    this.adpcmMuted = false;
    this.atv = [0x80, 0, 0x80, 0];
    this.atvLatched = [0x80, 0, 0x80, 0];
    this.cddaPos = 588;
    this.flushXa();
    this.xaOld[0] = this.xaOld[1] = this.xaOlder[0] = this.xaOlder[1] = 0;
  }

  setDisc(disc: Disc | null): void {
    const hot = this.sched.now > 0 || this.disc !== null;
    if (hot) this.openLid();
    this.disc = disc;
    this.stopDrive();
    this.flushXa();
    this.setlocPending = false;
    this.hasHeader = false;
    this.headLba = this.curLba = this.readLba = 0;
    this.secondFn = null;
    this.sched.cancel(this.evSecond);
    if (hot) this.closeLid();
    else this.motorOn = disc !== null;
  }

  /** Open the drive cover: everything stops, the controller reports INT5 and the motor coasts to a halt. */
  openLid(): void {
    if (this.lidOpen) return;
    this.lidOpen = true;
    this.shellOpen = true;
    this.cancelSecond();
    this.sched.cancel(this.evFirst);
    this.stopDrive();
    this.flushXa();
    this.busy = false;
    this.setlocPending = false;
    this.hasHeader = false;
    this.spinReadyAt = 0;
    this.sched.schedule(this.evMotor, SPINDOWN_DELAY);
    this.queueInt(5, [ST_ERROR, 0x08]);
  }

  /** Close the drive cover: the shell bit stays latched until GetStat, the motor spins up after a while. */
  closeLid(): void {
    if (!this.lidOpen) return;
    this.lidOpen = false;
    this.shellOpen = true;
    this.sched.cancel(this.evMotor);
    this.motorOn = false;
    if (this.disc) {
      this.spinReadyAt = this.sched.now + SPINUP_DELAY;
      this.sched.schedule(this.evMotor, SPINUP_DELAY);
    }
  }

  private onMotor(): void {
    this.motorOn = !this.lidOpen && this.disc !== null;
  }

  // ----------------------------------------------------------------- MMIO

  read(addr: number, size: number): number {
    const reg = addr & 3;
    if (reg === 2 && size > 1) {
      let v = 0;
      for (let i = 0; i < size; i++) v |= this.readData() << (8 * i);
      return v >>> 0;
    }
    switch (reg) {
      case 0:
        return this.statusReg();
      case 1:
        return this.respPos < this.respLen ? this.resp[this.respPos++] : 0;
      case 2:
        return this.readData();
      default:
        return (this.index & 1 ? 0xe0 | this.intFlag : 0xe0 | this.intEnable) & 0xff;
    }
  }

  write(addr: number, _size: number, value: number): void {
    const v = value & 0xff;
    const reg = addr & 3;
    if (reg === 0) {
      this.index = v & 3;
      return;
    }
    const k = this.index * 4 + reg;
    switch (k) {
      case 1: // idx0 command
        this.writeCommand(v);
        break;
      case 2: // idx0 parameter
        if (this.paramCount < 16) this.params[this.paramCount++] = v;
        break;
      case 3: // idx0 request
        if (v & 0x80) {
          if (this.dataPos >= this.dataLen) {
            this.dataBuf.set(this.sectorBuf.subarray(this.sectorOff, this.sectorOff + this.sectorSize));
            this.dataPos = 0;
            this.dataLen = this.sectorSize;
          }
        } else {
          this.dataPos = this.dataLen = 0;
        }
        break;
      case 7: // idx1 interrupt flag
        this.ackInterrupts(v);
        break;
    }
    // registers whose meaning depends on the index
    switch (k) {
      case 6: // 1802.1 interrupt enable
        this.intEnable = v & 0x1f;
        if (this.intFlag & this.intEnable) this.irq.raise(Irq.CDROM);
        break;
      case 10: // 1802.2 ATV0 L->L
        this.atv[0] = v;
        break;
      case 11: // 1803.2 ATV1 L->R
        this.atv[1] = v;
        break;
      case 13: // 1801.3 ATV2 R->R
        this.atv[2] = v;
        break;
      case 14: // 1802.3 ATV3 R->L
        this.atv[3] = v;
        break;
      case 15: // 1803.3 apply / mute
        this.adpcmMuted = (v & 1) !== 0;
        if (v & 0x20) this.atvLatched = this.atv.slice();
        break;
    }
  }

  private statusReg(): number {
    let s = this.index;
    if (this.xaCount > 0) s |= 0x04;
    if (this.paramCount === 0) s |= 0x08;
    if (this.paramCount < 16) s |= 0x10;
    if (this.respPos < this.respLen) s |= 0x20;
    if (this.dataPos < this.dataLen) s |= 0x40;
    if (this.busy) s |= 0x80;
    return s;
  }

  private readData(): number {
    return this.dataPos < this.dataLen ? this.dataBuf[this.dataPos++] : 0;
  }

  // ------------------------------------------------------------------ DMA

  dmaRead(): number {
    let v = 0;
    for (let i = 0; i < 4; i++) v |= this.readData() << (8 * i);
    return v >>> 0;
  }

  dmaWrite(_value: number): void {
    /* the CD-ROM is read-only */
  }

  // -------------------------------------------------------------- interrupts

  /** Queue (or immediately latch) an interrupt together with its response. */
  private queueInt(type: number, bytes: number[]): void {
    if (this.intFlag === 0 && this.queue.length === 0 && !this.sched.isScheduled(this.evIrq)) {
      this.deliver(type, bytes);
      return;
    }
    if (type === 1 && this.queue.length >= MAX_QUEUED) return; // overrun: sector is lost
    this.queue.push({ type, bytes });
  }

  private deliver(type: number, bytes: number[]): void {
    const n = Math.min(bytes.length, 16);
    for (let i = 0; i < n; i++) this.resp[i] = bytes[i];
    this.respPos = 0;
    this.respLen = n;
    this.intFlag = type;
    if (this.intFlag & this.intEnable) this.irq.raise(Irq.CDROM);
  }

  private ackInterrupts(v: number): void {
    this.intFlag &= ~(v & 0x1f) & 0x1f;
    if (v & 0x40) this.paramCount = 0;
    if (this.intFlag === 0 && this.queue.length > 0 && !this.sched.isScheduled(this.evIrq)) {
      this.sched.schedule(this.evIrq, CD_IRQ_DELAY);
    }
  }

  private onIrqDelay(): void {
    if (this.intFlag === 0 && this.queue.length > 0) {
      const q = this.queue.shift()!;
      this.deliver(q.type, q.bytes);
    }
  }

  // ---------------------------------------------------------------- status

  private statByte(): number {
    let s = 0;
    if (this.motorOn) s |= ST_MOTOR;
    if (this.shellOpen || this.lidOpen) s |= ST_SHELL;
    if (this.seekError) s |= ST_SEEKERR;
    if (this.errorBit) s |= ST_ERROR;
    switch (this.drive) {
      case D_READ:
        s |= ST_READ;
        break;
      case D_SEEK:
        s |= ST_SEEK;
        break;
      case D_PLAY:
        s |= ST_PLAY;
        break;
    }
    return s;
  }

  // -------------------------------------------------------------- commands

  private writeCommand(cmd: number): void {
    if (this.busy) {
      this.paramCount = 0;
      return; // controller busy: command ignored
    }
    const n = this.paramCount;
    this.paramCount = 0;
    this.busy = true;
    this.execCommand(cmd, n);
  }

  /** Schedule the first response `delay` cycles from now. */
  private first(delay: number, type: number, bytes: number[]): void {
    this.firstType = type;
    this.firstBytes = bytes;
    this.sched.schedule(this.evFirst, delay);
  }

  /** Schedule the second response callback `delay` cycles from now. */
  private second(delay: number, fn: () => void): void {
    this.secondFn = fn;
    this.sched.schedule(this.evSecond, delay);
  }

  private cancelSecond(): void {
    this.secondFn = null;
    this.sched.cancel(this.evSecond);
  }

  private onFirst(): void {
    this.busy = false;
    this.queueInt(this.firstType, this.firstBytes);
  }

  private onSecond(): void {
    const fn = this.secondFn;
    this.secondFn = null;
    if (fn) fn();
  }

  private error(code: number, delay = CD_FIRST_DELAY): void {
    this.first(delay, 5, [this.statByte() | ST_ERROR, code]);
  }

  private bcdLbaToMsf(lba: number): [number, number, number] {
    const a = lba + 150;
    return [bcd((a / 4500) | 0), bcd(((a / 75) | 0) % 60), bcd(a % 75)];
  }

  private execCommand(cmd: number, n: number): void {
    const p = this.params;
    const spec = PARAMS[cmd];
    if (!spec) {
      this.error(ERR_BAD_CMD);
      return;
    }
    if (n < spec[0] || n > spec[1]) {
      this.error(ERR_BAD_PARAMS);
      return;
    }
    const disc = this.lidOpen ? null : this.disc;
    const stat = this.statByte();

    switch (cmd) {
      case 0x01: // GetStat
        this.first(GETSTAT_FIRST_DELAY, 3, [stat]);
        if (!this.lidOpen) {
          this.shellOpen = false;
          this.seekError = false;
        }
        break;

      case 0x02: {
        // SetLoc
        if (!isBcd(p[0]) || !isBcd(p[1]) || !isBcd(p[2]) || unbcd(p[1]) >= 60 || unbcd(p[2]) >= 75) {
          this.error(ERR_BAD_VALUE);
          break;
        }
        const lba = (unbcd(p[0]) * 60 + unbcd(p[1])) * 75 + unbcd(p[2]) - 150;
        this.seekLba = lba;
        this.setlocPending = true;
        this.first(SETLOC_FIRST_DELAY, 3, [stat]);
        break;
      }

      case 0x03: // Play
      case 0x06: // ReadN
      case 0x1b: {
        // ReadS
        if (!disc) {
          this.error(ERR_NOT_READY);
          break;
        }
        let target: number;
        let trackNum = 0;
        if (cmd === 0x03 && n >= 1 && p[0] !== 0) {
          if (!isBcd(p[0])) {
            this.error(ERR_BAD_VALUE);
            break;
          }
          trackNum = unbcd(p[0]);
          const t = disc.tracks[trackNum - 1];
          if (!t) {
            this.error(ERR_BAD_VALUE);
            break;
          }
          target = t.startLba;
        } else if (this.setlocPending) {
          target = this.seekLba;
        } else {
          target = this.headLba;
        }
        this.first(READ_FIRST_DELAY, 3, [stat]);
        this.startTransfer(target, cmd === 0x03 ? P_PLAY : P_READ);
        break;
      }

      case 0x04: // Forward
      case 0x05: // Backward
        if (this.drive !== D_PLAY && !(this.drive === D_SEEK && this.purpose === P_PLAY)) {
          this.error(ERR_NOT_READY);
          break;
        }
        this.playDir = cmd === 0x04 ? 1 : -1;
        this.first(CD_FIRST_DELAY, 3, [stat]);
        break;

      case 0x07: // MotorOn
        if (this.motorOn) {
          this.error(ERR_BAD_PARAMS);
          break;
        }
        this.first(CD_FIRST_DELAY, 3, [stat]);
        this.second(CD_FIRST_DELAY + 0x10bd93, () => {
          this.motorOn = true;
          this.queueInt(2, [this.statByte()]);
        });
        break;

      case 0x08: {
        // Stop
        const wasActive = this.drive !== D_IDLE;
        this.cancelSecond();
        this.stopDrive();
        this.flushXa();
        this.first(CD_FIRST_DELAY, 3, [stat]);
        const d = this.motorOn ? (this.mode & 0x80 ? 0x18a6076 : 0xd38acb) : 0x1df2;
        this.second(CD_FIRST_DELAY + (wasActive || this.motorOn ? d : 0x1df2), () => {
          this.motorOn = false;
          this.queueInt(2, [this.statByte()]);
        });
        break;
      }

      case 0x09: {
        // Pause
        const wasActive = this.drive === D_READ || this.drive === D_PLAY;
        // Pausing backs the head up a few sectors: GetlocL then reports an older header than GetlocP.
        if (this.drive === D_READ && this.hasHeader) this.loadHeader(this.curLba - 3);
        this.cancelSecond();
        this.stopDrive();
        this.flushXa();
        const ack = wasActive ? PAUSE_FIRST_DELAY : CD_FIRST_DELAY;
        this.first(ack, 3, [stat]);
        const d = wasActive ? (this.mode & 0x80 ? PAUSE_SECOND_2X : PAUSE_SECOND_1X) : 0x1df2;
        this.second(ack + d, () => this.queueInt(2, [this.statByte()]));
        break;
      }

      case 0x0a: // Init
        this.cancelSecond();
        this.stopDrive();
        this.flushXa();
        this.mode = 0x20;
        this.muted = false;
        this.setlocPending = false;
        this.first(INIT_FIRST_DELAY, 3, [stat]);
        this.second(INIT_FIRST_DELAY + INIT_SECOND_DELAY, () => {
          if (this.disc) {
            this.motorOn = true;
            // The head returns to the start of the disc (inside the pregap). The header latch is only
            // refreshed if the drive has read something since power-on.
            this.headLba = 0;
            if (this.hasHeader) {
              this.curLba = -8;
              this.loadHeader(-3);
            } else this.curLba = -7;
          }
          this.queueInt(2, [this.statByte()]);
        });
        break;

      case 0x0b: // Mute
        this.muted = true;
        this.first(MUTE_FIRST_DELAY, 3, [stat]);
        break;
      case 0x0c: // Demute
        this.muted = false;
        this.first(DEMUTE_FIRST_DELAY, 3, [stat]);
        break;

      case 0x0d: // SetFilter
        this.filterFile = p[0];
        this.filterChan = p[1];
        this.first(CD_FIRST_DELAY, 3, [stat]);
        break;

      case 0x0e: // SetMode
        this.mode = p[0];
        this.first(SETMODE_FIRST_DELAY, 3, [stat]);
        break;

      case 0x0f: // GetParam
        this.first(CD_FIRST_DELAY, 3, [stat, this.mode, 0, this.filterFile, this.filterChan]);
        break;

      case 0x10: // GetLocL
        if (!this.hasHeader || !this.motorOn) {
          this.error(ERR_NOT_READY);
          break;
        }
        this.first(CD_FIRST_DELAY, 3, Array.from(this.lastLoc));
        break;

      case 0x11: {
        // GetLocP
        if (!disc || !this.motorOn) {
          this.error(ERR_NOT_READY);
          break;
        }
        // A sector whose Q fails its checksum leaves the previously read position in place.
        let qLba = this.curLba;
        const bad = disc.badSubQ;
        if (bad) while (bad.has(qLba)) qLba--;
        const q = this.subQ(qLba);
        this.first(CD_FIRST_DELAY, 3, q);
        break;
      }

      case 0x12: // SetSession
        if (!disc) {
          this.error(ERR_NOT_READY);
          break;
        }
        if (p[0] === 0 || p[0] > 1) {
          this.error(ERR_BAD_VALUE);
          break;
        }
        this.first(CD_FIRST_DELAY, 3, [stat]);
        this.second(CD_FIRST_DELAY + 0x10000, () => this.queueInt(2, [this.statByte()]));
        break;

      case 0x13: // GetTN
        if (!disc) {
          this.error(ERR_NOT_READY);
          break;
        }
        this.first(CD_FIRST_DELAY, 3, [stat, 0x01, bcd(disc.tracks.length)]);
        break;

      case 0x14: {
        // GetTD
        if (!disc) {
          this.error(ERR_NOT_READY);
          break;
        }
        if (!isBcd(p[0])) {
          this.error(ERR_BAD_VALUE);
          break;
        }
        const t = unbcd(p[0]);
        let lba: number;
        if (t === 0) lba = disc.leadOutLba;
        else if (t <= disc.tracks.length) lba = disc.tracks[t - 1].startLba;
        else {
          this.error(ERR_BAD_VALUE);
          break;
        }
        const m = this.bcdLbaToMsf(lba);
        this.first(CD_FIRST_DELAY, 3, [stat, m[0], m[1]]);
        break;
      }

      case 0x15: // SeekL
      case 0x16: {
        // SeekP
        if (!disc) {
          this.error(ERR_NOT_READY);
          break;
        }
        const target = this.setlocPending ? this.seekLba : this.headLba;
        this.first(CD_FIRST_DELAY, 3, [stat]);
        this.startTransfer(target, P_SEEK);
        break;
      }

      case 0x19: // Test
        this.test(p[0], stat);
        break;

      case 0x1a: // GetID
        this.getId(stat);
        break;

      case 0x1e: // ReadTOC
        if (!disc) {
          this.error(ERR_NOT_READY);
          break;
        }
        this.cancelSecond();
        this.stopDrive();
        this.first(CD_FIRST_DELAY, 3, [stat]);
        this.second(CD_FIRST_DELAY + 16_000_000, () => this.queueInt(2, [this.statByte()]));
        break;
    }
  }

  private test(sub: number, stat: number): void {
    switch (sub) {
      case 0x04: // reset SCEx counters
      case 0x05: // read SCEx counters (total, success)
        this.first(CD_FIRST_DELAY, 3, sub === 0x05 ? [0, 0] : [stat]);
        break;
      case 0x20: // controller BIOS date / version (yy mm dd ver)
        this.first(CD_FIRST_DELAY, 3, [0x98, 0x06, 0x10, 0xc3]);
        break;
      case 0x22: {
        const s = this.region === 'SCEA' ? 'for U/C' : this.region === 'SCEE' ? 'for Europe' : 'for Japan';
        this.first(CD_FIRST_DELAY, 3, Array.from(s, (c) => c.charCodeAt(0)));
        break;
      }
      case 0x60: // read a drive register
      case 0x71:
        this.first(CD_FIRST_DELAY, 3, [0x00]);
        break;
      default:
        this.error(ERR_BAD_VALUE);
    }
  }

  private getId(stat: number): void {
    const disc = this.lidOpen ? null : this.disc;
    this.first(CD_FIRST_DELAY, 3, [stat]);
    // right after the lid was closed the drive first has to spin up and read the TOC
    const wait = Math.max(GETID_SECOND_DELAY, this.spinReadyAt - this.sched.now);
    this.second(CD_FIRST_DELAY + wait, () => {
      const s = this.statByte();
      if (!disc) {
        this.queueInt(5, [0x08, 0x40, 0, 0, 0, 0, 0, 0]);
      } else if (disc.tracks.length > 0 && disc.tracks[0].isAudio) {
        this.queueInt(5, [0x0a, 0x90, 0, 0, 0, 0, 0, 0]);
      } else {
        const r = this.region === 'SCEA' ? 'A' : this.region === 'SCEE' ? 'E' : 'I';
        this.queueInt(2, [s, 0x00, 0x20, 0x00, 0x53, 0x43, 0x45, r.charCodeAt(0)]);
      }
    });
  }

  // ----------------------------------------------------------- drive model

  /** Stop any read / play / seek activity (state only; no responses). */
  private stopDrive(): void {
    this.sched.cancel(this.evSector);
    if (this.drive === D_SEEK && this.purpose === P_SEEK) this.cancelSecond();
    this.drive = D_IDLE;
    this.playDir = 0;
    this.cddaPos = 588;
  }

  private seekTicks(from: number, to: number): number {
    const MIN_SEEK_TICKS = 100_000; // ~3 ms
    let t = 0;
    if (!this.motorOn) {
      t += CPU_HZ >> 1; // spin-up
      this.motorOn = true;
    }
    const dist = Math.abs(to - from);
    // Even a seek to the current position takes a few milliseconds on hardware. Without
    // this minimum the INT2 would follow the INT3 almost immediately and its I_STAT edge
    // would be swallowed by the acknowledge at the end of the BIOS/libcd IRQ handler.
    t += MIN_SEEK_TICKS;
    if (dist > 0) t += Math.floor(CPU_HZ * 0.45 * Math.sqrt(Math.min(dist, 333_000) / 333_000));
    return t;
  }

  private startTransfer(target: number, purpose: number): void {
    this.cancelSecond();
    this.sched.cancel(this.evSector);
    this.flushXa();
    this.setlocPending = false;
    this.playDir = 0;
    const seek = this.seekTicks(this.headLba, target);
    this.readLba = target;
    this.drive = D_SEEK;
    this.purpose = purpose;
    this.reportCount = 0;
    this.playTrack = this.trackAt(target)?.number ?? 0;
    const now = this.sched.now;
    if (purpose === P_SEEK) {
      const from = this.headLba;
      this.second(CD_FIRST_DELAY + seek, () => {
        this.drive = D_IDLE;
        if (target + 150 > SEEK_LIMIT_ABS_FRAMES) {
          // the head hit the mechanical end: motor stops, seek-error bit, INT5
          this.motorOn = false;
          this.seekError = true;
          this.hasHeader = false;
          this.queueInt(5, [this.statByte(), 0x04]);
          return;
        }
        // Hardware lands a little off the requested sector (ps1-tests cdrom/getloc): short seeks end on
        // the target header with the subchannel 5 sectors behind, long seeks 1 sector behind with the
        // subchannel 3 ahead.
        const near = Math.abs(target - from) <= NEAR_SEEK;
        this.headLba = target;
        this.curLba = near ? target - 5 : target + 3;
        this.loadHeader(near ? target : target - 1);
        this.queueInt(2, [this.statByte()]);
      });
      return;
    }
    const period = this.sectorPeriod();
    const start =
      purpose === P_PLAY ? READ_FIRST_DELAY + seek + 1 : READ_FIRST_DELAY + Math.max(seek + period, FIRST_SECTOR_MIN);
    this.nextSectorTime = now + start;
    this.sched.scheduleAt(this.evSector, this.nextSectorTime);
  }

  /** Latch the header + subheader of the sector at `lba` as the GetlocL answer. */
  private loadHeader(lba: number): void {
    if (!this.disc) return;
    this.disc.readSector(lba, this.raw);
    this.fixHeader(lba);
    for (let i = 0; i < 4; i++) this.lastLoc[i] = this.raw[12 + i];
    for (let i = 0; i < 4; i++) this.lastLoc[4 + i] = this.raw[16 + i];
    this.hasHeader = true;
  }

  private sectorPeriod(): number {
    return this.mode & 0x80 ? CD_SECTOR_2X : CD_SECTOR_1X;
  }

  private onSector(): void {
    if (this.drive === D_SEEK) {
      this.drive = this.purpose === P_PLAY ? D_PLAY : D_READ;
      this.headLba = this.readLba;
    }
    if (this.drive === D_READ) this.readTick();
    else if (this.drive === D_PLAY) this.playTick();
    if (this.drive === D_READ || this.drive === D_PLAY) {
      this.nextSectorTime += this.drive === D_PLAY ? CD_SECTOR_1X : this.sectorPeriod();
      this.sched.scheduleAt(this.evSector, this.nextSectorTime);
    }
  }

  private endOfDisc(): void {
    this.drive = D_IDLE;
    this.cddaPos = 588;
    this.queueInt(4, [this.statByte()]);
  }

  private fixHeader(lba: number): void {
    const r = this.raw;
    let sync = r[0] === 0 && r[11] === 0;
    for (let i = 1; i < 11 && sync; i++) if (r[i] !== 0xff) sync = false;
    if (!sync) {
      r[0] = 0;
      r.fill(0xff, 1, 11);
      r[11] = 0;
      const m = this.bcdLbaToMsf(lba);
      r[12] = m[0];
      r[13] = m[1];
      r[14] = m[2];
      r[15] = 2;
    }
  }

  private readTick(): void {
    const disc = this.disc;
    const lba = this.readLba;
    if (!disc || lba >= disc.leadOutLba) {
      this.endOfDisc();
      return;
    }
    disc.readSector(lba, this.raw);
    this.fixHeader(lba);
    const r = this.raw;
    this.curLba = lba;
    this.headLba = lba + 1;
    this.readLba = lba + 1;
    for (let i = 0; i < 4; i++) this.lastLoc[i] = r[12 + i];
    for (let i = 0; i < 4; i++) this.lastLoc[4 + i] = r[16 + i];
    this.hasHeader = true;

    const sub = r[18];
    if (this.mode & 0x40 && (sub & 0x24) === 0x24) {
      // real-time ADPCM audio sector: decoded, never delivered through the data FIFO
      if (!(this.mode & 0x08) || (r[16] === this.filterFile && r[17] === this.filterChan)) this.decodeXa();
      return;
    }
    if (this.mode & 0x20) {
      this.sectorOff = 12;
      this.sectorSize = 0x924;
    } else {
      this.sectorOff = r[15] === 1 ? 16 : 24;
      this.sectorSize = 0x800;
    }
    this.sectorBuf.set(r);
    this.queueInt(1, [this.statByte()]);
  }

  private playTick(): void {
    const disc = this.disc;
    const lba = this.readLba;
    if (!disc || lba >= disc.leadOutLba || lba < 0) {
      this.endOfDisc();
      return;
    }
    const track = this.trackAt(lba);
    if (this.mode & 0x02 && track && track.number !== this.playTrack) {
      this.endOfDisc(); // auto-pause at track end
      return;
    }
    this.curLba = lba;
    this.headLba = lba + 1;
    this.cddaPos = 588;
    this.peak = 0;
    if (track && track.isAudio) {
      disc.readSector(lba, this.raw);
      const r = this.raw;
      let pk = 0;
      for (let i = 0; i < 1176; i++) {
        const s = ((r[2 * i] | (r[2 * i + 1] << 8)) << 16) >> 16;
        this.cdda[i] = s;
        const a = s < 0 ? -s : s;
        if (a > pk) pk = a;
      }
      this.peak = pk;
      this.cddaPos = 0;
    }
    if (this.mode & 0x04 && this.reportCount++ % 10 === 0) {
      const q = this.subQ(lba);
      const rel = (q[6] & 1) !== 0; // alternate relative / absolute
      this.queueInt(1, [
        this.statByte(),
        q[0],
        q[1],
        rel ? q[2] : q[5],
        rel ? q[3] | 0x80 : q[6],
        rel ? q[4] : q[7],
        this.peak & 0xff,
        this.peak >> 8,
      ]);
    }
    if (this.playDir !== 0) {
      let next = lba + this.playDir * 10;
      if (next < 0) next = 0;
      this.readLba = next;
    } else {
      this.readLba = lba + 1;
    }
  }

  private trackAt(lba: number): DiscTrack | null {
    const d = this.disc;
    if (!d) return null;
    let found: DiscTrack | null = null;
    for (const t of d.tracks) if (t.startLba <= lba) found = t;
    return found ?? (d.tracks.length > 0 ? d.tracks[0] : null);
  }

  /**
   * Synthesised subchannel Q for `lba` (GetLocP response):
   * [track, index, relMM, relSS, relFF, absMM, absSS, absFF], all BCD.
   */
  private subQ(lba: number): number[] {
    const d = this.disc!;
    let track = 0xaa;
    let index = 1;
    let rel: number;
    if (lba >= d.leadOutLba) {
      rel = lba - d.leadOutLba;
    } else {
      const t = d.tracks[0] && lba < d.tracks[0].startLba ? d.tracks[0] : this.trackAt(lba);
      if (!t) {
        track = 1;
        rel = 0;
      } else {
        track = t.number;
        if (lba < t.startLba) {
          index = 0;
          rel = t.startLba - lba - 1; // the pregap counts down to 00:00:00 at the last sector
        } else rel = lba - t.startLba;
      }
    }
    const r = [bcd((rel / 4500) | 0), bcd(((rel / 75) | 0) % 60), bcd(rel % 75)];
    const a = this.bcdLbaToMsf(lba);
    const tn = track === 0xaa ? 0xaa : bcd(track);
    return [tn, bcd(index), r[0], r[1], r[2], a[0], a[1], a[2]];
  }

  // ------------------------------------------------------------------ audio

  private flushXa(): void {
    this.xaR = this.xaW = this.xaCount = 0;
    this.ringL.fill(0);
    this.ringR.fill(0);
    this.ringP = 0;
    this.sixStep = 6;
  }

  private decodeXa(): void {
    const r = this.raw;
    const coding = r[19];
    const stereo = (coding & 1) !== 0;
    const half = (coding & 4) !== 0;
    const bits8 = (coding & 0x10) !== 0;
    const nBlocks = bits8 ? 4 : 8;
    for (let g = 0; g < 18; g++) {
      const base = 24 + g * 128;
      for (let n = 0; n < nBlocks; n += stereo ? 2 : 1) {
        this.decodeBlock(base, n, bits8, 0, this.tmpL);
        if (stereo) {
          this.decodeBlock(base, n + 1, bits8, 1, this.tmpR);
          for (let j = 0; j < 28; j++) this.xaPush(this.tmpL[j], this.tmpR[j], half);
        } else {
          for (let j = 0; j < 28; j++) this.xaPush(this.tmpL[j], this.tmpL[j], half);
        }
      }
    }
  }

  private decodeBlock(base: number, n: number, bits8: boolean, ch: number, out: Int32Array): void {
    const r = this.raw;
    const hdr = r[base + 4 + n];
    let range = hdr & 15;
    if (range > 12) range = 9;
    const filter = (hdr >> 4) & 3;
    const f0 = XA_POS[filter];
    const f1 = XA_NEG[filter];
    let old = this.xaOld[ch];
    let older = this.xaOlder[ch];
    for (let j = 0; j < 28; j++) {
      let t: number;
      if (bits8) t = (r[base + 16 + n + j * 4] << 24) >> 16;
      else t = (((r[base + 16 + (n >> 1) + j * 4] >> ((n & 1) * 4)) & 15) << 28) >> 16;
      let s = t >> range;
      s += ((old * f0 + older * f1 + 32) / 64) | 0;
      if (s > 32767) s = 32767;
      else if (s < -32768) s = -32768;
      older = old;
      old = s;
      out[j] = s;
    }
    this.xaOld[ch] = old;
    this.xaOlder[ch] = older;
  }

  /** Feed one 37800 Hz sample pair (twice for 18900 Hz material). */
  private xaPush(l: number, r: number, half: boolean): void {
    this.xaIn(l, r);
    if (half) this.xaIn(l, r);
  }

  private xaIn(l: number, r: number): void {
    const p = this.ringP;
    this.ringL[p & 31] = l;
    this.ringR[p & 31] = r;
    this.ringP = p + 1;
    if (--this.sixStep !== 0) return;
    this.sixStep = 6;
    const np = this.ringP;
    for (let t = 0; t < 7; t++) {
      const tab = ZIGZAG[t];
      let sl = 0;
      let sr = 0;
      for (let i = 1; i <= 29; i++) {
        const c = tab[i - 1];
        if (c === 0) continue;
        const idx = (np - i) & 31;
        sl += ((this.ringL[idx] * c) / 32768) | 0;
        sr += ((this.ringR[idx] * c) / 32768) | 0;
      }
      if (sl > 32767) sl = 32767;
      else if (sl < -32768) sl = -32768;
      if (sr > 32767) sr = 32767;
      else if (sr < -32768) sr = -32768;
      if (this.xaCount < XA_FIFO_PAIRS) {
        this.xaFifo[this.xaW * 2] = sl;
        this.xaFifo[this.xaW * 2 + 1] = sr;
        this.xaW = (this.xaW + 1) & (XA_FIFO_PAIRS - 1);
        this.xaCount++;
      }
    }
  }

  nextCdSample(out: Int16Array): void {
    let l = 0;
    let r = 0;
    if (this.xaCount > 0) {
      l = this.xaFifo[this.xaR * 2];
      r = this.xaFifo[this.xaR * 2 + 1];
      this.xaR = (this.xaR + 1) & (XA_FIFO_PAIRS - 1);
      this.xaCount--;
      if (this.adpcmMuted || this.muted) l = r = 0;
    } else if (this.drive === D_PLAY && this.cddaPos < 588) {
      l = this.cdda[this.cddaPos * 2];
      r = this.cdda[this.cddaPos * 2 + 1];
      this.cddaPos++;
      if (this.muted) l = r = 0;
    } else {
      out[0] = 0;
      out[1] = 0;
      return;
    }
    const v = this.atvLatched;
    let ol = (l * v[0] + r * v[3]) >> 7;
    let or = (l * v[1] + r * v[2]) >> 7;
    if (ol > 32767) ol = 32767;
    else if (ol < -32768) ol = -32768;
    if (or > 32767) or = 32767;
    else if (or < -32768) or = -32768;
    out[0] = ol;
    out[1] = or;
  }
}
