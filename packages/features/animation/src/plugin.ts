import { entitySlot, type EntityId } from "@takten/ecs";
import { FRAME_ORDER, withCapacity, type Plugin } from "@takten/core";
import { Tweens } from "@takten/tween";

import { Animator, type AnimationMarker } from "./animator";
import { AnimatorContract } from "./api";
import {
  AnimationCapture,
  AnimationBindings,
  AnimationLayerState3D,
  AnimationFinished,
  AnimationOneShot,
  AnimationPlayer,
  AnimationStateChanged,
  AnimationStateMachine,
} from "./components";
import { IkChain2D, solveChain } from "./ik";
import { JiggleBone2D, createJiggle } from "./jiggle";
import { provideAnimation } from "./layer";
import { Animations, createAnimations, type AnimationLibraryOptions } from "./library";
import {
  ModelHold,
  SocketAttachment3D,
  type ModelControls,
  type ModelContacts,
} from "./modelPlayback";
import { ModelPoseCapture } from "./modelPose";
import { RootMotion3D } from "./modelRoot";
import { AnimationPart } from "./parts";
import { PhysicalBone2D, PhysicalBoneMotion2D } from "./physicalBone";
import { RootMotion2D } from "./rootMotion";
import { Bone2D } from "./skeleton";
import { SkinnedMesh2D } from "./skin";
import { createDressing, SkinSet } from "./skinSet";

const COMPONENTS = [
  AnimationPlayer,
  AnimationStateMachine,
  AnimationLayerState3D,
  AnimationOneShot,
  AnimationCapture,
  AnimationPart,
  Bone2D,
  IkChain2D,
  JiggleBone2D,
  PhysicalBone2D,
  PhysicalBoneMotion2D,
  RootMotion2D,
  RootMotion3D,
  SocketAttachment3D,
  ModelPoseCapture,
  ModelHold,
  SkinnedMesh2D,
  SkinSet,
] as const;

export interface AnimationPluginOptions extends AnimationLibraryOptions {
  /** Pure read of model-space reach and aim inputs from restorable game state. */
  readonly modelControls?: ModelControls;
  /** Model-space contacts derived from restorable simulation state. */
  readonly modelContacts?: ModelContacts;
  /** Clock for authored playback on the presentation World. Defaults to real time. */
  readonly presentationClock?: "real" | "scaled";
  readonly onPresentationMarker?: (marker: AnimationMarker) => void;
  /**
   * Most entities with each component, by its name, up to 65535, e.g. `{ JiggleBone2D: 1024 }`. The Arena and every
   * snapshot hold room for all of them, whether they are used or not.
   */
  readonly capacity?: { readonly [N in (typeof COMPONENTS)[number]["name"]]?: number };
}

/**
 * Animates in `postUpdate`: after gameplay and physics, so a clip started in `update` shows its first frame in the
 * same step, and before transforms are propagated. Inverse kinematics run on the animated pose. Entities with
 * `RootMotion2D` are moved on in `update` already: controllers of plugins added after this one move them by it.
 */
export function animationPlugin(options: AnimationPluginOptions = {}): Plugin {
  return {
    name: "animation",
    requires: ["transform", "assets"],
    build(b) {
      const { capacity = {} } = options;
      b.component(
        ...COMPONENTS.map((def) => withCapacity("animation", def.name, def, capacity[def.name])),
      )
        .resource(AnimationBindings)
        .event(AnimationFinished, AnimationStateChanged, ...(options.events ?? []));
      const capabilities = { deterministic: true, rollback: true };
      // Compiled assets never change, and the animator keeps nothing between steps.
      provideAnimation(
        b,
        capabilities,
        (app, assets) => createAnimations(app, assets, options),
        (app, animations) => ({
          simulation: new Animator(
            app,
            app.world,
            animations,
            app.stepDt,
            () => app.tryGet(Tweens),
            options.modelControls,
            options.modelContacts,
          ),
          presentation: app.hasPresentation
            ? new Animator(
                app,
                app.presentation,
                animations,
                app.stepDt,
                () => undefined,
                options.modelControls,
                undefined,
                true,
                options.onPresentationMarker,
              )
            : undefined,
        }),
      );

      b.beforeStep("animation.prepare", (app) => {
        const { models } = app.get(AnimatorContract).simulation;
        return () => models.solveControls("beforeStep");
      });

      b.system("update", "animation.advance", (app) => {
        const animator = app.get(AnimatorContract).simulation;
        return () => animator.advance();
      });

      // Before the poses, so that a clip that writes the same field wins.
      b.system("postUpdate", "animation.skinSets", (app) =>
        createDressing(app.world, app.get(Animations)),
      );

      b.system("postUpdate", "animation.animate", (app) => {
        const animator = app.get(AnimatorContract).simulation;
        return () => animator.step();
      });

      b.presentationFrame(
        "animation.presentation",
        (app) => {
          if (!app.hasPresentation) return () => {};
          const world = app.presentation;
          const animator = app.get(AnimatorContract).presentation!;
          const dress = createDressing(world, app.get(Animations));
          return (frame) => {
            world.flush();
            animator.frame(options.presentationClock === "scaled" ? frame.dt : frame.realDt);
            dress();
          };
        },
        FRAME_ORDER.animation,
      );

      b.system("postUpdate", "animation.ik", ({ world }) => {
        const chains = world.query(IkChain2D);
        const [ik] = chains.cursors;
        const found: { readonly tip: EntityId; readonly order: number }[] = [];
        return () => {
          found.length = 0;
          for (let i = 0, n = chains.count(); i < n; i++) {
            const tip = chains.seek(i);
            found.push({ tip, order: ik.order });
          }
          found.sort((a, b) => a.order - b.order || entitySlot(a.tip) - entitySlot(b.tip));
          for (const { tip } of found) solveChain(world, tip);
        };
      });

      b.system("postUpdate", "animation.jiggle", ({ world }) => {
        const advance = createJiggle(world);
        return (_world, dt) => advance(dt);
      });
    },
  };
}
