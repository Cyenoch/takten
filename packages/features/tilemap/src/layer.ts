import type { EntityId, World } from "@takten/ecs";
import { mat2d, rectContains, type Mat2d, type Rect, type Vec2 } from "@takten/math";
import { worldMatrixNow } from "@takten/transform";

import { EMPTY, packCell, type TileRef } from "./cell";
import type { CellReader } from "./edit";
import type { EndlessLayer } from "./generated";
import type { Grid } from "./grid";
import {
  boxOf,
  CHUNK_CELLS,
  CHUNK_LIMIT,
  CHUNK_SIZE,
  chunkKey,
  chunkKeyOf,
  chunkX,
  chunkY,
  copyCells,
  indexInChunk,
  isCell,
  isChunk,
  type TilemapLayer,
} from "./map";
import type { Tile, TileSet } from "./tileset";

/** 32x32 cells of a layer as they are now. */
export interface TileChunk {
  readonly key: number;
  /** In chunks: the first cell is (32 * cx, 32 * cy). */
  readonly cx: number;
  readonly cy: number;
  /** Row by row. Read-only, and replaced when they change. */
  readonly cells: Uint32Array;
  /** Never the same for two different contents; compare it to notice changes. Presentation only. */
  readonly version: number;
  /** Box around the cells, relative to the layer. Pictures may reach `TileSet.reach` further. */
  readonly bounds: Rect;
}

/** What colliders and the like are made from. */
export type LayerContent = Pick<LiveLayer, "source" | "tileset">;
export type ChunkContent = Pick<TileChunk, "cx" | "cy" | "cells">;

/** Cell and chunk queries for a presentation layer. */
export type PresentationTileLayer = Pick<LiveLayer, "get" | "chunksIn" | "source" | "tileset">;

interface LiveChunk extends TileChunk {
  cells: Uint32Array;
  version: number;
  /** What the generator made; other layers ask their map. */
  authored: Uint32Array;
  /** Holds cells that differ from the map. */
  changed: boolean;
  usedAt: number;
}

/** Chunks from (minX, minY) to (maxX, maxY), both included. */
export interface ChunkRange {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export const isInRange = (r: ChunkRange, cx: number, cy: number): boolean =>
  cx >= r.minX && cy >= r.minY && cx <= r.maxX && cy <= r.maxY;

/** With the chunks around it, as far as there are any. */
export const grownRange = (r: ChunkRange, by: number): ChunkRange => ({
  minX: Math.max(r.minX - by, -CHUNK_LIMIT),
  minY: Math.max(r.minY - by, -CHUNK_LIMIT),
  maxX: Math.min(r.maxX + by, CHUNK_LIMIT - 1),
  maxY: Math.min(r.maxY + by, CHUNK_LIMIT - 1),
});

const chunksInRange = (r: ChunkRange): number =>
  Math.max(0, r.maxX - r.minX + 1) * Math.max(0, r.maxY - r.minY + 1);

/** What a layer of a generated map needs besides its cells. */
export interface EndlessOptions {
  readonly maxChunks: number;
  /** The cells with the changes in the World; the same array without any. */
  withChanges(cx: number, cy: number, cells: Uint32Array): Uint32Array;
}

/** Counts up over all layers, so that chunks of a layer that was replaced never look unchanged. */
let versions = 0;

/** The cells of one `TileLayer` entity: the map's, and the changes made since. Get it from `Tilemaps.layer`. */
export class LiveLayer implements CellReader {
  readonly grid: Grid;
  private readonly live = new Map<number, LiveChunk>();
  private sorted: readonly LiveChunk[] | undefined;
  private latest = 0;
  private uses = 0;
  private drawn: { readonly box: Rect | undefined } | undefined;
  private authoredBounds: { readonly box: Rect | undefined } | undefined;
  private readonly matrix = mat2d.identity();

  constructor(
    private readonly world: World,
    readonly entity: EntityId,
    /** `TileLayer.map` and `index` that it was made for. */
    readonly map: number,
    readonly index: number,
    public source: TilemapLayer | EndlessLayer,
    readonly tileset: TileSet,
    private readonly options: EndlessOptions,
  ) {
    this.grid = tileset.grid;
    if ("make" in source) this.latest = ++versions;
    else for (const key of source.chunks.keys()) this.chunkAt(key);
  }

  /** Whether the cells come from a generator. Then they have no end, and only areas of them can be asked for. */
  get endless(): boolean {
    return "make" in this.source;
  }

  /** The cell value; `EMPTY` where there is none. */
  get(x: number, y: number): number {
    return isCell(x, y) ? (this.chunk(x >> 5, y >> 5)?.cells[indexInChunk(x, y)] ?? EMPTY) : EMPTY;
  }

  tileAt(x: number, y: number): Tile | undefined {
    const cell = this.get(x, y);
    return cell === EMPTY ? undefined : this.tileset.tile(cell);
  }

  /** Every chunk that has or had cells, from top to bottom, then left to right. Not for endless layers. */
  chunks(): readonly TileChunk[] {
    this.finite("chunks()");
    return (this.sorted ??= [...this.live.values()].sort((a, b) => a.key - b.key));
  }

  /** Chunks that reach into a box, in the same order. The box is relative to the layer, like `TileChunk.bounds`. */
  chunksIn(box: Rect): readonly TileChunk[] {
    const chunks = this.endless ? this.chunksOf(this.rangeOf(box)) : this.chunks();
    return chunks.filter(
      ({ bounds: b }) =>
        b.x < box.x + box.width &&
        b.x + b.width > box.x &&
        b.y < box.y + box.height &&
        b.y + b.height > box.y,
    );
  }

  /** The smallest box of cells that holds every current tile; undefined without any. Not for endless layers. */
  get drawnBox(): Rect | undefined {
    return (this.drawn ??= { box: usedCells(this) }).box;
  }

  /** @internal The authored extent, so editing the outer tiles does not move the edge of walkable empty ground. */
  get authoredBox(): Rect | undefined {
    const { chunks } = this.finite("authoredBox");
    return (this.authoredBounds ??= { box: boxOf(chunks) }).box;
  }

  /** Changes whenever a cell may have. Presentation and derived data only, like the `version` of a chunk. */
  get version(): number {
    return this.latest;
  }

  /** How many chunks are in memory. Of an endless layer, never more than `maxChunks` of the plugin. */
  get chunkCount(): number {
    return this.live.size;
  }

  /** The chunk, if the layer has or had cells there. An endless layer makes it. */
  chunk(cx: number, cy: number): TileChunk | undefined {
    if (!isChunk(cx, cy)) return undefined;
    const key = chunkKey(cx, cy);
    if (!this.endless) return this.live.get(key);
    const chunk = this.chunkAt(key);
    chunk.usedAt = ++this.uses;
    return chunk;
  }

  /**
   * Calls `visit` for every cell that is not empty, for example to spawn what marker tiles stand for. With `area`, a
   * box of cells, only for those in it; an endless layer needs one.
   */
  forEachCell(visit: (x: number, y: number, tile: Tile, cell: number) => void, area?: Rect): void {
    this.eachCell(area, (cell, x, y) => visit(x, y, this.tileset.tile(cell), cell));
  }

  private eachCell(
    area: Rect | undefined,
    visit: (cell: number, x: number, y: number) => void,
  ): void {
    const chunks = area && this.endless ? this.chunksOf(rangeOfCells(area)) : this.chunks();
    for (const { cx, cy, cells } of chunks) {
      cells.forEach((cell, i) => {
        if (cell === EMPTY) return;
        const x = cx * CHUNK_SIZE + (i & 31);
        const y = cy * CHUNK_SIZE + (i >> 5);
        if (!area || rectContains(area, x, y)) visit(cell, x, y);
      });
    }
  }

  /**
   * Every cell that shows a tile, from top to bottom in each chunk. What `tile` leaves out may be anything: only a
   * source finds everything from that atlas, and without a transform, mirrored cells count too. An endless layer needs
   * an area.
   */
  findCells(tile: Partial<TileRef> & Pick<TileRef, "source">, area?: Rect): Vec2[] {
    const { source, column, row, alternative, transform } = tile;
    const wanted = packCell({
      source,
      column: column ?? 0,
      row: row ?? 0,
      alternative: alternative ?? 0,
      transform: transform ?? 0,
    });
    const mask =
      packCell({
        source: 255,
        column: column === undefined ? 0 : 255,
        row: row === undefined ? 0 : 255,
        alternative: alternative === undefined ? 0 : 31,
        transform: transform === undefined ? 0 : 7,
      }) | 0;
    const found: Vec2[] = [];
    this.eachCell(area, (cell, x, y) => {
      if ((cell & mask) >>> 0 === wanted) found.push({ x, y });
    });
    return found;
  }

  /**
   * Makes chunks of an endless layer before they are needed, for at most about this many milliseconds and at least one:
   * those in the middle of `area`, a box of cells, first. Returns how many are missing. It only saves time later, so
   * call it from presentation code, with the surroundings of the camera.
   */
  prepare(area: Rect, milliseconds: number, now: () => number): number {
    if (!this.endless) return 0;
    const range = rangeOfCells(area);
    this.checkCount(range);
    const missing: { readonly cx: number; readonly cy: number; readonly distance: number }[] = [];
    for (let cy = range.minY; cy <= range.maxY; cy++) {
      for (let cx = range.minX; cx <= range.maxX; cx++) {
        const known = this.live.get(chunkKey(cx, cy));
        if (known) {
          known.usedAt = ++this.uses;
          continue;
        }
        const [dx, dy] = [2 * cx - range.minX - range.maxX, 2 * cy - range.minY - range.maxY];
        missing.push({ cx, cy, distance: dx * dx + dy * dy });
      }
    }
    missing.sort((a, b) => a.distance - b.distance);
    const end = now() + milliseconds;
    let made = 0;
    for (const { cx, cy } of missing) {
      this.chunk(cx, cy);
      made++;
      if (now() >= end) break;
    }
    return missing.length - made;
  }

  /** The cell under a world position, with this step's transform. */
  worldToCell(x: number, y: number): Vec2 {
    const p = { x, y };
    const inverse = mat2d.invert(mat2d.identity(), this.matrixNow());
    mat2d.transformPoint(p, inverse, x, y);
    return this.grid.localToCell(p, p.x - this.source.offsetX, p.y - this.source.offsetY);
  }

  /** World position of a cell's centre, with this step's transform. */
  cellToWorld(x: number, y: number): Vec2 {
    const p = this.grid.cellToLocal({ x: 0, y: 0 }, x, y);
    const { offsetX, offsetY } = this.source;
    return mat2d.transformPoint(p, this.matrixNow(), p.x + offsetX, p.y + offsetY);
  }

  /** The entity's world matrix in this step, without the layer's own offset. Reused by the next call. */
  matrixNow(): Readonly<Mat2d> {
    return worldMatrixNow(this.world, this.entity, this.matrix);
  }

  /** What the map says, without changes. @internal */
  authored(x: number, y: number): number {
    const { source } = this;
    if (!("make" in source)) return source.get(x, y);
    return this.chunkAt(chunkKeyOf(x, y)).authored[indexInChunk(x, y)] as number;
  }

  /** Chunks that may reach into a box relative to the layer. @internal */
  rangeOf({ x, y, width, height }: Rect): ChunkRange {
    const corners = [x, x + width].flatMap((px) =>
      [y, y + height].map((py) => this.grid.localToCell({ x: 0, y: 0 }, px, py)),
    );
    const xs = corners.map((c) => c.x);
    const ys = corners.map((c) => c.y);
    // Between two corners, the sides of hexagons reach one cell further.
    const left = Math.min(...xs) - 1;
    const top = Math.min(...ys) - 1;
    return rangeOfCells({
      x: left,
      y: top,
      width: Math.max(...xs) + 2 - left,
      height: Math.max(...ys) + 2 - top,
    });
  }

  /** @internal */
  chunksOf(range: ChunkRange): TileChunk[] {
    this.checkCount(range);
    const chunks: TileChunk[] = [];
    for (let cy = range.minY; cy <= range.maxY; cy++) {
      for (let cx = range.minX; cx <= range.maxX; cx++) {
        const chunk = this.chunk(cx, cy);
        if (chunk) chunks.push(chunk);
      }
    }
    return chunks;
  }

  /** @internal */
  write(x: number, y: number, cell: number): void {
    const chunk = this.chunkAt(chunkKeyOf(x, y));
    // Whoever kept the old array keeps the old cells.
    chunk.cells = chunk.cells.slice();
    chunk.cells[indexInChunk(x, y)] = cell;
    chunk.changed = true;
    this.touch(chunk);
  }

  /** Takes over another set of changes, after a restore, or another version of the map. @internal */
  load(
    changes: readonly (readonly [x: number, y: number, cell: number])[],
    source?: TilemapLayer,
  ): void {
    if (this.endless) this.reload();
    else this.loadFinite(changes, source ?? this.finite("load()"));
  }

  /** Chunks that are not in memory take the changes over when they are made again. */
  private reload(): void {
    for (const chunk of this.live.values()) {
      const cells = this.options.withChanges(chunk.cx, chunk.cy, chunk.authored);
      chunk.changed = cells !== chunk.authored;
      if (cells === chunk.cells || cells.every((cell, i) => cell === chunk.cells[i])) continue;
      chunk.cells = cells;
      this.touch(chunk);
    }
    this.latest = ++versions;
  }

  private loadFinite(
    changes: readonly (readonly [x: number, y: number, cell: number])[],
    source: TilemapLayer,
  ): void {
    const old = this.finite("load()").chunks;
    this.source = source;
    this.drawn = undefined;
    this.authoredBounds = undefined;
    const next = new Map<number, Uint32Array>();
    const cellsOf = (key: number): Uint32Array => {
      let cells = next.get(key);
      if (!cells) {
        cells = copyCells(source.chunks.get(key));
        next.set(key, cells);
      }
      return cells;
    };
    for (const [x, y, cell] of changes) cellsOf(chunkKeyOf(x, y))[indexInChunk(x, y)] = cell;
    const changed = new Set(next.keys());
    for (const chunk of this.live.values()) if (chunk.changed) cellsOf(chunk.key);
    for (const key of new Set([...old.keys(), ...source.chunks.keys()])) {
      const cells = source.chunks.get(key);
      if (cells !== old.get(key) && !next.has(key))
        next.set(key, cells ?? new Uint32Array(CHUNK_CELLS));
    }
    for (const [key, cells] of next) {
      const chunk = this.chunkAt(key);
      chunk.changed = changed.has(key);
      if (chunk.cells.every((cell, i) => cell === cells[i])) continue;
      chunk.cells = cells;
      this.touch(chunk);
    }
  }

  private touch(chunk: LiveChunk): void {
    this.drawn = undefined;
    chunk.version = this.latest = ++versions;
  }

  private finite(what: string): TilemapLayer {
    const { source } = this;
    if (!("make" in source)) return source;
    throw new Error(
      `[tilemap] entity ${this.entity}: layer "${source.name}" is generated and has no end, so it has no ${what}; ask for an area`,
    );
  }

  private checkCount(range: ChunkRange): void {
    const count = chunksInRange(range);
    if (!this.endless || count <= this.options.maxChunks) return;
    throw new RangeError(
      `[tilemap] layer "${this.source.name}": ${count} chunks are needed at once, but it keeps ${this.options.maxChunks}; ask for a smaller area, zoom out less, or raise maxChunks of tilemapPlugin`,
    );
  }

  /** Drops the quarter of the chunks that was not used for longest. */
  private makeRoom(): void {
    if (this.live.size < this.options.maxChunks) return;
    const oldest = [...this.live.values()].sort((a, b) => a.usedAt - b.usedAt);
    oldest.length = Math.ceil(oldest.length / 4);
    for (const { key } of oldest) this.live.delete(key);
  }

  private chunkAt(key: number): LiveChunk {
    let chunk = this.live.get(key);
    if (!chunk) {
      const { source } = this;
      const [cx, cy] = [chunkX(key), chunkY(key)];
      const endless = "make" in source;
      if (endless) this.makeRoom();
      const authored = endless
        ? source.make(cx, cy)
        : (source.chunks.get(key) ?? new Uint32Array(CHUNK_CELLS));
      const cells = endless ? this.options.withChanges(cx, cy, authored) : authored;
      chunk = {
        key,
        cx,
        cy,
        cells,
        version: ++versions,
        bounds: this.grid.boundsOf(cx * CHUNK_SIZE, cy * CHUNK_SIZE, CHUNK_SIZE, CHUNK_SIZE),
        authored,
        changed: cells !== authored,
        usedAt: ++this.uses,
      };
      // A chunk made again has the same cells as before.
      if (!endless) this.latest = chunk.version;
      this.live.set(key, chunk);
      this.sorted = undefined;
    }
    return chunk;
  }
}

/** The smallest box of cells that holds every tile of a layer, or undefined when it has none. Not for endless layers. */
export const usedCells = (layer: LiveLayer): Rect | undefined =>
  boxOf(layer.chunks().map(({ key, cells }) => [key, cells] as const));

const rangeOfCells = ({ x, y, width, height }: Rect): ChunkRange =>
  grownRange(
    {
      minX: Math.floor(x / CHUNK_SIZE),
      minY: Math.floor(y / CHUNK_SIZE),
      maxX: Math.ceil((x + width) / CHUNK_SIZE) - 1,
      maxY: Math.ceil((y + height) / CHUNK_SIZE) - 1,
    },
    0,
  );
