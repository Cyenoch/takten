import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { EditSession, parseData, projectCommands, type DataRoot } from "@takten/commands";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Effect } from "effect";
import { meshNavigation, Navigation, navigationPlugin } from "@takten/navigation";
import {
  ComponentRegistry,
  parseDocument,
  serializeDocument,
  type SourceDocument,
} from "@takten/scene";
import { transformPlugin } from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";

import { authoring as tilemapAuthoring, tilemapKind, tilesetKind } from "../authoring";
import {
  spawnTilemap,
  tilemapNavigationPlugin,
  tilemapPlugin,
  Tilemaps,
  TileNavigation,
  type TileSetDef,
} from "../index";
import { inspectLayerDelete, movedIndex, remapImportedLayers, tilemapOf } from "./index";

const me = "user:a";
const MAP_PATH = "maps/cave.tilemap.json";
const MAP_FILE = `assets/${MAP_PATH}`;
const OTHER_PATH = "maps/other.tilemap.json";
const OTHER_FILE = `assets/${OTHER_PATH}`;
const SET_PATH = "maps/cave.tileset.json";
const SET_FILE = `assets/${SET_PATH}`;
const SCENE = "scenes/room.scene";
const PREFAB = "prefabs/prop.prefab";

const TILESET: TileSetDef = {
  grid: { shape: "square", width: 16, height: 16 },
  areas: {
    mud: { area: 2, cost: 3 },
    water: { area: 3, cost: 5 },
  },
  sources: {
    1: {
      columns: 4,
      rows: 1,
      tiles: {
        "0,0": { area: "mud" },
        "1,0": { area: "water" },
        "2,0": {},
      },
    },
  },
};

const CAVE = {
  layers: [
    { name: "floor", tileset: SET_PATH, chunks: { "0,0": ["1:0,0"] } },
    { name: "decor", tileset: SET_PATH, chunks: { "0,0": ["1:1,0"] } },
    { name: "walls", tileset: SET_PATH, chunks: { "0,0": ["1:2,0"] } },
  ],
};

const OTHER = {
  layers: [
    { name: "bg", tileset: SET_PATH, chunks: { "0,0": ["1:0,0"] } },
    { name: "fg", tileset: SET_PATH, chunks: { "0,0": ["1:1,0"] } },
  ],
};

function makeRegistry(): ComponentRegistry {
  return new ComponentRegistry({
    names: { layer: ["ground", "actors"], physics: ["wall"] },
  }).use(transform, tilemapAuthoring);
}

function makeSession(
  docs: Readonly<Record<string, object>>,
  extraData: Readonly<Record<string, object>> = {},
) {
  const registry = makeRegistry();
  const documents = new Map<string, SourceDocument>(
    Object.entries(docs).map(([file, doc]) => [
      file,
      parseDocument(JSON.stringify(doc), file, registry),
    ]),
  );
  const data = new Map<string, DataRoot>([
    [MAP_FILE, parseData(tilemapKind, JSON.stringify(CAVE), MAP_FILE)],
    [OTHER_FILE, parseData(tilemapKind, JSON.stringify(OTHER), OTHER_FILE)],
    [SET_FILE, parseData(tilesetKind, JSON.stringify(TILESET), SET_FILE)],
    ...Object.entries(extraData).map(
      ([file, raw]) => [file, parseData(tilemapKind, JSON.stringify(raw), file)] as const,
    ),
  ]);
  const session = new EditSession({
    registry,
    documents,
    data,
    kinds: [tilemapKind, tilesetKind],
    commands: projectCommands({ registry, dataKinds: [tilemapKind, tilesetKind] }),
    assetsDir: "assets",
  });
  const serializeAll = () => ({
    documents: Object.fromEntries(
      [...session.documents].map(([file, doc]) => [file, serializeDocument(doc, file, registry)]),
    ),
    data: Object.fromEntries(
      [...session.data].map(([file, root]) => [
        file,
        (file.endsWith(".tilemap.json") ? tilemapKind : tilesetKind).serialize(root),
      ]),
    ),
  });
  return { session, registry, serializeAll };
}

const imported = (ids: number[]) => ({
  layers: ids.map((id) => CAVE.layers[id - 1]),
  imported: { ids: ids.map((id) => "id:" + id), baseline: 1, source: "cave.tmj", overrides: [] },
});
test("undoing detach resolves the original layer ID after reorder and refuses a deleted layer", () => {
  const { session } = makeSession(
    { [SCENE]: { entities: { floor: { Transform2D: {}, TileLayer: { map: MAP_PATH } } } } },
    { [MAP_FILE]: imported([1, 2]) },
  );
  const to = "assets/saved.tilemap.json";
  session.run(
    "tilemap.detach",
    { file: MAP_FILE, to, references: [{ file: SCENE, entity: "floor" }] },
    me,
  );
  const reload = (ids: number[]) =>
    session.run("document.write", { file: MAP_FILE, document: imported(ids) }, "file:maps");
  reload([2, 1]);
  session.undo(me);
  const ref = () => session.resolve(SCENE).entities.get("floor")!.components.TileLayer!;
  expect(ref().map).toBe(MAP_PATH);
  expect(ref().index).toBe(1);
  session.redo(me);
  expect(ref().map).toBe("saved.tilemap.json");
  expect(ref().index ?? 0).toBe(0);
  reload([2]);
  expect(() => session.undo(me)).toThrow(/id:1/);
  expect(ref().map).toBe("saved.tilemap.json");
});

test("detach undo follows inherited layer IDs across reimports and rejects missing overrides atomically", () => {
  const { session, registry, serializeAll } = makeSession(
    {
      [PREFAB]: {
        root: "body",
        entities: { body: { Transform2D: {}, TileLayer: { map: MAP_PATH } } },
      },
      "prefabs/derived.prefab": {
        base: "prefabs/prop",
        overrides: { body: { TileLayer: { index: 1 } } },
      },
      [SCENE]: {
        entities: {
          plain: { prefab: "prefabs/prop" },
          second: { prefab: "prefabs/prop", overrides: { body: { TileLayer: { index: 1 } } } },
          derived: { prefab: "prefabs/derived" },
          unrelated: {
            prefab: "prefabs/prop",
            overrides: { body: { TileLayer: { map: OTHER_PATH } } },
          },
          direct: { Transform2D: {}, TileLayer: { map: MAP_PATH } },
        },
      },
    },
    { [MAP_FILE]: imported([1, 2]) },
  );
  const indices = () =>
    ["plain/body", "second/body", "derived/body", "unrelated/body", "direct"].map(
      (id) => session.resolve(SCENE).entities.get(id)!.components.TileLayer!.index ?? 0,
    );
  const reload = (from: number[], to: number[]) => {
    const documents = remapImportedLayers(
      session.documents,
      registry,
      new Map([
        [MAP_PATH, { before: imported(from).imported.ids, after: imported(to).imported.ids }],
      ]),
    );
    for (const [file, document] of documents)
      if (document !== session.documents.get(file))
        session.run("document.write", { file, document }, "file:maps");
    session.run("document.write", { file: MAP_FILE, document: imported(to) }, "file:maps");
  };
  session.run(
    "tilemap.detach",
    {
      file: MAP_FILE,
      to: "assets/saved.tilemap.json",
      references: [{ file: PREFAB, entity: "body" }],
    },
    me,
  );
  reload([1, 2], [2, 1]);
  expect(indices()).toEqual([0, 1, 1, 0, 1]);
  session.undo(me);
  expect(indices()).toEqual([1, 0, 0, 0, 1]);
  session.redo(me);
  expect(indices()).toEqual([0, 1, 1, 0, 1]);
  reload([2, 1], [1]);
  const before = serializeAll();
  expect(() => session.undo(me)).toThrow(/id:2/);
  expect(serializeAll()).toEqual(before);
});

test("overlapping rows record one final override from the original source", () => {
  const map = {
    ...CAVE,
    imported: { ids: ["a", "b", "c"], baseline: 1, source: "cave.tmj", overrides: [] },
  };
  const { session } = makeSession({ [SCENE]: { entities: {} } }, { [MAP_FILE]: map });
  const override = (...tiles: string[]) =>
    session.run(
      "tilemap.override",
      { file: MAP_FILE, layer: "floor", rows: tiles.map((tiles) => ({ x: 0, y: 0, tiles })) },
      me,
    );
  override("1:1,0");
  override("1:0,0", ".");
  expect(session.data.get(MAP_FILE)).toMatchObject({
    imported: { overrides: [{ id: "a", x: 0, y: 0, base: "1:0,0", value: "." }] },
  });
  expect(tilemapOf(session.data.get(MAP_FILE)!).layers[0]!.get(0, 0)).toBe(0);
});

test("movedIndex maps every position cleanly for forward and backward moves", () => {
  expect([0, 1, 2, 3].map((i) => movedIndex(i, 0, 2))).toEqual([2, 0, 1, 3]);
  expect([0, 1, 2, 3].map((i) => movedIndex(i, 3, 1))).toEqual([0, 2, 3, 1]);
  expect([0, 1, 2, 3].map((i) => movedIndex(i, 1, 1))).toEqual([0, 1, 2, 3]);
});

test("reordering layers updates map, scenes, prefabs and overrides, leaves other maps alone, and undoes byte for byte", async () => {
  const prefab = {
    root: "prop",
    entities: {
      prop: { Transform2D: {} },
      fromCave: {
        parent: "prop",
        Transform2D: {},
        TileLayer: { map: MAP_PATH, index: 0 },
      },
      fromOther: {
        parent: "prop",
        Transform2D: {},
        TileLayer: { map: OTHER_PATH, index: 0 },
      },
    },
  };
  const scene = {
    entities: {
      floor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0 } },
      decor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1 } },
      walls: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 2 } },
      otherFg: { Transform2D: {}, TileLayer: { map: OTHER_PATH, index: 1 } },
      // Inherits index 0 on MAP_PATH (no override).
      plainInst: { prefab: "prefabs/prop" },
      // Overrides index to 1 on MAP_PATH without repeating `map`.
      indexOverride: {
        prefab: "prefabs/prop",
        overrides: { fromCave: { TileLayer: { index: 1 } } },
      },
      // Overrides `map` on fromOther to MAP_PATH without overriding `index` (inherits 0).
      mapToCave: {
        prefab: "prefabs/prop",
        overrides: { fromOther: { TileLayer: { map: MAP_PATH } } },
      },
      // Overrides `map` on fromCave to OTHER_PATH without overriding `index` (must stay 0!).
      mapToOther: {
        prefab: "prefabs/prop",
        overrides: { fromCave: { TileLayer: { map: OTHER_PATH } } },
      },
    },
  };
  const { session, serializeAll } = makeSession({ [PREFAB]: prefab, [SCENE]: scene });
  const before = serializeAll();

  // Check overlapping cell (0,0) covering order before sorting: decor (index 1, area 3) covers floor (index 0, area 2).
  const areaAtOrigin = (mapData: DataRoot) =>
    runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp()
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(navigationPlugin({ backend: meshNavigation() }))
            .use(
              tilemapPlugin({
                names: { layer: ["ground"], physics: ["wall"] },
                files: { fetchText: () => Effect.succeed(JSON.stringify(TILESET)) },
              }),
            )
            .use(tilemapNavigationPlugin),
        );
        const tilemaps = app.get(Tilemaps);
        tilemaps.replaceTileSet(SET_PATH, TILESET);
        tilemaps.replaceMap(MAP_PATH, tilemapOf(mapData, MAP_FILE));
        yield* app.get(Assets).whenLoaded();
        const { layers } = spawnTilemap(app, { map: tilemaps.file(MAP_PATH) });
        // Layer 0 and layer 1 both have tiles at (0,0); layer 2 (walls) has no area so skip it for area comparison.
        app.world.add(layers[0]!, TileNavigation, { order: 0 });
        app.world.add(layers[1]!, TileNavigation, { order: 0 });
        app.step();
        return app.get(Navigation).areaAt(8, 8);
      }),
    );
  expect(await areaAtOrigin(session.data.get(MAP_FILE)!)).toBe(3);

  // Move layer 0 ("floor") to position 2 -> order becomes [decor (0), walls (1), floor (2)].
  // Now floor covers decor!
  session.run("tilemap.moveLayer", { file: MAP_FILE, from: 0, to: 2 }, me);

  expect(tilemapOf(session.data.get(MAP_FILE)!, MAP_FILE).layers.map((l) => l.name)).toEqual([
    "decor",
    "walls",
    "floor",
  ]);
  // Check other map file untouched byte for byte.
  expect(tilemapKind.serialize(session.data.get(OTHER_FILE)!)).toBe(before.data[OTHER_FILE]!);

  // Verify every resolved TileLayer.index across prefab and scene (0 is omitted as default).
  const indexOf = (resolved: ReturnType<typeof session.resolve>, id: string) =>
    resolved.entities.get(id)?.components["TileLayer"]?.["index"] ?? 0;
  const prefabResolved = session.resolve(PREFAB);
  expect(indexOf(prefabResolved, "fromCave")).toBe(2);
  expect(indexOf(prefabResolved, "fromOther")).toBe(0);

  const sceneResolved = session.resolve(SCENE);
  const idx = (id: string) => indexOf(sceneResolved, id);
  expect(idx("floor")).toBe(2);
  expect(idx("decor")).toBe(0);
  expect(idx("walls")).toBe(1);
  expect(idx("otherFg")).toBe(1);
  expect(idx("plainInst/fromCave")).toBe(2);
  expect(idx("plainInst/fromOther")).toBe(0);
  expect(idx("indexOverride/fromCave")).toBe(0);
  expect(idx("mapToCave/fromOther")).toBe(2);
  expect(idx("mapToOther/fromCave")).toBe(0);

  // Check covering order changed only by the new order: move "floor" from 2 to 1 so [decor (0), floor (1), walls (2)].
  session.run("tilemap.moveLayer", { file: MAP_FILE, from: 2, to: 1 }, me);
  expect(await areaAtOrigin(session.data.get(MAP_FILE)!)).toBe(2);

  // Undo both steps -> everything equals before byte for byte.
  session.undo(me);
  session.undo(me);
  expect(serializeAll()).toEqual(before);
});

test("deleting a layer removes scene and prefab entities showing it, shifts higher indices, and undoes byte for byte", () => {
  const prefab = {
    root: "prop",
    entities: {
      prop: { Transform2D: {} },
      decorP: { parent: "prop", Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1 } },
      wallsP: { parent: "prop", Transform2D: {}, TileLayer: { map: MAP_PATH, index: 2 } },
    },
  };
  const scene = {
    entities: {
      floor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0 } },
      decorA: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1 } },
      decorB: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1 } },
      walls: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 2 } },
      otherFg: { Transform2D: {}, TileLayer: { map: OTHER_PATH, index: 1 } },
      propInst: {
        prefab: "prefabs/prop",
        overrides: { decorP: { Transform2D: { x: 16 } } },
      },
    },
  };
  const { session, registry, serializeAll } = makeSession({ [PREFAB]: prefab, [SCENE]: scene });
  const before = serializeAll();

  const plan = inspectLayerDelete(session.documents, registry, MAP_PATH, 1);
  expect(plan.blockers).toEqual([]);
  expect(plan.uses.map(({ file, entity }) => `${file}:${entity}`)).toEqual([
    `${PREFAB}:decorP`,
    `${SCENE}:decorA`,
    `${SCENE}:decorB`,
    `${SCENE}:propInst/decorP`,
  ]);

  session.run("tilemap.deleteLayer", { file: MAP_FILE, index: 1 }, me);

  expect(tilemapOf(session.data.get(MAP_FILE)!, MAP_FILE).layers.map((l) => l.name)).toEqual([
    "floor",
    "walls",
  ]);
  const prefabAfter = session.resolve(PREFAB);
  expect(prefabAfter.entities.has("decorP")).toBe(false);
  expect(prefabAfter.entities.get("wallsP")?.components["TileLayer"]?.["index"]).toBe(1);

  const sceneAfter = session.resolve(SCENE);
  expect(sceneAfter.entities.has("decorA")).toBe(false);
  expect(sceneAfter.entities.has("decorB")).toBe(false);
  expect(sceneAfter.entities.has("propInst/decorP")).toBe(false);
  expect(sceneAfter.entities.get("floor")?.components["TileLayer"]?.["index"] ?? 0).toBe(0);
  expect(sceneAfter.entities.get("walls")?.components["TileLayer"]?.["index"] ?? 0).toBe(1);
  expect(sceneAfter.entities.get("propInst/wallsP")?.components["TileLayer"]?.["index"] ?? 0).toBe(
    1,
  );
  expect(sceneAfter.entities.get("otherFg")?.components["TileLayer"]?.["index"] ?? 0).toBe(1);
  expect(sceneAfter.diagnostics).toEqual([]);

  expect(session.history).toHaveLength(1);
  session.undo(me);
  expect(serializeAll()).toEqual(before);
});

test("deleting a layer is refused without changes when a showing entity has a child or another component", () => {
  const withChild = {
    entities: {
      floor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0 } },
      decor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1 } },
      spark: { parent: "decor", Transform2D: {} },
    },
  };
  {
    const { session, registry, serializeAll } = makeSession({ [SCENE]: withChild });
    const before = serializeAll();
    const plan = inspectLayerDelete(session.documents, registry, MAP_PATH, 1);
    expect(plan.blockers).toHaveLength(1);
    expect(plan.blockers[0]).toMatchObject({ file: SCENE, entity: "decor", children: ["spark"] });
    expect(() => session.run("tilemap.deleteLayer", { file: MAP_FILE, index: 1 }, me)).toThrow(
      /decor/,
    );
    expect(serializeAll()).toEqual(before);
  }

  const withComponent = {
    entities: {
      floor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0 } },
      decor: {
        Transform2D: {},
        TileLayer: { map: MAP_PATH, index: 1 },
        TileNavigation: { order: 1 },
      },
    },
  };
  {
    const { session, registry, serializeAll } = makeSession({ [SCENE]: withComponent });
    const before = serializeAll();
    const plan = inspectLayerDelete(session.documents, registry, MAP_PATH, 1);
    expect(plan.blockers).toHaveLength(1);
    expect(plan.blockers[0]).toMatchObject({
      file: SCENE,
      entity: "decor",
      otherComponents: ["TileNavigation"],
    });
    expect(() => session.run("tilemap.deleteLayer", { file: MAP_FILE, index: 1 }, me)).toThrow(
      /decor/,
    );
    expect(serializeAll()).toEqual(before);
  }

  // Prefab root entity showing the layer also blocks cleanly.
  const rootPrefab = {
    root: "decorRoot",
    entities: {
      decorRoot: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1 } },
    },
  };
  {
    const { session, registry, serializeAll } = makeSession({ [PREFAB]: rootPrefab });
    const before = serializeAll();
    const plan = inspectLayerDelete(session.documents, registry, MAP_PATH, 1);
    expect(plan.blockers).toHaveLength(1);
    expect(plan.blockers[0]).toMatchObject({
      file: PREFAB,
      entity: "decorRoot",
      isPrefabRoot: true,
    });
    expect(() => session.run("tilemap.deleteLayer", { file: MAP_FILE, index: 1 }, me)).toThrow(
      /decorRoot/,
    );
    expect(serializeAll()).toEqual(before);
  }

  // Deleting the last remaining layer is refused.
  const oneLayer = { layers: [{ name: "only", tileset: SET_PATH }] };
  {
    const oneFile = "assets/maps/one.tilemap.json";
    const { session, serializeAll } = makeSession({}, { [oneFile]: oneLayer });
    const before = serializeAll();
    expect(() => session.run("tilemap.deleteLayer", { file: oneFile, index: 0 }, me)).toThrow(
      /at least one layer/,
    );
    expect(serializeAll()).toEqual(before);
  }

  // Instance overriding a deleted prefab layer to show a different layer blocks deletion.
  {
    const prefab = {
      root: "prop",
      entities: {
        prop: { Transform2D: {} },
        decor: { parent: "prop", Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1 } },
      },
    };
    const scene = {
      entities: {
        inst: {
          prefab: "prefabs/prop",
          overrides: { decor: { TileLayer: { index: 0 } } },
        },
      },
    };
    const { session, serializeAll } = makeSession({ [PREFAB]: prefab, [SCENE]: scene });
    const before = serializeAll();
    expect(() => session.run("tilemap.deleteLayer", { file: MAP_FILE, index: 1 }, me)).toThrow(
      /inst\/decor/,
    );
    expect(serializeAll()).toEqual(before);
  }

  // Generated maps refuse both moveLayer and deleteLayer.
  {
    const genFile = "assets/maps/gen.tilemap.json";
    const generated = {
      generator: "caves",
      seed: 1,
      options: {},
      layers: [
        { name: "a", tileset: SET_PATH },
        { name: "b", tileset: SET_PATH },
      ],
    };
    const { session, serializeAll } = makeSession({}, { [genFile]: generated });
    const before = serializeAll();
    expect(() => session.run("tilemap.moveLayer", { file: genFile, from: 0, to: 1 }, me)).toThrow(
      /caves/,
    );
    expect(() => session.run("tilemap.deleteLayer", { file: genFile, index: 0 }, me)).toThrow(
      /caves/,
    );
    expect(serializeAll()).toEqual(before);
  }
});

test("deleting a layer shown only through a prefab instance override removes that entity without touching the prefab", () => {
  const prefab = {
    root: "prop",
    entities: {
      prop: { Transform2D: {} },
      layer: { parent: "prop", Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0 } },
    },
  };
  const scene = {
    entities: {
      inst: {
        prefab: "prefabs/prop",
        overrides: { layer: { TileLayer: { index: 1 } } },
      },
    },
  };
  const { session, serializeAll } = makeSession({ [PREFAB]: prefab, [SCENE]: scene });
  const before = serializeAll();

  session.run("tilemap.deleteLayer", { file: MAP_FILE, index: 1 }, me);
  expect(session.resolve(PREFAB).entities.has("layer")).toBe(true);
  expect(session.resolve(SCENE).entities.has("inst/layer")).toBe(false);
  expect(session.resolve(SCENE).diagnostics).toEqual([]);

  session.undo(me);
  expect(serializeAll()).toEqual(before);
});

test("reordering layers redistributes zIndex per parent and renderer layer, separating ties and leaving ySort alone", () => {
  const zOf = (resolved: ReturnType<EditSession["resolve"]>, id: string) =>
    resolved.entities.get(id)?.components["TileLayer"]?.["zIndex"] ?? 0;

  // 1. Different zIndex values, plus another parent, another renderer layer, and another map.
  {
    const scene = {
      entities: {
        // Explicit "ground" and omitted layer (default "ground") belong to the same group.
        floor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0, zIndex: 0 } },
        decor: {
          Transform2D: {},
          TileLayer: { map: MAP_PATH, index: 1, layer: "ground", zIndex: 5 },
        },
        walls: {
          Transform2D: {},
          TileLayer: { map: MAP_PATH, index: 2, layer: "ground", zIndex: 12 },
        },
        // Different renderer layer ("actors") stays in its own group.
        overlay: {
          Transform2D: {},
          TileLayer: { map: MAP_PATH, index: 0, layer: "actors", zIndex: 99 },
        },
        // Different parent stays in its own group.
        group: { Transform2D: {} },
        childA: {
          parent: "group",
          Transform2D: {},
          TileLayer: { map: MAP_PATH, index: 0, layer: "ground", zIndex: 30 },
        },
        childB: {
          parent: "group",
          Transform2D: {},
          TileLayer: { map: MAP_PATH, index: 2, layer: "ground", zIndex: 40 },
        },
        // Other map untouched.
        other: {
          Transform2D: {},
          TileLayer: { map: OTHER_PATH, index: 0, layer: "ground", zIndex: 3 },
        },
      },
    };
    const { session, serializeAll } = makeSession({ [SCENE]: scene });
    const before = serializeAll();

    // Move floor (0) to 2 -> [decor (0), walls (1), floor (2)].
    session.run("tilemap.moveLayer", { file: MAP_FILE, from: 0, to: 2 }, me);
    const resolved = session.resolve(SCENE);
    expect(zOf(resolved, "decor")).toBe(0);
    expect(zOf(resolved, "walls")).toBe(5);
    expect(zOf(resolved, "floor")).toBe(12);
    expect(zOf(resolved, "overlay")).toBe(99);
    // Under "group": childB (newIndex 1) < childA (newIndex 2), places [30, 40].
    expect(zOf(resolved, "childB")).toBe(30);
    expect(zOf(resolved, "childA")).toBe(40);
    expect(zOf(resolved, "other")).toBe(3);

    expect(session.history).toHaveLength(1);
    session.undo(me);
    expect(serializeAll()).toEqual(before);
  }

  // 2. Equal zIndex values: raises later layers by the minimum (+1), same-index entities keep their order.
  {
    const scene = {
      entities: {
        floorA: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0, zIndex: 4 } },
        floorB: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0, zIndex: 4 } },
        decor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1, zIndex: 4 } },
        walls: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 2, zIndex: 4 } },
      },
    };
    const { session, serializeAll } = makeSession({ [SCENE]: scene });
    const before = serializeAll();

    // Move floor (0) to 2 -> [decor (0), walls (1), floor (2)].
    session.run("tilemap.moveLayer", { file: MAP_FILE, from: 0, to: 2 }, me);
    const resolved = session.resolve(SCENE);
    expect(zOf(resolved, "decor")).toBe(4);
    expect(zOf(resolved, "walls")).toBe(5);
    expect(zOf(resolved, "floorA")).toBe(6);
    expect(zOf(resolved, "floorB")).toBe(6);

    session.undo(me);
    expect(serializeAll()).toEqual(before);
  }

  // 3. zIndex order opposite of the list: moving into matching order leaves zIndex values unchanged (not written).
  {
    const scene = {
      entities: {
        floor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 0, zIndex: 20 } },
        decor: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 1, zIndex: 10 } },
        walls: { Transform2D: {}, TileLayer: { map: MAP_PATH, index: 2, zIndex: 2 } },
      },
    };
    const { session, serializeAll } = makeSession({ [SCENE]: scene });
    const before = serializeAll();

    // Move floor (0) to 2 -> [decor (0), walls (1), floor (2)], places [2, 10, 20].
    session.run("tilemap.moveLayer", { file: MAP_FILE, from: 0, to: 2 }, me);
    const resolved = session.resolve(SCENE);
    expect(zOf(resolved, "decor")).toBe(2);
    expect(zOf(resolved, "walls")).toBe(10);
    expect(zOf(resolved, "floor")).toBe(20);

    session.undo(me);
    expect(serializeAll()).toEqual(before);
  }

  // 4. Layer with ySort: true is left alone (keeps its zIndex), while non-ySort layers reorder around it.
  {
    const ySortMapFile = "assets/maps/ysort.tilemap.json";
    const ySortMapPath = "maps/ysort.tilemap.json";
    const ySortMap = {
      layers: [
        { name: "floor", tileset: SET_PATH, chunks: { "0,0": ["1:0,0"] } },
        { name: "props", tileset: SET_PATH, ySort: true, chunks: { "0,0": ["1:1,0"] } },
        { name: "canopy", tileset: SET_PATH, chunks: { "0,0": ["1:2,0"] } },
      ],
    };
    const scene = {
      entities: {
        floor: { Transform2D: {}, TileLayer: { map: ySortMapPath, index: 0, zIndex: 0 } },
        props: { Transform2D: {}, TileLayer: { map: ySortMapPath, index: 1, zIndex: 10 } },
        canopy: { Transform2D: {}, TileLayer: { map: ySortMapPath, index: 2, zIndex: 20 } },
      },
    };
    const { session, serializeAll } = makeSession({ [SCENE]: scene }, { [ySortMapFile]: ySortMap });
    const before = serializeAll();

    // Move floor (0) to 2 -> [props (0, ySort), canopy (1), floor (2)].
    // Non-ySort places are [0, 20] -> canopy gets 0, floor gets 20; props stays at zIndex 10.
    session.run("tilemap.moveLayer", { file: ySortMapFile, from: 0, to: 2 }, me);
    const resolved = session.resolve(SCENE);
    expect(resolved.entities.get("props")?.components["TileLayer"]?.["index"] ?? 0).toBe(0);
    expect(zOf(resolved, "props")).toBe(10);
    expect(zOf(resolved, "canopy")).toBe(0);
    expect(zOf(resolved, "floor")).toBe(20);

    session.undo(me);
    expect(serializeAll()).toEqual(before);
  }

  // 5. Prefab updated first; plain instance gets no overrides, instance overriding zIndex gets only needed overrides.
  {
    const prefab = {
      root: "room",
      entities: {
        room: { Transform2D: {} },
        floor: {
          parent: "room",
          Transform2D: {},
          TileLayer: { map: MAP_PATH, index: 0, zIndex: 0 },
        },
        walls: {
          parent: "room",
          Transform2D: {},
          TileLayer: { map: MAP_PATH, index: 1, zIndex: 5 },
        },
      },
    };
    const scene = {
      entities: {
        plain: { prefab: "prefabs/prop" },
        raised: {
          prefab: "prefabs/prop",
          overrides: { walls: { TileLayer: { zIndex: 20 } } },
        },
        otherMap: {
          prefab: "prefabs/prop",
          overrides: { floor: { TileLayer: { map: OTHER_PATH } } },
        },
      },
    };
    const { session, serializeAll } = makeSession({ [PREFAB]: prefab, [SCENE]: scene });
    const before = serializeAll();

    // Move floor (0) to 1 -> [walls (0), floor (1), ...].
    session.run("tilemap.moveLayer", { file: MAP_FILE, from: 0, to: 1 }, me);

    const prefabResolved = session.resolve(PREFAB);
    expect(zOf(prefabResolved, "walls")).toBe(0);
    expect(zOf(prefabResolved, "floor")).toBe(5);

    const sceneResolved = session.resolve(SCENE);
    expect(zOf(sceneResolved, "plain/walls")).toBe(0);
    expect(zOf(sceneResolved, "plain/floor")).toBe(5);
    expect(zOf(sceneResolved, "raised/walls")).toBe(0);
    expect(zOf(sceneResolved, "raised/floor")).toBe(20);
    // otherMap/floor points to OTHER_PATH so its zIndex stays 0 (not shifted to 5 by prefab update).
    expect(zOf(sceneResolved, "otherMap/floor")).toBe(0);

    // Plain instance has zero overrides in the source scene document.
    const rawScene = session.documents.get(SCENE) as {
      entities: Record<string, { overrides?: Record<string, unknown> }>;
    };
    expect(rawScene.entities["plain"]?.overrides).toBeUndefined();
    // Raised instance dropped its stale walls override (now inherits 0) and only overrides floor to 20.
    expect(rawScene.entities["raised"]?.overrides).toEqual({
      floor: { TileLayer: { zIndex: 20 } },
    });

    session.undo(me);
    expect(serializeAll()).toEqual(before);
  }

  // 6. Map layer with its own zIndex in the tilemap file: effective z (mapLayer.zIndex + TileLayer.zIndex) follows new order.
  {
    const mapZFile = "assets/maps/mapz.tilemap.json";
    const mapZPath = "maps/mapz.tilemap.json";
    const mapZ = {
      layers: [
        { name: "floor", tileset: SET_PATH, zIndex: 0, chunks: { "0,0": ["1:0,0"] } },
        { name: "walls", tileset: SET_PATH, zIndex: 5, chunks: { "0,0": ["1:1,0"] } },
      ],
    };
    const scene = {
      entities: {
        floor: { Transform2D: {}, TileLayer: { map: mapZPath, index: 0 } },
        walls: { Transform2D: {}, TileLayer: { map: mapZPath, index: 1 } },
      },
    };
    const { session, serializeAll } = makeSession({ [SCENE]: scene }, { [mapZFile]: mapZ });
    const before = serializeAll();

    // Move floor (0) to 1 -> [walls (0, mapZ 5), floor (1, mapZ 0)].
    // Effective places [0, 5] -> walls gets effZ 0 (comp zIndex -5), floor gets effZ 5 (comp zIndex 5).
    session.run("tilemap.moveLayer", { file: mapZFile, from: 0, to: 1 }, me);
    const resolved = session.resolve(SCENE);
    expect(zOf(resolved, "walls")).toBe(-5);
    expect(zOf(resolved, "floor")).toBe(5);

    session.undo(me);
    expect(serializeAll()).toEqual(before);
  }
});
