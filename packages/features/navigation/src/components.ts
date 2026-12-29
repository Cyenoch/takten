import {
  NULL_ENTITY,
  bool,
  defineComponent,
  defineEvent,
  eid,
  f32,
  f64,
  fixedArray,
  u32,
  u16,
  u8,
  type EntityId,
  type World,
} from "@takten/ecs";

/** Each agent searches its own path: exact and smooth, for few agents or many different goals. */
export const NAV_PATH = 0;
/** Agents with the same goal share one flow field: cheap for crowds. */
export const NAV_FLOW = 1;

export const NAV_IDLE = 0;
export const NAV_MOVING = 1;
export const NAV_ARRIVED = 2;
/** There is no way to the goal at the moment; it continues by itself once there is. */
export const NAV_UNREACHABLE = 3;
/** Crossing a `NavLink`. */
export const NAV_LINK = 4;

/** Path points an agent remembers; a longer path is searched again after the last one. */
export const MAX_CORNERS = 8;
/** Points of a `NavObstacle` outline. */
export const MAX_OBSTACLE_POINTS = 8;

/**
 * Walks an entity with a `Transform2D` to a goal. The entity must not have a `ChildOf` parent: its transform is
 * read as world coordinates.
 */
export const NavAgent = defineComponent(
  "NavAgent",
  {
    /** World units per second. */
    speed: f64(100),
    /** Body radius. Paths keep this far from walls, on a mesh up to the largest of `agentRadii`. */
    radius: f64(0),
    /** It has arrived when it sees the goal and is at most this far away. */
    stopDistance: f64(0),
    /** Most the velocity changes in a second, in units per second. 0: at once. */
    acceleration: f32(0),
    /** Most the direction of walking changes in a second, in radians; 4π is quick for a monster. 0: at once. */
    turnRate: f32(0),
    /** It slows down over this distance before `stopDistance`, to a tenth of its speed. */
    slowRadius: f32(0),
    /** Zero-based grid floor. Walking never changes it without a crossing. */
    floor: u16(0),
    goalX: f64(0),
    goalY: f64(0),
    goalFloor: u16(0),
    /** Bits of the area and link layers it may use. */
    layers: u32(1),
    /** `NAV_PATH` or `NAV_FLOW`. */
    mode: u8(NAV_PATH),
    /** `NAV_IDLE`, `NAV_MOVING`, `NAV_ARRIVED`, `NAV_UNREACHABLE` or `NAV_LINK`. */
    status: u8(NAV_IDLE),
    /** With no way to the goal: walk to the closest point there is a way to, instead of waiting. */
    partial: bool(true),
    /**
     * Off: only `vx` / `vy` are written. `navigationPhysics2d` moves bodies and characters with them, or do it yourself.
     * Then set a `stopDistance`.
     */
    moveTransform: bool(true),
    /** Velocity of this step, in world units per second. */
    vx: f64(0),
    vy: f64(0),

    /** `navigationPhysics2d` moves its body, which has to stop when the agent does. @internal */
    driven: bool(false),

    /** The link it is crossing, and where that ends. When the link goes, the agent looks for a way from where it is. */
    link: eid(),
    linkX: f64(0),
    linkY: f64(0),
    linkFloor: u16(0),
    linkManual: bool(false),

    /** Path points before the end. `cornerLink` is the link that leads to a point. @internal */
    cornerX: fixedArray(f64(0), MAX_CORNERS),
    cornerY: fixedArray(f64(0), MAX_CORNERS),
    cornerFloor: fixedArray(u16(0), MAX_CORNERS),
    cornerLink: fixedArray(eid(), MAX_CORNERS),
    cornerCount: u8(0),
    /** Point it is walking to; `cornerCount` means the end. @internal */
    corner: u8(0),
    /** The path ends at (endX, endY) because the goal cannot be reached. @internal */
    pathPartial: bool(false),
    /** The path was longer than an agent remembers: search again at (endX, endY). @internal */
    pathCut: bool(false),
    endX: f64(0),
    endY: f64(0),
    endFloor: u16(0),
    /** There is no path: the last search found none, or there was no search. @internal */
    pathNone: bool(true),
    /** Cost from (endX, endY) to the goal, for a path that was cut. @internal */
    pathLeft: f64(0),
    /** Step in which to search again, or 0. Later when it can wait. @internal */
    searchAt: u32(0),
    /** What the last search was for: start cell, goal and body. @internal */
    pathStart: f64(-1),
    pathGoalX: f64(0),
    pathGoalY: f64(0),
    pathGoalFloor: u16(0),
    pathLayers: u32(0),
    pathRadius: f64(0),
    /** Mesh point it is walking to in `NAV_FLOW` mode. @internal */
    flowNode: f64(-1),
    /** It follows a flow field, straight to (endX, endY). @internal */
    flowing: bool(false),
  },
  { storage: "sparse", capacity: 1024 },
);

/** Makes a `NavAgent` steer around other agents that have this and around `NavObstacle`s. */
export const NavAvoidance = defineComponent(
  "NavAvoidance",
  {
    /** How far it looks for others, in world units. */
    distance: f64(80),
    /** Seconds ahead it avoids collisions. Longer is smoother, shorter allows denser crowds. */
    horizon: f64(0.8),
    maxNeighbors: u8(8),
    /** Bits others use to find it, and bits of the others it avoids. */
    layers: u32(1),
    mask: u32(1),
    /** Of two walking agents, the one with the lower priority gives way. Equals share the effort. */
    priority: f64(0),
  },
  { storage: "sparse", capacity: 1024 },
);

/**
 * Something in the way: a circle around its transform, or an outline in its local space (world space without a
 * transform). It has no effect on physics.
 */
export const NavObstacle = defineComponent(
  "NavObstacle",
  {
    /** Floor that this shape carves and on which agents avoid it. */
    floor: u16(0),
    /** Of a circle: only without `points`. */
    radius: f64(0),
    /** Outline of `pointCount` points, x and y in turn; 0 for a circle. */
    points: fixedArray(f64(0), MAX_OBSTACLE_POINTS * 2),
    pointCount: u8(0),
    /** Agents with `NavAvoidance` steer around it, also while it moves. */
    avoid: bool(true),
    /** Cuts its shape out of the map, so paths lead around it. For things that rarely move. */
    carve: bool(false),
    /**
     * With `carve`: the ground in its shape becomes this area instead, e.g. an expensive one for a danger to stay out of
     * where there is another way. Nothing blocked opens. Where several overlap, the highest number counts.
     */
    area: u8(0),
    /** Its velocity, which `avoid` takes into account. Set it when you move the entity. */
    vx: f64(0),
    vy: f64(0),
    layers: u32(1),
  },
  { storage: "sparse", capacity: 256 },
);

/** A way between two points of the map that are not connected by walking: a jump, a ladder, a teleporter. */
export const NavLink = defineComponent(
  "NavLink",
  {
    /** Local to its transform, or world coordinates without one. */
    startX: f64(0),
    startY: f64(0),
    /** Grid floor at the start of the crossing. */
    startFloor: u16(0),
    endX: f64(0),
    endY: f64(0),
    /** Grid floor at the end of the crossing. */
    endFloor: u16(0),
    bidirectional: bool(true),
    enabled: bool(true),
    layers: u32(1),
    /** Path cost of using it, in world units of normal ground, plus `travelCost` per unit of its length. */
    enterCost: f64(0),
    travelCost: f64(1),
    /** Its ends connect to the closest point of the map within this distance. */
    snap: f64(16),
    /** Agents wait with the status `NAV_LINK` until the game calls `completeLink` and moves them. */
    manual: bool(false),
  },
  { storage: "sparse", capacity: 256 },
);

/**
 * Navigation events are sent in `update` and gone at the end of the step: systems `peek` them after
 * `navigation.steer`, presentation uses `app.onceEvent`.
 */
export const NavStatusChanged = defineEvent(
  "NavStatusChanged",
  () => ({ agent: NULL_ENTITY, status: NAV_IDLE }),
  (ev) => {
    ev.agent = NULL_ENTITY;
    ev.status = NAV_IDLE;
  },
);

/** An agent searched a new path. */
export const NavPathChanged = defineEvent(
  "NavPathChanged",
  () => ({ agent: NULL_ENTITY }),
  (ev) => {
    ev.agent = NULL_ENTITY;
  },
);

/** An agent in `NAV_PATH` mode has passed a point where its path bends, or no longer needs to go there. */
export const NavWaypointReached = defineEvent(
  "NavWaypointReached",
  () => ({ agent: NULL_ENTITY, x: 0, y: 0, floor: 0 }),
  (ev) => {
    ev.agent = NULL_ENTITY;
    ev.x = 0;
    ev.y = 0;
    ev.floor = 0;
  },
);

/** An agent starts crossing a link, towards (x, y). */
export const NavLinkEntered = defineEvent(
  "NavLinkEntered",
  () => ({ agent: NULL_ENTITY, link: NULL_ENTITY, x: 0, y: 0, floor: 0 }),
  (ev) => {
    ev.agent = NULL_ENTITY;
    ev.link = NULL_ENTITY;
    ev.x = 0;
    ev.y = 0;
    ev.floor = 0;
  },
);

/** Sends an agent to a world position, on its current floor unless another is specified. */
export function setDestination(
  world: World,
  e: EntityId,
  x: number,
  y: number,
  floor?: number,
): void {
  if (floor !== undefined && (!Number.isInteger(floor) || floor < 0 || floor > 65535)) {
    throw new Error(`[navigation] invalid destination floor ${floor} for agent ${e}`);
  }
  world.mutate(e, NavAgent, (a) => {
    a.goalX = x;
    a.goalY = y;
    a.goalFloor = floor ?? a.floor;
    if (a.status === NAV_IDLE || a.status === NAV_ARRIVED) a.status = NAV_MOVING;
  });
}

/** Stops an agent where it is, also in the middle of a link. With `NavAvoidance` it still gives way to one that is jammed. */
export function stopAgent(world: World, e: EntityId): void {
  world.set(e, NavAgent, {
    status: NAV_IDLE,
    link: NULL_ENTITY,
    vx: 0,
    vy: 0,
    searchAt: 0,
    pathNone: true,
    pathStart: -1,
    flowing: false,
  });
}
