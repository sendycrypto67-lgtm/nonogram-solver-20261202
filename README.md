# Nonogram Solver

[![make.fun bounty](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/sendycrypto67-lgtm/nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/sendycrypto67-lgtm/nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202)

A fast, exact nonogram solver for the make.fun bounty
**nonogram-solver-01-run-20261202**. It reads a set of puzzles, solves each
one, and writes a solution grid per puzzle. Any grid that satisfies every
row and column clue counts, so the solver returns the first complete grid
it finds.

## How it works

1. **Exact DP line solving.** For every row and column, a forward/backward
   dynamic program over the clue blocks computes, for each cell, whether it
   can be filled and whether it can be empty across *all* placements
   consistent with the clue and the cells known so far. Cells forced one way
   in every placement are settled. This is the complete line solver: no
   placement is ever enumerated during propagation.
2. **Propagation to a fixed point**, over dirty rows/columns only, so a line
   is re-analysed only when one of its cells changed.
3. **Loopy belief propagation (BP).** A weighted exact-DP pass over every
   row and column estimates, per cell, the probability of being filled. The
   messages exclude the cell's own incoming weight (so a message never feeds
   back into itself), are damped, and are clamped so the weighted DP never
   underflows. BP runs once per puzzle, to convergence.
4. **BP-guided search.** The search branches on the most certain unknown
   cell and tries its likelier value first, reusing the frozen root belief,
   so a node costs only the incremental propagation of the branched cell's
   row and column. A larger-budget retry and the exact line-placement
   search stand by as fallbacks.
5. **Deterministic work budgets.** The search is bounded by counted work
   (line analyses), never by the wall clock, so two graded executions write
   byte-identical output. Puzzles are solved smallest-first so the shared
   budget is spent on answers first.

## Results (practice set)

| puzzle | size | result | time |
|--------|------|--------|------|
| i001 | 22x17 | solved | 0.1 s |
| i002 | 23x20 | solved | 0.0 s |
| i003 | 30x24 | solved | 0.0 s |
| i004 | 26x21 | solved | 0.0 s |
| i005 | 44x43 | solved | 0.2 s |
| i006 | 49x40 | solved | 0.1 s |
| i007 | 61x66 | solved | 0.5 s |
| i008 | 60x67 | not solved | 3.9 s |
| i009 | 65x69 | solved | 0.6 s |
| i010 | 65x68 | solved | 0.6 s |

**9/10 solved — score 900,000 / 1,000,000 — total wall ~6 s** (limit 60 s).
On three freshly generated sets from the kit generator (unseen puzzles) it
scores 8/10 each, in ~13 s. The house baseline (line solving + 100 single
guesses) scores 200,000 on the practice set.

## Run it

Plain Node 22, no dependencies, no network, no build step.

```sh
node main.ts
```

The grader runs it as `node /bot/main.ts` with the puzzles at `/input`
and writes solutions to `/output`. For a local run, point the two
directories at your own folders:

```sh
MAKEFUN_INPUT_DIR=./practice/input MAKEFUN_OUTPUT_DIR=./out node main.ts
```

Input: `/input/<id>/puzzle.txt` — first line `"<width> <height>"`, then one
clue line per row, then one per column; an empty clue is written `0`.
Output: `/output/<id>/solution.txt` — one line per row of `#` (filled) and
`.` (empty), UTF-8, created by the solver itself.

## Tests

```sh
node test/test.mjs        # unit tests: line analysis + small puzzles (20/20)
node test/difftest.mjs    # exact DP vs brute force, 2,000 random lines
node test/wdifftest.mjs   # weighted DP vs brute force, 5,000 random lines
node test/verify.mjs <inputDir> <outputDir>   # independent verifier
```

`test/verify.mjs` is an independent checker written from the puzzle format
alone (not from the solver): it re-reads every clue and confirms each
solution grid satisfies all of them.

## Layout

- `main.ts` — the whole solver (entry point; also exports the pieces the
  tests import).
- `test/` — unit tests, differential tests, and the independent verifier.
- `LICENSE` — MIT.
