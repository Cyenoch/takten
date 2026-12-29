import { isNullEntity, Read, type EntityId, type World } from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { mat2d, v2, type Mat2d, type Rect, type Vec2 } from "@takten/math";
import {
  FRAME_ORDER,
  Render,
  requireView2D,
  worldToScreen,
  type View2D,
  type RenderSize,
} from "@takten/render";
import { ChildOf, Transform2D, worldPositionNow } from "@takten/transform";

import { Camera2D, CameraShake, CameraTarget, CameraZone } from "./components";
import { provideCamera } from "./layer";
import { LocalCamera, type LocalCameraApi, type LocalChoice } from "./local";
import {
  renderedView,
  type ViewAddress,
  basePixelsPerUnit,
  freeEdges,
  viewportOf,
  boundsOf,
  cameraView,
  cameraViewRect,
  clampToBounds,
  combineEdges,
  NO_INSETS,
  normalizeInsets,
  outside,
  viewWorldRect,
  type CameraViewRectOptions,
  type Insets,
  type Pose,
  type WorldViewRect,
} from "./view";
import { frameGroup, viewsFrame } from "./views";
import { visibilityFrame, VisibilityNotifier, VisibilityTracker } from "./visibility";

export { Camera2D, CameraShake, CameraTarget, CameraZone, FovMode } from "./components";
export { CameraRig3D, cameraShot3D, type CameraShot3D } from "./rig3d";
export type { SpatialRange } from "@takten/render";
export { Camera3D, camera3D, setCameraShot3D, spatialViewsForPreparation } from "./camera3d";
export {
  LocalCamera,
  SHAKES,
  type Blend,
  type CameraImpulse3D,
  type OrbitInput,
  type Subject3D,
  type CameraMotionOptions,
  type ImpactOptions,
  type LocalCameraApi,
  type ShakePreset,
  type VisualShake,
} from "./local";
export {
  applySplitScreenLayout,
  computeSplitScreenLayout,
  type NormalizedRect,
  type SplitDivider,
  type SplitScreenLayout,
  type SplitScreenOptions,
} from "./splitScreen";
export {
  preparedView,
  renderedView,
  type ViewAddress,
  cameraView,
  cameraViewRect,
  viewWorldRect,
  type Bounds,
  type CameraViewRectOptions,
  type Insets,
  type Pose,
  type ViewWorldRectOptions,
  type WorldViewRect,
} from "./view";
export {
  Visibility,
  VisibilityNotifier,
  VisibilityNotifier3D,
  type VisibilityApi,
  type VisibilityChange,
  type VisibilityChange3D,
} from "./visibility";

/** What `limitToLayer` reads of a layer of `@takten/tilemap`. */
export interface TiledLayer {
  readonly entity: EntityId;
  /** In cells. */
  readonly drawnBox: Rect | undefined;
  readonly grid: { boundsOf(x: number, y: number, columns: number, rows: number): Rect };
  readonly source: { readonly offsetX: number; readonly offsetY: number };
  matrixNow(): Readonly<Mat2d>;
}

export interface CameraWorldRectOptions extends Omit<
  CameraViewRectOptions,
  "camera" | "cameraWorld"
> {}

/**
 * Authoritative world-space view rectangle for a `Camera2D` entity in `world`, derived from its simulation
 * `Transform2D`, `Camera2D` projection (`offsetX`/`offsetY`, `zoom`, `rotation`, `viewHeight`, `fovMode`,
 * `minVisibleWorldSpan`, `viewport*`, `bounded` limits), and optional HUD/safe-area insets.
 */
export function cameraWorldRect(
  world: World,
  camera: EntityId,
  size: Pick<RenderSize, "width" | "height">,
  options: CameraWorldRectOptions = {},
): WorldViewRect {
  if (!world.has(camera, Camera2D)) {
    throw new Error(`[camera] entity ${camera} has no Camera2D`);
  }
  if (!world.has(camera, Transform2D)) {
    throw new Error(`[camera] entity ${camera} has no Transform2D`);
  }
  const cam = world.get(camera, Camera2D);
  const pos = worldPositionNow(world, camera, { x: 0, y: 0 });
  const pose: Pose = {
    x: pos.x + cam.offsetX,
    y: pos.y + cam.offsetY,
    zoom: cam.zoom,
    rotation: cam.rotation,
  };
  return cameraViewRect(cam, pose, size, {
    ...options,
    camera,
    cameraWorld: world,
    bounds: options.bounds ?? boundsOf(cam),
  });
}

/**
 * Project an explicit pre-display pose in logical canvas coordinates.
 * The camera supplies its normalized viewport, pixel grid, lens and bounds.
 */
export function provisionalView2D(
  world: World,
  camera: EntityId,
  pose: Pose & { readonly members?: readonly EntityId[] },
  size: Pick<RenderSize, "width" | "height">,
  local?: Pick<LocalCameraApi, "insets" | "getInsets" | "insetsCoverOutside">,
): View2D {
  const cam = world.get(camera, Camera2D);
  const insets = normalizeInsets(local?.insets);
  const viewportInsets = normalizeInsets(local?.getInsets(camera), "viewportInsets");
  if (cam.group && pose.members) {
    const viewport = viewportOf(cam, size);
    const edges = combineEdges(freeEdges(viewport, size, insets), viewportInsets);
    const members = pose.members.flatMap((id) => {
      if (!world.has(id, CameraTarget)) return [];
      const target = world.get(id, CameraTarget);
      if (target.group !== cam.group) return [];
      const point = worldPositionNow(world, id, { x: 0, y: 0 });
      return [{ ...point, r: target.radius, weight: target.weight }];
    });
    const framed = frameGroup(cam, members, {
      width: viewport.width - edges.left - edges.right,
      height: viewport.height - edges.top - edges.bottom,
      scale: basePixelsPerUnit(cam, viewport.width, viewport.height, camera),
    });
    if (framed) pose = { ...framed.look, zoom: framed.zoom, rotation: cam.rotation };
  }
  return cameraView(cam, pose, size, {
    camera,
    cameraWorld: world,
    bounds: boundsOf(cam),
    insets,
    viewportInsets,
    insetsCoverOutside: local?.insetsCoverOutside,
  });
}

export function worldToViewport(view: View2D, x: number, y: number): Vec2 {
  const pixel = worldToScreen(view, x, y);
  pixel.x -= view.viewport.x;
  pixel.y -= view.viewport.y;
  return pixel;
}

export interface RenderedViewWorldRectOptions extends ViewAddress {
  /** Additional canvas-wide inset margins in logical pixels, combined via max with `LocalCamera.insets`. */
  readonly insets?: Partial<Insets>;
  /** Additional viewport-local inset margins in logical pixels, combined via max with `LocalCamera.getInsets(camera)`. */
  readonly viewportInsets?: Partial<Insets>;
  /** Inset margins in world units, measured inward along each camera axis. */
  readonly worldInsets?: Partial<Insets>;
  /**
   * When true (the default), trims the rect by `LocalCamera` insets and any supplied `insets`/`viewportInsets`.
   * Pass `false` to return the full rendered viewport rect.
   */
  readonly safeArea?: boolean;
}

/**
 * Authoritative world-space view rectangle for the view currently rendered by `Render` (including `LocalCamera`
 * follow, blend, shake, `CameraZone`, `Camera2D.group` framing, and `LocalCamera` safe-area/HUD insets).
 * Returns `undefined` if `Render` is absent or the requested destination has no published view.
 */
export function renderedViewWorldRect(
  app: App,
  options: RenderedViewWorldRectOptions = {},
): WorldViewRect | undefined {
  const render = app.tryGet(Render);
  if (!render) return undefined;
  const view =
    renderedView(app, options) ??
    (options.camera === undefined &&
    options.world === undefined &&
    options.destination === undefined &&
    isNullEntity(render.views[0]!.camera)
      ? render.views[0]
      : undefined);
  if (!view) return undefined;
  const safeArea = options.safeArea ?? true;
  const texture = typeof options.destination === "number";
  const choices = texture ? undefined : (app.tryGet(LocalCamera) as LocalChoice | undefined);
  const local =
    choices && view.cameraWorld && view.cameraWorld !== app.world ? choices.presentation : choices;
  const extraInsets = normalizeInsets(options.insets, "insets");
  const extraViewportInsets = normalizeInsets(options.viewportInsets, "viewportInsets");
  const insets = safeArea
    ? local
      ? combineEdges(normalizeInsets(local.insets, "LocalCamera.insets"), extraInsets)
      : extraInsets
    : NO_INSETS;
  const viewportInsets = safeArea
    ? local
      ? combineEdges(
          normalizeInsets(local.getInsets(view.camera), "LocalCamera.viewportInsets"),
          extraViewportInsets,
        )
      : extraViewportInsets
    : NO_INSETS;
  return viewWorldRect(requireView2D(view), {
    insets,
    viewportInsets,
    canvasSize: texture ? undefined : render.size,
    ...(options.worldInsets !== undefined && { worldInsets: options.worldInsets }),
  });
}

/** Limits a camera to the part of a tile layer that has tiles in its map, where the layer is now. */
export function limitToLayer(world: World, camera: EntityId, layer: TiledLayer): void {
  const cells = layer.drawnBox;
  if (!cells)
    throw new Error(`[camera] tile layer ${layer.entity} has no tiles to limit a camera to`);
  const box = layer.grid.boundsOf(cells.x, cells.y, cells.width, cells.height);
  const left = box.x + layer.source.offsetX;
  const top = box.y + layer.source.offsetY;
  const matrix = layer.matrixNow();
  const corners = [left, left + box.width].flatMap((x) =>
    [top, top + box.height].map((y) => mat2d.transformPoint({ x: 0, y: 0 }, matrix, x, y)),
  );
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  world.set(camera, Camera2D, {
    bounded: true,
    minX: Math.min(...xs),
    minY: Math.min(...ys),
    maxX: Math.max(...xs),
    maxY: Math.max(...ys),
  });
}

function followSystem(app: App) {
  const world = app.world;
  const q = world.query(Read(Camera2D), Transform2D);
  const [cam, pos] = q.cursors;
  const target: Vec2 = { x: 0, y: 0 };
  const centre: Vec2 = { x: 0, y: 0 };
  return (_world: World, dt: number) => {
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      const following = world.has(cam.follow, Transform2D);
      if (!following && !cam.bounded) continue;
      if (!isNullEntity(world.getTarget(e, ChildOf))) {
        throw new Error(
          `[camera] entity ${e}: a camera with "follow" or "bounded" cannot have a ChildOf parent`,
        );
      }
      v2.set(centre, pos.x, pos.y);
      if (following) {
        worldPositionNow(world, cam.follow, target);
        // Implicit Euler: stable for any smoothing, exact at 0, and plain arithmetic.
        const share = dt / (cam.smoothing + dt);
        centre.x += outside(target.x - centre.x, cam.deadZoneX) * share;
        centre.y += outside(target.y - centre.y, cam.deadZoneY) * share;
      }
      clampToBounds(centre, boundsOf(cam), centre.x, centre.y, 0, 0);
      pos.x = centre.x;
      pos.y = centre.y;
    }
  };
}

/** Follow runs in its own phase right before `last`, after every phase that moves entities, whatever the order of plugins. */
export const cameraPlugin: Plugin = {
  name: "camera",
  requires: ["transform"],
  build(b) {
    provideCamera(
      b.component(Camera2D, CameraShake, CameraTarget, CameraZone, VisibilityNotifier),
      () => new VisibilityTracker(),
    )
      .phase("camera", { before: "last" })
      .system("camera", "camera.follow", followSystem)
      .presentationFrame("camera.views", viewsFrame, FRAME_ORDER.views)
      .presentationFrame("camera.visibility", visibilityFrame, FRAME_ORDER.views + 1);
  },
};
