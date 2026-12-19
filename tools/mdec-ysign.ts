import { blocks } from './mdec-search';
import { c12 } from './mdec-odd';
import { die } from './mdec-off';
const st = new Map<string, number>();
for (let bi = 1; bi < blocks.length; bi++) { const b = blocks[bi]; const o = die(c12(b), 0, 12, 0);
  for (let i = 0; i < 64; i++) { const h = b.hw[i]; if (h === null) continue; const k = `${Math.sign(o[i])} d=${h - o[i]}`; st.set(k, (st.get(k) ?? 0) + 1); } }
console.log([...st.entries()].sort().map(([k, n]) => `${k}:${n}`).join('  '));
