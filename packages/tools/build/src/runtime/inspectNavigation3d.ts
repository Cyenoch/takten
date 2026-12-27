import { perceptionStats3D, Senses3D } from "@takten/ai/spatial";
import type { App } from "@takten/core";
import { isNullEntity, type SlotIndex } from "@takten/ecs";
import {
  NavAgent3D,
  Navigation3D,
  route3D,
  type Endpoint3D,
  type NavigationAsset3D,
} from "@takten/navigation/spatial";
import {
  mapPage,
  openSurface,
  project,
  routeFilter,
  type Surface3D,
} from "@takten/navigation/spatial/map";
import { inspectionPage, type NavigationInspectionQuery } from "./inspectionQuery";
import { spatialId } from "./seeEntities";

type Maps = Readonly<Record<string, NavigationAsset3D>>;
type Navigation = Navigation3D["Service"];

function selectMap(maps: Maps, name?: string, scene?: string) {
  let selected: { map: string; digest: string; surface: Surface3D } | undefined;
  for (const [map, asset] of Object.entries(maps)) {
    if (name && map !== name) continue;
    const surface = openSurface(asset);
    if (scene && surface.scene !== scene) continue;
    if (selected)
      throw new Error("[navigation3d.inspect] Multiple maps match. Select a map by query.map");
    selected = { map, digest: asset.digest, surface };
  }
  if (!selected)
    throw new Error(
      "[navigation3d.inspect] No matching map for " + (name ?? scene ?? "this project"),
    );
  return selected;
}

/** Count matches for continuation, but expand geometry or component arrays only for this page. */
function selectedPage(selected: object[], total: number, offset: number, limit: number) {
  if (offset > total)
    throw new Error("[navigation3d.inspect] Cursor is outside the available results");
  const { rows } = inspectionPage(selected, 0, limit);
  const next = offset + rows.length;
  return { rows, ...(next < total && { nextOffset: next }) };
}

function inspectSurface(
  source: Surface3D | Navigation,
  query: NavigationInspectionQuery,
  offset: number,
  limit: number,
) {
  const { scene, profile } = source;
  if (query.kind === "map") {
    const { rows, total } =
      "asset" in source
        ? source.mapPage(query.floor, offset, limit)
        : mapPage(source, query.floor, offset, limit);
    return { navigation: { scene, profile, total }, ...selectedPage(rows, total, offset, limit) };
  }
  const locate =
    "locate" in source
      ? source.locate
      : (endpoint: Endpoint3D) => project(source, endpoint, routeFilter(source, new Set()));
  if (query.kind === "locate") {
    const hit = locate(query.endpoint);
    return {
      navigation: { scene, profile, status: hit.status, total: 1 },
      ...inspectionPage([hit], offset, limit),
    };
  }
  if (query.kind !== "route")
    throw new Error("[navigation3d.inspect] Select a step, run or recording for " + query.kind);
  const from = locate(query.from);
  const to = locate(query.to);
  const result =
    "route" in source ? source.route(query, query.budget) : route3D(source, query, query.budget);
  if (!("path" in result))
    return {
      navigation: { scene, profile, from, to, ...result, total: 0 },
      ...inspectionPage([], offset, limit),
    };
  const { path, polygons, cost, status } = result;
  const rows = [
    ...polygons.map((polygon) => ({ kind: "polygon", polygon })),
    ...path.map((waypoint) => ({ kind: "waypoint", ...waypoint })),
  ];
  return {
    navigation: {
      scene,
      profile,
      from,
      to,
      status,
      cost,
      reachable: path.at(-1)!.point,
      total: rows.length,
    },
    ...inspectionPage(rows, offset, limit),
  };
}

export function inspectNavigationMap(
  maps: Maps,
  scene: string | undefined,
  query: NavigationInspectionQuery,
  offset: number,
  limit: number,
) {
  const { map, digest, surface } = selectMap(maps, query.map, scene);
  const { navigation, ...page } = inspectSurface(surface, query, offset, limit);
  return { navigation: { map, digest, ...navigation }, ...page };
}

function agents(
  app: App,
  nav: Navigation,
  query: Extract<NavigationInspectionQuery, { kind: "agents" | "senses" }>,
  offset: number,
  limit: number,
) {
  const { world } = app;
  const perception = app.plugins.includes("perception3d");
  if (!perception && query.kind === "senses")
    throw new Error("[navigation3d.inspect] Perception3D plugin is not installed");
  const selected: object[] = [];
  let total = 0;
  for (let slot = 1; slot <= world.maxEntities; slot++) {
    const lifetime = world.entityAtSlot(slot as SlotIndex);
    if (isNullEntity(lifetime) || !world.isActive(lifetime)) continue;
    if (query.lifetime !== undefined && lifetime !== query.lifetime) continue;
    const observes = perception && world.has(lifetime, Senses3D);
    if (query.kind === "senses" ? !observes : !world.has(lifetime, NavAgent3D)) continue;
    total++;
    if (total <= offset || selected.length === limit) continue;
    const actor = {
      id: spatialId(app, world, lifetime),
      lifetime,
      senses: observes ? world.get(lifetime, Senses3D) : null,
    };
    if (query.kind === "senses") {
      selected.push(actor);
      continue;
    }
    const agent = nav.inspect(lifetime);
    selected.push({
      ...actor,
      generation: agent.generation,
      status: agent.status,
      resource: agent.resource,
      floor: agent.floor,
      goal: [agent.goalX, agent.goalY, agent.goalZ],
      goalFloor: agent.goalFloor,
      requested: [agent.vx, agent.vz],
      solved: agent.solved,
      stalled: agent.stalled,
      retries: agent.retries,
      action: agent.action,
      corner: agent.corner,
      ...(agent.corridor.length > 0 && { cost: agent.cost, incomplete: agent.incomplete }),
      corridor: agent.corridor,
      path: Array.from({ length: agent.count }, (_, i) => ({
        point: [agent.xs[i], agent.ys[i], agent.zs[i]],
        ...(agent.crossings[i]! >= 0 && { crossing: agent.crossings[i] }),
      })),
    });
  }
  return {
    navigation: {
      scene: nav.scene,
      profile: nav.profile,
      total,
      perception: perception ? perceptionStats3D(world) : null,
    },
    ...selectedPage(selected, total, offset, limit),
  };
}

/** Invoked synchronously at one committed step, for both paused play and replay. */
export function inspectNavigation3d(
  app: App,
  maps: Maps,
  query: NavigationInspectionQuery,
  offset: number,
  limit: number,
) {
  const nav = app.tryGet(Navigation3D);
  if (!nav) throw new Error("[navigation3d.inspect] Navigation3D service is not installed");
  const map = Object.keys(maps).find(
    (key) => maps[key]!.digest === nav.digest && (!query.map || key === query.map),
  );
  if (!map)
    throw new Error("[navigation3d.inspect] Map does not match the active navigation service");
  const state = {
    map,
    digest: nav.digest,
    mapRevision: nav.revision,
    limits: nav.limits,
    stats: nav.stats,
  };
  const { navigation, ...page } =
    query.kind === "agents" || query.kind === "senses"
      ? agents(app, nav, query, offset, limit)
      : inspectSurface(nav, query, offset, limit);
  return { navigation: { ...state, ...navigation }, ...page };
}

export type NavigationEvidence = ReturnType<typeof inspectNavigation3d>["navigation"];
