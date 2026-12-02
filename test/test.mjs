// Unit tests for the solver: line analysis + small handcrafted puzzles.
// Usage: node test.mjs
import { analyzeLine, parsePuzzle, solvePuzzle, verifyPuzzle, gridText, UNKNOWN, FILLED, EMPTY } from '../main.ts';
import { checkSolution } from './verify.mjs';

let pass = 0, fail = 0;
function eq(actual, expected, name) {
  const a = JSON.stringify(actual), e = JSON.stringify(expected);
  if (a === e) { pass++; }
  else { fail++; console.log(`FAIL ${name}\n  got      ${a}\n  expected ${e}`); }
}

// --- line analysis ---
{
  // A 5-cell line, clue [3]: middle cell forced filled, edges forced empty.
  const line = new Int8Array([UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN, UNKNOWN]);
  const work = { stride: 6, fwd: new Uint32Array(12), bwd: new Uint32Array(12), preF: new Int32Array(6), preE: new Int32Array(6), canEmpty: new Uint8Array(5), fillMark: new Int32Array(6), forced: new Int8Array(5) };
  const r = analyzeLine(line, [3], work);
  eq(r.feasible, true, 'line [3] feasible');
  eq(r.placements, 3, 'line [3] has 3 placements');
  eq([...r.forced], [UNKNOWN, UNKNOWN, FILLED, UNKNOWN, UNKNOWN], 'line [3]: only middle cell forced');
}
{
  // Empty clue on a line with a filled cell: contradiction.
  const line = new Int8Array([UNKNOWN, FILLED, UNKNOWN]);
  const work = { stride: 4, fwd: new Uint32Array(4), bwd: new Uint32Array(4), preF: new Int32Array(4), preE: new Int32Array(4), canEmpty: new Uint8Array(3), fillMark: new Int32Array(4), forced: new Int8Array(3) };
  eq(analyzeLine(line, [], work).feasible, false, 'empty clue + filled cell contradicts');
}
{
  // Full clue: every cell forced filled.
  const line = new Int8Array([UNKNOWN, UNKNOWN, UNKNOWN]);
  const work = { stride: 4, fwd: new Uint32Array(8), bwd: new Uint32Array(8), preF: new Int32Array(4), preE: new Int32Array(4), canEmpty: new Uint8Array(3), fillMark: new Int32Array(4), forced: new Int8Array(3) };
  const r = analyzeLine(line, [3], work);
  eq(r.feasible, true, 'full line feasible');
  eq([...r.forced], [FILLED, FILLED, FILLED], 'full line forced filled');
  eq(r.placements, 1, 'full line 1 placement');
}
{
  // Clue [1,1] on 5 cells with middle known empty: placements = 4, nothing forced.
  const line = new Int8Array([UNKNOWN, UNKNOWN, EMPTY, UNKNOWN, UNKNOWN]);
  const work = { stride: 6, fwd: new Uint32Array(18), bwd: new Uint32Array(18), preF: new Int32Array(6), preE: new Int32Array(6), canEmpty: new Uint8Array(5), fillMark: new Int32Array(6), forced: new Int8Array(5) };
  const r = analyzeLine(line, [1, 1], work);
  eq(r.feasible, true, '[1,1] feasible');
  eq(r.placements, 4, '[1,1] has 4 placements');
  eq([...r.forced], [UNKNOWN, UNKNOWN, EMPTY, UNKNOWN, UNKNOWN], '[1,1] nothing forced');
}

// --- small puzzles ---
function clueOf(cells) {
  const o = [];
  let n = 0;
  for (const c of cells) {
    if (c) n++;
    else if (n > 0) { o.push(n); n = 0; }
  }
  if (n > 0) o.push(n);
  return o;
}
function plantedPuzzleText(W, H, filled) {
  const rows = [];
  for (let y = 0; y < H; y++) rows.push(clueOf(filled.slice(y * W, (y + 1) * W)).join(' ') || '0');
  const cols = [];
  for (let x = 0; x < W; x++) cols.push(clueOf(Array.from({ length: H }, (_, y) => filled[y * W + x])).join(' ') || '0');
  return `${W} ${H}\n` + rows.join('\n') + '\n' + cols.join('\n') + '\n';
}
function solveText(text) {
  const p = parsePuzzle(text);
  const r = solvePuzzle(p);
  return { p, r, ok: checkSolution(p, gridText(p, r.grid)).ok, grid: r.grid };
}
{
  // 5x5 plus sign, unique solution.
  const t = solveText('5 5\n1\n3\n5\n3\n1\n1\n3\n5\n3\n1\n');
  eq(t.ok, true, '5x5 plus solved');
  eq(t.r.solved, true, '5x5 plus solved flag');
}
{
  // 1x1 filled.
  const t = solveText('1 1\n1\n1\n');
  eq(t.ok && t.grid[0] === FILLED, true, '1x1 filled');
}
{
  // 1x1 empty.
  const t = solveText('1 1\n0\n0\n');
  eq(t.ok && t.grid[0] === EMPTY, true, '1x1 empty');
}
{
  // 3x3 all empty.
  const t = solveText('3 3\n0\n0\n0\n0\n0\n0\n');
  eq(t.ok, true, '3x3 all empty');
}
{
  // 3x3 all filled.
  const t = solveText('3 3\n3\n3\n3\n3\n3\n3\n');
  eq(t.ok, true, '3x3 all filled');
}
{
  // Ambiguous 2x2: rows [1],[1], cols [1],[1] — two solutions, any counts.
  const t = solveText('2 2\n1\n1\n1\n1\n');
  eq(t.ok, true, '2x2 ambiguous solved');
}
{
  // 10x10 frame planted, clues derived from the grid itself.
  const W = 10, H = 10;
  const planted = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) planted.push(y === 0 || y === H - 1 || x === 0 || x === W - 1);
  const t = solveText(plantedPuzzleText(W, H, planted));
  eq(t.ok, true, '10x10 frame solved');
}
{
  // 15x15 planted grid (border + main diagonal), clues derived from it.
  const W = 15, H = 15;
  const planted = [];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) planted.push(y === 0 || y === H - 1 || x === 0 || x === W - 1 || x === y);
  const t = solveText(plantedPuzzleText(W, H, planted));
  eq(t.ok, true, '15x15 border+diagonal solved');
}
{
  // Determinism: same puzzle solved twice gives identical grids.
  const text = '5 5\n1\n3\n5\n3\n1\n1\n3\n5\n3\n1\n';
  const a = solveText(text).grid;
  const b = solveText(text).grid;
  eq([...a], [...b], 'deterministic repeat solve');
}

console.log(`\nunit tests: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
