import type { WorldRef, WorldTag } from "@takten/core";
import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import {
  mat2d,
  rectContains,
  type Affine3D,
  type Mat2d,
  type Rect,
  type Vec2,
  type Vec3,
} from "@takten/math";

/** Identifies a published or target camera view by World tag, full entity ID, seat, and optional texture destination. */
export type ViewRef = WorldRef & { readonly seat: number; readonly destination?: number };

/** Constructs a complete `ViewRef` for `view`, resolving `"game"` vs `"presentation"` against the provided Worlds. */
export function viewRefOf(
  view: View,
  worlds: { readonly game: World; readonly presentation?: World },
  destination?: number,
): ViewRef {
  const world: WorldTag =
    view.cameraWorld !== undefined && view.cameraWorld === worlds.presentation
      ? "presentation"
      : "game";
  const seat = view.seat ?? 0;
  return destination === undefined
    ? { world, entity: view.camera, seat }
    : { world, entity: view.camera, seat, destination };
}

/** True when two `ViewRef`s refer to the exact same World, full camera entity ID, seat, and destination. */
export function sameViewRef(a: ViewRef, b: ViewRef): boolean {
  return (
    a.world === b.world &&
    a.entity === b.entity &&
    a.seat === b.seat &&
    a.destination === b.destination
  );
}

/** Resolves a `ViewRef` against prepared views (or a held target texture) for the current frame. */
export function resolveViewRef(
  render: {
    readonly views: readonly View[];
    targetViewForFrame(texture: number): View | undefined;
  },
  ref: ViewRef,
  worlds: { readonly game: World; readonly presentation?: World },
): View | undefined {
  const targetWorld = ref.world === "presentation" ? worlds.presentation : worlds.game;
  if (!targetWorld) return undefined;
  const matches = (view: View): boolean =>
    view.camera === ref.entity &&
    (view.seat ?? 0) === ref.seat &&
    worldOfCamera(view, worlds.game) === targetWorld;
  if (ref.destination !== undefined) {
    const held = render.targetViewForFrame(ref.destination);
    return held && matches(held) ? held : undefined;
  }
  return render.views.find(matches);
}

/** What one camera shows this frame, already interpolated. */
interface CameraView {
  readonly viewport: Rect;
  readonly clearColor: number;
  /** The entity whose post effects apply; the null entity for the default view. */
  readonly camera: EntityId;
  /** The World that `camera` is an entity of, where that is not the one of the game: see `worldOfCamera`. */
  readonly cameraWorld?: World;
  /** Local player allowed to receive pointer input. Omit to share the view. */
  readonly seat?: number;
  /** Bit `i` shows world layer `i`. Layers from 32 on are always shown. */
  readonly layerMask: number;
}

export interface View2D extends CameraView {
  readonly kind: "2d";
  /** World to logical canvas pixels. */
  readonly matrix: Readonly<Mat2d>;
  /** World units per pixel of the picture, whose pixels are then all the same size; 0 draws with those of the device. */
  readonly pixelSize: number;
}

/** A directed eye and target in the same reference frame, ready for a perspective camera. */
export interface SpatialCameraSample extends Readonly<Vec3> {
  readonly targetX: number;
  readonly targetY: number;
  readonly targetZ: number;
  /** Vertical angle in radians, ready for Camera3D. */
  readonly fovY: number;
  /** Millimetres. */
  readonly focalLength: number;
  readonly sensorHeight: number;
  /** Forward distance in metres. */
  readonly focusDistance: number;
  /** F-number. Omitted when depth of field is off. */
  readonly aperture?: number;
  /** Physical pixels. */
  readonly maxBlurRadius: number;
}

export type Projection3D =
  | {
      readonly kind: "perspective";
      readonly fovY: number;
      readonly near: number;
      readonly far: number;
    }
  | {
      readonly kind: "orthographic";
      readonly height: number;
      readonly near: number;
      readonly far: number;
    };

/** Forward depths in world units. The lens owns the effective far clip plane. */
export interface SpatialRange {
  readonly far: number;
  readonly horizonStart: number;
  readonly horizonEnd: number;
  readonly shadowFadeStart: number;
  readonly shadowDistance: number;
  readonly shadowStrength: number;
}

export const renderDebugModes = [
  "none",
  "albedo",
  "normal",
  "roughness",
  "metalness",
  "linearDepth",
  "shadowCascades",
  "lightClusters",
  "overdraw",
  "mipDensity",
  "aoBentNormal",
  "ssil",
  "ssr",
  "wireframe",
] as const;
export type RenderDebugMode = (typeof renderDebugModes)[number];

export interface View3D extends CameraView {
  readonly debugView?: RenderDebugMode;
  /** Sort back to front by default. Weighted blending is opt-in per camera. */
  readonly transparency?: "sorted" | "wboit";
  /** Opt into conservative opaque culling for this view. */
  readonly occlusionCulling?: "off" | "auto";
  readonly kind: "3d";
  /** Rigid camera-to-world transform. The camera looks along local −Z with +Y up. */
  readonly pose: Readonly<Affine3D>;
  readonly projection: Projection3D;
  readonly range?: Omit<SpatialRange, "far">;
}

export type View = View2D | View3D;

/** Topmost eligible canvas view under a logical pixel. Pass Render.views after UI routing. */
export function viewAt(
  views: readonly View[],
  x: number,
  y: number,
  seat?: number,
): View | undefined {
  for (let i = views.length - 1; i >= 0; i--) {
    const view = views[i]!;
    if (seat !== undefined && view.seat !== undefined && view.seat !== seat) continue;
    if (rectContains(view.viewport, x, y)) return view;
  }
  return undefined;
}

export function requireView2D(view: View): View2D {
  if (view.kind === "3d") {
    throw new Error(
      `[render] camera ${view.camera} is 3D. Use screenRay3D or project3D, or select a 2D view.`,
    );
  }
  return view;
}

export interface View2DInit {
  /** World point at the centre of the viewport. */
  readonly x: number;
  readonly y: number;
  /** Logical pixels per world unit. */
  readonly zoom: number;
  /** Radians the camera is turned; the world appears turned the other way. */
  readonly rotation: number;
  readonly viewport: Rect;
  readonly clearColor: number;
  readonly camera?: EntityId;
  readonly seat?: number;
  readonly cameraWorld?: World;
  readonly layerMask?: number;
  readonly pixelSize?: number;
}

export function view2D(init: View2DInit): View2D {
  const { x, y, zoom, rotation, viewport, clearColor } = init;
  if (!(zoom > 0)) throw new Error(`[render] view zoom must be > 0, got ${zoom}`);
  const a = zoom * Math.cos(rotation);
  const c = zoom * Math.sin(rotation);
  const matrix: Mat2d = {
    a,
    b: -c,
    c,
    d: a,
    tx: viewport.x + viewport.width / 2 - (a * x + c * y),
    ty: viewport.y + viewport.height / 2 - (a * y - c * x),
  };
  const { camera = NULL_ENTITY, cameraWorld, layerMask = 0xffffffff, pixelSize = 0 } = init;
  return {
    kind: "2d",
    matrix,
    viewport,
    clearColor,
    camera,
    ...(init.seat !== undefined && { seat: init.seat }),
    ...(cameraWorld && { cameraWorld }),
    layerMask,
    pixelSize,
  };
}

/** Where to look up what the camera of `view` has as components, such as its post effects. */
export const worldOfCamera = (view: View, game: World): World => view.cameraWorld ?? game;

export const showsLayer = (view: View, layer: number): boolean =>
  layer >= 32 || (view.layerMask & (1 << layer)) !== 0;

const apply = (m: Readonly<Mat2d>, x: number, y: number): Vec2 =>
  mat2d.transformPoint({ x: 0, y: 0 }, m, x, y);

export const worldToScreen = (view: View2D, x: number, y: number): Vec2 => apply(view.matrix, x, y);

export const screenToWorld = (view: View2D, x: number, y: number): Vec2 =>
  apply(mat2d.invert(mat2d.identity(), view.matrix), x, y);
