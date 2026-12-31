import type { Primitive, Root } from "@gltf-transform/core";
import { sampleMotion, type MotionDocument, type MotionVector } from "@takten/animation/motion";
import { affine3D, type Affine3D } from "@takten/math";
import { instances, positions, skinPose, type TextureCache } from "../gltfGeometry";
import { openMotion, type MotionInspection } from "../motion";
import type { MotionPose } from "@takten/animation/motion";
import { fitFrame, tileSize } from "./frame";
import { sheet } from "./image";
import type { MotionStripOptions } from "./index";
import { rasterize, readPaint, type Draw } from "./raster";

function frontFace(m: Affine3D, doubleSided: boolean): Draw["frontFace"] {
  if (doubleSided) return "both";
  const determinant = affine3D.determinant(m);
  return determinant < 0 ? "cw" : "ccw";
}

async function sampleRow(glb: Uint8Array, clip: string, { times, scene }: MotionStripOptions) {
  const { inspection, document } = await openMotion(glb, "motion.glb");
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
  const draw = motionGeometry(document.getRoot(), inspection);
  const frames: Draw[][] = [];
  let remaining = 4_194_304;
  for (const time of times) {
    // Only reconcile an authored endpoint that rounded down in the GLB. Rounding
    // every sample can cross a STEP boundary when approaching it from the left.
    const end = take.duration;
    const pose = sampleMotion(doc, clip, time > end && Math.fround(time) === end ? end : time);
    frames.push(
      await draw(pose, selected, (amount) => {
        remaining -= amount;
        if (remaining < 0)
          throw new Error(
            "motion strip: geometry exceeds 4,194,304 vertex or index samples per row",
          );
      }),
    );
  }
  return { frames, scene: selected, clip, digest: inspection.digest };
}

export function motionGeometry(root: Root, inspection: MotionInspection) {
  const nodes = root.listNodes();
  const names = new Map(
    Object.entries(inspection.targets).map(([id, target]) => [nodes[target.index]!, id]),
  );
  const paints = new Map<Primitive, Draw["paint"]>();
  const textures: TextureCache = new Map();
  return async (
    pose: MotionPose,
    selected: string,
    charge: (count: number) => void,
    basis?: Affine3D,
  ) => {
    const worldOf = (id: string) =>
      basis ? affine3D.multiply(affine3D.identity(), basis, pose.world[id]!) : pose.world[id]!;
    const draws: Draw[] = [];
    for (const [node, id] of names) {
      const mesh = node.getMesh();
      if (!mesh || !inspection.targets[id]!.scenes.includes(selected)) continue;
      const skin = skinPose(node, (joint) => worldOf(names.get(joint)!));
      for (const primitive of mesh.listPrimitives()) {
        if (!paints.has(primitive)) paints.set(primitive, await readPaint(primitive, textures));
        const paint = paints.get(primitive)!;
        const doubleSided = primitive.getMaterial()?.getDoubleSided() ?? false;
        const indices = primitive.getIndices();
        const count = primitive.getAttribute("POSITION")!.getCount();
        for (const world of instances(node, worldOf(id))) {
          charge(Math.max(count, indices?.getCount() ?? 0));
          draws.push({
            points: positions(primitive, world, skin, pose.local[id]!.weights),
            frontFace: frontFace(world, doubleSided),
            indices,
            paint,
          });
        }
      }
    }
    return draws;
  };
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
