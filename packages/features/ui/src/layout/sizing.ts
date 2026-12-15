import type { ContentAlign, Dim, ItemAlign, LayoutNode, LayoutStyle, Percent } from "./types";

/** Sums of fractions are off by tiny amounts, which must not make a label wrap or an item shrink. */
export const EPSILON = 1e-3;

export function resolve(dim: Dim, base: number | undefined): number | undefined {
  if (dim === undefined || typeof dim === "number") return dim;
  return base === undefined ? undefined : dim.fraction * base;
}

/** The minimum wins over the maximum, as in CSS. */
export function clampSize(value: number, min: number | undefined, max: number | undefined): number {
  const capped = max !== undefined && value > max ? max : value;
  return min !== undefined && capped < min ? min : capped;
}

export const frameX = (s: LayoutStyle): number =>
  s.padding.left + s.padding.right + s.border.left + s.border.right;

export const frameY = (s: LayoutStyle): number =>
  s.padding.top + s.padding.bottom + s.border.top + s.border.bottom;

/** What a box is never smaller than. */
export const floorX = (s: LayoutStyle): number => Math.max(frameX(s), s.leastSize);
export const floorY = (s: LayoutStyle): number => Math.max(frameY(s), s.leastSize);

const px = (margin: number | "auto"): number => (margin === "auto" ? 0 : margin);

const fixedEdge = (spec: number | Percent | undefined, fallback: number): number =>
  spec === undefined ? fallback : typeof spec === "number" ? spec : 0;

/** Horizontal padding + border treating percentage padding edges as 0 for pure intrinsic sizing. */
export const fixedFrameX = (s: LayoutStyle): number => {
  const spec = s.paddingSpec;
  const left = spec ? fixedEdge(spec.left, s.padding.left) : s.padding.left;
  const right = spec ? fixedEdge(spec.right, s.padding.right) : s.padding.right;
  return left + right + s.border.left + s.border.right;
};

/** Intrinsic horizontal floor treating unresolved percentage padding edges as 0. */
export const fixedFloorX = (s: LayoutStyle): number => Math.max(fixedFrameX(s), s.leastSize);

/** Resolves percentage padding edges against `cbWidth` (containing-block width per CSS box model). */
export function resolvePadding(node: LayoutNode, cbWidth: number | undefined): void {
  const spec = node.layout.paddingSpec;
  if (!spec) return;
  const p = node.layout.padding as { top: number; right: number; bottom: number; left: number };
  const base = cbWidth ?? 0;
  const top = typeof spec.top === "number" ? spec.top : spec.top.fraction * base;
  const right = typeof spec.right === "number" ? spec.right : spec.right.fraction * base;
  const bottom = typeof spec.bottom === "number" ? spec.bottom : spec.bottom.fraction * base;
  const left = typeof spec.left === "number" ? spec.left : spec.left.fraction * base;
  if (p.top !== top || p.right !== right || p.bottom !== bottom || p.left !== left) {
    p.top = top;
    p.right = right;
    p.bottom = bottom;
    p.left = left;
    // Preserve `node.cache` object so ancestor `invalidate()` walks never short-circuit on an uncached child;
    // intrinsic minWidth/maxWidth remain valid because they use `fixedFrameX`.
    if (node.cache) {
      node.cache.heights.length = 0;
      node.cache.placed = undefined;
    }
  }
}

export const marginLeft = (s: LayoutStyle): number => px(s.margin.left);
export const marginTop = (s: LayoutStyle): number => px(s.margin.top);
export const marginBottom = (s: LayoutStyle): number => px(s.margin.bottom);
export const marginX = (s: LayoutStyle): number => px(s.margin.left) + px(s.margin.right);
export const marginY = (s: LayoutStyle): number => px(s.margin.top) + px(s.margin.bottom);
export const hasAutoMarginX = ({ margin }: LayoutStyle): boolean =>
  margin.left === "auto" || margin.right === "auto";
export const hasAutoMarginY = ({ margin }: LayoutStyle): boolean =>
  margin.top === "auto" || margin.bottom === "auto";

export const clampWidth = (s: LayoutStyle, width: number, base: number | undefined): number =>
  Math.max(
    base === undefined ? fixedFloorX(s) : floorX(s),
    clampSize(width, resolve(s.minWidth, base), resolve(s.maxWidth, base)),
  );

export const clampHeight = (s: LayoutStyle, height: number, base: number | undefined): number =>
  Math.max(floorY(s), clampSize(height, resolve(s.minHeight, base), resolve(s.maxHeight, base)));

export function inFlow(node: LayoutNode): LayoutNode[] {
  return node.children.filter((c) => c.layout.display !== "none" && !c.layout.absolute);
}

/** Where the first of `count` pieces starts and the extra space between neighbours. */
export function distribute(
  align: ContentAlign,
  free: number,
  count: number,
): { readonly offset: number; readonly between: number } {
  switch (align) {
    case "center":
      return { offset: free / 2, between: 0 };
    case "end":
      return { offset: free, between: 0 };
    case "start":
    case "stretch":
      return { offset: 0, between: 0 };
  }
  // The rest would push content out on the start side when there is too much of it.
  if (free <= 0 || count === 0) return { offset: 0, between: 0 };
  if (align === "between") return { offset: 0, between: count > 1 ? free / (count - 1) : 0 };
  if (align === "around") return { offset: free / count / 2, between: free / count };
  return { offset: free / (count + 1), between: free / (count + 1) };
}

/** How much of `free` goes before an item. Auto margins take it before the alignment does. */
export function alignOffset(
  align: ItemAlign,
  free: number,
  autoBefore: boolean,
  autoAfter: boolean,
): number {
  if (autoBefore || autoAfter) {
    if (free <= 0) return 0;
    return autoBefore && autoAfter ? free / 2 : autoBefore ? free : 0;
  }
  return align === "center" ? free / 2 : align === "end" ? free : 0;
}
