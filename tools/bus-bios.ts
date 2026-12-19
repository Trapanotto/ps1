/**
 * Linked-list DMA vs. CPU stores in the BIOS shell (no disc), for the bus-ownership model.
 *   npx vite-node tools/bus-bios.ts -- [frames] [maxReports]
 * Per channel-2 list: nodes, duration, and CPU RAM stores into words the same list read only
 * after the store (the DMA saw the new value). Reports lists that did not finish.
 */
import { readFileSync } from 'node:fs';
import { Psx } from '../src/core/psx';

const args = process.argv.slice(2).filter((a) => a !== '--');
const frames = Number(args[0] ?? 900);
const maxRep = Number(args[1] ?? 20);
const psx = new Psx(new Uint8Array(readFileSync('SCPH1001.BIN')), { push() {} });
const dma = psx.dma as any;
const bus = psx.bus as any;
const cpu = psx.cpu as any;
const sched = psx.sched;

let start = -1;
let nodes = 0;
let lists = 0;
let reported = 0;
const readAt = new Map<number, number>();
const writes: { a: number; t: number; node: number; pc: number }[] = [];
const unit = dma.unit.bind(dma);
dma.unit = (ch: number) => {
  const isList = ch === 2 && ((dma.chcr[2] >>> 9) & 3) === 2;
  if (isList) {
    if (start < 0) {
      start = sched.now;
      nodes = 0;
      readAt.clear();
      writes.length = 0;
      lists++;
    }
    if (dma.atHeader[2]) {
      nodes++;
      readAt.set(dma.addr[2] & 0x1ffffc, nodes);
    }
    for (let i = 0, a = dma.atHeader[2] ? (dma.ram32[(dma.addr[2] & 0x1ffffc) >>> 2] >>> 24) : dma.remain[2]; i < a; i++) {
      readAt.set(((dma.atHeader[2] ? dma.addr[2] + 4 : dma.addr[2]) + i * 4) & 0x1ffffc, nodes);
    }
  }
  unit(ch);
  if (isList && !dma.active[2]) {
    for (const w of writes) {
      const r = readAt.get(w.a);
      if (r !== undefined && r > w.node && reported < maxRep) {
        console.log(`list#${lists} store ${w.a.toString(16)} pc=${w.pc.toString(16)} at t+${w.t} (node ${w.node}) read by DMA at node ${r}; list ${nodes} nodes`);
        reported++;
      }
    }
    if (lists <= 3 || lists % 100 === 0) console.log(`list#${lists}: ${nodes} nodes in ${(sched.now - start).toFixed(0)} cycles, ${writes.length} CPU stores meanwhile`);
    start = -1;
  }
};
for (const fn of ['write32', 'write16', 'write8']) {
  const o = bus[fn].bind(bus);
  bus[fn] = (a: number, v: number) => {
    if (start >= 0 && ((a >>> 0) & 0x1fffffff) < 0x200000) writes.push({ a: a & 0x1ffffc, t: Math.round(sched.now - start), node: nodes, pc: cpu.curPc >>> 0 });
    o(a, v);
  };
}
// TTY
psx.cpu.hookPc = 0xb0;
let tty = '';
psx.cpu.onHook = () => {
  if ((psx.cpu.gpr[9] & 0xff) === 0x3d) {
    const c = String.fromCharCode(psx.cpu.gpr[4] & 0xff);
    if (c === '\n') {
      if (/GPU/.test(tty)) console.log(`[tty] ${tty}`);
      tty = '';
    } else if (c !== '\r') tty += c;
  }
};
for (let f = 0; f < frames; f++) psx.runFrame();
console.log(`lists ${lists}; ${start >= 0 ? `list still running after ${(sched.now - start).toFixed(0)} cycles, ${nodes} nodes, at ${(dma.addr[2] >>> 0).toString(16)}` : 'idle'}`);
