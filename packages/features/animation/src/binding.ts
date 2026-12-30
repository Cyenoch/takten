import { createWorld, type EntityId } from "@takten/ecs";
import {
  addTransform,
  ChildOf,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  Inherit2D,
  worldMatrixNow,
} from "@takten/transform";
import { detAtan2, detHypot } from "@takten/math";
import { Bone2D, spawnBone } from "./skeleton";
import { AnimationPart } from "./parts";
import { JiggleBone2D, createJiggle } from "./jiggle";
import { IkChain2D, solveChain } from "./ik";
import { PhysicalBone2D } from "./physicalBone";
import { mat2d, triangulate } from "@takten/math";
import { normalizeSkin, type SkinDoc, type Binding2D } from "./skinDoc";
import { loadSkin, MAX_VERTEX_BONES } from "./skinData";
import { blend } from "./skin";

export type { Binding2D };
type Weights = Readonly<Record<string, number>>;
type Vertex = SkinDoc["vertices"][string];

function normalize(id: string, scores: Weights, fixed: Weights = {}): Weights {
  const left = 1 - Object.values(fixed).reduce((a, b) => a + b, 0);
  const count = MAX_VERTEX_BONES - Object.values(fixed).filter((w) => w > 0).length;
  const choices = Object.keys(scores)
    .sort()
    .filter((name) => !Object.hasOwn(fixed, name) && scores[name]! > 0)
    .sort((a, b) => scores[b]! - scores[a]!)
    .slice(0, count);
  if (count < 0 || left < -1e-10 || (left > 1e-10 && !choices.length))
    throw new Error(`${id}: impossible locked weights or unbound vertex`);
  const total = choices.reduce((sum, name) => sum + scores[name]!, 0);
  const weights = Object.fromEntries(Object.entries(fixed).filter(([, w]) => w > 0));
  if (left > 1e-10) for (const name of choices) weights[name] = (left * scores[name]!) / total;
  return weights;
}

function boneScores(binding: Binding2D, x: number, y: number) {
  return Object.fromEntries(
    Object.entries(binding.bones).map(([name, b]) => {
      const dx = b.endX - b.x,
        dy = b.endY - b.y;
      const t = Math.min(1, Math.max(0, ((x - b.x) * dx + (y - b.y) * dy) / (dx * dx + dy * dy)));
      const u = x - b.x - t * dx,
        v = y - b.y - t * dy;
      return [name, 1 / (1 + u * u + v * v)];
    }),
  );
}

/** The outer ring and holes are in source pixels, before atlas trimming. */
export function bindLayer(
  binding: Binding2D,
  outline: readonly number[],
  holes: readonly number[][] = [],
): SkinDoc {
  const indices = triangulate(outline, holes);
  if (!indices.length) throw new Error(binding.texture + ": empty outline");
  const points = [...outline, ...holes.flat()];
  const vertices: Record<string, Vertex> = {};
  for (let i = 0; i < points.length; i += 2) {
    const id = "v" + i / 2,
      x = points[i]!,
      y = points[i + 1]!;
    if (x < 0 || x > binding.width || y < 0 || y > binding.height)
      throw new Error(id + ": outside layer");
    vertices[id] = {
      x,
      y,
      u: x / binding.width,
      v: y / binding.height,
      bones: normalize(id, boneScores(binding, x, y)),
    };
  }
  const triangles: Record<string, string> = {};
  for (let i = 0; i < indices.length; i += 3)
    triangles["t" + i / 3] = indices
      .slice(i, i + 3)
      .map((v) => "v" + v)
      .join(" ");
  return normalizeSkin({ binding, vertices, triangles }, binding.texture);
}

function unit(weights: Weights) {
  const total = Object.values(weights).reduce((a, b) => a + b, 0);
  return Math.abs(1 - total) < 1e-10 ? weights : normalize("weights", weights);
}

/** A stroke reads all adjacent weights from the original mesh, independent of pointer order. */
export function paintWeights(
  doc: SkinDoc,
  ids: Iterable<string>,
  bone: string,
  strength: number | "smooth",
): SkinDoc {
  if (doc.binding && !Object.hasOwn(doc.binding.bones, bone))
    throw new Error("Missing bone " + bone);
  const vertices = { ...doc.vertices };
  const locks = doc.binding?.locks ?? {};
  if (
    strength !== "smooth" &&
    (!Number.isFinite(strength) || strength < 0 || strength > 1 || Object.hasOwn(locks, bone))
  )
    throw new Error(bone + ": select an unlocked bone and a weight from 0 to 1");
  const neighbors = new Map<string, Set<string>>();
  if (strength === "smooth")
    for (const triangle of Object.values(doc.triangles)) {
      const corners = triangle.split(" ");
      for (const id of corners) {
        const adjacent = neighbors.get(id) ?? new Set();
        for (const other of corners) if (other !== id) adjacent.add(other);
        neighbors.set(id, adjacent);
      }
    }
  for (const id of new Set(ids)) {
    const original = doc.vertices[id]!;
    const before = unit(original.bones);
    const fixed = Object.fromEntries(Object.keys(locks).map((name) => [name, before[name] ?? 0]));
    let scores = before;
    if (strength === "smooth") {
      const sums: Record<string, number> = Object.create(null);
      for (const other of neighbors.get(id) ?? [])
        for (const [name, w] of Object.entries(unit(doc.vertices[other]!.bones)))
          sums[name] = (sums[name] ?? 0) + w;
      scores = sums;
    } else fixed[bone] = strength;
    // Painting a segment to 100% removes all other weights from the document.
    if (doc.binding && !Object.keys(scores).some((name) => !Object.hasOwn(fixed, name))) {
      scores = boneScores(doc.binding, original.x, original.y);
    }
    vertices[id] = { ...original, bones: normalize(id, scores, fixed) };
  }
  const used = new Set(Object.values(vertices).flatMap((v) => Object.keys(v.bones)));
  const binds = Object.fromEntries(
    Object.entries(doc.binds ?? {}).filter(([name]) => used.has(name)),
  );
  return normalizeSkin({ ...doc, vertices, binds }, "stroke");
}

/** A candidate only. The caller commits it after the artist reviews dropped and remapped vertices. */
export function remapLayer(previous: SkinDoc, incoming: SkinDoc) {
  if (!incoming.binding) throw new Error("Replacement needs a binding");
  const locks = Object.fromEntries(
    Object.entries(previous.binding?.locks ?? {}).filter(([name]) =>
      Object.hasOwn(incoming.binding!.bones, name),
    ),
  );
  const binding = { ...incoming.binding, locks: { ...locks, ...incoming.binding.locks } };
  const byUV = new Map(Object.entries(previous.vertices).map(([id, v]) => [v.u + "," + v.v, id]));
  const vertices = { ...incoming.vertices };
  const changed: string[] = [];
  const missing = new Set<string>(
    Object.keys(previous.binding?.bones ?? {}).filter(
      (key) => !Object.hasOwn(incoming.binding!.bones, key),
    ),
  );
  const used = new Set<string>();
  const old = Object.entries(previous.vertices);
  for (const [id, v] of Object.entries(vertices)) {
    const same = previous.vertices[id];
    const exact = same?.u === v.u && same.v === v.v ? id : byUV.get(v.u + "," + v.v);
    const distance = (point: Vertex) => (v.u - point.u) ** 2 + (v.v - point.v) ** 2;
    const source = exact ?? old.reduce((a, b) => (distance(a[1]) <= distance(b[1]) ? a : b))[0];
    if (!exact) changed.push(id);
    else used.add(exact);
    const weights = previous.vertices[source]!.bones;
    const lost = Object.keys(weights).filter(
      (name) => !Object.hasOwn(incoming.binding!.bones, name),
    );
    for (const name of lost) missing.add(name);
    if (!lost.length) vertices[id] = { ...v, bones: weights };
    else {
      if (exact) changed.push(id);
      const remaining = Object.fromEntries(
        Object.entries(weights).filter(([name]) => !lost.includes(name)),
      );
      const fixed = Object.fromEntries(
        Object.keys(binding.locks).map((name) => [name, weights[name] ?? 0]),
      );
      const scores = Object.keys(remaining).some((name) => !Object.hasOwn(fixed, name))
        ? remaining
        : boneScores(binding, v.x, v.y);
      vertices[id] = { ...v, bones: normalize(id, scores, fixed) };
    }
  }
  const names = new Set(Object.values(vertices).flatMap((v) => Object.keys(v.bones)));
  const binds = Object.fromEntries(
    Object.entries(previous.binds ?? {}).filter(([name]) => names.has(name)),
  );
  const removed = old.map(([id]) => id).filter((id) => !used.has(id));
  return {
    doc: normalizeSkin({ ...incoming, binding, vertices, binds }, "replacement"),
    removed,
    changed,
    missing: [...missing],
  };
}

export function bindingBones(binding: Binding2D) {
  const bones = binding.bones;
  const direction = (b: Binding2D["bones"][string]) => detAtan2(b.endY - b.y, b.endX - b.x);
  return Object.entries(bones).map(([name, bone]) => {
    const parent = bone.parent ? bones[bone.parent] : undefined;
    const angle = parent ? direction(parent) : 0;
    const inverse = mat2d.invert(
      mat2d.identity(),
      mat2d.fromTRS(mat2d.identity(), parent?.x ?? 0, parent?.y ?? 0, angle, 1, 1),
    );
    const local = mat2d.transformPoint({ x: 0, y: 0 }, inverse, bone.x, bone.y);
    return {
      name,
      parent: bone.parent,
      ...local,
      rotation: direction(bone) - angle,
      length: detHypot(bone.endX - bone.x, bone.endY - bone.y),
    };
  });
}

export interface BindingPreview {
  readonly target?: { tip: string; x: number; y: number };
  readonly spring?: string;
  readonly steps?: number;
  readonly stepDt?: number;
  readonly keyed?: (name: string, seconds: number) => number | undefined;
}

/** The editor uses an isolated skeleton so previewing a spring never advances the edited world. */
export function bindingPose(doc: SkinDoc, rotations: Weights, options: BindingPreview = {}) {
  if (!doc.binding) throw new Error("Choose a layer and bind bones first");
  const bones = bindingBones(doc.binding);
  const world = createWorld({
    maxEntities: bones.length + 4,
    components: [
      Transform2D,
      GlobalTransform2D,
      PrevGlobalTransform2D,
      Inherit2D,
      Bone2D,
      AnimationPart,
      JiggleBone2D,
      IkChain2D,
      PhysicalBone2D,
    ],
    relations: [ChildOf],
  });
  try {
    const root = world.spawn();
    addTransform(world, root);
    const entities = new Map<string, EntityId>();
    function spawn(name: string): EntityId {
      const known = entities.get(name);
      if (known !== undefined) return known;
      const b = bones.find((b) => b.name === name);
      if (!b) throw new Error("Missing bone " + name);
      const entity = spawnBone(world, { ...b, parent: b.parent ? spawn(b.parent) : root });
      entities.set(name, entity);
      return entity;
    }
    for (const b of bones) spawn(b.name);
    const target = options.target;
    if (target) {
      const goal = world.spawn();
      addTransform(world, goal, { x: target.x, y: target.y });
      world.add(spawn(target.tip), IkChain2D, { target: goal, bones: 2 });
    }
    if (options.spring) world.add(spawn(options.spring), JiggleBone2D);
    const jiggle = options.spring ? createJiggle(world) : undefined;
    const dt = options.stepDt ?? 1 / 60;
    if (options.steps) jiggle?.(dt);
    for (let step = 0; step <= (options.steps ?? 0); step++) {
      for (const b of bones) {
        const angle = options.keyed?.(b.name, step * dt) ?? b.rotation + (rotations[b.name] ?? 0);
        world.setField(spawn(b.name), Transform2D, "rotation", angle);
      }
      if (target) solveChain(world, spawn(target.tip));
      jiggle?.(dt);
    }
    const skin = loadSkin("preview", doc);
    const frames = Object.fromEntries(
      bones.map((b) => [b.name, worldMatrixNow(world, spawn(b.name), mat2d.identity())]),
    );
    const motions = skin.bones.map((name, i) => {
      const b = doc.binding!.bones[name];
      if (!b) throw new Error("Missing bone " + name);
      const rest = mat2d.fromTRS(
        mat2d.identity(),
        b.x,
        b.y,
        detAtan2(b.endY - b.y, b.endX - b.x),
        1,
        1,
      );
      return mat2d.multiply(
        mat2d.identity(),
        frames[name]!,
        skin.unbind[i] ?? mat2d.invert(rest, rest),
      );
    });
    const positions = new Float32Array(skin.positions.length);
    blend(skin, motions, positions);
    return {
      frames,
      vertices: Object.fromEntries(
        Object.keys(doc.vertices)
          .sort()
          .map((id, i) => [id, { x: positions[i * 2]!, y: positions[i * 2 + 1]! }]),
      ),
    };
  } finally {
    world.dispose();
  }
}
