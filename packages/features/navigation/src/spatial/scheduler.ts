import {
  defineBinaryResource,
  eid,
  f64,
  fixedArray,
  bool,
  u32,
  NULL_ENTITY,
  Read,
  type EntityId,
  type ResizableRawResourceDef,
  type World,
} from "@takten/ecs";
import { Transform3D } from "@takten/transform";
import { CharacterMotor3D, claimMotor3D } from "@takten/physics3d";
import type { Vec3 } from "navcat";
import { createWindows, legIndex } from "./continuation";
import {
  clearSuffix,
  NavAgent3D,
  nextRequest,
  publishRoute,
  replan,
  retryRoute,
  routeOutcome,
} from "./agent";
import {
  mapPage,
  MAX_CROSSINGS,
  project,
  routeFilter,
  type Endpoint3D,
  type NavigationAsset3D,
  type Surface3D,
} from "./map";
import {
  advanceBounded,
  advanceCorridor,
  route3D,
  begin,
  packSearch,
  trackSearch,
  unpackSearch,
  type RouteRequest3D,
  type AgentSearch3D,
} from "./search";
import { createSteering3D } from "./steer";

export const RouteWork = defineBinaryResource("RouteWork3D", {
  current: eid(),
  generation: f64(),
  cursor: eid(),
  starts: u32(),
  expanded: u32(),
  retried: u32(),
  waiting: u32(),
  exhausted: u32(),
  closed: fixedArray(bool(), MAX_CROSSINGS),
  revision: f64(),
  changedAt: fixedArray(f64(), MAX_CROSSINGS),
  consulted: fixedArray(bool(), MAX_CROSSINGS),
});

export interface RouteLimits3D {
  starts: number;
  expansions: number;
  frontier: number;
  corridor: number;
  /** Room-wide polygon and link slots reserved for opted-in agents. */
  suffix: number;
  retries: number;
  stallSteps: number;
}

export function createRoutes(
  world: World,
  surface: Surface3D,
  limits: RouteLimits3D,
  image: ResizableRawResourceDef,
  asset: NavigationAsset3D,
) {
  const work = world.resource(RouteWork);
  const closed = new Set<string>();
  const filter = routeFilter(surface, closed);
  const agentFilter = routeFilter(surface, closed, (i) => work.consulted.set(i, true));
  const agents = world.query(NavAgent3D, Read(Transform3D));
  const [a, pose] = agents.cursors;
  const indices = new Map<EntityId, number>();
  const ids: EntityId[] = [];
  const windows = createWindows(world, surface, filter, limits);
  let checkedRevision = -1;
  const steer = createSteering3D(world, surface, filter, limits);
  const synchronize = () => {
    closed.clear();
    surface.links.forEach((link, i) => {
      if (work.closed.get(i)) closed.add(link.name);
    });
  };
  let active: AgentSearch3D | undefined;
  let restored = world.restoreCount;
  const drop = () => {
    active = undefined;
    work.current = NULL_ENTITY;
    world.resizeRawResource(image, 0);
  };
  const update = (dt: number) => {
    synchronize();
    if (restored !== world.restoreCount) {
      restored = world.restoreCount;
      checkedRevision = -1;
      active = undefined;
    }
    ids.length = 0;
    indices.clear();
    work.starts = work.expanded = work.retried = work.waiting = work.exhausted = 0;
    for (let i = 0; i < agents.count(); i++) {
      const id = agents.seek(i);
      indices.set(id, i);
      ids.push(id);
      if (
        a.motor &&
        (!world.has(id, CharacterMotor3D) ||
          world.getField(id, CharacterMotor3D, "generation") !== a.motor)
      ) {
        clearSuffix(world, a);
        a.status = "idle";
        a.motor = 0;
        a.vx = a.vz = 0;
        a.count = a.length = a.corner = 0;
        a.generation = nextRequest(world);
      }
      if (a.status === "walking" || a.status === "traversing") {
        let withdrawn = checkedRevision !== work.revision && windows.withdrawn(a);
        for (let j = a.corner; j < a.count; j++) {
          const crossing = a.crossings.get(j);
          if (crossing >= 0 && work.closed.get(crossing)) {
            withdrawn = true;
            break;
          }
        }
        if (withdrawn) {
          if (a.status === "traversing" && a.motor) a.motor = claimMotor3D(world, id, 2);
          replan(world, a);
        }
      }
    }
    checkedRevision = work.revision;
    ids.sort((x, y) => x - y);
    if (work.current !== NULL_ENTITY) {
      const index = indices.get(work.current);
      if (index !== undefined) agents.seek(index);
      if (index === undefined || a.status !== "pending" || a.generation !== work.generation) drop();
    }
    const after = ids.findIndex((id) => id > work.cursor);
    let index = after < 0 ? 0 : after;
    let seen = 0;
    while (work.expanded < limits.expansions) {
      let search: AgentSearch3D;
      if (work.current !== NULL_ENTITY) {
        agents.seek(indices.get(work.current)!);
        search =
          active ??
          unpackSearch(new Float64Array(world.readRawResource(image).slice().buffer), agentFilter);
        const located = project(
          surface,
          foot([pose.x, pose.y - a.footOffset, pose.z]),
          filter,
          (ref) => Number(ref === search.query.startNodeRef),
        );
        if (located.status !== "located" || located.polygon !== search.query.startNodeRef) {
          drop();
          continue;
        }
      } else {
        if (work.starts >= limits.starts || seen >= ids.length) break;
        const id = ids[index]!;
        index = (index + 1) % ids.length;
        seen++;
        agents.seek(indices.get(id)!);
        if (a.status !== "pending" && !a.refill) continue;
        work.cursor = id;
        work.starts++;
        const from = foot([pose.x, pose.y - a.footOffset, pose.z]);
        const to: Endpoint3D = foot([a.goalX, a.goalY, a.goalZ]);
        if (a.goalFloor >= 0) to.floor = a.goalFloor;
        if (a.refill) {
          const location = project(surface, from, filter, (ref) => legIndex(a, ref));
          if (location.status === "located") windows.refill(a, location, to);
          else replan(world, a);
          if (a.status === "capacity") work.exhausted++;
          continue;
        }
        work.consulted.fill(false);
        const request = begin(surface, agentFilter, { from, to, partial: a.partial }, "foot");
        if ("status" in request) {
          publishRoute(a, request);
          continue;
        }
        search = trackSearch(request);
        work.current = id;
        work.generation = a.generation;
      }
      const { used, result } = advanceCorridor(
        surface,
        search,
        limits.expansions - work.expanded,
        limits.frontier,
      );
      work.expanded += used;
      if (!result) {
        active = search;
        packSearch(search, (bytes) => world.resizeRawResource(image, bytes));
        break;
      }
      if ("polygons" in result) windows.publish(a, search.query.startPosition, result);
      else publishRoute(a, result);
      if (a.status === "capacity") work.exhausted++;
      drop();
    }
    work.retried = steer(ids, indices, agents, dt);
    for (let i = 0; i < ids.length; i++) {
      agents.seek(i);
      if (a.status === "pending" || a.refill) work.waiting++;
    }
  };
  function foot(point: Vec3) {
    const p = surface.profile;
    return { point, horizontal: p.radius, vertical: p.climb + p.cellHeight * 2 };
  }
  const api = {
    asset,
    digest: asset.digest,
    geometry: surface.geometry,
    scene: surface.scene,
    limits: Object.freeze(limits),
    isLinkOpen(name: string) {
      const index = surface.links.findIndex((link) => link.name === name);
      if (index < 0) throw new Error("[navigation3d] unknown link " + name);
      return !work.closed.get(index);
    },
    mapPage(floor: number | undefined, offset: number, limit: number) {
      return mapPage(surface, floor, offset, limit, api);
    },
    get profile() {
      return { ...surface.profile };
    },
    get revision() {
      return work.revision;
    },
    get stats() {
      return {
        expanded: work.expanded,
        starts: work.starts,
        waiting: work.waiting,
        retried: work.retried,
        exhausted: work.exhausted,
        suffixAvailable: windows.available(),
        frontierBytes: world.readRawResource(image).byteLength,
        repeated: 0,
      };
    },
    setLink(name: string, open: boolean) {
      const i = surface.links.findIndex((link) => link.name === name);
      if (i < 0) throw new Error("[navigation3d] unknown link " + name);
      if (work.closed.get(i) === open) {
        work.closed.set(i, !open);
        work.changedAt.set(i, ++work.revision);
        if (work.current !== NULL_ENTITY && work.consulted.get(i)) drop();
        synchronize();
      }
    },
    locate(endpoint: Parameters<typeof project>[1]) {
      return project(surface, endpoint, filter);
    },
    route(request: RouteRequest3D, budget = limits.expansions) {
      synchronize();
      return route3D(surface, request, budget, limits.corridor, filter, limits.frontier);
    },
    beginHearing(request: RouteRequest3D) {
      synchronize();
      const consulted = new Set<number>();
      const search = begin(
        surface,
        routeFilter(surface, closed, (i) => consulted.add(i)),
        request,
      );
      if ("status" in search) return;
      return {
        validSince(revision: number) {
          for (const i of consulted) if (work.changedAt.get(i) > revision) return false;
          return true;
        },
        advance(budget: number, current: Endpoint3D) {
          const step = advanceBounded(surface, search, budget, limits.corridor, limits.frontier);
          if (step.result?.status !== "complete") return step;
          const { endNodeRef, endPosition } = search.query;
          const now = project(surface, current, filter, endNodeRef);
          const extra =
            now.status === "located" && now.polygon === endNodeRef
              ? filter.getCost(
                  endPosition,
                  now.point,
                  surface.mesh,
                  undefined,
                  endNodeRef,
                  undefined,
                )
              : Infinity;
          return { ...step, extra };
        },
      };
    },
    completeLink(id: EntityId, generation: number, landed: boolean) {
      if (!world.isActive(id) || !world.has(id, NavAgent3D)) return false;
      const agent = world.get(id, NavAgent3D);
      if (agent.status !== "traversing" || agent.generation !== generation) return false;
      if (
        agent.motor &&
        (!world.has(id, CharacterMotor3D) ||
          world.getField(id, CharacterMotor3D, "generation") !== agent.motor)
      )
        return false;
      synchronize();
      const at = world.get(id, Transform3D);
      const next = agent.corner + 1;
      const location = project(surface, foot([at.x, at.y - agent.footOffset, at.z]), filter);
      const target = foot([agent.xs[next]!, agent.ys[next]!, agent.zs[next]!]);
      const destination = project(surface, target, filter);
      const supported =
        !agent.motor || world.getField(id, CharacterMotor3D, "phase") === "supported";
      const dx = at.x - target.point[0],
        dz = at.z - target.point[2];
      const valid =
        landed &&
        supported &&
        !work.closed.get(agent.crossings[agent.corner]!) &&
        location.status === "located" &&
        destination.status === "located" &&
        location.floor === destination.floor &&
        dx * dx + dz * dz <= target.horizontal * target.horizontal &&
        Math.abs(at.y - agent.footOffset - target.point[1]) <= target.vertical;
      const motor = agent.motor ? claimMotor3D(world, id, 2) : 0;
      world.mutate(id, NavAgent3D, (a) => {
        a.motor = motor;
        a.floor = location.status === "located" ? location.floor : -1;
        if (!valid) {
          if (retryRoute(world, a, limits.retries)) {
            work.retried++;
            work.waiting++;
          }
          return;
        }
        a.generation = nextRequest(world);
        a.status = "walking";
        a.corner = Math.min(next + 1, agent.count - 1);
        a.stalled = 0;
        a.remaining = Number.MAX_VALUE;
      });
      return valid;
    },
    inspect(id: EntityId) {
      const agent = world.get(id, NavAgent3D);
      const corridor = agent.polygons.slice(0, agent.length);
      const crossing = agent.crossings[agent.corner]!;
      const motor =
        agent.motor && world.has(id, CharacterMotor3D)
          ? world.get(id, CharacterMotor3D)
          : undefined;
      return {
        ...agent,
        outcome: routeOutcome(agent),
        solved:
          motor && motor.generation === agent.motor
            ? ([motor.relativeVx, motor.relativeVz] as const)
            : null,
        corridor,
        action: agent.status === "traversing" ? surface.links[crossing]!.action : undefined,
      };
    },
  };
  return { update, api };
}
