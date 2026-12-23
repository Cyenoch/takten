import { NodeIO, type Node, type Primitive } from "@gltf-transform/core";
import { InstancedMesh } from "@gltf-transform/extensions";
import {
  sampleMotion,
  type MotionPose,
  type MotionDocument,
  type MotionVector,
} from "@takten/animation/motion";
import { affine3D, type Affine3D } from "@takten/math";
import { inspectMotion } from "../motion";
import { extensions } from "../profile";
import { fitFrame, tileSize } from "./frame";
import { sheet } from "./image";
import type { MotionStripOptions } from "./index";
import { rasterize, readPaint, type Draw, type TextureCache } from "./raster";

function inverseBind(m: number[]): Affine3D {
  return {
    m00: m[0]!,
    m01: m[4]!,
    m02: m[8]!,
    m03: m[12]!,
    m10: m[1]!,
    m11: m[5]!,
    m12: m[9]!,
    m13: m[13]!,
    m20: m[2]!,
    m21: m[6]!,
    m22: m[10]!,
    m23: m[14]!,
  };
}

function skinPose(node: Node, names: Map<Node, string>, pose: MotionPose) {
  const skin = node.getSkin();
  if (!skin) return;
  const inverse = skin.getInverseBindMatrices();
  return skin.listJoints().map((joint, index) => {
    const matrix = pose.world[names.get(joint)!]!;
    return inverse
      ? affine3D.multiply(affine3D.identity(), matrix, inverseBind(inverse.getElement(index, [])))
      : matrix;
  });
}

function* instances(node: Node, world: Affine3D) {
  const instanced = node.getExtension<InstancedMesh>(InstancedMesh.EXTENSION_NAME);
  if (!instanced) {
    yield world;
    return;
  }
  const translation = instanced.getAttribute("TRANSLATION"),
    rotation = instanced.getAttribute("ROTATION"),
    scale = instanced.getAttribute("SCALE");
  const count = instanced.listAttributes()[0]!.getCount();
  for (let i = 0; i < count; i++) {
    const [x, y, z] = translation?.getElement(i, [0, 0, 0] as MotionVector) ?? [0, 0, 0];
    const [scaleX, scaleY, scaleZ] = scale?.getElement(i, [1, 1, 1] as MotionVector) ?? [1, 1, 1];
    const [qx, qy, qz, qw] = rotation?.getElement(i, [0, 0, 0, 1] as [
      number,
      number,
      number,
      number,
    ]) ?? [0, 0, 0, 1];
    const matrix = affine3D.fromTRS(affine3D.identity(), {
      x,
      y,
      z,
      scaleX,
      scaleY,
      scaleZ,
      qx,
      qy,
      qz,
      qw,
    });
    yield affine3D.multiply(matrix, world, matrix);
  }
}

function frontFace(m: Affine3D, doubleSided: boolean): Draw["frontFace"] {
  if (doubleSided) return "both";
  // Use the composed basis, including any reflection inherited from a parent.
  const determinant =
    m.m00 * (m.m11 * m.m22 - m.m12 * m.m21) +
    m.m01 * (m.m12 * m.m20 - m.m10 * m.m22) +
    m.m02 * (m.m10 * m.m21 - m.m11 * m.m20);
  return determinant < 0 ? "cw" : "ccw";
}

function positions(
  primitive: Primitive,
  world: Affine3D,
  skin: Affine3D[] | undefined,
  weights: number[] | undefined,
) {
  const attr = primitive.getAttribute("POSITION")!;
  const morphs = primitive.listTargets().map((target) => target.getAttribute("POSITION"));
  const slots = primitive.getAttribute("JOINTS_0"),
    influences = primitive.getAttribute("WEIGHTS_0");
  const points = new Float64Array(attr.getCount() * 3);
  const local = { x: 0, y: 0, z: 0 },
    point = { ...local };
  const value: MotionVector = [0, 0, 0],
    delta: MotionVector = [0, 0, 0],
    joints: number[] = [],
    factors: number[] = [];
  for (let i = 0; i < attr.getCount(); i++) {
    attr.getElement(i, value);
    for (let j = 0; j < morphs.length; j++) {
      const weight = weights?.[j],
        morph = morphs[j];
      if (!morph || !weight) continue;
      morph.getElement(i, delta);
      value[0] += delta[0] * weight;
      value[1] += delta[1] * weight;
      value[2] += delta[2] * weight;
    }
    local.x = value[0];
    local.y = value[1];
    local.z = value[2];
    if (!skin) {
      affine3D.transformPoint(point, world, local);
      points[i * 3] = point.x;
      points[i * 3 + 1] = point.y;
      points[i * 3 + 2] = point.z;
      continue;
    }
    slots!.getElement(i, joints);
    influences!.getElement(i, factors);
    for (let j = 0; j < 4; j++) {
      const weight = factors[j]!;
      if (!weight) continue;
      affine3D.transformPoint(point, skin[joints[j]!]!, local);
      points[i * 3] = points[i * 3]! + weight * point.x;
      points[i * 3 + 1] = points[i * 3 + 1]! + weight * point.y;
      points[i * 3 + 2] = points[i * 3 + 2]! + weight * point.z;
    }
  }
  return points;
}

async function sampleRow(glb: Uint8Array, clip: string, { times, scene }: MotionStripOptions) {
  const inspection = await inspectMotion(glb, "motion.glb");
  const take = inspection.clips[clip];
  if (!take)
    throw new Error(`clip: unknown "${clip}", choose ${Object.keys(inspection.clips).join(", ")}`);
  const selected = scene ?? take.scene;
  if (
    !inspection.scenes.includes(selected) ||
    take.tracks.some((t) => !inspection.targets[t.target]!.scenes.includes(selected))
  )
    throw new Error(`scene: "${selected}" does not contain clip "${clip}"`);
  const doc: MotionDocument = {
    version: 1,
    model: inspection.model,
    rig: inspection.rig,
    clips: inspection.clips,
    sockets: {},
  };
  const root = (await new NodeIO().registerExtensions(extensions).readBinary(glb)).getRoot();
  const nodes = root.listNodes();
  const names = new Map(
    Object.entries(inspection.targets).map(([id, target]) => [nodes[target.index]!, id]),
  );
  const paints = new Map<Primitive, Draw["paint"]>();
  const textures: TextureCache = new Map();
  const frames: Draw[][] = [];
  let remaining = 4_194_304;
  for (const time of times) {
    // Only reconcile an authored endpoint that rounded down in the GLB. Rounding
    // every sample can cross a STEP boundary when approaching it from the left.
    const end = take.duration;
    const pose = sampleMotion(doc, clip, time > end && Math.fround(time) === end ? end : time);
    const draws: Draw[] = [];
    for (const [node, id] of names) {
      const mesh = node.getMesh();
      if (!mesh || !inspection.targets[id]!.scenes.includes(selected)) continue;
      const skin = skinPose(node, names, pose);
      for (const primitive of mesh.listPrimitives()) {
        if (!paints.has(primitive)) paints.set(primitive, await readPaint(primitive, textures));
        const paint = paints.get(primitive)!;
        const doubleSided = primitive.getMaterial()?.getDoubleSided() ?? false;
        const indices = primitive.getIndices();
        const count = primitive.getAttribute("POSITION")!.getCount();
        for (const world of instances(node, pose.world[id]!)) {
          remaining -= Math.max(count, indices?.getCount() ?? 0);
          if (remaining < 0)
            throw new Error(
              "motion strip: geometry exceeds 4,194,304 vertex or index samples per row",
            );
          draws.push({
            points: positions(primitive, world, skin, pose.local[id]!.weights),
            frontFace: frontFace(world, doubleSided),
            indices,
            paint,
          });
        }
      }
    }
    frames.push(draws);
  }
  return { frames, scene: selected, clip, digest: inspection.digest };
}

/** The same orthographic projection fits every posed vertex in both rows. */
export async function renderMotionStrip(glb: Uint8Array, options: MotionStripOptions) {
  const { before, beforeClip, clip, times, camera = "iso" } = options;
  if (times.length < 1 || times.length > 4 || times.some((t) => !(t >= 0 && Number.isFinite(t))))
    throw new Error("times: expected 1–4 nonnegative finite seconds");
  const size = tileSize(options, times.length * (before ? 2 : 1));
  const rows = [];
  if (before) rows.push(await sampleRow(before, beforeClip ?? clip, options));
  rows.push(await sampleRow(glb, clip, options));
  const all = rows.flatMap((row) => row.frames);
  const min: MotionVector = [Infinity, Infinity, Infinity],
    max: MotionVector = [-Infinity, -Infinity, -Infinity];
  for (const draws of all)
    for (const { points } of draws)
      for (let i = 0; i < points.length; i++) {
        const axis = i % 3;
        min[axis] = Math.min(min[axis]!, points[i]!);
        max[axis] = Math.max(max[axis]!, points[i]!);
      }
  const frame = fitFrame(camera, size, min, max);
  const png = await sheet(
    all.map((draws) => rasterize(draws, frame)),
    size.width,
    size.height,
    times.length,
  );
  return {
    png,
    frame,
    times,
    stage: "delivery",
    units: "s",
    rows: rows.map(({ scene, clip, digest }) => ({ scene, clip, digest })),
  };
}
