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
  type QueryFilter,
  type SearchNode,
  type SlicedNodePathQuery,
  type Vec3,
} from "navcat";
import {
  project,
  routeFilter,
  type Endpoint3D,
  type Location3D,
  type Projection3D,
  type Surface3D,
} from "./map";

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
}

export function begin(
  surface: Surface3D,
  filter: QueryFilter,
  request: RouteRequest3D,
): RouteSearch3D | Extract<Route3D, { status: "endpoint" }> {
  const from = project(surface, request.from, filter);
  if (from.status !== "located") return { status: "endpoint", end: "from", reason: from };
  const to = project(surface, request.to, filter);
  if (to.status !== "located") return { status: "endpoint", end: "to", reason: to };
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
  return { query, partial: request.partial ?? false };
}

export type Corridor3D = {
  status: "complete" | "partial";
  polygons: number[];
  target: Vec3;
  cost: number;
};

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
  const target = complete
    ? endPosition
    : getClosestPointOnPoly(createGetClosestPointOnPolyResult(), mesh, last, endPosition).position;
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
  { mesh }: Surface3D,
  startPosition: Vec3,
  { status, polygons, target, cost }: Corridor3D,
  capacity: number,
): Route3D {
  if (polygons.length > capacity) return { status: "capacity", resource: "corridor" };
  const path: Waypoint3D[] = [];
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
    for (const corner of leg.path.slice(1, -1)) path.push({ point: corner.position });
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

/** A node appears once, followed by indices into that array in heap order. */
export function packSearch({ query: q, partial }: RouteSearch3D): number[] {
  const nodes = Object.values(q.nodes)
    .flat()
    .sort((a, b) => a.nodeRef - b.nodeRef || a.state - b.state);
  const index = new Map(nodes.map((node, i) => [node, i]));
  const values = [
    +partial,
    q.status,
    q.startNodeRef,
    q.endNodeRef,
    ...q.startPosition,
    ...q.endPosition,
    q.lastBestNodeCost,
    index.get(q.lastBestNode!)!,
    nodes.length,
    q.openList.length,
  ];
  for (const n of nodes)
    values.push(
      n.nodeRef,
      n.state,
      n.parentNodeRef ?? -1,
      n.parentState ?? -1,
      n.flags,
      n.cost,
      n.total,
      ...n.position,
    );
  for (const n of q.openList) values.push(index.get(n)!);
  return values;
}

export function unpackSearch(values: Float64Array, filter: QueryFilter): RouteSearch3D {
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
  return { query: q, partial };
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
  let count = nodeCount(search.query);
  while (used < budget) {
    // A baked node has at most 32 outgoing edges.
    const slice = Math.min(budget - used, Math.max(1, Math.floor((frontier - count) / 32)));
    if (search.query.status === Status.IN_PROGRESS)
      used += updateSlicedFindNodePath(surface.mesh, search.query, slice);
    count = nodeCount(search.query);
    if (count > frontier)
      return { used, result: { status: "capacity", resource: "frontier" } as const };
    if (search.query.status !== Status.IN_PROGRESS)
      return { used, result: finish(surface, search) };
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
  if (![budget, capacity, frontier].every((n) => Number.isSafeInteger(n) && n > 0 && n <= 65535))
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
