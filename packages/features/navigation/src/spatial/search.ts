import {
  addSearchNode,
  createGetClosestPointOnPolyResult,
  createSlicedNodePathQuery,
  finalizeSlicedFindNodePath,
  findStraightPath,
  getClosestPointOnPoly,
  getNodeByRef,
  getSearchNode,
  initSlicedFindNodePath,
  NodeType,
  SlicedFindNodePathStatusFlags as Status,
  updateSlicedFindNodePath,
  type NavMesh,
  type QueryFilter,
  type SearchNode,
  type SlicedNodePathQuery,
  type Vec3,
} from "navcat";
import {
  MAX_CROSSINGS,
  MAX_GROUND_POLYGONS,
  project,
  routeFilter,
  type Endpoint3D,
  type Location3D,
  type Projection3D,
  type Surface3D,
} from "./map";

// navcat groups tile arrivals by side >> 1. Local edges and crossings use state zero.
const STATES_PER_NODE = 4;
export const MAX_FRONTIER = STATES_PER_NODE * (MAX_GROUND_POLYGONS + MAX_CROSSINGS);

export function frontierBytes(surface: Surface3D, frontier: number) {
  const count = Math.min(frontier, STATES_PER_NODE * surface.mesh.nodes.length);
  return 8 * (14 + 11 * count);
}

export interface RouteRequest3D {
  from: Endpoint3D;
  to: Endpoint3D;
  partial?: boolean;
}

export interface Waypoint3D {
  point: Endpoint3D["point"];
  /** Index in the ordered list of authored crossings. */
  crossing?: number;
}

export type Route3D =
  | { status: "unreachable" }
  | { status: "capacity"; resource: "corridor" | "frontier" | "expansions" }
  | { status: "endpoint"; end: "from" | "to"; reason: Exclude<Projection3D, Location3D> }
  | { status: "complete" | "partial"; polygons: number[]; path: Waypoint3D[]; cost: number };

export interface RouteSearch3D {
  query: SlicedNodePathQuery;
  partial: boolean;
  nodeUpperBound: number;
}

export function begin(
  surface: Surface3D,
  filter: QueryFilter,
  request: RouteRequest3D,
  placement?: "foot",
): RouteSearch3D | Extract<Route3D, { status: "endpoint" | "unreachable" }> {
  const from = project(surface, request.from, filter, placement);
  if (from.status !== "located") return { status: "endpoint", end: "from", reason: from };
  const to = project(surface, request.to, filter, placement);
  if (to.status !== "located") return { status: "endpoint", end: "to", reason: to };
  // Floors are walking components computed before authored crossings are attached.
  if (!request.partial && !surface.links.length && from.floor !== to.floor)
    return { status: "unreachable" };
  const query = createSlicedNodePathQuery();
  initSlicedFindNodePath(
    surface.mesh,
    query,
    from.polygon,
    to.polygon,
    from.point,
    to.point,
    filter,
  );
  return { query, partial: request.partial ?? false, nodeUpperBound: 1 };
}

export type Corridor3D = {
  status: "complete" | "partial";
  polygons: number[];
  target: Vec3;
  cost: number;
};

/** Snap the coarse portal to the polygon's sampled height and exact horizontal extent. */
export function surfacePoint(mesh: NavMesh, polygon: number, point: Vec3) {
  return getClosestPointOnPoly(createGetClosestPointOnPolyResult(), mesh, polygon, point).position;
}

function finish(
  { mesh }: Surface3D,
  { query, partial }: RouteSearch3D,
): Corridor3D | { status: "unreachable" } {
  // A partial route can approach an action without having reached its exit.
  const best = query.lastBestNode;
  if (best && getNodeByRef(mesh, best.nodeRef).type === NodeType.OFFMESH) {
    query.lastBestNode = getSearchNode(query.nodes, best.parentNodeRef!, best.parentState!) ?? null;
  }
  const { startPosition, endPosition, lastBestNode } = query;
  const { path: polygons, status } = finalizeSlicedFindNodePath(mesh, query);
  if (!(status & Status.SUCCESS) || !polygons.length) return { status: "unreachable" };
  const last = polygons.at(-1)!;
  const complete = last === query.endNodeRef && !(status & Status.PARTIAL_RESULT);
  if (!complete && !partial) return { status: "unreachable" };
  const target = complete ? endPosition : surfacePoint(mesh, last, endPosition);
  const cost =
    polygons.length === 1
      ? query.filter.getCost(startPosition, target, mesh, undefined, last, undefined)
      : lastBestNode!.cost +
        (complete
          ? 0
          : query.filter.getCost(lastBestNode!.position, target, mesh, undefined, last, undefined));
  return { status: complete ? "complete" : "partial", polygons, target, cost };
}

export function funnel(
  { mesh, profile }: Surface3D,
  startPosition: Vec3,
  { status, polygons, target, cost }: Corridor3D,
  capacity: number,
): Route3D {
  if (polygons.length > capacity) return { status: "capacity", resource: "corridor" };
  const path: Waypoint3D[] = [];
  // A partial portal rounds to 1/255 of an edge. If that puts a turn outside
  // its polygon, recover the shared grid corner before sampling the height.
  const grid = (value: number, origin: number) =>
    origin + Math.round((value - origin) / profile.cellSize) * profile.cellSize;
  let start = 0,
    point = startPosition;
  // Funnel each walk independently so even a purely vertical crossing keeps both endpoints.
  for (let i = 0; i <= polygons.length; i++) {
    const node = i < polygons.length ? getNodeByRef(mesh, polygons[i]!) : undefined;
    if (node?.type === NodeType.POLY) continue;
    const crossing = node ? mesh.offMeshConnections[node.offMeshConnectionId] : undefined;
    const end = crossing?.start ?? target;
    const leg = findStraightPath(mesh, point, end, polygons.slice(start, i));
    if (!leg.success) return { status: "unreachable" };
    for (const { nodeRef, position } of leg.path.slice(1, -1)) {
      let turn = nodeRef === null ? position : surfacePoint(mesh, nodeRef, position);
      if (nodeRef !== null && (turn[0] !== position[0] || turn[2] !== position[2])) {
        const x = grid(position[0], mesh.origin[0]);
        const z = grid(position[2], mesh.origin[2]);
        turn = surfacePoint(mesh, nodeRef, [x, position[1], z]);
      }
      path.push({ point: turn });
    }
    path.push(crossing ? { point: [...end], crossing: crossing.id } : { point: end });
    if (crossing) {
      point = crossing.end;
      path.push({ point: [...point] });
      start = i + 1;
    }
  }
  if (path.length > capacity) return { status: "capacity", resource: "corridor" };
  return { status, polygons, path, cost };
}

// Each query owns its temporary search nodes. Remember the index only after the first save.
type SavedNode = SearchNode & { snapshotSlot?: number };

/** Track just the records that navcat can change during a slice. */
export function trackSearch(search: RouteSearch3D, records = 0) {
  const { query } = search;
  const { filter } = query;
  const touched = new Set<number>();
  for (const node of query.openList) touched.add(node.nodeRef);
  query.filter = {
    getCost: filter.getCost,
    passFilter(ref, mesh) {
      if (!filter.passFilter(ref, mesh)) return false;
      // A successful visit can create or improve any arrival state at this reference.
      touched.add(ref);
      return true;
    },
  };
  return { ...search, records, touched };
}

export type AgentSearch3D = ReturnType<typeof trackSearch>;

/** Keep stable node slots in the Arena, followed by the current heap in priority order. */
export function packSearch(search: AgentSearch3D, resize: (bytes: number) => Uint8Array) {
  const { query: q, partial, touched } = search;
  const groups: Record<number, SavedNode[]> = q.nodes;
  const best: SavedNode = q.lastBestNode!;
  for (const ref of touched) {
    for (const node of groups[ref]!) {
      node.snapshotSlot ??= search.records++;
    }
  }
  const count = search.records;
  const heap = 14 + 10 * count;
  const target = resize(8 * (heap + q.openList.length));
  const values = new Float64Array(target.buffer, target.byteOffset, target.byteLength / 8);
  values.set([
    +partial,
    q.status,
    q.startNodeRef,
    q.endNodeRef,
    ...q.startPosition,
    ...q.endPosition,
    q.lastBestNodeCost,
    best.snapshotSlot!,
    count,
    q.openList.length,
  ]);
  for (const ref of touched) {
    for (const n of groups[ref]!) {
      let offset = 14 + 10 * n.snapshotSlot!;
      values[offset++] = n.nodeRef;
      values[offset++] = n.state;
      values[offset++] = n.parentNodeRef ?? -1;
      values[offset++] = n.parentState ?? -1;
      values[offset++] = n.flags;
      values[offset++] = n.cost;
      values[offset++] = n.total;
      values[offset++] = n.position[0];
      values[offset++] = n.position[1];
      values[offset++] = n.position[2];
    }
  }
  touched.clear();
  // An open state may close in the next slice without a new visit from a neighbour.
  for (let i = 0; i < q.openList.length; i++) {
    const node: SavedNode = q.openList[i]!;
    values[heap + i] = node.snapshotSlot!;
    touched.add(node.nodeRef);
  }
  search.nodeUpperBound = count;
}

export function unpackSearch(values: Float64Array, filter: QueryFilter): AgentSearch3D {
  let offset = 0;
  const read = () => values[offset++]!;
  const point = (): Vec3 => [read(), read(), read()];
  const partial = !!read();
  const q = createSlicedNodePathQuery();
  q.filter = filter;
  q.status = read();
  q.startNodeRef = read();
  q.endNodeRef = read();
  q.startPosition = point();
  q.endPosition = point();
  q.lastBestNodeCost = read();
  const best = read(),
    count = read(),
    heap = read();
  if (
    values.length !== 14 + 10 * count + heap ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    heap < 1 ||
    heap > count
  )
    throw new Error("[navigation3d] invalid frontier length");
  const nodes: SearchNode[] = [];
  for (let i = 0; i < count; i++) {
    const nodeRef = read(),
      state = read(),
      parent = read(),
      parentState = read();
    const node = {
      snapshotSlot: i,
      nodeRef,
      state,
      parentNodeRef: parent === -1 ? null : parent,
      parentState: parentState === -1 ? null : parentState,
      flags: read(),
      cost: read(),
      total: read(),
      position: point(),
    };
    addSearchNode(q.nodes, node);
    nodes.push(node);
  }
  function nodeAt(index: number) {
    const node = nodes[index];
    if (!node) throw new Error("[navigation3d] invalid frontier reference");
    return node;
  }
  q.lastBestNode = nodeAt(best);
  for (let i = 0; i < heap; i++) q.openList.push(nodeAt(read()));
  return trackSearch({ query: q, partial, nodeUpperBound: count }, count);
}

function nodeCount(query: SlicedNodePathQuery) {
  let count = 0;
  for (const list of Object.values(query.nodes)) count += list.length;
  return count;
}

/** Bound both the number of expanded nodes and the retained frontier. */
export function advanceCorridor(
  surface: Surface3D,
  search: RouteSearch3D,
  budget: number,
  frontier: number,
) {
  let used = 0;
  const { query } = search;
  while (used < budget) {
    // A baked node has at most 32 outgoing edges.
    const slice = Math.min(
      budget - used,
      Math.max(1, Math.floor((frontier - search.nodeUpperBound) / 32)),
    );
    const open = query.openList.length;
    const expanded = updateSlicedFindNodePath(surface.mesh, query, slice);
    used += expanded;
    // Each expansion pops one open node. Reopening a closed node only overestimates
    // the pool size, so count the full pool only before reporting exhaustion.
    search.nodeUpperBound += expanded + query.openList.length - open;
    if (search.nodeUpperBound > frontier) {
      search.nodeUpperBound = nodeCount(query);
      if (search.nodeUpperBound > frontier)
        return { used, result: { status: "capacity", resource: "frontier" } as const };
    }
    if (query.status !== Status.IN_PROGRESS) return { used, result: finish(surface, search) };
  }
  return { used, result: undefined };
}

export function advanceBounded(
  surface: Surface3D,
  search: RouteSearch3D,
  budget: number,
  capacity: number,
  frontier: number,
) {
  const { used, result } = advanceCorridor(surface, search, budget, frontier);
  return {
    used,
    result:
      result && "polygons" in result
        ? funnel(surface, search.query.startPosition, result, capacity)
        : result,
  };
}

export function route3D(
  surface: Surface3D,
  request: RouteRequest3D,
  budget = 256,
  capacity = 32,
  filter = routeFilter(surface, new Set()),
  frontier = 1024,
): Route3D {
  if (
    ![budget, capacity].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 65535) ||
    !Number.isSafeInteger(frontier) ||
    frontier <= 0 ||
    frontier > MAX_FRONTIER
  )
    throw new Error("[navigation3d] invalid inspection budget");
  const search = begin(surface, filter, request);
  if ("status" in search) return search;
  return (
    advanceBounded(surface, search, budget, capacity, frontier).result ?? {
      status: "capacity",
      resource: "expansions",
    }
  );
}
