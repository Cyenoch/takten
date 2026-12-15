import { contentHeight, fitWidth, heightFor, place, widthContribution } from "./engine";
import { expandTracks, placeItems, type Area, type PlacedGrid } from "./placement";
import {
  alignOffset,
  clampHeight,
  clampWidth,
  distribute,
  fixedFloorX,
  frameX,
  frameY,
  hasAutoMarginX,
  hasAutoMarginY,
  inFlow,
  marginLeft,
  marginTop,
  marginX,
  marginY,
  resolve,
  resolvePadding,
} from "./sizing";
import { sizeTracks, type Available, type TrackItem } from "./tracks";
import type { ItemAlign, LayoutNode, TrackSize } from "./types";

/** One cell as large as the container; children overflow evenly instead of stretching it. */
const STACK_TRACK: TrackSize = { min: 0, max: { fr: 1 } };

function planGrid(
  node: LayoutNode,
  innerWidth: number | undefined,
  innerHeight: number | undefined,
): PlacedGrid {
  const s = node.layout;
  const children = inFlow(node);
  if (s.display === "stack") {
    const areas = children.map((child): Area => ({
      node: child,
      column: 0,
      columnSpan: 1,
      row: 0,
      rowSpan: 1,
    }));
    return { areas, columns: [STACK_TRACK], rows: [STACK_TRACK] };
  }
  return placeItems(
    children,
    expandTracks(s.columns, innerWidth, s.columnGap),
    expandTracks(s.rows, innerHeight, s.rowGap),
    s.autoColumns,
    s.autoRows,
    s.flowByColumn,
    s.dense,
  );
}

/** An automatic minimum width only applies in auto-sized tracks, and not when spanning flexible ones. */
function minimumWidth(area: Area, columns: readonly TrackSize[]): number {
  const s = area.node.layout;
  if (typeof s.width === "number") return widthContribution(area.node, "min");
  const margin = marginX(s);
  if (s.minWidth !== undefined) return clampWidth(s, 0, undefined) + margin;
  if (s.clips) return fixedFloorX(s) + margin;
  const spanned = columns.slice(area.column, area.column + area.columnSpan);
  const flexible = spanned.some((t) => typeof t.max === "object" && "fr" in t.max);
  if (!spanned.some((t) => t.min === "auto") || (area.columnSpan > 1 && flexible)) {
    return fixedFloorX(s) + margin;
  }
  return widthContribution(area.node, "min");
}

function columnSizes(
  node: LayoutNode,
  grid: PlacedGrid,
  available: Available,
  stretch: boolean,
): number[] {
  const items = grid.areas.map((area): TrackItem => ({
    start: area.column,
    span: area.columnSpan,
    minimum: () => minimumWidth(area, grid.columns),
    minContent: () => widthContribution(area.node, "min"),
    maxContent: () => widthContribution(area.node, "max"),
  }));
  return sizeTracks(grid.columns, available, node.layout.columnGap, items, stretch);
}

const total = (sizes: readonly number[], gap: number) =>
  sizes.reduce((sum, v) => sum + v, 0) + gap * Math.max(0, sizes.length - 1);

/** Size of the tracks an item covers, with the gaps between them. */
const spanSize = (sizes: readonly number[], start: number, span: number, gap: number) =>
  total(sizes.slice(start, start + span), gap);

export function gridIntrinsicWidth(node: LayoutNode, mode: "min" | "max"): number {
  const grid = planGrid(node, undefined, undefined);
  const available = mode === "min" ? "min-content" : "max-content";
  // A stack may be narrower than its children, but asks for enough room.
  if (node.layout.display === "stack") {
    return Math.max(0, ...grid.areas.map((a) => widthContribution(a.node, mode)));
  }
  return total(columnSizes(node, grid, available, false), node.layout.columnGap);
}

/** Width of an item in a column area, whose own alignment decides whether it fills it. */
function itemWidth(
  node: LayoutNode,
  room: number,
  align: ItemAlign,
  areaHeight: number | undefined,
): number {
  const s = node.layout;
  const inner = room - marginX(s);
  const bySize = s.aspectRatio !== undefined && resolve(s.height, areaHeight) !== undefined;
  if (s.width === undefined && align === "stretch" && !hasAutoMarginX(s) && !bySize) {
    return clampWidth(s, inner, room);
  }
  return fitWidth(node, inner, room, areaHeight);
}

export function layoutGrid(
  node: LayoutNode,
  width: number,
  height: number | undefined,
  definite: boolean,
  commit: boolean,
): number {
  const s = node.layout;
  const innerWidth = Math.max(0, width - frameX(s));
  const innerHeight = height === undefined ? undefined : Math.max(0, height - frameY(s));
  const grid = planGrid(node, innerWidth, definite ? innerHeight : undefined);
  const { justifyContent, justifyItems } = s;
  const columns = columnSizes(node, grid, innerWidth, justifyContent === "stretch");
  const areaWidth = (a: Area) => spanSize(columns, a.column, a.columnSpan, s.columnGap);
  const alignX = (a: Area) => a.node.layout.justifySelf ?? justifyItems;

  const rowItems = grid.areas.map((area): TrackItem => {
    const c = area.node.layout;
    const areaW = areaWidth(area);
    resolvePadding(area.node, areaW);
    const outer = () => {
      const w = itemWidth(area.node, areaW, alignX(area), undefined);
      return heightFor(area.node, w, undefined) + marginY(c);
    };
    const minimum = () => {
      if ((c.clips || c.minHeight !== undefined) && typeof c.height !== "number") {
        return clampHeight(c, 0, undefined) + marginY(c);
      }
      if (c.height === undefined && c.aspectRatio === undefined) {
        const w = itemWidth(area.node, areaW, alignX(area), undefined);
        return clampHeight(c, contentHeight(area.node, w), undefined) + marginY(c);
      }
      return outer();
    };
    return { start: area.row, span: area.rowSpan, minimum, minContent: outer, maxContent: outer };
  });
  const rows = sizeTracks(
    grid.rows,
    innerHeight ?? "max-content",
    s.rowGap,
    rowItems,
    s.alignContent === "stretch",
  );
  const contentHeightSum = total(rows, s.rowGap);
  if (!commit) return frameY(s) + contentHeightSum;

  const along = distribute(
    justifyContent,
    innerWidth - total(columns, s.columnGap),
    columns.length,
  );
  const down = distribute(
    s.alignContent,
    (innerHeight ?? contentHeightSum) - contentHeightSum,
    rows.length,
  );
  const startOf = (
    sizes: readonly number[],
    index: number,
    gap: number,
    d: { readonly offset: number; readonly between: number },
  ) => {
    let at = d.offset;
    for (let i = 0; i < index; i++) at += (sizes[i] as number) + gap + d.between;
    return at;
  };
  for (const area of grid.areas) {
    const c = area.node.layout;
    const roomX = areaWidth(area) + along.between * (area.columnSpan - 1);
    const roomY =
      spanSize(rows, area.row, area.rowSpan, s.rowGap) + down.between * (area.rowSpan - 1);
    resolvePadding(area.node, roomX);
    const w = itemWidth(area.node, roomX, alignX(area), roomY);
    const alignY = c.alignSelf ?? s.alignItems;
    const stretchY =
      c.height === undefined &&
      alignY === "stretch" &&
      c.aspectRatio === undefined &&
      !hasAutoMarginY(c);
    const h = stretchY ? clampHeight(c, roomY - marginY(c), roomY) : heightFor(area.node, w, roomY);
    const x = alignOffset(
      alignX(area),
      roomX - marginX(c) - w,
      c.margin.left === "auto",
      c.margin.right === "auto",
    );
    const y = alignOffset(
      alignY,
      roomY - marginY(c) - h,
      c.margin.top === "auto",
      c.margin.bottom === "auto",
    );
    const left = resolve(c.inset.left, roomX) ?? -(resolve(c.inset.right, roomX) ?? 0);
    const top = resolve(c.inset.top, roomY) ?? -(resolve(c.inset.bottom, roomY) ?? 0);
    place(
      area.node,
      s.border.left +
        s.padding.left +
        startOf(columns, area.column, s.columnGap, along) +
        x +
        marginLeft(c) +
        left,
      s.border.top +
        s.padding.top +
        startOf(rows, area.row, s.rowGap, down) +
        y +
        marginTop(c) +
        top,
      w,
      h,
      stretchY || typeof c.height === "number" || definite,
    );
  }
  return height ?? frameY(s) + contentHeightSum;
}
