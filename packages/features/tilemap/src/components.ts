import {
  bool,
  defineBinaryResource,
  defineComponent,
  f32,
  fixedArray,
  i16,
  i32,
  u32,
  u8,
} from "@takten/ecs";

/**
 * Shows one layer of a tile map at the entity's transform. The values here come on top of what the map says, so the
 * defaults show the layer as it was drawn. Needs `addTransform`; `spawnTilemap` adds one entity per layer.
 * With another `map` or `index` the entity shows that layer, without the changes made to the one before.
 */
export const TileLayer = defineComponent(
  "TileLayer",
  {
    /** Handle from `Tilemaps.file` or `Tilemaps.define`; 0 shows nothing. */
    map: u32(0),
    /** Which layer of the map. */
    index: u8(0),
    /** `layers.index(name)` of the renderer. */
    layer: u8(0),
    /** Added to the z of the map's layer. */
    zIndex: i32(0),
    /** 0xRRGGBB, multiplied with the map's tint. */
    tint: u32(0xffffff),
    alpha: f32(1),
    visible: bool(true),
    /** Whether `tilemapPhysics2dPlugin` makes the tiles of this layer solid. Navigation does not look at it. */
    collision: bool(true),
    /** Whether `tilemapLight2dPlugin` makes occluders from this layer. */
    occlusion: bool(true),
  },
  { storage: "sparse", capacity: 256 },
);

/** Added to every `TileLayer` by the plugin once the simulation uses it. */
export const TileLayerState = defineComponent(
  "TileLayerState",
  {
    /** Hash of the map layer and its tile set: a snapshot only fits the content it was taken with. 0 until it is known. */
    content: u32(0),
    /** What the entity showed in the last step, and what its changed cells belong to. */
    map: u32(0),
    index: u8(0),
  },
  { storage: "sparse", capacity: 256 },
);

/** Arena-backed binding from a logical `TileLayer` entity to its linked visual dual-grid entity. */
export const TileDualGrid = defineComponent(
  "TileDualGrid",
  {
    visual: u32(0),
    config: u32(0),
    pendingSync: bool(false),
  },
  { storage: "sparse", capacity: 256 },
);

export const MAX_DIRTY_CHUNKS = 128;

/** Chunks whose cells changed since colliders and navigation last looked. In the Arena, so a restore redoes them. */
export const DirtyChunks = defineBinaryResource("TilemapDirtyChunks", {
  count: u32(0),
  /** Too many to list: everything counts as changed. */
  all: bool(false),
  layer: fixedArray(u32(0), MAX_DIRTY_CHUNKS),
  cx: fixedArray(i16(0), MAX_DIRTY_CHUNKS),
  cy: fixedArray(i16(0), MAX_DIRTY_CHUNKS),
});
