import type { AudioSink } from '../core/types';

const SAMPLE_RATE = 44100;
/** Samples are batched into chunks of this many stereo frames before posting. */
const CHUNK_FRAMES = 1024;

/**
 * Streams the SPU output into an AudioWorklet ring buffer (see public/audio-worklet.js).
 * Samples arriving before init() has completed are discarded.
 */
export class AudioOutput implements AudioSink {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private starting: Promise<void> | null = null;
  private readonly chunk = new Float32Array(CHUNK_FRAMES * 2);
  private n = 0;
  /** Frames currently queued in the worklet (reported back by it, approximate). */
  private fill = 0;

  /** Creates the AudioContext and worklet on first call; resumes it on every call. Needs a user gesture. */
  async init(): Promise<void> {
    this.starting ??= this.create();
    await this.starting;
    if (this.ctx?.state === 'suspended') await this.ctx.resume();
  }

  private async create(): Promise<void> {
    const ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
    try {
      await ctx.audioWorklet.addModule('/audio-worklet.js');
    } catch (err) {
      void ctx.close();
      throw err;
    }
    const node = new AudioWorkletNode(ctx, 'ps1-sink', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [2],
    });
    node.port.onmessage = (e: MessageEvent<{ fill: number }>) => {
      this.fill = e.data.fill;
    };
    node.connect(ctx.destination);
    this.ctx = ctx;
    this.node = node;
  }

  push(left: number, right: number): void {
    if (!this.node) return;
    this.chunk[this.n++] = left / 32768;
    this.chunk[this.n++] = right / 32768;
    if (this.n === this.chunk.length) this.flush();
  }

  /** Posts any pending samples to the worklet. Call once per emulated frame. */
  flush(): void {
    if (!this.node || this.n === 0) {
      this.n = 0;
      return;
    }
    const data = this.chunk.slice(0, this.n);
    this.n = 0;
    this.node.port.postMessage({ type: 'samples', data }, [data.buffer]);
  }

  /** Drops everything queued (pause, reset, new disc). */
  clear(): void {
    this.n = 0;
    this.node?.port.postMessage({ type: 'clear' });
  }

  /** True while the sound card is consuming samples. */
  get active(): boolean {
    return this.node !== null && this.ctx?.state === 'running';
  }

  /** Approximate number of stereo frames queued for playback (worklet + local batch). */
  get bufferedSamples(): number {
    return this.fill + this.n / 2;
  }
}
