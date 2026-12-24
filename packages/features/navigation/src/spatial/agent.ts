import {
  defineBinaryResource,
  eid,
  NULL_ENTITY,
  bool,
  defineComponent,
  enumField,
  f64,
  fixedArray,
  i32,
  u8,
  u16,
  u32,
  type Cursor,
  type EntityId,
  type World,
} from "@takten/ecs";
import { claimMotor3D, releaseMotor3D } from "@takten/physics3d";
import type { Vec3 } from "navcat";
import type { Route3D } from "./search";
import { releaseSuffix } from "./suffix";

export const MAX_PATH = 32;

// A component can be removed and reattached within a single entity lifetime.
export const Requests3D = defineBinaryResource("NavigationRequests3D", { serial: f64() });
export function nextRequest(world: World) {
  return ++world.resource(Requests3D).serial;
}

/** Attach to a root Transform3D. Positions refer to the foot of the agent. */
export const NavAgent3D = defineComponent(
  "NavAgent3D",
  {
    /** Claim CharacterMotor3D on each new destination. Otherwise read vx and vz. */
    drive: bool(),
    layers: u32(1),
    mask: u32(0xffffffff),
    priority: i32(),
    horizon: f64(0.8),
    footOffset: f64(),
    speed: f64(3),
    acceleration: f64(15),
    turnRate: f64(8),
    stopDistance: f64(0.08),
    partial: bool(),
    /** Keep the proven route beyond the active corridor in the room's suffix budget. */
    continuation: bool(),
    suffixHead: u16(),
    suffixCount: u16(),
    suffixRequired: u16(),
    suffixAvailable: u16(),
    refill: bool(),
    goalX: f64(),
    goalY: f64(),
    goalZ: f64(),
    goalFloor: i32(-1),
    yieldTo: eid(),
    bayX: f64(),
    bayZ: f64(),
    wait: u16(),
    generation: f64(),
    motor: f64(),
    retries: u16(),
    stalled: u16(),
    remaining: f64(),
    status: enumField([
      "idle",
      "pending",
      "walking",
      "traversing",
      "arrived",
      "partial",
      "blocked",
      "unreachable",
      "outside",
      "ambiguous",
      "invalid",
      "capacity",
    ]),
    resource: enumField(["none", "corridor", "frontier", "expansions", "suffix"]),
    vx: f64(),
    vz: f64(),
    floor: i32(-1),
    corner: u8(),
    count: u8(),
    length: u8(),
    incomplete: bool(),
    cost: f64(),
    polygons: fixedArray(f64(), MAX_PATH),
    xs: fixedArray(f64(), MAX_PATH),
    ys: fixedArray(f64(), MAX_PATH),
    zs: fixedArray(f64(), MAX_PATH),
    crossings: fixedArray(i32(-1), MAX_PATH),
  },
  { storage: "sparse", capacity: 64 },
);

export type Agent3D = Cursor<typeof NavAgent3D.schema>;

const emptySuffix = {
  suffixHead: 0,
  suffixCount: 0,
  suffixRequired: 0,
  suffixAvailable: 0,
  refill: false,
};

export function clearSuffix(world: World, a: Agent3D) {
  releaseSuffix(world, a.suffixHead, a.suffixCount);
  Object.assign(a, emptySuffix);
}

export function replan(world: World, a: Agent3D) {
  clearSuffix(world, a);
  a.generation = nextRequest(world);
  a.status = "pending";
  a.yieldTo = NULL_ENTITY;
  a.vx = a.vz = 0;
  a.length = a.count = a.corner = a.stalled = a.wait = 0;
}

export function retryRoute(world: World, a: Agent3D, limit: number) {
  replan(world, a);
  if (a.retries >= limit) {
    a.status = "blocked";
    return false;
  }
  a.retries++;
  return true;
}

export function setDestination3D(world: World, id: EntityId, goal: Vec3, floor = -1) {
  const previous = world.get(id, NavAgent3D);
  const generation = nextRequest(world);
  if (!previous.drive) releaseMotor3D(world, id, previous.motor);
  const motor = previous.drive ? claimMotor3D(world, id, 2) : 0;
  releaseSuffix(world, previous.suffixHead, previous.suffixCount);
  world.set(id, NavAgent3D, {
    ...emptySuffix,
    generation,
    motor,
    goalX: goal[0],
    goalY: goal[1],
    goalZ: goal[2],
    goalFloor: floor,
    status: "pending",
    yieldTo: NULL_ENTITY,
    wait: 0,
    resource: "none",
    cost: 0,
    incomplete: false,
    vx: 0,
    vz: 0,
    corner: 0,
    count: 0,
    length: 0,
    stalled: 0,
    retries: 0,
  });
}

export function stopAgent3D(world: World, id: EntityId) {
  world.read(id, NavAgent3D, (a) => {
    releaseMotor3D(world, id, a.motor);
    releaseSuffix(world, a.suffixHead, a.suffixCount);
  });
  world.set(id, NavAgent3D, {
    ...emptySuffix,
    status: "idle",
    yieldTo: NULL_ENTITY,
    wait: 0,
    motor: 0,
    vx: 0,
    vz: 0,
    generation: nextRequest(world),
    count: 0,
    length: 0,
    corner: 0,
  });
}

export function routeOutcome(a: Pick<Agent3D, "refill" | "suffixCount" | "status" | "incomplete">) {
  if (a.refill) return "pending";
  if (a.suffixCount) return "continuing";
  if (a.status === "walking" || a.status === "traversing" || a.status === "arrived")
    return a.incomplete ? "partial" : "complete";
  return a.status;
}

export function publishRoute(
  agent: Agent3D,
  result: Route3D | { status: "capacity"; resource: "suffix" },
) {
  agent.count = agent.length = agent.corner = agent.stalled = 0;
  agent.vx = agent.vz = 0;
  agent.yieldTo = NULL_ENTITY;
  agent.wait = 0;
  if (result.status === "endpoint") {
    agent.status = result.reason.status;
    return;
  }
  if (result.status === "capacity") {
    agent.resource = result.resource;
    agent.status = "capacity";
    return;
  }
  if (result.status === "unreachable") {
    agent.status = "unreachable";
    return;
  }
  publishWindow(agent, result);
}

export function publishWindow(agent: Agent3D, result: Extract<Route3D, { polygons: number[] }>) {
  agent.corner = agent.stalled = 0;
  agent.status = "walking";
  agent.incomplete = result.status === "partial";
  agent.cost = result.cost;
  agent.remaining = Number.MAX_VALUE;
  agent.count = result.path.length;
  agent.length = result.polygons.length;
  for (const [index, polygon] of result.polygons.entries()) agent.polygons.set(index, polygon);
  for (const [index, { point, crossing }] of result.path.entries()) {
    agent.xs.set(index, point[0]);
    agent.ys.set(index, point[1]);
    agent.zs.set(index, point[2]);
    agent.crossings.set(index, crossing ?? -1);
  }
}
