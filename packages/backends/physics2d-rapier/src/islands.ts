import { ShapeKind } from "@takten/physics2d";
import { Corner, STRIDE, type GroundChunk } from "@takten/physics2d/queries";

const known = new WeakMap<GroundChunk, Uint8Array>();

/**
 * 1 for each hull of a chunk that is an edge of a closed line with the solid inside. Only such lines hide what they touch:
 * behind others, like the walls of a room, there can be somebody.
 */
export function islandEdges(chunk: GroundChunk): Uint8Array {
  let edges = known.get(chunk);
  if (!edges) {
    edges = find(chunk);
    known.set(chunk, edges);
  }
  return edges;
}

function find(chunk: GroundChunk): Uint8Array {
  const { firstHull, shapes } = chunk;
  const { hulls, shapeOf } = chunk.hulls;
  const islands = new Uint8Array(shapeOf.length);
  const pointAt = (k: number) => `${hulls.x[k]},${hulls.y[k]}`;
  /** Edges of chains by where they start. A long line is several of these. */
  const starting = new Map<string, number[]>();
  for (let i = 0; i < islands.length; i++) {
    if (hulls.isEdge[i] === 0) continue;
    const point = pointAt(i * STRIDE);
    const there = starting.get(point);
    if (there) there.push(i);
    else starting.set(point, [i]);
  }
  const next = (i: number): number | undefined => {
    const shape = shapeOf[i]!;
    const [first, end] = [firstHull[shape]!, firstHull[shape + 1]!];
    if (i + 1 < end) return i + 1;
    if (shapes[shape]!.source.shape === ShapeKind.Loop) return first;
    const corner = 2 * i + 1;
    if (hulls.corner[corner] === Corner.Free) return undefined;
    const [nx, ny] = [hulls.cornerX[corner]!, hulls.cornerY[corner]!];
    return starting
      .get(pointAt(i * STRIDE + 1))
      ?.find((k) => hulls.nx[k * STRIDE]! * nx + hulls.ny[k * STRIDE]! * ny > 0.9999);
  };
  const seen = new Uint8Array(islands.length);
  for (let start = 0; start < islands.length; start++) {
    if (hulls.isEdge[start] === 0 || seen[start] === 1) continue;
    const line: number[] = [];
    let at: number | undefined = start;
    while (at !== undefined && seen[at] === 0) {
      seen[at] = 1;
      line.push(at);
      at = next(at);
    }
    if (at !== start) continue;
    const [x, y] = [hulls.x[start * STRIDE]!, hulls.y[start * STRIDE]!];
    let area = 0;
    for (const i of line) {
      const k = i * STRIDE;
      area += (hulls.x[k]! - x) * (hulls.y[k + 1]! - y) - (hulls.x[k + 1]! - x) * (hulls.y[k]! - y);
    }
    if (area > 0) for (const i of line) islands[i] = 1;
  }
  return islands;
}
