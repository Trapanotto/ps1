import type { Psx } from '../core/psx';

/** Largest frame the GPU can output (PAL interlaced, 640x512). */
const MAX_WIDTH = 640;
const MAX_HEIGHT = 512;

/**
 * Converts the emulator's frame into the visible 4:3 canvas (handed over by the page).
 * Pixels go to an offscreen canvas at native frame size, which is then scaled up.
 */
export class Display {
  private readonly ctx: OffscreenCanvasRenderingContext2D;
  private readonly offscreen = new OffscreenCanvas(1, 1);
  private readonly offCtx: OffscreenCanvasRenderingContext2D;
  private readonly pixels: Uint32Array;
  private readonly bytes: Uint8ClampedArray<ArrayBuffer>;
  private image: ImageData | null = null;

  constructor(private readonly canvas: OffscreenCanvas) {
    const ctx = canvas.getContext('2d');
    const offCtx = this.offscreen.getContext('2d');
    if (!ctx || !offCtx) throw new Error('Canvas 2D wird nicht unterstützt');
    this.ctx = ctx;
    this.offCtx = offCtx;
    this.ctx.imageSmoothingEnabled = false;

    const buffer = new ArrayBuffer(MAX_WIDTH * MAX_HEIGHT * 4);
    this.pixels = new Uint32Array(buffer);
    this.bytes = new Uint8ClampedArray(buffer);
  }

  /** Renders the current display area of `psx` onto the canvas. */
  present(psx: Psx): void {
    const frame = psx.renderFrame(this.pixels);
    const { ctx, canvas } = this;

    if (frame.blank || frame.width === 0 || frame.height === 0) {
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      return;
    }

    if (!this.image || this.image.width !== frame.width || this.image.height !== frame.height) {
      this.offscreen.width = frame.width;
      this.offscreen.height = frame.height;
      const length = frame.width * frame.height * 4;
      this.image = new ImageData(this.bytes.subarray(0, length), frame.width, frame.height);
    }
    this.offCtx.putImageData(this.image, 0, 0);
    ctx.drawImage(this.offscreen, 0, 0, canvas.width, canvas.height);
  }
}
