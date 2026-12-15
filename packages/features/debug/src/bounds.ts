import { Read, type EntityId, type World } from "@takten/ecs";
import type { App } from "@takten/core";
import { mat2d, rectContains, type Mat2d, type Rect } from "@takten/math";
import { Render, screenToWorld, type View } from "@takten/render";
import { Primitive2D } from "@takten/shapes";
import { NineSlice, Sprite, TilingSprite } from "@takten/sprite";
import { GlobalTransform2D } from "@takten/transform";

import type { LayerSwitch } from "./layers";

/** Entities without a picture or a collider are found this many pixels around their position. */
const REACH = 22;

const centred = (width: number, height: number, anchorX = 0.5, anchorY = 0.5): Rect => ({
  x: -width * anchorX,
  y: -height * anchorY,
  width,
  height,
});

interface Drawn {
  readonly rect: Rect;
  readonly layer: number;
  readonly zIndex: number;
}

/** What an entity shows, in its own units; undefined for entities that show nothing with a simple size. */
export function drawnOf(app: App, e: EntityId): Drawn | undefined {
  const { world } = app;
  const has = (def: typeof Sprite | typeof Primitive2D | typeof NineSlice | typeof TilingSprite) =>
    app.components.has(def.name) && world.has(e, def);
  if (has(Sprite)) {
    const s = world.get(e, Sprite);
    const sized = has(NineSlice)
      ? world.get(e, NineSlice)
      : has(TilingSprite)
        ? world.get(e, TilingSprite)
        : app.get(Render).textureSize(s.texture);
    // An endless tiling has no size, and nothing to outline.
    if (!s.visible || !sized || sized.width <= 0 || sized.height <= 0) return undefined;
    const { layer, zIndex, anchorX, anchorY, flipX, flipY } = s;
    const rect = centred(
      sized.width,
      sized.height,
      flipX ? 1 - anchorX : anchorX,
      flipY ? 1 - anchorY : anchorY,
    );
    return { rect, layer, zIndex };
  }
  if (has(Primitive2D)) {
    const { visible, width, height, layer, zIndex } = world.get(e, Primitive2D);
    return visible ? { rect: centred(width, height), layer, zIndex } : undefined;
  }
  return undefined;
}

/** The topmost view with this point of the canvas in it. */
function viewAt(views: readonly View[], x: number, y: number): View | undefined {
  return [...views].reverse().find(({ viewport: v }) => rectContains(v, x, y));
}

function eachPlaced(world: World, visit: (e: EntityId, matrix: Readonly<Mat2d>) => void): void {
  const q = world.query(Read(GlobalTransform2D));
  const [matrix] = q.cursors;
  for (let i = 0, n = q.count(); i < n; i++) visit(q.seek(i), matrix);
}

/** The entities at a point of the canvas (logical pixels): drawn ones from the front, then those the layers find, then the rest. */
export function entitiesAt(
  app: App,
  layers: readonly LayerSwitch[],
  x: number,
  y: number,
): EntityId[] {
  const render = app.get(Render);
  const view = viewAt(render.views, x, y);
  const at = view && screenToWorld(view, x, y);
  const inverse = mat2d.identity();
  const local = { x: 0, y: 0 };
  const drawn: { readonly e: EntityId; readonly layer: number; readonly zIndex: number }[] = [];
  const near: { readonly e: EntityId; readonly distance: number }[] = [];

  eachPlaced(app.world, (e, m) => {
    const shown = drawnOf(app, e);
    if (!shown) {
      const { x: px, y: py } = view ? render.worldToScreen(m.tx, m.ty, view) : { x: NaN, y: NaN };
      const distance = Math.hypot(px - x, py - y);
      if (distance <= REACH) near.push({ e, distance });
      return;
    }
    const point = render.layers.defs[shown.layer]?.space === "screen" ? { x, y } : at;
    // Something scaled to nothing cannot be touched.
    if (!point || m.a * m.d - m.b * m.c === 0) return;
    mat2d.transformPoint(local, mat2d.invert(inverse, m), point.x, point.y);
    if (rectContains(shown.rect, local.x, local.y)) drawn.push({ e, ...shown });
  });
  drawn.sort((a, b) => b.layer - a.layer || b.zIndex - a.zIndex);
  near.sort((a, b) => a.distance - b.distance);
  const found = at ? layers.flatMap(({ parts }) => parts.entitiesAt?.(at.x, at.y) ?? []) : [];
  return [...new Set([...drawn.map((d) => d.e), ...found, ...near.map((n) => n.e)])];
}

/** Around what an entity shows, or around its position: x0, y0, x1, y1, ... in the world. Undefined once it is gone. */
export function outlineOf(app: App, e: EntityId): number[] | undefined {
  const { world } = app;
  if (!world.isAlive(e) || !world.has(e, GlobalTransform2D)) return undefined;
  const render = app.get(Render);
  const matrix = world.get(e, GlobalTransform2D);
  const shown = drawnOf(app, e);
  if (!shown) {
    const { x, y } = render.worldToScreen(matrix.tx, matrix.ty);
    return corners(centred(2 * REACH, 2 * REACH)).flatMap(([dx, dy]) => {
      const p = render.screenToWorld(x + dx, y + dy);
      return [p.x, p.y];
    });
  }
  const onScreen = render.layers.defs[shown.layer]?.space === "screen";
  return corners(shown.rect).flatMap(([x, y]) => {
    const p = mat2d.transformPoint({ x: 0, y: 0 }, matrix, x, y);
    const at = onScreen ? render.screenToWorld(p.x, p.y) : p;
    return [at.x, at.y];
  });
}

const corners = ({ x, y, width, height }: Rect): [number, number][] => [
  [x, y],
  [x + width, y],
  [x + width, y + height],
  [x, y + height],
];
