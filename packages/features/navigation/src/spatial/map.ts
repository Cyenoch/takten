import type { Vec3 } from "mathcat";
import { hashString } from "@takten/math";
import {
  createGetClosestPointOnPolyResult,
  getClosestPointOnPoly,
  getNodeByRef,
  NodeType,
  queryPolygons,
  type NavMesh,
  type QueryFilter,
} from "navcat";

export interface Clearance3D {
  radius: number;
  height: number;
  climb: number;
  slope: number;
  cellSize: number;
  cellHeight: number;
}

export interface Endpoint3D {
  point: [x: number, y: number, z: number];
  horizontal: number;
  vertical: number;
  floor?: number;
}

export interface Area3D {
  name: string;
  min: Vec3;
  max: Vec3;
  cost: number;
}

export interface Crossing3D {
  name: string;
  action: string;
  start: Endpoint3D;
  end: Endpoint3D;
  extraCost?: number;
}

export interface MapRecipe3D {
  /** Unique generated asset key. Defaults to the scene file. */
  name?: string;
  scene: string;
  profile: Clearance3D;
  layers?: number;
  areas?: readonly Area3D[];
  links?: readonly Crossing3D[];
}

export interface Surface3D {
  scene: string;
  profile: Clearance3D;
  geometry: number;
  mesh: NavMesh;
  floors: number[];
  areas: Area3D[];
  links: Crossing3D[];
}

export interface NavigationAsset3D {
  readonly digest: string;
  readonly data: string;
}

export function surfaceDigest(data: string) {
  return "navcat-0.4.1:1:" + hashString(data).toString(16) + ":" + hashString(data, 1).toString(16);
}

export function openSurface(asset: NavigationAsset3D, profile?: Clearance3D): Surface3D {
  if (surfaceDigest(asset.data) !== asset.digest)
    throw new Error("[navigation3d] incompatible map digest");
  const surface: Surface3D = JSON.parse(asset.data);
  if (
    profile &&
    (Object.keys(profile) as (keyof Clearance3D)[]).some((k) => profile[k] !== surface.profile[k])
  )
    throw new Error("[navigation3d] " + surface.scene + ": clearance profile mismatch");
  return surface;
}

export function distance3D(a: Vec3, b: Vec3) {
  const x = a[0] - b[0],
    y = a[1] - b[1],
    z = a[2] - b[2];
  return Math.sqrt(x * x + y * y + z * z);
}

export function routeFilter(
  surface: Surface3D,
  closed: ReadonlySet<string>,
  visitLink?: (index: number) => void,
): QueryFilter {
  return {
    passFilter(ref, mesh) {
      const node = getNodeByRef(mesh, ref);
      if (node.type === NodeType.POLY) return true;
      visitLink?.(node.offMeshConnectionId);
      return !closed.has(surface.links[node.offMeshConnectionId]!.name);
    },
    getCost(a, b, mesh, _previous, current) {
      const node = getNodeByRef(mesh, current);
      const length = distance3D(a, b);
      return node.type === NodeType.OFFMESH
        ? length + (surface.links[node.offMeshConnectionId]!.extraCost ?? 0)
        : length * (surface.areas[node.area - 1]?.cost ?? 1);
    },
  };
}

export interface Location3D {
  status: "located";
  point: Endpoint3D["point"];
  floor: number;
  polygon: number;
}

export type Projection3D =
  Location3D | { status: "outside" | "invalid" } | { status: "ambiguous"; floors: number[] };

export function project(
  surface: Surface3D,
  endpoint: Endpoint3D,
  filter: QueryFilter,
  prior?: number,
): Projection3D {
  const { point, horizontal, vertical, floor } = endpoint;
  const [x, y, z] = point;
  if (![x, y, z, horizontal, vertical].every(Number.isFinite) || horizontal < 0 || vertical < 0)
    return { status: "invalid" };
  const { mesh } = surface;
  // Solo maps have one tile. Clip before the library converts the bounds to tile loops.
  const bounds = mesh.tiles[0]!.bounds;
  const minX = Math.max(x - horizontal, bounds[0]),
    minZ = Math.max(z - horizontal, bounds[2]);
  const maxX = Math.min(x + horizontal, bounds[3]),
    maxZ = Math.min(z + horizontal, bounds[5]);
  if (minX > maxX || minZ > maxZ) return { status: "outside" };
  const refs = queryPolygons(mesh, [minX, y - vertical, minZ, maxX, y + vertical, maxZ], filter);
  const candidates: (Location3D & { error: number })[] = [];
  for (const polygon of refs) {
    const key = surface.floors[getNodeByRef(mesh, polygon).index]!;
    if (floor !== undefined && floor !== key) continue;
    const hit = getClosestPointOnPoly(createGetClosestPointOnPolyResult(), mesh, polygon, point);
    if (!hit.success) continue;
    const [a, b, c] = hit.position;
    if (
      Math.abs(b - y) > vertical ||
      (a - x) * (a - x) + (c - z) * (c - z) > horizontal * horizontal
    )
      continue;
    candidates.push({
      status: "located",
      point: hit.position,
      floor: key,
      polygon,
      error: distance3D(point, hit.position),
    });
  }
  candidates.sort((a, b) => a.error - b.error || a.polygon - b.polygon);
  const closest = candidates[0];
  if (!closest) return { status: "outside" };
  const tied = candidates.filter(
    (c) => c.error - closest.error <= surface.profile.cellHeight * 1e-5,
  );
  const floors = [...new Set(tied.map((c) => c.floor))].sort((a, b) => a - b);
  if (floors.length > 1) return { status: "ambiguous", floors };
  const best = tied.find((c) => c.polygon === prior) ?? closest;
  return { status: "located", point: best.point, polygon: best.polygon, floor: best.floor };
}

type LinkEnd3D = Pick<Location3D, "point" | "floor" | "polygon">;
export type MapRow3D =
  | {
      kind: "polygon";
      polygon: number;
      floor: number;
      area: string | null;
      cost: number;
      vertices: number[][];
    }
  | {
      kind: "link";
      polygon: number;
      index: number;
      name: string;
      action: string;
      extraCost: number;
      start: LinkEnd3D;
      end: LinkEnd3D;
      open: boolean;
    };

/** Expand vertices only inside the requested range, counting links on both attached floors. */
export function mapPage(
  surface: Surface3D,
  floor?: number,
  offset = 0,
  limit = Infinity,
  live?: { isLinkOpen(name: string): boolean },
) {
  const { mesh, floors, areas, links } = surface;
  const rows: MapRow3D[] = [];
  let total = 0;
  for (const node of mesh.nodes) {
    if (node.type === NodeType.OFFMESH) {
      const index = node.offMeshConnectionId;
      const link = links[index]!;
      const { start, end } = mesh.offMeshConnections[index]!;
      const { startPolyNode, endPolyNode } = mesh.offMeshConnectionAttachments[index]!;
      const from = floors[getNodeByRef(mesh, startPolyNode).index]!;
      const to = floors[getNodeByRef(mesh, endPolyNode).index]!;
      if (floor !== undefined && from !== floor && to !== floor) continue;
      if (++total <= offset || rows.length === limit) continue;
      rows.push({
        kind: "link",
        index,
        polygon: node.ref,
        name: link.name,
        action: link.action,
        extraCost: link.extraCost ?? 0,
        start: { point: [...start], floor: from, polygon: startPolyNode },
        end: { point: [...end], floor: to, polygon: endPolyNode },
        open: live?.isLinkOpen(link.name) ?? true,
      });
      continue;
    }
    const key = floors[node.index]!;
    if (floor !== undefined && key !== floor) continue;
    if (++total <= offset || rows.length === limit) continue;
    const area = areas[node.area - 1];
    const tile = mesh.tiles[node.tileId]!;
    rows.push({
      kind: "polygon",
      polygon: node.ref,
      floor: key,
      area: area?.name ?? null,
      cost: area?.cost ?? 1,
      vertices: tile.polys[node.polyIndex]!.vertices.map((v) =>
        tile.vertices.slice(3 * v, 3 * v + 3),
      ),
    });
  }
  return { rows, total };
}
