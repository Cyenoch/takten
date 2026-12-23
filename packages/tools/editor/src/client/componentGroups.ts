import type { ComponentRegistry, ComponentSource, ComponentType } from "@takten/scene";

import { t, titleText } from "./messages";

/** Canonical category keys for engine built-in components (only consulted when `type.source === "builtin"`). */
const BUILTIN_GROUPS: Readonly<Record<string, readonly string[]>> = {
  animation: [
    "AnimationPart",
    "AnimationPlayer",
    "AnimationStateMachine",
    "Bone2D",
    "IkChain2D",
    "JiggleBone2D",
    "PhysicalBone2D",
    "RootMotion2D",
    "SkinSet",
    "SkinnedMesh2D",
  ],
  audio: ["AudioListener2D", "AudioSource2D", "AudioListener3D", "AudioSource3D"],
  basic: ["Inherit2D", "Material", "SortGroup", "SortOrigin", "Transform2D"],
  cameras: [
    "Bloom",
    "Camera2D",
    "CameraShake",
    "CameraTarget",
    "CameraZone",
    "ChromaticAberration",
    "ColorAdjust",
    "Crt",
    "Pixelate",
    "PostShader",
    "RenderTarget2D",
    "Vignette",
    "VisibilityNotifier",
  ],
  lights: [
    "AmbientLight2D",
    "DirectionalLight2D",
    "LightExposure2D",
    "LightOccluder2D",
    "PointLight2D",
  ],
  logic: [
    "AiAgent",
    "CopyTransform",
    "KeepOnSceneSwitch",
    "Lifetime",
    "PathFollow",
    "Senses",
    "Senses3D",
    "SmoothCorrection2D",
    "Squad",
    "SquadMember",
    "Timer",
  ],
  navigation: ["NavAgent", "NavAgent3D", "NavAvoidance", "NavLink", "NavObstacle"],
  particles: ["ParticleEmitter", "SimParticles"],
  physics: [
    "Area2D",
    "CharacterController2D",
    "Collider2D",
    "Joint2D",
    "JointA",
    "JointB",
    "RayCast2D",
    "RigidBody2D",
    "ShapeCast2D",
    "SurfaceVelocity2D",
    "Velocity2D",
  ],
  shapes: ["Line2D", "Mesh2D", "Polygon2D", "Primitive2D"],
  sprites: [
    "AfterImage2D",
    "Flash2D",
    "NineSlice",
    "Parallax",
    "Sprite",
    "SpriteAnimation",
    "SpriteNormal",
    "SpriteOutline",
    "Squash2D",
    "TilingSprite",
  ],
  text: ["Text2D", "Typewriter"],
  tilemaps: ["TileFocus", "TileLayer", "TileNavigation"],
};

const builtinGroup = new Map(
  Object.entries(BUILTIN_GROUPS).flatMap(([group, names]) => names.map((name) => [name, group])),
);

/** Category lookup from registered presets, used to group project preset components and fallback built-ins. */
function presetGroupsOf(registry: ComponentRegistry): ReadonlyMap<string, string> {
  const groups = new Map<string, string>();
  const presets = registry
    .presets()
    .map(({ category, components }) => ({ category, names: Object.keys(components) }))
    .sort((a, b) => b.names.length - a.names.length);
  for (const { category, names } of presets) {
    for (const name of names) groups.set(name, category);
  }
  return groups;
}

export interface GroupedComponent {
  readonly type: ComponentType;
  /** As people read it. */
  readonly title: string;
  readonly group: string;
  /** Authoritative provenance from component registration ("project" | "builtin"). */
  readonly source: ComponentSource;
}

/** What can be added, by group and then by name. What only the project has comes first. */
export function groupedComponents(
  registry: ComponentRegistry,
  types: readonly ComponentType[],
): readonly GroupedComponent[] {
  const presetGroups = presetGroupsOf(registry);
  const order = [...new Set(registry.presets().map(({ category }) => category))];
  const groupKeyOf = (type: ComponentType) =>
    type.source === "builtin"
      ? (builtinGroup.get(type.name) ?? presetGroups.get(type.name))
      : presetGroups.get(type.name);
  const rank = (type: ComponentType) => order.indexOf(groupKeyOf(type) ?? "");
  return types
    .map((type) => {
      const groupKey = groupKeyOf(type);
      return {
        type,
        title: titleText(type.title, type.name),
        source: type.source,
        group:
          groupKey === undefined
            ? t.components.ofProject
            : titleText(registry.groupTitle(groupKey), groupKey),
      };
    })
    .sort((a, b) => rank(a.type) - rank(b.type) || a.title.localeCompare(b.title, "en"));
}
