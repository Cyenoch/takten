import {
  bool,
  defineComponent,
  entitySlot,
  f64,
  i32,
  u8,
  type ComponentSnapshot,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App } from "@takten/core";
import { detCos, detSin, type Vec2 } from "@takten/math";

import { Physics2DSettings } from "./components";
import { Physics2D } from "./contract";
import { Frames, frame } from "./hierarchy";

/** What an area does with the value from the areas of higher priority, and whether those below it still count. */
export const AreaMode = {
  /** Leaves the value alone. */
  Off: 0,
  /** Adds its own. */
  Combine: 1,
  /** Adds its own and ends there: lower areas and the world's value do not count. */
  CombineReplace: 2,
  /** Takes the place of all others. */
  Replace: 3,
  /** Takes the place of the ones before it; lower areas and the world's value are still added. */
  ReplaceCombine: 4,
} as const;

/**
 * Changes gravity and damping for the dynamic bodies that overlap the sensor collider on the same entity. The areas of a
 * body are gone through from the highest priority down (at the same priority by entity slot), then come the gravity
 * of `Physics2DSettings` and no damping. The body's `gravityScale` and its own damping are applied to the result.
 */
export const Area2D = defineComponent(
  "Area2D",
  {
    priority: i32(0),
    /** One of `AreaMode`, as are the two below. */
    gravityMode: u8(0),
    /** Units per second², turning with the area. */
    gravityX: f64(0),
    gravityY: f64(0),
    /** Pulls towards a point instead, by `pull` units per second²; a negative `pull` pushes away. */
    toPoint: bool(false),
    pointX: f64(0),
    pointY: f64(0),
    pull: f64(0),
    /** Distance from the point at which the pull is `pull`; it falls with the square of the distance. 0: the same everywhere. */
    unitDistance: f64(0),
    linearMode: u8(0),
    linearDamping: f64(0),
    angularMode: u8(0),
    angularDamping: f64(0),
  },
  { storage: "sparse", capacity: 256 },
);

export interface AreaEffect {
  gravityX: number;
  gravityY: number;
  linearDamping: number;
  angularDamping: number;
}

/** Whether areas of lower priority still count after this mode. */
const goesOn = (mode: number) => mode !== AreaMode.CombineReplace && mode !== AreaMode.Replace;
const replaces = (mode: number) => mode === AreaMode.Replace || mode === AreaMode.ReplaceCombine;

/** What these areas together make of gravity and damping at (x, y). Sorts `areas`. */
export function areaEffect(
  world: World,
  frames: Frames,
  areas: EntityId[],
  x: number,
  y: number,
): AreaEffect {
  const all = areas
    .sort((a, b) => entitySlot(a) - entitySlot(b))
    .map((entity) => ({ entity, area: world.get(entity, Area2D) }))
    .sort((a, b) => b.area.priority - a.area.priority);
  const out: AreaEffect = { gravityX: 0, gravityY: 0, linearDamping: 0, angularDamping: 0 };
  let gravity = true;
  let linear = true;
  let angular = true;
  for (const { entity, area } of all) {
    if (gravity && area.gravityMode !== AreaMode.Off) {
      const g = gravityOfArea(frames, entity, area, x, y);
      const keep = replaces(area.gravityMode) ? 0 : 1;
      out.gravityX = out.gravityX * keep + g.x;
      out.gravityY = out.gravityY * keep + g.y;
      gravity = goesOn(area.gravityMode);
    }
    if (linear && area.linearMode !== AreaMode.Off) {
      out.linearDamping = (replaces(area.linearMode) ? 0 : out.linearDamping) + area.linearDamping;
      linear = goesOn(area.linearMode);
    }
    if (angular && area.angularMode !== AreaMode.Off) {
      out.angularDamping =
        (replaces(area.angularMode) ? 0 : out.angularDamping) + area.angularDamping;
      angular = goesOn(area.angularMode);
    }
  }
  if (gravity) {
    const { gravityX, gravityY } = world.resource(Physics2DSettings);
    out.gravityX += gravityX;
    out.gravityY += gravityY;
  }
  return out;
}

function gravityOfArea(
  frames: Frames,
  entity: EntityId,
  area: ComponentSnapshot<(typeof Area2D)["schema"]>,
  x: number,
  y: number,
): Vec2 {
  const at = frame();
  frames.of(entity, at);
  const c = detCos(at.rotation);
  const s = detSin(at.rotation);
  if (!area.toPoint) {
    return {
      x: c * area.gravityX - s * area.gravityY,
      y: s * area.gravityX + c * area.gravityY,
    };
  }
  const dx = at.x + c * area.pointX - s * area.pointY - x;
  const dy = at.y + s * area.pointX + c * area.pointY - y;
  const distanceSq = dx * dx + dy * dy;
  if (distanceSq < 1e-12) return { x: 0, y: 0 };
  const distance = Math.sqrt(distanceSq);
  const unit = area.unitDistance;
  const pull = (unit > 0 ? (area.pull * unit * unit) / distanceSq : area.pull) / distance;
  return { x: dx * pull, y: dy * pull };
}

/**
 * The gravity at an entity with a collider, areas included: what to add to the velocity of a character, which physics does
 * not move.
 */
export function gravityOn(app: App, entity: EntityId): Vec2 {
  const { world } = app;
  const frames = new Frames(world);
  const at = frame();
  frames.of(entity, at);
  const areas = app
    .get(Physics2D)
    .overlapShape(entity, at.x, at.y, at.rotation, { sensors: true })
    .filter((e) => world.has(e, Area2D));
  const { gravityX, gravityY } = areaEffect(world, frames, areas, at.x, at.y);
  return { x: gravityX, y: gravityY };
}
