import {
  bool,
  defineComponent,
  defineRelation,
  eid,
  f64,
  type EntityId,
  type World,
} from "@takten/ecs";

/** Cached transform columns can be written every step even when the pose is stationary.
 * Keep signed zero distinct, as in the Arena hash. */
export function writeTransformField(
  world: World,
  column: Float64Array | Uint32Array | Uint8Array,
  slot: number,
  value: number,
): void {
  if (Object.is(column[slot], value)) return;
  world.markMutated();
  column[slot] = value;
}

/** Installed only in Worlds with spatial transforms. Keep the 2D entry independent of spatial code. */
export const checkPlanar = new WeakMap<World, (entity: EntityId) => void>();

/** Local transform, relative to the `ChildOf` parent (or the world when there is none). Rotation in radians, y down. */
export const Transform2D = defineComponent("Transform2D", {
  x: f64(0),
  y: f64(0),
  rotation: f64(0),
  scaleX: f64(1),
  scaleY: f64(1),
});

const matrixSchema = {
  a: f64(1),
  b: f64(0),
  c: f64(0),
  d: f64(1),
  tx: f64(0),
  ty: f64(0),
} as const;

/** World matrix, computed by the `transform` plugin in the `last` phase. Read-only for everything else. */
export const GlobalTransform2D = defineComponent("GlobalTransform2D", matrixSchema);

/**
 * `GlobalTransform2D` as it was at the end of the previous step; renderers interpolate between the two.
 * `valid` is false until the entity's first propagation, which then sets it to the new global, so a spawned child
 * is not drawn moving in from its local position.
 */
export const PrevGlobalTransform2D = defineComponent("PrevGlobalTransform2D", {
  ...matrixSchema,
  valid: bool(false),
});

/** Hierarchy. Destroying a parent destroys its children. */
export const ChildOf = defineRelation("ChildOf", { acyclic: true, onDeleteTarget: "cascade" });

/**
 * Writes this entity's transform into another entity every step, so that something stays on it without being its
 * child: a camera on a vehicle's seat, a weapon in a hand. Runs in `last`, after everything that moves entities.
 *
 * Copies of copies arrive in the same step. Nothing happens while the target is null or has no `Transform2D`.
 */
export const CopyTransform = defineComponent(
  "CopyTransform",
  {
    target: eid(),
    position: bool(true),
    rotation: bool(true),
    scale: bool(true),
    /** The target ends up at the same place in the world. Off: its local values become the same numbers. */
    global: bool(true),
  },
  { storage: "sparse", capacity: 256 },
);

/**
 * On a child that does not follow everything its parent does: a health bar that never turns, a foot that stays level
 * under a bent leg. What is off does not come from the parent; `Transform2D` then says it on its own.
 */
export const Inherit2D = defineComponent(
  "Inherit2D",
  {
    position: bool(true),
    /** Off: the rotation is that of `Transform2D` alone. */
    rotation: bool(true),
    /** Off: neither the size nor the skew of what is above changes this entity, only its place. */
    scale: bool(true),
    /** An entity above this one that it follows in everything, e.g. the character around its bones. Null: the world. */
    within: eid(),
  },
  { storage: "sparse", capacity: 1024 },
);
