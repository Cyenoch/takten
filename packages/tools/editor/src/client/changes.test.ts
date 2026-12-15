import { expect, test } from "bun:test";
import { defineComponent, f32, i32 } from "@takten/ecs";
import { ComponentRegistry } from "@takten/scene";
import type { HistoryItem } from "@takten/session/client";
import { authoring } from "@takten/transform/authoring";

import { changedEntities, describeStep, shortName } from "./changes";

const registry = new ComponentRegistry()
  .use(authoring)
  .register(defineComponent("Lamp", { glow: f32(1), count: i32(0) }), {
    fields: { glow: { title: { en: "Glow" } } },
  })
  .register(defineComponent("Offset", { x: f32(0), y: f32(0) }));

const FILE = "room.scene";
const step = (change: Partial<HistoryItem>): HistoryItem => ({
  id: 1,
  source: "user:a",
  label: "component.set",
  commands: [],
  time: 0,
  applied: true,
  moves: [],
  values: [],
  changes: change.values?.length ?? 0,
  ...change,
});
const at = (path: string, before?: number, after?: number) => ({
  file: FILE,
  path: path.split("."),
  ...(before !== undefined && { before }),
  ...(after !== undefined && { after }),
});
/** `a` is an instance of a prefab with the root `body`. */
const nameOf = (_file: string, entity: string) => (entity === "a/body" ? "a" : entity);
const text = (change: Partial<HistoryItem>) => describeStep(registry, nameOf, [], step(change));

test("a step says which value of which entity changed, from what to what", () => {
  expect(text({ values: [at("entities.barrel.Lamp.glow", 2, 5)] })).toBe(
    "Set Glow on barrel from 2 to 5",
  );
  // What is not written has the default in a scene, and the prefab's value in an instance.
  expect(text({ values: [at("entities.barrel.Lamp.glow", undefined, 5)] })).toBe(
    "Set Glow on barrel from 1 to 5",
  );
  expect(text({ values: [at("entities.a.overrides.body.Lamp.glow", undefined, 5)] })).toBe(
    "Set Glow on a to 5",
  );
  expect(text({ values: [at("entities.a.overrides.body.Lamp.glow", 5)] })).toBe(
    "Reset Glow on a to prefab value",
  );
});

test("values that belong together are one, and more than one change is only named", () => {
  const xy = [at("entities.b.Transform2D.x", 33, 96), at("entities.b.Transform2D.y", 10, 20)];
  expect(text({ values: xy })).toMatch(/^Set Position on b from 33.*, 10.* to 96.*, 20/);
  expect(text({ values: xy.slice(0, 1) })).toMatch(/^Set Position X on b from 33.* to 96/);
  const two = [...xy, at("entities.c.Transform2D.x", 1, 2)];
  expect(text({ values: two })).toBe("Changed Position on b, c");
  expect(text({ values: [at("entities.b.Offset.x", 1, 2)] })).toBe("Set X on b from 1 to 2");
  expect(text({ values: [at("entities.b.Offset.y", 3, 4)] })).toBe("Set Y on b from 3 to 4");
  const lamps = [at("entities.b.Lamp.glow", 1, 2), at("entities.c.Lamp.glow", 3, 4)];
  expect(text({ values: [at("entities.b.Lamp.count", 5, 6), ...lamps.slice(0, 1)] })).toBe(
    "Changed b: Glow 1 → 2, Count 5 → 6",
  );
  // What a game did to each of them can be different.
  expect(text({ label: "play.writeBack", values: lamps })).toBe(
    "Changed b: Glow 1 → 2; Changed c: Glow 3 → 4",
  );
});

test("what is more than values keeps the name of its command, and a rename says both paths", () => {
  const create = { name: "entity.create", input: { file: FILE, entity: "lamp" } };
  expect(text({ label: "entity.create", commands: [create], changes: 1 })).toBe(
    "Create entity lamp",
  );
  const moves = [{ from: "assets/a.png", to: "assets/b.png" }];
  expect(text({ moves })).toBe("Moved assets/a.png to assets/b.png");
  const rename = { name: "entity.rename", input: { file: FILE, entity: "a", to: "b" } };
  expect(changedEntities(step({ commands: [rename] }))).toEqual({ file: FILE, entities: ["b"] });
});

test("added and deleted files are named by their own path, not by where they wait", () => {
  const add = (...names: string[]) =>
    text({
      label: "asset.add",
      moves: names.map((n) => ({ from: `.takten/files/1/${n}`, to: `assets/${n}` })),
    });
  expect(add("a.png")).toBe("Add file assets/a.png");
  expect(add("a.png", "b.png", "c.png")).toBe("Add file assets/a.png (+2 more)");
  const move = { from: "assets/a.png", to: ".takten/files/2/a.png" };
  const input = { file: move.from, to: move.to };
  const deleted = { label: "asset.delete", commands: [{ name: "asset.delete", input }] };
  expect(text({ ...deleted, moves: [move] })).toBe("Delete file assets/a.png");
  // The notice of undo and the history look for a scene and entities to show.
  expect(changedEntities(step(deleted))).toEqual({ file: null, entities: [] });
});

test("WFC history steps use localized labels instead of raw command names", () => {
  expect(
    text({
      label: "wfc.createRules",
      commands: [{ name: "wfc.createRules", input: { file: "assets/cave.wfc.json" } }],
      changes: 1,
    }),
  ).toBe("Create WFC rules assets/cave");
  expect(
    text({
      label: "wfc.addSamples",
      commands: [{ name: "wfc.addSamples", input: { file: "assets/cave.wfc.json" } }],
      changes: 1,
    }),
  ).toBe("Add WFC sample assets/cave");
  expect(
    text({
      label: "wfc.generate",
      commands: [{ name: "wfc.generate", input: { file: "assets/cave.tilemap.json" } }],
      changes: 1,
    }),
  ).toBe("Generate tiles assets/cave");
});

test("shortName strips .scene, .prefab, .messages and compound .<kind>.json suffixes", () => {
  expect(shortName("scenes/cellar.scene")).toBe("scenes/cellar");
  expect(shortName("prefabs/barrel.prefab")).toBe("prefabs/barrel");
  expect(shortName("locales/en.messages")).toBe("locales/en");
  expect(shortName("assets/cave.tilemap.json")).toBe("assets/cave");
  expect(shortName("assets/hero.png")).toBe("assets/hero.png");
});
