// Differential test: analyzeLine vs brute force on random small lines.
// Usage: node difftest.mjs [trials]
import { analyzeLine, UNKNOWN, FILLED, EMPTY } from '../main.ts';

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function bruteForce(line, clue) {
  const L = line.length;
  let placements = 0;
  const canFill = new Array(L).fill(false);
  const canEmpty = new Array(L).fill(false);
  for (let mask = 0; mask < (1 << L); mask++) {
    const cells = new Int8Array(L);
    let ok = true;
    for (let i = 0; i < L; i++) {
      const v = (mask >> i) & 1 ? FILLED : EMPTY;
      if (line[i] !== UNKNOWN && line[i] !== v) { ok = false; break; }
      cells[i] = v;
    }
    if (!ok) continue;
    // clue check
    const got = [];
    let run = 0;
    for (let i = 0; i < L; i++) {
      if (cells[i] === FILLED) run++;
      else if (run > 0) { got.push(run); run = 0; }
    }
    if (run > 0) got.push(run);
    if (got.length !== clue.length || got.some((v, i) => v !== clue[i])) continue;
    placements++;
    for (let i = 0; i < L; i++) {
      if (cells[i] === FILLED) canFill[i] = true; else canEmpty[i] = true;
    }
  }
  const forced = new Int8Array(L);
  for (let i = 0; i < L; i++) {
    forced[i] = canFill[i] && !canEmpty[i] ? FILLED : canEmpty[i] && !canFill[i] ? EMPTY : UNKNOWN;
  }
  return { feasible: placements > 0, forced, placements };
}

const trials = Number(process.argv[2] || 3000);
const rng = mulberry32(20261202);
let bad = 0;
for (let t = 0; t < trials; t++) {
  const L = 1 + Math.floor(rng() * 11); // 1..11
  // random clue that fits
  const clue = [];
  let used = 0;
  const nBlocks = Math.floor(rng() * 4);
  for (let b = 0; b < nBlocks; b++) {
    const len = 1 + Math.floor(rng() * 4);
    if (used + len + (b > 0 ? 1 : 0) > L) break;
    used += len + (b > 0 ? 1 : 0);
    clue.push(len);
  }
  const line = new Int8Array(L);
  for (let i = 0; i < L; i++) {
    const r = rng();
    line[i] = r < 0.35 ? UNKNOWN : r < 0.65 ? FILLED : EMPTY;
  }
  const maxBlocks = Math.max(clue.length, 1);
  const work = {
    stride: L + 1,
    fwd: new Uint32Array((maxBlocks + 1) * (L + 1)),
    bwd: new Uint32Array((maxBlocks + 1) * (L + 1)),
    preF: new Int32Array(L + 1), preE: new Int32Array(L + 1),
    canEmpty: new Uint8Array(L), fillMark: new Int32Array(L + 1), forced: new Int8Array(L),
  };
  const got = analyzeLine(line, clue, work);
  const want = bruteForce(line, clue);
  const sameForced = [...got.forced].every((v, i) => v === want.forced[i]);
  if (got.feasible !== want.feasible || !sameForced || got.placements !== want.placements) {
    bad++;
    if (bad <= 5) {
      console.log(`MISMATCH line=[${[...line]}] clue=[${clue}]`);
      console.log(`  got  feasible=${got.feasible} placements=${got.placements} forced=[${[...got.forced]}]`);
      console.log(`  want feasible=${want.feasible} placements=${want.placements} forced=[${[...want.forced]}]`);
    }
  }
}
console.log(`difftest: ${trials - bad}/${trials} match, ${bad} mismatches`);
process.exit(bad ? 1 : 0);
