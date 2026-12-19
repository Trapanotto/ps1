# PS1 Emulator for the Browser

A PlayStation 1 emulator that runs in the browser. It is written from scratch in TypeScript and built with Vite. The emulation core is independent of the browser and runs headless under Node for debugging and hardware testing.

The project is a work in progress. See "Status and known limitations" below.

## What it is

- **Cycle-accurate design.** All components share one clock, measured in CPU cycles (33.8688 MHz). A single event scheduler (`src/core/scheduler.ts`) holds the exact cycle timestamp of every pending device event. Devices either schedule events at exact times or catch up lazily when one of their registers is accessed. Nothing runs per frame.
- **Components emulated** (all under `src/core`):
  - MIPS R3000A CPU with the GTE (geometry transformation engine), including the instruction cache and the scratchpad;
  - system bus with address translation, per-region access timing and the write buffer;
  - interrupt controller and root counters (timers);
  - DMA controller with bus arbitration against the CPU;
  - GPU with VRAM and the software renderer;
  - SPU (sound processor);
  - CD-ROM controller with cue/bin, raw and 2048-byte image support, plus SBI/LSD subchannel data;
  - MDEC (motion decoder);
  - serial I/O for controllers (digital and DualShock analog) and memory cards;
  - loader for PS-X EXE files.
- **Frontend.** The emulation runs in a Web Worker (`src/worker`). The page (`src/main.ts`, `src/frontend`) handles the UI, keyboard and gamepad input and persistence. The worker paces the emulation against wall-clock time and the audio queue, and draws to an `OffscreenCanvas`.

## Legal note

This repository contains **no BIOS image and no games**. To run the emulator you must supply:

- a PlayStation BIOS dump (512 KiB, for example `SCPH1001.BIN`), dumped from a console you own;
- your own disc images, usually a `.cue` sheet with its `.bin` track(s).

The file types `*.bin`, `*.BIN`, `*.cue`, `*.iso`, `*.exe`, `*.sbi`, `*.lsd`, `out/` and `roms/` are listed in `.gitignore`, so they are not committed by default. Do not add copyrighted files to the repository.

## Getting started

Requirements: Node.js and npm. A current browser with OffscreenCanvas and Web Audio support.

```sh
npm install
```

### npm scripts

Defined in `package.json`:

| Script | Command | Purpose |
| --- | --- | --- |
| `npm run dev` | `vite` | Development server (default port 5173). |
| `npm run build` | `tsc --noEmit && vite build` | Type-check, then build the static site into `dist/`. |
| `npm run typecheck` | `tsc --noEmit` | Type-check only. |
| `npm test` | `vitest run` | Run the unit tests once. |

### Loading a BIOS and a disc

1. Start the dev server with `npm run dev` and open the printed URL.
2. Click **BIOS laden** and choose your BIOS file (`.bin` or `.rom`, exactly 512 KiB). It is stored in IndexedDB and restored on the next visit.
   - Alternatively, place the BIOS in the project root under one of the names the page tries automatically when nothing is stored: `SCPH1001.BIN`, `scph1001.bin` or `bios.bin`. The dev server serves files from the project root.
3. Click **Disc laden** and choose the `.cue` file and its `.bin` file(s) together (the file picker accepts `.cue`, `.bin`, `.img`, `.iso`, `.sbi` and `.lsd`). A single `.bin`, `.img` or `.iso` without a cue sheet is also accepted.
4. Optionally add the `.sbi` or `.lsd` file of the same game in the same selection. These list sectors with deliberately corrupted subchannel Q data. Copy-protected titles (LibCrypt) can need them; see `parseSubQFile` and `loadDisc` in `src/core/disc.ts`.
5. Click **Start** (the button toggles to **Pause**), or **Reset** to restart the console.

Only cue sheets with `FILE ... BINARY` entries are supported. Other FILE types are rejected with an error message.

To run a PS-X EXE directly, load the BIOS first and then choose the file with **EXE laden** (`.exe` or `.psexe`). The EXE is copied into RAM once the BIOS shell is reached.

### Controls

Keyboard (`src/frontend/input.ts`, labels as printed on a QWERTY layout):

| Key | Button |
| --- | --- |
| Arrow keys | D-Pad |
| Z | Cross |
| X | Circle |
| A | Square |
| S | Triangle |
| Q | L1 |
| W | R1 |
| 1 | L2 |
| 2 | R2 |
| Enter | Start |
| Backspace, or Right Shift | Select |

Keys with Ctrl, Meta or Alt are ignored so that browser shortcuts keep working.

Gamepad: the first connected gamepad is read through the Gamepad API with the standard mapping (buttons 0 to 15). Left and right sticks, L3 and R3 are used in analog mode. Rumble is sent to the gamepad's vibration actuator (dual rumble) in analog mode.

The **Analog-Controller (DualShock)** checkbox selects the controller type. In digital mode the left stick acts as the D-Pad.

The emulation pauses automatically when the tab becomes hidden and is not resumed automatically.

### Memory card

Memory card 1 (128 KiB) is kept in IndexedDB under the key `memcard1`. It is written back shortly after it changes (at most every 250 ms while running) and when the emulation pauses. Memory card 2 is present in the core but not connected.

## Architecture overview

Directory map, one line per main file:

```
src/
  main.ts                  Page side: file pickers, buttons, controller polling, startup.
  core/                    Emulation core, no browser APIs.
    psx.ts                 System wiring: builds all components, runFrame(), reset(), EXE side-loading.
    scheduler.ts           Cycle-accurate event scheduler (single source of time).
    irq.ts                 Interrupt controller.
    cpu/cpu.ts             R3000A CPU, instruction cache, exceptions.
    gte.ts                 Geometry transformation engine (COP2).
    bus.ts                 Address translation, RAM/scratchpad/BIOS/I/O dispatch, access timing, write buffer.
    dma.ts                 DMA controller and bus arbitration between DMA and CPU.
    timers.ts              Root counters 0 to 2.
    gpu/gpu.ts             GPU registers, VRAM, rasteriser, frame output.
    spu.ts                 Sound processor.
    cdrom.ts               CD-ROM controller (commands, responses, sector reads).
    disc.ts                Cue/bin/iso parsing, sector access, SBI/LSD subchannel data.
    mdec.ts                Motion decoder.
    sio.ts                 Serial I/O: controllers and memory cards.
    exe.ts                 PS-X EXE parser.
    types.ts               Shared types (pad state, disc, memory card, IRQ and DMA ports).
  worker/                  Emulation worker: owns the machine, its pacing, the canvas and the memory card.
    worker.ts              Message handling, main loop, stats, memory card saving.
    pacer.ts               Decides when the next frame is due (wall clock vs emulated time, audio queue level).
    audio.ts               Sample queue between the emulation and the audio output (level and underrun statistics).
    display.ts             Converts the GPU output to RGBA and presents it on the OffscreenCanvas.
    protocol.ts            Message types between page and worker.
  frontend/
    audio.ts               AudioContext and the audio worklet (public/audio-worklet.js) on the page.
    input.ts               Keyboard and gamepad mapping, rumble.
    storage.ts             IndexedDB wrapper (BIOS, memory card).
    style.css              Page styling.
tests/                     Vitest unit tests, one file per component.
tools/                     Headless tools and hardware test runner (see Testing).
index.html                 Page markup (German UI labels).
vite.config.ts             Build config (target es2022, see the comment in the file).
```

The `tools/` directory also contains a number of smaller single-purpose scripts used during hardware investigation (for example `bus-*.ts`, `dma-*.ts`, `mdec-*.ts`, `gpu-lines-*.ts`). They are not documented here.

## Testing

### Unit tests

```sh
npm test
```

Vitest runs the tests in `tests/`: CPU, GTE, bus, DMA, timers, GPU, MDEC, SPU, SIO, CD-ROM, disc parsing, EXE parsing, the whole-system tests in `psx.test.ts`, and the worker pacer.

### Hardware test suite (ps1-tests)

`tools/suite.ts` runs the test programs from the [ps1-tests collection](https://github.com/JaCzekanski/ps1-tests) and compares their output with reference logs and VRAM dumps captured on real hardware. The collection is **not included**. Place it under `roms/ps1-tests/` (the `roms/` directory is git-ignored). The suite also reads two optional collections from `roms/amidog/` and `roms/peterlemon/`, and it expects the BIOS as `SCPH1001.BIN` in the project root.

```sh
npx vite-node tools/suite.ts -- [filter ...] [--frames N] [--verbose] [--all]
```

- A filter is a substring of the test name. Without a filter, ps1-tests and the Amidog tests run (about half an hour); the PeterLemon set runs only with `--all` or when a filter matches its name.
- `--frames N` sets the frame budget per test (default 1500).
- `--verbose` shows more differing lines.

Results are classified as:

- **Log tests** (the test prints a log, compared against `psx.log` next to the exe). Each reference line is classified as *exact*, *close* (the same text, with decimal numbers within 5 % or, for values below 40, within 2 absolute) or *missing*. PASS means no missing and no close lines, NEAR means no missing lines but some close ones, FAIL means missing lines.
- **VRAM tests** (compared against a `vram.png` reference): PASS when no pixel differs, otherwise FAIL.
- **Screen tests** (Amidog and PeterLemon programs that only show results on screen): Amidog results are judged by the coloured letters on the result screen (any red = FAIL, yellow only = NEAR, green only = PASS, nothing verifiable = VIEW). PeterLemon frames are compared with a reference screenshot: 0 differing pixels = PASS, below 0.5 % = NEAR, otherwise FAIL. Missing or undecodable references and unsettled pictures are VIEW, meaning the PNG must be checked by hand.
- **SKIP**: no reference available. **ERROR**: the core threw an exception during the test.

Each test's PNG and log are written to `out/suite/`, and the summary to `out/suite-summary.txt`.

`tools/suite-known.json` maps test names to a reason that is printed next to the result when the test is known to differ, for example because the reference log comes from another build of the test program. The file currently lists 11 tests, including timer-dump, transparency, the MDEC movie tests, the CD-ROM disc-swap, getloc and timing tests, the MDEC 4bit, 8bit and step-by-step-log tests, and the timers test.

### Headless tools

All tools run with `npx vite-node` (vite-node is installed as a dependency of Vitest). Paths are placeholders.

```sh
# Run a number of frames, print the TTY output, and save the display as PNG.
npx vite-node tools/run.ts -- bios.bin game.cue --frames 600 --png out/frame.png

# Same, with CD-ROM command logging and a register trace every 60 frames.
npx vite-node tools/run.ts -- bios.bin game.cue --frames 600 --cd --trace-every 60

# Scripted run: save a screenshot at frame 2600, press Cross at frame 2700, save again at 3000.
npx vite-node tools/play.ts -- bios.bin game.cue out/play "2600:shot,2700:cross,3000:shot"

# Frame-time benchmark: mean and worst frame time per 500 frames, with Cross and Start tapped between frames 3000 and 4400.
npx vite-node tools/bench.ts -- bios.bin game.cue --frames 7000 --step 500
```

`tools/ui-check.mjs` drives the real page in headless Microsoft Edge: it loads the BIOS and a disc, plays for a given time, and logs speed, load and audio buffer statistics. It needs the dev server running (default `http://localhost:5173/`), the BIOS and disc files in the current folder, and Edge at the path given by `--browser`:

```sh
node tools/ui-check.mjs --seconds 170 --png out/ui.png
```

Other files in `tools/`: `suite.ts` (test runner), `cd-common.ts` (shared disc and EXE helpers), `screen-test.ts` (pad driving and picture analysis for screen tests), `png.ts` (PNG encoder and decoder).

## Status and known limitations

- Only a small number of games has been tried. Compatibility is not established beyond the tests described above.
- **Savestates are not implemented.** There is no save-state function in the core or the frontend. Persistence is limited to the BIOS and memory card 1.
- Only controller port 1 is connected by default (`psx.pads[1].connected` is false).
- Memory card 2 is present in the core but not connected.
- Only BINARY cue sheets are supported. Other disc formats are rejected.
- A full write buffer (4 entries) is not modelled (`src/core/bus.ts`).
- Some hardware test reference logs differ from the test builds in this collection. Those tests are listed in `tools/suite-known.json` with their reasons.
- The UI text is in German, while this document is in English.
