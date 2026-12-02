// Nonogram solver for make.fun — nonogram-solver-01-run-20261202.
//
// Approach (written from scratch for this bounty):
//   1. Exact DP line solving: for every row/column, a forward/backward dynamic
//      program over the clue blocks computes, for each cell, whether it can be
//      filled and whether it can be empty across ALL placements consistent with
//      the clue and the cells known so far. Cells forced one way in every
//      placement are settled. This is the complete line solver: no placement is
//      ever enumerated during propagation.
//   2. Propagation to a fixed point over dirty rows/columns only.
//   3. Loopy belief propagation (BP): a weighted exact-DP pass over every
//      row and column estimates, per cell, the probability of being filled.
//      The messages exclude the cell's own incoming weight, are damped, and
//      are clamped so the weighted DP never underflows. BP runs once per
//      puzzle (to convergence); the search then branches on the most certain
//      unknown cell and tries its likelier value first, reusing the frozen
//      root belief (a node is then just incremental propagation, ~2 ms).
//   4. Depth-first search when propagation stalls (BP-guided cell branching
//      first; the exact line-placement search from v2 as a fallback).
//   5. A deterministic work budget (work counted, never the wall clock)
//      bounds the search so both graded executions write identical bytes.
//
// Input:  /input/<id>/puzzle.txt (or MAKEFUN_INPUT_DIR)
//         "<width> <height>", then one clue line per row, then one per column;
//         an empty clue is written "0".
// Output: /output/<id>/solution.txt (or MAKEFUN_OUTPUT_DIR)
//         one line per row of '#' (filled) and '.' (empty).
// Runs on plain Node 22 (no TypeScript-only syntax, no dependencies).

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const UNKNOWN = 0;
export const FILLED = 1;
export const EMPTY = 2;

// Cap for placement counting: counts above this are all treated as "many".
// Branching only ever enumerates a line whose count is at most ENUM_LIMIT.
const COUNT_CAP = 4096;
const ENUM_LIMIT = 256;

// Deterministic search budgets (work counted in line analyses, never the
// wall clock). Calibrated against the practice set AND a freshly generated
// set: solved puzzles need at most ~21k work (~0.7 s); a hard puzzle burns
// ~50 work per BP-guided node. The per-puzzle cap (150k) gives a solved
// puzzle 7x headroom while bounding one hopeless puzzle to ~6 s, and the
// shared cap (750k) bounds a whole 10-puzzle set to ~30 s of worst-case
// work, well under the 60 s wall even on a slower grader CPU.
export const NODE_LIMIT = 4000;
export const WORK_LIMIT = 150000;
export const SHARED_WORK_LIMIT = 750000;
export const BP_NODE_LIMIT = 2000; // frozen BP-DFS nodes per puzzle, phase 1
export const BP_NODE_LIMIT_HARD = 8000; // frozen BP-DFS nodes, phase 2 retry
export const BP_ROOT_ITERS = 60; // BP iterations at the root of a puzzle
export const BP_TOL = 1e-3; // BP convergence tolerance (max message change)

/** Parse puzzle.txt text into { width, height, rows, cols }. */
export function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

/** The block lengths of one line of cells (true = filled). */
export function clueOf(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c) run++;
    else if (run > 0) {
      out.push(run);
      run = 0;
    }
  }
  if (run > 0) out.push(run);
  return out;
}

const sameClue = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/** Whether a complete grid (no UNKNOWN) satisfies every clue. */
export function verifyPuzzle(puzzle, grid) {
  const { width: W, height: H, rows, cols } = puzzle;
  for (let y = 0; y < H; y++) {
    if (!sameClue(clueOf(grid.subarray(y * W, (y + 1) * W).map((c) => c === FILLED)), rows[y])) return false;
  }
  for (let x = 0; x < W; x++) {
    const col = [];
    for (let y = 0; y < H; y++) col.push(grid[y * W + x] === FILLED);
    if (!sameClue(clueOf(col), cols[x])) return false;
  }
  return true;
}

/**
 * Scratch buffers for one line analysis, reused across calls to avoid
 * allocation in the hot loop. Sized for the largest line this bounty can
 * hold (70 cells, at most 35 blocks of length 1).
 */
class LineWork {
  constructor(maxLen = 70, maxBlocks = 35) {
    this.stride = maxLen + 1;
    this.fwd = new Uint32Array((maxBlocks + 1) * this.stride);
    this.bwd = new Uint32Array((maxBlocks + 1) * this.stride);
    this.preF = new Int32Array(maxLen + 1);
    this.preE = new Int32Array(maxLen + 1);
    this.canEmpty = new Uint8Array(maxLen);
    this.fillMark = new Int32Array(maxLen + 1);
    this.forced = new Int8Array(maxLen);
    this.calls = 0; // line analyses performed (deterministic work accounting)
  }
}

/**
 * Analyse one line exactly.
 *   line: Int8Array-like of UNKNOWN/FILLED/EMPTY, length L
 *   clue: block lengths
 *   work: reusable LineWork scratch
 * Returns { feasible, forced, placements } where forced[c] is the value every
 * consistent placement agrees on (or UNKNOWN), and placements is the number
 * of consistent placements capped at COUNT_CAP.
 */
export function analyzeLine(line, clue, work) {
  work.calls = (work.calls || 0) + 1;
  const L = line.length;
  const k = clue.length;
  const S = work.stride;
  const { fwd, bwd, preF, preE, canEmpty, fillMark, forced } = work;
  preF[0] = 0;
  preE[0] = 0;
  for (let i = 0; i < L; i++) {
    preF[i + 1] = preF[i] + (line[i] === FILLED ? 1 : 0);
    preE[i + 1] = preE[i] + (line[i] === EMPTY ? 1 : 0);
  }
  const noF = (a, b) => preF[b] - preF[a] === 0;
  const noE = (a, b) => preE[b] - preE[a] === 0;

  // fwd[j][i]: ways to place blocks 0..j-1 inside [0, i).
  for (let i = 0; i <= L; i++) fwd[i] = noF(0, i) ? 1 : 0;
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const row = j * S;
    const prev = (j - 1) * S;
    fwd[row] = 0;
    for (let i = 1; i <= L; i++) {
      let v = line[i - 1] !== FILLED ? fwd[row + i - 1] : 0;
      const s = i - len;
      if (s >= 0 && noE(s, i)) {
        if (j === 1) {
          if (noF(0, s)) v += 1;
        } else if (s >= 1 && line[s - 1] !== FILLED) {
          v += fwd[prev + s - 1];
        }
      }
      fwd[row + i] = v > COUNT_CAP ? COUNT_CAP : v;
    }
  }
  const placements = fwd[k * S + L];
  if (placements === 0) return { feasible: false, forced, placements: 0 };

  // bwd[j][i]: ways to place blocks j..k-1 inside [i, L).
  for (let i = 0; i <= L; i++) bwd[k * S + i] = noF(i, L) ? 1 : 0;
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const row = j * S;
    const next = (j + 1) * S;
    bwd[row + L] = 0;
    for (let i = L - 1; i >= 0; i--) {
      let v = line[i] !== FILLED ? bwd[row + i + 1] : 0;
      const e = i + len;
      if (e <= L && noE(i, e)) {
        if (j === k - 1) {
          if (noF(e, L)) v += 1;
        } else if (e < L && line[e] !== FILLED) {
          v += bwd[next + e + 1];
        }
      }
      bwd[row + i] = v > COUNT_CAP ? COUNT_CAP : v;
    }
  }

  // canEmpty[c]: some j with the first j blocks before c and the rest after c.
  canEmpty.fill(0, 0, L);
  for (let c = 0; c < L; c++) {
    if (line[c] === FILLED) continue;
    for (let j = 0; j <= k; j++) {
      if (fwd[j * S + c] > 0 && bwd[j * S + c + 1] > 0) {
        canEmpty[c] = 1;
        break;
      }
    }
  }
  // fillMark: difference array over block placements that fit.
  fillMark.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    const next = (j + 1) * S;
    for (let s = 0; s + len <= L; s++) {
      if (!noE(s, s + len)) continue;
      const leftOk = j === 0 ? noF(0, s) : s >= 1 && line[s - 1] !== FILLED && fwd[j * S + s - 1] > 0;
      if (!leftOk) continue;
      const e = s + len;
      const rightOk = j === k - 1 ? noF(e, L) : e < L && line[e] !== FILLED && bwd[next + e + 1] > 0;
      if (!rightOk) continue;
      fillMark[s]++;
      fillMark[e]--;
    }
  }
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillMark[c];
    const f = run > 0;
    const e = canEmpty[c] === 1;
    if (!f && !e) return { feasible: false, forced, placements };
    forced[c] = f && e ? UNKNOWN : f ? FILLED : EMPTY;
  }
  return { feasible: true, forced, placements };
}

/**
 * Enumerate every placement of one line consistent with its known cells,
 * in deterministic (empty-cell-first) order. Each placement is an Int8Array
 * of FILLED/EMPTY of length L. Callers only use this on a line whose
 * placement count is small (see chooseBranch). `work` must hold the fwd/bwd
 * tables of a fresh analyzeLine call on the same line and clue.
 */
export function enumeratePlacements(line, clue, work, limit) {
  const L = line.length;
  const k = clue.length;
  const S = work.stride;
  const { fwd, bwd, preF, preE } = work;
  const noF = (a, b) => preF[b] - preF[a] === 0;
  const noE = (a, b) => preE[b] - preE[a] === 0;
  const out = [];
  const place = new Int8Array(L).fill(EMPTY);
  const rec = (j, pos) => {
    if (out.length >= limit) return;
    if (j === k) {
      if (noF(pos, L)) out.push(place.slice());
      return;
    }
    // Cell pos empty.
    if (pos < L && line[pos] !== FILLED && bwd[j * S + pos + 1] > 0) rec(j, pos + 1);
    if (out.length >= limit) return;
    // Block j starts at pos.
    const len = clue[j];
    const e = pos + len;
    if (e <= L && noE(pos, e)) {
      if (j === k - 1) {
        if (noF(e, L)) {
          for (let c = pos; c < e; c++) place[c] = FILLED;
          out.push(place.slice());
          for (let c = pos; c < e; c++) place[c] = EMPTY;
        }
      } else if (e < L && line[e] !== FILLED && bwd[(j + 1) * S + e + 1] > 0) {
        for (let c = pos; c < e; c++) place[c] = FILLED;
        rec(j + 1, e + 1);
        for (let c = pos; c < e; c++) place[c] = EMPTY;
      }
    }
  };
  // fwd is only used as a sanity guard here; bwd drives the pruning.
  void fwd;
  rec(0, 0);
  return out;
}

/** Build the reusable scratch context for one puzzle. */
export function makeCtx(puzzle) {
  const { width: W, height: H } = puzzle;
  const maxLen = Math.max(W, H);
  let maxBlocks = 0;
  for (const c of [...puzzle.rows, ...puzzle.cols]) maxBlocks = Math.max(maxBlocks, c.length);
  return {
    work: new LineWork(maxLen, Math.max(maxBlocks, 1)),
    bpWork: new BPWork(maxLen, Math.max(maxBlocks, 1)),
    rowBuf: new Int8Array(W),
    colBuf: new Int8Array(H),
    rowDirty: new Uint8Array(H),
    colDirty: new Uint8Array(W),
  };
}

/** Mark every row and column dirty (fresh grid: propagate everything once). */
export function seedAllDirty(puzzle, ctx) {
  ctx.rowDirty.fill(1);
  ctx.colDirty.fill(1);
}

/** Mark one cell's row and column dirty (that cell just changed). */
export function seedCellDirty(puzzle, ctx, cell) {
  ctx.rowDirty[(cell / puzzle.width) | 0] = 1;
  ctx.colDirty[cell % puzzle.width] = 1;
}

/**
 * Propagate exact line solving to a fixed point on `grid` (mutated).
 * Only lines flagged dirty in ctx are (re-)analysed; a line is flagged dirty
 * whenever one of its cells changes, so skipping clean lines is exact.
 * The caller MUST seed the dirty flags first (seedAllDirty for a fresh grid,
 * seedCellDirty for each cell changed since the last call).
 * Returns 'solved' | 'stuck' | 'contradiction'.
 */
export function propagate(puzzle, grid, ctx) {
  const { width: W, height: H, rows, cols } = puzzle;
  const { work, rowBuf, colBuf, rowDirty, colDirty } = ctx;
  for (let more = true; more; ) {
    more = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      let unknown = 0;
      for (let x = 0; x < W; x++) {
        rowBuf[x] = grid[y * W + x];
        if (rowBuf[x] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      const r = analyzeLine(rowBuf, rows[y], work);
      if (!r.feasible) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (r.forced[x] !== UNKNOWN && r.forced[x] !== rowBuf[x]) {
          grid[y * W + x] = r.forced[x];
          colDirty[x] = 1;
          more = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      let unknown = 0;
      for (let y = 0; y < H; y++) {
        colBuf[y] = grid[y * W + x];
        if (colBuf[y] === UNKNOWN) unknown++;
      }
      if (unknown === 0) continue;
      const r = analyzeLine(colBuf, cols[x], work);
      if (!r.feasible) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (r.forced[y] !== UNKNOWN && r.forced[y] !== colBuf[y]) {
          grid[y * W + x] = r.forced[y];
          rowDirty[y] = 1;
          more = true;
        }
      }
    }
  }
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return verifyPuzzle(puzzle, grid) ? 'solved' : 'contradiction';
}

/**
 * One probing trial: copy `grid`, set `cell` to `value`, propagate from that
 * cell only. Returns { grid: copy, status }. The copy is returned even when
 * the trial stalls: its settled cells are valid deductions under the trial's
 * assumption, so the caller may intersect two trials or adopt one wholesale.
 */
function trial(puzzle, grid, ctx, cell, value) {
  const g = grid.slice();
  g[cell] = value;
  seedCellDirty(puzzle, ctx, cell);
  const status = propagate(puzzle, g, ctx);
  return { grid: g, status };
}

/** Whether the deterministic work budget for this puzzle / set is exhausted. */
function budgetOut(ctx, state) {
  return ctx.work.calls > state.workLimit || ctx.work.calls + state.shared.used > state.shared.limit;
}

/**
 * Full probing ("fully probing" in the nonogram literature): line solving,
 * then every unknown cell tried both ways. A value that contradicts is ruled
 * out; the cells both trials agree on are settled. Repeats until a full pass
 * moves nothing. Returns 'solved' | 'stuck' | 'contradiction'. A trial that
 * solves the puzzle is adopted at once: any grid satisfying every clue
 * counts, so the first complete grid found ends the search.
 * The caller MUST have seeded the dirty flags (fresh grid: seedAllDirty).
 */
export function probe(puzzle, grid, ctx, state) {
  let r = propagate(puzzle, grid, ctx);
  if (r !== 'stuck') return r;
  if (budgetOut(ctx, state)) {
    state.aborted = true;
    return 'stuck';
  }
  for (let moved = true; moved; ) {
    moved = false;
    for (let cell = 0; cell < grid.length; cell++) {
      if (grid[cell] !== UNKNOWN) continue;
      if (budgetOut(ctx, state)) {
        state.aborted = true;
        return 'stuck';
      }
      const a = trial(puzzle, grid, ctx, cell, FILLED);
      if (a.status === 'solved') {
        grid.set(a.grid);
        return 'solved';
      }
      const b = trial(puzzle, grid, ctx, cell, EMPTY);
      if (b.status === 'solved') {
        grid.set(b.grid);
        return 'solved';
      }
      if (a.status === 'contradiction' && b.status === 'contradiction') return 'contradiction';
      if (a.status === 'contradiction') {
        // FILLED is impossible: the EMPTY trial's deductions all hold.
        grid.set(b.grid);
        moved = true;
        continue;
      }
      if (b.status === 'contradiction') {
        grid.set(a.grid);
        moved = true;
        continue;
      }
      // Both trials stall: settle the cells they agree on, then propagate.
      let changed = false;
      for (let i = 0; i < grid.length; i++) {
        if (grid[i] === UNKNOWN && a.grid[i] !== UNKNOWN && a.grid[i] === b.grid[i]) {
          grid[i] = a.grid[i];
          seedCellDirty(puzzle, ctx, i);
          changed = true;
        }
      }
      if (changed) {
        moved = true;
        r = propagate(puzzle, grid, ctx);
        if (r !== 'stuck') return r;
      }
    }
  }
  return 'stuck';
}

/** First unknown cell of the line (row or column) with the fewest unknowns. */
function firstUnknownCell(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  let best = -1;
  let bestCount = Infinity;
  for (let y = 0; y < H; y++) {
    let n = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  for (let x = 0; x < W; x++) {
    let n = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        n++;
        if (first < 0) first = y * W + x;
      }
    }
    if (n > 0 && n < bestCount) {
      bestCount = n;
      best = first;
    }
  }
  return best;
}

/**
 * Pick the branching line: the row or column with the fewest consistent
 * placements (> 1). Returns { isRow, index, placements } or null when every
 * line has too many placements to enumerate (caller falls back to one cell).
 */
function chooseBranch(puzzle, grid, ctx) {
  const { width: W, height: H, rows, cols } = puzzle;
  const { work, rowBuf, colBuf } = ctx;
  let best = null;
  const consider = (isRow, index, buf, clue) => {
    let unknown = 0;
    for (let i = 0; i < buf.length; i++) if (buf[i] === UNKNOWN) unknown++;
    if (unknown === 0) return;
    const r = analyzeLine(buf, clue, work);
    if (!r.feasible) return; // propagation would have caught this; ignore here
    if (r.placements <= 1) return; // fully forced: propagation settles it
    if (best === null || r.placements < best.count) {
      best = { isRow, index, count: r.placements };
    }
  };
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) rowBuf[x] = grid[y * W + x];
    consider(true, y, rowBuf.subarray(0, W), rows[y]);
  }
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) colBuf[y] = grid[y * W + x];
    consider(false, x, colBuf.subarray(0, H), cols[x]);
  }
  if (best === null || best.count > ENUM_LIMIT) return null;
  // Re-analyse the chosen line so enumeratePlacements sees fresh fwd/bwd.
  let line;
  let clue;
  if (best.isRow) {
    for (let x = 0; x < W; x++) rowBuf[x] = grid[best.index * W + x];
    line = rowBuf.subarray(0, W);
    clue = rows[best.index];
  } else {
    for (let y = 0; y < H; y++) colBuf[y] = grid[y * W + best.index];
    line = colBuf.subarray(0, H);
    clue = cols[best.index];
  }
  const r = analyzeLine(line, clue, work);
  if (!r.feasible || r.placements > ENUM_LIMIT) return null;
  const placements = enumeratePlacements(line, clue, work, ENUM_LIMIT + 1);
  if (placements.length === 0 || placements.length > ENUM_LIMIT) return null;
  return { isRow: best.isRow, index: best.index, placements };
}

function applyPlacement(grid, puzzle, branch, placement) {
  const { width: W } = puzzle;
  if (branch.isRow) {
    for (let x = 0; x < W; x++) grid[branch.index * W + x] = placement[x];
  } else {
    for (let y = 0; y < puzzle.height; y++) grid[y * W + branch.index] = placement[y];
  }
}

/**
 * Depth-first search. Each node settles (full probing, or plain propagation
 * when opts.probing is off), then branches on the line with the fewest
 * placements (or one cell as a fallback). Returns a solved grid, or null.
 * `state` counts nodes; when a budget runs out state.aborted is set and the
 * search unwinds at once (deterministic: the same input always aborts at
 * the same work count).
 */
function dfs(puzzle, grid, ctx, state) {
  state.nodes++;
  if (state.nodes > state.nodeLimit || budgetOut(ctx, state)) {
    state.aborted = true;
    return null;
  }
  const status = state.probing ? probe(puzzle, grid, ctx, state) : propagate(puzzle, grid, ctx);
  if (status === 'solved') return grid;
  if (status === 'contradiction' || state.aborted) return null;
  if (state.branchMode === 'line') {
    const branch = chooseBranch(puzzle, grid, ctx);
    if (branch !== null) {
      for (const placement of branch.placements) {
        const g2 = grid.slice();
        applyPlacement(g2, puzzle, branch, placement);
        // Seed the perpendicular lines of the cells the placement changed.
        if (branch.isRow) {
          for (let x = 0; x < puzzle.width; x++) {
            if (g2[branch.index * puzzle.width + x] !== grid[branch.index * puzzle.width + x]) {
              seedCellDirty(puzzle, ctx, branch.index * puzzle.width + x);
            }
          }
        } else {
          for (let y = 0; y < puzzle.height; y++) {
            if (g2[y * puzzle.width + branch.index] !== grid[y * puzzle.width + branch.index]) {
              seedCellDirty(puzzle, ctx, y * puzzle.width + branch.index);
            }
          }
        }
        const r = dfs(puzzle, g2, ctx, state);
        if (r !== null) return r;
        if (state.aborted) return null;
      }
      return null;
    }
  }
  const cell = firstUnknownCell(puzzle, grid);
  if (cell < 0) return null;
  for (const v of state.valueOrder) {
    const g2 = grid.slice();
    g2[cell] = v;
    seedCellDirty(puzzle, ctx, cell);
    const r = dfs(puzzle, g2, ctx, state);
    if (r !== null) return r;
    if (state.aborted) return null;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Loopy belief propagation (BP) over the row/column factor graph.
//
// Each cell carries two messages: msgR (what its row believes) and msgC
// (what its column believes). One BP sweep is a row pass followed by a
// column pass; in each pass a weighted exact DP over the line computes, per
// cell, the probability of being filled under the perpendicular messages,
// corrected to exclude the cell's own incoming weight (so a message never
// feeds back into itself). Messages are damped (alpha) and clamped to
// [0.005, 0.995] so the weighted DP never underflows. The combined belief
// is normalize(msgR * msgC).
//
// The weighted DP is verified against brute-force weighted enumeration
// (see test/wdifftest.mjs in the entry folder): 5,000/5,000 random lines
// match, including the two edge cases that caught real bugs (a backward
// recurrence that must run downward, and a difference-array prefix that can
// go tiny-negative from rounding).
// ---------------------------------------------------------------------------

const BP_EPS = 0.005;
const BP_ALPHA = 0.5;

/** Scratch buffers for one weighted line analysis (float64). */
class BPWork {
  constructor(maxLen = 70, maxBlocks = 35) {
    this.stride = maxLen + 1;
    this.fwd = new Float64Array((maxBlocks + 1) * this.stride);
    this.bwd = new Float64Array((maxBlocks + 1) * this.stride);
    this.preF = new Int32Array(maxLen + 1);
    this.preE = new Int32Array(maxLen + 1);
    this.w0 = new Float64Array(maxLen);
    this.w1e = new Float64Array(maxLen);
    this.preP = new Float64Array(maxLen + 1);
    this.fillW = new Float64Array(maxLen + 1);
    this.marg = new Float64Array(maxLen);
  }
}

/**
 * Weighted line marginals. Same forward/backward DP as analyzeLine, but
 * each placement is weighted by the product of per-cell weights
 * (w1[c] when filled, 1 - w1[c] when empty) and the returned value is the
 * BP message: for an unknown cell, A/(A+B) where A is the filled weight
 * with the cell's own weight divided out and B the empty weight likewise.
 * Known cells return 0 or 1. Returns null when the line is infeasible.
 * `work` is a reusable BPWork scratch.
 */
export function weightedLineMarginals(line, clue, w1, work) {
  const L = line.length;
  const k = clue.length;
  const S = work.stride;
  const { fwd, bwd, preF, preE, w0, w1e, preP, fillW } = work;
  preF[0] = 0;
  preE[0] = 0;
  for (let i = 0; i < L; i++) {
    preF[i + 1] = preF[i] + (line[i] === FILLED ? 1 : 0);
    preE[i + 1] = preE[i] + (line[i] === EMPTY ? 1 : 0);
    w0[i] = line[i] === FILLED ? 0 : line[i] === EMPTY ? 1 : 1 - w1[i];
    w1e[i] = line[i] === FILLED ? 1 : line[i] === EMPTY ? 0 : w1[i];
  }
  const noF = (a, b) => preF[b] - preF[a] === 0;
  const noE = (a, b) => preE[b] - preE[a] === 0;
  preP[0] = 1;
  for (let i = 0; i < L; i++) preP[i + 1] = preP[i] * (line[i] === EMPTY ? 1 : w1e[i]);
  for (let i = 0; i <= L; i++) fwd[i] = i === 0 ? 1 : fwd[i - 1] * w0[i - 1];
  for (let j = 1; j <= k; j++) {
    const len = clue[j - 1];
    const row = j * S;
    const prev = (j - 1) * S;
    fwd[row] = 0;
    for (let i = 1; i <= L; i++) {
      let v = fwd[row + i - 1] * w0[i - 1];
      const s = i - len;
      if (s >= 0 && noE(s, i)) {
        const block = preP[i] / preP[s];
        if (j === 1) {
          if (noF(0, s)) v += fwd[s] * block;
        } else if (s >= 1 && w0[s - 1] !== 0) {
          v += fwd[prev + s - 1] * w0[s - 1] * block;
        }
      }
      fwd[row + i] = v;
    }
  }
  const total = fwd[k * S + L];
  if (!(total > 0)) return null;
  for (let i = L; i >= 0; i--) bwd[k * S + i] = i === L ? 1 : bwd[k * S + i + 1] * w0[i];
  for (let j = k - 1; j >= 0; j--) {
    const len = clue[j];
    const row = j * S;
    const next = (j + 1) * S;
    bwd[row + L] = 0;
    for (let i = L - 1; i >= 0; i--) {
      let v = bwd[row + i + 1] * w0[i];
      const e = i + len;
      if (e <= L && noE(i, e)) {
        const block = preP[e] / preP[i];
        if (j === k - 1) {
          if (noF(e, L)) v += bwd[k * S + e] * block;
        } else if (e < L) {
          v += bwd[next + e + 1] * w0[e] * block;
        }
      }
      bwd[row + i] = v;
    }
  }
  fillW.fill(0, 0, L + 1);
  for (let j = 0; j < k; j++) {
    const len = clue[j];
    const next = (j + 1) * S;
    for (let s = 0; s + len <= L; s++) {
      if (!noE(s, s + len)) continue;
      const e = s + len;
      const block = preP[e] / preP[s];
      let left;
      if (j === 0) {
        if (!noF(0, s)) continue;
        left = fwd[s];
      } else {
        if (s < 1 || w0[s - 1] === 0) continue;
        left = fwd[j * S + s - 1] * w0[s - 1];
      }
      if (left === 0) continue;
      let right;
      if (j === k - 1) {
        if (!noF(e, L)) continue;
        right = bwd[k * S + e];
      } else {
        if (e >= L || w0[e] === 0) continue;
        right = bwd[next + e + 1] * w0[e];
      }
      if (right === 0) continue;
      const wgt = left * block * right;
      fillW[s] += wgt;
      fillW[e] -= wgt;
    }
  }
  const out = work.marg;
  let run = 0;
  for (let c = 0; c < L; c++) {
    run += fillW[c];
    if (line[c] !== UNKNOWN) {
      out[c] = line[c] === FILLED ? 1 : 0;
      continue;
    }
    let wEmpty = 0;
    for (let j = 0; j <= k; j++) wEmpty += fwd[j * S + c] * bwd[j * S + c + 1];
    wEmpty *= w0[c];
    const wFilled = Math.max(0, run); // difference-array prefix can be tiny-negative from rounding
    const m = w1[c];
    const A = wFilled / m;
    const B = wEmpty / (1 - m);
    let msg = A + B > 0 ? A / (A + B) : 0.5;
    if (Number.isNaN(msg)) msg = 0.5;
    else if (msg < 0) msg = 0;
    else if (msg > 1) msg = 1;
    out[c] = msg;
  }
  return out;
}

/**
 * Run loopy BP on `grid` (only unknown cells get messages). Returns
 * { belief, iters, maxChange, msgR, msgC }. `opts.init` warm-starts from a
 * parent's messages. Deterministic: fixed iteration order, fixed damping,
 * fixed tolerance. Each weighted line analysis is charged 2 work units to
 * the shared budget (float DP costs roughly twice the integer one).
 */
export function beliefPropagation(puzzle, grid, ctx, opts = {}) {
  const { width: W, height: H, rows, cols } = puzzle;
  const { maxIter = 100, alpha = BP_ALPHA, tol = BP_TOL, init = null } = opts;
  const w = ctx.bpWork;
  const lineBuf = new Float64Array(Math.max(W, H));
  const w1 = new Float64Array(Math.max(W, H));
  const clamp = (v) => (v < BP_EPS ? BP_EPS : v > 1 - BP_EPS ? 1 - BP_EPS : v);
  let msgR = init && init.msgR ? init.msgR.slice() : new Float64Array(W * H).fill(0.5);
  let msgC = init && init.msgC ? init.msgC.slice() : new Float64Array(W * H).fill(0.5);
  const belief = new Float64Array(W * H);
  let iters = 0;
  let maxChange = Infinity;
  for (let it = 0; it < maxIter && maxChange > tol; it++) {
    maxChange = 0;
    iters++;
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        lineBuf[x] = grid[y * W + x];
        w1[x] = clamp(msgC[y * W + x]);
      }
      const marg = weightedLineMarginals(lineBuf.subarray(0, W), rows[y], w1.subarray(0, W), w);
      ctx.work.calls += 2;
      if (marg === null) return { belief, iters, maxChange: Infinity, msgR, msgC, infeasible: true };
      for (let x = 0; x < W; x++) {
        const c = y * W + x;
        if (grid[c] !== UNKNOWN) continue;
        const nv = msgR[c] + alpha * (marg[x] - msgR[c]);
        const d = Math.abs(nv - msgR[c]);
        if (d > maxChange) maxChange = d;
        msgR[c] = nv;
      }
    }
    for (let x = 0; x < W; x++) {
      for (let y = 0; y < H; y++) {
        lineBuf[y] = grid[y * W + x];
        w1[y] = clamp(msgR[y * W + x]);
      }
      const marg = weightedLineMarginals(lineBuf.subarray(0, H), cols[x], w1.subarray(0, H), w);
      ctx.work.calls += 2;
      if (marg === null) return { belief, iters, maxChange: Infinity, msgR, msgC, infeasible: true };
      for (let y = 0; y < H; y++) {
        const c = y * W + x;
        if (grid[c] !== UNKNOWN) continue;
        const nv = msgC[c] + alpha * (marg[y] - msgC[c]);
        const d = Math.abs(nv - msgC[c]);
        if (d > maxChange) maxChange = d;
        msgC[c] = nv;
      }
    }
  }
  for (let i = 0; i < W * H; i++) {
    const r = msgR[i];
    const c = msgC[i];
    const d = r * c + (1 - r) * (1 - c);
    belief[i] = d > 0 ? (r * c) / d : 0.5;
  }
  return { belief, iters, maxChange, msgR, msgC };
}

/**
 * BP-guided DFS. The grid passed in is already propagated by the caller.
 * BP runs once at the root (state.frozen); deeper nodes reuse the frozen
 * root belief for branching order, so a node costs only the incremental
 * propagation of the branched cell's row and column. Branches on the most
 * certain unknown cell, likelier value first. Returns a solved grid or
 * null; sets state.aborted when a budget runs out.
 */
function guidedDfs(puzzle, grid, ctx, state, bpState) {
  state.nodes++;
  if (state.nodes > state.nodeLimit || budgetOut(ctx, state)) {
    state.aborted = true;
    return null;
  }
  let unknown = -1;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) { unknown = i; break; }
  if (unknown === -1) return verifyPuzzle(puzzle, grid) ? grid : null;
  let bp;
  if (state.frozen && state.nodes > 1) {
    bp = { belief: bpState.belief };
  } else {
    bp = beliefPropagation(puzzle, grid, ctx, {
      maxIter: state.nodes === 1 ? BP_ROOT_ITERS : 8,
      tol: BP_TOL,
      init: bpState.msgR ? bpState : null,
    });
    if (bp.infeasible) return null;
    bpState.msgR = bp.msgR;
    bpState.msgC = bp.msgC;
    bpState.belief = bp.belief;
  }
  let best = -1;
  let bestConf = -1;
  for (let i = 0; i < grid.length; i++) {
    if (grid[i] !== UNKNOWN) continue;
    const conf = Math.abs(bp.belief[i] - 0.5);
    if (conf > bestConf) { bestConf = conf; best = i; }
  }
  if (best < 0) return null;
  const likely = bp.belief[best] >= 0.5 ? FILLED : EMPTY;
  for (const vv of [likely, 3 - likely]) {
    const g2 = grid.slice();
    g2[best] = vv;
    ctx.rowDirty.fill(0);
    ctx.colDirty.fill(0);
    seedCellDirty(puzzle, ctx, best);
    const st = propagate(puzzle, g2, ctx);
    if (st === 'contradiction') continue;
    if (st === 'solved') return g2;
    const childState = {
      msgR: bpState.msgR ? bpState.msgR.slice() : undefined,
      msgC: bpState.msgC ? bpState.msgC.slice() : undefined,
      belief: bpState.belief,
    };
    const r = guidedDfs(puzzle, g2, ctx, state, childState);
    if (r !== null) return r;
    if (state.aborted) return null;
  }
  return null;
}

/**
 * Solve one puzzle. Returns { grid, solved, nodes, aborted, work }.
 * A puzzle that cannot be finished inside the budgets still yields a
 * well-formed grid (unknowns written empty), so the answer file is always
 * in the stated format.
 */
export function solvePuzzle(puzzle, opts = {}) {
  const { width: W, height: H } = puzzle;
  const ctx = makeCtx(puzzle);
  const shared = opts.shared ?? { used: 0, limit: Infinity };
  const state = {
    nodes: 0,
    nodeLimit: BP_NODE_LIMIT,
    workLimit: opts.workLimit ?? WORK_LIMIT,
    shared,
    aborted: false,
    probing: true,
    branchMode: 'line',
    valueOrder: [FILLED, EMPTY],
    frozen: true,
  };
  let totalNodes = 0; // nodes spent across all phases (reported, not a limit)
  const bestEffort = () => {
    const g2 = new Int8Array(W * H);
    seedAllDirty(puzzle, ctx);
    propagate(puzzle, g2, ctx);
    for (let i = 0; i < g2.length; i++) if (g2[i] === UNKNOWN) g2[i] = EMPTY;
    return { grid: g2, solved: false, nodes: totalNodes, aborted: state.aborted, work: ctx.work.calls };
  };
  // Phase 0: exact propagation alone.
  const grid = new Int8Array(W * H);
  seedAllDirty(puzzle, ctx);
  let st = propagate(puzzle, grid, ctx);
  if (st === 'solved') return { grid, solved: true, nodes: 0, aborted: false, work: ctx.work.calls };
  if (st === 'contradiction') return bestEffort();
  // Phase 1: BP-guided frozen DFS.
  state.nodes = 0;
  state.nodeLimit = opts.nodeLimit ?? BP_NODE_LIMIT;
  state.aborted = false;
  let solved = guidedDfs(puzzle, grid, ctx, state, {});
  totalNodes += state.nodes;
  if (solved !== null) return { grid: solved, solved: true, nodes: totalNodes, aborted: false, work: ctx.work.calls };
  // Phase 2: retry the BP-guided search with a larger node budget (fresh
  // root belief), when the shared budget still has room.
  if (!budgetOut(ctx, state)) {
    state.nodes = 0;
    state.nodeLimit = BP_NODE_LIMIT_HARD;
    state.aborted = false;
    const grid2 = new Int8Array(W * H);
    seedAllDirty(puzzle, ctx);
    if (propagate(puzzle, grid2, ctx) === 'stuck') {
      solved = guidedDfs(puzzle, grid2, ctx, state, {});
      totalNodes += state.nodes;
      if (solved !== null) return { grid: solved, solved: true, nodes: totalNodes, aborted: false, work: ctx.work.calls };
    }
  }
  // Phase 3: the exact line-placement search (no probing, small budget) as
  // a safety net for puzzles where the BP belief misleads the cell search.
  if (!budgetOut(ctx, state)) {
    state.nodes = 0;
    state.nodeLimit = 200;
    state.aborted = false;
    state.probing = false;
    const grid3 = new Int8Array(W * H);
    seedAllDirty(puzzle, ctx);
    solved = dfs(puzzle, grid3, ctx, state);
    totalNodes += state.nodes;
    if (solved !== null) return { grid: solved, solved: true, nodes: totalNodes, aborted: false, work: ctx.work.calls };
  }
  return bestEffort();
}

/** Render a grid as solution.txt text. */
export function gridText(puzzle, grid) {
  const { width: W, height: H } = puzzle;
  const lines = [];
  for (let y = 0; y < H; y++) {
    let s = '';
    for (let x = 0; x < W; x++) s += grid[y * W + x] === FILLED ? '#' : '.';
    lines.push(s);
  }
  return lines.join('\n') + '\n';
}

function main() {
  const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
  const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
  // One deterministic work budget shared by the whole set, so a harder set
  // can never push the run past the wall by work alone. Puzzles are solved
  // smallest-first: small puzzles are cheap and almost always solvable, so
  // the budget is spent on answers first and only the leftover goes to the
  // big, possibly hopeless ones.
  const shared = { used: 0, limit: SHARED_WORK_LIMIT };
  const ids = readdirSync(I).sort();
  const puzzles = ids.map((id) => ({ id, puzzle: parsePuzzle(readFileSync(join(I, id, 'puzzle.txt'), 'utf8')) }));
  puzzles.sort((a, b) => a.puzzle.width * a.puzzle.height - b.puzzle.width * b.puzzle.height || (a.id < b.id ? -1 : 1));
  for (const { id, puzzle } of puzzles) {
    const { grid, work } = solvePuzzle(puzzle, { shared });
    shared.used += work;
    mkdirSync(join(O, id), { recursive: true });
    writeFileSync(join(O, id, 'solution.txt'), gridText(puzzle, grid));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
