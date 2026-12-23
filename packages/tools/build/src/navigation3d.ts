import { affine3D, hashString } from "@takten/math";
import {
  project,
  surfaceDigest,
  distance3D,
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
import { generateSoloNavMesh } from "navcat/blocks";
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

export function bakeNavigation3D(
  recipe: MapRecipe3D,
  fixed: readonly FixedOccurrence3D[],
): NavigationAsset3D {
  const { scene, profile, layers = 65535 } = recipe;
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
  const positions: number[] = [],
    indices: number[] = [];
  let left = Infinity,
    right = -Infinity,
    bottom = Infinity,
    top = -Infinity,
    near = Infinity,
    far = -Infinity;
  const selected = fixed
    .filter((o) => o.collider.membership & layers)
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const { id, collider, geometry, world } of selected) {
    let segments = 8;
    if (["sphere", "capsule", "cylinder"].includes(collider.shape)) {
      const tolerance = Math.min(cellSize, cellHeight) / 4;
      while (collider.radius * (1 - Math.cos(Math.PI / segments) ** 2) > tolerance) {
        segments *= 2;
        if (segments > 128) fail(id + ": curved surface exceeds chord tolerance");
      }
    }
    const shape = collisionSurface(collider, geometry, segments);
    if (!shape) fail(id + ": missing geometry");
    const attr = shape.getAttribute("position");
    const count = shape.index?.count ?? attr.count;
    if (indices.length + count > 300000 || positions.length + attr.count * 3 > 900000)
      fail(id + ": triangle or vertex budget exceeded");
    const offset = positions.length / 3;
    for (let i = 0; i < attr.count; i++) {
      const point = { x: attr.getX(i), y: attr.getY(i), z: attr.getZ(i) };
      const { x, y, z } = affine3D.transformPoint(point, world, point);
      positions.push(x, y, z);
      left = Math.min(left, x);
      right = Math.max(right, x);
      bottom = Math.min(bottom, y);
      top = Math.max(top, y);
      near = Math.min(near, z);
      far = Math.max(far, z);
    }
    for (let i = 0; i < count; i++) indices.push(offset + (shape.index?.getX(i) ?? i));
    shape.dispose();
  }
  if (!positions.length) fail("no selected fixed collision surfaces");
  const width = Math.ceil((right - left) / cellSize),
    depth = Math.ceil((far - near) / cellSize);
  const levels = Math.ceil((top - bottom) / cellHeight);
  if (
    !(
      width > 0 &&
      depth > 0 &&
      width * depth <= 1048576 &&
      width <= 4096 &&
      depth <= 4096 &&
      levels < 65535
    ) ||
    height / cellHeight > 255 ||
    radius / cellSize > 127
  )
    fail("raster capacity exceeded");
  // Bound the sum of rasterized triangle footprints, including overlapping decks.
  let spans = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const a = 3 * indices[i]!,
      b = 3 * indices[i + 1]!,
      c = 3 * indices[i + 2]!;
    const cells = (axis: number) => {
      const x = positions[a + axis]!,
        y = positions[b + axis]!,
        z = positions[c + axis]!;
      return Math.ceil((Math.max(x, y, z) - Math.min(x, y, z)) / cellSize) + 1;
    };
    spans += cells(0) * cells(2);
    if (spans > 8388608) fail("raster span budget exceeded");
  }
  const { navMesh: mesh, intermediates } = generateSoloNavMesh(
    { positions, indices },
    {
      cellSize,
      cellHeight,
      walkableRadiusVoxels: Math.ceil(radius / cellSize + 0.5),
      walkableRadiusWorld: radius,
      walkableHeightVoxels: Math.ceil(height / cellHeight),
      walkableHeightWorld: height,
      walkableClimbVoxels: Math.floor(climb / cellHeight + 1e-9),
      walkableClimbWorld: climb,
      walkableSlopeAngleDegrees: slope,
      borderSize: 0,
      minRegionArea: 8,
      mergeRegionArea: 20,
      maxSimplificationError: 1.3,
      maxEdgeLength: 12,
      maxVerticesPerPoly: 6,
      detailSampleDistance: 6 * cellSize,
      detailSampleMaxError: cellHeight,
    },
  );
  const issue = intermediates.buildContext.logs.find((log) => log.type !== 0);
  if (issue) fail(issue.message);
  if (!mesh.nodes.length) fail("no walkable ground for profile");
  if (mesh.nodes.length > 32768 || intermediates.compactHeightfield.spanCount > 1048576)
    fail("polygon or span budget exceeded");
  const areas = [...(recipe.areas ?? [])].sort(byName);
  const links = [...(recipe.links ?? [])].sort(byName);
  if (areas.length > 63 || links.length > 256) fail("area or link capacity exceeded");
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
    geometry: hashString(JSON.stringify([positions, indices])),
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
  const data = JSON.stringify(surface);
  if (data.length > 16 * 1024 * 1024) fail("map exceeds 16 MiB");
  return { data, digest: surfaceDigest(data) };
}

export function bakeMaps3D(
  recipes: readonly MapRecipe3D[],
  fixed: ReadonlyMap<string, readonly FixedOccurrence3D[]>,
) {
  const navigation3D: Record<string, NavigationAsset3D> = {};

  for (const recipe of recipes) {
    const occurrences = fixed.get(recipe.scene);
    const key = recipe.name ?? recipe.scene;
    if (!occurrences || !key.trim() || key === "__proto__" || Object.hasOwn(navigation3D, key))
      throw mapError(recipe.scene, "invalid or duplicate map " + key);
    navigation3D[key] = bakeNavigation3D(recipe, occurrences);
  }

  return navigation3D;
}

export { mapPage } from "@takten/navigation/spatial/map";

export function bakeDocumentMaps3D(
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
  return bakeMaps3D(recipes, fixed);
}
