/**
 * SIO0: controller / memory card port (0x1F801040-0x1F80104F).
 *
 * Timing: one byte takes 8 * (JOY_BAUD * prescaler) CPU cycles (prescaler from
 * JOY_MODE bits 0-1: 1x / 16x / 64x). The addressed device pulls /ACK low a
 * fixed number of cycles after the byte finished; that edge latches the IRQ
 * flag (JOY_STAT.9) and raises Irq.SIO0 if JOY_CTRL.12 is set. The last byte of
 * a transaction (and every byte when no device answers) gets no /ACK.
 */
import { Irq } from './types';
import type { MemoryCard, MmioDevice, PadState } from './types';
import type { EventId, Scheduler } from './scheduler';
import type { Interrupts } from './irq';

/** Cycles between the end of a byte and the /ACK falling edge. */
export const SIO_ACK_DELAY = 360;
/** Cycles /ACK stays low. */
export const SIO_ACK_WIDTH = 96;

const DEV_IDLE = 0; // waiting for the address byte
const DEV_PAD = 1;
const DEV_CARD = 2;
const DEV_DEAD = 3; // nobody answers until /JOYn is released

const CARD_SECTORS = 0x400;
const SECTOR_SIZE = 128;

export class Sio0 implements MmioDevice {
  private readonly evXfer: EventId;
  private readonly evAck: EventId;

  private mode = 0;
  private ctrl = 0;
  private baud = 0x88;
  private irqFlag = false;

  private readonly rx: number[] = [];
  private txPending = -1; // byte waiting in the TX FIFO (-1 = empty)
  private txByte = 0; // byte in the shifter
  private busy = false;
  private xferEnd = 0;
  private ackStart = -1;
  private ackEnd = -1;

  // device state machine
  private dev = DEV_IDLE;
  private slot = 0;
  private pos = 0;
  private cmd = 0;
  private sector = 0;
  private chk = 0;
  private prev = 0;
  private badSector = false;
  private readonly wbuf = new Uint8Array(SECTOR_SIZE);
  private readonly cardFlag = [0x08, 0x08];
  private readonly cardSeen = [false, false];

  constructor(
    private readonly sched: Scheduler,
    private readonly irq: Interrupts,
    private readonly pads: PadState[],
    private readonly memcards: MemoryCard[],
  ) {
    this.evXfer = sched.register('sio0.xfer', (late) => this.onXferEnd(late));
    this.evAck = sched.register('sio0.ack', () => this.onAck());
  }

  reset(): void {
    this.mode = 0;
    this.ctrl = 0;
    this.baud = 0x88;
    this.irqFlag = false;
    this.rx.length = 0;
    this.txPending = -1;
    this.busy = false;
    this.xferEnd = 0;
    this.ackStart = this.ackEnd = -1;
    this.dev = DEV_IDLE;
    this.resetPads();
    this.cardFlag[0] =this.cardFlag[1] = 0x08;
    this.cardSeen[0] = this.cardSeen[1] = false;
    this.sched.cancel(this.evXfer);
    this.sched.cancel(this.evAck);
  }

  // ---------------------------------------------------------------- MMIO

  read(addr: number, size: number): number {
    const off = addr & 0xf;
    const mask = size === 4 ? 0xffffffff : (1 << (size * 8)) - 1;
    let word: number;
    if (off < 4) {
      const v = this.rx.length ? this.rx.shift()! : 0;
      word = v;
    } else if (off < 8) {
      word = this.stat();
    } else if (off < 12) {
      word = (this.mode | (this.ctrl << 16)) >>> 0;
    } else {
      word = (this.baud << 16) >>> 0;
    }
    const shift = (off & 3) * 8;
    return ((word >>> shift) & mask) >>> 0;
  }

  write(addr: number, size: number, value: number): void {
    const off = addr & 0xf;
    if (off < 4) {
      if (off === 0) this.writeTx(value & 0xff);
      return;
    }
    if (off < 8) return; // JOY_STAT is read-only
    if (size === 4) {
      this.writeReg16(off, value & 0xffff);
      this.writeReg16(off + 2, value >>> 16);
    } else if (size === 2) {
      this.writeReg16(off, value & 0xffff);
    } else {
      const base = off & ~1;
      const cur = this.getReg16(base);
      const nv = off & 1 ? (cur & 0xff) | ((value & 0xff) << 8) : (cur & 0xff00) | (value & 0xff);
      this.writeReg16(base, nv);
    }
  }

  private getReg16(off: number): number {
    switch (off) {
      case 8:
        return this.mode;
      case 10:
        return this.ctrl;
      case 14:
        return this.baud;
      default:
        return 0;
    }
  }

  private writeReg16(off: number, v: number): void {
    switch (off) {
      case 8:
        this.mode = v & 0x13f; // bits 6-7 and 9-15 read as 0 (io-access-bitwidth log)
        break;
      case 10:
        this.writeCtrl(v);
        break;
      case 14:
        this.baud = v;
        break;
    }
  }

  private writeCtrl(v: number): void {
    if (v & 0x40) {
      // soft reset: clears FIFOs, flags and the control register
      this.rx.length = 0;
      this.irqFlag = false;
      this.ctrl = 0;
      this.txPending = -1;
      this.dev = DEV_IDLE;
      return;
    }
    if (v & 0x10) this.irqFlag = false; // acknowledge
    this.ctrl = v & 0x3f2f; // bits 4 (ack) and 6 (reset) are not stored
    if (!(v & 2)) this.dev = DEV_IDLE; // /JOYn released: device state machine restarts
    if (this.txPending >= 0 && !this.busy && this.ctrl & 1) this.startXfer(this.txPending);
  }

  private stat(): number {
    const now = this.sched.now;
    let s = 0;
    if (this.txPending < 0) s |= 1; // TXRDY1
    if (this.rx.length) s |= 2; // RX FIFO not empty
    if (!this.busy && this.txPending < 0) s |= 4; // TXRDY2
    if (now >= this.ackStart && now < this.ackEnd) s |= 0x80; // /ACK low
    if (this.irqFlag) s |= 0x200;
    const timer = this.busy ? Math.max(0, Math.min(0x1fffff, this.xferEnd - now)) : 0;
    return (s | (timer << 11)) >>> 0;
  }

  // ------------------------------------------------------------ transfer

  private bitCycles(): number {
    const f = this.mode & 3;
    const mult = f === 2 ? 16 : f === 3 ? 64 : 1;
    return Math.max(1, this.baud * mult);
  }

  private writeTx(b: number): void {
    if (this.busy || this.txPending >= 0) {
      this.txPending = b; // single-entry hold register
      return;
    }
    if (this.ctrl & 1) this.startXfer(b);
    else this.txPending = b;
  }

  private startXfer(b: number, at: number = this.sched.now): void {
    this.txPending = -1;
    this.txByte = b;
    this.busy = true;
    this.xferEnd = at + 8 * this.bitCycles();
    this.sched.scheduleAt(this.evXfer, this.xferEnd);
  }

  private onXferEnd(_late: number): void {
    const end = this.xferEnd;
    this.busy = false;
    const sel = (this.ctrl & 2) !== 0;
    let ack = false;
    let rx = 0xff;
    if (sel) {
      const r = this.exchange(this.txByte);
      rx = r & 0xff;
      ack = (r & 0x100) !== 0;
    }
    if (this.rx.length < 8) this.rx.push(rx);
    if (ack) {
      this.ackStart = end + SIO_ACK_DELAY;
      this.ackEnd = this.ackStart + SIO_ACK_WIDTH;
      this.sched.scheduleAt(this.evAck, this.ackStart);
    }
    if (this.ctrl & 0x800 && this.rx.length >= 1 << ((this.ctrl >> 8) & 3)) this.raiseIrq();
    if (this.txPending >= 0 && this.ctrl & 1) this.startXfer(this.txPending, end);
  }

  private onAck(): void {
    if (this.ctrl & 0x1000) this.raiseIrq();
  }

  private raiseIrq(): void {
    if (!this.irqFlag) {
      this.irqFlag = true;
      this.irq.raise(Irq.SIO0);
    }
  }

  // ------------------------------------------------------------- devices

  /** Returns rx byte | 0x100 if the device pulses /ACK. */
  private exchange(tx: number): number {
    switch (this.dev) {
      case DEV_IDLE:
        return this.address(tx);
      case DEV_PAD:
        return this.padByte(tx);
      case DEV_CARD:
        return this.cardByte(tx);
      default:
        return 0xff;
    }
  }

  private address(tx: number): number {
    const slot = (this.ctrl >> 13) & 1;
    this.slot = slot;
    this.pos = 1;
    if (tx === 0x01 && this.pads[slot]?.connected) {
      this.dev = DEV_PAD;
      return 0xff | 0x100;
    }
    if (tx === 0x81) {
      const mc = this.memcards[slot];
      if (mc?.connected) {
        if (!this.cardSeen[slot]) this.cardFlag[slot] = 0x08;
        this.cardSeen[slot] = true;
        this.dev = DEV_CARD;
        return 0xff | 0x100;
      }
      this.cardSeen[slot] = false;
    }
    this.dev = DEV_DEAD;
    return 0xff;
  }

  /** DualShock state per port. Analog mode starts off after reset, like the real pad. */
  private readonly dsConfig = [false, false];
  private readonly dsAnalog = [false, false];
  private readonly dsRumbleMap = [
    [0x00, 0x01, 0xff, 0xff, 0xff, 0xff],
    [0x00, 0x01, 0xff, 0xff, 0xff, 0xff],
  ];
  private dsCmd = 0;
  private dsCount = 0; // number of data bytes after the 0x5A byte
  private readonly dsArgs = new Uint8Array(6);

  private resetPads(): void {
    for (let i = 0; i < 2; i++) {
      this.dsConfig[i] = false;
      this.dsAnalog[i] = false;
      this.dsRumbleMap[i] = [0x00, 0x01, 0xff, 0xff, 0xff, 0xff];
    }
  }

  private dualShockId(): number {
    const s = this.slot;
    return this.dsConfig[s] ? 0xf3 : this.dsAnalog[s] ? 0x73 : 0x41;
  }

  /** Reply data byte `i` (0-based, after the 0x5A byte) of the current DualShock command. */
  private dualShockData(i: number, tx: number): number {
    const s = this.slot;
    const pad = this.pads[s];
    this.dsArgs[i] = tx;
    const poll = (): number => {
      let wire = ~pad.buttons & 0xffff;
      if (!this.dsAnalog[s] && !this.dsConfig[s]) wire |= 0x6; // L3/R3 only in analog mode
      switch (i) {
        case 0:
          return wire & 0xff;
        case 1:
          return wire >> 8;
        case 2:
          return pad.rx & 0xff;
        case 3:
          return pad.ry & 0xff;
        case 4:
          return pad.lx & 0xff;
        default:
          return pad.ly & 0xff;
      }
    };
    switch (this.dsCmd) {
      case 0x42: {
        const m = this.dsRumbleMap[s][i];
        if (m === 0x00) pad.rumbleSmall = tx & 1;
        else if (m === 0x01) pad.rumbleLarge = tx & 0xff;
        return poll();
      }
      case 0x43:
        return this.dsConfig[s] ? 0 : poll();
      case 0x45: // model, LED
        return [0x01, 0x02, this.dsAnalog[s] ? 1 : 0, 0x02, 0x01, 0x00][i];
      case 0x46:
        return (this.dsArgs[0] === 1 ? [0x00, 0x00, 0x01, 0x01, 0x01, 0x14] : [0x00, 0x00, 0x01, 0x02, 0x00, 0x0a])[i];
      case 0x47:
        return [0x00, 0x00, 0x02, 0x00, 0x01, 0x00][i];
      case 0x4c:
        return [0x00, 0x00, 0x00, this.dsArgs[0] === 1 ? 0x07 : 0x04, 0x00, 0x00][i];
      case 0x4d: {
        const map = this.dsRumbleMap[s];
        const old = map[i];
        map[i] = tx;
        return old;
      }
      default: // 0x44 and anything else: zeros
        return 0;
    }
  }

  /** Applies state changes of a finished config command (arguments are in dsArgs). */
  private dualShockFinish(): void {
    const s = this.slot;
    if (this.dsCmd === 0x43 && this.dsArgs[0] !== undefined) {
      if (this.dsArgs[0] === 1) this.dsConfig[s] = true;
      else if (this.dsArgs[0] === 0) this.dsConfig[s] = false;
    } else if (this.dsCmd === 0x44 && this.dsConfig[s]) {
      this.dsAnalog[s] = this.dsArgs[0] === 1;
    }
  }

  private dualShockByte(tx: number, p: number): number {
    const A = 0x100;
    if (p === 1) {
      const cfg = this.dsConfig[this.slot];
      this.dsCmd = tx;
      this.dsArgs.fill(0);
      let known: boolean;
      switch (tx) {
        case 0x42:
          known = true;
          this.dsCount = cfg || this.dsAnalog[this.slot] ? 6 : 2;
          break;
        case 0x43:
          known = true;
          this.dsCount = cfg || this.dsAnalog[this.slot] ? 6 : 2;
          break;
        case 0x44:
        case 0x45:
        case 0x46:
        case 0x47:
        case 0x4c:
        case 0x4d:
          known = cfg;
          this.dsCount = 6;
          break;
        default:
          known = false;
      }
      if (!known) {
        this.dev = DEV_DEAD;
        return this.dualShockId();
      }
      return this.dualShockId() | A;
    }
    if (p === 2) return 0x5a | A;
    const i = p - 3;
    const out = this.dualShockData(i, tx);
    if (i === this.dsCount - 1) {
      this.dualShockFinish();
      this.dev = DEV_DEAD;
      return out; // last byte: no /ACK
    }
    return out | A;
  }

  private padByte(tx: number): number {
    const p = this.pos++;
    if (this.pads[this.slot].analog) return this.dualShockByte(tx, p);
    const wire = ~this.pads[this.slot].buttons & 0xffff;
    switch (p) {
      case 1:
        return 0x41 | 0x100;
      case 2:
        return 0x5a | 0x100;
      case 3:
        return (wire & 0xff) | 0x100;
      default:
        this.dev = DEV_DEAD;
        return wire >> 8; // last byte: no /ACK
    }
  }

  private cardByte(tx: number): number {
    const mc = this.memcards[this.slot];
    const p = this.pos++;
    const A = 0x100;
    if (p === 1) {
      this.cmd = tx;
      this.chk = 0;
      if (tx !== 0x52 && tx !== 0x57 && tx !== 0x53) {
        this.dev = DEV_DEAD;
        return this.cardFlag[this.slot];
      }
      return this.cardFlag[this.slot] | A;
    }
    if (p === 2) return 0x5a | A;
    if (p === 3) return 0x5d | A;

    if (this.cmd === 0x53) {
      switch (p) {
        case 4:
          return 0x5c | A;
        case 5:
          return 0x5d | A;
        case 6:
          return 0x04 | A;
        case 7:
          return 0x00 | A;
        case 8:
          return 0x00 | A;
        default:
          this.dev = DEV_DEAD;
          return 0x80;
      }
    }

    if (p === 4) {
      this.sector = tx << 8;
      return 0x00 | A;
    }
    if (p === 5) {
      this.sector |= tx;
      this.badSector = this.sector >= CARD_SECTORS;
      this.chk = (this.sector >> 8) ^ (this.sector & 0xff);
      this.prev = tx;
      return (this.sector >> 8) | A;
    }
    const base = (this.sector & (CARD_SECTORS - 1)) * SECTOR_SIZE;

    if (this.cmd === 0x52) {
      if (p === 6) return 0x5c | A;
      if (p === 7) return 0x5d | A;
      if (this.badSector) {
        if (p === 8) return 0xff | A;
        this.dev = DEV_DEAD;
        return 0xff;
      }
      if (p === 8) return (this.sector >> 8) | A;
      if (p === 9) return (this.sector & 0xff) | A;
      if (p < 10 + SECTOR_SIZE) {
        const d = mc.data[base + p - 10];
        this.chk ^= d;
        return d | A;
      }
      if (p === 10 + SECTOR_SIZE) return (this.chk & 0xff) | A;
      this.dev = DEV_DEAD;
      return 0x47;
    }

    // write sector
    if (p < 6 + SECTOR_SIZE) {
      const i = p - 6;
      const out = this.prev;
      this.wbuf[i] = tx;
      this.chk ^= tx;
      this.prev = tx;
      return out | A;
    }
    if (p === 6 + SECTOR_SIZE) {
      const out = this.prev;
      this.prev = tx; // received checksum
      return out | A;
    }
    if (p === 7 + SECTOR_SIZE) return 0x5c | A;
    if (p === 8 + SECTOR_SIZE) return 0x5d | A;
    this.dev = DEV_DEAD;
    if (this.badSector) return 0xff;
    if ((this.chk & 0xff) !== this.prev) return 0x4e;
    mc.data.set(this.wbuf, base);
    mc.dirty = true;
    this.cardFlag[this.slot] &= ~0x08;
    return 0x47;
  }
}
