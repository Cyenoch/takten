import {
  collisionLimits,
  collisionPartName,
  type CollisionRecipe,
  type CollisionShape,
} from "@takten/build/collision";
import { geometryCatalog3D } from "@takten/physics3d";
import { sha256Hex } from "@takten/tools-host";
import { decodeMask } from "./mask";
import { spatialMesh } from "./spatial";
import { hulls } from "./hulls";

export type Check = (metric: keyof typeof collisionLimits, value: number) => void;
export type Part = {
  name: string;
  key: string;
  kind: "hull" | "trimesh" | "polygon";
  vertices: number[];
  indices: number[];
};
export function physical(part: Part): CollisionShape {
  const { name, kind, vertices, indices } = part;
  if (kind === "polygon") throw new Error("Expected a 3D part");
  return kind === "hull" ? { name, kind, vertices } : { name, kind, vertices, indices };
}

export function cost(part: Part) {
  const dimension = part.kind === "polygon" ? 2 : 3;
  const min = Array<number>(dimension).fill(Infinity);
  const max = Array<number>(dimension).fill(-Infinity);
  for (const [i, value] of part.vertices.entries()) {
    const axis = i % dimension;
    min[axis] = Math.min(min[axis]!, value);
    max[axis] = Math.max(max[axis]!, value);
  }
  return {
    name: part.name,
    kind: part.kind,
    min,
    max,
    vertices: part.vertices.length / dimension,
    triangles: dimension === 2 ? part.vertices.length / 2 - 2 : part.indices.length / 3,
    bytes: 4 * (part.vertices.length + (part.kind === "trimesh" ? part.indices.length : 0)),
  };
}

function compound(
  name: string,
  meshes: { vertices: number[]; indices: number[]; sourcePoints?: number[] }[],
  kind: "hull" | "polygon",
): Part[] {
  return meshes
    .map(({ vertices, indices, sourcePoints }) => {
      const key = sha256Hex(JSON.stringify(sourcePoints ?? vertices));
      return { name: collisionPartName(name, key), kind, vertices, indices, key };
    })
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

function sortedHull(mesh: { vertices: Float32Array; indices: Uint32Array }) {
  const points = Array.from({ length: mesh.vertices.length / 3 }, (_, i) => i);
  const v = mesh.vertices;
  points.sort(
    (a, b) =>
      v[a * 3]! - v[b * 3]! || v[a * 3 + 1]! - v[b * 3 + 1]! || v[a * 3 + 2]! - v[b * 3 + 2]!,
  );
  const remap = new Uint32Array(points.length);
  const vertices = points.flatMap((point, index) => {
    remap[point] = index;
    return Array.from(v.subarray(point * 3, point * 3 + 3));
  });
  return { vertices, indices: Array.from(mesh.indices, (i) => remap[i]!) };
}

async function candidate(
  recipe: CollisionRecipe,
  bytes: Uint8Array,
  check: Check,
  signal?: AbortSignal,
) {
  const { name, kind } = recipe;
  if (kind === "mask") {
    const { polygons, ...mask } = await decodeMask(recipe, bytes, check);
    return { parts: compound(name, polygons, "polygon"), mask, sources: [recipe.source] };
  }
  const { vertices, indices, sources } = await spatialMesh(recipe, bytes, check);
  signal?.throwIfAborted();
  geometryCatalog3D([{ name, kind: "trimesh", vertices, indices }]);
  const mesh = { vertices: Array.from(vertices), indices: Array.from(indices) };
  if (kind === "trimesh") return { parts: [{ name, key: name, kind, ...mesh }], sources, mesh };
  geometryCatalog3D([{ name, kind: "hull", vertices }]);
  const result = await hulls(
    { vertices, indices, ...(kind === "decompose" && { decompose: recipe.requestedParts }) },
    signal,
  );
  const pieces = result.map(sortedHull);
  const parts: Part[] =
    kind === "decompose"
      ? compound(name, pieces, "hull")
      : [{ name, key: name, kind: "hull", ...pieces[0]! }];
  for (const part of parts) geometryCatalog3D([{ ...part, kind: "trimesh" }]);
  return { parts, sources, mesh };
}

export async function bake(
  file: string,
  recipe: CollisionRecipe,
  bytes: Uint8Array,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const limits = { ...collisionLimits, ...recipe.limits };
  const check: Check = (metric, value) => {
    if (value > limits[metric])
      throw new Error(`${metric}: ${value} exceeds limit ${limits[metric]}`);
  };
  try {
    check("sourceBytes", bytes.byteLength);
    const result = await candidate(recipe, bytes, check, signal);
    const { parts } = result;
    const costs = parts.map(cost);
    const totals = { parts: parts.length, vertices: 0, triangles: 0, bytes: 0 };
    for (const item of costs) {
      totals.vertices += item.vertices;
      totals.triangles += item.triangles;
      totals.bytes += item.bytes;
    }
    const issues: string[] = [];
    for (const key of ["parts", "vertices", "triangles", "bytes"] as const) {
      if (totals[key] > limits[key])
        issues.push(`${file}: ${recipe.name} ${key}: ${totals[key]} exceeds limit ${limits[key]}`);
    }
    const fingerprint =
      recipe.kind === "mask"
        ? sha256Hex(JSON.stringify(parts.map((p) => p.vertices)))
        : geometryCatalog3D(parts.map(physical)).fingerprint;
    return { ...result, costs, totals, fingerprint, limits, issues };
  } catch (cause) {
    signal?.throwIfAborted();
    throw new Error(`${file}: ${recipe.name} (${recipe.source}): ${String(cause)}`, { cause });
  }
}
export type Bake = Awaited<ReturnType<typeof bake>>;
