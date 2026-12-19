/**
 * Shared contracts between all emulator components. Every module codes against
 * these; do not change them without updating psx.ts and all implementers.
 */

/** CPU clock in Hz. All scheduler timestamps are in these cycles. */
export const CPU_HZ = 33_868_800;
/** GPU (video) clock = CPU clock * 11 / 7 (53.2224 MHz). */
export const VIDEO_PER_CPU = 11 / 7;
/** SPU sample period: exactly 768 CPU cycles (44100 Hz). */
export const CYCLES_PER_SAMPLE = 768;

/** I_STAT / I_MASK bit numbers. */
export enum Irq {
  VBLANK = 0,
  GPU = 1,
  CDROM = 2,
  DMA = 3,
  TMR0 = 4,
  TMR1 = 5,
  TMR2 = 6,
  SIO0 = 7, // controller + memory card
  SIO1 = 8,
  SPU = 9,
  PIO = 10,
}

/**
 * Memory-mapped I/O device. `addr` is the full PHYSICAL address
 * (e.g. 0x1F801810), `size` is 1, 2 or 4 bytes. `read` returns an unsigned
 * value of that size; `write` receives a value already masked to that size.
 * Devices must bring their own state up to `sched.now` before answering.
 */
export interface MmioDevice {
  read(addr: number, size: number): number;
  write(addr: number, size: number, value: number): void;
}

/**
 * A device reachable through a DMA channel. The DMA controller moves one
 * 32-bit word per call.
 *   dmaRead  : device -> RAM  (returns unsigned 32-bit word)
 *   dmaWrite : RAM -> device
 */
export interface DmaPort {
  dmaRead(): number;
  dmaWrite(value: number): void;
  /**
   * Optional DREQ model for RAM -> device transfers: the earliest time (CPU cycles) at
   * which the device can accept `words` more words. A value <= sched.now means ready.
   * While the device is not ready the DMA controller releases the bus and the CPU runs.
   */
  dmaReadyAt?(words: number): number;
}

/** DMA channel numbers. */
export enum DmaChannel {
  MDEC_IN = 0,
  MDEC_OUT = 1,
  GPU = 2,
  CDROM = 3,
  SPU = 4,
  PIO = 5,
  OTC = 6,
}

/**
 * Implemented by Timers, called by the GPU when the video signal changes, so
 * root counters can use hblank/vblank as clock source and sync gate, and the
 * dot clock as timer 0 source. `time` is the exact (possibly fractional) CPU
 * cycle of the edge, at most sched.now (default: sched.now).
 */
export interface VideoTimingSink {
  /** Horizontal blank entered (true) / left (false). */
  hblank(active: boolean, time?: number): void;
  /** Vertical blank entered (true) / left (false). */
  vblank(active: boolean, time?: number): void;
  /** Dot clock = video clock / divider (10, 8, 5, 4 or 7). Called on mode change. */
  setDotClockDivider(divider: number, time?: number): void;
  /** The GPU registers a function that delivers all edges due up to sched.now. */
  bindVideoSync?(sync: () => void): void;
}

/** Receives finished 44.1 kHz stereo samples (signed 16-bit range) from the SPU. */
export interface AudioSink {
  push(left: number, right: number): void;
}

/** CD audio (CD-DA / XA-ADPCM, already volume-mixed by the CD-ROM) pulled by the SPU once per sample. */
export interface CdAudioSource {
  /** Writes one stereo sample pair (signed 16-bit) into out[0], out[1]. */
  nextCdSample(out: Int16Array): void;
}

export interface DiscTrack {
  /** 1-based track number. */
  number: number;
  isAudio: boolean;
  /** LBA of the track's INDEX 01. LBA 0 == MSF 00:02:00. */
  startLba: number;
  /** Length in sectors starting from startLba. */
  length: number;
}

/** A mounted disc image. Sectors are raw 2352 bytes. */
export interface Disc {
  tracks: DiscTrack[];
  /** LBA of the lead-out (first sector after the last track). */
  leadOutLba: number;
  /**
   * Copy the raw 2352-byte sector at `lba` (LBA 0 == MSF 00:02:00) into `out`.
   * Pregap / out-of-range sectors are zero-filled and return false.
   */
  readSector(lba: number, out: Uint8Array): boolean;
  /**
   * LBAs whose subchannel Q fails its checksum on the original disc (from an .sbi/.lsd file).
   * The drive does not update its position from such a sector; LibCrypt-protected games test for that.
   */
  badSubQ?: Set<number>;
}

/** Digital pad button bits (1 = pressed). Same bit order as the pad's wire format. */
export enum PadButton {
  SELECT = 1 << 0,
  L3 = 1 << 1,
  R3 = 1 << 2,
  START = 1 << 3,
  UP = 1 << 4,
  RIGHT = 1 << 5,
  DOWN = 1 << 6,
  LEFT = 1 << 7,
  L2 = 1 << 8,
  R2 = 1 << 9,
  L1 = 1 << 10,
  R1 = 1 << 11,
  TRIANGLE = 1 << 12,
  CIRCLE = 1 << 13,
  CROSS = 1 << 14,
  SQUARE = 1 << 15,
}

/** Host-side state of one controller port. The frontend writes, SIO0 reads. */
export interface PadState {
  connected: boolean;
  /** OR of PadButton bits, 1 = pressed. */
  buttons: number;
  /** true = DualShock (SCPH-1200), false = digital pad (SCPH-1080). */
  analog: boolean;
  /** Stick axes 0..255, 0x80 = centre. Only reported in analog mode. */
  lx: number;
  ly: number;
  rx: number;
  ry: number;
  /** Rumble outputs written by SIO0: small motor on/off (0/1), large motor strength (0..255). */
  rumbleSmall: number;
  rumbleLarge: number;
}

/** Host-side state of one memory card slot (128 KiB). */
export interface MemoryCard {
  connected: boolean;
  data: Uint8Array;
  /** Set by SIO0 whenever a sector is written; the frontend persists and clears it. */
  dirty: boolean;
}

/** A parsed PS-X EXE. */
export interface PsxExe {
  pc: number;
  gp: number;
  /** Initial stack pointer (0 = leave unchanged). */
  sp: number;
  /** Destination address of `data` (KSEG0/KUSEG virtual address). */
  loadAddr: number;
  data: Uint8Array;
}

/** What the GPU reports about the frame it just converted for display. */
export interface DisplayFrame {
  width: number;
  height: number;
  /** True when the display is disabled (show black). */
  blank: boolean;
}
