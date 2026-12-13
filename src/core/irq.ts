import type { MmioDevice } from './types';

/** Interrupt controller: I_STAT (0x1F801070) and I_MASK (0x1F801074). */
export class Interrupts implements MmioDevice {
  stat = 0;
  mask = 0;
  /** True while (I_STAT & I_MASK) != 0. Drives COP0 CAUSE bit 10; the CPU polls this. */
  line = false;

  /** Latch interrupt request `irq` (an `Irq` bit number). Edge-triggered. */
  raise(irq: number): void {
    this.stat |= 1 << irq;
    this.line = (this.stat & this.mask) !== 0;
  }

  read(addr: number, _size: number): number {
    return (addr & 0xc) === 0 ? this.stat : (addr & 0xc) === 4 ? this.mask : 0;
  }

  write(addr: number, size: number, value: number): void {
    // Sub-word writes only affect the low bits; all implemented bits are in the low 16.
    if (size === 1) value &= 0xff;
    const off = addr & 0xf;
    if (off === 0) this.stat &= value; // writing 0 acknowledges
    else if (off === 4) this.mask = value & 0x7ff;
    this.line = (this.stat & this.mask) !== 0;
  }

  reset(): void {
    this.stat = 0;
    this.mask = 0;
    this.line = false;
  }
}
