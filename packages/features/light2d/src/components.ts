import { bool, defineComponent, f32, fixedArray, u32, u8 } from "@takten/ecs";

const ALL = 0xffffffff;

export const LightBlend = {
  Add: 0,
  /** Takes light away: pools of darkness. */
  Subtract: 1,
  /** Replaces the light below it, by the light's own strength. */
  Mix: 2,
} as const;

const lightFields = {
  enabled: bool(true),
  /** 0xRRGGBB. */
  color: u32(0xffffff),
  /** Multiplies the colour. Where lights overlap they add up, see `LightExposure2D`. */
  energy: f32(1),
  /** A `LightBlend`. */
  blend: u8(LightBlend.Add),
  /** Bit `i` lights world layer `i`. Layers from 32 on are never lit. */
  layerMask: u32(ALL),
  castShadows: bool(false),
  /** Occluders cast shadows in this light when their `mask` shares a bit with it. */
  shadowMask: u32(ALL),
  /** 0 is no shadow at all, 1 takes all of this light away. */
  shadowStrength: f32(1),
};

/** Shines from the entity's transform. The transform's scale is ignored; its rotation turns the cone and texture. */
export const PointLight2D = defineComponent(
  "PointLight2D",
  {
    ...lightFields,
    /** World units. Nothing is lit beyond it. */
    range: f32(200),
    /** See `pointAttenuation`: 0 is equally bright up to the range, 2 is natural, more is more concentrated. */
    falloff: f32(2),
    /** Full angle of the cone in radians around the local x axis. From 2 pi on it shines all around. */
    cone: f32(2 * Math.PI),
    /** Part of the cone that fades out, 0 is a hard edge. */
    coneSoftness: f32(0.3),
    /** Texture handle multiplied with the light, stretched over twice the range. Use falloff 0 to see only the texture. */
    texture: u32(0),
    /** World units above the picture. The lower, the stronger is the relief of surfaces with a normal map. */
    height: f32(40),
    /** Radius of the lamp in world units: shadows get softer with distance from the occluder. 0 is hard. */
    shadowSoftness: f32(6),
  },
  { storage: "sparse", capacity: 512 },
);

/** Shines everywhere along the entity's local x axis: sun, moon. */
export const DirectionalLight2D = defineComponent(
  "DirectionalLight2D",
  {
    ...lightFields,
    /** 0 grazes the picture, 1 shines straight down on it: the lower, the stronger is the relief of normal maps. */
    height: f32(0.5),
    /** How far outside the view occluders still cast shadows into it, in world units. */
    shadowDistance: f32(400),
    /** Width of the shadow's edge per world unit behind the occluder. 0 is hard. */
    shadowSoftness: f32(0.05),
  },
  { storage: "sparse", capacity: 8 },
);

/**
 * The light where no lamp shines. Without one it is full white, so lights only brighten; a dark one makes night.
 * Several add up. It works without any lamps too, as a tint over the layers in its mask.
 */
export const AmbientLight2D = defineComponent(
  "AmbientLight2D",
  {
    enabled: bool(true),
    color: u32(0xffffff),
    energy: f32(1),
    layerMask: u32(ALL),
  },
  { storage: "sparse", capacity: 8 },
);

/** Also without a `LightExposure2D`. */
export const DEFAULT_LIGHT_LIMIT = 1.25;

/**
 * All the light of the scene together: ambient light and lamps, on every world layer. One entity of the scene has it;
 * of several enabled ones the first counts. Without any, the defaults here hold.
 */
export const LightExposure2D = defineComponent(
  "LightExposure2D",
  {
    enabled: bool(true),
    /** Stops: -1 halves the light, +1 doubles it. */
    exposure: f32(0),
    /**
     * How bright the picture gets at most, where 1 is as it was drawn and 2 the most there is. Light up to 1 stays as it
     * is. Above, it comes closer and closer to the limit and keeps its colour, so that lamps can overlap.
     */
    limit: f32(DEFAULT_LIGHT_LIMIT),
  },
  { storage: "sparse", capacity: 8 },
);

export const MAX_OCCLUDER_POINTS = 12;

/** Which edges of an occluder cast shadows. */
export const OccluderCull = {
  /** All edges: the occluder's own body is dark. */
  None: 0,
  /** Edges that face the light do not: the body is lit and the shadow starts behind it. */
  Front: 1,
  /** Edges that face away do not. */
  Back: 2,
} as const;

/** Blocks light along its outline, in local units of the transform (scale included). */
export const LightOccluder2D = defineComponent(
  "LightOccluder2D",
  {
    enabled: bool(true),
    /** An `OccluderCull`. */
    cull: u8(OccluderCull.Front),
    mask: u32(ALL),
    /** Joins the last point to the first. An open line has its body on the right-hand side of its direction. */
    closed: bool(true),
    pointCount: u8(0),
    /** x0, y0, x1, y1, ... in either winding when closed; need not be convex. */
    points: fixedArray(f32(0), MAX_OCCLUDER_POINTS * 2),
  },
  { storage: "sparse", capacity: 4096 },
);

/**
 * Gives a `Sprite`, also with a `NineSlice` or `TilingSprite`, or a `SkinnedMesh2D` a surface that lights shade by
 * direction. What is flat in the map keeps its light. Tiles have theirs in the tile set.
 */
export const SpriteNormal = defineComponent("SpriteNormal", {
  /** Handle of a normal map with the layout of the picture's texture: x right, y up, z towards the viewer. */
  texture: u32(0),
  /** 0 is flat, 1 as painted. */
  strength: f32(1),
  /** Brightness of highlights. */
  specular: f32(0),
});
