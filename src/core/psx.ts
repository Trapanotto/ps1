/**
 * System integration. This file is the authoritative wiring contract:
 * constructor signatures and member names used here must be matched exactly
 * by the component implementations.
 */
import { Scheduler } from './scheduler';
import { Interrupts } from './irq';
import { Cpu } from './cpu/cpu';
import { Bus } from './bus';
import { Dma } from './dma';
import { Timers } from './timers';
import { Gpu } from './gpu/gpu';
import { Spu } from './spu';
import { Mdec } from './mdec';
import { Cdrom } from './cdrom';
import { Sio0 } from './sio';
import type { AudioSink, Disc, DisplayFrame, MemoryCard, PadState, PsxExe } from './types';

export const RAM_SIZE = 2 * 1024 * 1024;
export const BIOS_SIZE = 512 * 1024;
/** PC at which the BIOS has finished kernel init and is about to run the shell. */
const SHELL_ENTRY_PC = 0x80030000;

export class Psx {
  readonly sched = new Scheduler();
  readonly irq = new Interrupts();
  readonly ram = new Uint8Array(RAM_SIZE);
  readonly bios = new Uint8Array(BIOS_SIZE);

  readonly pads: PadState[] = [
    { connected: true, buttons: 0, analog: true, lx: 0x80, ly: 0x80, rx: 0x80, ry: 0x80, rumbleSmall: 0, rumbleLarge: 0 },
    { connected: false, buttons: 0, analog: false, lx: 0x80, ly: 0x80, rx: 0x80, ry: 0x80, rumbleSmall: 0, rumbleLarge: 0 },
  ];
  readonly memcards: MemoryCard[] = [
    { connected: true, data: new Uint8Array(128 * 1024), dirty: false },
    { connected: false, data: new Uint8Array(128 * 1024), dirty: false },
  ];

  readonly timers: Timers;
  readonly gpu: Gpu;
  readonly cdrom: Cdrom;
  readonly spu: Spu;
  readonly mdec: Mdec;
  readonly sio: Sio0;
  readonly dma: Dma;
  readonly bus: Bus;
  readonly cpu: Cpu;

  private frameDone = false;
  private pendingExe: PsxExe | null = null;

  constructor(bios: Uint8Array, audio: AudioSink) {
    if (bios.length !== BIOS_SIZE) throw new Error(`BIOS must be ${BIOS_SIZE} bytes, got ${bios.length}`);
    this.bios.set(bios);

    const { sched, irq, ram } = this;
    this.timers = new Timers(sched, irq);
    this.gpu = new Gpu(sched, irq, this.timers);
    this.cdrom = new Cdrom(sched, irq);
    this.spu = new Spu(sched, irq, this.cdrom, audio);
    this.mdec = new Mdec(sched);
    this.sio = new Sio0(sched, irq, this.pads, this.memcards);
    this.dma = new Dma(sched, irq, ram, {
      gpu: this.gpu,
      cdrom: this.cdrom,
      spu: this.spu,
      mdec: this.mdec,
    });
    this.bus = new Bus(sched, {
      ram,
      bios: this.bios,
      irq,
      timers: this.timers,
      gpu: this.gpu,
      cdrom: this.cdrom,
      spu: this.spu,
      mdec: this.mdec,
      sio: this.sio,
      dma: this.dma,
    });
    this.cpu = new Cpu(sched, this.bus, irq);

    this.gpu.onVblank = () => {
      this.frameDone = true;
    };
    this.reset();
  }

  /** Power-on reset. Keeps BIOS, disc, pads and memory cards. */
  reset(): void {
    this.sched.reset();
    this.irq.reset();
    this.ram.fill(0);
    this.timers.reset();
    this.gpu.reset();
    this.cdrom.reset();
    this.spu.reset();
    this.mdec.reset();
    this.sio.reset();
    this.dma.reset();
    this.bus.reset();
    this.cpu.reset();
    this.armExeHook();
  }

  insertDisc(disc: Disc | null): void {
    this.cdrom.setDisc(disc);
  }

  /** Reset and side-load a PS-X EXE once the BIOS kernel has initialised. */
  loadExe(exe: PsxExe): void {
    this.pendingExe = exe;
    this.reset();
  }

  /** Run until the GPU enters vertical blank (one field/frame). */
  runFrame(): void {
    const { cpu, sched } = this;
    this.frameDone = false;
    while (!this.frameDone) {
      cpu.run(); // executes while sched.now < sched.next
      sched.dispatch();
    }
  }

  /** Convert the current display area to RGBA (0xAABBGGRR little-endian words). */
  renderFrame(out: Uint32Array): DisplayFrame {
    return this.gpu.renderFrame(out);
  }

  private armExeHook(): void {
    const exe = this.pendingExe;
    if (!exe) {
      this.cpu.hookPc = -1;
      this.cpu.onHook = null;
      return;
    }
    this.cpu.hookPc = SHELL_ENTRY_PC;
    this.cpu.onHook = () => {
      this.pendingExe = null;
      this.cpu.hookPc = -1;
      this.cpu.onHook = null;
      const dst = exe.loadAddr & (RAM_SIZE - 1);
      this.ram.set(exe.data.subarray(0, Math.min(exe.data.length, RAM_SIZE - dst)), dst);
      this.cpu.gpr[28] = exe.gp;
      if (exe.sp !== 0) {
        this.cpu.gpr[29] = exe.sp;
        this.cpu.gpr[30] = exe.sp;
      }
      this.cpu.setPc(exe.pc);
    };
  }
}
