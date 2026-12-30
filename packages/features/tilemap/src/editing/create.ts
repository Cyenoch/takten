import {
  builtinCommands,
  CommandError,
  defineCommand,
  freeName,
  locate,
  setFields,
  type CommandContext,
  type DataObject,
  type DataRoot,
  type Draft,
} from "@takten/commands";
import { Effect, Schema } from "effect";

import type { TilemapDef } from "../map";
import type { TileSetDef } from "../tilesetDef";
import { generatedMapOf, tilemapOf, requireNativeMap } from "./kinds";
import { mapPathOf } from "./layers";

/** Entity ids have only letters, digits, hyphens and underscores. */
export const layerEntityId = (name: string): string =>
  name.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "layer";

function entityCreateCommand() {
  const found = builtinCommands.find((command) => command.name === "entity.create");
  if (!found) throw new Error("[tilemap] built-in entity.create command is missing");
  return found;
}

/** Attaches a display entity for a tile map layer in `scene` against the current draft state. */
function attachLayerEntity(
  draft: Draft,
  scene: string,
  like: string | undefined,
  fields: { readonly map: string; readonly index: number },
  name: string,
): void {
  const doc = draft.document(scene);
  const resolved = draft.resolve(scene);
  const likeEntity = like === undefined ? null : (resolved.entities.get(like) ?? null);
  const old = likeEntity?.components.TileLayer;
  if (likeEntity && old && !old.map) {
    setFields(draft, scene, likeEntity.id, "TileLayer", fields);
    return;
  }
  const entity = freeName(
    layerEntityId(name),
    (id) =>
      resolved.entities.has(id) || resolved.instances.has(id) || locate(doc, id)?.kind === "own",
  );
  const parent = likeEntity?.parent ?? resolved.root;
  const components = {
    TileLayer: { ...old, ...fields },
    ...(likeEntity?.components.Transform2D && { Transform2D: likeEntity.components.Transform2D }),
  };
  entityCreateCommand().apply(draft, {
    file: scene,
    entity,
    preset: "tilemap/layer",
    components,
    ...(parent !== null && { parent }),
  });
}

/** Atomically creates a new square tile set file if it does not already exist. */
export const createTilesetCommand = defineCommand(
  "tilemap.createTileset",
  "Creates a new square tile set file if it does not already exist.",
  Schema.Struct({
    file: Schema.String.annotate({
      description: "Tile set file, e.g. assets/maps/tiles.tileset.json",
    }),
    texture: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Image path relative to the assets folder",
    }),
    width: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })).annotate({
      description: "Tile width in pixels",
    }),
    height: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 })).annotate({
      description: "Tile height in pixels",
    }),
    columns: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: "Number of columns in the source image",
    }),
    rows: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({
      description: "Number of rows in the source image",
    }),
  }),
  (draft, { file, texture, width, height, columns, rows }) => {
    if (draft.kindOf(file)?.suffix !== ".tileset.json") {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `tilemap.createTileset: ${file} is not a tile set`,
      });
    }
    if (draft.data.has(file)) {
      throw new CommandError({ code: "TARGET_EXISTS", message: `${file} already exists` });
    }
    const def: TileSetDef = {
      grid: { shape: "square", width, height },
      sources: { 1: { texture, columns, rows } },
    };
    draft.replaceData(file, def as unknown as DataRoot);
  },
  { kinds: [".tileset.json"] },
);

/** What a command needs that writes a map and places the entity that shows it. */
const mapInScene = (command: string) => ({
  kinds: [".tilemap.json"],
  check({ registry }: CommandContext): void {
    if (!registry.get("TileLayer") || !registry.preset("tilemap/layer")) {
      throw new Error(
        `[tilemap] ${command} needs @takten/tilemap/authoring (TileLayer and the preset "tilemap/layer") in \`registry\``,
      );
    }
  },
});

/** Atomically creates a new tile map file and attaches its display entity in the target scene. */
export const createMapCommand = defineCommand(
  "tilemap.createMap",
  "Creates a new tile map file and adds or updates a display entity for its first layer in the target scene.",
  Schema.Struct({
    file: Schema.String.annotate({
      description: "Tile map file, e.g. assets/maps/cave.tilemap.json",
    }),
    tileset: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Tile set asset path, e.g. maps/tiles.tileset.json",
    }),
    scene: Schema.String.annotate({
      description: "Scene or prefab document file that receives the display entity",
    }),
    layer: Schema.String.check(Schema.isMinLength(1))
      .annotate({ default: "ground", description: "Name of the first layer" })
      .pipe(Schema.withDecodingDefaultKey(Effect.succeed("ground"))),
    like: Schema.optionalKey(
      Schema.String.annotate({
        description: "Entity id in `scene` to reuse (if empty) or copy Transform2D/parent from",
      }),
    ),
  }),
  (draft, { file, tileset, scene, layer, like }) => {
    if (draft.kindOf(file)?.suffix !== ".tilemap.json") {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `tilemap.createMap: ${file} is not a tile map`,
      });
    }
    if (draft.data.has(file)) {
      throw new CommandError({ code: "TARGET_EXISTS", message: `${file} already exists` });
    }
    const mapPath = mapPathOf(file, draft.assetsDir);
    if (mapPath === null) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `tilemap.createMap: ${file} is outside assets`,
      });
    }
    const document: TilemapDef = { layers: [{ name: layer, tileset }] };
    draft.replaceData(file, document as unknown as DataRoot);
    attachLayerEntity(draft, scene, like, { map: mapPath, index: 0 }, layer);
  },
  mapInScene("tilemap.createMap"),
);

/** Atomically appends a new layer to a tile map and creates its display entity in the target scene. */
export const addTileLayerCommand = defineCommand(
  "tilemap.addLayer",
  "Appends a layer to a tile map and adds a display entity for it in the target scene.",
  Schema.Struct({
    file: Schema.String.annotate({
      description: "Tile map file, e.g. assets/maps/cave.tilemap.json",
    }),
    name: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Name of the new layer",
    }),
    tileset: Schema.String.check(Schema.isMinLength(1)).annotate({
      description: "Tile set asset path for the new layer",
    }),
    scene: Schema.String.annotate({
      description: "Scene or prefab document file that receives the display entity",
    }),
    like: Schema.optionalKey(
      Schema.String.annotate({
        description: "Entity id in `scene` to copy Transform2D/parent/TileLayer settings from",
      }),
    ),
  }),
  (draft, { file, name, tileset, scene, like }) => {
    const data = draft.dataFile(file);
    requireNativeMap(file, data, 0);
    const generated = generatedMapOf(data, file);
    if (generated) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `tilemap.addLayer: ${file} cannot add layers: its cells come from "${generated.generator}"`,
      });
    }
    const map = tilemapOf(data, file);
    if (map.layers.some((layer) => layer.name === name)) {
      throw new CommandError({
        code: "ID_TAKEN",
        message: `${file} already has a layer "${name}"`,
      });
    }
    const mapPath = mapPathOf(file, draft.assetsDir);
    if (mapPath === null) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `tilemap.addLayer: ${file} is outside assets`,
      });
    }
    const root = data as DataObject;
    const layers = root.layers as readonly DataObject[];
    const index = layers.length;
    draft.replaceData(file, { ...root, layers: [...layers, { name, tileset }] });
    attachLayerEntity(draft, scene, like, { map: mapPath, index }, name);
  },
  mapInScene("tilemap.addLayer"),
);
