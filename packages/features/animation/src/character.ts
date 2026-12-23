import type { App, Plugin } from "@takten/core";
import { NULL_ENTITY, type Cursor, type EntityId } from "@takten/ecs";
import { affine3D, detCos, detSin, mat2d, type Quaternion } from "@takten/math";
import { CharacterMotor2D } from "@takten/physics2d";
import { CharacterMotor3D } from "@takten/physics3d";
import { ChildOf, Transform2D, Transform3D, parentSeenBy, worldMatrixNow } from "@takten/transform";
import { CharacterRoot, uniformModelScale } from "./characterRoot";
import { AnimationPlayer, AnimationStateMachine } from "./components";
import { AnimatorContract } from "./layer";
import { inverse, product } from "./modelCurves";
import { RootMotion3D } from "./modelRoot";
import { RootMotion2D, rootMotionOf } from "./rootMotion";

type Binding = Cursor<typeof CharacterRoot.schema>;

export interface CharacterGait {
  readonly step: number;
  readonly gait: number;
  readonly phase: "placement" | "supported" | "rising" | "falling" | "planar";
  readonly landed: boolean;
  readonly takeoff: boolean;
}

function invalid(actor: EntityId, reason: string): never {
  throw new Error(`[animation] CharacterRoot ${actor}: ${reason}`);
}

function heading(angle: number): Quaternion {
  return { qx: 0, qy: detSin(angle / 2), qz: 0, qw: detCos(angle / 2) };
}

function motorOf(app: App, actor: EntityId, binding: Binding) {
  const { world } = app;
  const spatial = binding.space === "spatial";
  const motor = spatial ? CharacterMotor3D : CharacterMotor2D;
  if (!app.components.has(motor.name)) invalid(actor, `enable ${motor.name} on the physics plugin`);
  const parent = world.getTarget(actor, ChildOf);
  const self = !spatial && world.has(actor, CharacterMotor2D);
  const body = self ? actor : parent;
  if (body === NULL_ENTITY || !world.has(body, motor))
    invalid(actor, `expected ${motor.name} on body ${body}`);
  if (body === actor && spatial) invalid(actor, "the model must be a child of its motor");
  if (binding.body !== NULL_ENTITY && binding.body !== body)
    invalid(actor, "remove the old binding before changing the motor");
  if (world.has(actor, AnimationPlayer) === world.has(actor, AnimationStateMachine))
    invalid(actor, "expected a simulation player or state machine");
  if (spatial) {
    if (world.has(actor, RootMotion2D)) invalid(actor, "conflicting RootMotion2D on a model");
    if (!world.has(actor, Transform3D)) invalid(actor, "expected Transform3D");
    const pose = world.get(actor, Transform3D);
    if (!uniformModelScale(pose.scaleX, pose.scaleY, pose.scaleZ))
      invalid(actor, "expected a positive uniform model scale");
    const norm = pose.qx ** 2 + pose.qy ** 2 + pose.qz ** 2 + pose.qw ** 2;
    if (!(Math.abs(norm - 1) < 1e-5)) invalid(actor, "expected a unit model rotation");
  } else {
    if (world.has(actor, RootMotion3D))
      invalid(actor, "conflicting RootMotion3D on a planar actor");
    if (!world.has(actor, RootMotion2D) || !world.has(actor, Transform2D))
      invalid(actor, "expected RootMotion2D and Transform2D");
    if (mat2d.isFlat(worldMatrixNow(world, actor, mat2d.identity())))
      invalid(actor, "singular planar transform");
  }
  return body;
}

function claimBinding(app: App, owners: Map<EntityId, EntityId>, actor: EntityId, root: Binding) {
  const body = motorOf(app, actor, root);
  const other = owners.get(body);
  if (other !== undefined) invalid(actor, `body ${body} already driven by CharacterRoot ${other}`);
  owners.set(body, actor);
  if (root.body !== NULL_ENTITY) return;
  root.body = body;
  if (root.space === "spatial") {
    const pose = app.world.get(actor, Transform3D);
    root.qx = pose.qx;
    root.qy = pose.qy;
    root.qz = pose.qz;
    root.qw = pose.qw;
  }
}

/** Attach after animationPlugin. Feedback runs before extraction, independently of physics plugin order. */
export function characterAnimationPlugin(
  onGait?: (app: App, actor: EntityId, motion: CharacterGait) => void,
): Plugin {
  return {
    name: "characterAnimation",
    requires: ["animation"],
    build(b) {
      b.component(CharacterRoot);
      b.system("preUpdate", "animation.gait", (app) => {
        const { world } = app;
        const bindings = world.query(CharacterRoot);
        const owners = new Map<EntityId, EntityId>();
        if (app.hasPresentation)
          app.presentation.onAdd(CharacterRoot, (_world, actor) =>
            invalid(actor, "presentation actor cannot drive simulation"),
          );
        return () => {
          if (!onGait) return;
          owners.clear();
          bindings.each((actor, root) => claimBinding(app, owners, actor, root));
          bindings.each((actor, root) => {
            const body = root.body;
            const motion =
              root.space === "spatial"
                ? world.get(body, CharacterMotor3D)
                : world.get(body, CharacterMotor2D);
            if (motion.step === 0 || motion.step === root.feedbackStep) return;
            root.feedbackStep = motion.step;
            onGait(app, actor, motion);
          });
        };
      });
      b.system("kinematicDrive", "animation.characterRoot", (app) => {
        const { world } = app;
        const bindings = world.query(CharacterRoot);
        const animator = app.get(AnimatorContract).simulation;
        const owners = new Map<EntityId, EntityId>();
        return () => {
          owners.clear();
          bindings.each((actor, root) => {
            claimBinding(app, owners, actor, root);
            if (root.space === "spatial" && !world.has(actor, RootMotion3D))
              invalid(actor, "expected a model clip with extracted root channels");
          });
          const step = world.tick + 1;
          bindings.each((actor, root) => {
            const body = root.body;
            const playback = animator.rootPlayback(actor);
            const replacePlanar = root.blend === "replacePlanar" && playback === "active";
            if (root.space === "planar") {
              if (playback === undefined) invalid(actor, "bind before animation.advance");
              const parent = world.getTarget(actor, ChildOf);
              const delta = rootMotionOf(world, actor, { x: 0, y: 0 });
              const matrixOf = (entity: EntityId) =>
                entity === NULL_ENTITY || !world.has(entity, Transform2D)
                  ? null
                  : worldMatrixNow(world, entity, mat2d.identity());
              const matrix = parentSeenBy(
                world,
                actor,
                matrixOf(parent) ?? mat2d.identity(),
                matrixOf,
                mat2d.identity(),
              );
              world.set(body, CharacterMotor2D, {
                rootStep: step,
                replacePlanar,
                rootX: matrix.a * delta.x + matrix.c * delta.y,
                rootY: matrix.b * delta.x + matrix.d * delta.y,
              });
              return;
            }
            if (playback === undefined) return;
            const pose = world.get(actor, Transform3D);
            const motor = world.get(body, CharacterMotor3D);
            const yaw = heading(motor.intentStep === step ? motor.facing : motor.heading);
            product(yaw, yaw, root);
            const basis = affine3D.fromTRS(affine3D.identity(), {
              ...pose,
              ...yaw,
              x: 0,
              y: 0,
              z: 0,
            });
            const delta = world.get(actor, RootMotion3D);
            const stride = affine3D.transformPoint({ x: 0, y: 0, z: 0 }, basis, delta);
            world.set(body, CharacterMotor3D, {
              rootStep: step,
              replacePlanar,
              rootX: stride.x,
              rootY: stride.y,
              rootZ: stride.z,
              rootYaw: delta.yaw,
            });
          });
        };
      });
      b.phase("characterHeading", { before: "postUpdate" });
      b.system("characterHeading", "animation.heading", ({ world }) => {
        const bindings = world.query(CharacterRoot);
        return () =>
          bindings.each((actor, root) => {
            if (root.space !== "spatial") return;
            const body = root.body;
            if (body === NULL_ENTITY) return;
            const rotation = heading(world.getField(body, CharacterMotor3D, "heading"));
            product(rotation, rotation, root);
            const parent = world.get(body, Transform3D);
            inverse(parent, parent);
            product(rotation, parent, rotation);
            world.set(actor, Transform3D, rotation);
          });
      });
    },
  };
}
