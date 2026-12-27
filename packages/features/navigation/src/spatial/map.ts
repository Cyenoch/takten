import type { Vec3 } from "mathcat";
import { hashString } from "@takten/math";
import {
  addOffMeshConnection,
  addTile,
  buildTile,
  createNavMesh,
  createGetClosestPointOnPolyResult,
  getClosestPointOnPoly,
  geometry,
  findLocalNeighbourhood,
  getPortalPoints,
  getNodeByRef,
  NodeType,
  queryPolygons,
  raycast,
  type Box3,
  type NavMesh,
  type NavMeshTileParams,
  type OffMeshConnectionParams,
  type QueryFilter,
} from "navcat";

export const MAX_GROUND_POLYGONS = 262144;
export const MAX_CROSSINGS = 256;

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
  /** World-space XZ rectangle. Only complete cells inside it are published. */
  bounds?: { min: readonly [x: number, z: number]; max: readonly [x: number, z: number] };
  layers?: number;
  /** A tighter step limit in metres at the edges of selected collision layers. */
  ledge?: { layers: number; climb: number };
  areas?: readonly Area3D[];
  links?: readonly Crossing3D[];
}

export interface Surface3D {
  scene: string;
  profile: Clearance3D;
  geometry: number;
  bounds: Box3;
  mesh: NavMesh;
  floors: number[];
  areas: Area3D[];
  links: Crossing3D[];
}

export interface NavigationAsset3D {
  readonly digest: string;
  readonly data: string;
}

type PackedPolygon = [
  vertices: number[],
  neighbours: number[],
  detailVertices: number,
  triangles: number,
  area?: number,
  flags?: number,
];
type PackedTile = Pick<
  NavMeshTileParams,
  "bounds" | "tileX" | "tileY" | "tileLayer" | "vertices" | "detailVertices" | "detailTriangles"
> & { polys: PackedPolygon[] };

interface PackedSurface extends Omit<Surface3D, "mesh"> {
  tileWidth: number;
  tileHeight: number;
  elevations: number[];
  tiles: PackedTile[];
  connections: OffMeshConnectionParams[];
}

/** Store only construction inputs, in insertion order so polygon and crossing references survive. */
export function encodeSurface({ mesh, ...surface }: Surface3D): NavigationAsset3D {
  const elevations = new Map<number, number>();
  function pack(points: number[]) {
    const packed = points.slice();
    for (let i = 1; i < packed.length; i += 3) {
      const height = packed[i]!;
      let index = elevations.get(height);
      if (index === undefined) {
        index = elevations.size;
        elevations.set(height, index);
      }
      packed[i] = index;
    }
    return packed;
  }
  const tiles = Object.values(mesh.tiles)
    .sort((a, b) => a.id - b.id)
    .map((tile): PackedTile => ({
      bounds: tile.bounds,
      tileX: tile.tileX,
      tileY: tile.tileY,
      tileLayer: tile.tileLayer,
      vertices: pack(tile.vertices),
      detailVertices: pack(tile.detailVertices),
      detailTriangles: tile.detailTriangles,
      polys: tile.polys.map(({ vertices, neis, area, flags }, i): PackedPolygon => {
        const { verticesCount, trianglesCount } = tile.detailMeshes[i]!;
        const polygon: PackedPolygon = [vertices, neis, verticesCount, trianglesCount];
        if (area !== 0 || flags !== 1) polygon.push(area, flags);
        return polygon;
      }),
    }));
  const connections = Object.values(mesh.offMeshConnections)
    .sort((a, b) => a.id - b.id)
    .map(({ start, end, radius, direction, flags, area }) => ({
      start,
      end,
      radius,
      direction,
      flags,
      area,
    }));
  const data = JSON.stringify({
    ...surface,
    tileWidth: mesh.tileWidth,
    tileHeight: mesh.tileHeight,
    elevations: Array.from(elevations.keys()),
    tiles,
    connections,
  } satisfies PackedSurface);
  return { data, digest: surfaceDigest(data) };
}

function surfaceDigest(data: string) {
  return "navcat-0.4.1:4:" + hashString(data).toString(16) + ":" + hashString(data, 1).toString(16);
}

export function openSurface(asset: NavigationAsset3D, profile?: Clearance3D): Surface3D {
  if (surfaceDigest(asset.data) !== asset.digest)
    throw new Error("[navigation3d] incompatible map digest");
  const { tileWidth, tileHeight, elevations, tiles, connections, ...surface }: PackedSurface =
    JSON.parse(asset.data);
  if (
    profile &&
    (Object.keys(profile) as (keyof Clearance3D)[]).some((k) => profile[k] !== surface.profile[k])
  )
    throw new Error("[navigation3d] " + surface.scene + ": clearance profile mismatch");
  const mesh = createNavMesh();
  mesh.origin = [surface.bounds[0], surface.bounds[1], surface.bounds[2]];
  mesh.tileWidth = tileWidth;
  mesh.tileHeight = tileHeight;
  const { cellSize, cellHeight, height, radius, climb } = surface.profile;
  for (const tile of tiles) {
    // These arrays belong to this parse. Restore exact elevations before navcat builds its bounds.
    for (const points of [tile.vertices, tile.detailVertices]) {
      for (let i = 1; i < points.length; i += 3) points[i] = elevations[points[i]!]!;
    }
    let verticesBase = 0,
      trianglesBase = 0;
    const detailMeshes: NavMeshTileParams["detailMeshes"] = [];
    const polys = tile.polys.map(
      ([vertices, neis, verticesCount, trianglesCount, area = 0, flags = 1]) => {
        detailMeshes.push({ verticesBase, trianglesBase, verticesCount, trianglesCount });
        verticesBase += verticesCount;
        trianglesBase += trianglesCount;
        return { vertices, neis, area, flags };
      },
    );
    addTile(
      mesh,
      buildTile({
        ...tile,
        polys,
        detailMeshes,
        cellSize,
        cellHeight,
        walkableHeight: height,
        walkableRadius: radius,
        walkableClimb: climb,
      }),
    );
  }
  for (const connection of connections) addOffMeshConnection(mesh, connection);
  return { ...surface, mesh };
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

export const WALK_EPSILON = 0.0001;

export function project(
  surface: Surface3D,
  endpoint: Endpoint3D,
  filter: QueryFilter,
  prefer?: number | "foot" | ((polygon: number) => number),
): Projection3D {
  const { point, horizontal, vertical, floor } = endpoint;
  const [x, y, z] = point;
  if (![x, y, z, horizontal, vertical].every(Number.isFinite) || horizontal < 0 || vertical < 0)
    return { status: "invalid" };
  // Clip unbounded search radii before navcat converts the query to tile loops.
  const { mesh, bounds } = surface;
  const minX = Math.max(x - horizontal, bounds[0]),
    minZ = Math.max(z - horizontal, bounds[2]);
  const maxX = Math.min(x + horizontal, bounds[3]),
    maxZ = Math.min(z + horizontal, bounds[5]);
  if (minX > maxX || minZ > maxZ) return { status: "outside" };
  // At an exact boundary navcat starts in the higher tile. Include candidates from
  // the last cell on the lower side, then enforce the original radius below.
  const cell = surface.profile.cellSize;
  const refs = queryPolygons(
    mesh,
    [
      Math.max(bounds[0], minX - cell),
      y - vertical,
      Math.max(bounds[2], minZ - cell),
      maxX,
      y + vertical,
      maxZ,
    ],
    filter,
  );
  const candidates: (Location3D & { error: number; offsetSquared: number })[] = [];
  for (const polygon of refs) {
    const key = surface.floors[getNodeByRef(mesh, polygon).index]!;
    if (floor !== undefined && floor !== key) continue;
    const hit = getClosestPointOnPoly(createGetClosestPointOnPolyResult(), mesh, polygon, point);
    if (!hit.success) continue;
    const [a, b, c] = hit.position;
    const offsetSquared = (a - x) * (a - x) + (c - z) * (c - z);
    if (Math.abs(b - y) > vertical || offsetSquared > horizontal * horizontal) continue;
    candidates.push({
      status: "located",
      point: hit.position,
      floor: key,
      polygon,
      error: distance3D(point, hit.position),
      offsetSquared,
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
  let best = closest;
  if (prefer === "foot" || typeof prefer === "function") {
    // A slope's nearest point in 3D can be an edge outside the stopping radius.
    // Keep the foot and its goal on the requested XZ within the selected floor.
    for (const candidate of candidates) {
      if (
        candidate.floor !== closest.floor ||
        Math.abs(candidate.point[1] - closest.point[1]) > vertical
      )
        continue;
      if (
        candidate.offsetSquared < best.offsetSquared ||
        (typeof prefer === "function" &&
          candidate.offsetSquared === best.offsetSquared &&
          prefer(candidate.polygon) > prefer(best.polygon))
      )
        best = candidate;
    }
    // A single step can cross several thin faces at a tile vertex. A surface
    // ray ignores the target height, so also check which face it reaches.
    if (typeof prefer === "function" && prefer(best.polygon) < 0) {
      const left: Vec3 = [0, 0, 0],
        right: Vec3 = [0, 0, 0];
      const distance = geometry.createDistancePtSegSqr2dResult();
      // A ray ending on an edge can stop in the polygon on either side.
      function touches(from: number, target: Location3D) {
        return (
          from === target.polygon ||
          (getPortalPoints(mesh, from, target.polygon, left, right) &&
            geometry.distancePtSegSqr2d(distance, target.point, left, right).distSqr <=
              WALK_EPSILON ** 2)
        );
      }
      let contact: typeof best | undefined;
      for (const candidate of candidates) {
        if (
          candidate.floor !== best.floor ||
          Math.abs(candidate.point[1] - best.point[1]) > vertical ||
          (contact && candidate.offsetSquared >= contact.offsetSquared) ||
          prefer(candidate.polygon) < 0
        )
          continue;
        if (!touches(best.polygon, candidate)) {
          const ray = raycast(mesh, best.polygon, best.point, candidate.point, filter);
          if (ray.t < 1 || !touches(ray.path.at(-1)!, candidate)) {
            // A ray shorter than the turn tolerance can stop in its starting
            // face. Require actual ground portals around the shared vertex.
            if (candidate.offsetSquared > WALK_EPSILON ** 2) continue;
            const near = findLocalNeighbourhood(mesh, best.polygon, point, WALK_EPSILON, filter);
            if (!near.nodeRefs.some((ref) => touches(ref, candidate))) continue;
          }
        }
        contact = candidate;
      }
      if (contact) best = contact;
    }
  } else if (prefer !== undefined) best = tied.find((c) => c.polygon === prefer) ?? closest;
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
  limit = surface.mesh.nodes.length,
  live?: { isLinkOpen(name: string): boolean },
) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0)
    throw new Error("[navigation3d] invalid map page range");
  const { mesh, floors, areas, links } = surface;
  const rows: MapRow3D[] = [];
  const unfiltered = floor === undefined;
  const end = unfiltered ? Math.min(mesh.nodes.length, offset + limit) : mesh.nodes.length;
  let total = unfiltered ? mesh.nodes.length : 0;
  for (let i = unfiltered ? offset : 0; i < end; i++) {
    const node = mesh.nodes[i]!;
    if (node.type === NodeType.OFFMESH) {
      const index = node.offMeshConnectionId;
      const link = links[index]!;
      const { start, end } = mesh.offMeshConnections[index]!;
      const { startPolyNode, endPolyNode } = mesh.offMeshConnectionAttachments[index]!;
      const from = floors[getNodeByRef(mesh, startPolyNode).index]!;
      const to = floors[getNodeByRef(mesh, endPolyNode).index]!;
      if (floor !== undefined && from !== floor && to !== floor) continue;
      if (!unfiltered && (++total <= offset || rows.length === limit)) continue;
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
    if (!unfiltered && (++total <= offset || rows.length === limit)) continue;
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
