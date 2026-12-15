import { NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { mat2d, type Mat2d, type Rect, type Vec2 } from "@takten/math";

/** What one camera shows this frame, already interpolated. */
export interface View2D {
  readonly kind: "2d";
  /** World to logical canvas pixels. */
  readonly matrix: Readonly<Mat2d>;
  readonly viewport: Rect;
  readonly clearColor: number;
  /** The entity whose post effects apply; the null entity for the default view. */
  readonly camera: EntityId;
  /** The World that `camera` is an entity of, where that is not the one of the game: see `worldOfCamera`. */
  readonly cameraWorld?: World;
  /** Bit `i` shows world layer `i`. Layers from 32 on are always shown. */
  readonly layerMask: number;
  /** World units per pixel of the picture, whose pixels are then all the same size; 0 draws with those of the device. */
  readonly pixelSize: number;
}

/** A 3D view joins this union once there is a 3D pass. */
export type View = View2D;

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

export const worldToScreen = (view: View, x: number, y: number): Vec2 => apply(view.matrix, x, y);

export const screenToWorld = (view: View, x: number, y: number): Vec2 =>
  apply(mat2d.invert(mat2d.identity(), view.matrix), x, y);
