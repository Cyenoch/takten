import {
  bool,
  defineBinaryResource,
  defineComponent,
  eid,
  f32,
  f64,
  fixedArray,
  u32,
  u8,
} from "@takten/ecs";

export const BodyType = { Static: 0, Kinematic: 1, Dynamic: 2 } as const;
export const ShapeKind = {
  Circle: 0,
  Box: 1,
  Capsule: 2,
  Polygon: 3,
  /** A line through two vertices, solid from both sides. */
  Segment: 4,
  /** A line solid on its right-hand side. The first and last vertex belong to the neighbouring pieces. */
  Chain: 5,
  /** A closed `Chain` of its own. */
  Loop: 6,
} as const;
export const MAX_POLYGON_VERTICES = 8;
/** What a character gets of the velocity of the ground when it jumps or walks off it. */
export const PlatformLeave = {
  AddVelocity: 0,
  /** Like `AddVelocity`, but not the downward part: a sinking platform does not shorten the jump. */
  AddUpward: 1,
  Nothing: 2,
} as const;

/**
 * Makes an entity move under physics. Needs `Transform2D` and `Velocity2D` on the same entity. The body consists of the
 * `Collider2D` on the entity itself and those on its `ChildOf` descendants, except below another `RigidBody2D`, which is
 * a body of its own: it moves freely and not with its parent.
 *
 * - static: never moves.
 * - kinematic: moves by its `Velocity2D`, pushes dynamic bodies, is pushed by nothing.
 * - dynamic: moved by gravity, forces and collisions.
 */
export const RigidBody2D = defineComponent("RigidBody2D", {
  type: u8(BodyType.Dynamic),
  /** 0: collider density × area (1 for a body without a collider). */
  mass: f64(0),
  /** Fraction of velocity lost per second, roughly: `v / (1 + damping * dt)` per step. */
  linearDamping: f64(0),
  angularDamping: f64(0),
  gravityScale: f64(1),
  fixedRotation: bool(false),
  /**
   * Every dynamic body is kept from tunnelling through static colliders. A bullet is also kept from
   * tunnelling through kinematic and dynamic ones.
   */
  bullet: bool(false),
  canSleep: bool(true),
  /**
   * A dynamic body at rest stops being simulated, together with everything it touches, until something disturbs the
   * group: a hit, an impulse, a write to its velocity or transform, or a change to what carries it. Physics sets and
   * clears this; setting it yourself (with zero velocity) puts the body to sleep at once, e.g. in a level's start state.
   */
  sleeping: bool(false),
});

/** World units per second, radians per second. */
export const Velocity2D = defineComponent("Velocity2D", {
  vx: f64(0),
  vy: f64(0),
  angular: f64(0),
});

/**
 * One shape, in world units relative to the entity's `Transform2D`. A scale moves the colliders of child entities but
 * never changes the size of a shape. Build the shape fields with `circle`, `box`, `capsule`, `polygon`, `segment` or
 * `chain`.
 *
 * The collider belongs to the nearest entity with a `RigidBody2D`, itself or a `ChildOf` ancestor, so a body gets more
 * shapes from child entities. Without one it is static. Colliders of the same body ignore each other.
 *
 * Two colliders interact when each one's `mask` contains the other's `layer`.
 */
export const Collider2D = defineComponent("Collider2D", {
  shape: u8(ShapeKind.Box),
  /** Circle, capsule and segment. */
  radius: f64(8),
  /** Box. */
  halfWidth: f64(8),
  /** Box: half height. Capsule: half the length of its inner segment, which runs along local y. */
  halfHeight: f64(8),
  /** Polygon, segment, chain, loop: x0, y0, x1, y1, ... A polygon is convex and winds either way. */
  vertexCount: u8(0),
  vertices: fixedArray(f32(0), MAX_POLYGON_VERTICES * 2),
  offsetX: f64(0),
  offsetY: f64(0),
  /** Combined as the square root of the product. */
  friction: f64(0.5),
  /** Combined as the larger of the two. */
  restitution: f64(0),
  density: f64(1),
  layer: u32(1),
  mask: u32(0xffffffff),
  /** Reports overlaps with non-sensor colliders and blocks nothing. At least one of the two must be a moving body. */
  isSensor: bool(false),
  /** Solid only for what comes from its local up side (0, -1). */
  oneWay: bool(false),
  /** One-way: what is at most this far below the surface is still caught and lifted onto it. */
  oneWayMargin: f64(0),
});

/**
 * Makes the surface of the collider on the same entity drag along what touches it, like a conveyor belt, without moving
 * itself. Bodies follow through friction, characters standing on it at once. On a dynamic body not every backend can do it;
 * those that cannot refuse it.
 */
export const SurfaceVelocity2D = defineComponent(
  "SurfaceVelocity2D",
  {
    /** Units per second, turning with the collider. Only the part along the surface acts on bodies. */
    vx: f64(0),
    vy: f64(0),
    /** Radians per second about the entity's position: a turning wheel or disc. */
    angular: f64(0),
  },
  { storage: "sparse", capacity: 512 },
);

export const Physics2DSettings = defineBinaryResource("Physics2DSettings", {
  gravityX: f64(0),
  gravityY: f64(980),
  /** Solver substeps per simulation step: more gives stiffer stacks and costs time. */
  substeps: u32(4),
  /** World units in one metre. Scales the solver's tolerances, so set it to about the size of a character. */
  unitsPerMeter: f64(100),
  /** Seconds a group of bodies must be at rest before it sleeps. 0: nothing sleeps. */
  sleepTime: f64(0.5),
  /** No body moves and no events come, while the rest of the simulation goes on. Part of the state: the same on all seats. */
  paused: bool(false),
});

export interface Physics2DSettingsLike {
  readonly gravityX: number;
  readonly gravityY: number;
  readonly substeps: number;
  readonly unitsPerMeter: number;
}

/** Validates `Physics2DSettings` against the 32-bit float range and positivity invariants shared by physics backends. */
export function validatePhysics2DSettings(settings: Physics2DSettingsLike): void {
  const { gravityX, gravityY, substeps, unitsPerMeter } = settings;
  // Backends store these values in 32-bit floats.
  const units = Math.fround(unitsPerMeter);
  if (!(substeps >= 1) || !(units > 0) || units === Infinity) {
    throw new Error(
      `[physics2d] Physics2DSettings needs substeps >= 1 and unitsPerMeter > 0, got ${substeps} and ${unitsPerMeter}`,
    );
  }
  if (!Number.isFinite(Math.fround(gravityX)) || !Number.isFinite(Math.fround(gravityY))) {
    throw new Error(
      `[physics2d] gravityX and gravityY of Physics2DSettings have to be finite, got ${gravityX} and ${gravityY}`,
    );
  }
}

/**
 * State of a character moved by `moveAndSlide`. Put it next to `Transform2D`, `Collider2D` and a kinematic
 * `RigidBody2D` whose `Velocity2D` stays 0: the velocity used for movement is the one here.
 */
export const CharacterController2D = defineComponent(
  "CharacterController2D",
  {
    /** Set by the game before `moveAndSlide`, which removes the part blocked by what it hit. */
    vx: f64(0),
    vy: f64(0),
    /** Unit vector away from the floor. (0, 0) is top-down movement: no floors, slopes or steps. */
    upX: f64(0),
    upY: f64(-1),
    /** Steepest walkable floor, in radians. */
    maxSlope: f64(0.8),
    /** Highest ledge walked up without jumping. */
    stepHeight: f64(0),
    /** How far the ground may drop below a walking character before it counts as falling. */
    snapDistance: f64(4),
    /** Gap kept to every surface. */
    skin: f64(0.5),
    /** While true, one-way platforms are ignored. Keep it on until the character is clear of the platform's top. */
    dropThrough: bool(false),
    /** Strongest force on dynamic bodies it walks into, never making them faster than itself. 0: they are like walls. */
    pushForce: f64(0),
    /** One of `PlatformLeave`. */
    platformLeave: u8(PlatformLeave.AddVelocity),

    // Written by moveAndSlide.
    grounded: bool(false),
    onWall: bool(false),
    onCeiling: bool(false),
    /** The collider, or the owner of the static ground, whose tag is in `groundTag`. */
    ground: eid(),
    groundTag: u8(0),
    groundNormalX: f64(0),
    groundNormalY: f64(0),
    /** Velocity of the ground under it. `vx` and `vy` are relative to this while grounded. */
    platformVx: f64(0),
    platformVy: f64(0),
    /** The part of it that comes from a belt. */
    beltVx: f64(0),
    beltVy: f64(0),
    /** Where the character and the body of `ground` should be after the physics step. */
    expectedX: f64(0),
    expectedY: f64(0),
    groundX: f64(0),
    groundY: f64(0),
    groundRotation: f64(0),
  },
  { storage: "sparse", capacity: 64 },
);
