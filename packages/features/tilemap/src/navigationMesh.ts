import { mat2d, rectContains, type Mat2d, type Rect, type Vec2 } from "@takten/math";
import {
  AREA_BLOCKED,
  AREA_GROUND,
  MAX_AREAS,
  type NavMeshPolygon,
  type NavMeshSource,
} from "@takten/navigation";

import { EMPTY } from "./cell";
import type { ChunkRange, LiveLayer } from "./layer";
import { CELL_LIMIT, CHUNK_CELLS, CHUNK_SIZE, chunkKey, chunkX, chunkY, unionBox } from "./map";
import { mergeOutlines } from "./shapes";
import type { CellCollider, TileSet } from "./tileset";

/** What ground is made from: a `LiveLayer`, or a layer of a map that is not spawned yet. */
export interface GroundCells extends Pick<
  LiveLayer,
  "grid" | "tileset" | "endless" | "authoredBox" | "matrixNow"
> {
  readonly source: Pick<LiveLayer["source"], "offsetX" | "offsetY">;
  chunks(): readonly { readonly key: number }[];
  chunk(cx: number, cy: number): { readonly cells: Uint32Array } | undefined;
}

export interface GroundLayer<T extends GroundCells = GroundCells> {
  readonly layer: T;
  /** Area of cells without a tile in any layer. */
  readonly empty: number;
}

/**
 * Area of a cell, of which `cellIn` gives the value in each layer, from back to front. From the last layer on, the first
 * tile that has an area or is solid decides: `isBlocked` gets its solids and may return false for those that only cover
 * a part. Without any, `otherwise` does.
 */
export function areaOf(
  layers: readonly Pick<GroundCells, "tileset">[],
  cellIn: (layer: number) => number,
  isBlocked: (solids: readonly CellCollider[]) => boolean,
  otherwise: (hasTile: boolean) => number,
): number {
  let hasTile = false;
  for (let k = layers.length - 1; k >= 0; k--) {
    const cell = cellIn(k);
    if (cell === EMPTY) continue;
    const { tileset } = layers[k] as Pick<GroundCells, "tileset">;
    const { area } = tileset.tile(cell);
    if (area !== undefined) return area;
    const solids = tileset.solidsOf(cell);
    if (solids.length > 0 && isBlocked(solids)) return AREA_BLOCKED;
    hasTile = true;
  }
  return otherwise(hasTile);
}

/** Layers whose cells lie exactly on each other, from back to front. */
interface Stack<T extends GroundCells = GroundCells> {
  readonly key: string;
  readonly layers: T[];
  readonly empty: number;
  /** From the grid to the world. */
  readonly matrix: Readonly<Mat2d>;
}

function stacksOf<T extends GroundCells>(sources: readonly GroundLayer<T>[]): Stack<T>[] {
  const stacks = new Map<string, Stack<T>>();
  const p: Vec2 = { x: 0, y: 0 };
  for (const { layer, empty } of sources) {
    mat2d.transformPoint(p, layer.matrixNow(), layer.source.offsetX, layer.source.offsetY);
    const matrix = { ...layer.matrixNow(), tx: p.x, ty: p.y };
    const key = JSON.stringify([layer.grid.def, matrix]);
    const stack = stacks.get(key);
    if (stack) stack.layers.push(layer);
    else stacks.set(key, { key, layers: [layer], empty, matrix });
  }
  return [...stacks.values()];
}

/** Pieces of ground are blocks of 8x8 cells, 16 in a chunk, so that a change only bakes the mesh around it. */
const BLOCK = 8;
const BLOCKS = CHUNK_SIZE / BLOCK;

/** Area of cells that are no ground at all, not even a hole in it. */
const NOTHING = -1;
/**
 * With several stacks, the area of a tile in any of them goes before the ground that tiles without one are, and that
 * before `empty`. So cells then store `area + source * MAX_AREAS`, where the source is 0 for the area of a tile.
 */
const [FROM_TILE, FROM_EMPTY] = [1, 2] as const;
const SOURCES = 3;

/** What a chunk is for navigation. */
interface ChunkAreas {
  /** Area of each cell. */
  readonly areas: Int16Array;
  /** By place in the chunk: solids that cover a part of a cell, or reach out of it. */
  readonly cuts: ReadonlyMap<number, readonly CellCollider[]>;
}

interface ChunkGround extends ChunkAreas {
  /** Of each layer. Arrays of cells are replaced when they change. */
  readonly cells: readonly (Uint32Array | undefined)[];
  /** Of each source. With a single stack there is only the first. */
  readonly blocks: readonly (readonly NavMeshSource[])[];
}

/** What the last call made of a stack. */
interface StackGround {
  readonly tilesets: readonly TileSet[];
  readonly box: Rect | undefined;
  readonly empty: number;
  /** What `keys` was made from, while the layers have an end. */
  readonly lists: readonly unknown[];
  readonly keys: readonly number[];
  /** In the order of `keys`. */
  readonly chunks: Map<number, ChunkGround>;
}

const EVERYWHERE: Rect = {
  x: -CELL_LIMIT,
  y: -CELL_LIMIT,
  width: 2 * CELL_LIMIT,
  height: 2 * CELL_LIMIT,
};

function chunksOf(stack: Stack, box: Rect | undefined): Set<number> {
  const keys = new Set(stack.layers.flatMap((l) => l.chunks().map((c) => c.key)));
  if (!box) return keys;
  for (let cy = box.y >> 5; cy * CHUNK_SIZE < box.y + box.height; cy++) {
    for (let cx = box.x >> 5; cx * CHUNK_SIZE < box.x + box.width; cx++) keys.add(chunkKey(cx, cy));
  }
  return keys;
}

function chunksNear(ranges: readonly ChunkRange[]): Set<number> {
  const keys = new Set<number>();
  for (const { minX, minY, maxX, maxY } of ranges) {
    for (let cy = minY; cy <= maxY; cy++) {
      for (let cx = minX; cx <= maxX; cx++) keys.add(chunkKey(cx, cy));
    }
  }
  return keys;
}

const sameItems = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  a.length === b.length && a.every((v, i) => v === b[i]);

const sameBox = (a: Rect | undefined, b: Rect | undefined): boolean =>
  a === b || (a?.x === b?.x && a?.y === b?.y && a?.width === b?.width && a?.height === b?.height);

/**
 * Returns the ground of layers, given from back to front: a piece per block of 8x8 cells, with a polygon per area. In
 * every cell the last layer that has an area or is solid decides; see `areaOf`. Where layers with different grids or
 * transforms overlap, whatever one of them blocks is closed, and those with the same count as one at the place of the
 * first. Blocks whose areas and solids are as in the last call are the same objects. Of layers without an end, and what
 * lies on them, only what is near a `TileFocus` is ground.
 */
export function createGroundReader<T extends GroundCells>(
  focusRanges: (layer: T) => readonly ChunkRange[],
): (sources: readonly GroundLayer<T>[]) => NavMeshSource[] {
  let known = new Map<string, StackGround>();
  return (sources) => {
    const next = new Map<string, StackGround>();
    const pieces = Array.from({ length: SOURCES }, (): NavMeshSource[] => []);
    const stacks = stacksOf(sources);
    const closing = stacks.length > 1;
    for (const stack of stacks) {
      const id = `${stack.key}${closing}`;
      const ground = stackGround(stack, known.get(id), closing, focusRanges);
      next.set(id, ground);
      for (const { blocks } of ground.chunks.values()) {
        blocks.forEach((list, source) => pieces[source]?.push(...list));
      }
    }
    known = next;
    // Later ones lie on earlier ones.
    return pieces.reverse().flat();
  };
}

function stackGround<T extends GroundCells>(
  stack: Stack<T>,
  before: StackGround | undefined,
  closing: boolean,
  focusRanges: (layer: T) => readonly ChunkRange[],
): StackGround {
  const { layers, empty } = stack;
  const tilesets = layers.map((l) => l.tileset);
  const endless = layers.find((l) => l.endless);
  let box: Rect | undefined;
  // What the maps have, so that changes do not move its edge.
  if (empty !== AREA_BLOCKED) {
    box = endless ? EVERYWHERE : layers.map((l) => l.authoredBox).reduce(unionBox);
  }
  const lists = endless ? [] : layers.map((l) => l.chunks());
  const sameRules = before?.empty === empty && sameBox(before.box, box);
  const sameKeys = !endless && sameRules && sameItems(before.lists, lists);
  const keys = sameKeys
    ? before.keys
    : [...(endless ? chunksNear(focusRanges(endless)) : chunksOf(stack, box))].sort(
        (a, b) => a - b,
      );
  const sameAreas = sameRules && sameItems(before.tilesets, tilesets);
  // With the same keys only what changed is replaced.
  const chunks = sameKeys ? before.chunks : new Map<number, ChunkGround>();
  for (const key of keys) {
    const old = before?.chunks.get(key);
    const cellsOf = (l: GroundCells) => l.chunk(chunkX(key), chunkY(key))?.cells;
    if (old && sameAreas && layers.every((l, i) => cellsOf(l) === old.cells[i])) {
      if (!sameKeys) chunks.set(key, old);
      continue;
    }
    const cells = layers.map(cellsOf);
    const now = areasOf(layers, cells, key, empty, box, closing);
    const blocks = Array.from({ length: closing ? SOURCES : 1 }, (_, source) =>
      Array.from({ length: BLOCKS * BLOCKS }, (_, i) =>
        old && sameBlock(old, now, i)
          ? (old.blocks[source]?.[i] as NavMeshSource)
          : blockGround(stack, now, key, i, closing, source),
      ),
    );
    chunks.set(key, { ...now, cells, blocks });
  }
  return { tilesets, box, empty, lists, keys, chunks };
}

function areasOf(
  layers: readonly GroundCells[],
  chunks: readonly (Uint32Array | undefined)[],
  key: number,
  empty: number,
  box: Rect | undefined,
  closing: boolean,
): ChunkAreas {
  const left = chunkX(key) * CHUNK_SIZE;
  const top = chunkY(key) * CHUNK_SIZE;
  const step = closing ? MAX_AREAS : 0;
  let i = 0;
  let parts: CellCollider[] = [];
  const cellIn = (k: number) => chunks[k]?.[i] ?? EMPTY;
  const isBlocked = (solids: readonly CellCollider[]) => {
    if (solids.some((s) => s.full)) return true;
    parts.push(...solids);
    return false;
  };
  const otherwise = (hasTile: boolean) => {
    if (hasTile) return AREA_GROUND + FROM_TILE * step;
    const isInside = box && rectContains(box, left + (i & 31), top + (i >> 5));
    return isInside ? empty + FROM_EMPTY * step : NOTHING;
  };
  const areas = new Int16Array(CHUNK_CELLS);
  const cuts = new Map<number, readonly CellCollider[]>();
  for (; i < CHUNK_CELLS; i++) {
    areas[i] = areaOf(layers, cellIn, isBlocked, otherwise);
    if (parts.length === 0) continue;
    cuts.set(i, parts);
    parts = [];
  }
  return { areas, cuts };
}

/** Place in the chunk of a block's first cell. */
const firstCell = (block: number): number =>
  Math.floor(block / BLOCKS) * BLOCK * CHUNK_SIZE + (block % BLOCKS) * BLOCK;

function sameBlock(a: ChunkAreas, b: ChunkAreas, block: number): boolean {
  const first = firstCell(block);
  for (let y = 0; y < BLOCK; y++) {
    const row = first + y * CHUNK_SIZE;
    for (let i = row; i < row + BLOCK; i++) {
      if (a.areas[i] !== b.areas[i]) return false;
      if (!sameItems(a.cuts.get(i) ?? [], b.cuts.get(i) ?? [])) return false;
    }
  }
  return true;
}

function blockGround(
  { layers, matrix }: Stack,
  { areas, cuts }: ChunkAreas,
  key: number,
  block: number,
  closing: boolean,
  source: number,
): NavMeshSource {
  const { grid } = layers[0] as GroundCells;
  const first = firstCell(block);
  const p: Vec2 = { x: 0, y: 0 };
  const toWorld = (points: readonly number[]): number[] => {
    const out: number[] = [];
    for (let i = 0; i < points.length; i += 2) {
      mat2d.transformPoint(p, matrix, points[i] as number, points[i + 1] as number);
      out.push(p.x, p.y);
    }
    return out;
  };
  const cells = new Map<number, number[][]>();
  const holes: number[][] = [];
  for (let n = 0; n < BLOCK * BLOCK; n++) {
    const i = first + Math.floor(n / BLOCK) * CHUNK_SIZE + (n % BLOCK);
    grid.cellToLocal(p, chunkX(key) * CHUNK_SIZE + (i & 31), chunkY(key) * CHUNK_SIZE + (i >> 5));
    const { x, y } = p;
    const atCell = (points: readonly number[]) => points.map((v, k) => v + (k % 2 === 0 ? x : y));
    // They cut through all pieces, so one has them.
    if (source === 0) for (const cut of cuts.get(i) ?? []) holes.push(toWorld(atCell(cut.polygon)));
    const area = (areas[i] as number) - source * MAX_AREAS;
    if (area < 0 || area >= MAX_AREAS) continue;
    // Without ground there is nothing to walk on anyway, unless it comes from somewhere else.
    if (area === AREA_BLOCKED && !closing) continue;
    const outline = atCell(grid.outline);
    const known = cells.get(area);
    if (known) known.push(outline);
    else cells.set(area, [outline]);
  }
  return {
    polygons: [...cells].map(([area, outlines]): NavMeshPolygon => ({
      area,
      points: mergeOutlines(outlines).map(toWorld),
    })),
    holes,
  };
}
