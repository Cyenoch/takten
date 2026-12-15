import { bool, defineComponent, f64, type EntityId, type World } from "@takten/ecs";

// Physics-free, so that games without physics can have the animation without `@takten/physics2d`. Bodies and joints
// come from `@takten/animation/physics`.

/**
 * A bone that physics can take over: a body that follows the animation until `setPhysicalBones` lets it fall. While
 * `active`, clips, inverse kinematics and jiggle leave the bone's place alone. Needs `animationPhysicsPlugin`; its body
 * and joint are built at the end of the first step, or at once by `addPhysicalBone`.
 */
export const PhysicalBone2D = defineComponent(
  "PhysicalBone2D",
  {
    /** Half the thickness of the bone's body, in world units. */
    radius: f64(4),
    /** Physics moves the bone. Change it with `setPhysicalBones`. */
    active: bool(false),
    /**
     * While `active`: how strongly the bone turns towards the angle the animation gives it, relative to its parent.
     * 0 hangs limp, 1 holds the pose in each step against gravity and hits.
     */
    follow: f64(0),
  },
  { storage: "sparse", capacity: 512 },
);

/** Written by the engine: where a physical bone's middle is, how fast the animation moves it, and its animated angle. */
export const PhysicalBoneMotion2D = defineComponent(
  "PhysicalBoneMotion2D",
  {
    tracked: bool(false),
    x: f64(0),
    y: f64(0),
    rotation: f64(0),
    vx: f64(0),
    vy: f64(0),
    angular: f64(0),
    /** The rotation the clips give the bone, relative to its parent, while physics moves it. */
    pose: f64(0),
  },
  { storage: "sparse", capacity: 512 },
);

/** Whether physics moves the bone now. */
export const isPhysical = (world: World, bone: EntityId): boolean =>
  world.has(bone, PhysicalBone2D) && world.getField(bone, PhysicalBone2D, "active");
