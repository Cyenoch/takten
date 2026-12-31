import { readFileSync } from "node:fs";
import { validateModelSelection3D } from "@takten/assets";
import { openingBasis3D, openingFace3D, type OpeningRect3D } from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import { authoredTransform3D, type SceneData } from "@takten/scene/runtime";
import type { Project } from "@takten/tools-host";
import { Box3, InstancedMesh, Matrix4, Mesh, SkinnedMesh, Triangle, Vector3 } from "three";
import { Octree } from "three/addons/math/Octree.js";
import { subpackageOf, type ConvertedAsset } from "./assets";
import { bakeFingerprint, cachedBake, engineSourceInputs } from "./bakes";
import { modelBindings, openModelGeometry } from "./modelGeometry";

interface Aperture {
  readonly id: string;
  readonly modelToOpening: Affine3D;
}

function wallOpenings(scene: SceneData, plan?: SceneData["presentation"]) {
  const { entities } = plan ?? scene;
  const openings = new Map<number, Aperture[]>();
  const world = (part: number) => authoredTransform3D(scene, part, plan);
  for (const { id, components } of entities) {
    const rect = components.Opening3D;
    if (!rect) continue;
    const from = Number(rect.from);
    const face = rect.face as OpeningRect3D["face"];
    const aperture = openingBasis3D(world(from), {
      face,
      u: Number(rect.u),
      v: Number(rect.v),
      width: Number(rect.width),
      height: Number(rect.height),
    });
    // Adjacent rooms can both name the same wall for this aperture.
    const walls = new Set([entities[from]!.components.Interior3D![face]]);
    if (typeof rect.to === "number") {
      const side = openingFace3D(aperture, affine3D.invert(affine3D.identity(), world(rect.to)));
      if (side) walls.add(entities[rect.to]!.components.Interior3D![side]);
    }
    for (const wall of walls) {
      if (typeof wall !== "number" || !entities[wall]!.components.VisibilityRange3D?.base) continue;
      const inverse = affine3D.invert(affine3D.identity(), aperture);
      const modelToOpening = affine3D.multiply(inverse, inverse, world(wall));
      const list = openings.get(wall) ?? [];
      list.push({ id, modelToOpening });
      openings.set(wall, list);
    }
  }
  return openings;
}

export function spatialLevels(scenes: Readonly<Record<string, SceneData>>) {
  return Object.values(scenes).flatMap((scene) => {
    const plan = scene.presentation;
    const parts = plan?.entities ?? scene.entities;
    if (!parts.some(({ components }) => components.VisibilityRange3D?.base)) return [];
    const openings = wallOpenings(scene, plan);
    return parts.flatMap(({ id, components }, index) => {
      const range = components.VisibilityRange3D;
      const model = components.Model3D;
      const surface = components.Surface3D;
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
          location: scene.file + " entity " + id,
          placement: {
            file: scene.file,
            part: id,
            chunk: typeof range.chunk === "number" ? parts[range.chunk]!.id : id,
            zone: typeof range.zone === "number" ? parts[range.zone]!.id : undefined,
            transform: authoredTransform3D(scene, index, plan),
            near: Number(range.near),
            far: Number(range.far),
            minimumDistance: Number(range.minimumDistance),
            tolerance: Number(range.tolerance),
            shadowTolerance: Number(range.shadowTolerance),
            slot: String(surface?.slot ?? ""),
            alphaMode: surface?.alphaMode,
            layer: model.layer,
          },
          exact: source.path,
          base: base.path,
          scene: String(model?.scene ?? ""),
          deviation: Number(range?.deviation),
          ...(surface && surface.alphaMode !== "opaque" && { coverageSlot: String(surface.slot) }),
          ...(openings.has(index) && { openings: openings.get(index) }),
        },
      ];
    });
  });
}

/** A designated wall must leave the opening clear along its local outward axis.
 * The frame may touch the edge. Use the preceding float32 value for the open interval. */
function checkApertures(
  faces: readonly Triangle[],
  openings: readonly Aperture[],
  location: string,
) {
  const edge = 0.5 - 2 ** -25;
  const window = new Box3(new Vector3(-edge, -edge, -1), new Vector3(edge, edge, 1));
  const projected = new Triangle();
  for (const { id, modelToOpening } of openings) {
    for (const face of faces) {
      affine3D.transformPoint(projected.a, modelToOpening, face.a);
      affine3D.transformPoint(projected.b, modelToOpening, face.b);
      affine3D.transformPoint(projected.c, modelToOpening, face.c);
      projected.a.z = projected.b.z = projected.c.z = 0;
      if (window.intersectsTriangle(projected))
        throw new Error(location + ": wall closes opening " + id);
    }
  }
}

/** Read the delivered buffers, including their actual index, normalization and instance transforms. */
async function triangles(path: string, asset: ConvertedAsset, scene: string, generated: boolean) {
  const { descriptor, parse, gltf } = await openModelGeometry(path, asset.file);
  validateModelSelection3D(path, descriptor, { scene });
  // GLTFLoader only retains bindings for one scene. Ignore roots outside the selected one.
  const name = scene || descriptor.defaultScene;
  const selectedScene = gltf.at("scenes").item(descriptor.scenes.indexOf(name)).value;
  const input = { ...descriptor.gltf, scene: 0, scenes: [selectedScene], animations: [] };
  const { scene: selected, parser } = await parse(input);
  const { nodeIndex, primitiveIndex } = modelBindings(descriptor, parser);
  selected.updateMatrixWorld(true);
  const slots = new Map<string, { material: string; faces: Triangle[] }>();
  selected.traverse((mesh) => {
    if (!(mesh instanceof Mesh)) return;
    if (mesh instanceof SkinnedMesh || mesh.morphTargetInfluences || Array.isArray(mesh.material))
      throw new Error(path + ": spatial levels require rigid triangle primitives");
    const material = mesh.material;
    const slot = [material.name, material.side, material.transparent, material.alphaTest];
    // Authored bases may combine meshes. Generated bases must match each original binding.
    if (generated) {
      const node = nodeIndex(mesh);
      slot.push(name, gltf.at("nodes").item(node).at("name").string(), primitiveIndex(mesh, node));
    }
    const { index } = mesh.geometry;
    const positions = mesh.geometry.getAttribute("position");
    for (let j = 0; j < (mesh instanceof InstancedMesh ? mesh.count : 1); j++) {
      const key = JSON.stringify(generated ? [...slot, j] : slot);
      const group = slots.get(key) ?? { material: material.name, faces: new Array<Triangle>() };
      slots.set(key, group);
      const matrix = new Matrix4();
      if (mesh instanceof InstancedMesh) mesh.getMatrixAt(j, matrix);
      matrix.premultiply(mesh.matrixWorld);
      const point = (i: number) =>
        new Vector3()
          .fromBufferAttribute(positions, index ? index.getX(i) : i)
          .applyMatrix4(matrix);
      for (let i = 0; i < (index?.count ?? positions.count); i += 3)
        group.faces.push(new Triangle(point(i), point(i + 1), point(i + 2)));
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
  if (a.length === b.length && a.every((face, index) => face.equals(b[index]!))) return 0;
  const nearest = new Vector3();
  const distance = (target: Triangle, point: Vector3) =>
    target.closestPointToPoint(point, nearest).distanceToSquared(point);
  const limitSquared = limit * limit;
  let boundSquared = 0;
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
        const da = distance(target, a),
          db = distance(target, b),
          dc = distance(target, c);
        const mask =
          Number(da <= limitSquared) +
          2 * Number(db <= limitSquared) +
          4 * Number(dc <= limitSquared);
        if (mask === 7) {
          boundSquared = Math.max(boundSquared, da, db, dc);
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
  return Math.sqrt(boundSquared);
}

type Level = ReturnType<typeof spatialLevels>[number];
type MeshSlots = Awaited<ReturnType<typeof triangles>>;

function measureMesh(mesh: MeshSlots) {
  const bounds = new Box3();
  let triangles = 0;
  for (const slot of mesh.values()) {
    triangles += slot.faces.length;
    for (const { a, b, c } of slot.faces) bounds.expandByPoint(a).expandByPoint(b).expandByPoint(c);
  }
  return { triangles, min: bounds.min.toArray(), max: bounds.max.toArray() };
}

interface Certificate {
  readonly exact: ReturnType<typeof measureMesh>;
  readonly base: ReturnType<typeof measureMesh>;
  readonly bound: number;
  readonly materials: readonly string[];
}

function placementBounds(certificate: Certificate, world: Affine3D) {
  const box = new Box3();
  const point = new Vector3();
  for (const { min, max } of [certificate.exact, certificate.base]) {
    for (let c = 0; c < 8; c++) {
      point.set((c & 1 ? max : min)[0], (c & 2 ? max : min)[1], (c & 4 ? max : min)[2]);
      affine3D.transformPoint(point, world, point);
      box.expandByPoint(point);
    }
  }
  return { min: box.min.toArray(), max: box.max.toArray() };
}

export type SpatialIndex = NonNullable<Awaited<ReturnType<typeof verifyLevels>>>;

export async function modelResource(project: Project, path: string, asset: ConvertedAsset) {
  const siblings = asset.file.siblings ?? [];
  return {
    revision: bakeFingerprint(
      await asset.file.content.bytes(),
      ...siblings.flatMap(({ path, bytes }) => [path, bytes]),
    ),
    subpackage: subpackageOf(project, path),
    bytes: siblings.reduce((size, file) => size + file.bytes.byteLength, asset.file.content.size),
    files: [path, ...siblings.map((file) => file.path)],
  };
}

let verifier: string | undefined;

export async function verifyLevels(
  project: Project,
  levels: readonly Level[],
  assets: ReadonlyMap<string, ConvertedAsset>,
  target: string,
) {
  if (!levels.length) return;
  // The verifier and its decoder are loaded once per build process.
  verifier ??= bakeFingerprint(
    ...engineSourceInputs([import.meta.path]).map((path) => readFileSync(path)),
    readFileSync(Bun.resolveSync("three/package.json", import.meta.dir)),
  );
  const resources = new Map<string, Awaited<ReturnType<typeof modelResource>>>();
  const cache = new Map<string, MeshSlots>();
  const checked = new Map<string, Certificate>();
  const placements = [];
  for (const {
    location,
    exact,
    base,
    scene,
    deviation,
    coverageSlot,
    openings,
    placement,
  } of levels) {
    const source = assets.get(base)?.file.levelSource;
    if (source && source !== exact)
      throw new Error(`${location}: ${base} is generated from ${source}, expected ${exact}`);
    const generated = source !== undefined;
    const key = JSON.stringify([exact, base, scene, deviation, generated, coverageSlot, openings]);
    const fingerprint = async (path: string) => {
      const known = resources.get(path);
      if (known) return known.revision;
      const asset = assets.get(path);
      if (!asset) throw new Error(target + " " + location + ": missing spatial level " + path);
      const resource = await modelResource(project, path, asset);
      resources.set(path, resource);
      return resource.revision;
    };
    const inputs = [verifier, key, await fingerprint(exact), await fingerprint(base)];
    const certify = async () => {
      const read = async (path: string) => {
        // Avoid retaining the expanded triangles of every generated forest until the build ends.
        const id = JSON.stringify([path, scene]);
        const cached = !generated && cache.get(id);
        if (cached) return cached;
        const geometry = await triangles(path, assets.get(path)!, scene, generated).catch(
          (cause: unknown) => {
            if (!(cause instanceof Error)) throw cause;
            throw new Error(location + ": " + path + ": " + cause.message, { cause });
          },
        );
        if (!generated) cache.set(id, geometry);
        return geometry;
      };
      const first = await read(exact),
        second = await read(base);
      let reduced = false;
      let bound = 0;
      for (const slot of new Set([...first.keys(), ...second.keys()])) {
        const a = first.get(slot),
          b = second.get(slot);
        if (!a || !b)
          throw new Error(location + ": incompatible slot or coverage " + slot + " in " + base);
        if (openings) {
          checkApertures(a.faces, openings, location + " " + exact);
          checkApertures(b.faces, openings, location + " " + base);
        }
        if (generated && a.faces.length !== b.faces.length) {
          if (coverageSlot === a.material)
            throw new Error(
              `${location}: ${base} simplifies Surface3D.slot "${coverageSlot}" with an alpha override`,
            );
          reduced = true;
        }
        bound = Math.max(
          bound,
          certifyDeviation(
            a.faces,
            b.faces,
            deviation,
            location + " " + exact + " / " + base + " " + slot,
          ),
        );
      }
      if (generated && !reduced)
        throw new Error(`${location}: ${base} does not reduce the selected scene of ${exact}`);
      const result: Certificate = {
        exact: measureMesh(first),
        base: measureMesh(second),
        bound,
        materials: [...new Set([...first.values()].map((slot) => slot.material))],
      };
      return { record: new TextEncoder().encode(JSON.stringify(result)) };
    };
    let certificate = checked.get(key);
    if (!certificate) {
      const { outputs } = await cachedBake(
        project.root,
        { name: "spatial.levels", inputs },
        certify,
      );
      certificate = JSON.parse(new TextDecoder().decode(outputs.record)) as Certificate;
      checked.set(key, certificate);
    }
    const { transform, ...owner } = placement;
    placements.push({
      ...owner,
      scene,
      exact,
      base,
      deviation,
      coverageSlot,
      openings: openings?.map(({ id }) => id),
      bounds: placementBounds(certificate, transform),
      certificate,
    });
  }
  const index = { version: 1, target, resources: Object.fromEntries(resources), placements };
  return { ...index, revision: bakeFingerprint(JSON.stringify(index)) };
}
