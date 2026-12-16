/**
 * Root counters (timers 0-2), 0x1F801100-0x1F80112F.
 *
 * Counting is lazy: each timer remembers the source tick count at its last
 * sync and catches up from `sched.now` whenever it is accessed or a video
 * signal changes. Source tick counts are exact functions of absolute time
 * (no accumulated fractions), so there is no drift. An event is scheduled at
 * the exact cycle of the next target/overflow hit whenever that hit can have
 * a visible side effect (IRQ or /IRQ bit toggle).
 *
 * Behaviour settled with the ps1-tests hardware logs (timers, timer-dump):
 *  - Reset at target: the counter is cleared one system clock after it
 *    reaches the target and the following system clock tick is swallowed.
 *    With the system clock as source the sequence is ..., target, 0, 0, 1, ...
 *    (period target+2; Timer2 histogram: 0 is seen twice as often as 1..10,
 *    target+1 never). With slower sources the reset happens between two
 *    source ticks, so the period is exactly `target` ticks (timer-dump:
 *    ..., 4, 5, 0, 1, ... with the target only visible for ~1 cycle).
 *  - 0xFFFF without reset-at-target wraps to 0 on the next tick (period
 *    0x10000). Target 0 with reset-at-target keeps the counter at 0 (guess).
 *  - /IRQ (bit 10): pulse mode always reads 1; toggle mode flips it on every
 *    hit in repeat mode and the IRQ fires on 1 -> 0; in one-shot toggle mode
 *    it flips once (to 0) and then stays (timer-dump 0x0998 / 0x0198).
 *  - Sync mode 2 (timers 0/1): counts only inside the blank, and the counter
 *    reads 0 outside of it (timers: 36, 159, ..., 528, 0, 0, ...), i.e. it is
 *    reset at both blank edges.
 *  - Dot clock: the GPU dot divider restarts every scanline, so a line has
 *    floor(cycles per line / divider) dots (320 px: 426 dots/line, frame
 *    = 263*426 = 112038 dots; hardware measures 112028-112034 with overhead,
 *    and 198.3 dots per 1011 CPU cycles).
 *  - A CPU read of a timer register freezes that timer for READ_FREEZE cycles
 *    after the value is sampled (those ticks are lost). Hardware: a counter
 *    read costs 3 cycles like any internal I/O read (cpu/access-time reads
 *    timer 0 while timer 2 measures), yet two reads of a timer 1000 delay-loop
 *    cycles apart differ by 1011 = 1010 instructions + 1, and the sync-mode
 *    test loop (123 instructions incl. two reads of the measured timer)
 *    advances it by exactly 123 per iteration: each read hides 2 of its ticks.
 *
 * Video edges arrive with their exact (fractional) CPU-cycle time, which may
 * lie before sched.now (the GPU event is dispatched after the instruction that
 * crossed it). Every external entry point (MMIO access, timer event) first
 * lets the GPU deliver all edges up to sched.now (bindVideoSync), so a timer is
 * never synced past an edge it has not seen.
 */
import type { Interrupts } from './irq';
import type { EventId, Scheduler } from './scheduler';
import { Irq, type MmioDevice, type VideoTimingSink } from './types';

const SRC_SYS = 0;
const SRC_SYS8 = 1;
const SRC_DOT = 2;
const SRC_HBL = 3;

/** Video cycles per scanline candidates (NTSC, PAL). */
const NTSC_CPL = 3413;
const PAL_CPL = 3406;
/** CPU cycles after a line anchor beyond which the dot clock runs uncapped (no hblank seen). */
const DOT_CUT = 3300;
/** Max distance (CPU cycles) of an hblank edge from the predicted line boundary to complete a full line. */
const ANCHOR_TOL = 1;
/** Ticks of a timer lost after each CPU read of one of its registers (see header). */
export const READ_FREEZE = 2;

class Counter {
  counter = 0;
  mode = 0x400;
  target = 0;
  /** Source tick count (see Timers.tickAt) at the last sync. */
  syncTick = 0;
  irqDone = false;
  /** Sync mode 3 (timers 0/1): blank occurred, now free running. */
  freeRun = false;
  counting = true;
  src = SRC_SYS;
  /** Source ticks still swallowed after a reset at target (system clock source). */
  skip = 0;
  /** Slow sources: the counter still reads `target` before this time (reset 1 cycle after the hit). */
  showTargetUntil = -1;
  /** End of the clock freeze after a register read (0 = none pending). */
  freezeUntil = 0;
  /** System clock cycles this timer's clock (and /8 prescaler) has been frozen in total. */
  off = 0;
  event: EventId = 0;
}

export class Timers implements MmioDevice, VideoTimingSink {
  private readonly t: Counter[] = [new Counter(), new Counter(), new Counter()];
  private hblankActive = false;
  private vblankActive = false;
  private hblankCount = 0;
  private dotDiv = 10;
  /** Dot clock segment (scanline, or the rest of one after a divider change). */
  private dotSegStart = 0;
  private dotSegBase = 0;
  /** Dots in the current segment (Infinity until the first line anchor). */
  private dotSegCap = Infinity;
  /** Expected segment length in video cycles. */
  /** Hblanks since the last vblank start (263 NTSC, 314 PAL) -> line length. */
  private linesThisFrame = 0;
  private dotLineV = NTSC_CPL;
  private lastAnchor = -1;
  /** Delivers all video edges due up to sched.now (set by the GPU). */
  private videoSync: (() => void) | null = null;

  constructor(
    private readonly sched: Scheduler,
    private readonly irq: Interrupts,
  ) {
    for (let i = 0; i < 3; i++) {
      this.t[i].event = sched.register(`timer${i}`, () => {
        if (this.videoSync !== null) this.videoSync();
        this.sync(i);
        this.reschedule(i);
      });
    }
  }

  reset(): void {
    this.hblankActive = false;
    this.vblankActive = false;
    this.hblankCount = 0;
    this.dotDiv = 10;
    this.dotSegStart = this.sched.now;
    this.dotSegBase = 0;
    this.dotSegCap = Infinity;
    this.linesThisFrame = 0;
    this.dotLineV = NTSC_CPL;
    this.lastAnchor = -1;
    for (let i = 0; i < 3; i++) {
      const c = this.t[i];
      c.counter = 0;
      c.mode = 0x400;
      c.target = 0;
      c.irqDone = false;
      c.freeRun = false;
      c.skip = 0;
      c.showTargetUntil = -1;
      c.freezeUntil = 0;
      c.off = 0;
      c.src = SRC_SYS;
      c.syncTick = this.tickAt(SRC_SYS, this.sched.now, 0);
      c.counting = true;
      this.sched.cancel(c.event);
    }
  }

  // ------------------------------------------------------------------- MMIO

  /** Called by the GPU: `sync` delivers every video edge due up to sched.now. */
  bindVideoSync(sync: () => void): void {
    this.videoSync = sync;
  }

  read(addr: number, size: number): number {
    const i = (addr >> 4) & 3;
    if (i === 3) return 0;
    const c = this.t[i];
    if (this.videoSync !== null) this.videoSync();
    this.sync(i);
    let v: number;
    switch (addr & 0xc) {
      case 0:
        v = c.showTargetUntil > this.sched.now ? c.target : c.counter;
        break;
      case 4:
        v = c.mode;
        c.mode &= ~0x1800; // reached flags clear on read
        break;
      case 8:
        v = c.target;
        break;
      default:
        v = 0;
    }
    if (c.src !== SRC_HBL) {
      c.freezeUntil = this.sched.now + READ_FREEZE;
      if (this.sched.isScheduled(c.event)) this.reschedule(i);
    }
    v >>>= (addr & 3) * 8;
    return size === 4 ? v >>> 0 : size === 2 ? v & 0xffff : v & 0xff;
  }

  write(addr: number, _size: number, value: number): void {
    const i = (addr >> 4) & 3;
    if (i === 3) return;
    const c = this.t[i];
    const v = (value << ((addr & 3) * 8)) & 0xffff;
    if (this.videoSync !== null) this.videoSync();
    this.sync(i);
    switch (addr & 0xc) {
      case 0:
        c.counter = v;
        c.skip = 0;
        c.showTargetUntil = -1;
        break;
      case 4:
        c.mode = (v & 0x3ff) | (c.mode & 0x1800) | 0x400;
        c.counter = 0;
        c.skip = 0;
        c.showTargetUntil = -1;
        c.irqDone = false;
        c.freeRun = false;
        c.src = this.srcOf(i);
        c.freezeUntil = 0;
        c.syncTick = this.tickAt(c.src, this.sched.now, c.off);
        c.counting = this.computeCounting(i);
        break;
      case 8:
        c.target = v;
        break;
      default:
        return;
    }
    this.reschedule(i);
  }

  // ------------------------------------------------------- VideoTimingSink

  /** Hblank edge at CPU time `t` (exact, may be fractional and earlier than sched.now). */
  hblank(active: boolean, t: number = this.sched.now): void {
    this.syncTo(0, t);
    this.syncTo(1, t);
    if (active) {
      this.anchorLine(t);
      this.syncTo(0, t);
    }
    this.hblankActive = active;
    if (active) this.hblankCount++;
    this.gate(0, active);
    if (active && this.t[1].src === SRC_HBL) this.syncTo(1, t);
    this.reschedule(0);
  }

  /** Vblank edge at CPU time `t` (exact, may be fractional and earlier than sched.now). */
  vblank(active: boolean, t: number = this.sched.now): void {
    if (active) {
      // Lines per frame tell the video standard, hence the dot clock's line length.
      const n = this.linesThisFrame;
      if (n >= 300 && n <= 330) this.dotLineV = PAL_CPL;
      else if (n >= 250 && n <= 275) this.dotLineV = NTSC_CPL;
      this.linesThisFrame = 0;
    }
    this.syncTo(1, t);
    this.vblankActive = active;
    this.gate(1, active);
    this.reschedule(1);
  }

  setDotClockDivider(divider: number, t: number = this.sched.now): void {
    if (divider === this.dotDiv) return;
    this.syncTo(0, t);
    const now = t;
    this.dotSegBase = this.tickAt(SRC_DOT, now, 0);
    this.dotSegStart = now;
    this.dotDiv = divider;
    if (this.lastAnchor >= 0 && now - this.lastAnchor < DOT_CUT) {
      const rem = Math.max(0, this.dotLineV - ((now - this.lastAnchor) * 11) / 7);
      this.dotSegCap = Math.floor(rem / divider);
    } else {
      this.dotSegCap = Infinity;
    }
    this.reschedule(0);
  }

  // --------------------------------------------------------------- internal

  /**
   * Start of hblank at exact time `now`: one per scanline, used as the dot
   * clock divider's line boundary. An edge one line length after the previous
   * one completes a full line of dots; any other (display range change,
   * first edge) counts the dots that elapsed.
   */
  private anchorLine(now: number): void {
    const a = now;
    let full = false;
    if (this.lastAnchor >= 0) {
      const e = this.lastAnchor + (this.dotLineV * 7) / 11;
      if (Math.abs(now - e) <= ANCHOR_TOL) full = this.dotSegCap !== Infinity;
    }
    // Only a full line's worth of dots; a re-sync (display range change) counts what elapsed.
    const done = full ? this.dotSegCap : this.tickAt(SRC_DOT, now, 0) - this.dotSegBase;
    this.dotSegBase += done;
    this.dotSegStart = a;
    this.dotSegCap = Math.floor(this.dotLineV / this.dotDiv);
    this.lastAnchor = a;
    this.linesThisFrame++;
  }

  private srcOf(i: number): number {
    const mode = this.t[i].mode;
    if (i === 0) return mode & 0x100 ? SRC_DOT : SRC_SYS;
    if (i === 1) return mode & 0x100 ? SRC_HBL : SRC_SYS;
    return mode & 0x200 ? SRC_SYS8 : SRC_SYS;
  }

  /**
   * Monotonic tick count of a clock source at absolute time t; `off` = cycles
   * the timer's own clock was frozen (system clock sources only).
   */
  private tickAt(src: number, t: number, off: number): number {
    switch (src) {
      case SRC_SYS:
        return Math.floor(t - off);
      case SRC_SYS8:
        return Math.floor((t - off) / 8);
      case SRC_DOT: {
        const dt = t - this.dotSegStart;
        const div7 = 7 * this.dotDiv;
        const cap = this.dotSegCap;
        if (dt <= 0) return this.dotSegBase;
        if (cap === Infinity) return this.dotSegBase + Math.floor((dt * 11) / div7 + 1e-9);
        if (dt < DOT_CUT) {
          const k = Math.floor((dt * 11) / div7 + 1e-9);
          return this.dotSegBase + (k < cap ? k : cap);
        }
        return this.dotSegBase + cap + Math.floor(((dt - DOT_CUT) * 11) / div7 + 1e-9);
      }
      default:
        return this.hblankCount;
    }
  }

  /** Earliest absolute time at which tickAt(src, t, off) >= k (time-based sources only). */
  private timeOfTick(src: number, k: number, off: number): number {
    switch (src) {
      case SRC_SYS:
        return k + off;
      case SRC_SYS8:
        return k * 8 + off;
      default: {
        const d = k - this.dotSegBase;
        const div7 = 7 * this.dotDiv;
        const cap = this.dotSegCap;
        if (d <= 0) return Math.ceil(this.dotSegStart);
        if (cap === Infinity || d <= cap) return Math.ceil(this.dotSegStart + (d * div7) / 11);
        // Beyond the end of this line: only reached if no hblank re-anchors the clock.
        return Math.ceil(this.dotSegStart + DOT_CUT + ((d - cap) * div7) / 11);
      }
    }
  }

  private computeCounting(i: number): boolean {
    const c = this.t[i];
    if (!(c.mode & 1) || c.freeRun) return true;
    const sm = (c.mode >> 1) & 3;
    if (i === 2) return sm === 1 || sm === 2;
    const blank = i === 0 ? this.hblankActive : this.vblankActive;
    switch (sm) {
      case 0:
        return !blank;
      case 1:
        return true;
      case 2:
        return blank;
      default:
        return false;
    }
  }

  /** Blank signal edge for timer i's sync gate (timer must already be synced). */
  private gate(i: number, active: boolean): void {
    const c = this.t[i];
    if (c.mode & 1 && !c.freeRun) {
      const sm = (c.mode >> 1) & 3;
      if ((sm === 1 && active) || sm === 2) {
        c.counter = 0;
        c.skip = 0;
        c.showTargetUntil = -1;
      } else if (sm === 3 && active) c.freeRun = true;
    }
    c.counting = this.computeCounting(i);
  }

  /** True if a target/overflow hit can change anything beyond the reached flags. */
  private hasSideEffects(c: Counter): boolean {
    return (c.mode & 0x30) !== 0 && ((c.mode & 0x40) !== 0 || !c.irqDone);
  }

  /** Bring timer i up to sched.now. */
  private sync(i: number): void {
    this.syncTo(i, this.sched.now);
  }

  /** Bring timer i up to time t (a no-op if it is already past t). */
  private syncTo(i: number, t: number): void {
    const c = this.t[i];
    if (c.freezeUntil !== 0) {
      if (c.src === SRC_DOT) {
        // External clock: the dots during the freeze are lost.
        const fk = this.tickAt(SRC_DOT, t < c.freezeUntil ? t : c.freezeUntil, 0);
        if (fk > c.syncTick) c.syncTick = fk;
        if (t >= c.freezeUntil) c.freezeUntil = 0;
      } else {
        // Internal clock (and /8 prescaler) stopped.
        if (t < c.freezeUntil) return;
        c.off += READ_FREEZE;
        c.freezeUntil = 0;
      }
    }
    const tk = this.tickAt(c.src, t, c.off);
    const n = tk - c.syncTick;
    if (n <= 0) return;
    c.syncTick = tk;
    if (c.counting) this.applyTicks(i, n);
  }

  private applyTicks(i: number, n: number): void {
    const c = this.t[i];
    const target = c.target;
    if (c.mode & 8 && target === 0) {
      c.counter = 0;
      c.skip = 0;
      return;
    }
    const reset = (c.mode & 8) !== 0;
    const sys = c.src === SRC_SYS;
    let cnt = c.counter;
    c.showTargetUntil = -1;
    while (n > 0) {
      if (c.skip > 0) {
        const k = c.skip < n ? c.skip : n;
        c.skip -= k;
        n -= k;
        cnt = 0;
        continue;
      }
      const w = reset && cnt <= target ? target : 0xffff;
      if (cnt === w) {
        // Wrap point reached earlier (or written by software).
        if (reset && w === target) {
          if (sys) c.skip = 2;
          else cnt = 0;
        } else {
          cnt = 0;
          n--;
        }
        continue;
      }
      const next = target > cnt && target < w ? target : w;
      const dist = next - cnt;
      if (n < dist) {
        cnt += n;
        break;
      }
      cnt = next;
      n -= dist;
      c.counter = cnt;
      this.hit(i, next === target, next === 0xffff);
      if (next !== w) continue;
      if (reset) {
        if (sys) c.skip = 2;
        else {
          cnt = 0;
          if (n === 0) {
            const ht = c.src === SRC_HBL ? this.sched.now : this.timeOfTick(c.src, c.syncTick, c.off);
            c.showTargetUntil = ht + 1;
          }
        }
      }
      if (n > 0 && !this.hasSideEffects(c)) {
        // Skip whole periods: from this state they only set reached flags.
        const period = reset ? (sys ? target + 2 : target) : 0x10000;
        if (n >= period) {
          if (target !== 0) c.mode |= 0x800;
          if (!reset || target === 0xffff) c.mode |= 0x1000;
          n %= period;
        }
      }
    }
    c.counter = cnt;
  }

  private hit(i: number, atTarget: boolean, atMax: boolean): void {
    const c = this.t[i];
    let req = false;
    if (atTarget) {
      c.mode |= 0x800;
      if (c.mode & 0x10) req = true;
    }
    if (atMax) {
      c.mode |= 0x1000;
      if (c.mode & 0x20) req = true;
    }
    if (!req) return;
    if (!(c.mode & 0x40) && c.irqDone) return; // one-shot: nothing after the first IRQ
    if (c.mode & 0x80) {
      // Toggle mode: bit 10 flips, IRQ on 1 -> 0.
      c.mode ^= 0x400;
      if (c.mode & 0x400) return;
    }
    // Pulse mode: bit 10 goes low for a few cycles only; it reads back as 1.
    c.irqDone = true;
    this.irq.raise(Irq.TMR0 + i);
  }

  /** Ticks until the counter becomes v (v != 0), or Infinity. */
  private ticksUntil(c: Counter, v: number): number {
    const target = c.target;
    const reset = (c.mode & 8) !== 0 && target !== 0;
    let cnt = c.counter;
    let d = 0;
    if (c.skip > 0) {
      d = c.skip;
      cnt = 0;
    }
    const w = reset && cnt <= target ? target : 0xffff;
    if (v > cnt && v <= w) return d + v - cnt;
    const w2 = reset ? target : 0xffff;
    if (v > w2) return Infinity;
    const wrap = reset && w === target ? (c.src === SRC_SYS ? 2 : 0) : 1;
    return d + (w - cnt) + wrap + v;
  }

  private reschedule(i: number): void {
    const c = this.t[i];
    const sched = this.sched;
    if (!c.counting || c.src === SRC_HBL || !this.hasSideEffects(c) || (c.mode & 8 && c.target === 0)) {
      sched.cancel(c.event);
      return;
    }
    let d = Infinity;
    if (c.mode & 0x10 && c.target !== 0) d = this.ticksUntil(c, c.target);
    if (c.mode & 0x20) d = Math.min(d, this.ticksUntil(c, 0xffff));
    if (d === Infinity) {
      sched.cancel(c.event);
      return;
    }
    // During a read freeze the counter resumes at freezeUntil.
    let at: number;
    if (c.freezeUntil === 0) at = this.timeOfTick(c.src, c.syncTick + d, c.off);
    else if (c.src === SRC_DOT) at = this.timeOfTick(SRC_DOT, this.tickAt(SRC_DOT, c.freezeUntil, 0) + d, 0);
    else at = this.timeOfTick(c.src, c.syncTick + d, c.off + READ_FREEZE);
    sched.scheduleAt(c.event, at > sched.now ? at : sched.now + 1);
  }
}
