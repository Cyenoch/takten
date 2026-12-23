// `@takten/animation/physics`: bodies and joints for `PhysicalBone2D`, so that only games with physics get physics.
import type { Plugin } from "@takten/core";
import { detCos, detSin } from "@takten/math";
import type { DriveSampler2D } from "@takten/physics2d";

import { AnimationPlayer } from "./components";
import { Animations, AnimatorContract } from "./layer";
import { createBoneDrive, createBoneTracking } from "./physicalBones";
import { RootMotion2D } from "./rootMotion";

export { characterAnimationPlugin, type CharacterGait } from "./character";
export { CharacterRoot } from "./characterRoot";

export { addPhysicalBone, setPhysicalBones, type PhysicalBoneOptions } from "./physicalBones";

/** Supply as physics2dPlugin's drives.clip. The deck's solved orientation already includes the driver's parent. */
export const clipDrive2D: DriveSampler2D = (app, platform, driver, target, previous) => {
  const { world } = app;
  if (
    !app.components.has(RootMotion2D.name) ||
    !world.has(driver, RootMotion2D) ||
    !world.has(driver, AnimationPlayer) ||
    !world.getField(driver, AnimationPlayer, "clip")
  )
    return "release";
  const motion = world.get(driver, RootMotion2D);
  const library = app.get(Animations);
  const where = () => `[animation] platform ${platform}, driver ${driver}`;
  if (app.get(AnimatorContract).simulation.rootPlayback(driver) === undefined)
    throw new Error(`${where()}: add RootMotion2D before animation.advance`);
  world.read(driver, AnimationPlayer, (player) => {
    const clip = library.clipOf(player.clip);
    if (
      !clip.tracks.some(({ channel }) => channel.part === motion.part && channel.axis !== undefined)
    )
      throw new Error(`${where()}: ${clip.name} needs a simulation root Transform2D track`);
    for (let i = 0; i < player.depth; i++) {
      const layer = library.clipOf(player.source.get(i));
      for (const { channel } of layer.tracks) {
        if (
          channel.part === 0 &&
          channel.component.name === "Transform2D" &&
          (motion.part !== 0 || channel.axis === undefined)
        )
          throw new Error(`${where()}: conflicting writer ${layer.name} ${channel.path}`);
      }
    }
  });
  if (!previous) return "place";
  const cos = detCos(previous.rotation);
  const sin = detSin(previous.rotation);
  target.x = previous.x + cos * motion.x - sin * motion.y;
  target.y = previous.y + sin * motion.x + cos * motion.y;
  target.rotation = previous.rotation + motion.rotation;
  return "move";
};

/**
 * Builds the bodies and joints of `PhysicalBone2D`s, turns falling bones towards their animated angle before physics,
 * and remembers how fast the animation moves the others, after animation.
 */
export const animationPhysicsPlugin: Plugin = {
  name: "animationPhysics",
  requires: ["animation", "physics2d"],
  build(b) {
    b.system("update", "animation.physicalBones.drive", ({ world }) => {
      const drive = createBoneDrive(world);
      return (_world, dt) => drive(dt);
    });
    b.system("postUpdate", "animation.physicalBones", ({ world }) => {
      const track = createBoneTracking(world);
      return (_world, dt) => track(dt);
    });
  },
};
