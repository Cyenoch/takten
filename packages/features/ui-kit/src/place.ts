/**
 * Where a popup goes next to its anchor: pure arithmetic on rectangles in UI units, with no allocation, so it can run
 * every frame for every open popup.
 */
import type { Rect } from "@takten/math";

export type Side = "top" | "bottom" | "left" | "right";
export type Align = "start" | "center" | "end";

export interface PlaceRequest {
  readonly anchor: Rect;
  /** The popup at its measured size. */
  readonly width: number;
  readonly height: number;
  readonly side: Side;
  readonly align: Align;
  /** Gap between anchor and popup. */
  readonly offset: number;
  /** Where the popup must stay: the seat's part of the safe area. */
  readonly bounds: Rect;
  /** What it must not cover, including its own anchor; only the first `obstacleCount` count. */
  readonly obstacles: readonly Rect[];
  readonly obstacleCount: number;
  /**
   * How many of the first obstacles are part of the bounds, such as what the host draws: a popup that has to shrink
   * keeps off these, and may cover the others.
   */
  readonly boundaryCount: number;
  /** "axis": only the preferred side and its opposite, as for menus. */
  readonly sides: "all" | "axis";
  /** The side of the last frame, kept while it still fits, so a moving anchor does not make it flicker. */
  readonly previous: Side | undefined;
  /** Whether a corner of the bounds away from the anchor may take it when no side fits. */
  readonly dock: boolean;
}

export interface Placement {
  x: number;
  y: number;
  side: Side;
  /** It went into a corner of the bounds instead of next to the anchor. */
  docked: boolean;
  /**
   * Room on `side` along the axis that leaves the anchor, when nothing fits at the measured size: the most a popup
   * can take there. Infinity when it fits.
   */
  room: number;
}

const ORDER: Readonly<Record<Side, readonly Side[]>> = {
  top: ["top", "bottom", "left", "right"],
  bottom: ["bottom", "top", "left", "right"],
  left: ["left", "right", "top", "bottom"],
  right: ["right", "left", "top", "bottom"],
};

const overlaps = (r: Rect, x: number, y: number, w: number, h: number): boolean =>
  x < r.x + r.width && r.x < x + w && y < r.y + r.height && r.y < y + h;

function free(req: PlaceRequest, x: number, y: number): boolean {
  const { width: w, height: h, obstacles } = req;
  for (let i = 0; i < req.obstacleCount; i++) if (overlaps(obstacles[i]!, x, y, w, h)) return false;
  return true;
}

const freeAt = (req: PlaceRequest, vertical: boolean, cross: number, main: number): boolean =>
  vertical ? free(req, cross, main) : free(req, main, cross);

const clampTo = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));

/** Space between the anchor and the edge of the bounds on `side`, after the offset. */
function roomOn(req: PlaceRequest, side: Side): number {
  const { anchor: a, bounds: b, offset } = req;
  switch (side) {
    case "top":
      return a.y - offset - b.y;
    case "bottom":
      return b.y + b.height - (a.y + a.height) - offset;
    case "left":
      return a.x - offset - b.x;
    case "right":
      return b.x + b.width - (a.x + a.width) - offset;
  }
}

/** Tries `side`; on success writes `out` and returns true. Moves only along the edge of the anchor. */
function trySide(req: PlaceRequest, side: Side, out: Placement): boolean {
  const { anchor: a, bounds: b, width: w, height: h, offset } = req;
  const vertical = side === "top" || side === "bottom";
  if ((vertical ? h : w) > roomOn(req, side)) return false;
  const crossSize = vertical ? w : h;
  const lo = vertical ? b.x : b.y;
  const hi = lo + (vertical ? b.width : b.height) - crossSize;
  if (hi < lo) return false;
  const start = vertical ? a.x : a.y;
  const length = vertical ? a.width : a.height;
  const aligned =
    req.align === "start"
      ? start
      : req.align === "end"
        ? start + length - crossSize
        : start + (length - crossSize) / 2;
  // It still has to touch the anchor along the edge, or it would no longer belong to it.
  const touch = Math.min(8, length / 2, crossSize / 2);
  const min = Math.max(lo, start + touch - crossSize);
  const max = Math.min(hi, start + length - touch);
  if (max < min) return false;
  const main =
    side === "top"
      ? a.y - offset - h
      : side === "bottom"
        ? a.y + a.height + offset
        : side === "left"
          ? a.x - offset - w
          : a.x + a.width + offset;
  let best = Math.min(max, Math.max(min, aligned));
  if (!freeAt(req, vertical, best, main)) {
    // Past each obstacle in the way, on either side; the nearest free place to where it wants to be.
    let found = false;
    let bestDistance = Infinity;
    const { obstacles } = req;
    for (let i = 0; i < req.obstacleCount; i++) {
      const o = obstacles[i]!;
      const oStart = vertical ? o.x : o.y;
      const oEnd = oStart + (vertical ? o.width : o.height);
      for (let k = 0; k < 2; k++) {
        const cross = k === 0 ? oStart - crossSize : oEnd;
        if (cross < min || cross > max || !freeAt(req, vertical, cross, main)) continue;
        const distance = Math.abs(cross - aligned);
        if (distance < bestDistance) {
          bestDistance = distance;
          best = cross;
          found = true;
        }
      }
    }
    if (!found) return false;
  }
  out.x = vertical ? best : main;
  out.y = vertical ? main : best;
  out.side = side;
  out.docked = false;
  out.room = Infinity;
  return true;
}

/** A corner of the bounds, the farthest from the anchor first. */
function tryDock(req: PlaceRequest, out: Placement): boolean {
  const { anchor: a, bounds: b, width: w, height: h } = req;
  if (w > b.width || h > b.height) return false;
  const cx = a.x + a.width / 2;
  const cy = a.y + a.height / 2;
  const left = b.x;
  const right = b.x + b.width - w;
  const top = b.y;
  const bottom = b.y + b.height - h;
  const farX = Math.abs(cx - left - w / 2) >= Math.abs(cx - right - w / 2) ? left : right;
  const nearX = farX === left ? right : left;
  const farY = Math.abs(cy - top - h / 2) >= Math.abs(cy - bottom - h / 2) ? top : bottom;
  const nearY = farY === top ? bottom : top;
  for (let i = 0; i < 4; i++) {
    const x = i & 1 ? nearX : farX;
    const y = i & 2 ? nearY : farY;
    if (!free(req, x, y)) continue;
    out.x = x;
    out.y = y;
    out.docked = true;
    out.room = Infinity;
    return true;
  }
  return false;
}

/**
 * Places a popup: the side of the last frame while it fits, then the preferred side, its opposite and (with
 * `sides: "all"`) the two others, each moved along the anchor's edge to stay in the bounds and off the obstacles;
 * then, with `dock`, a corner. Returns false when nothing fits at the measured size; `out` then holds the side with the
 * most room, moved into the bounds, and that room, for a popup that can shrink.
 */
export function place(req: PlaceRequest, out: Placement): boolean {
  const order = ORDER[req.side];
  const count = req.sides === "all" ? 4 : 2;
  if (req.previous !== undefined && order.indexOf(req.previous) < count) {
    if (trySide(req, req.previous, out)) return true;
  }
  for (let i = 0; i < count; i++) {
    const side = order[i]!;
    if (side !== req.previous && trySide(req, side, out)) return true;
  }
  if (req.dock && tryDock(req, out)) return true;
  // Nothing fits at the measured size: the side with the most room inside the bounds and off what the host draws.
  let side = order[0]!;
  let room = roomBeside(req, side);
  let cross = lastCross;
  for (let i = 1; i < count; i++) {
    const r = roomBeside(req, order[i]!);
    if (r > room) {
      side = order[i]!;
      room = r;
      cross = lastCross;
    }
  }
  const { anchor: a, width: w, height: h, offset } = req;
  const vertical = isVertical(side);
  const size = Math.min(vertical ? h : w, room);
  const main =
    side === "top"
      ? a.y - offset - size
      : side === "bottom"
        ? a.y + a.height + offset
        : side === "left"
          ? a.x - offset - size
          : a.x + a.width + offset;
  out.x = vertical ? cross : main;
  out.y = vertical ? main : cross;
  out.side = side;
  out.docked = false;
  out.room = room;
  return false;
}

let lastCross = 0;

const isVertical = (side: Side): boolean => side === "top" || side === "bottom";

/**
 * How far a popup can reach out from the anchor on `side` (after the offset), across its whole width there, before
 * the bounds or an obstacle that is part of them stop it; 0 when such an obstacle sits right at the anchor's edge. The popup's place along the
 * edge, aligned and moved into the bounds, is left in `lastCross`.
 */
export function roomBeside(req: PlaceRequest, side: Side): number {
  const { anchor: a, bounds: b, width: w, height: h, offset, obstacles } = req;
  const vertical = isVertical(side);
  const crossSize = vertical ? w : h;
  const lo = vertical ? b.x : b.y;
  const hi = Math.max(lo, lo + (vertical ? b.width : b.height) - crossSize);
  const start = vertical ? a.x : a.y;
  const length = vertical ? a.width : a.height;
  const aligned =
    req.align === "start"
      ? start
      : req.align === "end"
        ? start + length - crossSize
        : start + (length - crossSize) / 2;
  const cross = clampTo(aligned, lo, hi);
  lastCross = cross;
  const forward = side === "bottom" || side === "right";
  const edge =
    side === "top"
      ? a.y - offset
      : side === "bottom"
        ? a.y + a.height + offset
        : side === "left"
          ? a.x - offset
          : a.x + a.width + offset;
  let limit =
    side === "top"
      ? b.y
      : side === "bottom"
        ? b.y + b.height
        : side === "left"
          ? b.x
          : b.x + b.width;
  for (let i = 0; i < req.boundaryCount; i++) {
    const o = obstacles[i]!;
    const oCross = vertical ? o.x : o.y;
    const oCrossSize = vertical ? o.width : o.height;
    if (!(oCross < cross + crossSize && cross < oCross + oCrossSize)) continue;
    const oStart = vertical ? o.y : o.x;
    const oEnd = oStart + (vertical ? o.height : o.width);
    if (forward) {
      if (oEnd <= edge) continue;
      limit = Math.min(limit, Math.max(oStart, edge));
    } else {
      if (oStart >= edge) continue;
      limit = Math.max(limit, Math.min(oEnd, edge));
    }
  }
  return Math.max(0, forward ? limit - edge : edge - limit);
}
