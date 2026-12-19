/**
 * Experiment (no source change): GPU DREQ during CPU->VRAM image data.
 *   npx vite-node tools/dma-dreq-exp.ts -- <mode> <suite args...>
 * mode "ready": Gpu.dmaReadyAt returns `now` while the GPU receives image data (DREQ = GPUSTAT.28,
 *   which is always 1 in that mode), so a sync-mode-1 block never waits for the FIFO to drain;
 *   words arriving at a full FIFO are lost as before (Gpu.dmaWrite).
 * mode "base": unchanged.
 * Then runs tools/suite.ts in the same process.
 */
import { Gpu } from '../src/core/gpu/gpu';

const argv = process.argv.slice(2).filter((a) => a !== '--');
const MODE = argv[0];
process.argv = [process.argv[0], process.argv[1], ...argv.slice(1)];

if (MODE === 'ready') {
  const orig = (Gpu.prototype as any).dmaReadyAt;
  (Gpu.prototype as any).dmaReadyAt = function (this: any, words: number) {
    if (this.mode === 1) return this.sched.now; // MODE_VRAM_WRITE
    return orig.call(this, words);
  };
}

await import('./suite.ts');
