import type { ModelControl3D, ModelControls } from "@takten/animation";
import { Assets, type AssetPath } from "@takten/assets";
import type { App } from "@takten/core";
import { defineComponent, enumField, f64, type EntityId } from "@takten/ecs";
import { Billboard3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { detCos, detSin, type Pose3D } from "@takten/math";
import type { SceneContext } from "@takten/scene/runtime";
import { addTransform3D, ChildOf } from "@takten/transform";

export const OperatorAim = defineComponent("OperatorAim", {
  yaw: f64(),
  pitch: f64(),
  weight: f64(1),
  plant: f64(),
  left: f64(),
  right: f64(),
});

export const operatorControls: ModelControls = (world, actor) => {
  if (!world.has(actor, OperatorAim) || !world.getField(actor, Model3D, "visible")) return [];
  const { yaw, pitch, weight, plant, left, right } = world.get(actor, OperatorAim);
  const controls: ModelControl3D[] = [];
  // Rotation crossfades shorten the hip-to-ankle chord. Solve the actual
  // two-bone chains against the floor before levelling each sole.
  if (plant)
    for (const side of ["L", "R"]) {
      const x = side === "L" ? -0.12 : 0.12;
      const z = side === "L" ? left : right;
      controls.push(
        {
          kind: "reach",
          start: "thigh." + side,
          middle: "calf." + side,
          end: "boot." + side,
          target: { x, y: 0.105, z },
          pole: { x: 0, y: 0, z: -1 },
          weight: plant,
        },
        {
          kind: "aim",
          node: "boot." + side,
          forward: { x: 0, y: 0, z: -1 },
          up: { x: 0, y: 1, z: 0 },
          target: { x, y: 0.105, z: z - 100 },
          weight: plant,
        },
      );
    }
  const distance = 100;
  if (weight)
    controls.push({
      kind: "aim",
      node: "waist",
      weight,
      forward: { x: 0, y: 0, z: -1 },
      up: { x: 0, y: 1, z: 0 },
      target: {
        x: -detSin(yaw) * detCos(pitch) * distance,
        y: 0.89 + detSin(pitch) * distance,
        z: -detCos(yaw) * detCos(pitch) * distance,
      },
    });
  return controls;
};
/** The shadow and cutaway policy travels with the authored display part. */
export const Cover3D = defineComponent("Cover3D", {
  kind: enumField(
    ["structure", "relay", "lodge", "light", "tree", "tank", "wreck", "tail"],
    "structure",
  ),
});

export const yaw = (angle: number) => ({ qy: detSin(angle / 2), qw: detCos(angle / 2) });
export const flat = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
export const saturate = (n: number) => Math.max(0, Math.min(1, n));

export function models(app: App, context: SceneContext) {
  const world = app.presentation;
  const assets = app.get(Assets);
  const owned: EntityId[] = [];
  context.onCleanup(() => {
    if (!world.disposed) for (const id of owned.reverse()) world.destroyImmediate(id);
  });
  function node(pose: Partial<Pose3D>, parent?: EntityId) {
    const id = world.spawn();
    owned.push(id);
    if (parent !== undefined) world.relate(id, ChildOf, parent);
    addTransform3D(world, id, pose);
    return id;
  }
  function model(file: AssetPath<"model3d">, pose: Partial<Pose3D>, parent?: EntityId) {
    const id = node(pose, parent);
    world.add(id, Model3D, {
      source: assets.asset("model3d", file),
      castShadow: true,
      receiveShadow: true,
    });
    return id;
  }
  function decal(
    file: AssetPath<"texture">,
    pose: Partial<Pose3D>,
    color: number,
    opacity: number,
    parent?: EntityId,
  ) {
    const id = node({ ...flat, ...pose }, parent);
    world.add(id, Primitive3D, { kind: "plane" });
    world.add(id, Surface3D, {
      kind: "basic",
      texture: assets.asset("texture", file),
      alphaMode: "blend",
      color,
      opacity,
    });
    return id;
  }
  function billboard(
    file: AssetPath<"texture">,
    pose: Partial<Pose3D>,
    width: number,
    height: number,
    color: number,
    opacity: number,
    parent?: EntityId,
  ) {
    const id = node(pose, parent);
    world.add(id, Billboard3D, {
      texture: assets.asset("texture", file),
      width,
      height,
    });
    world.add(id, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      color,
      opacity,
    });
    return id;
  }
  return { world, assets, node, model, decal, billboard };
}

export type Models = ReturnType<typeof models>;
