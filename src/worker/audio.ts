import type { AudioSink } from '../core/types';

/** Samples are batched into chunks of this many stereo frames before posting. */
const CHUNK_FRAMES = 1024;
/** The worklet reports its level every ~23 ms while the sound card runs. */
const REPORT_TIMEOUT_MS = 250;

/** Sends the SPU output straight to the audio worklet. Samples are discarded while nothing plays them. */
export class WorkerAudio implements AudioSink {
  private port: MessagePort | null = null;
  private readonly chunk = new Float32Array(CHUNK_FRAMES * 2);
  private n = 0;
  private fill = 0;
  private lastReport = -Infinity;
  min = Infinity;
  max = -1;
  underruns = 0;

  connect(port: MessagePort): void {
    this.port = port;
    port.onmessage = (e: MessageEvent<{ fill: number; underruns: number }>) => {
      this.fill = e.data.fill;
      this.underruns += e.data.underruns;
      this.min = Math.min(this.min, this.fill);
      this.max = Math.max(this.max, this.fill);
      this.lastReport = performance.now();
    };
  }

  /** Stereo frames queued in the worklet, or null while the sound card is not consuming any. */
  level(now: number): number | null {
    return now - this.lastReport < REPORT_TIMEOUT_MS ? this.fill : null;
  }

  push(left: number, right: number): void {
    this.chunk[this.n++] = left / 32768;
    this.chunk[this.n++] = right / 32768;
    if (this.n === this.chunk.length) this.flush();
  }

  /** Posts pending samples. Call once per emulated frame. */
  flush(): void {
    const n = this.n;
    this.n = 0;
    if (!this.port || n === 0 || this.level(performance.now()) === null) return;
    const data = this.chunk.slice(0, n);
    this.port.postMessage({ type: 'samples', data }, [data.buffer]);
  }

  /** Drops everything queued (pause, reset, new disc). */
  clear(): void {
    this.n = 0;
    this.port?.postMessage({ type: 'clear' });
  }

  resetStats(): void {
    this.min = Infinity;
    this.max = -1;
    this.underruns = 0;
  }
}
