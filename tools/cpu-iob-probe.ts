/**
 * cpu/io-access-bitwidth probe: logs every write to / read of the I/O address given (hex, default T0_TARGET) with the
 * PC, and the I-cache refills (address and last word transferred) in between.
 *   npx vite-node tools/cpu-iob-probe.ts -- roms/ps1-tests/cpu/io-access-bitwidth/io-access-bitwidth.exe [1f801108]
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Psx } from '../src/core/psx';
import { parseExe } from '../src/core/exe';
import { ROOT, runExe } from './cd-common';

const args = process.argv.slice(2).filter((a) => a !== '--');
const target = parseInt(args[1] ?? '1f801108', 16) & ~3;
const psx = new Psx(new Uint8Array(readFileSync(join(ROOT, 'SCPH1001.BIN'))), { push() {} });
const exe = parseExe(new Uint8Array(readFileSync(args[0])));
const cpu = psx.cpu as unknown as { refill(p: number): number; curPc: number; icacheTag: Int32Array };
const cached = (v: number): string => { const ph = v & 0x1fffffff; return cpu.icacheTag[(ph >>> 2) & 0x3ff] === ph ? 'c' : 'MISS'; };
const bus = psx.bus as unknown as Record<string, (...a: number[]) => number>;
let ev: string[] = [];
const origRefill = cpu.refill.bind(cpu);
cpu.refill = (p: number) => {
  const r = origRefill(p);
  ev.push(`fill@${psx.sched.now} ${(p >>> 0).toString(16)} last=${(bus.peek32((p | 0xc) >>> 0) >>> 0).toString(16)}`);
  return r;
};
for (const name of ['read8', 'read16', 'read32', 'readPartial', 'write8', 'write16', 'write32', 'writePartial']) {
  const f = bus[name].bind(psx.bus);
  bus[name] = (...a: number[]) => {
    const r = f(...a);
    if (((a[0] & 0x1ffffffc) >>> 0) === target) {
      ev.push(`${name}(${a.map((x) => (x >>> 0).toString(16)).join(',')}) pc=${(cpu.curPc >>> 0).toString(16)}${name.startsWith('read') ? ' -> ' + ((r as number) >>> 0).toString(16) + ' next:' + cached(cpu.curPc + 4) + '/' + cached(cpu.curPc + 8) + ' t=' + psx.sched.now : ' t=' + psx.sched.now}`);
      console.log(ev.slice(-6).join('\n  '));
      ev = [];
    }
    return r;
  };
}
runExe(psx, exe, { maxFrames: 600 });
