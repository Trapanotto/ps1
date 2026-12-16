/** Compresses a step-by-step-log TTY log into runs of status-high-halfword per phase. Usage: <log> [full] */
import { readFileSync } from 'node:fs';
const L = readFileSync(process.argv[2], 'utf8').split('\n');
const full = process.argv.includes('full');
let prev = '', cnt = 0, op = '', first = 0, n = 0;
const out: string[] = [];
const flush = () => { if (prev) out.push(`${prev} x${cnt} (from #${first})`); };
for (const l of L) {
  if (l.startsWith('MDEC_DATA')) { op = l.slice(10, 12); continue; }
  const m = /MDEC_STATUS: (0x[0-9a-f]+)/.exec(l);
  if (m) { n++; const s = parseInt(m[1], 16); const k = op + ' ' + (full ? s.toString(16) : (s >>> 16).toString(16)); if (k === prev) cnt++; else { flush(); prev = k; cnt = 1; first = n; } }
  else if (l.trim() && !l.startsWith('  [') && (full || !l.startsWith('  '))) { flush(); prev = ''; cnt = 0; out.push('# ' + l.slice(0, 60)); }
}
flush();
console.log(out.join('\n'));
