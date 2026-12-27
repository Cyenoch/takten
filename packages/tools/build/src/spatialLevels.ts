import { readFileSync } from "node:fs";
import { validateModelSelection3D } from "@takten/assets";
import type { SceneData } from "@takten/scene/runtime";
import { Box3, InstancedMesh, Matrix4, Mesh, SkinnedMesh, Triangle, Vector3 } from "three";
import { Octree } from "three/addons/math/Octree.js";
import type { ConvertedAsset } from "./assets";
import { bakeFingerprint, cachedBake, engineSourceInputs } from "./bakes";
import { openModelGeometry } from "./modelGeometry";

export function spatialLevels(scenes: Readonly<Record<string, SceneData>>) {
  return Object.values(scenes).flatMap(({ file, entities, presentation }) =>
    [...entities, ...(presentation?.entities ?? [])].flatMap(({ id, components }) => {
      const range = components.VisibilityRange3D;
      const model = components.Model3D;
      const source = model?.source,
        base = range?.base;
      if (
        !base ||
        typeof base !== "object" ||
        !("asset" in base) ||
        !source ||
        typeof source !== "object" ||
        !("asset" in source)
      )
        return [];
      return [
        {
          location: file + " entity " + id,
          exact: source.path,
          base: base.path,
          scene: String(model?.scene ?? ""),
          deviation: Number(range?.deviation),
        },
      ];
    }),
  );
}

/** Read the delivered buffers, including their actual index, normalization and instance transforms. */
async function triangles(path: string, asset: ConvertedAsset, scene: string) {
  const { descriptor, loader } = await openModelGeometry(path, asset.file);
  validateModelSelection3D(path, descriptor, { scene });
  const model = await loader.parseAsync(JSON.stringify(descriptor.gltf), "");
  const selected = model.scenes[descriptor.scenes.indexOf(scene || descriptor.defaultScene)]!;
  selected.updateMatrixWorld(true);
  const slots = new Map<string, Triangle[]>();
  selected.traverse((mesh) => {
    if (!(mesh instanceof Mesh)) return;
    if (mesh instanceof SkinnedMesh || mesh.morphTargetInfluences || Array.isArray(mesh.material))
      throw new Error(path + ": spatial levels require rigid triangle primitives");
    const material = mesh.material;
    const key = JSON.stringify([
      material.name,
      material.side,
      material.transparent,
      material.alphaTest,
    ]);
    const list = slots.get(key) ?? [];
    slots.set(key, list);
    const { index } = mesh.geometry;
    const positions = mesh.geometry.getAttribute("position");
    for (let j = 0; j < (mesh instanceof InstancedMesh ? mesh.count : 1); j++) {
      const matrix = new Matrix4();
      if (mesh instanceof InstancedMesh) mesh.getMatrixAt(j, matrix);
      matrix.premultiply(mesh.matrixWorld);
      const point = (i: number) =>
        new Vector3()
          .fromBufferAttribute(positions, index ? index.getX(i) : i)
          .applyMatrix4(matrix);
      for (let i = 0; i < (index?.count ?? positions.count); i += 3)
        list.push(new Triangle(point(i), point(i + 1), point(i + 2)));
    }
  });
  if (!slots.size) throw new Error(path + ": empty spatial level");
  return slots;
}

/** A triangle is convex. Bounding all three distances to the same opposing
 * triangle certifies the entire patch. Split uncertain patches at their longest edge. */
export function certifyDeviation(
  a: readonly Triangle[],
  b: readonly Triangle[],
  limit: number,
  location: string,
) {
  const nearest = new Vector3();
  let work = 4_000_000;
  function cover(source: readonly Triangle[], other: readonly Triangle[]) {
    const tree = new Octree();
    // Large walls and floors can occupy several leaves. Stop at 16 cells per axis.
    tree.maxLevel = 3;
    for (const face of other) tree.addTriangle(face);
    // Octree only pads the minimum. Rounding a child box inward can otherwise
    // discard an entire wall on the maximum face before the distance check.
    tree.bounds.expandByScalar(limit);
    tree.build();
    const region = new Box3();
    const targets: Triangle[] = [];
    const pending = [...source];
    while (pending.length) {
      const face = pending.pop()!;
      const { a, b, c } = face;
      targets.length = 0;
      region.setFromPoints([a, b, c]).expandByScalar(limit);
      tree.getBoxTriangles(region, targets);
      let covered = false;
      let corners = 0;
      for (const target of targets) {
        if (--work < 0)
          throw new Error(location + ": deviation verification exceeded the build work limit");
        const close = (v: Vector3) =>
          target.closestPointToPoint(v, nearest).distanceToSquared(v) <= limit * limit;
        const mask = Number(close(a)) + 2 * Number(close(b)) + 4 * Number(close(c));
        if (mask === 7) {
          covered = true;
          break;
        }
        corners |= mask;
      }
      if (covered) continue;
      if (corners !== 7) throw new Error(location + ": deviation exceeds " + limit + " m");
      const ab = a.distanceToSquared(b),
        bc = b.distanceToSquared(c),
        ca = c.distanceToSquared(a);
      const [start, end, opposite] =
        ab >= bc && ab >= ca ? [a, b, c] : bc >= ca ? [b, c, a] : [c, a, b];
      const mid = start.clone().lerp(end, 0.5);
      if (mid.equals(start) || mid.equals(end))
        throw new Error(location + ": cannot certify deviation");
      pending.push(new Triangle(start, mid, opposite), new Triangle(mid, end, opposite));
    }
  }
  cover(a, b);
  cover(b, a);
}

let verifier: string | undefined;

export async function verifyLevels(
  root: string,
  levels: ReturnType<typeof spatialLevels>,
  assets: ReadonlyMap<string, ConvertedAsset>,
) {
  if (!levels.length) return;
  // The verifier and its decoder are loaded once per build process.
  verifier ??= bakeFingerprint(
    ...engineSourceInputs([import.meta.path]).map((path) => readFileSync(path)),
    readFileSync(Bun.resolveSync("three/package.json", import.meta.dir)),
  );
  const fingerprints = new Map<string, string>();
  const cache = new Map<string, Awaited<ReturnType<typeof triangles>>>();
  const checked = new Set<string>();
  for (const { location, exact, base, scene, deviation } of levels) {
    const key = JSON.stringify([exact, base, scene, deviation]);
    if (checked.has(key)) continue;
    checked.add(key);
    const fingerprint = async (path: string) => {
      const known = fingerprints.get(path);
      if (known) return known;
      const asset = assets.get(path);
      if (!asset) throw new Error(location + ": missing spatial level " + path);
      const hash = bakeFingerprint(
        await asset.file.content.bytes(),
        ...(asset.file.siblings ?? []).flatMap(({ path, bytes }) => [path, bytes]),
      );
      fingerprints.set(path, hash);
      return hash;
    };
    const inputs = [verifier, key, await fingerprint(exact), await fingerprint(base)];
    await cachedBake(root, { name: "spatial.levels", inputs }, async () => {
      const read = async (path: string) => {
        const id = JSON.stringify([path, scene]);
        if (!cache.has(id)) cache.set(id, await triangles(path, assets.get(path)!, scene));
        return cache.get(id)!;
      };
      const first = await read(exact),
        second = await read(base);
      for (const slot of new Set([...first.keys(), ...second.keys()])) {
        const a = first.get(slot),
          b = second.get(slot);
        if (!a || !b)
          throw new Error(location + ": incompatible slot or coverage " + slot + " in " + base);
        certifyDeviation(a, b, deviation, location + " " + exact + " / " + base);
      }
      return {};
    });
  }
}
