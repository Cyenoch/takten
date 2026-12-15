import { bool, defineComponent, f32, fixedArray, i32, u32, u8 } from "@takten/ecs";
import { WHITE } from "@takten/math";

/** Points a component can hold itself. Longer outlines go into a "shape" asset. */
export const MAX_INLINE_POINTS = 32;

/** Fields every shape is drawn with; they mean the same as in `Sprite`. */
export const drawFields = {
  /** Handle from `assets.texture(path)`; 0 is plain colour. */
  texture: u32(0),
  /** 0xRRGGBB. */
  tint: u32(0xffffff),
  alpha: f32(1),
  layer: u8(0),
  zIndex: i32(0),
  visible: bool(true),
} as const;

const points = {
  /** Handle from `Shapes.outlines`; 0 uses `points`. */
  outline: u32(0),
  pointCount: u8(0),
  /** x0, y0, x1, y1, ... in local units. */
  points: fixedArray(f32(0), MAX_INLINE_POINTS * 2),
} as const;

/** A filled outline, convex or not, in either winding. */
export const Polygon2D = defineComponent(
  "Polygon2D",
  {
    ...drawFields,
    ...points,
    /** Uses `colors` (0xRRGGBBAA per point) on top of the tint. */
    vertexColors: bool(false),
    colors: fixedArray(u32(WHITE), MAX_INLINE_POINTS),
    /** The texture on the shape: one texture pixel is one unit, then moved, turned (radians) and scaled. */
    textureX: f32(0),
    textureY: f32(0),
    textureRotation: f32(0),
    textureScaleX: f32(1),
    textureScaleY: f32(1),
    /** A `TextureWrap`. */
    wrap: u8(1),
    /** Above 0 everything around the outline is filled instead, up to this far from its bounds. */
    invertBorder: f32(0),
    /**
     * Edges fade out over one pixel instead of being jagged. Where two shapes touch, the ground shows through
     * a little.
     */
    smooth: bool(false),
  },
  { storage: "sparse", capacity: 1024 },
);

export const LineJoint = { Miter: 0, Bevel: 1, Round: 2 } as const;
export const LineCap = { Butt: 0, Square: 1, Round: 2 } as const;
/** `Stretch`: the texture once along the whole line. `Tile`: repeated, keeping its proportions. */
export const LineTexture = { Stretch: 0, Tile: 1 } as const;

/** A line of any width through points. */
export const Line2D = defineComponent(
  "Line2D",
  {
    ...drawFields,
    ...points,
    closed: bool(false),
    width: f32(10),
    /** Handle from `Shapes.curves`: factor for the width along the line. */
    widthCurve: u32(0),
    /** Handle from `Shapes.gradients`: colour along the line. */
    gradient: u32(0),
    /** A `LineJoint`. */
    joint: u8(LineJoint.Miter),
    /** `LineCap`s; a closed line has none. */
    beginCap: u8(LineCap.Butt),
    endCap: u8(LineCap.Butt),
    /** Corners longer than this many half widths are drawn as bevels. */
    miterLimit: f32(4),
    /** Straight pieces per half circle in round joints and caps. */
    roundPieces: u8(12),
    /** A `LineTexture`. */
    textureMode: u8(LineTexture.Stretch),
    /** Edges fade out over one pixel instead of being jagged. Turn it off for pixel art. */
    smooth: bool(true),
  },
  { storage: "sparse", capacity: 1024 },
);

export const PrimitiveKind = { Rect: 0, Ellipse: 1 } as const;

/** A rectangle (with round corners) or an ellipse around the entity's position. */
export const Primitive2D = defineComponent(
  "Primitive2D",
  {
    ...drawFields,
    /** A `PrimitiveKind`. */
    kind: u8(PrimitiveKind.Rect),
    width: f32(32),
    height: f32(32),
    /** Corner radius of a rectangle; half the shorter side makes a capsule. */
    radius: f32(0),
    /** 0xRRGGBBAA. */
    fill: u32(WHITE),
    /** 0xRRGGBBAA, drawn inside the edge. */
    stroke: u32(WHITE),
    strokeWidth: f32(0),
    /** Straight pieces of a full circle. */
    pieces: u8(48),
    /** Edges fade out over one pixel instead of being jagged. Turn it off for pixel art. */
    smooth: bool(true),
  },
  { storage: "sparse", capacity: 4096 },
);

/** Any triangles, from a "mesh" asset. */
export const Mesh2D = defineComponent(
  "Mesh2D",
  {
    ...drawFields,
    /** Handle from `Shapes.meshes`. */
    mesh: u32(0),
    /** A `TextureWrap`. */
    wrap: u8(0),
    /**
     * Edges fade out over one pixel instead of being jagged. Where two shapes touch, the ground shows through
     * a little.
     */
    smooth: bool(false),
  },
  { storage: "sparse", capacity: 2048 },
);

/** One mesh drawn many times in a single draw call: grass, crowds, stars. */
export const InstancedMesh2D = defineComponent(
  "InstancedMesh2D",
  {
    ...drawFields,
    /** Handle from `Shapes.meshes`; 0 is a rectangle of the texture's size around the instance's position. */
    mesh: u32(0),
    /** Handle from `Shapes.addInstances`: where the copies are and their colours. */
    instances: u32(0),
    wrap: u8(0),
  },
  { storage: "sparse", capacity: 64 },
);
