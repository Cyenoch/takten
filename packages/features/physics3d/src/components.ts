import {
  bool,
  defineBinaryResource,
  defineComponent,
  defineRelation,
  enumField,
  f32,
  fixedArray,
  i32,
  u8,
  u16,
  u32,
} from "@takten/ecs";

/** Last commit per bit where a solid changed or a non-fixed solid occupied that layer. */
export const Physics3DChanges = defineBinaryResource("Physics3DChanges", {
  lastUnstable: fixedArray(u32(), 16),
});

/** A body at a unit-scale Transform3D. Dynamic and kinematic bodies are spatial roots. */
export const RigidBody3D = defineComponent("RigidBody3D", {
  /** Physics drives dynamic bodies. Move a kinematic body by setting its pose before physics. */
  type: enumField(["fixed", "dynamic", "kinematic"], "dynamic"),
  gravityScale: f32(1),
  linearDamping: f32(),
  angularDamping: f32(),
  /** Add 1 for X, 2 for Y and 4 for Z. */
  lockTranslations: u8(),
  /** Add 1 for X, 2 for Y and 4 for Z. */
  lockRotations: u8(),
  canSleep: bool(true),
  /** Enable continuous collision detection for fast motion. */
  ccd: bool(),
});

const initialVelocity = f32(0, { authoring: { initialOnly: true } });

/** Initial linear (m/s) and angular (rad/s) velocities. Physics publishes current values after a step. */
export const Velocity3D = defineComponent("Velocity3D", {
  x: initialVelocity,
  y: initialVelocity,
  z: initialVelocity,
  wx: initialVelocity,
  wy: initialVelocity,
  wz: initialVelocity,
  sleeping: bool(false, { authoring: { role: "state" } }),
});

/** One shape in the local frame, attached to the nearest RigidBody3D on this entity or an ancestor. */
export const Collider3D = defineComponent("Collider3D", {
  shape: enumField([
    "box",
    "sphere",
    "capsule",
    "cylinder",
    "hull",
    "trimesh",
    "heightfield",
    "compound",
  ]),
  /** Box half-extents in metres. */
  hx: f32(0.5),
  hy: f32(0.5),
  hz: f32(0.5),
  radius: f32(0.5),
  /** Half the height along local Y, excluding the rounded ends of a capsule. */
  halfHeight: f32(0.5),
  /** Local offset in metres. */
  x: f32(),
  y: f32(),
  z: f32(),
  /** Local orientation as a unit quaternion. */
  qx: f32(),
  qy: f32(),
  qz: f32(),
  qw: f32(1),
  /** Kilograms per cubic metre. Sensors contribute zero mass. */
  density: f32(1),
  friction: f32(0.5),
  restitution: f32(),
  /** Report intersections without a physical response. */
  sensor: bool(),
  /** Project-defined surface tag. Zero denotes an untagged shape. */
  surface: u16(),
  /** Collision layers occupied by this shape. */
  membership: u16(1),
  /** Layers to interact with. Both shapes must admit the other. */
  filter: u16(0xffff),
  /** Use a shape name from the project's geometryCatalog3D for hulls, fixed triangle surfaces, fixed heightfields and fixed compounds. An empty name selects no geometry. ECS stores its index or -1. */
  geometry: i32(-1),
});

/** Connect two distinct bodies through JointBodyA3D and JointBodyB3D. Anchors are local to each body. */
export const Joint3D = defineComponent(
  "Joint3D",
  {
    type: enumField(["fixed", "spherical", "revolute", "prismatic"]),
    ax: f32(),
    ay: f32(),
    az: f32(),
    bx: f32(),
    by: f32(),
    bz: f32(),
    /** Local hinge or slider axis. */
    axisX: f32(),
    axisY: f32(1),
    axisZ: f32(),
    /** Local frame on the first body for a fixed joint. */
    aqx: f32(),
    aqy: f32(),
    aqz: f32(),
    aqw: f32(1),
    /** Local frame on the second body for a fixed joint. */
    bqx: f32(),
    bqy: f32(),
    bqz: f32(),
    bqw: f32(1),
    /** Bound rotation in radians or translation in metres. */
    limited: bool(),
    min: f32(),
    max: f32(),
    motor: bool(),
    targetPosition: f32(),
    targetVelocity: f32(),
    stiffness: f32(),
    damping: f32(),
    /** Maximum motor force (N) or torque (N·m). */
    maxForce: f32(100),
    contactsEnabled: bool(),
  },
  { storage: "sparse", slotOrder: true, capacity: 256 },
);

/** First body of a joint. Removing either endpoint retires the joint. */
export const JointBodyA3D = defineRelation("JointBodyA3D", { onDeleteTarget: "cascade" });
/** Second body of a joint. Use a fixed body to anchor a joint to the world. */
export const JointBodyB3D = defineRelation("JointBodyB3D", { onDeleteTarget: "cascade" });

/** Move a kinematic body with one solid capsule. Additional child colliders must be sensors. */
export const CharacterController3D = defineComponent(
  "CharacterController3D",
  {
    /** Separation from obstacles in metres. */
    skin: f32(0.01),
    /** Mass for pushing other bodies in kilograms. */
    mass: f32(70),
    /** Steepest climbable slope in radians. */
    maxSlope: f32(Math.PI / 4),
    /** Minimum slope for sliding in radians. */
    minSlide: f32(Math.PI / 4),
    /** Maximum step height in metres. Zero disables stepping. */
    stepHeight: f32(),
    /** Minimum landing width in metres. */
    stepWidth: f32(0.2),
    /** Snap distance to the ground in metres. Zero disables snapping. */
    snap: f32(),
    /** Current supporting collider surface, zero while airborne. */
    groundSurface: u16(0, { authoring: { role: "state" } }),
  },
  { storage: "sparse", slotOrder: true, capacity: 64 },
);

export const Physics3DSettings = defineBinaryResource("Physics3DSettings", {
  gravityX: f32(),
  gravityY: f32(-9.81),
  gravityZ: f32(),
  substeps: u32(1),
});
