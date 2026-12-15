import type { DebugDraw, RenderSize } from "@takten/render";

/** Lines closer together than this many pixels are only noise. */
const MIN_GAP = 12;
/** The grid itself is at least this far apart once nothing is faded. */
const FULL_GAP = 24;

const LINE = 0.055;
/** Every eighth line. */
const EIGHTH = 0.1;
const AXIS = 0.44;

/** Doubles the grid until its lines are far enough apart to see. */
function gridStep(size: number, pixel: number): number {
  let step = size;
  while (step < MIN_GAP * pixel) step *= 2;
  return step;
}

/**
 * How strong the line with this number is when lines are `gap` pixels apart. Those that are left out at the next
 * doubling fade before it, so nothing jumps while zooming.
 */
export function lineAlpha(index: number, gap: number): number {
  if (index === 0) return AXIS;
  const near = Math.min(1, (gap - MIN_GAP) / (FULL_GAP - MIN_GAP));
  if (index % 16 === 0) return EIGHTH;
  if (index % 8 === 0) return LINE + (EIGHTH - LINE) * near;
  return index % 2 === 0 ? LINE : LINE * near;
}

/** It lies over the pictures and has to stay weaker than them. */
export function drawGrid(
  debug: DebugDraw,
  camera: { readonly x: number; readonly y: number; readonly zoom: number },
  { width, height }: RenderSize,
  size: number,
  color: number,
): void {
  const { zoom } = camera;
  const step = gridStep(size, 1 / zoom);
  // Zoomed out it is less about single lines.
  const strength = 0.6 + 0.4 * Math.min(1, (size * zoom) / FULL_GAP);
  const halfWidth = width / zoom / 2;
  const halfHeight = height / zoom / 2;
  const [left, right] = [camera.x - halfWidth, camera.x + halfWidth];
  const [top, bottom] = [camera.y - halfHeight, camera.y + halfHeight];
  const style = (index: number) => ({
    color,
    alpha: lineAlpha(index, step * zoom) * strength,
    width: 1,
  });
  for (let i = Math.ceil(left / step); i * step <= right; i++) {
    debug.line(i * step, top, i * step, bottom, style(i));
  }
  for (let i = Math.ceil(top / step); i * step <= bottom; i++) {
    debug.line(left, i * step, right, i * step, style(i));
  }
}
