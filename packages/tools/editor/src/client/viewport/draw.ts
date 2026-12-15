import type { Vec2 } from "@takten/math";
import type { DebugDraw } from "@takten/render";

import { canvasColor } from "./colors";
import { dashes } from "./dashes";
import { ICON_REACH, type EntityShapes, type Marker } from "./entityShapes";
import { iconLines } from "./icons";
import { entitiesAt } from "./select";
import type { Viewport } from "./types";

/** Pixels from the pointer within which a marker has its full size, and from which on it is small and quiet. */
const NEAR = 12;
const FAR = 60;

export { dashes } from "./dashes";

export interface PlacementGhostBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface PlacementGhost {
  readonly at: Vec2;
  readonly boxes: readonly PlacementGhostBox[];
}

/** Black or white, whichever is easier to see on the background. */
export function inkOn(background: number): number {
  const [r, g, b] = [background >> 16, (background >> 8) & 0xff, background & 0xff];
  return 0.3 * r + 0.59 * g + 0.11 * b > 128 ? 0x000000 : 0xffffff;
}

/** Draws a world-space snapped placement ghost preview for dragged assets and prefabs. */
export function drawPlacementGhost(
  debug: DebugDraw,
  { pixel }: Pick<Viewport, "pixel">,
  { at, boxes }: PlacementGhost,
): void {
  const cross = 12 * pixel;
  debug.line(at.x - cross, at.y, at.x + cross, at.y, {
    color: canvasColor.accent,
    alpha: 0.9,
    width: 1,
  });
  debug.line(at.x, at.y - cross, at.x, at.y + cross, {
    color: canvasColor.accent,
    alpha: 0.9,
    width: 1,
  });
  debug.circle(at.x, at.y, 3 * pixel, {
    color: canvasColor.accent,
    alpha: 0.95,
    fill: true,
  });
  for (const box of boxes) {
    debug.rect(box.x, box.y, box.width, box.height, {
      color: canvasColor.accent,
      alpha: 0.14,
      fill: true,
    });
    const points = [
      box.x,
      box.y,
      box.x + box.width,
      box.y,
      box.x + box.width,
      box.y + box.height,
      box.x,
      box.y + box.height,
    ];
    for (const dash of dashes({ points, closed: true }, pixel)) {
      debug.line(...dash, { color: canvasColor.accent, alpha: 0.85, width: 1.5 });
    }
  }
  debug.text(at.x + 10 * pixel, at.y + 10 * pixel, `${Math.round(at.x)}, ${Math.round(at.y)}`, {
    color: canvasColor.accent,
    size: 11,
  });
}

const TRANSFORM_TOOLS: ReadonlySet<string> = new Set(["move", "rotate", "scale"]);

/** Selection, hover pre-selection, outlines, pivot crosshairs and markers on top of what the game draws. */
export function drawEntities(
  debug: DebugDraw,
  viewport: Viewport,
  shapes: EntityShapes,
  background: number,
  marks: readonly string[],
  pointer: Vec2 | null,
  options: {
    readonly dragging?: boolean;
    readonly activeTool?: string;
    readonly hoveringHandle?: boolean;
  } = {},
): void {
  const { pixel, selection } = viewport;
  const ink = inkOn(background);
  const selected = new Set(selection);
  const isDragging = options.dragging === true;
  const isHoveringHandle = options.hoveringHandle === true;
  const showPivotCrosshair =
    options.activeTool !== undefined && TRANSFORM_TOOLS.has(options.activeTool);

  for (const id of shapes.alwaysShown()) {
    if (selected.has(id)) continue;
    for (const { points, closed } of shapes.outlines(id)) {
      debug.path(points, closed, { color: ink, alpha: 0.45, width: 2 });
    }
  }
  if (pointer !== null && !isDragging && !isHoveringHandle) {
    const [hovered] = entitiesAt({ editor: viewport.editor, shapes }, pointer).under;
    if (
      hovered !== undefined &&
      !selected.has(hovered) &&
      !shapes.isBackground(hovered) &&
      shapes.isEligible(hovered)
    ) {
      const corners = shapes.frame(hovered);
      if (corners) {
        const points = corners.flatMap(({ x, y }) => [x, y]);
        debug.path(points, true, { color: canvasColor.mark, alpha: 0.75, width: 1 });
      }
      for (const { points, closed } of shapes.outlines(hovered)) {
        debug.path(points, closed, { color: canvasColor.mark, alpha: 0.6, width: 1 });
      }
    }
  }
  for (const id of marks) {
    if (!shapes.isVisible(id)) continue;
    const corners = shapes.frame(id);
    if (!corners) continue;
    const points = corners.flatMap(({ x, y }) => [x, y]);
    debug.path(points, true, { color: canvasColor.mark, alpha: 0.15, fill: true });
    debug.path(points, true, { color: canvasColor.mark, width: 2 });
  }
  for (const id of selection) {
    if (!shapes.isEligible(id)) continue;
    const corners = shapes.frame(id);
    if (corners) {
      const points = corners.flatMap(({ x, y }) => [x, y]);
      debug.path(points, true, { color: canvasColor.accent, width: 2 });
    }
    for (const { points, closed } of shapes.outlines(id)) {
      debug.path(points, closed, { color: canvasColor.accent, alpha: 0.7, width: 1.5 });
    }
    for (const outline of shapes.outlines(id, "collision")) {
      for (const dash of dashes(outline, pixel)) {
        debug.line(...dash, { color: canvasColor.collision, width: 1.5 });
      }
    }
    if (showPivotCrosshair && typeof shapes.matrix === "function") {
      const mat = shapes.matrix(id);
      if (mat) {
        drawPivotCrosshair(debug, mat.tx, mat.ty, pixel, ink);
      }
    }
  }
  for (const marker of shapes.markers()) {
    drawMarker(debug, marker, pixel, {
      ink,
      background,
      isSelected: marker.ids.some((id) => selected.has(id)),
      pointer,
    });
  }
}

function drawMarker(
  debug: DebugDraw,
  { ids, x, y, icon }: Marker,
  pixel: number,
  look: {
    readonly ink: number;
    readonly background: number;
    readonly isSelected: boolean;
    readonly pointer: Vec2 | null;
  },
): void {
  const { ink, background, isSelected, pointer } = look;
  const distance = pointer ? Math.hypot(pointer.x - x, pointer.y - y) / pixel : Infinity;
  const near = isSelected ? 1 : Math.min(1, Math.max(0, (FAR - distance) / (FAR - NEAR)));
  const size = (0.8 + 0.2 * near) * pixel;
  const color = isSelected ? 0xffffff : ink;
  const plate = isSelected ? canvasColor.accent : background;
  const alpha = isSelected ? 1 : 0.6 + 0.4 * near;
  debug.circle(x, y, ICON_REACH * size, { color: plate, alpha, fill: true });
  for (const line of iconLines(icon)) {
    const points = line.map((v, i) => (i % 2 === 0 ? x : y) + v * size);
    debug.path(points, false, { color, width: 1.1 + 0.3 * near, alpha });
  }
  if (ids.length === 1) return;
  const text = String(ids.length);
  const [left, top] = [x + 5 * pixel, y - 15 * pixel];
  debug.rect(left, top, (6 + 6 * text.length) * pixel, 13 * pixel, {
    color: plate,
    alpha,
    fill: true,
  });
  debug.text(left + 3 * pixel, top + pixel, text, { color, alpha, size: 10 });
}

function drawPivotCrosshair(
  debug: DebugDraw,
  x: number,
  y: number,
  pixel: number,
  ink: number,
): void {
  const inner = 3.5 * pixel;
  const outer = 7.5 * pixel;
  const ringRadius = 3 * pixel;
  const ticks: readonly [number, number, number, number][] = [
    [x - outer, y, x - inner, y],
    [x + inner, y, x + outer, y],
    [x, y - outer, x, y - inner],
    [x, y + inner, x, y + outer],
  ];
  debug.circle(x, y, ringRadius, { color: ink, alpha: 0.45, width: 3 });
  for (const [x1, y1, x2, y2] of ticks) {
    debug.line(x1, y1, x2, y2, { color: ink, alpha: 0.45, width: 3 });
  }
  debug.circle(x, y, ringRadius, { color: canvasColor.accent, alpha: 0.95, width: 1.5 });
  for (const [x1, y1, x2, y2] of ticks) {
    debug.line(x1, y1, x2, y2, { color: canvasColor.accent, alpha: 0.95, width: 1.5 });
  }
}
