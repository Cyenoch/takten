import {
  baselineOf,
  contentHeight,
  fitWidth,
  heightFor,
  intrinsicWidth,
  place,
  widthContribution,
} from "./engine";
import {
  alignOffset,
  clampHeight,
  clampSize,
  clampWidth,
  distribute,
  EPSILON,
  fixedFloorX,
  frameX,
  floorX,
  floorY,
  frameY,
  hasAutoMarginX,
  hasAutoMarginY,
  inFlow,
  marginBottom,
  marginLeft,
  marginTop,
  marginX,
  marginY,
  resolve,
  resolvePadding,
} from "./sizing";
import type { ItemAlign, LayoutNode, LayoutStyle } from "./types";

/** CSS Flexible Box Layout, sections 9.2 to 9.9. Sizes are border boxes; `main` is x for rows, y for columns. */
interface Item {
  readonly node: LayoutNode;
  readonly style: LayoutStyle;
  readonly align: ItemAlign;
  readonly marginMain: number;
  readonly marginCross: number;
  readonly frameMain: number;
  readonly base: number;
  readonly min: number;
  readonly max: number | undefined;
  readonly hypothetical: number;
  main: number;
  cross: number;
  ascent: number;
  descent: number;
  frozen: boolean;
}

interface Line {
  readonly items: Item[];
  cross: number;
  baseline: number;
}

/** Content width of a flex container that can be as wide ("max") or must be as narrow ("min") as it likes. */
export function flexIntrinsicWidth(node: LayoutNode, mode: "min" | "max"): number {
  const s = node.layout;
  const items = inFlow(node);
  if (s.column) return Math.max(0, ...items.map((c) => widthContribution(c, mode)));
  const widths = items.map((c) => stretchedWidth(s, c) ?? rowContribution(s, c, mode));
  if (s.wrap && mode === "min") return Math.max(0, ...widths);
  return widths.reduce((sum, w) => sum + w, 0) + s.columnGap * Math.max(0, items.length - 1);
}

/** In a row of fixed height, an item that stretches to it and has an aspect ratio has a fixed width. */
function stretchedWidth(parent: LayoutStyle, node: LayoutNode): number | undefined {
  const s = node.layout;
  if (parent.wrap || typeof parent.height !== "number" || s.aspectRatio === undefined)
    return undefined;
  const stretches = (s.alignSelf ?? parent.alignItems) === "stretch" && !hasAutoMarginY(s);
  if (!stretches || s.height !== undefined || s.width !== undefined) return undefined;
  const height = clampHeight(s, parent.height - frameY(parent) - marginY(s), undefined);
  return clampWidth(s, height * s.aspectRatio, undefined) + marginX(s);
}

/**
 * An item that cannot grow is at most its flex basis wide, one that cannot shrink at least that, but never
 * narrower than its minimum. Where browsers differ from the specification, this does what they do: without a
 * basis `shrink` does not matter, and in a container that wraps a width counts more than a basis.
 */
function rowContribution(parent: LayoutStyle, node: LayoutNode, mode: "min" | "max"): number {
  const s = node.layout;
  const outer = widthContribution(node, mode);
  if (typeof s.basis !== "number" || (parent.wrap && s.width !== undefined)) return outer;
  const margin = marginX(s);
  const width = outer - margin;
  const base = Math.max(s.basis, fixedFloorX(s));
  if ((width <= base || s.grow > 0) && (width >= base || s.shrink > 0)) return outer;
  const max = typeof s.maxWidth === "number" ? s.maxWidth : undefined;
  const min =
    typeof s.minWidth === "number"
      ? s.minWidth
      : autoMinimum(s, typeof s.width === "number" ? s.width : undefined, undefined, max, () =>
          intrinsicWidth(node, "min"),
        );
  return clampSize(base, min, max) + margin;
}

/** The smallest main size: the content, unless a size, a clipping box or a minimum says otherwise. */
function autoMinimum(
  s: LayoutStyle,
  specified: number | undefined,
  transferred: number | undefined,
  max: number | undefined,
  content: () => number,
): number {
  if (s.clips) return 0;
  const size = Math.min(content(), specified ?? transferred ?? Infinity);
  return max === undefined ? size : Math.min(size, max);
}

function makeItem(
  node: LayoutNode,
  align: ItemAlign,
  sizes: {
    readonly row: boolean;
    readonly base: number;
    readonly min: number;
    readonly max: number | undefined;
    readonly cross: number;
  },
): Item {
  const s = node.layout;
  const frameMain = sizes.row ? frameX(s) : frameY(s);
  const floor = sizes.row ? floorX(s) : floorY(s);
  const base = Math.max(floor, sizes.base);
  const min = Math.max(floor, sizes.min);
  const hypothetical = clampSize(base, min, sizes.max);
  return {
    node,
    style: s,
    align,
    marginMain: sizes.row ? marginX(s) : marginY(s),
    marginCross: sizes.row ? marginY(s) : marginX(s),
    frameMain,
    base,
    min,
    max: sizes.max,
    hypothetical,
    main: hypothetical,
    cross: sizes.cross,
    ascent: 0,
    descent: 0,
    frozen: false,
  };
}

function rowItem(
  parent: LayoutStyle,
  node: LayoutNode,
  innerWidth: number,
  innerHeight: number | undefined,
  baseHeight: number | undefined,
): Item {
  resolvePadding(node, innerWidth);
  const s = node.layout;
  const align = s.alignSelf ?? parent.alignItems;
  let height = resolve(s.height, baseHeight);
  if (
    height === undefined &&
    s.height === undefined &&
    align === "stretch" &&
    !parent.wrap &&
    !hasAutoMarginY(s) &&
    innerHeight !== undefined
  ) {
    height = innerHeight - marginY(s);
  }
  if (height !== undefined) height = clampHeight(s, height, baseHeight);
  const transferred =
    s.aspectRatio !== undefined && height !== undefined ? height * s.aspectRatio : undefined;
  const specified = resolve(s.width, innerWidth);
  const max = resolve(s.maxWidth, innerWidth);
  return makeItem(node, align, {
    row: true,
    base: resolve(s.basis, innerWidth) ?? specified ?? transferred ?? intrinsicWidth(node, "max"),
    min:
      resolve(s.minWidth, innerWidth) ??
      autoMinimum(s, specified, transferred, max, () => intrinsicWidth(node, "min")),
    max,
    // Known only once the width is.
    cross: height ?? Number.NaN,
  });
}

function columnItem(
  parent: LayoutStyle,
  node: LayoutNode,
  innerWidth: number,
  baseHeight: number | undefined,
): Item {
  resolvePadding(node, innerWidth);
  const s = node.layout;
  const align = s.alignSelf ?? parent.alignItems;
  const room = innerWidth - marginX(s);
  const stretches =
    align === "stretch" && s.width === undefined && !hasAutoMarginX(s) && !parent.wrap;
  const width = stretches
    ? clampWidth(s, room, innerWidth)
    : fitWidth(node, room, innerWidth, baseHeight);
  const transferred = s.aspectRatio !== undefined ? width / s.aspectRatio : undefined;
  const specified = resolve(s.height, baseHeight);
  const max = resolve(s.maxHeight, baseHeight);
  return makeItem(node, align, {
    row: false,
    base: resolve(s.basis, baseHeight) ?? specified ?? transferred ?? contentHeight(node, width),
    min:
      resolve(s.minHeight, baseHeight) ??
      autoMinimum(s, specified, transferred, max, () => contentHeight(node, width)),
    max,
    cross: width,
  });
}

function splitLines(
  items: Item[],
  wrap: boolean,
  innerMain: number | undefined,
  gap: number,
): Line[] {
  if (!wrap || innerMain === undefined) return [{ items, cross: 0, baseline: 0 }];
  const lines: Line[] = [];
  let line: Item[] = [];
  let used = 0;
  for (const item of items) {
    const outer = item.hypothetical + item.marginMain;
    if (line.length > 0 && used + gap + outer > innerMain + EPSILON) {
      lines.push({ items: line, cross: 0, baseline: 0 });
      line = [];
    }
    used = line.length === 0 ? outer : used + gap + outer;
    line.push(item);
  }
  lines.push({ items: line, cross: 0, baseline: 0 });
  return lines;
}

/** Section 9.7: shares the free space, freezing the items that hit a minimum or maximum. */
function resolveMainSizes(items: readonly Item[], room: number): void {
  const hypothetical = items.reduce((sum, i) => sum + i.hypothetical, 0);
  const growing = hypothetical < room;
  if (Math.abs(hypothetical - room) < EPSILON) return;
  const factor = (i: Item) => (growing ? i.style.grow : i.style.shrink);
  for (const item of items) {
    item.frozen =
      factor(item) === 0 ||
      (growing ? item.base > item.hypothetical : item.base < item.hypothetical);
    item.main = item.frozen ? item.hypothetical : item.base;
  }
  const freeSpace = () => room - items.reduce((sum, i) => sum + (i.frozen ? i.main : i.base), 0);
  const initialFree = freeSpace();
  for (;;) {
    const open = items.filter((i) => !i.frozen);
    if (open.length === 0) return;
    let free = freeSpace();
    const factors = open.reduce((sum, i) => sum + factor(i), 0);
    if (factors < 1 && Math.abs(initialFree * factors) < Math.abs(free)) {
      free = initialFree * factors;
    }
    const weight = (i: Item) => (growing ? i.style.grow : i.style.shrink * (i.base - i.frameMain));
    const weights = open.reduce((sum, i) => sum + weight(i), 0);
    let violation = 0;
    const sizes = open.map((item) => {
      const wanted = item.base + (weights > 0 ? (free * weight(item)) / weights : 0);
      const size = clampSize(wanted, item.min, item.max);
      violation += size - wanted;
      return { item, wanted, size };
    });
    for (const { item, wanted, size } of sizes) {
      item.main = size;
      if (
        Math.abs(violation) < EPSILON ||
        (violation > 0 && size > wanted) ||
        (violation < 0 && size < wanted)
      ) {
        item.frozen = true;
      }
    }
  }
}

/**
 * Lays out a flex container with a known border-box width. Without a height it returns the height of the
 * content; with `commit` it also places the children.
 */
export function layoutFlex(
  node: LayoutNode,
  width: number,
  height: number | undefined,
  definite: boolean,
  commit: boolean,
): number {
  const s = node.layout;
  const row = !s.column;
  const innerWidth = Math.max(0, width - frameX(s));
  const innerHeight = height === undefined ? undefined : Math.max(0, height - frameY(s));
  const baseHeight = definite ? innerHeight : undefined;
  const innerMain = row ? innerWidth : innerHeight;
  const innerCross = row ? innerHeight : innerWidth;
  const gapMain = row ? s.columnGap : s.rowGap;
  const gapCross = row ? s.rowGap : s.columnGap;

  const items = inFlow(node).map((child) =>
    row
      ? rowItem(s, child, innerWidth, innerHeight, baseHeight)
      : columnItem(s, child, innerWidth, baseHeight),
  );
  if (items.length === 0) return frameY(s);

  const lines = splitLines(items, s.wrap, innerMain, gapMain);
  for (const line of lines) {
    if (innerMain !== undefined) {
      const gaps = gapMain * (line.items.length - 1);
      const margins = line.items.reduce((sum, i) => sum + i.marginMain, 0);
      resolveMainSizes(line.items, innerMain - gaps - margins);
    }
    if (row) {
      let maxAscent = 0;
      let maxDescent = 0;
      let hasBaseline = false;
      let maxNonBaseline = 0;
      for (const item of line.items) {
        if (Number.isNaN(item.cross)) item.cross = heightFor(item.node, item.main, baseHeight);
        const c = item.style;
        if (item.align === "baseline" && !hasAutoMarginY(c)) {
          hasBaseline = true;
          const b = baselineOf(item.node, item.main, item.cross);
          item.ascent = marginTop(c) + b;
          item.descent = item.cross + marginBottom(c) - b;
          if (item.ascent > maxAscent) maxAscent = item.ascent;
          if (item.descent > maxDescent) maxDescent = item.descent;
        } else {
          const outer = item.cross + item.marginCross;
          if (outer > maxNonBaseline) maxNonBaseline = outer;
        }
      }
      line.baseline = maxAscent;
      line.cross = hasBaseline ? Math.max(maxNonBaseline, maxAscent + maxDescent) : maxNonBaseline;
    } else {
      line.cross = Math.max(...line.items.map((i) => i.cross + i.marginCross));
    }
  }
  if (!s.wrap && innerCross !== undefined) (lines[0] as Line).cross = innerCross;

  const crossGaps = gapCross * (lines.length - 1);
  const contentCross = lines.reduce((sum, l) => sum + l.cross, 0) + crossGaps;
  const lineMain = (line: Line) =>
    line.items.reduce((sum, i) => sum + i.main + i.marginMain, 0) +
    gapMain * (line.items.length - 1);
  if (!commit) {
    return frameY(s) + (row ? contentCross : Math.max(...lines.map(lineMain)));
  }

  const mainSize = innerMain ?? Math.max(...lines.map(lineMain));
  const crossSize = innerCross ?? contentCross;
  const freeCross = crossSize - contentCross;
  if (s.wrap && s.alignContent === "stretch" && freeCross > 0) {
    for (const line of lines) line.cross += freeCross / lines.length;
  }
  const acrossLines = s.wrap
    ? distribute(s.alignContent, freeCross, lines.length)
    : { offset: 0, between: 0 };

  let crossAt = acrossLines.offset;
  for (const line of lines) {
    const free = mainSize - lineMain(line);
    const before = (i: Item) => (row ? i.style.margin.left : i.style.margin.top) === "auto";
    const after = (i: Item) => (row ? i.style.margin.right : i.style.margin.bottom) === "auto";
    const autos = line.items.reduce((n, i) => n + Number(before(i)) + Number(after(i)), 0);
    const share = autos > 0 ? Math.max(0, free) / autos : 0;
    const along =
      autos > 0 && free > 0
        ? { offset: 0, between: 0 }
        : distribute(s.justifyContent, free, line.items.length);

    let mainAt = along.offset;
    for (const item of line.items) {
      const c = item.style;
      const crossAutoBefore = (row ? c.margin.top : c.margin.left) === "auto";
      const crossAutoAfter = (row ? c.margin.bottom : c.margin.right) === "auto";
      const stretched =
        item.align === "stretch" &&
        (row ? c.height : c.width) === undefined &&
        !crossAutoBefore &&
        !crossAutoAfter;
      if (stretched) {
        const room = line.cross - item.marginCross;
        item.cross = row ? clampHeight(c, room, baseHeight) : clampWidth(c, room, innerWidth);
      }
      const outerMain = item.main + item.marginMain;
      const outerCross = item.cross + item.marginCross;
      const startMain = mainAt + (before(item) ? share : 0);
      const startCross =
        row && item.align === "baseline" && !crossAutoBefore && !crossAutoAfter
          ? crossAt + (line.baseline - item.ascent)
          : crossAt +
            alignOffset(item.align, line.cross - outerCross, crossAutoBefore, crossAutoAfter);
      const m = s.reverse ? mainSize - startMain - outerMain : startMain;
      const n = s.wrap && s.wrapReverse ? crossSize - startCross - outerCross : startCross;
      const left = resolve(c.inset.left, innerWidth);
      const right = resolve(c.inset.right, innerWidth);
      const top = resolve(c.inset.top, baseHeight);
      const bottom = resolve(c.inset.bottom, baseHeight);
      place(
        item.node,
        s.border.left + s.padding.left + (row ? m : n) + marginLeft(c) + (left ?? -(right ?? 0)),
        s.border.top + s.padding.top + (row ? n : m) + marginTop(c) + (top ?? -(bottom ?? 0)),
        row ? item.main : item.cross,
        row ? item.cross : item.main,
        row
          ? stretched || resolve(c.height, baseHeight) !== undefined
          : definite || typeof c.height === "number",
      );
      mainAt = startMain + (after(item) ? share : 0) + outerMain + gapMain + along.between;
    }
    crossAt += line.cross + gapCross + acrossLines.between;
  }
  return height ?? frameY(s) + (row ? contentCross : mainSize);
}

/** Baseline of a row flex container from its border-box top. */
export function flexBaseline(node: LayoutNode, width: number, height: number): number {
  const s = node.layout;
  const innerWidth = Math.max(0, width - frameX(s));
  const innerHeight = Math.max(0, height - frameY(s));
  const items = inFlow(node).map((child) =>
    rowItem(s, child, innerWidth, innerHeight, innerHeight),
  );
  if (items.length === 0) return height;
  const lines = splitLines(items, s.wrap, innerWidth, s.columnGap);
  const firstLine = lines[0]!;
  const gaps = s.columnGap * (firstLine.items.length - 1);
  const margins = firstLine.items.reduce((sum, i) => sum + i.marginMain, 0);
  resolveMainSizes(firstLine.items, innerWidth - gaps - margins);
  let maxAscent = 0;
  let hasBaseline = false;
  let firstAscent: number | undefined;
  for (const item of firstLine.items) {
    if (Number.isNaN(item.cross)) item.cross = heightFor(item.node, item.main, innerHeight);
    const b = baselineOf(item.node, item.main, item.cross);
    const ascent = marginTop(item.style) + b;
    firstAscent ??= ascent;
    if (item.align === "baseline" && !hasAutoMarginY(item.style)) {
      hasBaseline = true;
      if (ascent > maxAscent) maxAscent = ascent;
    }
  }
  return s.border.top + s.padding.top + (hasBaseline ? maxAscent : (firstAscent ?? 0));
}
