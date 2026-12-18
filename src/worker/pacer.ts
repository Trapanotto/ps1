/** Audio queue level (stereo frames, ~58 ms) the pacing steers towards, and its maximum speed correction. */
const AUDIO_TARGET = 2560;
const AUDIO_MAX_CORRECTION = 0.005;
/** If the host falls further behind than this, the remainder is dropped instead of being caught up. */
const MAX_DEBT_MS = 100;

/**
 * Decides when the next frame is due by comparing wall-clock time with emulated CPU time. It does
 * not assume a nominal 60/50 Hz: a real NTSC frame is longer (59.29 Hz), and 59.94 Hz would overfill
 * the audio queue. A correction of at most 0.5 % absorbs the drift of the sound card's clock.
 */
export class Pacer {
  private last = 0;
  private debt = 0;

  /** Starts over, e.g. after a pause: the first frame is due immediately. */
  restart(now: number): void {
    this.last = now;
    this.debt = 0;
  }

  /** Accounts for the time since the last call. `audioLevel` is the queue level, or null without sound. */
  advance(now: number, audioLevel: number | null): void {
    const error = audioLevel === null ? 0 : (AUDIO_TARGET - audioLevel) / AUDIO_TARGET;
    const rate = 1 + Math.max(-1, Math.min(1, error)) * AUDIO_MAX_CORRECTION;
    this.debt = Math.min(MAX_DEBT_MS, this.debt + (now - this.last) * rate);
    this.last = now;
  }

  /** Accounts for a frame that covered `ms` of emulated time. */
  ran(ms: number): void {
    this.debt -= ms;
  }

  /** Milliseconds until the next frame is due; 0 = now. */
  get delay(): number {
    return this.debt >= 0 ? 0 : -this.debt;
  }
}
