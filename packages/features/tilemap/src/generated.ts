import type { DataReader } from "@takten/assets";
import { hashString } from "@takten/math";

import { EMPTY, formatCell } from "./cell";
import { canonicalJson } from "./json";
import { CHUNK_CELLS, type GeneratedMap, type LayerProps } from "./map";
import { serializeTileSet } from "./readTileset";
import type { TileSet } from "./tileset";

/**
 * The cells of a chunk, row by row, as `packCell` makes them; undefined if all are empty. The first is
 * (32 * cx, 32 * cy). They are copied, so an array may be used again.
 */
export type ChunkCells = (layer: string, cx: number, cy: number) => Uint32Array | undefined;

/** Makes the cells of maps without an end. */
export interface TilemapGenerator<O> {
  /** Raise it whenever other cells come out. Snapshots and saves of the version before then fail instead of mixing. */
  readonly version: number;
  /** Checks the options of a map. */
  options(r: DataReader): O;
  /**
   * Called once per map. Chunks are dropped and made again at any time and in any order, on every machine, so the
   * cells must depend on nothing but the seed, the options, the tile sets and the place.
   */
  create(map: {
    readonly seed: number;
    readonly options: O;
    tileset(layer: string): TileSet;
  }): ChunkCells;
}

/** Names that maps use. */
export type TilemapGenerators = Readonly<Record<string, TilemapGenerator<unknown>>>;

/** A layer of a generated map. */
export interface EndlessLayer extends LayerProps {
  /** The cells as the generator makes them, checked. Another array each time. */
  make(cx: number, cy: number): Uint32Array;
  /** Says what the cells are, because they cannot be compared themselves. */
  readonly hash: number;
}

const generatorOf = (generators: TilemapGenerators, name: string) =>
  Object.hasOwn(generators, name) ? generators[name] : undefined;

/** Fails with the place in the file if the generator or its options are wrong. */
export function checkGenerator(
  r: DataReader,
  { generator, options }: GeneratedMap,
  generators: TilemapGenerators,
): void {
  const found = generatorOf(generators, generator);
  if (!found) {
    const known = Object.keys(generators).join(", ") || "none";
    return r
      .at("generator")
      .fail(`tilemapPlugin was given no generator "${generator}"; its generators: ${known}`);
  }
  found.options(options);
}

/** The layers of a map whose generator is known. */
export function endlessLayers(
  map: GeneratedMap,
  tilesets: readonly TileSet[],
  generators: TilemapGenerators,
  file: string,
): readonly EndlessLayer[] {
  const { seed, options, layers } = map;
  const generator = generatorOf(generators, map.generator) as TilemapGenerator<unknown>;
  const cellsOf = generator.create({
    seed,
    options: generator.options(options),
    tileset(name) {
      const tileset = tilesets[layers.findIndex((l) => l.name === name)];
      if (!tileset) throw new Error(`[tilemap] "${file}" has no layer "${name}"`);
      return tileset;
    },
  });
  // A layer may be made from the tiles of another one.
  const all = hashString(
    canonicalJson({
      generator: map.generator,
      version: generator.version,
      seed,
      options: options.value,
      layers,
    }) + tilesets.map((t) => serializeTileSet(t.def)).join(""),
  );
  return layers.map((layer, i) => ({
    ...layer,
    hash: hashString(layer.name, all),
    make(cx, cy) {
      const cells = cellsOf(layer.name, cx, cy);
      if (!cells) return new Uint32Array(CHUNK_CELLS);
      const at = `generator "${map.generator}": chunk (${cx}, ${cy}) of layer "${layer.name}"`;
      if (cells.length !== CHUNK_CELLS) {
        throw new Error(`[tilemap] ${at} has ${cells.length} cells instead of ${CHUNK_CELLS}`);
      }
      checkTiles(cells, new Set([EMPTY]), tilesets[i] as TileSet, layer, at);
      return cells.slice();
    },
  }));
}

/** Every tile must exist, or the first frame or collision that meets it would fail in the middle of a game. */
export function checkTiles(
  cells: Uint32Array,
  known: Set<number>,
  tileset: TileSet,
  layer: LayerProps,
  where: string,
): void {
  for (const cell of cells) {
    if (known.has(cell)) continue;
    known.add(cell);
    if (tileset.has(cell)) continue;
    throw new Error(
      `[tilemap] ${where} uses a tile that "${layer.tileset}" does not have: ${formatCell(cell)}`,
    );
  }
}
