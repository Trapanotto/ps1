/**
 * Cycle-accurate event scheduler. The single source of time for the whole system.
 *
 * `now` is the current time in CPU cycles (33.8688 MHz). The CPU advances `now`
 * by the exact cost of every instruction and bus access, and runs only while
 * `now < next`. Devices never run "per frame": they either schedule events at
 * exact cycle timestamps or lazily catch up to `now` when one of their
 * registers is accessed.
 */
export type EventCallback = (late: number) => void;
export type EventId = number;

const MAX_EVENTS = 32;

export class Scheduler {
  /** Current time in CPU cycles since power-on. */
  now = 0;
  /** Timestamp of the earliest pending event (Infinity if none). */
  next = Infinity;

  private readonly times = new Float64Array(MAX_EVENTS).fill(Infinity);
  private readonly callbacks: EventCallback[] = [];
  private readonly names: string[] = [];

  /** Register an event slot once at construction time. */
  register(name: string, callback: EventCallback): EventId {
    if (this.callbacks.length >= MAX_EVENTS) throw new Error('too many scheduler events');
    this.callbacks.push(callback);
    this.names.push(name);
    return this.callbacks.length - 1;
  }

  /** (Re)schedule event `id` to fire `cycles` CPU cycles from now. */
  schedule(id: EventId, cycles: number): void {
    this.scheduleAt(id, this.now + cycles);
  }

  /** (Re)schedule event `id` to fire at absolute cycle `time`. */
  scheduleAt(id: EventId, time: number): void {
    this.times[id] = time;
    if (time < this.next) this.next = time;
    else this.recompute();
  }

  cancel(id: EventId): void {
    this.times[id] = Infinity;
    this.recompute();
  }

  isScheduled(id: EventId): boolean {
    return this.times[id] !== Infinity;
  }

  /** Absolute fire time of event `id` (Infinity if not scheduled). */
  timeOf(id: EventId): number {
    return this.times[id];
  }

  /**
   * Fire all events whose time is <= now, earliest first. The callback gets
   * `late` = now - scheduledTime so periodic events can reschedule drift-free
   * with `schedule(id, period - late)`.
   */
  dispatch(): void {
    const times = this.times;
    const n = this.callbacks.length;
    for (;;) {
      let best = -1;
      let bestTime = Infinity;
      for (let i = 0; i < n; i++) {
        if (times[i] < bestTime) {
          bestTime = times[i];
          best = i;
        }
      }
      if (best < 0 || bestTime > this.now) {
        this.next = bestTime;
        return;
      }
      times[best] = Infinity;
      // Keep `next` valid while the callback runs (callbacks may compare against it).
      this.recompute();
      this.callbacks[best](this.now - bestTime);
    }
  }

  reset(): void {
    this.now = 0;
    this.times.fill(Infinity);
    this.next = Infinity;
  }

  private recompute(): void {
    let min = Infinity;
    const times = this.times;
    for (let i = 0, n = this.callbacks.length; i < n; i++) {
      if (times[i] < min) min = times[i];
    }
    this.next = min;
  }
}
