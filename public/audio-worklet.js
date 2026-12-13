// Ring-buffer sink for the emulator's stereo samples. Plain JS, served from /audio-worklet.js.
const RING_FRAMES = 8192; // ~186 ms at 44.1 kHz

class Ps1SinkProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.left = new Float32Array(RING_FRAMES);
    this.right = new Float32Array(RING_FRAMES);
    this.read = 0;
    this.count = 0;
    this.quanta = 0;

    this.port.onmessage = (e) => {
      const msg = e.data;
      if (msg.type === 'clear') {
        this.read = 0;
        this.count = 0;
        return;
      }
      const d = msg.data; // interleaved L, R floats
      const frames = d.length >> 1;
      for (let i = 0; i < frames; i++) {
        if (this.count === RING_FRAMES) {
          // Overflow: drop the oldest frame to keep latency bounded.
          this.read = (this.read + 1) % RING_FRAMES;
          this.count--;
        }
        const w = (this.read + this.count) % RING_FRAMES;
        this.left[w] = d[2 * i];
        this.right[w] = d[2 * i + 1];
        this.count++;
      }
    };
  }

  process(inputs, outputs) {
    const out = outputs[0];
    if (!out || out.length < 2) return true;
    const L = out[0];
    const R = out[1];
    for (let i = 0; i < L.length; i++) {
      if (this.count > 0) {
        L[i] = this.left[this.read];
        R[i] = this.right[this.read];
        this.read = (this.read + 1) % RING_FRAMES;
        this.count--;
      } else {
        // Underrun: silence.
        L[i] = 0;
        R[i] = 0;
      }
    }
    // Report fill level about every 46 ms.
    if ((++this.quanta & 7) === 0) this.port.postMessage({ fill: this.count });
    return true;
  }
}

registerProcessor('ps1-sink', Ps1SinkProcessor);
