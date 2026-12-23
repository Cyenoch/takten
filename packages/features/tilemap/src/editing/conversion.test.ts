import { expect, test } from "bun:test";
import { EditSession, parseData, projectCommands, type DataRoot } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";

import { tilemapKindWithGenerators, tilesetKind } from "../authoring";
import { CHUNK_SIZE, EMPTY, parseCell, serializeTilemap, type TilemapGenerator } from "../index";
import { tilemapOf } from "./index";

const file = "art/terrain.tilemap.json";
const tileset = "terrain.tileset.json";
const crop = { x: -1, y: 31, width: 34, height: 2 };
const source = {
  generator: "hills",
  seed: 17,
  options: { height: 32 },
  layers: [
    { name: "grass", tileset, offset: [-1, 3], tint: "#ff000080", ySort: true },
    { name: "sky", tileset, zIndex: -3, visible: false },
  ],
};
const hills: TilemapGenerator<number> = {
  version: 4,
  options: (r) => r.only("height").at("height").integer(),
  create:
    ({ options }) =>
    (layer, _cx, cy) =>
      layer === "sky"
        ? undefined
        : Uint32Array.from({ length: CHUNK_SIZE ** 2 }, (_, i) =>
            parseCell(cy * CHUNK_SIZE + Math.floor(i / CHUNK_SIZE) < options ? "1:0,0" : "1:1,0"),
          ),
};

function open(generator = hills) {
  const kind = tilemapKindWithGenerators({ hills: generator });
  const kinds = [kind, tilesetKind];
  const registry = new ComponentRegistry();
  const set = {
    grid: { shape: "square", width: 16, height: 16 },
    sources: { 1: { columns: 2, rows: 1 } },
  };
  const session = new EditSession({
    assetsDir: "art",
    registry,
    kinds,
    documents: new Map(),
    commands: projectCommands({ registry, dataKinds: kinds }),
    data: new Map<string, DataRoot>([
      [file, parseData(kind, JSON.stringify(source), file)],
      ["art/" + tileset, parseData(tilesetKind, JSON.stringify(set), tileset)],
    ]),
  });
  return { session, kind };
}

test("a generated crop clips partial chunks in every layer and stays read-only until conversion", () => {
  const { session, kind } = open();
  const preview = kind.previewGeneratedMap(session, file, crop);
  expect(preview).toMatchObject({
    generator: "hills",
    version: 4,
    seed: 17,
    options: source.options,
    crop,
  });
  expect(preview.map.layers).toMatchObject([{ tileset, name: "grass" }, { name: "sky" }]);
  const [grass, sky] = preview.map.layers;
  expect(grass!.get(-1, 31)).toBe(parseCell("1:0,0"));
  expect(grass!.get(32, 32)).toBe(parseCell("1:1,0"));
  expect(grass!.get(-2, 31)).toBe(EMPTY);
  expect(grass!.get(33, 32)).toBe(EMPTY);
  expect(grass!.get(0, 30)).toBe(EMPTY);
  expect(grass!.get(0, 33)).toBe(EMPTY);
  expect(sky!.chunks.size).toBe(0);
  expect(() =>
    session.run(
      "tilemap.paint",
      { file, layer: "grass", rows: [{ x: 1, y: 31, tiles: "." }] },
      "user:a",
    ),
  ).toThrow(/cannot be painted/);
  expect(session.history).toHaveLength(0);
});

test("conversion writes the reviewed cells and keeps layer metadata through painting and both undos", () => {
  const { session, kind } = open();
  const before = kind.serialize(session.data.get(file)!);
  const { review, map } = kind.previewGeneratedMap(session, file, crop);
  session.run("tilemap.convert", { file, crop, review, confirmFinite: true }, "user:a");
  const converted = session.data.get(file)!;
  expect(kind.serialize(converted)).toBe(serializeTilemap(map));
  expect(converted).toMatchObject({ layers: source.layers });
  session.run(
    "tilemap.paint",
    { file, layer: "grass", rows: [{ x: 1, y: 31, tiles: "." }] },
    "user:a",
  );
  const painted = tilemapOf(session.data.get(file)!).layers[0]!;
  expect(painted.get(1, 31)).toBe(EMPTY);
  expect(painted.get(2, 31)).toBe(map.layers[0]!.get(2, 31));
  expect(session.history).toHaveLength(2);
  session.undo("user:a");
  expect(session.data.get(file)).toEqual(converted);
  session.undo("user:a");
  expect(kind.serialize(session.data.get(file)!)).toBe(before);
});

test("incomplete or stale conversions leave all data and history intact", () => {
  const { session, kind } = open();
  const { review } = kind.previewGeneratedMap(session, file, crop);
  const input = { file, crop, review, confirmFinite: true };
  const before = session.data;
  for (const invalid of [
    { ...input, crop: undefined },
    { ...input, crop: { ...crop, width: 0 } },
    { ...input, crop: { ...crop, x: 32767 } },
    { ...input, crop: { ...crop, height: 100 } },
    { ...input, crop: { ...crop, x: -2 } },
    { ...input, confirmFinite: false },
  ]) {
    expect(() => session.run("tilemap.convert", invalid, "user:a")).toThrow();
  }
  const preview = (data: Map<string, DataRoot>) =>
    kind.previewGeneratedMap(
      { data, assetsDir: session.assetsDir, registry: session.registry },
      file,
      crop,
    );
  expect(() => preview(new Map([[file, session.data.get(file)!]]))).toThrow(
    /terrain.tilemap.json.*missing tile set/,
  );
  const invalidLayer = { name: "grass", tileset, unsupported: true };
  expect(() =>
    preview(new Map(session.data).set(file, { ...source, layers: [invalidLayer] })),
  ).toThrow(/terrain.tilemap.json.*unsupported/);
  const missing = tilemapKindWithGenerators({});
  expect(() => missing.previewGeneratedMap(session, file, crop)).toThrow(
    /terrain.tilemap.json.*no generator "hills"/,
  );
  expect(session.data).toBe(before);
  expect(session.history).toHaveLength(0);
  for (const changed of [
    { ...hills, version: 5 },
    { ...hills, create: () => () => undefined },
  ]) {
    const other = open(changed).session;
    expect(() => other.run("tilemap.convert", input, "user:a")).toThrow(
      /terrain.tilemap.json.*stale preview/,
    );
    expect(other.history).toHaveLength(0);
  }
  for (const change of [
    { file, path: ["seed"], value: 42 },
    { file, path: ["options", "height"], value: 13 },
    { file: "art/" + tileset, path: ["grid", "width"], value: 32 },
  ]) {
    session.run("data.set", change, "user:a");
    const changed = session.data;
    expect(() => session.run("tilemap.convert", input, "user:a")).toThrow(
      /terrain.tilemap.json.*stale preview/,
    );
    expect(session.data).toBe(changed);
    session.undo("user:a");
    expect(session.data.get(file)).toEqual(before.get(file));
  }
});
