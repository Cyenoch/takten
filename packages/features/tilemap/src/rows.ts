import { EMPTY, formatCell, parseCell } from "./cell";

const MAX_REMEMBERED = 4096;
const remembered = new Map<string, number>();

/** Maps repeat few tiles many times, so reading one is a lookup. */
function cellOf(token: string): number {
  let cell = remembered.get(token);
  if (cell === undefined) {
    cell = parseCell(token);
    if (remembered.size >= MAX_REMEMBERED) remembered.clear();
    remembered.set(token, cell);
  }
  return cell;
}

/** A row of cells as text: tiles separated by spaces, `12*` before one that repeats, no empty cells at the end. */
export function formatRow(cells: ArrayLike<number>, from = 0, count = cells.length): string {
  let end = from + count;
  while (end > from && cells[end - 1] === EMPTY) end--;
  return formatCells(cells, from, end);
}

/** The same with the empty cells at the end. */
export function formatCells(cells: ArrayLike<number>, from = 0, end = cells.length): string {
  const tokens: string[] = [];
  for (let i = from; i < end;) {
    const cell = cells[i] as number;
    let run = 1;
    while (i + run < end && cells[i + run] === cell) run++;
    tokens.push(run === 1 ? formatCell(cell) : `${run}*${formatCell(cell)}`);
    i += run;
  }
  return tokens.join(" ");
}

/** Writes the cells of a row to `out` and returns how many there were. */
export function parseRow(
  text: string,
  out: { [index: number]: number },
  from: number,
  max: number,
): number {
  let count = 0;
  for (let at = 0; at < text.length;) {
    let end = text.indexOf(" ", at);
    if (end < 0) end = text.length;
    const star = text.indexOf("*", at);
    const hasRun = star >= 0 && star < end;
    const run = hasRun ? Number(text.slice(at, star)) : 1;
    if (!Number.isInteger(run) || run < 1) {
      throw new Error(`expected a tile or a run like "12*1:4,2", got "${text.slice(at, end)}"`);
    }
    if (count + run > max) throw new Error(`the row has more than ${max} cells`);
    const cell = cellOf(text.slice(hasRun ? star + 1 : at, end));
    for (let i = 0; i < run; i++) out[from + count + i] = cell;
    count += run;
    at = end + 1;
  }
  return count;
}
