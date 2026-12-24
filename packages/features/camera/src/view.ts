import { NULL_ENTITY, type EntityId, type ReadonlyCursor, type World } from "@takten/ecs";
import { detAtan2, detHypot, v2, type Rect, type Vec2 } from "@takten/math";
import type { App } from "@takten/core";
import {
  Render,
  worldOfCamera,
  type View,
  screenToWorld,
  view2D,
  type RenderSize,
  type View2D,
} from "@takten/render";

import { FovMode, type Camera2D, type CameraShake } from "./components";

export interface ViewAddress {
  readonly world?: World;
  readonly camera?: EntityId;
  /** Texture handle or the canvas (default). */
  readonly destination?: number | "canvas";
}

function selectView(
  app: App,
  { world, camera, destination = "canvas" }: ViewAddress,
  phase: "prepared" | "displayed",
): View | undefined {
  const render = app.tryGet(Render);
  if (!render) return;
  const matches = (v: View) =>
    (camera === undefined || v.camera === camera) &&
    (world === undefined || worldOfCamera(v, app.world) === world);
  if (destination === "canvas") {
    const views = phase === "prepared" ? render.views : render.displayedViews;
    return views.find(matches);
  }
  if (phase === "prepared") {
    return render.targetViews.find(
      (target) => target.texture === destination && matches(target.view),
    )?.view;
  }
  const view = render.displayedTarget(destination);
  return view && matches(view) ? view : undefined;
}

/** Select a candidate after views are prepared, before layout and drawing. */
export function preparedView(app: App, address: ViewAddress = {}): View | undefined {
  return selectView(app, address, "prepared");
}

/** Select the last successful pass. No selection returns the primary canvas view. */
export function renderedView(app: App, address: ViewAddress = {}): View | undefined {
  return selectView(app, address, "displayed");
}

export type CameraCursor = ReadonlyCursor<(typeof Camera2D)["schema"]>;
type ShakeCursor = ReadonlyCursor<(typeof CameraShake)["schema"]>;

/** Where a view looks, how close and turned how far: what a blend between two cameras goes between. */
export interface Pose {
  readonly x: number;
  readonly y: number;
  /** Takes the place of `Camera2D.zoom`; `viewHeight` still applies. */
  readonly zoom: number;
  readonly rotation: number;
}

/** A rectangle in world units that the view does not leave. */
export interface Bounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export interface ShakeOffset {
  readonly x: number;
  readonly y: number;
  readonly rotation: number;
  readonly insideBounds: boolean;
  readonly maxOffset?: number;
}

export const NO_SHAKE: ShakeOffset = { x: 0, y: 0, rotation: 0, insideBounds: false };

/** Logical pixels along the edges of the canvas. A platform's `safeArea` is one. */
export interface Insets {
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

export const NO_INSETS: Insets = { top: 0, right: 0, bottom: 0, left: 0 };

/** How far `delta` reaches out of [-half, half]; exactly 0 inside, so that a camera at rest stays at rest. */
export const outside = (delta: number, half: number): number =>
  delta - v2.clamp(delta, -half, half);

/** The camera's own bounds, if it has them. */
export const boundsOf = (cam: CameraCursor): Bounds | undefined =>
  cam.bounded ? { minX: cam.minX, minY: cam.minY, maxX: cam.maxX, maxY: cam.maxY } : undefined;

/** Keeps `v` at least `half` away from both limits, or centred when the limits are closer than that. */
function clampAxis(v: number, min: number, max: number, half: number): number {
  if (max - min <= 2 * half) return (min + max) / 2;
  return v2.clamp(v, min + half, max - half);
}

/** Keeps a view that extends `halfW`, `halfH` around (x, y) inside the bounds. */
export function clampToBounds(
  out: Vec2,
  bounds: Bounds | undefined,
  x: number,
  y: number,
  halfW: number,
  halfH: number,
): Vec2 {
  out.x = bounds ? clampAxis(x, bounds.minX, bounds.maxX, halfW) : x;
  out.y = bounds ? clampAxis(y, bounds.minY, bounds.maxY, halfH) : y;
  return out;
}

/** Repeatable noise in [-1, 1] that never repeats a pattern: smooth steps between random values at whole `t`. */
export function valueNoise(channel: number, t: number): number {
  const i = Math.floor(t);
  const f = t - i;
  const s = f * f * (3 - 2 * f);
  return lattice(channel, i) * (1 - s) + lattice(channel, i + 1) * s;
}

/** A random value in [-1, 1] for each whole number. */
function lattice(channel: number, i: number): number {
  let h = Math.imul(i ^ Math.imul(channel + 1, 0x27d4eb2d), 0x9e3779b1);
  h = Math.imul(h ^ (h >>> 15), 0x85ebca6b);
  h ^= h >>> 13;
  return ((h >>> 0) / 0xffffffff) * 2 - 1;
}

/**
 * The shake of a camera with this much trauma, `seconds` into the shaking, plus a kick: squared trauma, so small hits
 * barely move the view and big ones clearly do. Together they never move further than `maxOffset`.
 */
export function shakeOffset(
  shake: ShakeCursor,
  trauma: number,
  seconds: number,
  kick: Readonly<Vec2>,
  maxOffset = shake.maxOffset,
  maxRotation = shake.maxRotation,
): ShakeOffset {
  const strength = trauma * trauma;
  const t = seconds * shake.frequency;
  let x = strength * maxOffset * valueNoise(0, t) + kick.x;
  let y = strength * maxOffset * valueNoise(1, t) + kick.y;
  const length = Math.hypot(x, y);
  if (length > maxOffset) {
    x *= maxOffset / length;
    y *= maxOffset / length;
  }
  return {
    x,
    y,
    rotation: strength * maxRotation * valueNoise(2, t),
    insideBounds: shake.insideBounds,
  };
}

/** The viewport of a camera on a canvas of this size, in logical pixels. */
export const viewportOf = (
  cam: Pick<CameraCursor, "viewportX" | "viewportY" | "viewportWidth" | "viewportHeight">,
  size: Pick<RenderSize, "width" | "height">,
) => ({
  x: cam.viewportX * size.width,
  y: cam.viewportY * size.height,
  width: cam.viewportWidth * size.width,
  height: cam.viewportHeight * size.height,
});

function cameraPrefix(camera: EntityId | undefined): string {
  return camera !== undefined && camera !== NULL_ENTITY
    ? `[camera] entity ${camera}: `
    : "[camera] ";
}

/** Unclamped pixels per world unit at zoom 1 for the given viewport dimensions. */
export function basePixelsPerUnit(
  cam: CameraCursor,
  viewportWidth: number,
  viewportHeight: number,
  camera?: EntityId,
): number {
  const prefix = cameraPrefix(camera);
  if (
    cam.fovMode !== FovMode.Height &&
    cam.fovMode !== FovMode.MinSpan &&
    cam.fovMode !== FovMode.EqualArea
  ) {
    throw new Error(`${prefix}unknown fovMode ${cam.fovMode}`);
  }
  if (!Number.isFinite(cam.viewHeight) || cam.viewHeight < 0) {
    throw new Error(`${prefix}viewHeight must be >= 0, got ${cam.viewHeight}`);
  }
  if (cam.fovMode !== FovMode.Height && (!Number.isFinite(cam.refAspect) || !(cam.refAspect > 0))) {
    throw new Error(`${prefix}refAspect must be > 0, got ${cam.refAspect}`);
  }
  if (!Number.isFinite(cam.minVisibleWorldSpan) || cam.minVisibleWorldSpan < 0) {
    throw new Error(`${prefix}minVisibleWorldSpan must be >= 0, got ${cam.minVisibleWorldSpan}`);
  }
  if (!(
    Number.isFinite(viewportWidth) &&
    viewportWidth > 0 &&
    Number.isFinite(viewportHeight) &&
    viewportHeight > 0
  )) {
    return 1;
  }
  if (!(cam.viewHeight > 0)) return 1;
  if (cam.fovMode === FovMode.Height) return viewportHeight / cam.viewHeight;
  if (cam.fovMode === FovMode.MinSpan) {
    return Math.min(
      viewportHeight / cam.viewHeight,
      viewportWidth / (cam.viewHeight * cam.refAspect),
    );
  }
  return Math.sqrt(
    (viewportWidth * viewportHeight) / (cam.viewHeight * cam.viewHeight * cam.refAspect),
  );
}

/** Logical pixels per world unit at this zoom, clamped by `minVisibleWorldSpan` when enabled. */
export function pixelsPerUnit(
  cam: CameraCursor,
  viewportWidth: number,
  viewportHeight: number,
  zoom: number,
  camera?: EntityId,
): number {
  if (!Number.isFinite(zoom) || !(zoom > 0)) {
    throw new Error(`${cameraPrefix(camera)}zoom must be > 0, got ${zoom}`);
  }
  const ppu = zoom * basePixelsPerUnit(cam, viewportWidth, viewportHeight, camera);
  if (
    cam.minVisibleWorldSpan > 0 &&
    Number.isFinite(viewportWidth) &&
    viewportWidth > 0 &&
    Number.isFinite(viewportHeight) &&
    viewportHeight > 0
  ) {
    const maxPpu = Math.min(viewportWidth, viewportHeight) / cam.minVisibleWorldSpan;
    return Math.min(ppu, maxPpu);
  }
  return ppu;
}

/** Combines canvas-clipped free edges with per-camera viewport-local insets. */
export function combineEdges(canvasEdges: Insets, viewportInsets: Insets): Insets {
  return {
    left: Math.max(canvasEdges.left, viewportInsets.left),
    top: Math.max(canvasEdges.top, viewportInsets.top),
    right: Math.max(canvasEdges.right, viewportInsets.right),
    bottom: Math.max(canvasEdges.bottom, viewportInsets.bottom),
  };
}

/** The part of a viewport that `insets` on the canvas leave free, as distances from each edge of the viewport. */
export function freeEdges(
  viewport: { x: number; y: number; width: number; height: number },
  size: Pick<RenderSize, "width" | "height">,
  insets: Insets,
): Insets {
  return {
    left: Math.max(0, insets.left - viewport.x),
    top: Math.max(0, insets.top - viewport.y),
    right: Math.max(0, insets.right - (size.width - viewport.x - viewport.width)),
    bottom: Math.max(0, insets.bottom - (size.height - viewport.y - viewport.height)),
  };
}

export interface ViewOptions {
  readonly seat?: number;
  readonly shake?: ShakeOffset;
  readonly camera?: EntityId;
  /** The World of `camera`, where that is not the one of the game. */
  readonly cameraWorld?: World;
  readonly insets?: Insets;
  readonly viewportInsets?: Insets;
  /** Undefined: none. */
  readonly bounds?: Bounds;
  /** The insets may cover what is outside the bounds: only the free part of the view is kept inside them. */
  readonly insetsCoverOutside?: boolean;
}

/** `bounds` grown by what `free` leaves covered at a zoom of `zoom`, along the world axes. */
const widened = (bounds: Bounds, free: Insets, zoom: number): Bounds => ({
  minX: bounds.minX - free.left / zoom,
  minY: bounds.minY - free.top / zoom,
  maxX: bounds.maxX + free.right / zoom,
  maxY: bounds.maxY + free.bottom / zoom,
});

/**
 * The view of a camera in this pose, for a canvas of this size. The point it looks at is in the middle of the part of
 * the viewport that `insets` leave free, unless the bounds keep the view from going there. With `insetsCoverOutside`
 * the bounds keep only that free part inside, so the edge of the map comes out from under a HUD; measured along the
 * world axes, which is exact for a camera that is not turned.
 */
export function cameraView(
  cam: CameraCursor,
  pose: Pose,
  size: Pick<RenderSize, "width" | "height">,
  {
    shake = NO_SHAKE,
    camera = NULL_ENTITY,
    seat,
    cameraWorld,
    insets = NO_INSETS,
    viewportInsets = NO_INSETS,
    bounds: own,
    insetsCoverOutside = false,
  }: ViewOptions = {},
  onFramed?: (pose: Pose) => void,
): View2D {
  const viewport = viewportOf(cam, size);
  const zoom = pixelsPerUnit(cam, viewport.width, viewport.height, pose.zoom, camera);
  let rotation = pose.rotation + shake.rotation;
  const extent = (angle: number) => {
    const cos = Math.abs(Math.cos(angle));
    const sin = Math.abs(Math.sin(angle));
    return {
      halfW: (viewport.width * cos + viewport.height * sin) / (2 * zoom),
      halfH: (viewport.width * sin + viewport.height * cos) / (2 * zoom),
    };
  };
  const cos = Math.cos(pose.rotation);
  const sin = Math.sin(pose.rotation);
  const { halfW, halfH } = extent(pose.rotation);
  const free = combineEdges(freeEdges(viewport, size, insets), viewportInsets);
  const bounds = own && insetsCoverOutside ? widened(own, free, zoom) : own;
  // From the middle of the viewport to the middle of its free part, in world units.
  const dx = (free.left - free.right) / (2 * zoom);
  const dy = (free.top - free.bottom) / (2 * zoom);
  const centre = clampToBounds(
    { x: 0, y: 0 },
    bounds,
    pose.x - (cos * dx - sin * dy),
    pose.y - (sin * dx + cos * dy),
    halfW,
    halfH,
  );
  let { x: shakeX, y: shakeY } = shake;
  if (cam.pixelSize > 0 && cam.pixelSnap) {
    const step = cam.pixelSize;
    const snap = (v: number) => Math.round(v / step) * step;
    // At the bounds it stays where they are, also between two pixels.
    clampToBounds(centre, bounds, snap(centre.x), snap(centre.y), halfW, halfH);
    shakeX = snap(shakeX);
    shakeY = snap(shakeY);
    if (shake.maxOffset !== undefined && Math.hypot(shakeX, shakeY) > shake.maxOffset) {
      // Rounding up would exceed the angular cap. Keep the motion on the pixel grid.
      shakeX = Math.trunc(shake.x / step) * step;
      shakeY = Math.trunc(shake.y / step) * step;
    }
  }
  // Store the clamped pre-shake focus in the same coordinates as the next pose.
  onFramed?.({
    x: centre.x + cos * dx - sin * dy,
    y: centre.y + sin * dx + cos * dy,
    zoom: zoom / basePixelsPerUnit(cam, viewport.width, viewport.height, camera),
    rotation: pose.rotation,
  });
  if (shake.insideBounds && bounds) {
    let shaken = extent(rotation);
    if (
      2 * shaken.halfW > bounds.maxX - bounds.minX ||
      2 * shaken.halfH > bounds.maxY - bounds.minY
    ) {
      // Turned, the view would not fit: its corners would show what is outside.
      rotation = pose.rotation;
      shaken = { halfW, halfH };
    }
    clampToBounds(centre, bounds, centre.x + shakeX, centre.y + shakeY, shaken.halfW, shaken.halfH);
  } else v2.set(centre, centre.x + shakeX, centre.y + shakeY);
  return view2D({
    x: centre.x,
    y: centre.y,
    zoom,
    rotation,
    viewport,
    clearColor: cam.clearColor,
    seat,
    camera,
    ...(cameraWorld && { cameraWorld }),
    layerMask: cam.layerMask,
    pixelSize: cam.pixelSize,
  });
}

/** World-space bounds and corners of a camera view or its HUD-safe inner region. */
export interface WorldViewRect extends Rect, Bounds {
  /** Center of the view rect in world units. */
  readonly center: Vec2;
  /** Effective logical pixels per world unit for this view. */
  readonly zoom: number;
  /** Effective view rotation in radians. */
  readonly rotation: number;
  /** World-space positions of the 4 corners: [topLeft, topRight, bottomRight, bottomLeft]. */
  readonly corners: readonly [Vec2, Vec2, Vec2, Vec2];
  /** Screen-space rectangle (in logical canvas pixels) projected into world space. */
  readonly screenRect: Rect;
}

export interface ViewWorldRectOptions {
  /**
   * Screen-space inset margins in logical pixels, measured inward from each edge of `view.viewport`.
   * When `canvasSize` is also given, `insets` are treated as canvas-wide margins (such as `LocalCamera.insets` or
   * `platform.getViewport().safeArea`) and clipped to `view.viewport` via `freeEdges`.
   */
  readonly insets?: Partial<Insets>;
  /** Additional viewport-local insets in logical pixels, combined via max with `insets`. */
  readonly viewportInsets?: Partial<Insets>;
  /** Canvas dimensions in logical pixels; when provided, `insets` are clipped from canvas edges to `view.viewport`. */
  readonly canvasSize?: Pick<RenderSize, "width" | "height">;
  /** Inset margins in world units, measured inward along each camera axis from the edges of the view. */
  readonly worldInsets?: Partial<Insets>;
}

export interface CameraViewRectOptions extends Omit<ViewOptions, "insets" | "viewportInsets"> {
  /** Canvas-wide inset margins in logical pixels (such as `safeArea` or a permanent HUD band). */
  readonly insets?: Partial<Insets>;
  /** Viewport-local inset margins in logical pixels, combined via max with clipped `insets`. */
  readonly viewportInsets?: Partial<Insets>;
  /** Inset margins in world units, measured inward along each camera axis. */
  readonly worldInsets?: Partial<Insets>;
  /**
   * When true (the default), the returned rect covers only the area left free by `insets` and `viewportInsets`.
   * Pass `false` to return the full viewport rect while still applying `insets` to camera framing.
   */
  readonly safeArea?: boolean;
}

function checkMargin(name: string, value: number): number {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`[camera] ${name} must be finite and >= 0, got ${value}`);
  }
  return value;
}

/** Normalizes partial insets and validates that every supplied margin is finite and non-negative. */
export function normalizeInsets(insets?: Partial<Insets>, label = "insets"): Insets {
  if (!insets) return NO_INSETS;
  return {
    top: insets.top === undefined ? 0 : checkMargin(`${label}.top`, insets.top),
    right: insets.right === undefined ? 0 : checkMargin(`${label}.right`, insets.right),
    bottom: insets.bottom === undefined ? 0 : checkMargin(`${label}.bottom`, insets.bottom),
    left: insets.left === undefined ? 0 : checkMargin(`${label}.left`, insets.left),
  };
}

/**
 * Authoritative world-space view rectangle derived from a `View2D` using the exact same projection matrix and
 * `screenToWorld` transform used by rendering.
 */
export function viewWorldRect(view: View2D, options: ViewWorldRectOptions = {}): WorldViewRect {
  const { a, b, c, d } = view.matrix;
  const zoom = detHypot(a, b);
  if (!(zoom > 0) || !Number.isFinite(zoom) || !(a * d - b * c > 0)) {
    throw new Error("[camera] viewWorldRect requires a valid non-singular View2D matrix");
  }
  const rotation = detAtan2(c, a);
  const rawInsets = normalizeInsets(options.insets, "insets");
  const rawViewportInsets = normalizeInsets(options.viewportInsets, "viewportInsets");
  const clipped = options.canvasSize
    ? freeEdges(view.viewport, options.canvasSize, rawInsets)
    : rawInsets;
  const pxInsets = combineEdges(clipped, rawViewportInsets);
  const wInsets = normalizeInsets(options.worldInsets, "worldInsets");

  const left = pxInsets.left + wInsets.left * zoom;
  const right = pxInsets.right + wInsets.right * zoom;
  const top = pxInsets.top + wInsets.top * zoom;
  const bottom = pxInsets.bottom + wInsets.bottom * zoom;

  const vp = view.viewport;
  const vpW = Math.max(0, vp.width);
  const vpH = Math.max(0, vp.height);
  const midX = v2.clamp(vp.x + (vpW + left - right) / 2, vp.x, vp.x + vpW);
  const midY = v2.clamp(vp.y + (vpH + top - bottom) / 2, vp.y, vp.y + vpH);
  const halfW = Math.max(0, (vpW - left - right) / 2);
  const halfH = Math.max(0, (vpH - top - bottom) / 2);
  const sx0 = midX - halfW;
  const sx1 = midX + halfW;
  const sy0 = midY - halfH;
  const sy1 = midY + halfH;
  const screenRect: Rect = { x: sx0, y: sy0, width: sx1 - sx0, height: sy1 - sy0 };

  const tl = screenToWorld(view, sx0, sy0);
  const tr = screenToWorld(view, sx1, sy0);
  const br = screenToWorld(view, sx1, sy1);
  const bl = screenToWorld(view, sx0, sy1);

  const minX = Math.min(tl.x, tr.x, br.x, bl.x);
  const maxX = Math.max(tl.x, tr.x, br.x, bl.x);
  const minY = Math.min(tl.y, tr.y, br.y, bl.y);
  const maxY = Math.max(tl.y, tr.y, br.y, bl.y);

  return {
    x: minX,
    y: minY,
    width: maxX - minX,
    height: maxY - minY,
    minX,
    minY,
    maxX,
    maxY,
    center: { x: (minX + maxX) / 2, y: (minY + maxY) / 2 },
    zoom,
    rotation,
    corners: [tl, tr, br, bl],
    screenRect,
  };
}

/**
 * Authoritative world-space view rectangle for a camera in `pose` on a canvas of `size`, sharing the exact
 * `cameraView` projection, `fovMode`, `minVisibleWorldSpan`, `bounds`, and inset framing.
 */
export function cameraViewRect(
  cam: CameraCursor,
  pose: Pose,
  size: Pick<RenderSize, "width" | "height">,
  options: CameraViewRectOptions = {},
): WorldViewRect {
  const {
    insets: rawInsets,
    viewportInsets: rawViewportInsets,
    worldInsets,
    safeArea = true,
    ...rest
  } = options;
  const insets = normalizeInsets(rawInsets, "insets");
  const viewportInsets = normalizeInsets(rawViewportInsets, "viewportInsets");
  const view = cameraView(cam, pose, size, { ...rest, insets, viewportInsets });
  return viewWorldRect(view, {
    ...(safeArea && { insets, viewportInsets, canvasSize: size }),
    ...(worldInsets !== undefined && { worldInsets }),
  });
}
