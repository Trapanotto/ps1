const SAMPLE_RATE = 44100;

/**
 * Owns the AudioContext and the worklet (see public/audio-worklet.js). The samples themselves
 * go from the emulation worker straight to the worklet through a MessageChannel.
 */
export class AudioOutput {
  private ctx: AudioContext | null = null;
  private starting: Promise<void> | null = null;

  /** `connect` receives the worker's end of the sample channel once the worklet exists. */
  constructor(private readonly connect: (port: MessagePort) => void) {}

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
    const channel = new MessageChannel();
    node.port.postMessage(channel.port1, [channel.port1]);
    this.connect(channel.port2);
    node.connect(ctx.destination);
    this.ctx = ctx;
  }
}
