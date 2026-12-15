import { flexBaseline, flexIntrinsicWidth, layoutFlex } from "./flex";
import { gridIntrinsicWidth, layoutGrid } from "./grid";
import {
  alignOffset,
  clampHeight,
  clampWidth,
  EPSILON,
  fixedFrameX,
  frameX,
  frameY,
  hasAutoMarginX,
  inFlow,
  marginLeft,
  marginTop,
  marginX,
  marginY,
  resolve,
  resolvePadding,
} from "./sizing";
import type { ItemAlign, LayoutCache, LayoutNode } from "./types";

/**
 * Layout runs in the order CSS does: widths from the content, then heights for a known width, then positions.
 * Every result is cached on its node until `invalidate`, so a change only costs its ancestors.
 */

/** Dragging a window edge measures a new width every frame without invalidating anything. */
const MAX_HEIGHTS = 4;

let moved: LayoutNode[] = [];
let placements = 0;

function cacheOf(node: LayoutNode): LayoutCache {
  node.cache ??= { minWidth: undefined, maxWidth: undefined, heights: [], placed: undefined };
  return node.cache;
}

/** Forgets everything that depended on this node. */
export function invalidate(node: LayoutNode): void {
  node.cache = undefined;
  // The node itself can be dirty without its parent knowing (it was not displayed), a parent cannot.
  for (let p = node.parent; p?.cache; p = p.parent) p.cache = undefined;
}

/** Border-box width the content asks for, ignoring the node's own width. */
export function intrinsicWidth(node: LayoutNode, mode: "min" | "max"): number {
  const cache = cacheOf(node);
  const key = mode === "min" ? "minWidth" : "maxWidth";
  const cached = cache[key];
  if (cached !== undefined) return cached;
  const { measure, layout } = node;
  let content: number;
  if (measure) content = mode === "min" ? measure.minWidth() : measure.maxWidth();
  else if (layout.display === "flex") content = flexIntrinsicWidth(node, mode);
  else content = gridIntrinsicWidth(node, mode);
  return (cache[key] = content + fixedFrameX(layout));
}

/** Outer width a child adds to the content width of its parent. */
export function widthContribution(node: LayoutNode, mode: "min" | "max"): number {
  const s = node.layout;
  let width = typeof s.width === "number" ? s.width : undefined;
  if (width === undefined && s.aspectRatio !== undefined && typeof s.height === "number") {
    width = s.height * s.aspectRatio;
  }
  return clampWidth(s, width ?? intrinsicWidth(node, mode), undefined) + marginX(s);
}

/** Border-box height of the content at this border-box width, ignoring the node's own height. */
export function contentHeight(node: LayoutNode, width: number): number {
  const cache = cacheOf(node);
  const hit = cache.heights.find((e) => e.width === width);
  if (hit) return hit.height;
  const { measure, layout } = node;
  let height: number;
  if (measure) height = measure.height(Math.max(0, width - frameX(layout))) + frameY(layout);
  else if (layout.display === "flex") height = layoutFlex(node, width, undefined, false, false);
  else height = layoutGrid(node, width, undefined, false, false);
  if (cache.heights.length === MAX_HEIGHTS) cache.heights.shift();
  cache.heights.push({ width, height });
  return height;
}

/** Final border-box height for a known width. `base` is the containing block's height, if it is definite. */
export function heightFor(node: LayoutNode, width: number, base: number | undefined): number {
  const s = node.layout;
  const own = resolve(s.height, base);
  const height =
    own ?? (s.aspectRatio !== undefined ? width / s.aspectRatio : contentHeight(node, width));
  return clampHeight(s, height, base);
}

/** Width of a node that does not stretch: its own, or as wide as the content up to `available`. */
export function fitWidth(
  node: LayoutNode,
  available: number,
  baseWidth: number,
  baseHeight: number | undefined,
): number {
  const s = node.layout;
  let width = resolve(s.width, baseWidth);
  if (width === undefined && s.aspectRatio !== undefined) {
    const height = resolve(s.height, baseHeight);
    if (height !== undefined) width = height * s.aspectRatio;
  }
  if (width === undefined) {
    // `intrinsicWidth` treats percentage padding as 0; include `node`'s resolved own `%` padding for `baseWidth`.
    const ownPercentX = frameX(s) - fixedFrameX(s);
    const max = intrinsicWidth(node, "max") + ownPercentX;
    width =
      max <= available + EPSILON
        ? max
        : Math.max(intrinsicWidth(node, "min") + ownPercentX, available);
  }
  return clampWidth(s, width, baseWidth);
}

/** Gives a node its final box. `definite`: percentage heights of its children may refer to the height. */
export function place(
  node: LayoutNode,
  x: number,
  y: number,
  width: number,
  height: number,
  definite: boolean,
): void {
  const { box } = node;
  if (box.x !== x || box.y !== y || box.width !== width || box.height !== height) {
    box.x = x;
    box.y = y;
    box.width = width;
    box.height = height;
    moved.push(node);
  }
  const cache = cacheOf(node);
  const { placed } = cache;
  if (placed?.width === width && placed.height === height && placed.definite === definite) return;
  cache.placed = { width, height, definite };
  placements++;
  if (node.measure) return;
  if (node.layout.display === "flex") layoutFlex(node, width, height, definite, true);
  else layoutGrid(node, width, height, definite, true);
  for (const child of node.children) {
    if (child.layout.absolute && child.layout.display !== "none") placeAbsolute(node, child);
  }
}

/** Distance from `node`'s border-box top to its CSS baseline at `(width, height)`. */
export function baselineOf(node: LayoutNode, width: number, height: number): number {
  const s = node.layout;
  if (node.measure) {
    return node.measure.baseline
      ? s.border.top + s.padding.top + node.measure.baseline(Math.max(0, width - frameX(s)))
      : height;
  }
  const children = inFlow(node);
  if (children.length === 0) return height;
  if (s.display === "flex") {
    if (!s.column) return flexBaseline(node, width, height);
    const innerW = Math.max(0, width - frameX(s));
    const first = s.reverse ? children[children.length - 1]! : children[0]!;
    resolvePadding(first, innerW);
    const cs = first.layout;
    const stretches =
      (cs.alignSelf ?? s.alignItems) === "stretch" &&
      cs.width === undefined &&
      !hasAutoMarginX(cs) &&
      !s.wrap;
    const cw = stretches
      ? clampWidth(cs, innerW - marginX(cs), innerW)
      : fitWidth(first, innerW - marginX(cs), innerW, undefined);
    const ch = heightFor(first, cw, undefined);
    return s.border.top + s.padding.top + marginTop(cs) + baselineOf(first, cw, ch);
  }
  return height;
}

/** Absolute children refer to their parent's padding box. */
function placeAbsolute(parent: LayoutNode, node: LayoutNode): void {
  const p = parent.layout;
  const s = node.layout;
  const cbWidth = Math.max(0, parent.box.width - p.border.left - p.border.right);
  const cbHeight = Math.max(0, parent.box.height - p.border.top - p.border.bottom);
  resolvePadding(node, cbWidth);
  const left = resolve(s.inset.left, cbWidth);
  const right = resolve(s.inset.right, cbWidth);
  const top = resolve(s.inset.top, cbHeight);
  const bottom = resolve(s.inset.bottom, cbHeight);
  const roomX = cbWidth - (left ?? 0) - (right ?? 0) - marginX(s);
  const roomY = cbHeight - (top ?? 0) - (bottom ?? 0) - marginY(s);

  const stretchY = s.height === undefined && top !== undefined && bottom !== undefined;
  const ownHeight = resolve(s.height, cbHeight) ?? (stretchY ? roomY : undefined);
  let width: number;
  if (s.width === undefined && left !== undefined && right !== undefined) {
    width = clampWidth(s, roomX, cbWidth);
  } else if (s.width === undefined && s.aspectRatio !== undefined && ownHeight !== undefined) {
    width = clampWidth(s, clampHeight(s, ownHeight, cbHeight) * s.aspectRatio, cbWidth);
  } else {
    width = fitWidth(node, roomX, cbWidth, cbHeight);
  }
  const height =
    ownHeight === undefined
      ? heightFor(node, width, cbHeight)
      : clampHeight(s, ownHeight, cbHeight);

  // Without insets it sits where its parent would align an only child.
  const alongRow = p.display !== "flex" || !p.column;
  const main = p.justifyContent;
  const mainAlign = main === "center" || main === "end" ? main : "start";
  const crossAlign = s.alignSelf ?? p.alignItems;
  const gridX = s.justifySelf ?? p.justifyItems;
  const alignX = p.display !== "flex" ? gridX : alongRow ? mainAlign : crossAlign;
  const alignY = p.display !== "flex" ? crossAlign : alongRow ? crossAlign : mainAlign;

  const offsetOf = (
    start: number | undefined,
    end: number | undefined,
    free: number,
    align: ItemAlign,
    paddingStart: number,
    paddingEnd: number,
    autoStart: boolean,
    autoEnd: boolean,
  ): number => {
    if (start !== undefined) {
      return start + (end === undefined ? 0 : alignOffset("start", free, autoStart, autoEnd));
    }
    if (end !== undefined) return free;
    return paddingStart + alignOffset(align, free - paddingStart - paddingEnd, false, false);
  };
  const x = offsetOf(
    left,
    right,
    roomX - width,
    alignX,
    p.padding.left,
    p.padding.right,
    s.margin.left === "auto",
    s.margin.right === "auto",
  );
  const y = offsetOf(
    top,
    bottom,
    roomY - height,
    alignY,
    p.padding.top,
    p.padding.bottom,
    s.margin.top === "auto",
    s.margin.bottom === "auto",
  );
  place(
    node,
    p.border.left + x + marginLeft(s),
    p.border.top + y + marginTop(s),
    width,
    height,
    true,
  );
}

export interface LayoutReport {
  /** Nodes whose box changed. */
  readonly moved: readonly LayoutNode[];
  /** Nodes whose children were placed again; a clean subtree adds nothing. */
  readonly placements: number;
}

/** Lays the tree out in a fixed size, such as the screen. */
export function layoutTree(root: LayoutNode, width: number, height: number): LayoutReport {
  moved = [];
  placements = 0;
  resolvePadding(root, width);
  place(root, 0, 0, width, height, true);
  return { moved, placements };
}
