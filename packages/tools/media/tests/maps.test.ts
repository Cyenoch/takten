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
import { openSession } from "@takten/session";
import { formatCell, parseTilemap, parseTileSet } from "@takten/tilemap";
import { Effect } from "effect";

import { testProjects } from "./project";

const newProject = testProjects();

setDefaultTimeout(60_000);

const SET = "maps/tiled.tileset.json";
const MAP = "maps/caves/one.tilemap.json";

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
  const { host, build, generate, root } = await newProject(
    name,
    { use: "@takten/media/maps", config },
    all,
  );
  const file = (path: string) => join(root, path);
  const asset = (path: string) => Bun.file(join(root, "assets", path));
  return {
    root,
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
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { authoring, tilemapKind, tilesetKind } from "@takten/tilemap/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, authoring);
export const dataKinds = [tilesetKind, tilemapKind];
`,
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
