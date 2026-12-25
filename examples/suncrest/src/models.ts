import type { ModelControl3D, ModelControls } from "@takten/animation";
import { Assets, type AssetPath } from "@takten/assets";
import type { App } from "@takten/core";
import { defineComponent, f64, type EntityId } from "@takten/ecs";
import { Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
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
  armMode: f64(0),
  armWeight: f64(0),
  armPhase: f64(0),
  armEnergy: f64(0),
  armTime: f64(0),
});

export const operatorControls: ModelControls = (world, actor) => {
  if (!world.has(actor, OperatorAim) || !world.getField(actor, Model3D, "visible")) return [];
  const {
    yaw,
    pitch,
    weight,
    plant,
    left,
    right,
    armMode,
    armWeight,
    armPhase,
    armEnergy,
    armTime,
  } = world.get(actor, OperatorAim);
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
  const w = saturate(armWeight);
  if (w > 0.001) {
    const energy = saturate(armEnergy);
    if (armMode === 1) {
      // Unarmed athletic locomotion: relaxed elbow-bent idle transitioning smoothly
      // into vigorous opposite-phase arm-leg pump and subtle forward chest lean.
      if (energy > 0.08) {
        const chestYaw = yaw + detCos(armPhase * Math.PI * 2) * 0.12 * energy;
        const chestPitch = -0.14 * energy;
        controls.push({
          kind: "aim",
          node: "chest",
          weight: saturate(w * energy * 0.65),
          forward: { x: 0, y: 0, z: -1 },
          up: { x: 0, y: 1, z: 0 },
          target: {
            x: -detSin(chestYaw) * detCos(chestPitch) * distance,
            y: 0.89 + detSin(chestPitch) * distance,
            z: -detCos(chestYaw) * detCos(chestPitch) * distance,
          },
        });
      }
      const breathe = detSin(armTime * 2.2) * 0.012 * (1 - energy);
      for (const sideName of ["left", "right"] as const) {
        const side = sideName === "left" ? -1 : 1;
        const phaseAngle = (armPhase + (side < 0 ? 0 : 0.5)) * Math.PI * 2;
        const swing = detCos(phaseAngle);
        const forward = Math.max(0, -swing);
        const back = Math.max(0, swing);
        const pumpX = side * (0.27 - 0.05 * energy * forward + 0.02 * energy * back);
        const pumpY = 0.9 + breathe + energy * (0.03 + 0.16 * forward + 0.09 * back);
        const pumpZ = -0.06 + swing * 0.29 * energy;
        controls.push({
          kind: "reach",
          start: "shoulder." + sideName,
          middle: "elbow." + sideName,
          end: sideName + "Hand",
          target: { x: pumpX, y: pumpY, z: pumpZ },
          pole: { x: side * 0.24, y: -0.18, z: 1 },
          weight: w,
        });
      }
    } else if (armMode === 2) {
      // Hand-over-hand overhead wall climb synced with climbStride.
      const chestYaw = detSin(armPhase * Math.PI * 2) * 0.14;
      const chestPitch = -0.14;
      controls.push({
        kind: "aim",
        node: "chest",
        weight: saturate(w * 0.65),
        forward: { x: 0, y: 0, z: -1 },
        up: { x: 0, y: 1, z: 0 },
        target: {
          x: -detSin(chestYaw) * detCos(chestPitch) * distance,
          y: 0.89 + detSin(chestPitch) * distance,
          z: -detCos(chestYaw) * detCos(chestPitch) * distance,
        },
      });
      for (const sideName of ["left", "right"] as const) {
        const side = sideName === "left" ? -1 : 1;
        const phaseAngle = (armPhase + (side < 0 ? 0 : 0.5)) * Math.PI * 2;
        const lift = detSin(phaseAngle);
        const grab = detCos(phaseAngle);
        controls.push({
          kind: "reach",
          start: "shoulder." + sideName,
          middle: "elbow." + sideName,
          end: sideName + "Hand",
          target: {
            x: side * (0.2 + 0.03 * Math.max(0, grab)),
            y: 1.51 + 0.27 * lift,
            z: -0.31 + 0.05 * grab,
          },
          pole: { x: side * 0.26, y: -0.22, z: 1 },
          weight: w,
        });
      }
    } else if (armMode === 3) {
      // Ledge push-down mantle: both hands press forward/down onto the lip.
      const chestPitch = -0.24;
      controls.push({
        kind: "aim",
        node: "chest",
        weight: saturate(w * 0.6),
        forward: { x: 0, y: 0, z: -1 },
        up: { x: 0, y: 1, z: 0 },
        target: {
          x: 0,
          y: 0.89 + detSin(chestPitch) * distance,
          z: -detCos(chestPitch) * distance,
        },
      });
      const press = detSin(saturate(armPhase) * Math.PI);
      for (const sideName of ["left", "right"] as const) {
        const side = sideName === "left" ? -1 : 1;
        controls.push({
          kind: "reach",
          start: "shoulder." + sideName,
          middle: "elbow." + sideName,
          end: sideName + "Hand",
          target: {
            x: side * 0.34,
            y: 1.08 - 0.1 * press,
            z: -0.34,
          },
          pole: { x: side * 0.32, y: 0.45, z: 1 },
          weight: w,
        });
      }
    } else if (armMode === 4 && energy > 0.05) {
      // Armed sprint/carry sway via chest only so hand->grip->muzzle stays rigid.
      const chestYaw = yaw + detSin(armPhase * Math.PI * 2) * 0.1 * energy;
      const chestPitch = -0.1 * energy + detCos(armPhase * Math.PI * 4) * 0.03 * energy;
      controls.push({
        kind: "aim",
        node: "chest",
        weight: saturate(w * 0.85),
        forward: { x: 0, y: 0, z: -1 },
        up: { x: 0, y: 1, z: 0 },
        target: {
          x: -detSin(chestYaw) * detCos(chestPitch) * distance,
          y: 0.89 + detSin(chestPitch) * distance,
          z: -detCos(chestYaw) * detCos(chestPitch) * distance,
        },
      });
    }
  }
  return controls;
};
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
  return { world, assets, node, model, decal };
}

export type Models = ReturnType<typeof models>;
