import { MODEL_SELECTOR_BYTES } from "@takten/assets";
import {
  eid,
  i32,
  bool,
  defineComponent,
  enumField,
  f32,
  f64,
  shortString,
  u32,
  u16,
  u8,
} from "@takten/ecs";

const drawable = {
  /** Index in the project's render layers. */
  layer: u8(0),
  visible: bool(true),
  castShadow: bool(false),
  receiveShadow: bool(false),
};

/** A unit solid or XY plane at the entity's Transform3D. Scale the transform to resize it. */
export const Primitive3D = defineComponent("Primitive3D", {
  kind: enumField(["box", "sphere", "plane", "cylinder"]),
  /** Darken the visible outer silhouette by up to two screen pixels. */
  edgeShadow: bool(false),
  ...drawable,
});

/** A textured quad facing each camera, sized in world units. */
export const Billboard3D = defineComponent("Billboard3D", {
  /** Image or named render target. */
  texture: u32(0),
  width: f32(1),
  height: f32(1),
  ...drawable,
});

/** One instance of a model scene at the entity's Transform3D. */
export const Model3D = defineComponent("Model3D", {
  /** Visual handle from `assets.asset("model3d", path)`. */
  source: u32(0),
  /** Optional replacement geometry with the same ordered rest skeleton as the controller source. */
  skin: u32(0),
  /** Equipment flags on the displayed skin. Zero selects the default outfit. */
  outfit: u32(0),
  /** Scene selector. An empty string selects the model's default scene. */
  scene: shortString(MODEL_SELECTOR_BYTES),
  /** Merge visible opaque and cutout parts into a thin exterior shadow. */
  edgeShadow: bool(false),
  ...drawable,
});

export const maxOutlineWidth = 127;

/** Outline the displayed opaque and cutout surfaces of a primitive, model or ChildOf subtree. */
export const Outline3D = defineComponent(
  "Outline3D",
  {
    /** Apply to this entity alone or include descendants in the same World. */
    scope: enumField(["self", "subtree"]),
    /** Named part in the displayed model. Empty selects the whole drawable. */
    part: shortString(MODEL_SELECTOR_BYTES),
    /** Display color in sRGB. */
    color: u32(0xffe066),
    /** Width in physical pixels of each view. Zero disables selection. */
    widthPixels: f32(4),
    /** Opacity in front of the scene. */
    opacity: f32(1),
    /** Opacity behind opaque surfaces. Zero hides occluded lines. */
    occludedOpacity: f32(),
    /** Higher wins when two silhouettes are equally near the same pixel. */
    priority: i32(),
  },
  { storage: "sparse", capacity: 256 },
);

/** Material for a primitive or a local replacement for one material slot on a model. */
export const Surface3D = defineComponent("Surface3D", {
  /** Material selector on a model. Leave empty on a primitive. */
  slot: shortString(MODEL_SELECTOR_BYTES),
  kind: enumField(["basic", "standard", "physical"], "standard"),
  /** Base sRGB color multiplied with the texture. */
  color: u32(0xffffff),
  /** Base color image or named render target. */
  texture: u32(0),
  roughness: f32(1),
  metalness: f32(0),
  normalMap: u32(0),
  emissive: u32(0),
  emissiveMap: u32(0),
  emissiveIntensity: f32(1),
  clearcoat: f32(0),
  clearcoatRoughness: f32(0),
  side: enumField(["front", "back", "double"]),
  alphaMode: enumField(["opaque", "mask", "blend"]),
  opacity: f32(1),
  alphaCutoff: f32(0.5),
  uvScaleX: f32(1),
  uvScaleY: f32(1),
  uvOffsetX: f32(),
  uvOffsetY: f32(),
  wrapU: enumField(["clamp", "repeat", "mirror"]),
  wrapV: enumField(["clamp", "repeat", "mirror"]),
  /** Maximum anisotropy for trilinear maps. Zero follows the quality tier, one disables it. */
  anisotropy: u8(0),
  /** A BlendMode for blended fragments. */
  blend: u8(),
  sourceAlpha: enumField(["straight", "premultiplied"]),
  polygonOffsetFactor: f32(),
  polygonOffsetUnits: f32(),
  /** Managed program identity from surfaceHandle. */
  shader: u32(),
});

export const SurfaceField = {
  Tint: 1,
  Opacity: 2,
  Roughness: 4,
  Metalness: 8,
  Emission: 16,
  Cutoff: 32,
} as const;

/** Modify selected fields of the inherited material without replacing its maps or alpha mode. */
export const SurfaceOverride3D = defineComponent(
  "SurfaceOverride3D",
  {
    /** Empty selects all material slots. */
    slot: shortString(MODEL_SELECTOR_BYTES),
    /** Bitwise union of SurfaceField values. */
    fields: u16(),
    tint: u32(0xffffff),
    opacity: f32(1),
    roughness: f32(1),
    metalness: f32(),
    emission: f32(1),
    cutoff: f32(0.5),
  },
  { storage: "sparse", capacity: 256 },
);

/** A box projecting toward local −Z onto opaque receivers on selected layers. */
export const Decal3D = defineComponent("Decal3D", {
  visible: bool(true),
  layer: u8(),
  texture: u32(),
  width: f32(1),
  height: f32(1),
  depth: f32(0.25),
  /** Bit i selects receiving render layer i. */
  receiverMask: u32(0xffffffff),
  normalCos: f32(0.2),
  order: i32(),
  tint: u32(0xffffff),
  opacity: f32(1),
  blend: u8(),
  alphaCutoff: f32(),
  normalMap: u32(),
  /** Explicit permission to omit normals on a color-only receiver. */
  fallback: enumField(["require", "color"]),
  /** Comparison tolerance in normalized depth units. */
  bias: f32(),
});

/** Foreground fragments eligible for a view's cutaway focus. */
export const Cutaway3D = defineComponent("Cutaway3D", {
  group: u32(1),
  mode: enumField(["dither", "clip", "stencil"]),
  feather: f32(0.1),
  minCoverage: f32(),
  shadow: enumField(["keep", "match"]),
  fallback: enumField(["require", "dither"]),
});

/** A light on one render layer. Directional and spot lights point along local −Z. */
export const Light3D = defineComponent("Light3D", {
  kind: enumField(["ambient", "directional", "point", "spot", "hemisphere"]),
  groundColor: u32(0x444444),
  priority: i32(0),
  shadowBias: f32(0),
  shadowNormalBias: f32(0),
  /** Sparse .layers.png depth field for fixed geometry under a directional light. */
  bakedShadow: u32(0),
  /** World metres per horizontal sample in the projected field. */
  bakedTexelSize: f32(0.16),
  /** World metres per encoded height step. */
  bakedHeightUnit: f32(0.01),
  /** Allow a single 1024-square shadow map on low quality. */
  lowShadow: bool(false),
  layer: u8(0),
  color: u32(0xffffff),
  intensity: f32(1),
  /** Maximum distance in world units. Zero gives unlimited range. */
  range: f32(0),
  /** Outer half-angle of a spot light in radians. */
  angle: f32(1.0471975512),
  /** Fraction of the cone that fades to its edge. */
  penumbra: f32(0),
  /** Optional local shadows start at medium for spots and high for points. */
  castShadow: bool(false),
  /** Required local lights need a finite range and suppress direct light without valid occlusion. */
  occlusion: enumField(["optional", "required"]),
  /** Directional maps. Zero selects the quality tier, one uses the light's own volume. */
  shadowCascades: u8(0),
  /** Interpolate from uniform to logarithmic view-depth splits. */
  shadowSplitLambda: f32(0.75),
  /** Fraction of each slice that blends into the next one. */
  shadowCascadeBlend: f32(0.1),
  /** World units to include toward the sun beyond each view slice. */
  shadowCasterMargin: f32(40),
  /** Side length of a single directional shadow volume. Must be positive when casting shadows. */
  shadowSize: f32(10),
  /** Shadow maps require a value above zero and below shadowFar for a sun or range for a local light. */
  shadowNear: f32(0.1),
  /** Far plane of a single map or maximum cascade depth. Must exceed shadowNear when casting shadows. */
  shadowFar: f32(100),
});

/** Attach to a Camera3D to select image-based lighting and output for that view. */
export const Environment3D = defineComponent("Environment3D", {
  /** Equirectangular image for lighting and reflections. */
  image: u32(0),
  intensity: f32(1),
  exposure: f32(1),
  toneMapping: enumField(["neutral", "aces"]),
  shadows: bool(true),
  /** Reuse unchanged depth for stationary shadow casters. Disable to redraw every pass. */
  shadowCache: bool(true),
  /** Auto uses the compact tier budget. Direct evaluates the expanded light list without binning. */
  localLights: enumField(["auto", "clustered", "direct"]),
  /** Screen-space occlusion of indirect diffuse and specular light, from 0 (off) to 1. */
  aoStrength: f32(0),
  /** World-space search radius for indirect occlusion. */
  aoRadius: f32(0.75),
});

/** Absolute playback controls for a Model3D. Both playheads may select the same clip. */
export const ModelAnimation3D = defineComponent("ModelAnimation3D", {
  /** Empty restores the authored pose. */
  clip: shortString(MODEL_SELECTOR_BYTES),
  mode: enumField(["loop", "clamp"]),
  speed: f64(1),
  /** Starting time, or the exact local time while held. */
  seconds: f64(0),
  playing: bool(true),
  /** Optional second clip. Empty gives the first clip full weight. */
  clip2: shortString(MODEL_SELECTOR_BYTES),
  mode2: enumField(["loop", "clamp"]),
  speed2: f64(1),
  seconds2: f64(0),
  playing2: bool(true),
  /** Second clip's share in the blend, from zero to one. */
  weight: f64(0),
});

/** Presentation-only membership and detail policy. Distances and local deviation are in meters. */
export const VisibilityRange3D = defineComponent("VisibilityRange3D", {
  /** Group placements by a common presentation part. Null groups only this occurrence. */
  chunk: eid(),
  /** Interior volume containing the whole drawable. Straddlers stay visible. */
  zone: eid(),
  near: f32(0),
  /** Zero disables the distance cutoff. */
  far: f32(0),
  /** Always-resident rigid alternative to Model3D.source. */
  base: u32(0),
  minimumDistance: f32(0),
  deviation: f32(0),
  /** Maximum screen-space error in physical pixels. */
  tolerance: f32(1),
  hysteresis: f32(0.1),
  /** Successful refreshes before lowering detail. */
  residence: u32(0),
  /** Fraction of the error or distance threshold used to cross-fade rigid opaque and masked levels. */
  transition: f32(0),
  /** Exclude this drawable from camera color, depth and picking while keeping eligible shadows. */
  shadowOnly: bool(),
  /** Independent shadow reach. Zero disables the cutoff. */
  shadowFar: f32(0),
});

/** Interior of a transformed unit box. Only proven opaque walls can conceal it. */
export const Interior3D = defineComponent("Interior3D", {
  /** Six boundary parts in local axis order. */
  left: eid(),
  right: eid(),
  bottom: eid(),
  top: eid(),
  back: eid(),
  front: eid(),
  /** Fraction of ambient, hemisphere and environment light retained away from openings. */
  skyVisibility: f32(1),
});

export const interiorFaces3D = ["left", "right", "bottom", "top", "back", "front"] as const;

/** A rectangular opening on a unit interior face. A null destination leads outside. */
export const Opening3D = defineComponent("Opening3D", {
  from: eid(),
  to: eid(),
  face: enumField(interiorFaces3D),
  /** Coordinates on the two remaining axes in XYZ order, relative to the zone center. */
  u: f32(0),
  v: f32(0),
  width: f32(1),
  height: f32(1),
  /** Exterior sky falloff in meters from the rectangle. Zero disables transmission. */
  skyReach: f32(2.5),
});

/** A tile of a named centered heightfield. The upper cell bounds are exclusive. */
export const Terrain3D = defineComponent("Terrain3D", {
  source: shortString(MODEL_SELECTOR_BYTES),
  x: u32(0),
  z: u32(0),
  /** Zero extends to the final column. */
  endX: u32(0),
  /** Zero extends to the final row. */
  endZ: u32(0),
  /** Interior sampling stride in cells. Edges always retain every sample. */
  stride: u32(1),
  /** Fraction of each projected-error interval spent morphing. Zero keeps a fixed stride. */
  morphBand: f32(0),
  ...drawable,
});

/** Camera atmosphere. Density and height falloff are inverse meters. */
export const Fog3D = defineComponent("Fog3D", {
  mode: enumField(["distance", "height", "combined"]),
  color: u32(0xffffff),
  density: f32(0),
  start: f32(0),
  baseY: f32(0),
  falloff: f32(0),
});

/** Camera background independent of Environment3D.image lighting. */
export const Sky3D = defineComponent("Sky3D", {
  image: u32(0),
  yaw: f32(0),
  intensity: f32(1),
});
