import { expect, test } from "bun:test";
import {
  CommandError,
  EditSession,
  parseData,
  projectCommands,
  type DataRoot,
} from "@takten/commands";
import { ComponentRegistry, parseDocument, type SourceDocument } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";

import {
  authoring as tilemapAuthoring,
  createTilesetCommand,
  paintTiles,
  tilemapCommands,
  tilemapKind,
  tilesetKind,
} from "../authoring";
import type { TilemapDef, TileSetDef } from "../index";

const me = "user:a";
const COUNTRY_SCENE = "scenes/country.scene";
const CRYPT_SCENE = "scenes/crypt.scene";
const COUNTRY_MAP = "assets/country.tilemap.json";
const SET_FILE = "assets/country.tileset.json";

const TILESET: TileSetDef = {
  grid: { shape: "square", width: 16, height: 16 },
  sources: { 1: { texture: "country.png", columns: 4, rows: 4 } },
};

const COUNTRY_MAP_DEF: TilemapDef = {
  layers: [{ name: "ground", tileset: "country.tileset.json" }],
};

function makeSession(extraDocs: Readonly<Record<string, object>> = {}) {
  const registry = new ComponentRegistry({
    names: { layer: ["ground", "actors"], physics: ["wall"] },
  }).use(transform, tilemapAuthoring);
  const docs: Record<string, object> = {
    [COUNTRY_SCENE]: {
      entities: {
        ground: { TileLayer: { map: "country.tilemap.json" }, Transform2D: {} },
      },
    },
    [CRYPT_SCENE]: {
      entities: {
        ground: { TileLayer: { map: "crypt.tilemap.json" }, Transform2D: {} },
      },
    },
    ...extraDocs,
  };
  const documents = new Map<string, SourceDocument>(
    Object.entries(docs).map(([file, doc]) => [
      file,
      parseDocument(JSON.stringify(doc), file, registry),
    ]),
  );
  const data = new Map<string, DataRoot>([
    [COUNTRY_MAP, parseData(tilemapKind, JSON.stringify(COUNTRY_MAP_DEF), COUNTRY_MAP)],
    [SET_FILE, parseData(tilesetKind, JSON.stringify(TILESET), SET_FILE)],
  ]);
  const kinds = [tilemapKind, tilesetKind];
  return new EditSession({
    registry,
    documents,
    data,
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds, commands: tilemapCommands }),
    assetsDir: "assets",
  });
}

test("tilemap.createTileset creates a tileset atomically, rejects duplicates, and supports undo/redo", () => {
  const session = makeSession();
  const file = "assets/maps/cavern.tileset.json";
  session.run(
    "tilemap.createTileset",
    { file, texture: "cavern.png", width: 16, height: 16, columns: 8, rows: 4 },
    me,
  );
  expect(session.data.has(file)).toBe(true);

  expect(() =>
    session.run(
      "tilemap.createTileset",
      { file, texture: "cavern.png", width: 16, height: 16, columns: 8, rows: 4 },
      me,
    ),
  ).toThrow(CommandError);

  session.undo(me);
  expect(session.data.has(file)).toBe(false);
  session.redo(me);
  expect(session.data.has(file)).toBe(true);
});

test("tilemap.createMap targets the specified scene, allocates distinct entities, and rolls back if scene is missing", () => {
  const session = makeSession();
  session.run(
    "tilemap.createMap",
    {
      file: "assets/maps/first.tilemap.json",
      tileset: "country.tileset.json",
      scene: COUNTRY_SCENE,
    },
    me,
  );
  session.run(
    "tilemap.createMap",
    {
      file: "assets/maps/second.tilemap.json",
      tileset: "country.tileset.json",
      scene: COUNTRY_SCENE,
    },
    me,
  );

  const country = session.resolve(COUNTRY_SCENE);
  const crypt = session.resolve(CRYPT_SCENE);
  expect(country.entities.get("ground-2")?.components.TileLayer?.map).toBe(
    "maps/first.tilemap.json",
  );
  expect(country.entities.get("ground-3")?.components.TileLayer?.map).toBe(
    "maps/second.tilemap.json",
  );
  expect([...crypt.entities.keys()]).toEqual(["ground"]);

  // Missing scene fails explicitly naming the scene and creates no dangling map file.
  expect(() =>
    session.run(
      "tilemap.createMap",
      {
        file: "assets/maps/orphan.tilemap.json",
        tileset: "country.tileset.json",
        scene: "scenes/gone.scene",
      },
      me,
    ),
  ).toThrow("scenes/gone.scene");
  expect(session.data.has("assets/maps/orphan.tilemap.json")).toBe(false);

  // Undo/redo reverts and restores in exact order.
  session.undo(me);
  expect(session.data.has("assets/maps/second.tilemap.json")).toBe(false);
  expect(session.resolve(COUNTRY_SCENE).entities.has("ground-3")).toBe(false);
  session.redo(me);
  expect(session.data.has("assets/maps/second.tilemap.json")).toBe(true);
  expect(session.resolve(COUNTRY_SCENE).entities.has("ground-3")).toBe(true);
});

test("tilemap.addLayer appends layers with distinct indices in the target scene and rejects duplicates or missing scenes", () => {
  const session = makeSession();
  session.run(
    "tilemap.addLayer",
    {
      file: COUNTRY_MAP,
      name: "decor",
      tileset: "country.tileset.json",
      scene: COUNTRY_SCENE,
      like: "ground",
    },
    me,
  );
  session.run(
    "tilemap.addLayer",
    {
      file: COUNTRY_MAP,
      name: "ceiling",
      tileset: "country.tileset.json",
      scene: COUNTRY_SCENE,
      like: "ground",
    },
    me,
  );

  const map = session.data.get(COUNTRY_MAP) as unknown as TilemapDef;
  expect(map.layers.map((layer) => layer.name)).toEqual(["ground", "decor", "ceiling"]);
  expect(session.resolve(COUNTRY_SCENE).entities.get("decor")?.components.TileLayer?.index).toBe(1);
  expect(session.resolve(COUNTRY_SCENE).entities.get("ceiling")?.components.TileLayer?.index).toBe(
    2,
  );
  expect([...session.resolve(CRYPT_SCENE).entities.keys()]).toEqual(["ground"]);

  // Duplicate layer name rejected atomically.
  expect(() =>
    session.run(
      "tilemap.addLayer",
      {
        file: COUNTRY_MAP,
        name: "decor",
        tileset: "country.tileset.json",
        scene: COUNTRY_SCENE,
      },
      me,
    ),
  ).toThrow(CommandError);

  // Missing scene rolls back cleanly without appending a layer.
  expect(() =>
    session.run(
      "tilemap.addLayer",
      {
        file: COUNTRY_MAP,
        name: "sky",
        tileset: "country.tileset.json",
        scene: "scenes/gone.scene",
      },
      me,
    ),
  ).toThrow("scenes/gone.scene");
  expect((session.data.get(COUNTRY_MAP) as unknown as TilemapDef).layers).toHaveLength(3);
});

test("formats only bring commands that need nothing else; the project lists the others and gets them checked", () => {
  const names = (sources: Parameters<typeof projectCommands>[0]) =>
    projectCommands(sources).map(({ name }) => name);
  const empty = new ComponentRegistry();
  expect(names({ registry: empty, dataKinds: [tilesetKind] })).toEqual(["tilemap.createTileset"]);
  expect(names({ registry: empty, dataKinds: [tilemapKind] })).toEqual([
    "tilemap.paint",
    "tilemap.moveLayer",
    "tilemap.deleteLayer",
    "tilemap.override",
    "tilemap.detach",
  ]);

  // Listed by the project itself, a command of a format needs that format as well.
  expect(() => projectCommands({ registry: empty, commands: [createTilesetCommand] })).toThrow(
    'tilemap.createTileset needs the formats ".tileset.json" in `dataKinds`; missing: ".tileset.json"',
  );
  expect(() =>
    projectCommands({ registry: empty, dataKinds: [tilesetKind], commands: [paintTiles] }),
  ).toThrow(
    'tilemap.paint needs the formats ".tilemap.json" in `dataKinds`; missing: ".tilemap.json"',
  );

  const scenes = new ComponentRegistry({ names: { layer: ["ground"] } }).use(
    transform,
    tilemapAuthoring,
  );
  expect(() =>
    projectCommands({
      registry: empty,
      dataKinds: [tilemapKind, tilesetKind],
      commands: tilemapCommands,
    }),
  ).toThrow(/tilemap\.createMap needs @takten\/tilemap\/authoring/);
  expect(() =>
    projectCommands({ registry: scenes, dataKinds: [tilesetKind], commands: tilemapCommands }),
  ).toThrow(
    'tilemap.createMap needs the formats ".tilemap.json" in `dataKinds`; missing: ".tilemap.json"',
  );
  expect(() =>
    projectCommands({ registry: scenes, dataKinds: [tilemapKind], commands: tilemapCommands }),
  ).toThrow(
    'tilemap.applyRules needs the formats ".tilemap.json", ".tileset.json" in `dataKinds`; missing: ".tileset.json"',
  );
  expect(
    names({ registry: scenes, dataKinds: [tilesetKind, tilemapKind], commands: tilemapCommands }),
  ).toEqual([
    "tilemap.createTileset",
    "tilemap.paint",
    "tilemap.moveLayer",
    "tilemap.deleteLayer",
    "tilemap.override",
    "tilemap.detach",
    "tilemap.createMap",
    "tilemap.addLayer",
    "tilemap.applyRules",
  ]);
});
