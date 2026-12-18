/** Messages between the page (src/main.ts) and the emulation worker (src/worker/worker.ts). */

/** Controller state sampled by the page. Axes are 0..255, 0x80 = centre. */
export interface PadInput {
  buttons: number;
  analog: boolean;
  lx: number;
  ly: number;
  rx: number;
  ry: number;
}

export type ToWorker =
  | { type: 'canvas'; canvas: OffscreenCanvas }
  /** Direct line to the audio worklet, so sound does not depend on the page's main thread. */
  | { type: 'audio'; port: MessagePort }
  | { type: 'bios'; data: Uint8Array; text: string }
  | { type: 'disc'; files: File[] }
  | { type: 'exe'; file: File }
  | { type: 'pad'; pad: PadInput }
  | { type: 'run' }
  /** `text` is shown only if the machine was running. */
  | { type: 'pause'; text?: string }
  | { type: 'reset' };

export interface Stats {
  type: 'stats';
  /** Emulated frames per second and emulated time relative to real time (percent). */
  fps: number;
  speed: number;
  /** Share of the time the worker spent emulating (percent), and the slowest frame. */
  load: number;
  worstMs: number;
  /** Audio queue level seen by the worklet (stereo frames) and how often it ran dry. -1 = no sound. */
  audioMin: number;
  audioMax: number;
  underruns: number;
}

export type FromWorker =
  | Stats
  | { type: 'state'; ready: boolean; running: boolean }
  | { type: 'message'; text: string; error: boolean }
  | { type: 'rumble'; small: number; large: number };
