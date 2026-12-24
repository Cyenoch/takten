import { MODEL_SELECTOR_BYTES } from "@takten/assets";
import { bool, defineComponent, enumField, f32, f64, shortString, u32, u8 } from "@takten/ecs";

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
  /** Scene selector. An empty string selects the model's default scene. */
  scene: shortString(MODEL_SELECTOR_BYTES),
  ...drawable,
});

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
});

/** A light on one render layer. Directional and spot lights point along local −Z. */
export const Light3D = defineComponent("Light3D", {
  kind: enumField(["ambient", "directional", "point", "spot"]),
  layer: u8(0),
  color: u32(0xffffff),
  intensity: f32(1),
  /** Maximum distance in world units. Zero gives unlimited range. */
  range: f32(0),
  /** Outer half-angle of a spot light in radians. */
  angle: f32(1.0471975512),
  /** Fraction of the cone that fades to its edge. */
  penumbra: f32(0),
  castShadow: bool(false),
  /** Side length of the directional light's square shadow volume. */
  shadowSize: f32(10),
  shadowNear: f32(0.1),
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
