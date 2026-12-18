import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    // Vite's default target rewrites class fields into defineProperty calls, which halves the
    // speed of the emulator core. OffscreenCanvas needs a browser newer than ES2022 anyway.
    target: 'es2022',
  },
});
