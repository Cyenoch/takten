import { DataError, DataReader, type DataPath } from "@takten/assets";
import { WHITE } from "@takten/math";

import { MAX_ATLAS_CELLS, packCell } from "../cell";
import type { GridDef } from "../grid";
import {
  CHUNK_CELLS,
  chunkKeyOf,
  chunkX,
  chunkY,
  indexInChunk,
  isCell,
  parseTilemap,
  withChunks,
  type TilemapLayer,
} from "../map";
import { parseTileSet, readGrid, readTileSet, serializeTileSet } from "../readTileset";
import { nextSourceOf, withSources } from "../tileset";
import type {
  RuleSetDef,
  SourceDef,
  TerrainSetDef,
  TileDef,
  TileSetDef,
  TileSetImport,
  TileValue,
} from "../tilesetDef";
import { mergeMap, readRevision } from "./revision";
import { hasEdits, keepEdits, ownership, sourceFingerprint } from "./keep";
import type { ImportedMap, ImportIssue, ImportOptions, ImportResult } from "./types";

export type Mutable<T> = { -readonly [K in keyof T]: T[K] };

/** Physics layer of imported colliders that do not name one. */
export const SOLID = "solid";

/** One tile set document in the making. All maps with the same grid share it, so their atlases get one id each. */
export class TileSetBuilder {
  readonly sources: Record<string, SourceDef> = {};
  readonly collision: Record<string, object> = {};
  readonly terrains: Record<string, TerrainSetDef> = {};
  readonly rules: Record<string, RuleSetDef> = {};
  private readonly data: Record<string, TileValue> = {};
  private readonly ids = new Map<string, number>();
  /** Sources whose physics layer `SOLID` comes from the import, whoever sets the other ones. */
  private readonly markers = new Set<number>();
  private readonly localTextures = new Set<number>();
  /** Sources of the last import by name. */
  private readonly before = new Map<string, { readonly id: number; readonly texture: string }[]>();
  /** Higher than every number that was ever given out: somebody's own map may still have one of a source that is gone. */
  private nextNumber: number;

  constructor(
    readonly path: string,
    readonly grid: GridDef,
    private readonly issues: IssueList,
    private readonly previous: TileSetDef | undefined,
  ) {
    this.nextNumber = previous ? nextSourceOf(previous) : 1;
    for (const [key, { name = key, texture = "" }] of Object.entries(previous?.sources ?? {})) {
      const id = Number(key);
      this.before.set(name, [...(this.before.get(name) ?? []), { id, texture }]);
    }
  }

  /**
   * Adds a source the first time `key` is asked for. One with a name that was there before keeps its number, because
   * maps, patterns and edits refer to it. If several had the name, the image decides.
   */
  source(key: string, name: string, make: () => Omit<SourceDef, "name">): number {
    let id = this.ids.get(key);
    if (id === undefined) {
      const source = { name, ...make() };
      const before = this.before.get(name) ?? [];
      const free = before.filter((b) => !this.sources[b.id]);
      const same = free.find((b) => b.texture === (source.texture ?? ""));
      id = (same ?? (before.length === 1 ? free[0] : undefined))?.id ?? this.nextNumber++;
      this.ids.set(key, id);
      this.sources[id] = source;
    }
    return id;
  }

  /** The same for invisible tiles that stand for values. */
  markerSource(key: string, name: string, make: () => Omit<SourceDef, "name">): number {
    const id = this.source(key, name, make);
    this.markers.add(id);
    this.localTextures.add(id);
    return id;
  }

  localTexture(id: number) {
    this.localTextures.add(id);
  }

  previousSource(name: string) {
    const entry = this.before.get(name)?.[0];
    return entry && this.previous?.sources[entry.id];
  }

  /** The texture that a source without an image of its own was given. */
  textureBefore(name: string): string {
    return this.previousSource(name)?.texture ?? "";
  }

  /** Declares a custom data layer with the default value of its type. False, and an issue, if the types differ. */
  declare(name: string, value: TileValue, where: string): boolean {
    const known = this.data[name];
    if (known === undefined) {
      this.data[name] = typeof value === "number" ? 0 : typeof value === "string" ? "" : false;
      return true;
    }
    if (typeof known === typeof value) return true;
    this.issues.add(
      where,
      `property "${name}" is a ${typeof value} here and a ${typeof known} on other tiles; it was left out`,
    );
    return false;
  }

  text(format: TileSetImport["format"], owners: readonly string[], lost: IssueList): string {
    const owned = ownership[format];
    const { grid, sources, collision, terrains, rules, data, previous } = this;
    const imported = withSources(
      { grid, sources: {}, nextSource: this.nextNumber, collision, terrains, rules, data },
      sources,
    );
    const solidOf = (id: number) => (this.markers.has(id) ? SOLID : undefined);
    const revision = {
      format,
      sources: owners,
      markers: [...this.markers],
      localTextures: [...this.localTextures],
    };
    const result = previous
      ? keepEdits(imported, previous, owned, solidOf, lost)
      : readTileSet(new DataReader(imported, this.path));
    const baseline = sourceFingerprint(result, revision);
    if (
      previous &&
      sourceFingerprint(previous, previous.imported ?? revision) !==
        (previous.imported?.baseline ?? baseline)
    )
      lost.add(
        this.path,
        "source-owned atlas data differs from the accepted import. Keep a native copy before replacing it.",
      );
    return serializeTileSet({ ...result, imported: { ...revision, baseline } });
  }
}

export class IssueList {
  private readonly counts = new Map<string, Mutable<ImportIssue>>();

  add(where: string, message: string): void {
    const key = `${where}\n${message}`;
    const known = this.counts.get(key);
    if (known) known.count++;
    else this.counts.set(key, { where, message, count: 1 });
  }

  get all(): readonly ImportIssue[] {
    return [...this.counts.values()];
  }
}

/** The highest number that a tile of an atlas can have. */
export const MAX_TILE = MAX_ATLAS_CELLS * MAX_ATLAS_CELLS - 1;

const MAX_CELLS = 2048 * 2048;
const MAX_LAYERS = 256;

/** The cells and layers that one map may have. Files are not to be trusted: ask it before making anything of a declared size. */
export class CellBudget {
  private claimed = 0;
  private chunks = 0;
  private layers = 0;

  constructor(
    private readonly max = MAX_CELLS,
    private readonly maxLayers = MAX_LAYERS,
  ) {}

  claimLayer(r: DataReader): void {
    if (++this.layers <= this.maxLayers) return;
    r.fail(
      `the map has more than ${this.maxLayers} layers; if the file is fine, raise \`maxLayers\``,
    );
  }

  /** For a size that the file declares at `r`. */
  claim(r: DataReader, cells: number): void {
    this.claimed += cells;
    this.check(r, this.claimed);
  }

  /** Before making a chunk, which has all its cells even if the file has one tile there. */
  claimChunk(r: DataReader): void {
    this.check(r, ++this.chunks * CHUNK_CELLS);
  }

  private check(r: DataReader, cells: number): void {
    if (cells <= this.max) return;
    r.fail(
      `the map needs room for ${cells} cells, and the limit is ${this.max}; if the file is fine, raise \`maxCells\``,
    );
  }
}

/** A list of `count` whole numbers from 0 to `max`, without an object for each. */
export function readIntegers(r: DataReader, count: number, max: number): Uint32Array {
  const { value } = r;
  if (!Array.isArray(value)) return r.fail("expected a list");
  if (value.length !== count) {
    r.fail(`expected ${count} entries (width x height), got ${value.length}`);
  }
  const out = new Uint32Array(count);
  for (let i = 0; i < count; i++) {
    const v: unknown = value[i];
    const isValid = typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= max;
    out[i] = isValid ? v : r.item(i).integer(0, max);
  }
  return out;
}

const NOWHERE: DataPath = [];

/**
 * Visits a list without keeping a reader for every entry. An entry that fails is visited once more to get an error that
 * names its place, so `visit` has to read before it changes anything.
 */
export function visitList(r: DataReader, visit: (entry: DataReader) => void): void {
  const { value } = r;
  if (!Array.isArray(value)) return r.fail("expected a list");
  for (let i = 0; i < value.length; i++) {
    try {
      visit(new DataReader(value[i], "", NOWHERE));
    } catch (error) {
      if (error instanceof DataError) visit(r.item(i));
      throw error;
    }
  }
}

/** Numbers by cell, 0 at first, in chunks like those of a layer. */
export class ChunkedCells {
  private readonly chunks = new Map<number, Uint32Array>();

  /** `r` is what the cells come from, for errors. */
  constructor(
    private readonly budget: CellBudget,
    private readonly r: DataReader,
  ) {}

  get(x: number, y: number): number {
    return this.chunks.get(chunkKeyOf(x, y))?.[indexInChunk(x, y)] ?? 0;
  }

  set(x: number, y: number, value: number): void {
    if (!isCell(x, y)) this.r.fail(`(${x}, ${y}) is not a cell`);
    const key = chunkKeyOf(x, y);
    let chunk = this.chunks.get(key);
    if (!chunk) {
      this.budget.claimChunk(this.r);
      chunk = new Uint32Array(CHUNK_CELLS);
      this.chunks.set(key, chunk);
    }
    chunk[indexInChunk(x, y)] = value;
  }

  get isEmpty(): boolean {
    return this.chunks.size === 0;
  }

  /** The layer with these cells. Do not change them afterwards. */
  into(layer: TilemapLayer): TilemapLayer {
    const chunks = [...this.chunks];
    return withChunks(
      layer,
      chunks.map(([key, cells]) => [chunkX(key), chunkY(key), cells] as const),
    );
  }
}

const gridKey = (grid: GridDef): string =>
  JSON.stringify(readGrid(new DataReader(grid, "the grid")));

const TILESET_END = /(\.tileset)?\.json$/;
/** What `ImportOutput.freePath` puts before it. */
const GRID_SUFFIX = /-[a-z]+-[\d.]+x[\d.]+(-2)*$/;

/** Collects the documents of one import. */
export class ImportOutput {
  readonly issues = new IssueList();
  readonly conversions = new IssueList();
  private readonly sources = new Set<string>();
  private readonly lost = new IssueList();
  readonly maps: ImportedMap[] = [];
  /** By grid. */
  private readonly tilesets = new Map<string, TileSetBuilder>();
  /** Of earlier imports, the one at the given path first. */
  private readonly before: readonly { readonly path: string; readonly def: TileSetDef }[];
  private readonly documents: Record<string, string> = {};

  constructor(
    private readonly options: ImportOptions & { readonly tileset: string },
    private readonly format: TileSetImport["format"],
  ) {
    const { tileset, previous = {} } = options;
    const end = TILESET_END.exec(tileset)?.[0];
    if (end === undefined) {
      throw new Error(`[tilemap] \`tileset\` is "${tileset}", which does not end in .json`);
    }
    const withoutEnd = (path: string) => path.slice(0, path.length - end.length);
    const isOwn = (path: string) =>
      path === tileset ||
      (path.endsWith(end) && withoutEnd(path).replace(GRID_SUFFIX, "") === withoutEnd(tileset));
    this.before = Object.keys(previous)
      .filter(isOwn)
      .sort((a, b) => a.length - b.length)
      .map((path) => ({ path, def: parseTileSet(previous[path] as string, path) }));
  }

  /** One for each map. */
  budget(): CellBudget {
    return new CellBudget(this.options.maxCells, this.options.maxLayers);
  }

  /** Resolve each source once. A packed frame uses its original pixels directly. */
  sourceImage(file: string, image: string, where: string): string {
    const path = resolvePath(file, image);
    const texture = this.options.texture?.(path) ?? path;
    if (!/\.(ase|aseprite)$/i.test(texture)) return texture;
    if (!this.options.bakeAtlas) {
      this.issues.add(where, `Aseprite image "${texture}" requires bakeAtlas or an exported PNG`);
      return texture;
    }
    this.conversions.add(path, "single-frame Aseprite atlas decoded as RGBA");
    return texture;
  }

  /** Register only the final texture, combining decoding and color keying in one pass. */
  texture(image: string, colorKey?: string): string {
    if (!this.options.bakeAtlas || (!colorKey && !/\.(ase|aseprite)$/i.test(image))) return image;
    return this.options.bakeAtlas({ images: [image], ...(colorKey && { colorKey }) });
  }

  /** The tile set for a grid: the one it had before, or a new one. */
  tilesetFor(grid: GridDef): TileSetBuilder {
    const key = gridKey(grid);
    let builder = this.tilesets.get(key);
    if (!builder) {
      const known = this.before.find(({ def }) => gridKey(def.grid) === key);
      builder = new TileSetBuilder(
        known?.path ?? this.freePath(grid),
        grid,
        this.issues,
        known?.def,
      );
      this.tilesets.set(key, builder);
    }
    return builder;
  }

  /** The given path for the very first grid, next to it with the cell size in its name for others. */
  private freePath({ shape, width, height }: GridDef): string {
    const { tileset } = this.options;
    const taken = [...this.before, ...this.tilesets.values()].map(({ path }) => path);
    if (taken.length === 0) return tileset;
    let path = tileset.replace(TILESET_END, `-${shape}-${width}x${height}$&`);
    // Grids of one size can still differ in their offset.
    while (taken.includes(path)) path = path.replace(TILESET_END, "-2$&");
    return path;
  }

  /** `given` has the names in the file of layers that may have had to be numbered, by the name they have now. */
  addMap(
    map: ImportedMap,
    layers: readonly TilemapLayer[],
    source: string,
    ids: readonly string[],
    given: ReadonlyMap<string, string> = new Map(),
  ): void {
    this.sources.add(source);
    if (map.path !== undefined) {
      const ambiguous = new Set<string>();
      const names = [...given.values()];
      for (const [i, layer] of layers.entries()) {
        const name = given.get(layer.name);
        if (name && names.indexOf(name) !== names.lastIndexOf(name) && ids[i]?.startsWith("name:"))
          ambiguous.add(ids[i]);
      }
      this.documents[map.path] = mergeMap(
        map.path,
        source,
        ids,
        this.keepOrder(map.path, layers, given, ids),
        this.options.previous?.[map.path],
        this.lost,
        ambiguous,
        (path) => {
          const set = [...this.tilesets.values()].find((set) => set.path === path)!;
          return { grid: set.grid, sources: set.sources };
        },
      );
    }
    const known = new Set<string>();
    for (const object of map.objects) {
      if (known.has(object.id))
        throw new Error(source + ": " + map.name + " duplicate object " + object.id);
      known.add(object.id);
    }
    this.maps.push(map);
  }

  /** What is in front of what can only be said in the editor. */
  private keepOrder(
    path: string,
    layers: readonly TilemapLayer[],
    given: ReadonlyMap<string, string>,
    ids: readonly string[],
  ): readonly TilemapLayer[] {
    const text = this.options.previous?.[path];
    const before = text === undefined ? [] : parseTilemap(text, path).layers;
    if (text !== undefined) {
      const r = new DataReader(JSON.parse(text), path);
      if (r.has("imported")) {
        const previous = readRevision(r);
        if (previous.ids.every((id) => !id.startsWith("name:"))) {
          for (const [i, layer] of before.entries()) {
            if ((layer.zIndex || layer.ySort) && !ids.includes(previous.ids[i]!))
              this.lost.add(
                path + ' layer "' + layer.name + '"',
                "its source identity is gone, and with it its zIndex and ySort",
              );
          }
          return layers.map((layer, i) => {
            const { zIndex, ySort } = before[previous.ids.indexOf(ids[i]!)] ?? layer;
            return { ...layer, zIndex, ySort };
          });
        }
      }
    }
    const ordered = before.filter(({ zIndex, ySort }) => zIndex !== 0 || ySort);
    for (const { name } of ordered) {
      if (layers.some((l) => l.name === name)) continue;
      this.lost.add(`${path} layer "${name}"`, "it is gone, and with it its zIndex and ySort");
    }
    for (const name of new Set(given.values())) {
      const own = layers.filter((l) => given.get(l.name) === name);
      const old = own.filter((l) => before.some((b) => b.name === l.name));
      if (!old.some((l) => ordered.some((o) => o.name === l.name))) continue;
      // One more of them would have had this name.
      const next = freeName(name, layers);
      if (old.length === own.length && !before.some((b) => b.name === next)) continue;
      this.lost.add(
        `${path} layer "${name}"`,
        "several have or had this name, so it is not clear which one its zIndex and ySort belong to; give them different names",
      );
    }
    return layers.map((layer) => {
      const { zIndex, ySort } = before.find((b) => b.name === layer.name) ?? layer;
      return { ...layer, zIndex, ySort };
    });
  }

  done(): ImportResult {
    const used = new Set([...this.tilesets.values()].map(({ path }) => path));
    for (const { path, def } of this.before) {
      // Only sources that stand for values have no image and colliders of the import.
      const solidOf = (id: number) => (def.sources[id]?.texture ? undefined : SOLID);
      if (used.has(path) || !hasEdits(def, ownership[this.format], solidOf)) continue;
      this.lost.add(
        path,
        "no map uses this tile set any more; delete the file if what was set in it is not needed",
      );
    }
    const tilesets = [...this.tilesets.values()].map(
      (t) => [t.path, t.text(this.format, [...this.sources], this.lost)] as const,
    );
    const differences = [...this.issues.all, ...this.lost.all];
    const conversions = this.conversions.all;
    return {
      coverage: {
        version: 1,
        status: differences.length ? "blocked" : conversions.length ? "converted" : "exact",
        sources: [...this.sources],
        conversions,
        differences,
      },
      documents: { ...Object.fromEntries(tilesets), ...this.documents },
      maps: this.maps,
      issues: this.issues.all,
      lost: this.lost.all,
    };
  }
}

/** White with an opacity from 0 to 1. */
export const withOpacity = (opacity: number): number => WHITE - 255 + Math.round(255 * opacity);

/** A layer name that is still free: layers of a map document have different ones. */
export function freeName(name: string, layers: readonly { readonly name: string }[]): string {
  let free = name;
  for (let n = 2; layers.some((l) => l.name === free); n++) free = `${name} ${n}`;
  return free;
}

/** The tile with this number, counted row by row. */
export const tileCell = (
  source: number,
  columns: number,
  tile: number,
  transform = 0,
  alternative = 0,
): number =>
  packCell({
    source,
    column: tile % columns,
    row: Math.floor(tile / columns),
    transform,
    alternative,
  });

/** Every tile of an atlas needs an offset of its own when its pictures do not sit in the middle of the cell. */
export function withOffset(
  tiles: Readonly<Record<string, TileDef>>,
  columns: number,
  count: number,
  offset: readonly [number, number],
): Readonly<Record<string, TileDef>> {
  if (offset[0] === 0 && offset[1] === 0) return tiles;
  return Object.fromEntries(
    Array.from({ length: count }, (_, i) => {
      const key = `${i % columns},${Math.floor(i / columns)}`;
      return [key, { ...tiles[key], offset }];
    }),
  );
}

/** `file` as seen from the directory of `from`. */
export function resolvePath(from: string, file: string): string {
  const parts = from.split("/").slice(0, -1);
  for (const part of file.replaceAll("\\", "/").split("/")) {
    if (part === ".." && parts.length > 0 && parts[parts.length - 1] !== "..") parts.pop();
    else if (part !== "." && part !== "") parts.push(part);
  }
  return parts.join("/");
}

export const baseName = (path: string): string =>
  (path.split("/").pop() as string).replace(/\.[^.]*$/, "");

export const changeSuffix = (path: string, suffix: string): string =>
  path.replace(/\.[^./]*$/, "") + suffix;
