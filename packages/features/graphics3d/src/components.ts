import { MODEL_SELECTOR_BYTES } from "@takten/assets";
import {
  eid,
  i32,
  bool,
  type ComponentSnapshot,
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

/** Mirror the scene across a Primitive3D plane, optionally on the same plane as Water3D. */
export const PlanarReflection3D = defineComponent(
  "PlanarReflection3D",
  {
    /** Fraction of the view width and height. */
    resolutionScale: f32(0.5),
    /** Offset the clip plane towards the eye to exclude geometry at the surface, in metres. */
    clipBias: f32(0.01),
    /** Reflected objects must also be visible to the source camera's layers. */
    layerMask: u32(0xffffffff),
    /** Fraction of the reflection's mip range. */
    blur: f32(0),
    /** Skip the capture beyond this distance from the receiver centre. Zero has no limit. */
    maxDistance: f32(0),
    /** Higher priority wins when several mirrors share a view. */
    priority: i32(0),
  },
  { storage: "sparse", capacity: 256 },
);

/** A refracting Primitive3D plane. Rotate its local +Z to world +Y for horizontal water. */
export const Water3D = defineComponent(
  "Water3D",
  {
    /** Number of directional Gerstner waves. Zero makes the geometry flat. */
    octaves: u8(4),
    /** Dominant direction in radians from world +X towards +Z. */
    direction: f32(0),
    /** Dominant crest height and wavelength in metres, and travel speed in metres per second. */
    amplitude: f32(0.08),
    wavelength: f32(4),
    speed: f32(1.5),
    /** Combined horizontal steepness. Wave generation limits it to 0.9. */
    steepness: f32(0.35),
    /** Optional repeating tangent-space normals, sampled at two scales. */
    normalMap: u32(0),
    detailMap: u32(0),
    normalScale: f32(0.12),
    /** Maximum view-relative screen offset at one metre of depth. */
    refraction: f32(0.035),
    /** Linear absorption per metre, by channel. */
    absorptionR: f32(0.62),
    absorptionG: f32(0.22),
    absorptionB: f32(0.12),
    /** Scattered light in deep water, as an sRGB colour. */
    deepColor: u32(0x083552),
    /** Opaque image mip levels per metre of water. */
    turbidity: f32(0.25),
    caustics: f32(0.5),
    causticFalloff: f32(0.7),
    /** Distance from the bank in view depth at which contact foam ends. */
    foamDepth: f32(0.25),
    /** Intensity of shoreline and crest foam. */
    foam: f32(0.8),
    /** Enable interactive waves on medium and high quality. */
    ripples: bool(false),
  },
  { storage: "sparse", capacity: 256 },
);

/** Disturb nearby water on entry and while moving. Uses the displayed Transform3D. */
export const WaterDisturber3D = defineComponent("WaterDisturber3D", {
  /** Contact radius in world metres. */
  radius: f32(0.35),
  /** Signed impulse at the centre of a contact. */
  strength: f32(0.3),
  layer: u8(0),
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

/** Tint the occluded portions of this model or primitive once per pixel. */
export const Silhouette3D = defineComponent(
  "Silhouette3D",
  {
    /** Occluded fill in sRGB. */
    color: u32(0x48ceff),
    /** Zero disables the X-ray pass for this drawable. */
    opacity: f32(0.55),
  },
  { storage: "sparse", capacity: 256 },
);

/** Draw ink along depth breaks and sharp creases on a Camera3D. */
export const Ink3D = defineComponent(
  "Ink3D",
  {
    /** Line color in sRGB. */
    color: u32(0x101222),
    /** Zero disables ink and its request for the shared depth-normal pass. */
    opacity: f32(1),
    /** Minimum depth change as a fraction of the nearer view distance. */
    depthThreshold: f32(0.025),
    /** Minimum difference between adjacent unit normals. */
    normalThreshold: f32(0.45),
    /** Increase depth tolerance for surfaces viewed edge-on. */
    grazingBoost: f32(8),
  },
  { storage: "sparse", capacity: 64 },
);

/** Wet or cover lit opaque surfaces in one Camera3D, including terrain. */
export const WeatherSurface3D = defineComponent(
  "WeatherSurface3D",
  {
    wetness: f32(),
    /** Strength of moving raindrop rings on upward-facing water films. */
    rainRipples: f32(),
    snow: f32(),
    /** Settled snow or dust color in sRGB. */
    snowColor: u32(0xf0f5ff),
    /** World-up normal component where cover begins. */
    snowSlopeStart: f32(0.55),
    /** World-up normal component where cover reaches full strength. */
    snowSlopeEnd: f32(0.8),
    /** Puddle pattern frequency in inverse metres. */
    puddleNoiseScale: f32(0.25),
  },
  { storage: "sparse", capacity: 64 },
);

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

const surfaceDetail = {
  /** Replace regular repeats with three overlapping, independently rotated samples. */
  hexTiling: bool(false),
  /** Repeats per unit of the original texture coordinates. */
  hexScale: f32(1),
  /** Maximum rotation as a fraction of a full turn. */
  hexRotation: f32(1),
  /** Power applied to the three barycentric weights. */
  hexContrast: f32(2),
  /** Repeating sRGB micro-detail. A linear value of 0.5 preserves the base. */
  detailMap: u32(),
  /** Repeating tangent-space micro-normal map. */
  detailNormalMap: u32(),
  /** Detail repeats per base repeat. */
  detailScale: f32(4),
  /** View distance in metres at which micro-detail disappears. */
  detailFadeEnd: f32(16),
};

/** Blend repeating material layers over a painted heightfield or a model slot. */
export const TerrainSurface3D = defineComponent(
  "TerrainSurface3D",
  {
    /** Original glTF material name. Leave empty on a Terrain3D tile. */
    slot: shortString(MODEL_SELECTOR_BYTES),
    /** Linear *.layers.png stack. With albedoLayers, store normal XY, roughness and AO. */
    layers: u32(),
    /** Matching linear RGB and height pages. Omit to use the project's managed four-layer finish. */
    albedoLayers: u32(),
    /** Straight *.srgba.png for pages 1–4. Each RGBA byte is a linear weight, including RGB at zero alpha. */
    splatMap: u32(),
    /** Straight *.srgba.png with four independent linear weights for pages 5–8 on high quality. */
    splatMap2: u32(),
    /** Metres covered by one repeat. */
    tileSize: f32(1.8),
    /** Strength of the tangent-space relief. */
    relief: f32(0.45),
    /** Width of the transition between layers of similar height. */
    blendWidth: f32(0.35),
    /** Fraction of the detailed finish applied to the original paint. */
    strength: f32(1),
    /** Start blending cliff projections at this value of 1 minus the normal's upward component. */
    triplanarSlopeThreshold: f32(0.35),
    /** Power applied to the absolute normal components when blending projections. */
    triplanarSharpness: f32(4),
    ...surfaceDetail,
  },
  { storage: "sparse", capacity: 512 },
);

/** Material for a primitive or a local replacement for one material slot on a model. */
export const Surface3D = defineComponent("Surface3D", {
  /** Material selector on a model. Leave empty on a primitive. */
  slot: shortString(MODEL_SELECTOR_BYTES),
  kind: enumField(["basic", "standard", "physical", "toon"], "standard"),
  /** Optional horizontal sRGB diffuse ramp, from shade to light. */
  rampMap: u32(),
  /** Diffuse bands when no ramp is bound. */
  toonSteps: u8(3),
  /** sRGB tint of the unlit side and cast shadows. */
  shadowTint: u32(0x394360),
  /** Cosine threshold of the direct specular band. */
  specularStep: f32(0.95),
  /** Fresnel rim in sRGB. Black disables the rim. */
  rimColor: u32(),
  /** Larger powers narrow the rim. */
  rimPower: f32(3),
  /** Blend the specular band towards a strand highlight. */
  hairAnisotropy: f32(),
  /** Scale the camera's wetness and snow response. Zero protects this material. */
  weatherMask: f32(1),
  /** Base sRGB color multiplied with the texture. */
  color: u32(0xffffff),
  /** Base color image or named render target. */
  texture: u32(0),
  roughness: f32(1),
  /** Linear green channel multiplied by roughness. */
  roughnessMap: u32(0),
  metalness: f32(0),
  /** Linear blue channel multiplied by metalness. */
  metalnessMap: u32(0),
  /** Linear red channel. Zero occludes ambient lighting. */
  aoMap: u32(0),
  /** Ambient occlusion strength from zero to one. */
  aoMapIntensity: f32(1),
  /** Baked sRGB lighting. Uses the second UV set on models when present. */
  lightMap: u32(0),
  /** Nonnegative multiplier for the baked light. */
  lightMapIntensity: f32(1),
  normalMap: u32(0),
  emissive: u32(0),
  emissiveMap: u32(0),
  emissiveIntensity: f32(1),
  clearcoat: f32(0),
  clearcoatRoughness: f32(0),
  /** Fraction of incident light transmitted through a physical surface. */
  transmission: f32(0),
  /** Index of refraction. */
  ior: f32(1.5),
  /** Volume thickness in local units. Zero models a thin sheet. */
  thickness: f32(0),
  /** sRGB color of white light after travelling one attenuation distance. */
  attenuationColor: u32(0xffffff),
  /** World distance in meters. Zero means no absorption. */
  attenuationDistance: f32(0),
  /** Thin transmits backlight. Separable diffuses opaque surfaces on high quality and uses thin elsewhere. */
  subsurfaceMode: enumField(["none", "thin", "separable"], "none"),
  /** sRGB tint of transmitted light or per-channel scattering weight. */
  subsurfaceColor: u32(0xff6644),
  /** Diffusion radius in metres for separable scattering. */
  subsurfaceRadius: f32(0.015),
  /** Linear red channel. White blocks scattering and black allows the full profile. */
  thicknessMap: u32(0),
  side: enumField(["front", "back", "double"]),
  /** Hash uses object-space stochastic coverage and writes depth, including for intersecting cutouts. */
  alphaMode: enumField(["opaque", "mask", "blend", "hash"]),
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
  /** Smooth internal block seams on large-block ASTC color textures at medium or high quality. */
  deblock: bool(false),
  ...surfaceDetail,
  /** Linear red channel. White is the top of the relief. */
  heightMap: u32(),
  /** Relief depth in texture coordinates. Zero disables parallax. */
  parallaxScale: f32(),
  /** Maximum linear steps before hit refinement, capped by the quality tier. */
  parallaxSteps: u8(16),
  /** Occlude the primary directional light with the same relief. */
  parallaxSelfShadow: bool(false),
  /** Blend the foot of a prop into the underlying terrain over this height in metres. */
  terrainBlendRange: f32(),
  /** A BlendMode for blended fragments. */
  blend: u8(),
  /** Keep this material back-to-front even on a weighted transparency camera. */
  ordered: bool(false),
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

/** A light on one render layer. Directional, spot and rectangular lights emit along local −Z. */
export const Light3D = defineComponent("Light3D", {
  kind: enumField(["ambient", "directional", "point", "spot", "hemisphere", "rectArea"]),
  /** Rectangular emitter width along local X, in metres. */
  width: f32(1),
  /** Rectangular emitter height along local Y, in metres. */
  height: f32(1),
  groundColor: u32(0x444444),
  priority: i32(0),
  shadowBias: f32(0),
  shadowNormalBias: f32(0),
  /** High quality can soften the shadow with increasing distance from the blocker. */
  shadowMode: enumField(["pcf", "pcss"]),
  /** PCSS source radius in metres for local lights or angular radius in radians for a directional light. */
  lightSize: f32(0.01),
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
  /** Light this camera from its own sky or a separate panorama. */
  sourceMode: enumField(["image", "sky"]),
  /** Minimum change in the solar direction, in radians, before refreshing physical sky reflections. */
  skyRefreshAngle: f32(Math.PI / 180),
  /** Equirectangular image for lighting and reflections. */
  image: u32(0),
  intensity: f32(1),
  exposure: f32(1),
  /** Khronos PBR Neutral, AgX or ACES filmic. Choose linear for exposure alone or a ColorAdjust curve. */
  toneMapping: enumField(["neutral", "agx", "aces", "linear"], "neutral"),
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

export type ToneMapping3D = ComponentSnapshot<typeof Environment3D.schema>["toneMapping"];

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
  /** Use solid triangles of this wall or building to hide covered batches on WebGL2. */
  occluder: bool(),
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
  /** Length of the smooth fade ending at shadowFar, in meters. Zero cuts immediately. */
  shadowFade: f32(0),
  /** Maximum base deviation in shadow texels. Zero follows the color level. */
  shadowTolerance: f32(0),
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

/** Camera background. A physical sky follows the highest-priority visible directional light. */
export const Sky3D = defineComponent("Sky3D", {
  mode: enumField(["image", "physical"]),
  image: u32(0),
  yaw: f32(0),
  intensity: f32(1),
  /** Aerosol density relative to clear air. */
  turbidity: f32(2),
  /** Molecular scattering relative to Earth's atmosphere. */
  rayleigh: f32(1),
  /** Aerosol extinction per kilometre at the surface. */
  mieCoefficient: f32(0.005),
  /** Forward bias of the aerosol phase function. */
  mieDirectionalG: f32(0.8),
  /** Relative absorption from the ozone layer. */
  ozone: f32(1),
  /** Ground elevation above sea level. The camera's world Y adds metres. */
  altitudeKm: f32(0),
  groundAlbedo: f32(0.2),
  /** Apply atmospheric scattering to distant receivers. */
  aerialPerspective: bool(false),
});

/** A local panorama centred on a displayed Transform3D. The transform's axes orient the capture. */
export const ReflectionProbe3D = defineComponent("ReflectionProbe3D", {
  /** Equirectangular texture with the room's incoming light. */
  image: u32(0),
  shape: enumField(["box", "sphere"]),
  halfExtentX: f32(1),
  halfExtentY: f32(1),
  halfExtentZ: f32(1),
  radius: f32(1),
  /** Fade from the boundary inward, in local metres. Zero selects a hard boundary. */
  blendDistance: f32(0.25),
  /** Project reflected directions onto the walls of a box before sampling. */
  boxProjection: bool(true),
  priority: i32(0),
  intensity: f32(1),
  layer: u8(0),
  enabled: bool(true),
});
