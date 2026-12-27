import { affine3D, xxHash32Words } from "@takten/math";
import {
  project,
  encodeSurface,
  distance3D,
  MAX_CROSSINGS,
  type MapRecipe3D,
  type Surface3D,
  type NavigationAsset3D,
} from "@takten/navigation/spatial/map";
import {
  DocumentError,
  documentKind,
  resolveDocument,
  type DocumentSet,
  type ComponentRegistry,
} from "@takten/scene";
import { fixedOccurrences3D, type FixedOccurrence3D } from "@takten/physics3d/authoring";
import {
  addOffMeshConnection,
  DEFAULT_QUERY_FILTER,
  OffMeshConnectionDirection,
  type NavMesh,
} from "navcat";
import type { Vec3 } from "mathcat";
import { mergeVertices } from "three/addons/utils/BufferGeometryUtils.js";
import {
  buildNavigationTiles,
  terrainSourceBytes,
  type SampledTerrain3D,
} from "./navigationTiles3d";
import { collisionSurface } from "./collisionSurface";

function floors(mesh: NavMesh) {
  const keys: number[] = [];
  for (const start of mesh.nodes) {
    if (keys[start.index] !== undefined) continue;
    const queue = [start];
    keys[start.index] = start.index;
    for (let i = 0; i < queue.length; i++) {
      for (const link of queue[i]!.links) {
        const next = mesh.links[link]!.toNodeIndex;
        if (keys[next] !== undefined) continue;
        keys[next] = start.index;
        queue.push(mesh.nodes[next]!);
      }
    }
  }
  return keys;
}

const byName = (a: { name: string }, b: { name: string }) =>
  a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

function mapError(scene: string, reason: string) {
  return new DocumentError({
    issues: [{ file: scene, path: "", message: "[navigation3d] " + reason }],
  });
}

export function selectedCollision3D(
  fixed: readonly FixedOccurrence3D[],
  layers = 65535,
  ledgeLayers = 0,
) {
  return fixed
    .filter((o) => o.collider.membership & layers)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((o) => ({ ...o, limited: Boolean(o.collider.membership & ledgeLayers) }));
}

export function bakeNavigation3D(
  recipe: MapRecipe3D,
  fixed: readonly FixedOccurrence3D[],
): NavigationAsset3D {
  const { scene, profile, layers = 65535, ledge } = recipe;
  function fail(reason: string): never {
    throw mapError(scene, reason);
  }
  const { cellSize, cellHeight, radius, height, climb, slope } = profile;
  if (slope === 0) fail("slope must be greater than 0 degrees and below 90");
  if (
    ![cellSize, cellHeight, radius, height].every((n) => Number.isFinite(n) && n > 0) ||
    !(climb >= 0 && climb < height && slope > 0 && slope < 90) ||
    !Number.isInteger(layers) ||
    layers < 1 ||
    layers > 65535
  )
    fail("invalid clearance profile or layer mask");
  if (
    ledge !== undefined &&
    (!Number.isInteger(ledge?.layers) ||
      ledge.layers < 1 ||
      ledge.layers > 65535 ||
      !Number.isFinite(ledge.climb) ||
      ledge.climb < 0 ||
      ledge.climb > climb)
  )
    fail("invalid ledge layer mask or climb limit");
  const positions: number[] = [],
    indices: number[] = [];
  const terrain: SampledTerrain3D[] = [];
  let available = 32 * 1024 * 1024;
  function chargeSource(id: string, bytes: number) {
    available -= bytes;
    if (available < 0) fail(id + ": collision source exceeds 32 MiB");
  }
  const selected = selectedCollision3D(fixed, layers, ledge?.layers);
  const ledgeRanges: [number, number][] = [];
  for (const { id, collider, geometry, world, limited } of selected) {
    let segments = 8;
    let curveRadius = ["sphere", "capsule", "cylinder"].includes(collider.shape)
      ? collider.radius
      : 0;
    if (geometry?.kind === "compound") {
      for (const part of geometry.parts) {
        if (part.shape === "cylinder") curveRadius = Math.max(curveRadius, part.radius);
      }
    }
    const tolerance = Math.min(cellSize, cellHeight) / 4;
    while (curveRadius * (1 - Math.cos(Math.PI / segments) ** 2) > tolerance) {
      segments *= 2;
      if (segments > 128) fail(id + ": curved surface exceeds chord tolerance");
    }
    if (collider.shape === "heightfield" && geometry?.kind === "heightfield") {
      // Reading a catalog heightfield snapshots the full sample buffer.
      const sampled = { ...geometry };
      chargeSource(id, terrainSourceBytes(sampled));
      terrain.push({ geometry: sampled, world, limited });
      continue;
    }
    const source = collisionSurface(collider, geometry, segments);
    if (!source) fail(id + ": missing geometry");
    // Render meshes split positions at UV and normal seams, which navigation never consumes.
    let shape = source;
    if (collider.shape !== "trimesh") {
      source.deleteAttribute("normal").deleteAttribute("uv");
      shape = mergeVertices(source, Number.EPSILON);
      source.dispose();
    }
    const attr = shape.getAttribute("position");
    const count = shape.index?.count ?? attr.count;
    chargeSource(id, attr.count * 24 + count * 4);
    const offset = positions.length / 3;
    if (limited) ledgeRanges.push([offset, offset + attr.count]);
    for (let i = 0; i < attr.count; i++) {
      const point = { x: attr.getX(i), y: attr.getY(i), z: attr.getZ(i) };
      const { x, y, z } = affine3D.transformPoint(point, world, point);
      positions.push(x, y, z);
    }
    for (let i = 0; i < count; i++) indices.push(offset + (shape.index?.getX(i) ?? i));
    shape.dispose();
  }
  if (!positions.length && !terrain.length) fail("no selected fixed collision surfaces");
  const vertices = Float64Array.from(positions);
  const triangles = Uint32Array.from(indices);
  // The spatial index can reorder triangles but preserves their vertex indices.
  let ledgeVertices: Uint8Array | undefined;
  if (ledgeRanges.length) {
    chargeSource("ledge mask", vertices.length / 3);
    ledgeVertices = new Uint8Array(vertices.length / 3);
    for (const [start, end] of ledgeRanges) ledgeVertices.fill(1, start, end);
  }
  const { mesh, bounds, terrainHash } = buildNavigationTiles(
    recipe,
    vertices,
    triangles,
    terrain,
    ledgeVertices,
    fail,
  );
  const geometryHash = xxHash32Words(
    triangles,
    xxHash32Words(new Uint32Array(vertices.buffer), terrainHash),
  );
  const areas = [...(recipe.areas ?? [])].sort(byName);
  const links = [...(recipe.links ?? [])].sort(byName);
  if (areas.length > 63 || links.length > MAX_CROSSINGS) fail("area or link capacity exceeded");
  for (const [index, area] of areas.entries()) {
    if (
      !area.name.trim() ||
      areas[index - 1]?.name === area.name ||
      !Number.isFinite(area.cost) ||
      area.cost < 1 ||
      ![0, 1, 2].every(
        (i) =>
          Number.isFinite(area.min[i]) &&
          Number.isFinite(area.max[i]) &&
          area.min[i]! < area.max[i]!,
      )
    )
      fail("invalid area " + area.name);
  }
  for (const node of mesh.nodes) {
    const tile = mesh.tiles[node.tileId]!;
    const poly = tile.polys[node.polyIndex]!;
    const center = [0, 1, 2].map(
      (axis) =>
        poly.vertices.reduce((sum, v) => sum + tile.vertices[3 * v + axis]!, 0) /
        poly.vertices.length,
    );
    node.area = 0;
    for (const [index, area] of areas.entries()) {
      if (!center.every((v, i) => area.min[i]! <= v && v < area.max[i]!)) continue;
      if (node.area) fail("overlapping area " + area.name + " on polygon " + node.index);
      node.area = index + 1;
    }
    poly.area = node.area;
  }
  const surface: Surface3D = {
    scene,
    profile,
    mesh,
    bounds,
    geometry: geometryHash,
    floors: floors(mesh),
    areas,
    links,
  };
  for (const [index, link] of links.entries()) {
    const cost = link.extraCost ?? 0;
    if (
      !link.name.trim() ||
      !link.action.trim() ||
      links[index - 1]?.name === link.name ||
      !Number.isFinite(cost) ||
      cost < 0
    )
      fail("invalid link " + link.name);
    const resolve = (key: "start" | "end"): Vec3 => {
      const located = project(surface, link[key], DEFAULT_QUERY_FILTER);
      if (located.status !== "located") fail(link.name + "." + key + ": " + located.status);
      return located.point;
    };
    const start = resolve("start"),
      end = resolve("end");
    if (distance3D(start, end) === 0) fail(link.name + ": zero length");
    const id = addOffMeshConnection(mesh, {
      start,
      end,
      radius: Math.max(cellSize, cellHeight),
      direction: OffMeshConnectionDirection.START_TO_END,
      flags: 1,
      area: 0,
    });
    const attached = mesh.offMeshConnectionAttachments[id];
    if (
      !attached ||
      [attached.startPolyNode, attached.endPolyNode].some((ref, i) => {
        const hit = project(surface, i === 0 ? link.start : link.end, DEFAULT_QUERY_FILTER, ref);
        return hit.status !== "located" || hit.polygon !== ref;
      })
    )
      fail(link.name + ": link attached to a different floor");
  }
  if (mesh.nodes.some((node) => node.links.length > 32)) fail("adjacency capacity exceeded");
  const asset = encodeSurface(surface);
  const bytes = Buffer.byteLength(asset.data);
  if (bytes > 16 * 1024 * 1024)
    fail(`map exceeds 16 MiB (${bytes} bytes, ${mesh.nodes.length} nodes)`);
  return asset;
}

export function* navigationBakes3D(
  recipes: readonly MapRecipe3D[],
  fixed: ReadonlyMap<string, readonly FixedOccurrence3D[]>,
) {
  const names = new Set<string>();
  for (const recipe of recipes) {
    const occurrences = fixed.get(recipe.scene);
    const key = recipe.name ?? recipe.scene;
    if (!occurrences || !key.trim() || key === "__proto__" || names.has(key))
      throw mapError(recipe.scene, "invalid or duplicate map " + key);
    names.add(key);
    yield { key, recipe, occurrences };
  }
}

export function bakeMaps3D(
  recipes: readonly MapRecipe3D[],
  fixed: ReadonlyMap<string, readonly FixedOccurrence3D[]>,
) {
  const navigation3D: Record<string, NavigationAsset3D> = {};
  for (const { key, recipe, occurrences } of navigationBakes3D(recipes, fixed))
    navigation3D[key] = bakeNavigation3D(recipe, occurrences);
  return navigation3D;
}

export { mapPage } from "@takten/navigation/spatial/map";

export function documentMapOccurrences3D(
  recipes: readonly MapRecipe3D[],
  documents: DocumentSet,
  registry: ComponentRegistry,
  isValid?: (scene: string) => boolean,
) {
  const fixed = new Map<string, readonly FixedOccurrence3D[]>();
  for (const { scene } of recipes) {
    if (
      !fixed.has(scene) &&
      documentKind(scene) === "scene" &&
      documents.has(scene) &&
      isValid?.(scene) !== false
    )
      fixed.set(
        scene,
        fixedOccurrences3D(resolveDocument(documents, registry, scene).entities, registry),
      );
  }
  return fixed;
}

export function bakeDocumentMaps3D(
  recipes: readonly MapRecipe3D[],
  documents: DocumentSet,
  registry: ComponentRegistry,
  isValid?: (scene: string) => boolean,
) {
  return bakeMaps3D(recipes, documentMapOccurrences3D(recipes, documents, registry, isValid));
}
