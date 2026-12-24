import type { World } from "@takten/ecs";
import {
  createGetClosestPointOnPolyResult,
  getClosestPointOnPoly,
  getEdgeMidPoint,
  getNodeRefType,
  NodeType,
  type NavMesh,
  type QueryFilter,
  type Vec3,
} from "navcat";
import { pathCorridor } from "navcat/blocks";
import { clearSuffix, publishRoute, publishWindow, replan, type Agent3D } from "./agent";
import { project, type Endpoint3D, type Location3D, type Surface3D } from "./map";
import { funnel, type Corridor3D } from "./search";
import { releaseSuffix, retainSuffix, suffixRefs, Suffixes } from "./suffix";
import type { RouteLimits3D } from "./scheduler";

// A solved displacement may advance within this walk, never past an unclaimed action.
export function legIndex(a: Agent3D, polygon: number) {
  let leg = 0;
  for (let i = 0; i < a.corner; i++) if (a.crossings.get(i) >= 0) leg++;
  for (let i = 0; i < a.length; i++) {
    const ref = a.polygons.get(i);
    if (getNodeRefType(ref) === NodeType.OFFMESH) {
      if (leg === 0) break;
      leg--;
    } else if (leg === 0 && ref === polygon) return i;
  }
  return -1;
}

// A directed crossing occupies two slots because its landing must be in the same window.
export function canRefill(
  world: World,
  mesh: NavMesh,
  a: Agent3D,
  index: number,
  capacity: number,
) {
  if (!a.suffixCount || index < 0) return false;
  const next = mesh.nodes[world.getResource(Suffixes).nodes.get(a.suffixHead - 1)]!.ref;
  return a.length - index < capacity - (getNodeRefType(next) === NodeType.OFFMESH ? 1 : 0);
}

export function createWindows(
  world: World,
  surface: Surface3D,
  filter: QueryFilter,
  limits: RouteLimits3D,
) {
  const { mesh } = surface;
  const capacity = limits.corridor;

  function available() {
    return limits.suffix ? limits.suffix - world.getResource(Suffixes).used : 0;
  }

  // Include the entrance and landing together. The next funnel retains the shared portal.
  function windowEnd(refs: number[]) {
    return getNodeRefType(refs[capacity - 1]!) === NodeType.OFFMESH ? capacity - 1 : capacity;
  }

  function prefix(refs: number[], end: number) {
    const target: Vec3 = [0, 0, 0];
    if (!getEdgeMidPoint(mesh, refs[end - 1]!, refs[end]!, target))
      throw new Error("[navigation3d] missing corridor portal at " + end);
    return { polygons: refs.slice(0, end), target };
  }

  function publish(a: Agent3D, start: Vec3, route: Corridor3D) {
    const { polygons } = route;
    if (!a.continuation || polygons.length <= capacity) {
      publishRoute(a, funnel(surface, start, route, capacity));
      return;
    }
    const end = windowEnd(polygons);
    if (
      capacity < 2 ||
      (capacity === 2 && polygons.some((ref) => getNodeRefType(ref) === NodeType.OFFMESH))
    ) {
      publishRoute(a, { status: "capacity", resource: "corridor" });
      return;
    }
    a.suffixRequired = polygons.length - end;
    a.suffixAvailable = available();
    if (a.suffixRequired > a.suffixAvailable) {
      publishRoute(a, { status: "capacity", resource: "suffix" });
      return;
    }
    const result = funnel(surface, start, { ...route, ...prefix(polygons, end) }, capacity);
    if ("path" in result) retainSuffix(world, a, polygons, end);
    publishRoute(a, result);
  }

  function refill(a: Agent3D, location: Location3D, goal: Endpoint3D) {
    const index = legIndex(a, location.polygon);
    if (index < 0) {
      replan(world, a);
      return;
    }
    const active = Array.from({ length: a.length }, (_, i) => a.polygons.get(i));
    const refs = pathCorridor.mergeStartMoved(active, [location.polygon]);
    const remaining = refs.length;
    for (const ref of suffixRefs(world, mesh, a.suffixHead)) {
      refs.push(ref);
      if (refs.length > capacity) break;
    }
    const end = refs.length > capacity ? windowEnd(refs) : refs.length;
    if (end <= remaining) {
      a.refill = false;
      return;
    }
    let window;
    if (refs.length > capacity) {
      window = prefix(refs, end);
    } else {
      const destination = project(surface, goal, filter);
      if (destination.status !== "located") {
        replan(world, a);
        return;
      }
      const target = a.incomplete
        ? getClosestPointOnPoly(
            createGetClosestPointOnPolyResult(),
            mesh,
            refs.at(-1)!,
            destination.point,
          ).position
        : destination.point;
      window = { polygons: refs, target };
    }
    if (
      !pathCorridor.corridorIsValid(
        { path: window.polygons, position: location.point, target: window.target },
        end,
        mesh,
        filter,
      )
    ) {
      replan(world, a);
      return;
    }
    const result = funnel(
      surface,
      location.point,
      {
        ...window,
        status: a.incomplete ? "partial" : "complete",
        cost: a.cost,
      },
      capacity,
    );
    if (!("path" in result)) {
      clearSuffix(world, a);
      publishRoute(a, result);
      return;
    }
    const consumed = end - remaining;
    a.suffixHead = releaseSuffix(world, a.suffixHead, consumed);
    a.suffixCount -= consumed;
    a.refill = false;
    publishWindow(a, result);
  }

  function withdrawn(a: Agent3D) {
    if (!a.suffixCount) return false;
    for (const ref of suffixRefs(world, mesh, a.suffixHead))
      if (getNodeRefType(ref) === NodeType.OFFMESH && !filter.passFilter(ref, mesh)) return true;
    return false;
  }
  return { available, publish, refill, withdrawn };
}
