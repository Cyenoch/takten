// `@takten/animation/physics`: bodies and joints for `PhysicalBone2D`, so that only games with physics get physics.
import type { Plugin } from "@takten/core";

import { createBoneDrive, createBoneTracking } from "./physicalBones";

export { addPhysicalBone, setPhysicalBones, type PhysicalBoneOptions } from "./physicalBones";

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
