import { mirrored, resolveLevels, visualOrder } from "./bidi";
import {
  isInvisible,
  isLoneCharacter,
  isNewline,
  isSpace,
  isWide,
  lineStarts,
  splitCharacters,
  splitCursorUnits,
  type WordSegmenter,
} from "./characters";
import type {
  TextAlign,
  TextBox,
  TextGlyph,
  TextLayout,
  TextLine,
  TextOptions,
  TextRun,
  TextStyle,
} from "./contract";
import type { FaceMetrics, GlyphFace } from "./faces";
import { lastIndexWhere } from "./lastIndex";
import { listMarker, type CellTag, type ListTag } from "./markup";
import { columnWidths } from "./table";

/** A run with its text and everything needed to measure it. */
export interface LayoutSpan {
  readonly text: string;
  readonly run: TextRun;
  readonly align?: TextAlign;
  /** The lists its paragraph is in, outermost first. */
  readonly lists?: readonly ListTag[];
  /** The table cells it is in, outermost first. */
  readonly cells?: readonly CellTag[];
  /** Tab or newline between table cells: part of the text, not of the picture. */
  readonly separator?: boolean;
  /** Size of an inline atomic object (image, icon, or icon key prompt). */
  readonly box?: { readonly width: number; readonly height: number };
  /** The face that draws a character: the span's own font, or a fallback that has it. */
  faceOf(char: string): GlyphFace;
}

/** Sizes of any face, as parts of the font size. */
export interface FaceMeasure {
  advance(char: string, face: GlyphFace): number;
  kerning(left: string, right: string, face: GlyphFace): number;
  metrics(face: GlyphFace): FaceMetrics;
}

export interface LayoutContext {
  readonly base: LayoutSpan;
  readonly style: TextStyle;
  readonly options: TextOptions;
  readonly measure: FaceMeasure;
  readonly segmenter: WordSegmenter | undefined;
}

interface Piece {
  readonly span: LayoutSpan;
  readonly start: number;
}

interface Item {
  /** As drawn: mirrored where the text runs right to left. */
  readonly text: string;
  readonly start: number;
  readonly length: number;
  readonly span: LayoutSpan;
  readonly face: GlyphFace;
  readonly level: number;
  readonly advance: number;
  /** Between it and the item before it. */
  readonly kerning: number;
  /** Moves a digit to the middle of its column. */
  readonly shift: number;
  readonly inked: boolean;
  readonly stops?: TextGlyph["stops"];
  readonly mark?: true;
}

interface Paragraph {
  readonly items: readonly Item[];
  readonly rtl: boolean;
  readonly start: number;
  /** Gives an empty paragraph its height, and the paragraph its alignment. */
  readonly strut: LayoutSpan;
  /** Offsets in the paragraph a line may start at. */
  readonly lineStarts: ReadonlySet<number>;
  inset: number;
  marker: string;
}

interface Line {
  items: readonly Item[];
  readonly paragraph: Paragraph;
  readonly first: boolean;
  readonly last: boolean;
  readonly start: number;
}

/** A part of the text with a known size, waiting for its place. */
interface Flow {
  readonly width: number;
  readonly minWidth: number;
  readonly height: number;
  place(x: number, y: number, boxWidth: number, out: Output): void;
}

interface Output {
  readonly glyphs: TextGlyph[];
  readonly lines: TextLine[];
  readonly boxes: TextBox[];
}

/** How many more lines may be shown. */
interface Budget {
  left: number;
  truncated: boolean;
}

/** Absorbs rounding, so text laid out again in exactly the width it asked for breaks the same way. */
const EPSILON = 0.01;
const DEFAULT_LINE_HEIGHT = 1.25;
const TAB_SPACES = 4;
const ELLIPSIS = "…";
/** Parts of the font size. */
const LIST_INDENT = 1.5;
const MARKER_GAP = 0.45;
const CELL_PADDING = 0.3;

function inlineBox(
  span: LayoutSpan,
): { readonly width: number; readonly height: number } | undefined {
  if (span.box) return span.box;
  if (span.run.image) return span.run.image;
  if (span.run.icon) {
    const s = span.run.icon.size ?? span.run.size;
    return { width: s, height: s };
  }
  return undefined;
}

function makeItem(
  ctx: LayoutContext,
  text: string,
  start: number,
  span: LayoutSpan,
  level: number,
  previous?: Item,
): Item {
  const { measure, style } = ctx;
  const { run } = span;
  const shared = { start, length: text.length, span, level, shift: 0 };
  const box = inlineBox(span);
  if (box) {
    const face = span.faceOf(text);
    return { ...shared, text, face, advance: box.width, kerning: 0, inked: true };
  }
  const char = (level & 1) === 1 ? mirrored(text) : text;
  const face = span.faceOf(char);
  const invisible = isInvisible(char) && char !== "\t";
  if (invisible) return { ...shared, text: char, face, advance: 0, kerning: 0, inked: false };
  if (style.tabularNumbers && /^\d$/.test(char)) {
    const own = measure.advance(char, face);
    const widest = Math.max(...Array.from("0123456789", (d) => measure.advance(d, face)));
    const shift = ((widest - own) / 2) * run.size;
    return {
      ...shared,
      text: char,
      face,
      advance: widest * run.size,
      kerning: 0,
      shift,
      inked: true,
    };
  }
  const advance =
    (char === "\t" ? TAB_SPACES * measure.advance(" ", face) : measure.advance(char, face)) *
    run.size;
  const kerned =
    previous?.inked &&
    previous.face === face &&
    previous.level === level &&
    previous.span.run.size === run.size &&
    !(style.tabularNumbers && /^\d$/.test(previous.text));
  const units = char.length > 1 ? splitCursorUnits(char) : [];
  return {
    ...shared,
    text: char,
    face,
    advance,
    kerning: kerned ? measure.kerning(previous.text, char, face) * run.size : 0,
    inked: !/^\s$/.test(char),
    ...(units.length > 1 && { stops: innerStops(ctx, units, face, advance) }),
  };
}

/** Places for the cursor inside a joined word, from the width of its beginnings. */
function innerStops(
  { measure }: LayoutContext,
  units: readonly string[],
  face: GlyphFace,
  advance: number,
): NonNullable<TextGlyph["stops"]> {
  const whole = measure.advance(units.join(""), face);
  const stops: { offset: number; x: number }[] = [];
  let beginning = "";
  for (const unit of units.slice(0, -1)) {
    beginning += unit;
    const part = whole > 0 ? Math.min(1, measure.advance(beginning, face) / whole) : 0;
    stops.push({ offset: beginning.length, x: part * advance });
  }
  return stops;
}

function toParagraphs(ctx: LayoutContext, pieces: readonly Piece[], end: number): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let units: { text: string; start: number; span: LayoutSpan }[] = [];
  let start = pieces[0]?.start ?? end;
  let strut = pieces[0]?.span ?? ctx.base;

  const finish = () => {
    const text = units.map((u) => u.text).join("");
    const { base, levels } = resolveLevels(text, ctx.options.direction ?? "auto");
    const items: Item[] = [];
    for (const unit of units) {
      const level = levels?.[unit.start - start] ?? 0;
      items.push(makeItem(ctx, unit.text, unit.start, unit.span, level, items.at(-1)));
    }
    paragraphs.push({
      items,
      rtl: base === 1,
      start,
      strut,
      lineStarts: lineStarts(text, ctx.segmenter),
      inset: 0,
      marker: "",
    });
    units = [];
  };

  for (const { span, start: from } of pieces) {
    let at = from;
    const isBox = inlineBox(span) !== undefined;
    for (const text of isBox ? [span.text] : splitCharacters(span.text)) {
      if (units.length === 0 && at === start) strut = span;
      if (!isBox && isNewline(text)) {
        finish();
        start = at + text.length;
        strut = span;
      } else units.push({ text, start: at, span });
      at += text.length;
    }
  }
  finish();
  addMarkers(ctx, paragraphs);
  return paragraphs;
}

function widthOfText(ctx: LayoutContext, span: LayoutSpan, text: string): number {
  return widthOf(ctx, markerItems(ctx, span, text, 0, 0));
}

const markerItems = (
  ctx: LayoutContext,
  span: LayoutSpan,
  text: string,
  start: number,
  level: number,
): Item[] =>
  splitCharacters(text).map((char) => ({
    ...makeItem(ctx, char, start, textOnly(span), level),
    length: 0,
    mark: true as const,
  }));

/** Numbers the items of each list and makes room for its widest marker. */
function addMarkers(ctx: LayoutContext, paragraphs: readonly Paragraph[]): void {
  const counts = new Map<ListTag, number>();
  for (const paragraph of paragraphs) {
    const list = paragraph.strut.lists?.at(-1);
    if (!list) continue;
    const count = (counts.get(list) ?? 0) + 1;
    counts.set(list, count);
    paragraph.marker = listMarker(list, count);
  }
  const insets = new Map<ListTag, number>();
  const insetOf = (list: ListTag): number => {
    let inset = insets.get(list);
    if (inset === undefined) {
      const widest = Math.max(
        0,
        ...paragraphs
          .filter((p) => p.marker !== "" && p.strut.lists?.at(-1) === list)
          .map((p) => widthOfText(ctx, p.strut, p.marker)),
      );
      const { size } = ctx.style;
      inset = Math.max(LIST_INDENT * size, widest > 0 ? widest + 2 * MARKER_GAP * size : 0);
      insets.set(list, inset);
    }
    return inset;
  };
  for (const paragraph of paragraphs) {
    paragraph.inset = (paragraph.strut.lists ?? []).reduce((sum, list) => sum + insetOf(list), 0);
  }
}

function canBreakAt({ items, start, lineStarts: starts }: Paragraph, i: number): boolean {
  const item = items[i];
  return i > 0 && item !== undefined && starts.has(item.start - start);
}

function breakParagraph(ctx: LayoutContext, paragraph: Paragraph, maxWidth: number): Line[] {
  const { items } = paragraph;
  const { wrap = "word" } = ctx.options;
  const spacing = ctx.style.letterSpacing ?? 0;
  const lines: Line[] = [];
  let first = 0;
  const push = (end: number, last: boolean) => {
    let kept = end;
    // Spaces a line breaks at hang outside of it. Spaces at the end of a paragraph stay: the author typed them.
    if (!last) while (kept > first && isSpace((items[kept - 1] as Item).text)) kept--;
    lines.push({
      items: items.slice(first, kept),
      paragraph,
      first: first === 0,
      last,
      start: items[first]?.start ?? paragraph.start,
    });
    first = end;
  };

  let width = 0;
  let breakAt = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Item;
    if (i === first) {
      width = item.advance;
      continue;
    }
    if (wrap === "char" ? !isSpace(item.text) : canBreakAt(paragraph, i)) breakAt = i;
    const next = width + spacing + item.kerning + item.advance;
    if (wrap !== "none" && next > maxWidth + EPSILON && !isSpace(item.text)) {
      // Without an allowed break the word is wider than the line and is split where it stops fitting.
      const at = breakAt > first ? breakAt : i;
      push(at, false);
      i = at - 1;
      continue;
    }
    width = next;
  }
  push(items.length, true);
  return lines;
}

/** Takes one more piece down to a last line that would be a single ideograph, if it fits there. */
function withoutLoneEnd(
  ctx: LayoutContext,
  lines: readonly Line[],
  maxWidth: number,
): readonly Line[] {
  const [above, last] = lines.slice(-2);
  if ((ctx.options.wrap ?? "word") !== "word" || !above || !last || !isLone(last.items))
    return lines;
  const { paragraph } = last;
  const { items } = paragraph;
  const first = items.indexOf(above.items[0] as Item);
  let at = items.indexOf(last.items[0] as Item) - 1;
  while (at > first && !canBreakAt(paragraph, at)) at--;
  if (at <= first) return lines;
  const moved = items.slice(at);
  let end = at;
  while (end > first && isSpace((items[end - 1] as Item).text)) end--;
  const kept = items.slice(first, end);
  // Otherwise the line above would be the one with a single ideograph.
  if (isLone(kept) || widthOf(ctx, moved) > maxWidth + EPSILON) return lines;
  return [
    ...lines.slice(0, -2),
    { ...above, items: kept },
    { ...last, items: moved, start: (moved[0] as Item).start },
  ];
}

const isLone = (items: readonly Item[]): boolean =>
  isLoneCharacter(items.map((item) => item.text).join(""));

/** Width of the widest piece that a line break cannot split. */
function unbreakableWidth(ctx: LayoutContext, paragraph: Paragraph): number {
  const { wrap = "word" } = ctx.options;
  const { items } = paragraph;
  let widest = 0;
  let first = 0;
  for (let i = 1; i <= items.length; i++) {
    if (i < items.length && (wrap === "none" || (wrap !== "char" && !canBreakAt(paragraph, i)))) {
      continue;
    }
    let end = i;
    if (wrap !== "none") while (end > first && isSpace((items[end - 1] as Item).text)) end--;
    widest = Math.max(widest, widthOf(ctx, items.slice(first, end)));
    first = i;
  }
  return widest;
}

function widthOf({ style }: LayoutContext, items: readonly Item[]): number {
  const spacing = style.letterSpacing ?? 0;
  let width = 0;
  items.forEach((item, i) => {
    width += item.advance + (i > 0 ? item.kerning + spacing : 0);
  });
  return width;
}

/** How many items fit, from the first one on. */
function countFitting({ style }: LayoutContext, items: readonly Item[], maxWidth: number): number {
  const spacing = style.letterSpacing ?? 0;
  let width = 0;
  const over = items.findIndex((item, i) => {
    width += item.advance + (i > 0 ? item.kerning + spacing : 0);
    return width > maxWidth + EPSILON;
  });
  return over < 0 ? items.length : over;
}

const textOnly = (span: LayoutSpan): LayoutSpan => {
  if (!inlineBox(span) && !span.run.keyHint) return span;
  const { image: _img, icon: _ic, keyHint: _kh, ...run } = span.run;
  const { box: _b, ...rest } = span;
  return { ...rest, run, faceOf: (char) => span.faceOf(char) };
};

/** Underlines and links begin at the text, not at the marker in front of it. */
const undecorated = (span: LayoutSpan): LayoutSpan => {
  const { underline: _u, strike: _s, background: _b, link: _l, hint: _h, ...run } = span.run;
  return { ...span, run, faceOf: (char) => span.faceOf(char) };
};

/** Drops what does not fit; `goesOn` means the text continues after this line. Undefined when everything fits. */
function trimmed(
  ctx: LayoutContext,
  line: Line,
  maxWidth: number,
  goesOn: boolean,
): readonly Item[] | undefined {
  const { overflow = "visible" } = ctx.options;
  const { items, paragraph } = line;
  const fitting = countFitting(ctx, items, maxWidth);
  if (fitting === items.length && (overflow === "clip" || !goesOn)) return undefined;
  if (overflow === "clip") return items.slice(0, fitting);

  const offset = items[0] ? paragraph.items.indexOf(items[0]) : 0;
  const withMark = (count: number): Item[] => {
    const last = items[count - 1];
    const span = last?.span ?? items[0]?.span ?? paragraph.strut;
    const end = last ? last.start + last.length : line.start;
    return [
      ...items.slice(0, count),
      ...markerItems(ctx, span, ELLIPSIS, end, paragraph.rtl ? 1 : 0),
    ];
  };
  const longest = (allowed: (count: number) => boolean): Item[] | undefined => {
    for (let count = fitting; count > 0; count--) {
      if (isSpace((items[count - 1] as Item).text) || !allowed(count)) continue;
      const list = withMark(count);
      if (countFitting(ctx, list, maxWidth) === list.length) return list;
    }
    return undefined;
  };
  const atWord = (count: number) =>
    isSpace(items[count]?.text ?? " ") || canBreakAt(paragraph, offset + count);
  const word = overflow === "ellipsis-word" ? longest(atWord) : undefined;
  const alone = withMark(0);
  // A word too long for the line is cut after all, and where not even the mark fits nothing is drawn.
  return (
    word ??
    longest(() => true) ??
    (countFitting(ctx, alone, maxWidth) === alone.length ? alone : [])
  );
}

/** Height above and below the baseline, with the line height spread evenly around the text as in CSS. */
function extent(ctx: LayoutContext, span: LayoutSpan): { above: number; below: number } {
  const { size } = span.run;
  const { ascent, descent } = ctx.measure.metrics(span.faceOf("x"));
  const box = inlineBox(span);
  if (box) {
    // Centred on the text next to it.
    const above = box.height / 2 + ((ascent - descent) / 2) * size;
    return { above, below: box.height - above };
  }
  const lineHeight = ctx.style.lineHeight ?? DEFAULT_LINE_HEIGHT;
  const above = ((lineHeight + ascent - descent) / 2) * size;
  return { above, below: lineHeight * size - above };
}

function lineExtent(ctx: LayoutContext, line: Line): { above: number; below: number } {
  const spans =
    line.items.length > 0 ? new Set(line.items.map((i) => i.span)) : [line.paragraph.strut];
  let above = 0;
  let below = 0;
  for (const span of spans) {
    const e = extent(ctx, span);
    above = Math.max(above, e.above);
    below = Math.max(below, e.below);
  }
  return { above, below };
}

/** Whether a justified line may be stretched between two neighbours: at spaces and next to ideographs. */
const isGap = (left: Item, right: Item): boolean =>
  isSpace(left.text) || (!isSpace(right.text) && (isWide(left.text) || isWide(right.text)));

function alignShare(ctx: LayoutContext, { strut, rtl }: Paragraph): number {
  const align = strut.align ?? ctx.options.align ?? "start";
  if (align === "center") return 0.5;
  if (align === "left" || align === "right") return align === "right" ? 1 : 0;
  // "start", "end" and the last line of "justify" follow the direction of the paragraph.
  return (align === "end") !== rtl ? 1 : 0;
}

function placeLine(
  ctx: LayoutContext,
  line: Line,
  boxX: number,
  y: number,
  boxWidth: number,
  out: Output,
): void {
  const { paragraph, items } = line;
  const { rtl, inset, strut } = paragraph;
  const spacing = ctx.style.letterSpacing ?? 0;
  const { above, below } = lineExtent(ctx, line);
  const room = boxWidth - inset;
  let width = widthOf(ctx, items);

  const order = visualOrder(items.map((item) => item.level));
  const align = strut.align ?? ctx.options.align;
  let gap = 0;
  if (align === "justify" && !line.last && width < room) {
    const gaps = order.filter((at, v) => {
      const left = items[order[v - 1] ?? -1];
      return left !== undefined && isGap(left, items[at] as Item);
    }).length;
    if (gaps > 0) {
      gap = (room - width) / gaps;
      width = room;
    }
  }
  const x = boxX + (rtl ? 0 : inset) + (room - width) * alignShare(ctx, paragraph);

  const firstGlyph = out.glyphs.length;
  const toGlyph = (item: Item, pen: number): TextGlyph => {
    const { text, start, length, face, advance, inked, span, level } = item;
    return {
      text,
      start,
      length,
      x: pen,
      shift: item.shift,
      y: y + above + (inlineBox(span) ? extent(ctx, span).below : 0),
      advance,
      rtl: (level & 1) === 1,
      inked,
      run: span.run,
      face,
      ...(item.stops && { stops: item.stops }),
      ...(item.mark && { mark: true as const }),
    };
  };

  if (line.first && paragraph.marker !== "") {
    const marks = markerItems(ctx, undecorated(strut), paragraph.marker, line.start, 0);
    const distance = MARKER_GAP * ctx.style.size;
    let pen = rtl ? x + width + distance : x - distance - widthOf(ctx, marks);
    for (const mark of marks) {
      out.glyphs.push(toGlyph(mark, pen));
      pen += mark.advance + spacing;
    }
  }

  const pens = Array.from(items, () => 0);
  let pen = x;
  order.forEach((at, v) => {
    const item = items[at] as Item;
    const before = order[v - 1];
    if (before !== undefined) {
      const left = items[before] as Item;
      const neighbours = Math.abs(at - before) === 1 && left.level === item.level;
      pen += spacing + (neighbours ? (items[Math.max(at, before)] as Item).kerning : 0);
      if (gap > 0 && isGap(left, item)) pen += gap;
    }
    pens[at] = pen;
    pen += item.advance;
  });
  items.forEach((item, i) => out.glyphs.push(toGlyph(item, pens[i] as number)));

  const end = items[lastIndexWhere(items, (item) => !item.mark)];
  out.lines.push({
    start: line.start,
    end: end ? end.start + end.length : line.start,
    width,
    x,
    y,
    height: above + below,
    rtl,
    boxX,
    boxWidth,
    firstGlyph,
    endGlyph: out.glyphs.length,
  });
}

function flowText(
  ctx: LayoutContext,
  paragraphs: readonly Paragraph[],
  maxWidth: number,
  budget: Budget,
  more: boolean,
): Flow {
  const { overflow = "visible", paragraphSpacing = 0 } = ctx.options;
  let lines: Line[] = [];
  for (const paragraph of paragraphs) {
    const room = Math.max(0, maxWidth - paragraph.inset);
    const broken = breakParagraph(ctx, paragraph, room);
    // Where the last line is not shown, the one above keeps all it has room for.
    const whole = lines.length + broken.length <= budget.left;
    lines.push(...(whole ? withoutLoneEnd(ctx, broken, room) : broken));
  }
  const cut = lines.length > budget.left;
  if (cut) lines = lines.slice(0, budget.left);
  budget.left -= lines.length;
  const goesOn = cut || (more && budget.left === 0);
  if (goesOn) budget.truncated = true;
  if (overflow !== "visible") {
    lines = lines.map((line, i) => {
      const room = Math.max(0, maxWidth - line.paragraph.inset);
      const items = trimmed(ctx, line, room, goesOn && i === lines.length - 1);
      if (!items) return line;
      budget.truncated = true;
      return { ...line, items };
    });
  }
  const heights = lines.map((line, i) => {
    const { above, below } = lineExtent(ctx, line);
    const paragraphEnds = line.last && (i < lines.length - 1 || more);
    return above + below + (paragraphEnds ? paragraphSpacing : 0);
  });
  const widest = (of: (p: Paragraph) => number) =>
    Math.max(0, ...paragraphs.map((p) => p.inset + of(p)));
  return {
    width: Math.max(0, ...lines.map((line) => line.paragraph.inset + widthOf(ctx, line.items))),
    minWidth: widest((p) => unbreakableWidth(ctx, p)),
    height: heights.reduce((sum, h) => sum + h, 0),
    place(x, y, boxWidth, out) {
      let top = y;
      lines.forEach((line, i) => {
        placeLine(ctx, line, x, top, boxWidth, out);
        top += heights[i] as number;
      });
    },
  };
}

const UNLIMITED = (): Budget => ({ left: Number.POSITIVE_INFINITY, truncated: false });

function flowTable(
  ctx: LayoutContext,
  pieces: readonly Piece[],
  depth: number,
  maxWidth: number,
): Flow {
  const cells = new Map<CellTag, Piece[]>();
  for (const piece of pieces) {
    const cell = piece.span.cells?.[depth] as CellTag;
    const own = cells.get(cell);
    if (own) own.push(piece);
    else cells.set(cell, [piece]);
  }
  const { table } = [...cells.keys()][0] as CellTag;
  const { columns } = table;
  const padding = table.padding ?? CELL_PADDING * ctx.style.size;
  const contents = [...cells].map(([cell, own]) => ({
    cell,
    flow: (width: number) =>
      flowBlock(
        ctx,
        own.filter((p) => !(p.span.separator && p.span.cells?.length === depth + 1)),
        own.at(-1)?.start ?? 0,
        depth + 1,
        width,
        UNLIMITED(),
      ),
  }));
  const natural = contents.map(({ flow }) => flow(Number.POSITIVE_INFINITY));
  const sizes = Array.from({ length: columns }, (_, c) => {
    const inColumn = (_cell: unknown, i: number) => i % columns === c;
    const own = natural.filter(inColumn);
    return {
      min: Math.max(0, ...own.map((f) => f.minWidth)) + 2 * padding,
      natural: Math.max(0, ...own.map((f) => f.width)) + 2 * padding,
      expand: Math.max(0, ...contents.filter(inColumn).map(({ cell }) => cell.expand ?? 0)),
    };
  });
  const widths = columnWidths(sizes, maxWidth);
  const placed = contents.map(({ flow }, i) =>
    flow(Math.max(0, (widths[i % columns] as number) - 2 * padding)),
  );
  const rows: number[] = [];
  placed.forEach((flow, i) => {
    const row = Math.floor(i / columns);
    rows[row] = Math.max(rows[row] ?? 0, flow.height + 2 * padding);
  });
  const width = widths.reduce((sum, w) => sum + w, 0);
  return {
    width,
    minWidth: sizes.reduce((sum, { min }) => sum + min, 0),
    height: rows.reduce((sum, h) => sum + h, 0),
    place(x, y, boxWidth, out) {
      const { align } = table;
      const share = align === "center" ? 0.5 : align === "right" || align === "end" ? 1 : 0;
      let left = x + Math.max(0, boxWidth - width) * share;
      const start = left;
      let top = y;
      placed.forEach((flow, i) => {
        const column = i % columns;
        const row = Math.floor(i / columns);
        const w = widths[column] as number;
        const h = rows[row] as number;
        const { background, border } = {
          ...table,
          ...(contents[i] as (typeof contents)[number]).cell,
        };
        if (background !== undefined || border !== undefined) {
          out.boxes.push({
            x: left,
            y: top,
            width: w,
            height: h,
            depth,
            ...(background !== undefined && { background }),
            ...(border !== undefined && { border }),
          });
        }
        flow.place(left + padding, top + padding, w - 2 * padding, out);
        left += w;
        if (column === columns - 1) {
          left = start;
          top += h;
        }
      });
    },
  };
}

/** Text and tables below each other. `end` is the offset an empty block stands at. */
function flowBlock(
  ctx: LayoutContext,
  pieces: readonly Piece[],
  end: number,
  depth: number,
  maxWidth: number,
  budget: Budget,
): Flow {
  const groups: { readonly table: unknown; readonly pieces: Piece[] }[] = [];
  for (const piece of pieces) {
    const table = piece.span.cells?.[depth]?.table;
    const group = groups.at(-1);
    if (group && group.table === table) group.pieces.push(piece);
    else groups.push({ table, pieces: [piece] });
  }
  if (groups.length === 0) groups.push({ table: undefined, pieces: [] });

  const flows: Flow[] = [];
  groups.forEach((group, i) => {
    if (budget.left === 0) {
      budget.truncated = true;
      return;
    }
    if (group.table !== undefined) {
      flows.push(flowTable(ctx, group.pieces, depth, maxWidth));
      budget.left--;
      return;
    }
    const more = i < groups.length - 1;
    const paragraphs = toParagraphs(ctx, group.pieces, end);
    // The "\n" in front of a table ends the text; it does not start an empty line.
    if (more && paragraphs.length > 1 && paragraphs.at(-1)?.items.length === 0) paragraphs.pop();
    flows.push(flowText(ctx, paragraphs, maxWidth, budget, more));
  });
  return {
    width: Math.max(0, ...flows.map((f) => f.width)),
    minWidth: Math.max(0, ...flows.map((f) => f.minWidth)),
    height: flows.reduce((sum, f) => sum + f.height, 0),
    place(x, y, boxWidth, out) {
      let top = y;
      for (const flow of flows) {
        flow.place(x, top, boxWidth, out);
        top += flow.height;
      }
    },
  };
}

/** Pure: the same spans and the same sizes give the same layout. */
export function layoutSpans(
  ctx: LayoutContext,
  spans: readonly LayoutSpan[],
  maxWidth: number,
): TextLayout {
  const text = spans.map((span) => span.text).join("");
  let start = 0;
  const pieces = spans.map((span): Piece => {
    const piece = { span, start };
    start += span.text.length;
    return piece;
  });
  const { maxLines = 0 } = ctx.options;
  const budget = { left: maxLines > 0 ? maxLines : Number.POSITIVE_INFINITY, truncated: false };
  const flow = flowBlock(ctx, pieces, text.length, 0, maxWidth, budget);
  const boxWidth = Number.isFinite(maxWidth) ? maxWidth : flow.width;
  const out: Output = { glyphs: [], lines: [], boxes: [] };
  flow.place(0, 0, boxWidth, out);
  return {
    width: flow.width,
    minWidth: flow.minWidth,
    height: flow.height,
    text,
    boxWidth,
    truncated: budget.truncated,
    ...out,
  };
}
