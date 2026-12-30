import { DataError, DataReader } from "@takten/assets";
import { CommandError, type DataKind, type DataRoot } from "@takten/commands";
import { DocumentError, jsonPointer } from "@takten/scene";

import { readRevision } from "../import/revision";
import { canonicalJson } from "../json";
import {
  isGenerated,
  readChunk,
  readGeneratedMap,
  readLayers,
  readTilemap,
  writeChunk,
  writeGeneratedMap,
  writeLayers,
  type GeneratedMap,
  type Tilemap,
} from "../map";
import { renameInTileSet } from "../names";
import { readTileSet } from "../readTileset";
import type { TileSetDef } from "../tilesetDef";

/** Cells of canonical rows. Edits keep the rows of every chunk they do not touch, so these are read once. */
const cellsOfRows = new WeakMap<object, Uint32Array>();

/** The rows as they are if they are canonical already. */
function canonicalRows(r: DataReader): readonly string[] | undefined {
  const rows = r.value as readonly string[];
  if (cellsOfRows.has(rows)) return rows;
  const cells = readChunk(r);
  if (!cells) return undefined;
  const canonical = writeChunk(cells);
  const same = rows.length === canonical.length && rows.every((row, i) => row === canonical[i]);
  const kept = same ? rows : canonical;
  cellsOfRows.set(kept, cells);
  return kept;
}

/** The map in a data file of an `EditSession`, for painting and for `Tilemaps.replaceMap`. */
export const tilemapOf = (data: DataRoot, file = "the map"): Tilemap =>
  readTilemap(new DataReader(data, `"${file}"`), (r) => {
    const rows = canonicalRows(r);
    return rows && cellsOfRows.get(rows);
  });

/** The same for a map whose cells come from a generator, which cannot be painted on; undefined for others. */
export function generatedMapOf(data: DataRoot, file = "the map"): GeneratedMap | undefined {
  const map = new DataReader(data, `"${file}"`);
  return isGenerated(map) ? readGeneratedMap(map) : undefined;
}

function kind(
  suffix: string,
  read: (r: DataReader) => object,
  assets: DataKind["assets"] & {},
  renameName?: DataKind["renameName"],
): DataKind {
  return {
    suffix,
    normalize(raw, file) {
      try {
        return read(new DataReader(raw, `"${file}"`)) as DataRoot;
      } catch (error) {
        if (!(error instanceof DataError)) throw error;
        const path = jsonPointer(error.path.map(String));
        throw new DocumentError({ issues: [{ file, path, message: error.reason }] });
      }
    },
    serialize: canonicalJson,
    assets,
    ...(renameName && { renameName }),
  };
}

/** Resolve before mutation so even no-op and structurally invalid layer edits identify the owner. */
export function requireNativeMap(file: string, data: DataRoot, layer: string | number) {
  const map = data as unknown as import("../map").TilemapDef;
  if (!map.imported) return;
  const index = typeof layer === "number" ? layer : map.layers.findIndex((l) => l.name === layer);
  const at = map.layers[index] ? index : 0;
  const message =
    file +
    ' layer "' +
    map.layers[at]!.name +
    '" was imported from ' +
    map.imported.source +
    ". Use tilemap.detach for an editable copy or tilemap.override for local cells.";
  throw new CommandError({
    code: "NOT_ALLOWED",
    message,
    issues: [{ file, path: "/layers/" + at, message }],
  });
}

/** Makes map files editable: list it in the `dataKinds` of the project. */
export const tilemapKind = kind(
  ".tilemap.json",
  (r) =>
    isGenerated(r)
      ? writeGeneratedMap(readGeneratedMap(r))
      : {
          ...writeLayers(readLayers(r, canonicalRows)),
          ...(r.has("imported") && { imported: readRevision(r) }),
        },
  // Not `findAssets`, which would look at every row.
  (data) =>
    (data as unknown as Pick<Tilemap, "layers">).layers.map(({ tileset }, i) => ({
      path: ["layers", String(i), "tileset"],
      asset: tileset,
    })),
);

/** Makes tile sets editable: list it in the `dataKinds` of the project. */
export const tilesetKind = kind(
  ".tileset.json",
  readTileSet,
  (data) =>
    Object.entries((data as unknown as TileSetDef).sources).flatMap(
      ([id, { texture = "", normal = "" }]) => [
        { path: ["sources", id, "texture"], asset: texture },
        { path: ["sources", id, "normal"], asset: normal },
      ],
    ),
  (data, names, from, to) =>
    renameInTileSet(data as unknown as TileSetDef, names, from, to) as unknown as DataRoot,
);
