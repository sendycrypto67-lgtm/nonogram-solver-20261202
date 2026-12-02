// Differential test: weightedLineMarginals vs brute-force weighted enumeration.
// Usage: node wdifftest.mjs [trials]
import { weightedLineMarginals } from '../main.ts';
import { UNKNOWN, FILLED, EMPTY } from '../main.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bruteMarginals(line, clue, w1) {
  const L = line.length;
  let total = 0;
  const wFill = new Float64Array(L);
  const wEmpty = new Float64Array(L);
  for (let mask = 0; mask < (1 << L); mask++) {
    const cells = new Int8Array(L);
    let ok = true;
    let wgt = 1;
    for (let i = 0; i < L; i++) {
      const v = (mask >> i) & 1 ? FILLED : EMPTY;
      if (line[i] !== UNKNOWN && line[i] !== v) { ok = false; break; }
      cells[i] = v;
      wgt *= v === FILLED ? w1[i] : 1 - w1[i];
    }
    if (!ok) continue;
    const got = [];
    let run = 0;
    for (let i = 0; i < L; i++) {
      if (cells[i] === FILLED) run++;
      else if (run > 0) { got.push(run); run = 0; }
    }
    if (run > 0) got.push(run);
    if (got.length !== clue.length || got.some((v, i) => v !== clue[i])) continue;
    total += wgt;
    for (let i = 0; i < L; i++) {
      if (cells[i] === FILLED) wFill[i] += wgt; else wEmpty[i] += wgt;
    }
  }
  const out = new Float64Array(L);
  for (let i = 0; i < L; i++) {
    if (line[i] === FILLED) out[i] = 1;
    else if (line[i] === EMPTY) out[i] = 0;
    else {
      // True BP message excludes the cell's own weight: A/(A+B),
      // A = wFill[i]/w1[i], B = wEmpty[i]/(1-w1[i]).
      const A = wFill[i] / w1[i];
      const B = wEmpty[i] / (1 - w1[i]);
      out[i] = A + B > 0 ? A / (A + B) : 0.5;
    }
  }
  return { out, total };
}

const trials = Number(process.argv[2] || 2000);
const rng = mulberry32(777);
let bad = 0;
for (let t = 0; t < trials; t++) {
  const L = 1 + Math.floor(rng() * 10);
  const clue = [];
  let used = 0;
  const nBlocks = Math.floor(rng() * 4);
  for (let b = 0; b < nBlocks; b++) {
    const len = 1 + Math.floor(rng() * 3);
    if (used + len + (b > 0 ? 1 : 0) > L) break;
    used += len + (b > 0 ? 1 : 0);
    clue.push(len);
  }
  const line = new Int8Array(L);
  for (let i = 0; i < L; i++) {
    const r = rng();
    line[i] = r < 0.4 ? UNKNOWN : r < 0.7 ? FILLED : EMPTY;
  }
  const w1 = new Float64Array(L);
  for (let i = 0; i < L; i++) w1[i] = 0.05 + rng() * 0.9;
  const maxBlocks = Math.max(clue.length, 1);
  const work = {
    stride: L + 1,
    fwd: new Float64Array((maxBlocks + 1) * (L + 1)),
    bwd: new Float64Array((maxBlocks + 1) * (L + 1)),
    preF: new Int32Array(L + 1), preE: new Int32Array(L + 1),
    w0: new Float64Array(L), w1e: new Float64Array(L),
    preP: new Float64Array(L + 1), fillW: new Float64Array(L + 1),
    marg: new Float64Array(L),
  };
  const got = weightedLineMarginals(line, clue, w1, work);
  const want = bruteMarginals(line, clue, w1);
  if ((got === null) !== (want.total === 0)) {
    bad++;
    if (bad <= 3) console.log(`FEASIBILITY MISMATCH line=[${[...line]}] clue=[${clue}] got=${got === null ? 'null' : 'ok'} wantTotal=${want.total}`);
    continue;
  }
  if (got === null) continue;
  for (let i = 0; i < L; i++) {
    if (Math.abs(got[i] - want.out[i]) > 1e-9) {
      bad++;
      if (bad <= 5) {
        console.log(`MISMATCH cell ${i} line=[${[...line]}] clue=[${clue}] w1=${JSON.stringify([...w1])} got=${got[i]} want=${want.out[i]}`);
        console.log('  fwd:', JSON.stringify([...work.fwd]));
        console.log('  bwd:', JSON.stringify([...work.bwd]));
        console.log('  fillW:', JSON.stringify([...work.fillW]));
        console.log('  w0:', JSON.stringify([...work.w0]), 'w1e:', JSON.stringify([...work.w1e]), 'preP:', JSON.stringify([...work.preP]));
      }
      break;
    }
  }
}
console.log(`wdifftest: ${trials - bad}/${trials} match, ${bad} mismatches`);
process.exit(bad ? 1 : 0);
