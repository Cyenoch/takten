import { DataReader } from "@takten/assets";
import { hashString, parseColor, WHITE, xxHash32Words, type Rect } from "@takten/math";

import { EMPTY } from "./cell";
import type { CellChange, CellReader } from "./edit";
import { canonicalJson } from "./json";
import { parsePair, readBoolean, readNumber, readObject, readPair, readRecord } from "./read";
import { formatRow, parseRow } from "./rows";

/** Cells along each side of a chunk. */
export const CHUNK_SIZE = 32;
export const CHUNK_CELLS = CHUNK_SIZE * CHUNK_SIZE;
/** Cells go from -32768 to 32767 in both directions. */
export const CELL_LIMIT = 0x8000;
export const CHUNK_LIMIT = CELL_LIMIT / CHUNK_SIZE;

/** A map as written in a `*.tilemap.json` file. */
export interface TilemapDef {
  readonly imported?: import("./import/revision").MapRevision;
  /** Back to front, where `zIndex` is the same. */
  readonly layers: readonly TilemapLayerDef[];
}

/** A map without an end, in the same files: its cells come from a function that `tilemapPlugin` was given. */
export interface GeneratedMapDef {
  /** Name in the `generators` of the plugin. */
  readonly generator: string;
  readonly seed: number;
  /** Plain data for the generator. */
  readonly options: Readonly<Record<string, unknown>>;
  readonly layers: readonly Omit<TilemapLayerDef, "chunks">[];
}

export interface TilemapLayerDef {
  readonly name: string;
  /** Path of a `*.tileset.json` file. */
  readonly tileset: string;
  readonly zIndex?: number;
  /** Moves the layer against the entity, in pixels. */
  readonly offset?: readonly [x: number, y: number];
  /** "#rrggbb", or "#rrggbbaa" for a translucent layer. */
  readonly tint?: string;
  readonly visible?: boolean;
  /** Draws each row on its own, so that sprites pass in front and behind in renderer layers with `sort: "y"`. */
  readonly ySort?: boolean;
  /**
   * Rows of each chunk of 32x32 cells, by "x,y" of the chunk. A row lists tiles from the left, `12*1:4,2` for a run and
   * `.` for an empty cell; empty ends of rows and empty last rows are left out.
   */
  readonly chunks?: Readonly<Record<string, readonly string[]>>;
}

export interface Tilemap {
  readonly layers: readonly TilemapLayer[];
}

export interface GeneratedMap {
  readonly generator: string;
  readonly seed: number;
  /** Not checked yet: that is up to the generator. */
  readonly options: DataReader;
  readonly layers: readonly LayerProps[];
}

/** Everything a map says about a layer except its cells. */
export interface LayerProps {
  readonly name: string;
  readonly tileset: string;
  readonly zIndex: number;
  readonly offsetX: number;
  readonly offsetY: number;
  /** 0xRRGGBBAA. */
  readonly tint: number;
  readonly visible: boolean;
  readonly ySort: boolean;
}

export interface TilemapLayer extends LayerProps, CellReader {
  /** Cells of every chunk, row by row, by `chunkKey`. Never write to them. */
  readonly chunks: ReadonlyMap<number, Uint32Array>;
}

/** A copy of a chunk's cells; all empty where there is no chunk. */
export const copyCells = (cells: Uint32Array | undefined): Uint32Array =>
  cells ? cells.slice() : new Uint32Array(CHUNK_CELLS);

/** Chunks sorted by key are sorted by y, then x. */
export const chunkKey = (cx: number, cy: number): number =>
  (cy + CHUNK_LIMIT) * 2 * CHUNK_LIMIT + cx + CHUNK_LIMIT;
export const chunkX = (key: number): number => (key % (2 * CHUNK_LIMIT)) - CHUNK_LIMIT;
export const chunkY = (key: number): number => Math.floor(key / (2 * CHUNK_LIMIT)) - CHUNK_LIMIT;

/** Others have no key: it would be that of another chunk. */
export const isChunk = (cx: number, cy: number): boolean =>
  isCell(cx * CHUNK_SIZE, cy * CHUNK_SIZE);

export const isCell = (x: number, y: number): boolean =>
  Number.isInteger(x) &&
  Number.isInteger(y) &&
  x >= -CELL_LIMIT &&
  y >= -CELL_LIMIT &&
  x < CELL_LIMIT &&
  y < CELL_LIMIT;

/** Key of the chunk that holds a cell, and the cell's place in it. Arithmetic shifts round down for negative cells. */
export const chunkKeyOf = (x: number, y: number): number => chunkKey(x >> 5, y >> 5);
export const indexInChunk = (x: number, y: number): number => ((y & 31) << 5) | (x & 31);

export function unionBox(a: Rect | undefined, b: Rect | undefined): Rect | undefined {
  if (!a || !b) return a ?? b;
  const [x, y] = [Math.min(a.x, b.x), Math.min(a.y, b.y)];
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
  };
}

/** By the cells of a chunk, which are never written to. Null for a chunk without tiles. */
const boxes = new WeakMap<Uint32Array, Rect | null>();

/** The smallest box around the tiles of one chunk, from its first cell. */
function boxInChunk(cells: Uint32Array): Rect | null {
  const known = boxes.get(cells);
  if (known !== undefined) return known;
  let [minX, minY, maxX, maxY] = [CHUNK_SIZE, CHUNK_SIZE, -1, -1];
  for (let i = 0; i < CHUNK_CELLS; i++) {
    if (cells[i] === EMPTY) continue;
    const [x, y] = [i & 31, i >> 5];
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    maxY = y;
  }
  const box =
    maxX < 0 ? null : { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 };
  boxes.set(cells, box);
  return box;
}

/** The smallest box of cells that holds every tile of some chunks, or undefined when there are none. */
export function boxOf(chunks: Iterable<readonly [key: number, Uint32Array]>): Rect | undefined {
  let all: Rect | undefined;
  for (const [key, cells] of chunks) {
    const box = boxInChunk(cells);
    if (!box) continue;
    const at = { x: chunkX(key) * CHUNK_SIZE, y: chunkY(key) * CHUNK_SIZE };
    all = unionBox(all, { ...box, x: at.x + box.x, y: at.y + box.y });
  }
  return all;
}

function makeLayer(props: Omit<TilemapLayer, "get">): TilemapLayer {
  const { chunks } = props;
  return {
    ...props,
    get: (x, y) =>
      isCell(x, y) ? (chunks.get(chunkKeyOf(x, y))?.[indexInChunk(x, y)] ?? EMPTY) : EMPTY,
  };
}

/** An empty layer to paint on. */
export const createLayer = (
  name: string,
  tileset: string,
  options: Partial<Omit<TilemapLayer, "name" | "tileset" | "chunks" | "get">> = {},
): TilemapLayer =>
  makeLayer({
    zIndex: 0,
    offsetX: 0,
    offsetY: 0,
    tint: WHITE,
    visible: true,
    ySort: false,
    ...options,
    name,
    tileset,
    chunks: new Map(),
  });

/**
 * The layer with whole chunks replaced, for generated maps: 32x32 cells each, row by row; the first cell is
 * (32 * cx, 32 * cy). Keeps the arrays, so do not write to them afterwards.
 */
export function withChunks(
  layer: TilemapLayer,
  replaced: Iterable<readonly [cx: number, cy: number, cells: Uint32Array]>,
): TilemapLayer {
  const chunks = new Map(layer.chunks);
  for (const [cx, cy, cells] of replaced) {
    if (!isChunk(cx, cy) || !Number.isInteger(cx) || !Number.isInteger(cy)) {
      throw new Error(`[tilemap] layer "${layer.name}": (${cx}, ${cy}) is not a chunk`);
    }
    if (cells.length !== CHUNK_CELLS) {
      throw new Error(
        `[tilemap] layer "${layer.name}": chunk (${cx}, ${cy}) has ${cells.length} cells instead of ${CHUNK_CELLS}`,
      );
    }
    const key = chunkKey(cx, cy);
    if (cells.every((cell) => cell === EMPTY)) chunks.delete(key);
    else chunks.set(key, cells);
  }
  return makeLayer({ ...layer, chunks: new Map([...chunks].sort(([a], [b]) => a - b)) });
}

/** The layer with other cells. Shares every chunk that did not change. */
export function withChanges(layer: TilemapLayer, changes: readonly CellChange[]): TilemapLayer {
  const chunks = new Map(layer.chunks);
  const copied = new Set<number>();
  for (const { x, y, after } of changes) {
    if (!isCell(x, y))
      throw new Error(`[tilemap] layer "${layer.name}": (${x}, ${y}) is not a cell`);
    const key = chunkKeyOf(x, y);
    if (!copied.has(key)) {
      copied.add(key);
      chunks.set(key, copyCells(chunks.get(key)));
    }
    (chunks.get(key) as Uint32Array)[indexInChunk(x, y)] = after;
  }
  for (const key of copied) {
    if ((chunks.get(key) as Uint32Array).every((cell) => cell === EMPTY)) chunks.delete(key);
  }
  return makeLayer({ ...layer, chunks: new Map([...chunks].sort(([a], [b]) => a - b)) });
}

/** A layer with its chunks by `chunkKey`, sorted, in whatever form `readLayers` was asked for. */
interface LayerOf<T> {
  readonly props: LayerProps;
  readonly chunks: ReadonlyMap<number, T>;
}

/** The cells of a chunk, or undefined if all are empty. */
export function readChunk(r: DataReader): Uint32Array | undefined {
  const rows = r.list();
  if (rows.length > CHUNK_SIZE) r.fail(`a chunk has ${CHUNK_SIZE} rows, got ${rows.length}`);
  const cells = new Uint32Array(CHUNK_CELLS);
  rows.forEach((row, y) => row.parsed((text) => parseRow(text, cells, y * CHUNK_SIZE, CHUNK_SIZE)));
  return cells.every((cell) => cell === EMPTY) ? undefined : cells;
}

const PROPS = {
  name: (v: DataReader) => v.string(),
  tileset: (v: DataReader) => v.string(),
  zIndex: (v: DataReader) => v.integer(-100_000, 100_000),
  offset: readPair(readNumber),
  tint: (v: DataReader) => (v.parsed(parseColor), v.string()),
  visible: readBoolean,
  ySort: readBoolean,
};

function propsOfDef(def: TilemapLayerDef): LayerProps {
  const [offsetX, offsetY] = def.offset ?? [0, 0];
  return {
    name: def.name,
    tileset: def.tileset,
    zIndex: def.zIndex ?? 0,
    offsetX,
    offsetY,
    tint: parseColor(def.tint ?? "#ffffff"),
    visible: def.visible ?? true,
    ySort: def.ySort ?? false,
  };
}

function readLayer<T>(r: DataReader, chunk: (r: DataReader) => T | undefined): LayerOf<T> {
  const chunks: [number, T][] = [];
  const def = readObject<TilemapLayerDef>(
    r,
    {
      ...PROPS,
      chunks: (v) => {
        readRecord(v, (c, key) => {
          const at = parsePair(key);
          if (!at || !isChunk(at[0], at[1])) {
            return c.fail(
              `expected a chunk key like "0,-1", from ${-CHUNK_LIMIT} to ${CHUNK_LIMIT - 1}`,
            );
          }
          const content = chunk(c);
          if (content !== undefined) chunks.push([chunkKey(at[0], at[1]), content]);
        });
        return undefined;
      },
    },
    ["name", "tileset"],
  );
  return {
    props: propsOfDef(def),
    // Sorted, so that nothing depends on the order in the file.
    chunks: new Map(chunks.sort(([a], [b]) => a - b)),
  };
}

/** Checks a map, except its chunks, which are up to `chunk`. */
export function readLayers<T>(
  r: DataReader,
  chunk: (r: DataReader) => T | undefined,
): readonly LayerOf<T>[] {
  r.only("layers", "imported");
  return readNamed(
    r,
    (l) => readLayer(l, chunk),
    (l) => l.props.name,
  );
}

function readNamed<T>(
  r: DataReader,
  read: (r: DataReader) => T,
  nameOf: (layer: T) => string,
): readonly T[] {
  const layers = r.at("layers").list();
  if (layers.length === 0 || layers.length > 255) {
    r.at("layers").fail(`expected 1 to 255 layers, got ${layers.length}`);
  }
  const names = new Set<string>();
  return layers.map((l) => {
    const layer = read(l);
    const name = nameOf(layer);
    if (names.has(name)) l.at("name").fail(`two layers are called "${name}"`);
    names.add(name);
    return layer;
  });
}

export const isGenerated = (r: DataReader): boolean => r.has("generator");

export function readGeneratedMap(r: DataReader): GeneratedMap {
  r.only("generator", "seed", "options", "layers");
  const options = r.at("options");
  // Fails unless it is an object.
  options.has("");
  return {
    generator: r.at("generator").string(),
    seed: r.at("seed").integer(),
    options,
    layers: readNamed(
      r,
      (l) =>
        propsOfDef(readObject<GeneratedMapDef["layers"][number]>(l, PROPS, ["name", "tileset"])),
      (l) => l.name,
    ),
  };
}

/** `chunk` reads the cells of one, for callers that know some already. */
export const readTilemap = (r: DataReader, chunk = readChunk): Tilemap => ({
  layers: readLayers(r, chunk).map(({ props, chunks }) => makeLayer({ ...props, chunks })),
});

/** Checks the text of a `*.tilemap.json` file. Errors name the file and the field. */
export const parseTilemap = (text: string, file: string): Tilemap =>
  readTilemap(new DataReader(JSON.parse(text), `"${file}"`));

export function writeChunk(cells: Uint32Array): readonly string[] {
  const rows = Array.from({ length: CHUNK_SIZE }, (_, y) =>
    formatRow(cells, y * CHUNK_SIZE, CHUNK_SIZE),
  );
  while (rows.length > 0 && rows[rows.length - 1] === "") rows.pop();
  return rows;
}

const writeProps = (l: LayerProps): Omit<TilemapLayerDef, "chunks"> => ({
  name: l.name,
  tileset: l.tileset,
  ...(l.zIndex !== 0 && { zIndex: l.zIndex }),
  ...((l.offsetX !== 0 || l.offsetY !== 0) && { offset: [l.offsetX, l.offsetY] as const }),
  ...(l.tint !== WHITE && { tint: formatColor(l.tint) }),
  ...(!l.visible && { visible: false }),
  ...(l.ySort && { ySort: true }),
});

/** The opposite of `readGeneratedMap`. */
export const writeGeneratedMap = ({
  generator,
  seed,
  options,
  layers,
}: GeneratedMap): GeneratedMapDef => ({
  generator,
  seed,
  options: options.value as Readonly<Record<string, unknown>>,
  layers: layers.map(writeProps),
});

/** The opposite of `readLayers`. */
export const writeLayers = (layers: readonly LayerOf<readonly string[]>[]): TilemapDef => ({
  layers: layers.map(({ props, chunks }) => ({
    ...writeProps(props),
    ...(chunks.size > 0 && {
      chunks: Object.fromEntries(
        [...chunks].map(([key, rows]) => [`${chunkX(key)},${chunkY(key)}`, rows]),
      ),
    }),
  })),
});

/** The map as a plain definition, for `Tilemaps.define` and for writing it to a file. */
export const writeTilemap = (map: Tilemap): TilemapDef =>
  writeLayers(
    map.layers.map((l) => ({
      props: l,
      chunks: new Map([...l.chunks].map(([key, cells]) => [key, writeChunk(cells)])),
    })),
  );

const formatColor = (color: number): string => {
  const hex = color.toString(16).padStart(8, "0");
  return `#${hex.endsWith("ff") ? hex.slice(0, 6) : hex}`;
};

/** Canonical text: equal maps give equal bytes, and a changed cell changes one line. */
export const serializeTilemap = (map: Tilemap): string => canonicalJson(writeTilemap(map));

/** Identifies the cells and properties of a layer, so that a snapshot is never restored onto another map. */
export function layerHash(layer: TilemapLayer, tilesetText: string): number {
  const { chunks, ...props } = layer;
  let hash = hashString(JSON.stringify(props) + tilesetText);
  for (const [key, cells] of chunks) hash = xxHash32Words(cells, hash ^ key);
  return hash;
}
