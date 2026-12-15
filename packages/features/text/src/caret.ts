import type { TextGlyph, TextLayout, TextLine } from "./contract";
import { hostSegmenter, isNewline, splitCursorUnits } from "./characters";
import { lastIndexWhere } from "./lastIndex";

/**
 * A place for the text cursor. Where directions mix and where lines wrap, one offset has two places: `next` is at the
 * character after it, `previous` at the character before it.
 */
export interface TextPosition {
  readonly index: number;
  readonly side?: "next" | "previous";
}

export interface Caret {
  readonly x: number;
  /** Top of the line. */
  readonly y: number;
  readonly height: number;
  readonly line: number;
}

export interface TextRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One step of the text cursor on a line. */
interface Cell {
  readonly left: number;
  readonly right: number;
  readonly start: number;
  readonly end: number;
  readonly rtl: boolean;
}

/** An edge of a cell. */
interface Stop extends Required<TextPosition> {
  readonly x: number;
}

/** Width drawn for a selected line break, as a part of the line height. */
const NEWLINE_WIDTH = 0.25;

const glyphsOf = (layout: TextLayout, line: TextLine): readonly TextGlyph[] =>
  layout.glyphs.slice(line.firstGlyph, line.endGlyph).filter((g) => !g.mark);

/** In reading order; a joined word has one per letter. */
const cellsOf = (layout: TextLayout, line: TextLine): Cell[] =>
  glyphsOf(layout, line).flatMap((g) => {
    const borders = [{ offset: 0, x: 0 }, ...(g.stops ?? []), { offset: g.length, x: g.advance }];
    return borders.slice(1).map((to, i): Cell => {
      const from = borders[i] as typeof to;
      const [near, far] = g.rtl ? [g.advance - to.x, g.advance - from.x] : [from.x, to.x];
      return {
        left: g.x + near,
        right: g.x + far,
        start: g.start + from.offset,
        end: g.start + to.offset,
        rtl: g.rtl,
      };
    });
  });

const startOf = ({ left, right, start, rtl }: Cell): Stop => ({
  x: rtl ? right : left,
  index: start,
  side: "next",
});
const endOf = ({ left, right, end, rtl }: Cell): Stop => ({
  x: rtl ? left : right,
  index: end,
  side: "previous",
});

/** Every place on a line in reading order; two per border between characters. */
function stopsOf(layout: TextLayout, line: TextLine): Stop[] {
  const stops = cellsOf(layout, line).flatMap((cell) => [startOf(cell), endOf(cell)]);
  return stops.length > 0 ? stops : [{ x: line.x, index: line.start, side: "next" }];
}

/** The line that shows a position. There always is one, and the first starts at 0. */
function lineOf(layout: TextLayout, { index, side = "next" }: TextPosition): number {
  const at = Math.max(
    0,
    lastIndexWhere(layout.lines, (line) => line.start <= index),
  );
  const before = layout.lines[at - 1];
  return side === "previous" && before && layout.lines[at]?.start === index && before.end === index
    ? at - 1
    : at;
}

/** Where the text cursor stands at a position. */
export function caretAt(layout: TextLayout, position: number | TextPosition): Caret {
  const wanted = typeof position === "number" ? { index: position } : position;
  const { index, side = "next" } = wanted;
  const at = lineOf(layout, wanted);
  const line = layout.lines[at] as TextLine;
  const stops = stopsOf(layout, line);
  const stop =
    stops.find((s) => s.index === index && s.side === side) ??
    stops.find((s) => s.index === index) ??
    stops.find((s) => s.index > index) ??
    (stops.at(-1) as Stop);
  return { x: stop.x, y: line.y, height: line.height, line: at };
}

/** The line nearest to a point; in a table the one in the same cell. */
function lineNear(layout: TextLayout, x: number, y: number): TextLine {
  const away = (from: number, size: number, at: number) =>
    Math.max(from - at, 0, at - (from + size));
  let best = layout.lines[0] as TextLine;
  let bestDistance = Number.POSITIVE_INFINITY;
  for (const line of layout.lines) {
    const distance = away(line.y, line.height, y) * 1e6 + away(line.boxX, line.boxWidth, x);
    if (distance < bestDistance) {
      best = line;
      bestDistance = distance;
    }
  }
  return best;
}

/** The position a click at a point puts the text cursor at. */
export function positionAt(layout: TextLayout, x: number, y: number): Required<TextPosition> {
  const stops = stopsOf(layout, lineNear(layout, x, y));
  // At a border both sides are equally near; the one of the character under the point is right.
  let best = stops[0] as Stop;
  for (const stop of stops) if (Math.abs(stop.x - x) < Math.abs(best.x - x)) best = stop;
  return { index: best.index, side: best.side };
}

/** The UTF-16 offset a click at a point puts the text cursor at. */
export const indexAt = (layout: TextLayout, x: number, y: number): number =>
  positionAt(layout, x, y).index;

/**
 * The areas to highlight for the characters from `start` to `end` (in either order), line by line.
 * One line gives several where directions mix.
 */
export function selectionRects(layout: TextLayout, start: number, end: number): TextRect[] {
  const from = Math.min(start, end);
  const to = Math.max(start, end);
  if (from === to) return [];
  return layout.lines.flatMap((line) => {
    const spans: { left: number; right: number }[] = [];
    let open: { left: number; right: number } | undefined;
    for (const cell of cellsOf(layout, line).sort((a, b) => a.left - b.left)) {
      if (cell.start >= to || cell.end <= from) open = undefined;
      else if (open) open.right = Math.max(open.right, cell.right);
      else {
        open = { left: cell.left, right: cell.right };
        spans.push(open);
      }
    }
    if (from <= line.end && to > line.end && isNewline(layout.text.charAt(line.end))) {
      // A selected line break shows as a short stub where its line ends.
      const stub = line.height * NEWLINE_WIDTH;
      const left = line.rtl ? line.x - stub : line.x + line.width;
      const right = left + stub;
      const next = spans.find((s) => (line.rtl ? s.left <= right : s.right >= left));
      if (next) {
        next.left = Math.min(next.left, left);
        next.right = Math.max(next.right, right);
      } else spans.push({ left, right });
    }
    return spans.map(({ left, right }) => ({
      x: left,
      y: line.y,
      width: right - left,
      height: line.height,
    }));
  });
}

export type CaretMotion =
  "left" | "right" | "up" | "down" | "wordLeft" | "wordRight" | "lineStart" | "lineEnd";

/**
 * Where a key press moves the text cursor. `left` and `right` go that way on screen, also through text of the other direction.
 * `x` is the column to keep while moving up and down several times; default: where the cursor stands.
 */
export function moveCaret(
  layout: TextLayout,
  position: TextPosition,
  motion: CaretMotion,
  x?: number,
): TextPosition {
  const caret = caretAt(layout, position);
  const line = layout.lines[caret.line] as TextLine;
  const stops = stopsOf(layout, line);
  switch (motion) {
    case "lineStart":
      return { index: (stops[0] as Stop).index, side: "next" };
    case "lineEnd":
      return { index: (stops.at(-1) as Stop).index, side: "previous" };
    case "up":
    case "down": {
      const down = motion === "down";
      const column = x ?? caret.x;
      // In a table the next line can stand beside this one.
      const others = layout.lines.filter((l) =>
        down ? l.y >= line.y + line.height - 0.5 : l.y + l.height <= line.y + 0.5,
      );
      if (others.length === 0) return { index: down ? layout.text.length : 0 };
      const y = down
        ? Math.min(...others.map((l) => l.y))
        : Math.max(...others.map((l) => l.y + l.height));
      return positionAt(layout, column, down ? y + 0.1 : y - 0.1);
    }
    case "wordLeft":
    case "wordRight": {
      const forward = (motion === "wordRight") !== line.rtl;
      return { index: wordBorder(layout.text, position.index, forward) };
    }
    case "left":
    case "right":
      return moveAcross(layout, position, motion === "right");
  }
}

function moveAcross(layout: TextLayout, position: TextPosition, right: boolean): TextPosition {
  const caret = caretAt(layout, position);
  const line = layout.lines[caret.line] as TextLine;
  // The character next to the cursor on screen, and the place on its other side. Kerned characters overlap a little.
  let nearest: Cell | undefined;
  let distance = Number.POSITIVE_INFINITY;
  for (const cell of cellsOf(layout, line)) {
    const away = ((cell.left + cell.right) / 2 - caret.x) * (right ? 1 : -1);
    if (cell.right > cell.left && away > 0 && away < distance) {
      nearest = cell;
      distance = away;
    }
  }
  const forward = right !== line.rtl;
  const next = layout.lines[caret.line + (forward ? 1 : -1)];
  if (nearest) {
    const { index, side } = right === nearest.rtl ? startOf(nearest) : endOf(nearest);
    // Where a line wraps between two characters, the cursor goes on to the start of the next line.
    return next && forward && index === line.end && index === next.start
      ? { index, side: "next" }
      : { index, side };
  }
  if (!next) return position;
  const stops = stopsOf(layout, next);
  const { index, side } = (forward ? stops[0] : stops.at(-1)) as Stop;
  return index === position.index ? moveAcross(layout, { index, side }, right) : { index, side };
}

/** The offset one character before or after `index`: for Backspace and Delete. */
export function characterBorder(text: string, index: number, forward: boolean): number {
  let at = 0;
  for (const unit of splitCursorUnits(text)) {
    const next = at + unit.length;
    if (forward ? next > index : next >= index) return forward ? next : at;
    at = next;
  }
  return forward ? text.length : 0;
}

const CLASS_RUNS = /[\p{L}\p{M}\p{N}_]+|\s+|[^\p{L}\p{M}\p{N}_\s]+/gu;

interface Word {
  readonly start: number;
  readonly end: number;
  readonly letters: boolean;
}

let segmenter: ReturnType<typeof hostSegmenter> | null = null;

/** Words from the host's dictionary, which also knows Chinese and Thai; without one, runs of letters. */
function wordsOf(text: string): Word[] {
  if (segmenter === null) segmenter = hostSegmenter();
  if (!segmenter) {
    return Array.from(text.matchAll(CLASS_RUNS), ({ 0: run, index }) => ({
      start: index,
      end: index + run.length,
      letters: /[\p{L}\p{N}]/u.test(run),
    }));
  }
  const words = [...segmenter(text)];
  return words.map((word, i) => ({
    start: word.index,
    end: words[i + 1]?.index ?? text.length,
    letters: word.isWordLike === true,
  }));
}

/** The word, space or sign at an offset: what a double click selects. */
export function wordAt(
  text: string,
  index: number,
): { readonly start: number; readonly end: number } {
  const words = wordsOf(text);
  const word = words.find((w) => index < w.end) ?? words.at(-1);
  return word ? { start: word.start, end: word.end } : { start: 0, end: 0 };
}

function wordBorder(text: string, index: number, forward: boolean): number {
  const words = wordsOf(text).filter((w) => w.letters);
  return forward
    ? (words.find((w) => w.end > index)?.end ?? text.length)
    : (words[lastIndexWhere(words, (w) => w.start < index)]?.start ?? 0);
}

function runAt(layout: TextLayout, x: number, y: number) {
  return layout.lines
    .filter((l) => y >= l.y && y < l.y + l.height)
    .flatMap((l) => glyphsOf(layout, l))
    .find((g) => x >= g.x && x < g.x + g.advance)?.run;
}

/** The `[link=id]` at a point of the layout. */
export const linkAt = (layout: TextLayout, x: number, y: number): string | undefined =>
  runAt(layout, x, y)?.link;

/** The `[hint=text]` at a point of the layout, for a tooltip. */
export const hintAt = (layout: TextLayout, x: number, y: number): string | undefined =>
  runAt(layout, x, y)?.hint;
