import { expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import sharp from "sharp";
import { AsepriteFile, createPixels } from "aseprite-io";
import { savedBuildInputs } from "@takten/build";
import { openSession } from "@takten/session";
import { createTileSet, formatCell, parseTilemap, parseTileSet } from "@takten/tilemap";
import { Effect } from "effect";

import { publishMaps } from "../src/maps/publish";
import { testProjects } from "./project";

const newProject = testProjects();

setDefaultTimeout(60_000);

const SET = "maps/tiled.tileset.json";
const MAP = "maps/caves/one.tilemap.json";

const mapAuthoring = `import { ComponentRegistry } from "@takten/scene";
import { authoring, tilemapKind, tilesetKind } from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, authoring);
export const dataKinds = [tilesetKind, tilemapKind];
`;

/** A map of Tiled with one layer and one object. Its atlas has two columns. */
const tiled = (
  data: readonly number[],
  { layer = "ground", image = "../../assets/rock.png" } = {},
) =>
  JSON.stringify({
    type: "map",
    orientation: "orthogonal",
    width: data.length,
    height: 1,
    tilewidth: 16,
    tileheight: 16,
    tilesets: [
      { firstgid: 1, name: "rock", image, tilewidth: 16, tileheight: 16, columns: 2, tilecount: 4 },
    ],
    layers: [
      { type: "tilelayer", name: layer, width: data.length, height: 1, data },
      {
        type: "objectgroup",
        name: "things",
        objects: [
          { id: 7, name: "door", type: "exit", x: 8, y: 4, width: 0, height: 0, point: true },
        ],
      },
    ],
  });

/** A project of LDtk with one level, whose IntGrid layer has the values 1 and 2. */
const ldtk = (level: string) =>
  JSON.stringify({
    defs: {
      tilesets: [],
      layers: [{ uid: 11, identifier: "Walls", intGridValues: [{ value: 1 }, { value: 2 }] }],
    },
    levels: [
      {
        identifier: level,
        worldX: 0,
        worldY: 0,
        pxWid: 16,
        pxHei: 8,
        fieldInstances: [],
        layerInstances: [
          {
            __identifier: "Walls",
            iid: "w",
            __type: "IntGrid",
            __cWid: 2,
            __cHei: 1,
            __gridSize: 8,
            __opacity: 1,
            __pxTotalOffsetX: 0,
            __pxTotalOffsetY: 0,
            layerDefUid: 11,
            visible: true,
            intGridCsv: [1, 2],
            autoLayerTiles: [],
          },
        ],
      },
    ],
  });

async function project(name: string, files: Readonly<Record<string, string>>, config = {}) {
  const all = { "assets/rock.png": "", ...files };
  const {
    host,
    build,
    generate,
    root,
    project: opened,
  } = await newProject(name, { use: "@takten/media/maps", config }, all);
  const file = (path: string) => join(root, path);
  const asset = (path: string) => Bun.file(join(root, "assets", path));
  return {
    root,
    project: opened,
    host,
    generate: () => generate(),
    build,
    save: (path: string, text: string) => Bun.write(file(path), text),
    asset,
    set: async (path = SET) => parseTileSet(await asset(path).text(), path),
    cells: async (path = MAP) => {
      const [layer] = parseTilemap(await asset(path).text(), path).layers;
      return [0, 1].map((x) => formatCell(layer?.get(x, 0) ?? 0));
    },
  };
}

test.each([
  ["maps/caves/one.tmj", tiled([1, 2]), MAP, "ground"],
  ["maps/world.ldtk", ldtk("Start"), "maps/Start.tilemap.json", "Walls"],
])("%s protects imported layers during preview and commit", async (source, text, path, layer) => {
  const game = await project(layer, { [source]: text, "src/authoring.ts": mapAuthoring });
  await game.generate();
  const file = "assets/" + path;
  const original = await game.asset(path).text();
  const session = await Effect.runPromise(openSession(game.host));
  const { client } = session;
  try {
    const input = { file, layer, rows: [{ x: 0, y: 0, tiles: "." }] };
    const erase = { name: "tilemap.paint", input };
    const local = { name: "data.set", input: { file, path: ["layers", "0", "zIndex"], value: 3 } };
    const refusal = { code: "NOT_ALLOWED", message: expect.stringContaining(source) };
    const paste = {
      name: "tilemap.paint",
      input: { file, layer, rows: [{ x: 0, y: 0, tiles: ". ." }] },
    };
    await expect(
      client.request({ type: "preview", label: "paste", commands: [paste] }),
    ).rejects.toMatchObject({ ...refusal, message: expect.stringContaining(layer) });
    await expect(
      client.request({ type: "preview", label: "paste", commands: [local, erase] }),
    ).rejects.toMatchObject(refusal);
    const expectedRevision = (await client.request({ type: "list" })).revision;
    await expect(
      client.request({ type: "edit", expectedRevision, label: "paste", commands: [local, erase] }),
    ).rejects.toMatchObject(refusal);
    await expect(client.request({ type: "run", ...erase })).rejects.toMatchObject(refusal);
    await expect(
      client.request({
        type: "run",
        name: "document.write",
        input: { file, document: { layers: [{ name: layer, tileset: SET }] } },
      }),
    ).rejects.toMatchObject(refusal);
    await expect(
      client.request({ type: "run", name: "tilemap.deleteLayer", input: { file, index: 0 } }),
    ).rejects.toMatchObject(refusal);
    await expect(
      client.request({
        type: "run",
        name: "data.set",
        input: { file, path: ["layers", "0", "visible"], value: false },
      }),
    ).rejects.toMatchObject(refusal);
    expect(client.state.catalog.sources?.[file]).toMatchObject({
      owner: source,
      commands: expect.arrayContaining(["tilemap.override", "tilemap.detach"]),
    });
    expect((await client.request({ type: "list" })).unsaved).toEqual([]);
    expect(await game.asset(path).text()).toBe(original);
  } finally {
    session.close();
  }
});

test("generated atlas rejects source field edits through preview, commit and reimport, but keeps local metadata", async () => {
  const source = "maps/caves/one.tmj",
    file = "assets/" + SET;
  const game = await project("atlas-owner", {
    [source]: tiled([1, 2]),
    "src/authoring.ts": mapAuthoring,
    "assets/local.png": "",
  });
  await game.generate();
  const session = await Effect.runPromise(openSession(game.host));
  const { client } = session;
  try {
    const change = {
      name: "data.set",
      input: { file, path: ["sources", "1", "texture"], value: "local.png" },
    };
    await expect(
      client.request({ type: "preview", commands: [change], label: "texture" }),
    ).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    await expect(client.request({ type: "run", ...change })).rejects.toMatchObject({
      code: "NOT_ALLOWED",
    });
    await client.request({
      type: "run",
      name: "data.set",
      input: { file, path: ["sources", "1", "normal"], value: "local.png" },
    });
    await client.request({ type: "save" });
  } finally {
    session.close();
  }
  await game.generate();
  expect((await game.set()).sources[1]?.normal).toBe("local.png");
  const changed = await game.asset(SET).json();
  changed.sources[1].texture = "local.png";
  await game.save(file, JSON.stringify(changed));
  await expect(game.generate()).rejects.toThrow(/tileset.json.*source-owned/);
  expect(await game.asset(SET).json()).toEqual(changed);
  delete changed.imported;
  await game.save(file, JSON.stringify(changed));
  await expect(game.generate()).rejects.toThrow(/tileset.json.*source-owned/);
  expect(await game.asset(SET).json()).toEqual(changed);
});

test("an override survives reimport and competing replacement or deletion waits for review", async () => {
  const source = "maps/caves/one.tmj",
    file = "assets/" + MAP;
  const ground = (data: number[], name = "ground") => {
    const doc = JSON.parse(tiled(data));
    doc.layers[0].id = 19;
    doc.layers[0].name = name;
    return JSON.stringify(doc);
  };
  const game = await project("override", {
    [source]: ground([1, 2]),
    "src/authoring.ts": mapAuthoring,
  });
  await game.generate();
  const override = async (layer: string, tiles: string) => {
    const session = await Effect.runPromise(openSession(game.host));
    try {
      await session.client.request({
        type: "run",
        name: "tilemap.override",
        input: { file, layer, rows: [{ x: 0, y: 0, tiles }] },
      });
      await session.client.request({ type: "save" });
    } finally {
      session.close();
    }
  };
  await override("ground", "1:1,0");
  for (let pass = 0; pass < 2; pass++) {
    await game.generate();
    expect(await game.cells()).toEqual(["1:1,0", "1:1,0"]);
  }
  expect(await Bun.file(join(game.root, source)).text()).toBe(ground([1, 2]));
  await game.save(source, ground([1, 3], "floor"));
  await game.generate();
  expect(await game.cells()).toEqual(["1:1,0", "1:0,1"]);
  await override("floor", ".");
  const prior = await game.asset(MAP).text();
  await game.save(source, ground([3, 3], "floor"));
  await expect(game.generate()).rejects.toThrow(
    /floor.*id:19.*0,0.*base 1:0,0, incoming 1:0,1, local \./,
  );
  expect(await game.asset(MAP).text()).toBe(prior);
  await game.save(source, ground([3, 3], "floor").replace('"id":19', '"id":20'));
  await expect(game.generate()).rejects.toThrow(/incoming missing layer/);
  expect(await game.asset(MAP).text()).toBe(prior);
});

test("reordered names retain local overrides by Tiled ID", async () => {
  const source = "maps/caves/one.tmj",
    file = "assets/" + MAP;
  const ordered = (ids: number[]) => {
    const doc = JSON.parse(tiled([1, 2]));
    doc.layers = ids.map((id) => ({ ...doc.layers[0], id }));
    return JSON.stringify(doc);
  };
  const game = await project("reordered", {
    [source]: ordered([7, 8]),
    "src/authoring.ts": mapAuthoring,
  });
  await game.generate();
  const session = await Effect.runPromise(openSession(game.host));
  try {
    await session.client.request({
      type: "run",
      name: "tilemap.override",
      input: { file, layer: "ground", rows: [{ x: 0, y: 0, tiles: "." }] },
    });
    await session.client.request({ type: "save" });
  } finally {
    session.close();
  }
  await game.save(source, ordered([8, 7]));
  await game.generate();
  const { layers } = parseTilemap(await game.asset(MAP).text(), MAP);
  expect(layers.map((l) => formatCell(l.get(0, 0)))).toEqual(["1:0,0", "."]);
});

test("reimport follows layer identity through prefabs and selected scene overrides", async () => {
  const source = "maps/caves/one.tmj";
  const ordered = (ids: number[]) => {
    const doc = JSON.parse(tiled([1, 2]));
    doc.layers = ids.map((id) => ({ ...doc.layers[0], id }));
    return JSON.stringify(doc);
  };
  const scene = "scenes/main.scene",
    prefab = "prefabs/floor.prefab";
  const game = await project("reference-remap", {
    [source]: ordered([7, 8]),
    "src/authoring.ts": mapAuthoring,
    [prefab]: JSON.stringify({
      root: "body",
      entities: { body: { Transform2D: {}, TileLayer: { map: MAP } } },
    }),
    [scene]: JSON.stringify({
      entities: {
        first: { prefab: "prefabs/floor" },
        second: { prefab: "prefabs/floor", overrides: { body: { TileLayer: { index: 1 } } } },
      },
    }),
  });
  await game.generate();
  await game.save(source, ordered([8, 7]));
  await game.generate();
  const read = (path: string) => Bun.file(join(game.root, path)).text();
  const snapshot = () => Promise.all([prefab, scene, "assets/" + MAP].map(read));
  const accepted = await snapshot();
  expect(JSON.parse(accepted[0]!)).toMatchObject({
    entities: { body: { TileLayer: { index: 1 } } },
  });
  expect(JSON.parse(accepted[1]!)).toMatchObject({
    entities: { second: { overrides: { body: { TileLayer: { index: 0 } } } } },
  });
  await game.generate();
  expect(await snapshot()).toEqual(accepted);
  await game.save(source, ordered([8]));
  await expect(game.generate()).rejects.toThrow(/id:7.*referenced/);
  expect(await snapshot()).toEqual(accepted);
});

test("a detached scene reference and map undo together, then survive reload and reimport", async () => {
  const source = "maps/caves/one.tmj",
    file = "assets/" + MAP,
    scene = "scenes/main.scene",
    to = "assets/local.tilemap.json";
  const game = await project("detach", {
    [source]: tiled([1, 2]),
    "src/authoring.ts": mapAuthoring,
    [scene]: JSON.stringify({ entities: { floor: { Transform2D: {}, TileLayer: { map: MAP } } } }),
  });
  await game.generate();
  const session = await Effect.runPromise(openSession(game.host));
  const { client } = session;
  try {
    await client.request({
      type: "run",
      name: "tilemap.detach",
      input: { file, to, references: [{ file: scene, entity: "floor" }] },
    });
    expect(client.state.data.has(to)).toBeTrue();
    await client.request({ type: "undo" });
    expect(client.state.data.has(to)).toBeFalse();
    expect(client.state.documents.get(scene)).toMatchObject({
      entities: { floor: { TileLayer: { map: MAP } } },
    });
    await client.request({ type: "redo" });
    await client.request({
      type: "run",
      name: "tilemap.paint",
      input: { file: to, layer: "ground", rows: [{ x: 0, y: 0, tiles: "." }] },
    });
    await client.request({ type: "save" });
  } finally {
    session.close();
  }
  await game.save(source, tiled([3, 3]).replace('"name":"rock"', '"name":"basalt"'));
  await game.generate();
  const localSet = (await game.asset("local.tilemap.json").json()).layers[0].tileset;
  expect(localSet).not.toBe(SET);
  expect((await game.set(localSet)).sources[1]?.name).toBe("rock");
  expect((await game.set()).sources[1]).toBeUndefined();
  expect(await game.cells()).toEqual(["2:0,1", "2:0,1"]);
  expect(await game.cells("local.tilemap.json")).toEqual([".", "1:1,0"]);
  expect(await Bun.file(join(game.root, scene)).json()).toMatchObject({
    entities: { floor: { TileLayer: { map: "local.tilemap.json" } } },
  });
});

test("a legacy map with unexplained cells stays byte-identical through generation and build", async () => {
  const game = await project("legacy", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  const { layers } = await game.asset(MAP).json();
  layers[0].chunks["0,0"] = ["2*1:1,0"];
  const edited = JSON.stringify({ layers });
  await game.save("assets/" + MAP, edited);
  await expect(game.generate()).rejects.toThrow(/legacy map without provenance/);
  await expect(Effect.runPromise(game.build.run("web"))).rejects.toThrow(
    /legacy map without provenance/,
  );
  expect(await game.asset(MAP).text()).toBe(edited);
});

test("snapshot conflicts and recording failures leave map outputs untouched, including binary files", async () => {
  const game = await project("stale-map-input", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  const assets = join(game.root, "assets"),
    path = "assets/maps/atlases/" + "a".repeat(64) + ".png";
  await Bun.write(join(game.root, path), Uint8Array.of(0, 1, 2));
  const captured = savedBuildInputs(game.project);
  const text = (await game.asset(MAP).text()) + " ";
  await game.save("assets/" + MAP, text);
  const prior = { [MAP]: text },
    next = { [MAP]: text + "  " };
  await expect(
    publishMaps(game.root, assets, "maps", prior, next, () => {}, captured.recordImport),
  ).rejects.toThrow("stale input");
  expect(await game.asset(MAP).text()).toBe(text);
  await expect(
    publishMaps(
      game.root,
      assets,
      "maps",
      prior,
      next,
      () => {},
      () => {
        throw Error("record failed");
      },
    ),
  ).rejects.toThrow("record failed");
  expect(await game.asset(MAP).text()).toBe(text);
  const binary = savedBuildInputs(game.project);
  const before = Uint8Array.of(2, 3, 4);
  await Bun.write(join(game.root, path), before);
  await expect(
    publishMaps(game.root, assets, "maps", prior, next, () => {}, binary.recordImport, undefined, [
      { path, before, after: Uint8Array.of(4, 5, 6) },
    ]),
  ).rejects.toThrow("stale input");
  expect(await Bun.file(join(game.root, path)).bytes()).toEqual(before);
  expect(await game.asset(MAP).text()).toBe(text);
});

test("a source change during publication restores every earlier map write before retry", async () => {
  const source = "maps/caves/one.tmj";
  const game = await project("interrupted", { [source]: tiled([1, 2]) });
  await game.generate();
  const prior = Object.fromEntries(
    await Promise.all(
      [SET, MAP, "maps/caves/one.objects.json"].map(
        async (path) => [path, await game.asset(path).text()] as const,
      ),
    ),
  );
  const changed = Object.fromEntries(
    Object.entries(prior).map(([path, text]) => [path, text + " "]),
  );
  const verify = () => {
    if (readFileSync(join(game.root, "assets", SET), "utf8") === changed[SET]) {
      writeFileSync(join(game.root, source), tiled([3, 2]));
      throw new Error("the source changed after preview");
    }
  };
  await expect(
    publishMaps(game.root, join(game.root, "assets"), "maps", prior, changed, verify),
  ).rejects.toThrow("changed after preview");
  for (const [path, text] of Object.entries(prior))
    expect(await game.asset(path).text()).toBe(text);
  await game.generate();
  await game.generate();
  expect(await game.cells()).toEqual(["1:0,1", "1:1,0"]);
});

test("the next import recovers maps and references after process exit during publication", async () => {
  const source = "maps/caves/one.tmj";
  const game = await project("map-process-exit", { [source]: tiled([1, 2]) });
  await game.generate();
  const scene = "scenes/main.scene";
  const original = await Bun.file(join(game.root, scene)).text();
  const path = join(import.meta.dir, "../src/maps/publish.ts");
  const interrupted = Bun.spawnSync([
    process.execPath,
    "-e",
    [
      "import {publishMaps} from " + JSON.stringify(path) + ";",
      "const root=" + JSON.stringify(game.root) + ";",
      "const map=" + JSON.stringify(MAP) + ";",
      'const text=await Bun.file(root+"/assets/"+map).text();',
      "const scene=" + JSON.stringify(scene) + ";",
      'const prior=await Bun.file(root+"/"+scene).text();',
      'await publishMaps(root, root+"/assets", "maps",{[map]:text},{[map]:"interrupted"},()=>{if(Bun.file(root+"/assets/"+map).size===11)process.exit(42);},undefined,{prior:{[scene]:prior},next:{[scene]:"unfinished"}});',
    ].join("\n"),
  ]);
  expect(interrupted.exitCode).toBe(42);
  expect(await game.asset(MAP).text()).toBe("interrupted");
  expect(await Bun.file(join(game.root, scene)).text()).toBe("unfinished");
  renameSync(join(game.root, "maps"), join(game.root, "hidden"));
  await expect(game.generate()).rejects.toThrow(/folder in the project/);
  expect(await Bun.file(join(game.root, scene)).text()).toBe(original);
  expect(existsSync(join(game.root, ".takten/map-recovery.json"))).toBeFalse();
  renameSync(join(game.root, "hidden"), join(game.root, "maps"));
  await game.generate();
  await game.generate();
  expect(await game.cells()).toEqual(["1:0,0", "1:1,0"]);
  expect(await Bun.file(join(game.root, scene)).text()).toBe(original);
});

test("the first saved map build after an interrupted import records the restored revision", async () => {
  const source = "maps/caves/one.tmj";
  const original = tiled([1, 2]);
  const game = await project("map-saved-recovery", {
    [source]: original,
    "src/authoring.ts": mapAuthoring,
  });
  await game.generate();
  const accepted = await game.asset(MAP).text();
  await game.save(source, tiled([3, 2]));
  const child = Bun.spawnSync([
    process.execPath,
    join(import.meta.dir, "interruptImport.ts"),
    game.root,
  ]);
  expect(child.exitCode, child.stderr.toString()).toBe(42);
  expect(await game.cells()).toEqual(["1:0,1", "1:1,0"]);
  await game.save(source, original);
  const inputs = savedBuildInputs(game.project);
  await Effect.runPromise(
    game.build.run("web", undefined, {
      recordImport: inputs.recordImport,
      verifyInputs: inputs.verify,
    }),
  );
  expect(await game.asset(MAP).text()).toBe(accepted);
  expect(inputs.receipt).toEqual(savedBuildInputs(game.project).receipt);
});

test("a missing external LDtk background preserves the accepted level", async () => {
  const source = "maps/world.ldtk";
  const game = await project("ldtk-missing", { [source]: ldtk("Start") });
  await game.generate();
  const level = game.asset("maps/Start.objects.json"),
    before = await level.text();
  const doc = JSON.parse(ldtk("Start"));
  doc.levels[0].bgRelPath = "../assets/sky.png";
  await game.save(source, JSON.stringify(doc));
  await expect(game.generate()).rejects.toThrow(/sky.png.*not there/);
  expect(await level.text()).toBe(before);
});

test("a map conversion with an omitted visual is refused before changing any outputs", async () => {
  const source = "maps/caves/one.tmj";
  const game = await project("loss", { [source]: tiled([1, 2]) });
  await game.generate();
  const before = await game.asset(MAP).text();
  const doc = JSON.parse(tiled([2, 3]));
  doc.layers[0].parallaxx = 0.25;
  await game.save(source, JSON.stringify(doc));
  await expect(game.generate()).rejects.toThrow(
    /acceptConversion.*[a-f0-9]{64}.*[\s\S]*ground.*parallax/,
  );
  expect(await game.asset(MAP).text()).toBe(before);
});

test("Tiled template-only atlases publish, then lossy revisions report the affected cells and preserve all files", async () => {
  const source = "maps/caves/one.tmj";
  const doc = JSON.parse(tiled([1, 2]));
  doc.layers[1].objects = [{ id: 7, template: "../door.tx", x: 8, y: 40 }];
  const game = await project("template-tiles", {
    [source]: JSON.stringify(doc),
    "maps/door.tj": JSON.stringify({
      type: "template",
      tileset: { firstgid: 1, source: "doors.tsx" },
      object: { name: "exit", gid: 1 },
    }),
    "maps/doors.tsj": JSON.stringify({
      type: "tileset",
      name: "doors",
      tilewidth: 16,
      tileheight: 32,
      columns: 1,
      tilecount: 1,
      image: "../assets/rock.png",
    }),
  });
  await game.generate();
  const sidecar = "maps/caves/one.objects.json";
  expect((await game.asset(sidecar).json()).objects).toMatchObject([
    { id: "7", template: "maps/door.tj", tile: "2:0,0", x: 16, y: 24, width: 16, height: 32 },
  ]);
  const snapshot = () => Promise.all([MAP, SET, sidecar].map((path) => game.asset(path).text()));
  const before = await snapshot();
  Object.assign(doc, {
    orientation: "hexagonal",
    staggeraxis: "x",
    staggerindex: "odd",
    hexsidelength: 8,
  });
  Object.assign(doc.layers[0], { mode: "overlay", data: [1, 0x10000002] });
  doc.tilesets[0].tiles = [
    {
      id: 1,
      objectgroup: { objects: [{ id: 12, x: 0, y: 0, width: 8, height: 8, ellipse: true }] },
    },
  ];
  await game.save(source, JSON.stringify(doc));
  await expect(game.generate()).rejects.toThrow(
    /one\.tmj tile set "rock" tile 1 object 12.*ellipse[\s\S]*ground.*overlay[\s\S]*cell \(1,0\).*120 degrees/,
  );
  expect(await snapshot()).toEqual(before);
});

test("Tiled bakes keyed and animated Aseprite tiles directly into the two published textures", async () => {
  const source = "maps/caves/one.tmj";
  const doc = JSON.parse(tiled([1, 2]));
  const image = "../../assets/rock.aseprite";
  const tile = { tilewidth: 1, tileheight: 1, tilecount: 1 };
  doc.tilesets = [
    { ...tile, firstgid: 1, name: "key", image, columns: 1, transparentcolor: "#ff0000" },
    {
      ...tile,
      firstgid: 2,
      name: "leaves",
      columns: 0,
      tiles: [
        {
          id: 0,
          image,
          imagewidth: 1,
          imageheight: 1,
          animation: [{ tileid: 0, duration: 50 }],
        },
      ],
    },
  ];
  const game = await project("aseprite-output", { [source]: JSON.stringify(doc) });
  const drawing = new AsepriteFile(1, 1, "rgba");
  drawing.setCel(
    drawing.addLayer("leaf"),
    drawing.addFrame(100),
    createPixels([255, 0, 0, 255], 1, 1, "rgba"),
  );
  await Bun.write(game.asset("rock.aseprite"), drawing.write());
  await game.generate();
  const { sources } = await game.set();
  const names = Object.values(sources).map((s) => s.texture!.split("/").at(-1)!);
  expect(readdirSync(join(game.root, "assets/maps/atlases")).sort()).toEqual(names.sort());
  const pixels = async (id: number) => [
    ...(await sharp(join(game.root, "assets", sources[id]!.texture!))
      .ensureAlpha()
      .raw()
      .toBuffer()),
  ];
  expect(await pixels(1)).toEqual([255, 0, 0, 0]);
  expect(await pixels(2)).toEqual([255, 0, 0, 255]);
  const { imported } = await game.asset("maps/caves/one.objects.json").json();
  expect(imported.coverage.conversions).toContainEqual(
    expect.objectContaining({ where: "assets/rock.aseprite", count: 2 }),
  );
});

test("Tiled color keys, Aseprite atlases and separate animation frames produce native pixels and durations", async () => {
  const source = "maps/caves/one.tmj";
  const doc = JSON.parse(tiled([1, 2]));
  doc.tilewidth = doc.tileheight = 1;
  const images = ["red.png", "green.png"];
  const set = {
    firstgid: 1,
    name: "rock",
    tilewidth: 1,
    tileheight: 1,
    columns: 2,
    tilecount: 2,
    image: "../../assets/key.png",
    transparentcolor: "#ff0000",
  };
  doc.tilesets = [set];
  const game = await project("keyed-image", { [source]: JSON.stringify(doc) });
  const red = [255, 0, 0, 255],
    green = [0, 255, 0, 255];
  const png = (pixels: number[]) =>
    sharp(Buffer.from(pixels), { raw: { width: pixels.length / 4, height: 1, channels: 4 } })
      .png()
      .toBuffer();
  const image = async () => {
    const source = (await game.set()).sources["1"]!;
    return [
      ...(await sharp(join(game.root, "assets", source.texture!))
        .ensureAlpha()
        .raw()
        .toBuffer()),
    ];
  };
  await Bun.write(game.asset("key.png"), await png([...red, ...green]));
  await game.generate();
  expect(await image()).toEqual([255, 0, 0, 0, ...green]);
  expect((await game.asset("maps/caves/one.objects.json").json()).imported.coverage).toMatchObject({
    version: 1,
    status: "converted",
    conversions: [{ where: 'maps/caves/one.tmj tile set "rock"' }],
  });
  await Bun.write(game.asset("key.png"), await png([...green, ...red]));
  await game.generate();
  expect(await image()).toEqual([...green, 255, 0, 0, 0]);
  // The Tiled RGB key matches opaque red only. Partially transparent red survives.
  await Bun.write(game.asset("key.png"), await png([...red, 255, 0, 0, 128]));
  await game.generate();
  expect(await image()).toEqual([255, 0, 0, 0, 255, 0, 0, 128]);
  const drawing = new AsepriteFile(2, 1, "rgba");
  drawing.setCel(
    drawing.addLayer("grass"),
    drawing.addFrame(100),
    createPixels([...green, ...red], 2, 1, "rgba"),
  );
  await Bun.write(game.asset("key.aseprite"), drawing.write());
  doc.tilesets[0].image = "../../assets/key.aseprite";
  delete doc.tilesets[0].transparentcolor;
  await game.save(source, JSON.stringify(doc));
  await game.generate();
  expect(await image()).toEqual([...green, ...red]);
  const frames = images.map((file, id) => ({
    id,
    image: "../../assets/" + file,
    imagewidth: 1,
    imageheight: 1,
    ...(id === 0 && {
      animation: [
        { tileid: 0, duration: 90 },
        { tileid: 1, duration: 220 },
      ],
    }),
  }));
  const next = JSON.parse(tiled([1, 2]));
  next.tilewidth = next.tileheight = 1;
  next.tilesets = [
    {
      firstgid: 1,
      name: "collection",
      tilewidth: 1,
      tileheight: 1,
      columns: 0,
      tilecount: 2,
      tiles: frames,
    },
  ];
  await Bun.write(game.asset("red.png"), await png(red));
  await Bun.write(game.asset("green.png"), await png(green));
  await game.save(source, JSON.stringify(next));
  await game.generate();
  const frameSet = Object.values((await game.set()).sources).find(
    (s) => s.name === "collection 0",
  )!;
  expect(frameSet.tiles?.["0,0"]?.animation?.frames).toEqual([
    { tile: [0, 0], seconds: 0.09 },
    { tile: [1, 0], seconds: 0.22 },
  ]);
  const tiles = createTileSet(await game.set());
  const offsets = new Float32Array(4);
  // Tiled 1.12.2 tmxrasterizer --advance-animations, including the last millisecond of each frame.
  const samples = [0, 89, 90, 91, 309, 310, 311, 400, 401].map((ms) => {
    tiles.animationOffsets(ms / 1000, offsets);
    return offsets[2];
  });
  expect(samples).toEqual([0, 0, 0, 1, 1, 1, 0, 0, 1]);
  expect([
    ...(await sharp(join(game.root, "assets", frameSet.texture!))
      .ensureAlpha()
      .raw()
      .toBuffer()),
  ]).toEqual([...red, ...green]);
});

test("a Tiled map becomes documents with the paths of the game, and keeps the editor's additions when it changes", async () => {
  const game = await project("tiled", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  expect((await game.set()).sources["1"]?.texture).toBe("rock.png");
  expect(await game.cells()).toEqual(["1:0,0", "1:1,0"]);
  expect(parseTilemap(await game.asset(MAP).text(), MAP).layers[0]?.tileset).toBe(SET);
  expect(await game.asset("maps/caves/one.objects.json").json()).toMatchObject({
    path: MAP,
    objects: [{ name: "door", type: "exit", x: 8, y: 4 }],
  });

  const areas = { mud: { area: 2, cost: 3 } };
  await game.save(`assets/${SET}`, JSON.stringify({ ...(await game.asset(SET).json()), areas }));
  await game.save("maps/caves/one.tmj", tiled([2, 3]));
  await game.generate();
  expect(await game.cells()).toEqual(["1:1,0", "1:0,1"]);
  expect((await game.set()).areas).toMatchObject(areas);
});

test("offline imports read nested map sources and preserve edits in their matching assets folder", async () => {
  const from = ".sources/maps";
  const source = `${from}/one.tmj`;
  const game = await project("nested-maps", { [source]: tiled([1, 2]) }, { from: `./${from}/` });
  await game.generate();
  const map = game.asset(`${from}/one.tilemap.json`);
  const edited = await map.json();
  edited.layers[0].zIndex = 4;
  const before = JSON.stringify(edited);
  await Bun.write(map, before);
  await game.save(source, tiled([2, 3], { layer: "other" }));
  const refused: string[] = [];
  const session = await Effect.runPromise(
    openSession(game.host, {
      onRefused: (problems) => refused.push(...problems.map((p) => p.message)),
    }),
  );
  session.close();
  expect(refused.join("\n")).toContain('layer "ground"');
  expect(await map.text()).toBe(before);
});

test("the editor does not rename or delete files that the next import would bring back, until the map names another image", async () => {
  const files = {
    "src/authoring.ts": mapAuthoring,
    "assets/stone.png": "",
    "maps/caves/one.tmj": tiled([1, 2]),
  };
  const game = await project("owned", files);
  await game.generate();
  expect(game.build.ownerInfo("assets/rock.png")).toEqual({
    kind: "referenced-by-map",
    folder: "maps",
  });
  expect(game.build.ownerInfo(`assets/${MAP}`)).toEqual({
    kind: "generated-from",
    source: "maps",
    tool: "maps",
  });
  expect(game.build.ownerInfo("maps/caves/one.tmj")).toEqual({
    kind: "source-of-generated",
    tool: "maps",
  });
  const session = await Effect.runPromise(openSession(game.host));
  const rename = (from: string, to: string) =>
    session.client.request({ type: "run", name: "asset.rename", input: { from, to } });
  try {
    for (const [from, to, reason] of [
      ["assets/rock.png", "assets/new.png", "a map in maps names this image"],
      ["assets/maps", "assets/levels", "imported from maps"],
      ["maps/caves/one.tmj", "maps/caves/two.tmj", "imported from it"],
    ] as const) {
      await expect(rename(from, to)).rejects.toMatchObject({
        code: "NOT_ALLOWED",
        message: expect.stringContaining(reason),
      });
    }
    // The next import would bring it back without what was added to it.
    await expect(
      session.client.request({
        type: "run",
        name: "document.write",
        input: { file: `assets/${SET}`, document: null },
      }),
    ).rejects.toMatchObject({ code: "NOT_ALLOWED" });
    expect(await game.asset("rock.png").exists()).toBe(true);
    expect(await game.cells()).toEqual(["1:0,0", "1:1,0"]);

    await game.save("maps/caves/one.tmj", tiled([1, 2], { image: "../../assets/stone.png" }));
    await game.generate();
    await rename("assets/rock.png", "assets/old.png");
    expect(await game.asset("old.png").exists()).toBe(true);
    await game.generate();
    expect((await game.set()).sources["1"]?.texture).toBe("stone.png");
  } finally {
    session.close();
  }
});

test("an addition without a place any more stops the import before it writes", async () => {
  const game = await project("lost", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  const text = await game.asset(MAP).text();
  const edited = text.replace('"name": "ground"', '"name": "ground", "zIndex": 4');
  expect(edited).not.toBe(text);
  await game.save(`assets/${MAP}`, edited);
  await game.save("maps/caves/one.tmj", tiled([2, 2], { layer: "floor" }));
  await expect(game.generate()).rejects.toThrow(/Tiled: .*\n- .*layer "ground"/);
  expect(await game.asset(MAP).text()).toBe(edited);
});

test("a tile set that was deleted does not come back with other numbers while maps use them", async () => {
  const game = await project("no-set", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  const set = join(game.root, "assets", SET);
  const text = readFileSync(set, "utf8");
  rmSync(set);
  await expect(game.generate()).rejects.toThrow(`assets/${SET}: it is gone, but imported maps`);
  expect(existsSync(set)).toBe(false);
  writeFileSync(set, text);
  await game.generate();
  // Without the imported documents, as in a fresh clone.
  rmSync(join(game.root, "assets/maps"), { recursive: true });
  await game.generate();
  expect(readFileSync(set, "utf8")).toBe(text);
});

test("a read-only document stops the import before it writes another one", async () => {
  const game = await project("read-only", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  const set = await game.asset(SET).text();
  const map = join(game.root, "assets", MAP);
  chmodSync(map, 0o444);
  await game.save("maps/caves/one.tmj", tiled([2, 2]).replace('"name":"rock"', '"name":"stone"'));
  await expect(game.generate()).rejects.toThrow(`${MAP} is read-only`);
  expect(await game.asset(SET).text()).toBe(set);
});

test("a map with another name stops the import until its documents with a zIndex have it too", async () => {
  const game = await project("renamed", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  const doc = await game.asset(MAP).json();
  doc.layers[0].zIndex = 4;
  await game.save(`assets/${MAP}`, JSON.stringify(doc));
  const move = (folder: string, from: string, to: string) =>
    renameSync(join(game.root, folder, from), join(game.root, folder, to));
  move("maps/caves", "one.tmj", "two.tmj");
  await expect(game.generate()).rejects.toThrow(/caves\/one\.tilemap\.json.*layer "ground"/);
  expect(await game.asset("maps/caves/two.tilemap.json").exists()).toBe(false);
  // The editor can do what the message asks for.
  expect(game.build.ownerOf(`assets/${MAP}`)).toBeUndefined();
  for (const end of ["tilemap.json", "objects.json"]) {
    move("assets/maps/caves", `one.${end}`, `two.${end}`);
  }
  await game.generate();
  expect((await game.asset("maps/caves/two.tilemap.json").json()).layers[0].zIndex).toBe(4);
});

/** A map with tiles of another size has another tile set. */
const tiles32 = (image = "../assets/rock.png") =>
  tiled([1, 2], { image })
    .replaceAll('"tilewidth":16', '"tilewidth":32')
    .replaceAll('"tileheight":16', '"tileheight":32');

test("what was added to the tile set of one map stays there when another map is gone", async () => {
  const files = {
    "maps/a.tmj": tiled([1, 2], { image: "../assets/rock.png" }),
    "maps/b.tmj": tiles32(),
  };
  const game = await project("grids", files);
  await game.generate();
  const tilesetOf = async () => {
    const path = "maps/b.tilemap.json";
    const [layer] = parseTilemap(await game.asset(path).text(), path).layers;
    return layer?.tileset as string;
  };
  const before = await tilesetOf();
  const doc = await game.asset(before).json();
  doc.sources["1"].tiles = { "0,0": { tint: "#ff0000" } };
  await game.save(`assets/${before}`, JSON.stringify(doc));
  rmSync(join(game.root, "maps/a.tmj"));
  await game.generate();
  expect((await game.set(await tilesetOf())).sources["1"]?.tiles).toEqual({
    "0,0": { tint: "#ff0000" },
  });
});

test("a layer does not get the zIndex of another one that had its name", async () => {
  const layers = (count: number) => {
    const map = JSON.parse(tiled([1, 2]));
    map.layers = Array.from({ length: count }, () => map.layers[0]);
    return JSON.stringify(map);
  };
  const game = await project("same-name", { "maps/caves/one.tmj": layers(2) });
  await game.generate();
  const doc = await game.asset(MAP).json();
  doc.layers[0].zIndex = 4;
  const edited = JSON.stringify(doc);
  await game.save(`assets/${MAP}`, edited);
  await game.save("maps/caves/one.tmj", layers(1));
  // Nobody can say which of them is gone.
  await expect(game.generate()).rejects.toThrow(/layer "ground"/);
  expect(await game.asset(MAP).text()).toBe(edited);
});

test("an import does not overwrite what somebody saves meanwhile", async () => {
  const row = (tile: number) => Array.from({ length: 30_000 }, () => tile);
  const game = await project("meanwhile", { "maps/caves/one.tmj": tiled(row(1)) });
  await game.generate();
  const file = join(game.root, "assets", SET);
  const added: string[] = [];
  for (let round = 0; round < 8; round++) {
    await game.save("maps/caves/one.tmj", tiled(row(1 + (round % 2))));
    const importing = game.generate();
    await Bun.sleep(round * 2);
    const doc = JSON.parse(readFileSync(file, "utf8"));
    const name = `area-${round}`;
    doc.areas = { ...doc.areas, [name]: { area: round + 1, cost: 2 } };
    writeFileSync(`${file}.part`, JSON.stringify(doc));
    renameSync(`${file}.part`, file);
    added.push(name);
    await importing;
    expect(Object.keys((await game.set()).areas ?? {})).toEqual(expect.arrayContaining(added));
  }
});

test("a map that only changes its case keeps the additions, where that is one file", async () => {
  const game = await project("case", {
    "maps/Cave.tmj": tiled([1, 2], { image: "../assets/rock.png" }),
  });
  await game.generate();
  if (!(await game.asset("maps/cave.tilemap.json").exists())) return;
  const doc = await game.asset("maps/Cave.tilemap.json").json();
  doc.layers[0].zIndex = 4;
  await game.save("assets/maps/Cave.tilemap.json", JSON.stringify(doc));
  const names = () => readdirSync(join(game.root, "assets/maps")).sort();
  const old = names();
  renameSync(join(game.root, "maps/Cave.tmj"), join(game.root, "maps/cave.tmj"));
  // Refused for another reason: not even the names change.
  await game.save("maps/cave.tmj", tiled([1, 2], { image: "../assets/rock.png", layer: "floor" }));
  await expect(game.generate()).rejects.toThrow(/layer "ground"/);
  expect(names()).toEqual(old);
  await game.save("maps/cave.tmj", tiled([1, 2], { image: "../assets/rock.png" }));
  await game.generate();
  expect(names()).toEqual(["cave.objects.json", "cave.tilemap.json", "tiled.tileset.json"]);
  expect((await game.asset("maps/cave.tilemap.json").json()).layers[0].zIndex).toBe(4);
});

test("an image that is deleted after an import, or has another case, is an error of the next one", async () => {
  const game = await project("gone-image", { "maps/caves/one.tmj": tiled([1, 2]) });
  await game.generate();
  const image = join(game.root, "assets/rock.png");
  renameSync(image, join(game.root, "assets/Rock.png"));
  await expect(game.generate()).rejects.toThrow("the image assets/rock.png is not there");
  rmSync(join(game.root, "assets/Rock.png"));
  await expect(game.generate()).rejects.toThrow("the image assets/rock.png is not there");
});

test("every level of an LDtk project becomes a map, with the walls of the config", async () => {
  const files = { "maps/world.ldtk": ldtk("Start") };
  const game = await project("ldtk", files, { solid: { Walls: [2] } });
  await game.generate();
  expect(await game.cells("maps/Start.tilemap.json")).toHaveLength(2);
  const { sources } = await game.set("maps/world.tileset.json");
  const tiles = Object.values(sources).flatMap((source) => Object.values(source.tiles ?? {}));
  expect(tiles.filter((tile) => tile.collision?.solid === true)).toHaveLength(1);
  expect(await game.asset("maps/Start.objects.json").json()).toMatchObject({ name: "Start" });
});

test.each([
  [
    "an image outside the assets folder",
    { "one.tmj": tiled([1], { image: "rock.png" }) },
    "maps/rock.png is not in the assets folder",
  ],
  [
    "two maps for one file",
    { "a.ldtk": ldtk("Start"), "b.ldtk": ldtk("Start") },
    "another map becomes maps/Start.tilemap.json",
  ],
  [
    "an image that was renamed",
    { "one.tmj": tiled([1], { image: "../assets/old.png" }) },
    "assets/old.png is not there",
  ],
  [
    "a level that leads out of the folder",
    { "a.ldtk": ldtk("../../src/main") },
    "would be outside the folder maps",
  ],
  ["a map in XML", { "one.tmx": "<map/>" }, "one.tmx is XML"],
])("%s is refused, and nothing is written", async (what, maps, message) => {
  const files = Object.entries(maps).map(([path, text]): [string, string] => [
    `maps/${path}`,
    text,
  ]);
  const game = await project(what.replaceAll(" ", "-"), Object.fromEntries(files));
  await expect(game.generate()).rejects.toThrow(message);
  expect(existsSync(game.asset("maps").name ?? "")).toBe(false);
});
