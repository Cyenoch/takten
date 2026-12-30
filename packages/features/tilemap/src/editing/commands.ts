import {
  CommandError,
  defineCommand,
  type CommandCall,
  type DataObject,
  type DataSet,
  type Draft,
} from "@takten/commands";
import { Effect, Schema } from "effect";

import { EMPTY, formatCell } from "../cell";
import { cellsIn, type CellChange } from "../edit";
import {
  boxOf,
  chunkX,
  chunkY,
  isCell,
  unionBox,
  withChanges,
  writeChunk,
  type TilemapLayer,
} from "../map";
import { formatCells, parseRow } from "../rows";
import { applyRules } from "../rules";
import { hasTile, TileSet } from "../tileset";
import type { TileSetDef } from "../tilesetDef";
import { cellKey, type MapRevision } from "../import/revision";
import { generatedMapOf, tilemapOf, requireNativeMap } from "./kinds";

/**
 * Sets cells of one layer; one of the commands of `tilemapKind`. A stroke sends all of its cells each time, so a
 * drag is one undo step.
 */
function painting<Name extends "tilemap.paint" | "tilemap.override">(command: Name) {
  const override = command === "tilemap.override";
  return defineCommand(
    command,
    override
      ? "Overrides imported cells, retaining the original values for reimport."
      : "Sets or erases tiles in one layer of a tile map.",
    Schema.Struct({
      file: Schema.String.annotate({ description: "Tile map, e.g. maps/cave.tilemap.json" }),
      layer: Schema.String.annotate({ description: "Name of the layer" }),
      rows: Schema.Array(
        Schema.Struct({
          x: Schema.Int.annotate({ description: "Column of the first cell" }),
          y: Schema.Int,
          tiles: Schema.String.annotate({
            description:
              'Cells to the right, as in map files: "12*1:4,2 . 1:0,0x" is 12 times column 4, row 2 of source 1, an erased cell and a tile flipped along x',
          }),
        }),
      ).check(Schema.isMinLength(1)),
    }),
    (draft, { file, layer: name, rows }) => {
      const fail = (message: string): never => {
        throw new CommandError({ code: "INVALID_INPUT", message: command + ": " + message });
      };
      const data = draft.dataFile(file);
      if (!override) requireNativeMap(file, data, name);
      const generated = generatedMapOf(data, file);
      if (generated) {
        fail(`${file} cannot be painted on: its cells come from "${generated.generator}"`);
      }
      const map = tilemapOf(data, file);
      const index = map.layers.findIndex((l) => l.name === name);
      const layer = map.layers[index];
      if (!layer) {
        const known = map.layers.map((l) => l.name).join(", ");
        return fail(`${file} has no layer "${name}"; it has ${known}`);
      }
      const tileset = draft.data.get(tilesetFileOf(draft.data, file, layer.tileset)) as unknown as
        TileSetDef | undefined;
      const changes: CellChange[] = [];
      for (const { x, y, tiles } of rows) {
        const cells: number[] = [];
        try {
          parseRow(tiles, cells, 0, 0x10000);
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
        cells.forEach((after, i) => {
          if (!isCell(x + i, y)) fail(`(${x + i}, ${y}) is not a cell`);
          if (tileset && after !== EMPTY && !hasTile(tileset, after)) {
            fail(`${layer.tileset} has no tile ${formatCell(after)}`);
          }
          changes.push({ x: x + i, y, before: layer.get(x + i, y), after });
        });
      }

      if (override) {
        const revision = (data as unknown as { imported?: MapRevision }).imported;
        if (!revision) return fail(file + " has no external source; use tilemap.paint");
        const id = revision.ids[index]!;
        const cells = new Map(revision.overrides.map((c) => [cellKey(c.id, c.x, c.y), c]));
        const final = new Map(changes.map((change) => [cellKey(id, change.x, change.y), change]));
        for (const [key, { x, y, after, before }] of final) {
          const base = cells.get(key)?.base ?? formatCell(before);
          const value = formatCell(after);
          if (base === value) cells.delete(key);
          else cells.set(key, { id, x, y, base, value });
        }
        const overrides = [...cells.values()].sort((a, b) =>
          a.id < b.id ? -1 : a.id > b.id ? 1 : a.y - b.y || a.x - b.x,
        );
        draft.setData(file, ["imported", "overrides"], overrides);
      }
      writeChanges(draft, file, index, layer, changes);
    },
    // A map whose tile set is not a file of the project is painted without the check for tiles.
    { kinds: [".tilemap.json"] },
  );
}
export const paintTiles = painting("tilemap.paint");
export const overrideTiles = painting("tilemap.override");

/** Rewrites the chunks that changed, and keeps the rest of the file as it is. */
function writeChanges(
  draft: Pick<Draft, "dataFile" | "replaceData">,
  file: string,
  index: number,
  layer: TilemapLayer,
  changes: readonly CellChange[],
): void {
  const painted = withChanges(layer, changes);
  const root = draft.dataFile(file) as DataObject;
  const layers = root.layers as readonly DataObject[];
  const before = layers[index] as DataObject;
  const chunks: Record<string, DataObject[string]> = { ...(before.chunks as DataObject) };
  for (const key of new Set([...layer.chunks.keys(), ...painted.chunks.keys()])) {
    const cells = painted.chunks.get(key);
    if (cells === layer.chunks.get(key)) continue;
    const id = `${chunkX(key)},${chunkY(key)}`;
    if (cells) chunks[id] = writeChunk(cells);
    else delete chunks[id];
  }
  draft.replaceData(file, {
    ...root,
    layers: layers.map((old, i) => (i === index ? { ...before, chunks } : old)),
  });
}

/** Makes a layer from what is painted on another one. Reads tile sets, so it is one of `tilemapCommands`. */
export const applyMapRules = defineCommand(
  "tilemap.applyRules",
  "Makes one layer of a tile map from what is painted on another one, with the rules of its tile set.",
  Schema.Struct({
    file: Schema.String.annotate({ description: "Tile map, e.g. maps/cave.tilemap.json" }),
    layer: Schema.String.annotate({
      description: "Name of the layer that is made. What was on it is replaced",
    }),
    from: Schema.String.annotate({ description: "Name of the painted layer" }),
    rules: Schema.String.annotate({ description: "Name of the rules in the tile set of `layer`" }),
    seed: Schema.Int.annotate({ default: 0 }).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(0)),
    ),
    level: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
      .annotate({
        default: 0,
        description: "Where several rules put a tile into a cell: 0 is the one behind the others",
      })
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
    bounds: Schema.optionalKey(
      Schema.Struct({
        x: Schema.Int,
        y: Schema.Int,
        width: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
        height: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
      }).annotate({
        description: "Cells of the painted layer, beyond which rules see their `outside`",
      }),
    ),
  }),
  (draft, { file, layer: name, from: painted, ...paint }) => {
    const fail = (message: string): never => {
      throw new CommandError({ code: "INVALID_INPUT", message: `tilemap.applyRules: ${message}` });
    };
    const data = draft.dataFile(file);
    requireNativeMap(file, data, name);
    const generated = generatedMapOf(data, file);
    if (generated) {
      fail(`${file} cannot be painted on: its cells come from "${generated.generator}"`);
    }
    const map = tilemapOf(data, file);
    const layerOf = (layerName: string) => {
      const layer = map.layers.find((l) => l.name === layerName);
      const known = map.layers.map((l) => l.name).join(", ");
      if (!layer) return fail(`${file} has no layer "${layerName}"; it has ${known}`);
      const tilesetFile = tilesetFileOf(draft.data, file, layer.tileset);
      const def = draft.data.get(tilesetFile);
      if (!def) return fail(`there is no tile set ${tilesetFile}`);
      return { layer, tileset: tilesForRules(def as unknown as TileSetDef, fail) };
    };
    if (name === painted) fail("a layer cannot be made from itself");
    const target = layerOf(name);
    const source = layerOf(painted);
    const box = unionBox(boxOf(source.layer.chunks), boxOf(target.layer.chunks));
    if (!box) return;
    let changes: readonly CellChange[] = [];
    try {
      changes = applyRules(target.layer, cellsIn(box), {
        ...paint,
        tileset: target.tileset,
        from: { get: source.layer.get, tileset: source.tileset },
      });
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
    for (const { after } of changes) {
      if (after !== EMPTY && !target.tileset.has(after)) {
        fail(`${target.layer.tileset} has no tile ${formatCell(after)}`);
      }
    }
    writeChanges(draft, file, map.layers.indexOf(target.layer), target.layer, changes);
  },
  { kinds: [".tilemap.json", ".tileset.json"] },
);

/** Without the masks, whose names only the project knows. Rules look at the data of tiles. */
const tilesForRules = (def: TileSetDef, fail: (message: string) => never): TileSet =>
  new TileSet({ ...def, collision: {}, occlusion: {}, areas: {} }, fail);

/**
 * The file of a map's tile set. Maps name it from the assets folder, files are named from the project: that is one of
 * the folders above the map.
 */
function tilesetFileOf(data: DataSet, mapFile: string, tileset: string): string {
  const folders = mapFile.split("/").slice(0, -1);
  return (
    folders
      .map((_, i) => [...folders.slice(0, i + 1), tileset].join("/"))
      .find((f) => data.has(f)) ?? tileset
  );
}

/** The command that makes changes to a layer, e.g. those of a stroke. Null for none. */
export function paintCommand(
  file: string,
  layer: string,
  changes: readonly CellChange[],
  override = false,
): CommandCall | null {
  if (changes.length === 0) return null;
  const rows: { x: number; y: number; cells: number[] }[] = [];
  for (const { x, y, after } of [...changes].sort((a, b) => a.y - b.y || a.x - b.x)) {
    const last = rows.at(-1);
    if (last && last.y === y && last.x + last.cells.length === x) last.cells.push(after);
    else rows.push({ x, y, cells: [after] });
  }
  return {
    name: override ? overrideTiles.name : paintTiles.name,
    input: {
      file,
      layer,
      rows: rows.map(({ x, y, cells }) => ({ x, y, tiles: formatCells(cells) })),
    },
  };
}
