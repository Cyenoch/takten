import { Assets } from "@takten/assets";
import type { App } from "@takten/core";
import { entitySlot, type EntityId } from "@takten/ecs";
import type { Rect } from "@takten/math";
import { addTransform, ChildOf } from "@takten/transform";

import { EMPTY, formatCell, packCell } from "./cell";
import { TileLayer } from "./components";
import type { CellChange, CellReader } from "./edit";
import { canonicalJson } from "./json";
import {
  CHUNK_CELLS,
  CHUNK_SIZE,
  createLayer,
  withChunks,
  writeTilemap,
  type LayerProps,
  type TilemapLayer,
} from "./map";
import { pickWeighted } from "./random";
import { Tilemaps } from "./serviceLayer";
import type { TilemapsService } from "./tilemaps";
import type { TileSet } from "./tileset";

export type DualGridBoundary = "empty" | "filled" | "clamp";

/** 16 tile cell values indexed by 4-bit corner bitmask `0..15` (`(TL << 3) | (TR << 2) | (BL << 1) | BR`). */
export type DualGridMaskTiles = readonly [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

/** Where the 16 tiles of a dual-grid terrain are on an atlas, in the order they are drawn there. */
export interface DualGridSheet {
  /** Atlas id in the tile set. */
  readonly source: number;
  /** Atlas cell of the sheet's first tile. Default `0`. */
  readonly column?: number;
  readonly row?: number;
  /** Tiles per row of the sheet. Default `4`. */
  readonly columns?: number;
  /** The corner mask of each tile, row by row: every mask `0..15` once, bits as in `DualGridMaskTiles`. */
  readonly layout: readonly number[];
}

/** `maskTiles` for a terrain drawn as one block of 16 tiles on an atlas, in any order. */
export function dualGridMaskTiles(sheet: DualGridSheet): DualGridMaskTiles {
  const { source, column = 0, row = 0, columns = 4, layout } = sheet;
  if (!Number.isInteger(columns) || columns < 1) {
    throw new RangeError(
      `[tilemap] dualGridMaskTiles columns must be an integer >= 1, got ${columns}`,
    );
  }
  if (layout.length !== 16) {
    throw new RangeError(
      `[tilemap] dualGridMaskTiles layout must list 16 masks, got ${layout.length}`,
    );
  }
  const at = Array.from({ length: 16 }, () => -1);
  const tiles: number[] = Array.from({ length: 16 }, () => EMPTY);
  for (let i = 0; i < 16; i++) {
    const mask = layout[i]!;
    if (!Number.isInteger(mask) || mask < 0 || mask > 15) {
      throw new RangeError(
        `[tilemap] dualGridMaskTiles layout[${i}] must be a mask 0..15, got ${mask}`,
      );
    }
    if (at[mask] !== -1) {
      throw new RangeError(
        `[tilemap] dualGridMaskTiles layout[${i}] repeats mask ${mask} of layout[${at[mask]}]`,
      );
    }
    at[mask] = i;
    tiles[mask] = packCell({
      source,
      column: column + (i % columns),
      row: row + Math.floor(i / columns),
    });
  }
  return tiles as readonly number[] as DualGridMaskTiles;
}

export type DualGridVariant = number | { readonly tile: number; readonly weight?: number };

export type DualGridVariantPools = Readonly<Partial<Record<number, readonly DualGridVariant[]>>>;

export interface DualGridConfig {
  /** Out-of-bounds logical sampling policy. Default `"empty"`. */
  readonly boundary?: DualGridBoundary;
  /** 16-entry mapping from 4-bit corner bitmask (0..15) to tile cell value (e.g. `packCell`). */
  readonly maskTiles: DualGridMaskTiles | readonly number[];
  /** Optional deterministic variant pools per bitmask (e.g. `0` interior floor, `15` interior wall). */
  readonly variants?: DualGridVariantPools;
  /** Seed for deterministic coordinate-based variant selection. Default `0`. */
  readonly visualSeed?: number;
  /** Predicate deciding whether a logical cell value counts as filled (`1`). Default `(value) => value !== 0`. */
  readonly isFilled?: (value: number) => boolean;
}

export interface DualGridOptions extends DualGridConfig {
  /** Logical grid width in cells (>= 1). Visual dual grid width is `width + 1`. */
  readonly width: number;
  /** Logical grid height in cells (>= 1). Visual dual grid height is `height + 1`. */
  readonly height: number;
  /** Width of one tile in pixels. Visual dual layer offsetX is `-tileWidth / 2`. */
  readonly tileWidth: number;
  /** Height of one tile in pixels. Visual dual layer offsetY is `-tileHeight / 2`. */
  readonly tileHeight: number;
  /** Optional initial row-major logical values of length `width * height`. */
  readonly initial?: ArrayLike<number>;
}

export interface LinkDualGridOptions extends DualGridConfig {
  /** Logical `TileLayer` entity serving as single source of truth for gameplay & physics. */
  readonly logical: EntityId;
  /** Visual dual-grid `TileLayer` entity (offset by `(-tileWidth / 2, -tileHeight / 2)`). */
  readonly visual: EntityId;
  /** Logical grid width in cells (>= 1). */
  readonly width: number;
  /** Logical grid height in cells (>= 1). */
  readonly height: number;
  /** Whether to run an initial full sync of `visual` from `logical`. Default `true`. */
  readonly syncNow?: boolean;
}

export interface DefineDualGridOptions extends DualGridConfig {
  /** Logical grid width in cells (>= 1). */
  readonly width: number;
  /** Logical grid height in cells (>= 1). */
  readonly height: number;
  /** Path of a `*.tileset.json` file or handle from `Tilemaps.defineTileSet`. */
  readonly tileset: string;
  /** Non-empty tile cell stored in the hidden logical `TileLayer` for filled cells. Default `maskTiles[15]`. */
  readonly solidTile?: number;
  /** Optional initial row-major logical values of length `width * height`. */
  readonly initial?: ArrayLike<number>;
}

export interface SpawnDualGridOptions extends DefineDualGridOptions {
  /** World X of the logical grid origin. Default `0`. */
  readonly x?: number;
  /** World Y of the logical grid origin. Default `0`. */
  readonly y?: number;
  /** Renderer layer index (`layers.index(name)`). Default `0`. */
  readonly layer?: number;
  /** Layer zIndex. Default `0`. */
  readonly zIndex?: number;
  /** Whether `tilemapPhysics2dPlugin` generates colliders from the logical layer. Default `true`. */
  readonly collision?: boolean;
  /** Whether `tilemapLight2dPlugin` generates occluders from the visual layer. Default `false`. */
  readonly occlusion?: boolean;
  /** Optional tint for the visual layer (`0xRRGGBB`). Default `0xffffff`. */
  readonly tint?: number;
  /** Optional alpha for the visual layer (`0..1`). Default `1`. */
  readonly alpha?: number;
}

export interface SpawnedDualGrid {
  readonly root: EntityId;
  readonly logical: EntityId;
  readonly visual: EntityId;
  readonly map: number;
  readonly width: number;
  readonly height: number;
  readonly offsetX: number;
  readonly offsetY: number;
  /** Updates logical cell `(x, y)` and incrementally updates the 4 affected visual cells. */
  set(x: number, y: number, value: number): void;
  /** Bulk rectangular fill on logical cells and affected visual cells. */
  fillRect(rect: Rect, value: number): void;
  /** Reads the current logical layer cell at `(x, y)` (or `EMPTY` if empty / out of bounds). */
  get(x: number, y: number): number;
  /** Evaluates filled state at `(x, y)` with the configured boundary policy. */
  isFilledAt(x: number, y: number): boolean;
  /** Computes the 4-bit corner bitmask (`0..15`) at visual cell `(vx, vy)`. */
  maskAt(vx: number, vy: number): number;
  /** Reads the current visual dual-grid tile at `(vx, vy)`. */
  visualAt(vx: number, vy: number): number;
}

export type SpawnPresentationDualGridOptions = Omit<
  SpawnDualGridOptions,
  "solidTile" | "collision" | "occlusion"
>;

interface NormalizedVariant {
  readonly tile: number;
  readonly weight: number;
}

/** @internal */
export interface DualGridEvaluator {
  readonly key: string;
  readonly width: number;
  readonly height: number;
  readonly boundary: DualGridBoundary;
  readonly visualSeed: number;
  readonly maskTiles: Uint32Array;
  readonly variants: readonly (readonly NormalizedVariant[] | undefined)[];
  readonly isFilled: (value: number) => boolean;
  isFilledAt(read: (x: number, y: number) => number, x: number, y: number): boolean;
  maskAt(read: (x: number, y: number) => number, vx: number, vy: number): number;
  visualTileAt(read: (x: number, y: number) => number, vx: number, vy: number): number;
}

/** @internal */
export interface DualGridLink {
  readonly logical: EntityId;
  readonly visual: EntityId;
  readonly configId: number;
  readonly evaluator: DualGridEvaluator;
  checkedTileset: TileSet | undefined;
  pendingFullSync: boolean;
}

const defaultIsFilled = (value: number): boolean => value !== 0;

function requirePositiveInt(name: string, value: number): void {
  if (!Number.isInteger(value) || value < 1) {
    throw new RangeError(`[tilemap] dualGrid ${name} must be an integer >= 1, got ${value}`);
  }
}

function requirePositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`[tilemap] dualGrid ${name} must be a finite number > 0, got ${value}`);
  }
}

function requireUint32(label: string, value: number): number {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError(`[tilemap] dualGrid ${label} must be a uint32 integer, got ${value}`);
  }
  return value;
}

function requireFiniteRect(rect: Rect): void {
  if (
    !Number.isFinite(rect.x) ||
    !Number.isFinite(rect.y) ||
    !Number.isFinite(rect.width) ||
    !Number.isFinite(rect.height)
  ) {
    throw new RangeError(`[tilemap] dualGrid rect must have finite coordinates and size`);
  }
}

function validateMaskTiles(maskTiles: readonly number[]): Uint32Array {
  if (maskTiles.length !== 16) {
    throw new RangeError(
      `[tilemap] dualGrid maskTiles must have exactly 16 entries (0..15), got ${maskTiles.length}`,
    );
  }
  const out = new Uint32Array(16);
  for (let i = 0; i < 16; i++) {
    out[i] = requireUint32(`maskTiles[${i}]`, maskTiles[i]!);
  }
  return out;
}

function validateBoundary(boundary: DualGridBoundary | undefined): DualGridBoundary {
  const value = boundary ?? "empty";
  if (value !== "empty" && value !== "filled" && value !== "clamp") {
    throw new Error(
      `[tilemap] dualGrid boundary must be "empty", "filled", or "clamp", got ${String(value)}`,
    );
  }
  return value;
}

function validateVariants(
  variants: DualGridVariantPools | undefined,
): readonly (readonly NormalizedVariant[] | undefined)[] {
  const pools: (readonly NormalizedVariant[] | undefined)[] = Array.from({ length: 16 });
  if (!variants) return pools;
  for (const [key, list] of Object.entries(variants)) {
    const mask = Number(key);
    if (!Number.isInteger(mask) || mask < 0 || mask > 15 || String(mask) !== key) {
      throw new RangeError(
        `[tilemap] dualGrid variants key "${key}" must be an integer bitmask from 0 to 15`,
      );
    }
    if (!list || list.length === 0) continue;
    let totalWeight = 0;
    const normalized = list.map((entry, index): NormalizedVariant => {
      const tile = typeof entry === "number" ? entry : entry.tile;
      const weight = typeof entry === "number" ? 1 : (entry.weight ?? 1);
      requireUint32(`variants[${mask}][${index}].tile`, tile);
      if (!Number.isFinite(weight) || weight < 0) {
        throw new RangeError(
          `[tilemap] dualGrid variants[${mask}][${index}].weight must be a finite number >= 0, got ${weight}`,
        );
      }
      totalWeight += weight;
      return { tile, weight };
    });
    if (totalWeight <= 0) {
      throw new RangeError(`[tilemap] dualGrid variants[${mask}] must have total weight > 0`);
    }
    pools[mask] = normalized;
  }
  return pools;
}

const isGridCoord = (x: number, y: number, width: number, height: number): boolean =>
  Number.isInteger(x) && Number.isInteger(y) && x >= 0 && y >= 0 && x < width && y < height;

function requireLogicalCoord(x: number, y: number, width: number, height: number): void {
  if (!isGridCoord(x, y, width, height)) {
    throw new RangeError(
      `[tilemap] dualGrid logical cell (${x}, ${y}) is out of bounds for ${width}x${height}`,
    );
  }
}

function clampRectToGrid(
  rect: Rect,
  width: number,
  height: number,
): readonly [number, number, number, number] {
  requireFiniteRect(rect);
  return [
    Math.max(0, Math.floor(rect.x)),
    Math.max(0, Math.floor(rect.y)),
    Math.min(width, Math.floor(rect.x + rect.width)),
    Math.min(height, Math.floor(rect.y + rect.height)),
  ];
}

const clampCoord = (value: number, max: number): number =>
  value < 0 ? 0 : value >= max ? max - 1 : value;

const variantWeight = (v: NormalizedVariant): number => v.weight;

const seedForMask = (visualSeed: number, mask: number): number =>
  ((visualSeed >>> 0) ^ Math.imul(mask + 1, 0x9e3779b1)) >>> 0;

/** @internal */
export function compileDualGridEvaluator(
  width: number,
  height: number,
  config: DualGridConfig,
): DualGridEvaluator {
  requirePositiveInt("width", width);
  requirePositiveInt("height", height);
  const boundary = validateBoundary(config.boundary);
  const maskTiles = validateMaskTiles(config.maskTiles);
  const variants = validateVariants(config.variants);
  const visualSeed = config.visualSeed ?? 0;
  if (!Number.isFinite(visualSeed)) {
    throw new RangeError(`[tilemap] dualGrid visualSeed must be finite, got ${visualSeed}`);
  }
  const isFilled = config.isFilled ?? defaultIsFilled;

  const sampleFilled = (read: (x: number, y: number) => number, x: number, y: number): boolean => {
    if (x >= 0 && y >= 0 && x < width && y < height) {
      return isFilled(read(x, y));
    }
    if (boundary === "filled") return true;
    if (boundary === "empty") return false;
    return isFilled(read(clampCoord(x, width), clampCoord(y, height)));
  };

  const isFilledAt = (read: (x: number, y: number) => number, x: number, y: number): boolean => {
    if (!Number.isInteger(x) || !Number.isInteger(y)) {
      throw new RangeError(
        `[tilemap] dualGrid logical cell (${x}, ${y}) must have integer coordinates`,
      );
    }
    return sampleFilled(read, x, y);
  };

  const maskAt = (read: (x: number, y: number) => number, vx: number, vy: number): number => {
    if (
      !Number.isInteger(vx) ||
      !Number.isInteger(vy) ||
      vx < 0 ||
      vy < 0 ||
      vx > width ||
      vy > height
    ) {
      throw new RangeError(
        `[tilemap] dualGrid visual cell (${vx}, ${vy}) is out of bounds for ${width + 1}x${height + 1}`,
      );
    }
    const tl = sampleFilled(read, vx - 1, vy - 1) ? 8 : 0;
    const tr = sampleFilled(read, vx, vy - 1) ? 4 : 0;
    const bl = sampleFilled(read, vx - 1, vy) ? 2 : 0;
    const br = sampleFilled(read, vx, vy) ? 1 : 0;
    return tl | tr | bl | br;
  };

  const visualTileAt = (read: (x: number, y: number) => number, vx: number, vy: number): number => {
    const mask = maskAt(read, vx, vy);
    const pool = variants[mask];
    if (!pool) return maskTiles[mask]!;
    return pickWeighted(pool, variantWeight, seedForMask(visualSeed, mask), vx, vy)!.tile;
  };

  const key = canonicalJson({
    width,
    height,
    boundary,
    visualSeed: visualSeed === 0 ? 0 : visualSeed,
    maskTiles: Array.from(maskTiles),
    variants: variants.map((pool) => pool ?? null),
  });

  return {
    key,
    width,
    height,
    boundary,
    visualSeed,
    maskTiles,
    variants,
    isFilled,
    isFilledAt,
    maskAt,
    visualTileAt,
  };
}

/** @internal */
export function validateDualGridTileset(
  tileset: TileSet,
  tilesetName: string,
  evaluator: DualGridEvaluator,
): void {
  const { def } = tileset.grid;
  if (def.shape !== "square" || def.offset !== undefined) {
    throw new Error(
      `[tilemap] dualGrid requires an unoffset square grid, got ${def.shape}${def.offset ? ` (${def.offset})` : ""}`,
    );
  }
  const check = (tile: number): void => {
    if (tile !== EMPTY && !tileset.has(tile)) {
      throw new Error(
        `[tilemap] dualGrid uses a tile that "${tilesetName}" does not have: ${formatCell(tile)}`,
      );
    }
  };
  for (let i = 0; i < evaluator.maskTiles.length; i++) check(evaluator.maskTiles[i]!);
  for (const pool of evaluator.variants) {
    if (!pool) continue;
    for (const { tile } of pool) check(tile);
  }
}

function chunksFromGrid(
  w: number,
  h: number,
  cellAt: (x: number, y: number) => number,
): [number, number, Uint32Array][] {
  const maxCx = Math.floor((w - 1) / CHUNK_SIZE);
  const maxCy = Math.floor((h - 1) / CHUNK_SIZE);
  const chunks: [number, number, Uint32Array][] = [];
  for (let cy = 0; cy <= maxCy; cy++) {
    for (let cx = 0; cx <= maxCx; cx++) {
      const cells = new Uint32Array(CHUNK_CELLS);
      const xEnd = Math.min(CHUNK_SIZE, w - cx * CHUNK_SIZE);
      const yEnd = Math.min(CHUNK_SIZE, h - cy * CHUNK_SIZE);
      for (let ly = 0; ly < yEnd; ly++) {
        const gy = cy * CHUNK_SIZE + ly;
        for (let lx = 0; lx < xEnd; lx++) {
          cells[(ly << 5) | lx] = cellAt(cx * CHUNK_SIZE + lx, gy);
        }
      }
      chunks.push([cx, cy, cells]);
    }
  }
  return chunks;
}

/**
 * Logical terrain grid paired with a half-tile-offset `(width + 1) x (height + 1)` dual visual grid
 * using Oskar Stalberg / Jess Hammer 4-corner bitmasks (`TL=8, TR=4, BL=2, BR=1`).
 */
export class DualGrid implements CellReader {
  readonly width: number;
  readonly height: number;
  readonly visualWidth: number;
  readonly visualHeight: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly offsetX: number;
  readonly offsetY: number;
  readonly boundary: DualGridBoundary;
  readonly visualSeed: number;

  /** @internal */
  readonly evaluator: DualGridEvaluator;
  private readonly logical: Uint32Array;
  private readonly visual: Uint32Array;
  private readonly readLogical: (x: number, y: number) => number;

  constructor(options: DualGridOptions) {
    requirePositiveFinite("tileWidth", options.tileWidth);
    requirePositiveFinite("tileHeight", options.tileHeight);
    this.evaluator = compileDualGridEvaluator(options.width, options.height, options);
    this.width = options.width;
    this.height = options.height;
    this.visualWidth = options.width + 1;
    this.visualHeight = options.height + 1;
    this.tileWidth = options.tileWidth;
    this.tileHeight = options.tileHeight;
    this.offsetX = -options.tileWidth / 2;
    this.offsetY = -options.tileHeight / 2;
    this.boundary = this.evaluator.boundary;
    this.visualSeed = this.evaluator.visualSeed;

    const expectedLen = this.width * this.height;
    this.logical = new Uint32Array(expectedLen);
    if (options.initial !== undefined) {
      if (options.initial.length !== expectedLen) {
        throw new RangeError(
          `[tilemap] dualGrid initial length ${options.initial.length} does not match ${this.width}x${this.height} (${expectedLen})`,
        );
      }
      for (let i = 0; i < expectedLen; i++) {
        this.logical[i] = requireUint32(`initial[${i}]`, options.initial[i]!);
      }
    }
    this.readLogical = (x, y) => this.logical[y * this.width + x]!;
    this.visual = new Uint32Array(this.visualWidth * this.visualHeight);
    this.syncVisualRect(0, 0, this.visualWidth, this.visualHeight);
  }

  get(x: number, y: number): number {
    return isGridCoord(x, y, this.width, this.height) ? this.logical[y * this.width + x]! : 0;
  }

  isFilledAt(x: number, y: number): boolean {
    return this.evaluator.isFilledAt(this.readLogical, x, y);
  }

  maskAt(vx: number, vy: number): number {
    return this.evaluator.maskAt(this.readLogical, vx, vy);
  }

  visualAt(vx: number, vy: number): number {
    return isGridCoord(vx, vy, this.visualWidth, this.visualHeight)
      ? this.visual[vy * this.visualWidth + vx]!
      : EMPTY;
  }

  logicalCells(): Uint32Array {
    return this.logical.slice();
  }

  visualCells(): Uint32Array {
    return this.visual.slice();
  }

  /**
   * Updates logical cell `(x, y)` and recomputes only the 4 affected dual visual cells
   * `(x, y)`, `(x + 1, y)`, `(x, y + 1)`, `(x + 1, y + 1)`.
   */
  set(x: number, y: number, value: number): readonly CellChange[] {
    requireLogicalCoord(x, y, this.width, this.height);
    requireUint32("logical value", value);
    const index = y * this.width + x;
    if (this.logical[index] === value) return [];
    this.logical[index] = value;
    const changes: CellChange[] = [];
    this.syncVisualCell(x, y, changes);
    this.syncVisualCell(x + 1, y, changes);
    this.syncVisualCell(x, y + 1, changes);
    this.syncVisualCell(x + 1, y + 1, changes);
    return changes;
  }

  /** Fills a logical rectangle (clamped to grid bounds) and recomputes affected visual cells once each. */
  fillRect(rect: Rect, value: number): readonly CellChange[] {
    const [x0, y0, x1, y1] = clampRectToGrid(rect, this.width, this.height);
    requireUint32("logical value", value);
    if (x0 >= x1 || y0 >= y1) return [];
    for (let ly = y0; ly < y1; ly++) {
      this.logical.fill(value, ly * this.width + x0, ly * this.width + x1);
    }
    return this.syncVisualRect(x0, y0, x1 + 1, y1 + 1);
  }

  /** Recomputes all `(width + 1) x (height + 1)` visual cells from the logical grid. */
  rebuild(): readonly CellChange[] {
    return this.syncVisualRect(0, 0, this.visualWidth, this.visualHeight);
  }

  /** Builds a hidden logical `TilemapLayer` at offset `(0, 0)` for `tilemapPhysics2dPlugin`. */
  buildLogicalLayer(
    name: string,
    tileset: string,
    solidTile: number,
    options: Partial<Omit<LayerProps, "name" | "tileset">> = {},
  ): TilemapLayer {
    const base = createLayer(name, tileset, { visible: false, ...options, offsetX: 0, offsetY: 0 });
    const chunks = chunksFromGrid(this.width, this.height, (x, y) =>
      this.evaluator.isFilled(this.logical[y * this.width + x]!) ? solidTile : EMPTY,
    );
    return withChunks(base, chunks);
  }

  /** Builds the `(width + 1) x (height + 1)` visual dual-grid `TilemapLayer` at `(-tileWidth / 2, -tileHeight / 2)`. */
  buildVisualLayer(
    name: string,
    tileset: string,
    options: Partial<Omit<LayerProps, "name" | "tileset" | "offsetX" | "offsetY">> = {},
  ): TilemapLayer {
    const base = createLayer(name, tileset, {
      ...options,
      offsetX: this.offsetX,
      offsetY: this.offsetY,
    });
    const chunks = chunksFromGrid(
      this.visualWidth,
      this.visualHeight,
      (vx, vy) => this.visual[vy * this.visualWidth + vx]!,
    );
    return withChunks(base, chunks);
  }

  private syncVisualRect(x0: number, y0: number, x1: number, y1: number): CellChange[] {
    const changes: CellChange[] = [];
    for (let vy = y0; vy < y1; vy++) {
      for (let vx = x0; vx < x1; vx++) this.syncVisualCell(vx, vy, changes);
    }
    return changes;
  }

  private syncVisualCell(vx: number, vy: number, changes: CellChange[]): void {
    const index = vy * this.visualWidth + vx;
    const before = this.visual[index]!;
    const after = this.evaluator.visualTileAt(this.readLogical, vx, vy);
    if (before === after) return;
    this.visual[index] = after;
    changes.push({ x: vx, y: vy, before, after });
  }
}

export const createDualGrid = (options: DualGridOptions): DualGrid => new DualGrid(options);

/**
 * Links a logical `TileLayer` entity (single source of truth for gameplay and `tilemapPhysics2dPlugin`)
 * to a half-tile-offset visual dual-grid `TileLayer` entity so `Tilemaps.setCell` / `apply` / `reset`
 * automatically keep the 4 surrounding visual cells in sync.
 */
export function linkDualGrid(app: App, options: LinkDualGridOptions): void {
  const { world } = app;
  const { logical, visual, width, height, syncNow = true } = options;
  if (logical === visual) {
    throw new Error(`[tilemap] dualGrid logical and visual entities must be distinct (${logical})`);
  }
  if (!world.has(logical, TileLayer) || !world.has(visual, TileLayer)) {
    throw new Error(
      `[tilemap] dualGrid entities (${logical}, ${visual}) must both have a TileLayer component`,
    );
  }
  const evaluator = compileDualGridEvaluator(width, height, options);
  const tilemaps = app.get(Tilemaps) as TilemapsService;
  tilemaps.registerDualGrid(logical, visual, evaluator, undefined, syncNow);
}

/** Removes any dual-grid link attached to `logical`. Returns `true` if a link was removed. */
export function unlinkDualGrid(app: App, logical: EntityId): boolean {
  return (app.get(Tilemaps) as TilemapsService).unregisterDualGrid(logical);
}

/** Spawns one read-only visual layer in `app.presentation` from a snapshot of logical cells. */
export function spawnPresentationDualGrid(
  app: App,
  options: SpawnPresentationDualGridOptions,
): EntityId {
  const world = app.presentation;
  const tilemaps = app.get(Tilemaps) as TilemapsService;
  const tileset = dualGridTileset(tilemaps, options.tileset);
  const grid = createDualGrid({
    ...options,
    tileWidth: tileset.grid.width,
    tileHeight: tileset.grid.height,
  });
  validateDualGridTileset(tileset, options.tileset, grid.evaluator);
  const source = grid.buildVisualLayer("visual", options.tileset);
  const { x = 0, y = 0, layer = 0, zIndex = 0, tint = 0xffffff, alpha = 1 } = options;
  const entity = world.spawn();
  addTransform(world, entity, { x, y });
  world.add(entity, TileLayer, { layer, zIndex, tint, alpha, collision: false, occlusion: false });
  tilemaps.registerPresentationLayer(entity, { kind: "dualGrid", source });
  return entity;
}

function dualGridTileset(tilemaps: TilemapsService, path: string): TileSet {
  const tileset = tilemaps.tileset(path);
  if (!tileset) {
    throw new Error(
      `[tilemap] cannot spawn dual-grid with "${path}" before it is loaded; await app.get(Assets).whenLoaded()`,
    );
  }
  return tileset;
}

/**
 * Defines what a dual-grid tilemap made by `spawnDualGridTilemap` with the same options refers to, without spawning
 * it: its two-layer map and the configuration of its link. Returns the map handle.
 *
 * A world save holds the layers and their link but not these, because code made them. Call this before
 * `restoreWorld` puts such a save into an App that has not spawned the tilemap itself, e.g. one just started to
 * continue a saved game; the restored layers then draw, collide and stay linked as before.
 */
export function defineDualGridTilemap(app: App, options: DefineDualGridOptions): number {
  const { tilemaps, tileset, grid, map } = defineDualGrid(app, options);
  tilemaps.defineDualGridConfig(grid.evaluator, tileset);
  return map;
}

function defineDualGrid(app: App, options: DefineDualGridOptions) {
  const tilemaps = app.get(Tilemaps) as TilemapsService;
  const tileset = dualGridTileset(tilemaps, options.tileset);

  const isInputFilled = options.isFilled ?? defaultIsFilled;
  const solidTile =
    options.solidTile ?? requireUint32("maskTiles[15]", options.maskTiles[15] ?? EMPTY);
  requireUint32("solidTile", solidTile);
  if (solidTile === EMPTY) {
    throw new Error("[tilemap] dualGrid solidTile must be a non-empty tile id");
  }
  if (!tileset.has(solidTile)) {
    throw new Error(
      `[tilemap] dualGrid solidTile ${formatCell(solidTile)} does not exist in "${options.tileset}"`,
    );
  }

  let mappedInitial: Uint32Array | undefined;
  if (options.initial !== undefined) {
    const expectedLen = options.width * options.height;
    if (options.initial.length !== expectedLen) {
      throw new RangeError(
        `[tilemap] dualGrid initial length ${options.initial.length} does not match ${options.width}x${options.height} (${expectedLen})`,
      );
    }
    mappedInitial = new Uint32Array(expectedLen);
    for (let i = 0; i < expectedLen; i++) {
      const value = requireUint32(`initial[${i}]`, options.initial[i]!);
      mappedInitial[i] = isInputFilled(value) ? solidTile : EMPTY;
    }
  }

  const grid = createDualGrid({
    boundary: options.boundary,
    maskTiles: options.maskTiles,
    variants: options.variants,
    visualSeed: options.visualSeed,
    width: options.width,
    height: options.height,
    tileWidth: tileset.grid.width,
    tileHeight: tileset.grid.height,
    initial: mappedInitial,
  });
  validateDualGridTileset(tileset, options.tileset, grid.evaluator);

  const logicalLayer = grid.buildLogicalLayer("logical", options.tileset, solidTile, {
    visible: false,
  });
  const visualLayer = grid.buildVisualLayer("visual", options.tileset, { visible: true });
  const map = tilemaps.define(writeTilemap({ layers: [logicalLayer, visualLayer] }));
  if (!tilemaps.map(map)) {
    throw new Error(
      `[tilemap] cannot spawn "${app.get(Assets).nameOf(map)}" before its assets are loaded`,
    );
  }
  return { tilemaps, tileset, grid, map, solidTile, isInputFilled };
}

/**
 * Defines a two-layer dual-grid tilemap (`logical` at `(0, 0)` for physics/queries + `visual` at
 * `(-tileWidth / 2, -tileHeight / 2)` for rendering) and spawns its linked `TileLayer` entities.
 */
export function spawnDualGridTilemap(app: App, options: SpawnDualGridOptions): SpawnedDualGrid {
  const { world } = app;
  const { tilemaps, tileset, grid, map, solidTile, isInputFilled } = defineDualGrid(app, options);

  const {
    x = 0,
    y = 0,
    layer = 0,
    zIndex = 0,
    collision = true,
    occlusion = false,
    tint = 0xffffff,
    alpha = 1,
  } = options;
  const root = world.spawn();
  addTransform(world, root, { x, y });
  const [logical, visual] = [world.spawn(), world.spawn()].sort(
    (a, b) => entitySlot(a) - entitySlot(b),
  ) as [EntityId, EntityId];
  addTransform(world, logical);
  world.relate(logical, ChildOf, root);
  world.add(logical, TileLayer, {
    map,
    index: 0,
    layer,
    zIndex,
    visible: false,
    collision,
    occlusion: false,
  });

  addTransform(world, visual);
  world.relate(visual, ChildOf, root);
  world.add(visual, TileLayer, {
    map,
    index: 1,
    layer,
    zIndex,
    tint,
    alpha,
    visible: true,
    collision: false,
    occlusion,
  });

  tilemaps.registerDualGrid(logical, visual, grid.evaluator, tileset, false);

  const toLogicalCell = (value: number): number => (isInputFilled(value) ? solidTile : EMPTY);
  const readLogicalLayer = (): ((lx: number, ly: number) => number) => {
    const live = tilemaps.layer(logical);
    return (lx, ly) => live.get(lx, ly);
  };

  return {
    root,
    logical,
    visual,
    map,
    width: grid.width,
    height: grid.height,
    offsetX: grid.offsetX,
    offsetY: grid.offsetY,
    set(lx, ly, value) {
      requireLogicalCoord(lx, ly, grid.width, grid.height);
      requireUint32("logical value", value);
      tilemaps.setCell(logical, lx, ly, toLogicalCell(value));
    },
    fillRect(rect, value) {
      const [x0, y0, x1, y1] = clampRectToGrid(rect, grid.width, grid.height);
      requireUint32("logical value", value);
      if (x0 >= x1 || y0 >= y1) return;
      const cell = toLogicalCell(value);
      const live = tilemaps.layer(logical);
      const changes: CellChange[] = [];
      for (let ly = y0; ly < y1; ly++) {
        for (let lx = x0; lx < x1; lx++) {
          const before = live.get(lx, ly);
          if (before !== cell) changes.push({ x: lx, y: ly, before, after: cell });
        }
      }
      if (changes.length > 0) tilemaps.apply(logical, changes);
    },
    get(lx, ly) {
      return isGridCoord(lx, ly, grid.width, grid.height)
        ? tilemaps.layer(logical).get(lx, ly)
        : EMPTY;
    },
    isFilledAt(lx, ly) {
      return grid.evaluator.isFilledAt(readLogicalLayer(), lx, ly);
    },
    maskAt(vx, vy) {
      return grid.evaluator.maskAt(readLogicalLayer(), vx, vy);
    },
    visualAt(vx, vy) {
      return isGridCoord(vx, vy, grid.visualWidth, grid.visualHeight)
        ? tilemaps.layer(visual).get(vx, vy)
        : EMPTY;
    },
  };
}
