import type { GridDef } from "./grid";

/**
 * A tile set as written in a `*.tileset.json` file or in code. Pixel coordinates of shapes are relative to the centre
 * of the cell, y down. Shapes turn with the picture when a cell is flipped.
 */
export interface TileSetImport {
  readonly format: "tiled" | "ldtk";
  readonly sources: readonly string[];
  readonly markers: readonly number[];
  readonly localTextures: readonly number[];
  readonly baseline: number;
}

export interface TileSetDef {
  readonly imported?: TileSetImport;
  readonly grid: GridDef;
  /** Atlas images by id, "1" to "255". Maps store the id, so never reuse one. */
  readonly sources: Readonly<Record<string, SourceDef>>;
  /** For the next new source, if higher ones are gone than those that are left. Set by the imports and the editor. */
  readonly nextSource?: number;
  /** Physics layers: what the colliders made from this set's tiles are like. */
  readonly collision?: Readonly<Record<string, CollisionLayerDef>>;
  /** Occlusion layers: which lights a shadow outline is for. */
  readonly occlusion?: Readonly<Record<string, OcclusionLayerDef>>;
  /** Kinds of ground for navigation. "blocked" always exists. */
  readonly areas?: Readonly<Record<string, AreaDef>>;
  /** Custom data layers by name. The default value also sets the type. */
  readonly data?: Readonly<Record<string, TileValue>>;
  readonly terrains?: Readonly<Record<string, TerrainSetDef>>;
  /** Rules that make a layer from what is painted on another one, by name. See `applyRules`. */
  readonly rules?: Readonly<Record<string, RuleSetDef>>;
  readonly patterns?: Readonly<Record<string, PatternDef>>;
}

export type TileValue = number | string | boolean;

export interface SourceDef {
  readonly name?: string;
  /** Texture path. Without one the tiles are invisible, for marker layers. */
  readonly texture?: string;
  /**
   * Texture path of the normal map, with the same layout as `texture`: x right, y up, z towards the viewer. Lamps then
   * shade the tiles by direction.
   */
  readonly normal?: string;
  readonly columns: number;
  readonly rows: number;
  /** Size of one tile in the image; the cell size by default. */
  readonly tileSize?: readonly [width: number, height: number];
  /** Fixed point of a rectangular picture when swapping its axes. Defaults to the center. */
  readonly transposeAnchor?: "center" | "bottomLeft";
  /** Pixels before the first tile, left and top. */
  readonly margin?: readonly [x: number, y: number];
  /** Pixels between tiles. */
  readonly spacing?: readonly [x: number, y: number];
  /** Properties by "column,row". Every other tile of the atlas exists with default ones. */
  readonly tiles?: Readonly<Record<string, TileDef>>;
}

export interface TileProps {
  /** "#rrggbb" or "#rrggbbaa", multiplied with the picture. */
  readonly tint?: string;
  /** From the centre of the cell to the centre of the picture, in pixels. */
  readonly offset?: readonly [x: number, y: number];
  /** Added to the z of the layer. */
  readonly zIndex?: number;
  /** In y-sorted layers, pixels from the centre of the cell to the line that decides what is in front. */
  readonly ySortOffset?: number;
  /** How often scattering and terrains pick it, relative to the others. Default 1; 0 is never. */
  readonly weight?: number;
  /** Colliders by physics layer; `true` is the whole cell. */
  readonly collision?: Readonly<Record<string, true | readonly CollisionShapeDef[]>>;
  /** Shadow outlines by occlusion layer; `true` is the whole cell. */
  readonly occlusion?: Readonly<Record<string, true | readonly (readonly number[])[]>>;
  /**
   * A kind of ground from `areas`, or "blocked", for the whole cell. Without one the solid parts of `collision` are
   * blocked, and the rest is what the layers below say, or normal ground.
   */
  readonly area?: string;
  readonly data?: Readonly<Record<string, TileValue>>;
  readonly terrain?: TileTerrainDef;
}

export interface TileDef extends TileProps {
  /** Atlas cells it takes up, for pictures larger than one tile. */
  readonly size?: readonly [columns: number, rows: number];
  readonly animation?: TileAnimationDef;
  /** Variants by id, "1" to "31". They start from the tile's own properties, except its terrain. */
  readonly alternatives?: Readonly<Record<string, AlternativeDef>>;
}

export interface AlternativeDef extends TileProps {
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  /** Swaps x and y before the flips: with `flipX` it is a quarter turn clockwise. */
  readonly transpose?: boolean;
}

export interface CollisionShapeDef {
  /** x0, y0, x1, y1, ... in either winding, convex or not. */
  readonly polygon: readonly number[];
  /** Solid only from the side that is up in the picture of the tile, also when that is flipped or turned. */
  readonly oneWay?: boolean;
  /** One-way: what is at most this many pixels below the surface is still lifted onto it. Default 0. */
  readonly oneWayMargin?: number;
}

export interface TileAnimationDef {
  /** Tiled holds a frame through its final whole millisecond. Continuous playback advances at the end time. */
  readonly timing?: "continuous" | "inclusiveMilliseconds";
  /** The first frame is usually the tile itself. Frames have its size. */
  readonly frames: readonly AnimationFrameDef[];
  /** "same": all tiles in step. "random": each cell starts somewhere else. Default "same". */
  readonly phase?: "same" | "random";
}

export interface AnimationFrameDef {
  readonly tile: readonly [column: number, row: number];
  readonly seconds: number;
}

export interface CollisionLayerDef {
  /**
   * For `Collider2D.layer` and `mask`: names from the project's `physics` list, separated by spaces. Its defaults are
   * used without them.
   */
  readonly layer?: string;
  readonly mask?: string;
  readonly friction?: number;
  readonly restitution?: number;
  readonly sensor?: boolean;
  /** What touches it is dragged along, like on a conveyor belt: pixels per second. */
  readonly velocity?: readonly [x: number, y: number];
}

export interface OcclusionLayerDef {
  /** Names from the project's `light2d` list, separated by spaces; all of them by default. */
  readonly mask?: string;
  /**
   * Edges that cast no shadow: those that face the light ("front", the default: walls are lit, the shadow starts behind
   * them), those that face away ("back"), or "none": walls are dark inside.
   */
  readonly cull?: "none" | "front" | "back";
}

export interface AreaDef {
  /** Area number in `@takten/navigation`, 1 to 63. 1 is its normal ground. */
  readonly area: number;
  /** Path cost per world unit, at least 1. */
  readonly cost?: number;
  /** Names from the project's `navigation` list, separated by spaces; the first bit by default. */
  readonly layers?: string;
}

export const TERRAIN_MATCHES = ["corners", "sides", "cornersAndSides"] as const;
export type TerrainMatch = (typeof TERRAIN_MATCHES)[number];

export interface TerrainSetDef {
  readonly match: TerrainMatch;
  /** Terrains by name. The colour is for the editor. */
  readonly terrains: Readonly<Record<string, { readonly color?: string }>>;
}

/** The terrain of a tile, and what it expects around it. Side and corner names depend on the grid, see `Grid`. */
export interface TileTerrainDef {
  readonly set: string;
  readonly terrain: string;
  readonly sides?: Readonly<Record<string, string>>;
  readonly corners?: Readonly<Record<string, string>>;
}

/** A stamp. Rows are written like those of a map; empty cells leave what is there. */
export interface PatternDef {
  readonly rows: readonly string[];
}

export interface RuleSetDef {
  /** The number in `data` of the painted tiles that the rules look at. Cells without a tile count as 0. */
  readonly value: string;
  /** Where several put a tile into a cell, the first one is in front. */
  readonly rules: readonly RuleDef[];
}

export const RULE_CHECKERS = ["horizontal", "vertical"] as const;

/** The same as a rule of LDtk, except for what is measured in pixels, opacity and Perlin noise. */
export interface RuleDef {
  /**
   * 1, 3, 5 or 7 rows of as many entries: what has to be painted around a cell. `.` is whatever there is, `3` this value,
   * `3|4` one of them, `*` any but 0; `!3`, `!3|4` and `!*` are the opposite.
   */
  readonly pattern: readonly string[];
  /** What to put there: one of these, at random. */
  readonly tiles: readonly (string | StampDef)[];
  /** How often it is used where it fits, up to 1. Default 1. */
  readonly chance?: number;
  /** Whether the rules after it are skipped in cells where it was used. Default true. */
  readonly breakOnMatch?: boolean;
  /** Also where the mirrored pattern fits, with mirrored tiles. */
  readonly flipX?: boolean;
  readonly flipY?: boolean;
  /** Only in cells whose column and row divide by these, counted from `offset`. Default [1, 1]. */
  readonly modulo?: readonly [columns: number, rows: number];
  readonly offset?: readonly [x: number, y: number];
  /** Moves every other group of `modulo` rows ("horizontal") or columns ("vertical") by one cell, without `offset`. */
  readonly checker?: (typeof RULE_CHECKERS)[number];
  /** The value beyond `bounds`. Without it, the rule does not fit where its pattern reaches there. */
  readonly outside?: number;
}

/** Several tiles at once; empty cells leave what is there. */
export interface StampDef extends PatternDef {
  /** Where its first cell goes, from the cell that fits. Default [0, 0]. */
  readonly at?: readonly [x: number, y: number];
}
