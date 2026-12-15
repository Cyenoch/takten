import type { EntityId } from "@takten/ecs";
import type { App } from "@takten/core";
import { mat2d, type Mat2d, type Vec2 } from "@takten/math";
import { Render } from "@takten/render";
import { NineSlice, Sprite, TilingSprite } from "@takten/sprite";

/** Pixels on screen within which an axis snaps to 0, 0.5 or 1. */
export const ANCHOR_SNAP_REACH = 6;
const PRESET_AXIS = [0, 0.5, 1] as const;
const MATCH_EPSILON = 1e-4;

export interface AnchorPlace {
  readonly index: number;
  readonly x: number;
  readonly y: number;
}

/** Nine standard positions in reading order: top-left to bottom-right. */
export const ANCHOR_PLACES: readonly AnchorPlace[] = [
  { index: 0, x: 0, y: 0 },
  { index: 1, x: 0.5, y: 0 },
  { index: 2, x: 1, y: 0 },
  { index: 3, x: 0, y: 0.5 },
  { index: 4, x: 0.5, y: 0.5 },
  { index: 5, x: 1, y: 0.5 },
  { index: 6, x: 0, y: 1 },
  { index: 7, x: 0.5, y: 1 },
  { index: 8, x: 1, y: 1 },
];

export interface SpriteSize {
  readonly width: number;
  readonly height: number;
}

/** Matching preset index (0–8), or -1 if the anchor is not on one of the nine places. */
export function anchorPlaceIndex(x: number, y: number): number {
  return ANCHOR_PLACES.findIndex(
    (place) => Math.abs(place.x - x) <= MATCH_EPSILON && Math.abs(place.y - y) <= MATCH_EPSILON,
  );
}

/** Drawn size of a Sprite entity in its local units; null when nothing measurable is drawn. */
export function spriteSizeOf(app: App, entity: EntityId): SpriteSize | null {
  const { world } = app;
  if (!app.components.has(Sprite.name) || !world.has(entity, Sprite)) return null;
  const sprite = world.get(entity, Sprite);
  const sized =
    app.components.has(NineSlice.name) && world.has(entity, NineSlice)
      ? world.get(entity, NineSlice)
      : app.components.has(TilingSprite.name) && world.has(entity, TilingSprite)
        ? world.get(entity, TilingSprite)
        : app.get(Render).textureSize(sprite.texture);
  if (!sized || sized.width <= 0 || sized.height <= 0) return null;
  return { width: sized.width, height: sized.height };
}

/** Local-to-world matrix of a Sprite's texture space, accounting for flipX/flipY around the origin. */
export function imageMatrix(matrix: Readonly<Mat2d>, flipX: boolean, flipY: boolean): Mat2d {
  return {
    a: flipX ? -matrix.a : matrix.a,
    b: flipX ? -matrix.b : matrix.b,
    c: flipY ? -matrix.c : matrix.c,
    d: flipY ? -matrix.d : matrix.d,
    tx: matrix.tx,
    ty: matrix.ty,
  };
}

export const isInvertible = (m: Readonly<Mat2d>): boolean => m.a * m.d - m.b * m.c !== 0;

/** Where one of the nine places of the sprite sits in world coordinates. */
export function placeInWorld(
  matrix: Readonly<Mat2d>,
  size: SpriteSize,
  anchor: Vec2,
  place: Vec2,
): Vec2 {
  const lx = (place.x - anchor.x) * size.width;
  const ly = (place.y - anchor.y) * size.height;
  return mat2d.transformPoint({ x: 0, y: 0 }, matrix, lx, ly);
}

/** Whether a world point lies inside the sprite's current image rectangle (with an optional pixel margin). */
export function pointOnSprite(
  matrix: Readonly<Mat2d>,
  size: SpriteSize,
  anchor: Vec2,
  point: Vec2,
  marginWorld = 0,
): boolean {
  if (!isInvertible(matrix)) return false;
  const inv = mat2d.invert(mat2d.identity(), matrix);
  const local = mat2d.transformPoint({ x: 0, y: 0 }, inv, point.x, point.y);
  const scaleX = Math.hypot(matrix.a, matrix.b) || 1;
  const scaleY = Math.hypot(matrix.c, matrix.d) || 1;
  const padX = marginWorld / scaleX;
  const padY = marginWorld / scaleY;
  const left = -anchor.x * size.width - padX;
  const top = -anchor.y * size.height - padY;
  return (
    local.x >= left &&
    local.x <= left + size.width + 2 * padX &&
    local.y >= top &&
    local.y <= top + size.height + 2 * padY
  );
}

const tidy = (value: number): number => Number(value.toFixed(6)) + 0;

function snapAxis(
  raw: number,
  extent: number,
  worldScale: number,
  pixel: number,
  free: boolean,
): { readonly value: number; readonly preset: number | null } {
  if (free) return { value: tidy(raw), preset: null };
  // Check the 9 places first so 0.5 is always reachable even on odd pixel sizes.
  let bestPreset: number | null = null;
  let bestDistance = ANCHOR_SNAP_REACH;
  for (const preset of PRESET_AXIS) {
    const screenDistance = (Math.abs(raw - preset) * extent * worldScale) / pixel;
    if (screenDistance <= bestDistance) {
      bestDistance = screenDistance;
      bestPreset = preset;
    }
  }
  if (bestPreset !== null) return { value: bestPreset, preset: bestPreset };
  // Snap to whole texture pixels.
  return { value: tidy(Math.round(raw * extent) / extent), preset: null };
}

export interface DragAnchorInput {
  readonly startAnchor: Vec2;
  readonly size: SpriteSize;
  /** Flipped local-to-world matrix (`imageMatrix`). */
  readonly matrix: Readonly<Mat2d>;
  readonly from: Vec2;
  readonly to: Vec2;
  readonly pixel: number;
  /** True when Cmd/Ctrl is held: disables snapping to the 9 places and to whole pixels. */
  readonly free: boolean;
}

export interface DragAnchorResult {
  readonly anchorX: number;
  readonly anchorY: number;
  /** Which preset axis (0, 0.5, 1) was snapped to, or null. */
  readonly snapX: number | null;
  readonly snapY: number | null;
}

/**
 * Computes new anchor values when dragging the image from `from` to `to` (world coordinates) while keeping the
 * entity's origin fixed.
 */
export function dragAnchor({
  startAnchor,
  size,
  matrix,
  from,
  to,
  pixel,
  free,
}: DragAnchorInput): DragAnchorResult {
  const inv = mat2d.invert(mat2d.identity(), matrix);
  const start = mat2d.transformPoint({ x: 0, y: 0 }, inv, from.x, from.y);
  const end = mat2d.transformPoint({ x: 0, y: 0 }, inv, to.x, to.y);
  // Moving the image right (+dx) moves the origin left relative to the image (-dx / width).
  const rawX = startAnchor.x - (end.x - start.x) / size.width;
  const rawY = startAnchor.y - (end.y - start.y) / size.height;
  const x = snapAxis(rawX, size.width, Math.hypot(matrix.a, matrix.b), pixel, free);
  const y = snapAxis(rawY, size.height, Math.hypot(matrix.c, matrix.d), pixel, free);
  return { anchorX: x.value, anchorY: y.value, snapX: x.preset, snapY: y.preset };
}
