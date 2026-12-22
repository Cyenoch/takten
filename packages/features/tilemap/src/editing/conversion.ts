import { DataReader } from "@takten/assets";
import { CommandError, defineCommand, type Draft } from "@takten/commands";
import { hashString, type Rect } from "@takten/math";
import { Schema } from "effect";

import { EMPTY } from "../cell";
import {
  checkGenerator,
  endlessLayers,
  type EndlessLayer,
  type TilemapGenerators,
} from "../generated";
import { canonicalJson } from "../json";
import {
  CHUNK_SIZE,
  createLayer,
  isCell,
  readGeneratedMap,
  serializeTilemap,
  withChunks,
  writeTilemap,
  type Tilemap,
} from "../map";
import { createTileSet } from "../tileset";
import type { TileSetDef } from "../tilesetDef";

type MapSource = Pick<Draft, "data" | "assetsDir" | "registry">;

export interface GeneratedMapPreview {
  readonly file: string;
  readonly generator: string;
  readonly version: number;
  readonly seed: number;
  readonly options: unknown;
  readonly crop: Rect;
  readonly map: Tilemap;
  readonly dependency: string;
  readonly review: string;
}

// Limits apply to the complete preview, including hidden layers and partially covered chunks.
const MAX_CELLS = 4096;
const MAX_CHUNKS = 256;

function checkedBounds(crop: Rect, count: number) {
  const { x, y, width, height } = crop;
  const right = x + width - 1;
  const bottom = y + height - 1;
  if (!isCell(x, y) || !isCell(right, bottom) || width < 1 || height < 1) {
    throw new Error("select a finite crop within the map's cell coordinates");
  }
  const leftChunk = Math.floor(x / CHUNK_SIZE);
  const topChunk = Math.floor(y / CHUNK_SIZE);
  const rightChunk = Math.floor(right / CHUNK_SIZE);
  const bottomChunk = Math.floor(bottom / CHUNK_SIZE);
  const chunks = (rightChunk - leftChunk + 1) * (bottomChunk - topChunk + 1);
  if (width * height * count > MAX_CELLS || chunks * count > MAX_CHUNKS) {
    throw new Error(
      `crop across ${count} layers exceeds ${MAX_CELLS} cells or ${MAX_CHUNKS} chunks`,
    );
  }
  return { leftChunk, topChunk, rightChunk, bottomChunk };
}

function* clippedChunks(layer: EndlessLayer, crop: Rect, bounds: ReturnType<typeof checkedBounds>) {
  for (let cy = bounds.topChunk; cy <= bounds.bottomChunk; cy++) {
    for (let cx = bounds.leftChunk; cx <= bounds.rightChunk; cx++) {
      const cells = layer.make(cx, cy);
      for (let i = 0; i < cells.length; i++) {
        const x = cx * CHUNK_SIZE + (i % CHUNK_SIZE);
        const y = cy * CHUNK_SIZE + Math.floor(i / CHUNK_SIZE);
        if (x < crop.x || x >= crop.x + crop.width || y < crop.y || y >= crop.y + crop.height) {
          cells[i] = EMPTY;
        }
      }
      yield [cx, cy, cells] as const;
    }
  }
}

export function generatedMapEditing(generators: TilemapGenerators) {
  function previewGeneratedMap(
    { data, assetsDir, registry }: MapSource,
    file: string,
    crop: Rect,
  ): GeneratedMapPreview {
    try {
      const reader = new DataReader(data.get(file), file);
      const source = readGeneratedMap(reader);
      const bounds = checkedBounds(crop, source.layers.length);
      checkGenerator(reader, source, generators);
      const { generator, seed, options } = source;
      const version = generators[generator]!.version;
      const sets = source.layers.map(({ tileset }) => {
        const path = assetsDir ? `${assetsDir}/${tileset}` : tileset;
        const def = data.get(path);
        if (!def) throw new Error(`missing tile set ${path}`);
        return createTileSet(def as unknown as TileSetDef, path, registry.nameLists);
      });
      const layers = endlessLayers(source, sets, generators, file);
      const map = {
        layers: layers.map((layer, i) =>
          withChunks(
            createLayer(layer.name, layer.tileset, source.layers[i]),
            clippedChunks(layer, crop, bounds),
          ),
        ),
      };
      // Runtime hashes cover generator version, options, seed, layer properties and all tile sets.
      const dependency = layers.map(({ hash }) => hash.toString(16)).join("-");
      const target = hashString(canonicalJson({ file, crop, dependency }));
      const review = `${target.toString(16)}-${hashString(serializeTilemap(map)).toString(16)}`;
      return {
        file,
        generator,
        version,
        seed,
        options: options.value,
        crop,
        map,
        dependency,
        review,
      };
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `tilemap.convert: ${file}: ${reason}`,
      });
    }
  }

  const convert = defineCommand(
    "tilemap.convert",
    "Replaces a generated map with the reviewed finite crop of every layer at the same path.",
    Schema.Struct({
      file: Schema.String,
      crop: Schema.Struct({ x: Schema.Int, y: Schema.Int, width: Schema.Int, height: Schema.Int }),
      review: Schema.String.annotate({ description: "Identity returned by previewGeneratedMap" }),
      confirmFinite: Schema.Literal(true),
    }),
    (draft, { file, crop, review }) => {
      const preview = previewGeneratedMap(draft, file, crop);
      if (preview.review !== review) {
        throw new CommandError({
          code: "INVALID_INPUT",
          message: `tilemap.convert: ${file}: stale preview, review the crop again`,
        });
      }
      draft.replaceData(file, {
        layers: writeTilemap(preview.map).layers.map((layer) => ({ ...layer })),
      });
    },
    { kinds: [".tilemap.json", ".tileset.json"] },
  );
  return { previewGeneratedMap, convert };
}
