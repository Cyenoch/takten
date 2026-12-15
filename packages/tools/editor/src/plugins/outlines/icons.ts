import type { EntityIcon } from "../../client/api";

const GROUND_SHAPES = new Set<unknown>(["segment", "chain", "loop"]);
const FULL_CIRCLE = Math.PI * 2 - 0.001;

const iconsOf = (icon: EntityIcon["icon"], ...components: readonly string[]) =>
  components.map((component): EntityIcon => ({ component, icon }));

/** From what says least about an entity to what says most. */
export const entityIcons: readonly EntityIcon[] = [
  { component: "VisibilityNotifier", icon: "visibility" },
  { component: "CameraTarget", icon: "cameraTarget" },
  { component: "RigidBody2D", icon: "rigidBody" },
  { component: "RigidBody2D", icon: "staticGround", when: ({ type }) => type === "static" },
  { component: "Joint2D", icon: "joint" },
  { component: "RayCast2D", icon: "rayCast" },
  { component: "ShapeCast2D", icon: "shapeCast" },
  { component: "LightOccluder2D", icon: "occluder" },
  { component: "LightOccluder2D", icon: "occluderStroke", when: ({ closed }) => closed === false },
  { component: "NavObstacle", icon: "navObstacle" },
  { component: "Collider2D", icon: "colliderBox" },
  { component: "Collider2D", icon: "colliderCircle", when: ({ shape }) => shape === "circle" },
  { component: "Collider2D", icon: "colliderCapsule", when: ({ shape }) => shape === "capsule" },
  { component: "Collider2D", icon: "colliderPolygon", when: ({ shape }) => shape === "polygon" },
  {
    component: "Collider2D",
    icon: "staticGround",
    when: ({ shape }) => GROUND_SHAPES.has(shape),
  },
  { component: "Collider2D", icon: "platform", when: ({ oneWay }) => oneWay === true },
  { component: "Collider2D", icon: "trigger", when: ({ isSensor }) => isSensor === true },
  { component: "SurfaceVelocity2D", icon: "conveyor" },
  { component: "Area2D", icon: "area" },
  { component: "Timer", icon: "timer" },
  { component: "NavAgent", icon: "navAgent" },
  { component: "AiAgent", icon: "aiAgent" },
  { component: "NavLink", icon: "navLink" },
  { component: "PathFollow", icon: "path" },
  { component: "AudioListener2D", icon: "audioListener" },
  { component: "AudioSource2D", icon: "audioSource" },
  { component: "Primitive2D", icon: "primitiveRect" },
  {
    component: "Primitive2D",
    icon: "primitiveEllipse",
    when: ({ kind }) => kind === "ellipse",
  },
  { component: "Polygon2D", icon: "polygon" },
  ...iconsOf("mesh", "Mesh2D", "InstancedMesh2D"),
  { component: "Line2D", icon: "line" },
  { component: "Sprite", icon: "sprite" },
  { component: "NineSlice", icon: "nineSlice" },
  { component: "TilingSprite", icon: "tilingSprite" },
  { component: "Parallax", icon: "parallax" },
  { component: "SkinnedMesh2D", icon: "skinnedMesh" },
  ...iconsOf("animation", "AnimationPlayer", "AnimationStateMachine"),
  { component: "Text2D", icon: "text" },
  { component: "Bone2D", icon: "bone" },
  { component: "LightExposure2D", icon: "lightExposure" },
  { component: "AmbientLight2D", icon: "ambientLight" },
  { component: "DirectionalLight2D", icon: "directionalLight" },
  { component: "PointLight2D", icon: "light" },
  {
    component: "PointLight2D",
    icon: "spotLight",
    when: ({ cone }) => typeof cone === "number" && cone < FULL_CIRCLE,
  },
  { component: "CameraZone", icon: "cameraZone" },
  { component: "Camera2D", icon: "camera" },
  { component: "CharacterController2D", icon: "character" },
];
