// Independent verifier for nonogram solutions (written from the puzzle format,
// not from the kit checker): checks every row/column clue of puzzle.txt against
// solution.txt. Usage: node verify.mjs <inputDir> <outputDir>
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(/\s+/).map(Number));
  return {
    width, height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

export function clueOf(cells) {
  const out = [];
  let run = 0;
  for (const c of cells) {
    if (c) run++;
    else if (run > 0) { out.push(run); run = 0; }
  }
  if (run > 0) out.push(run);
  return out;
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

export function checkSolution(puzzle, text) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (lines.length !== puzzle.height) return { ok: false, detail: `rows ${lines.length} != ${puzzle.height}` };
  const grid = [];
  for (let y = 0; y < puzzle.height; y++) {
    if (!new RegExp(`^[#.]{${puzzle.width}}$`).test(lines[y] || '')) return { ok: false, detail: `row ${y + 1} bad format` };
    grid.push([...lines[y]].map((c) => c === '#'));
  }
  let badRows = 0, badCols = 0;
  for (let y = 0; y < puzzle.height; y++) if (!same(clueOf(grid[y]), puzzle.rows[y])) badRows++;
  for (let x = 0; x < puzzle.width; x++) if (!same(clueOf(grid.map((r) => r[x])), puzzle.cols[x])) badCols++;
  return badRows === 0 && badCols === 0
    ? { ok: true, detail: 'every clue satisfied' }
    : { ok: false, detail: `${badRows} rows, ${badCols} cols break clues` };
}

import { pathToFileURL } from 'node:url';
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [inputDir, outputDir] = process.argv.slice(2);
  if (!inputDir || !outputDir) { console.error('usage: node verify.mjs <inputDir> <outputDir>'); process.exit(2); }
  let solved = 0, total = 0;
  for (const id of readdirSync(inputDir).sort()) {
    total++;
    const puzzle = parsePuzzle(readFileSync(join(inputDir, id, 'puzzle.txt'), 'utf8'));
    let res;
    try { res = checkSolution(puzzle, readFileSync(join(outputDir, id, 'solution.txt'), 'utf8')); }
    catch (e) { res = { ok: false, detail: 'missing/unreadable: ' + e.message }; }
    if (res.ok) solved++;
    console.log(`${id} ${puzzle.width}x${puzzle.height}: ${res.ok ? 'SOLVED' : 'FAIL'} (${res.detail})`);
  }
  console.log(`\n${solved}/${total} solved — score ${solved * 100000} / 1000000`);
}
