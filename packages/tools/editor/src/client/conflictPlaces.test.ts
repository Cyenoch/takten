import { defineComponent, i32 } from "@takten/ecs";
import { ComponentRegistry, parseDocument, resolveDocument } from "@takten/scene";
import { expect, test } from "bun:test";

import type { ConflictPlace } from "@takten/session";

import { describePlace } from "./conflictPlaces";
import type { EditorService } from "./editor";

const registry = new ComponentRegistry().register(defineComponent("Health", { hp: i32(10) }));
const ROOM = "scenes/room.scene";
const MOTH = "prefabs/moth.prefab";
const read = (file: string, document: object) =>
  [file, parseDocument(JSON.stringify(document), file, registry)] as const;
const documents = new Map([
  read(MOTH, { root: "body", entities: { body: { Health: {} } } }),
  read(ROOM, { entities: { barrel: { Health: {} }, moth: { prefab: "prefabs/moth" } } }),
]);
const editor = {
  registry,
  connection: { state: { documents, data: new Map() } },
  nameOf: (_: string, id: string) => id,
  sourceDocument: (file: string) => resolveDocument(documents, registry, file),
} as unknown as EditorService;
const text = (path: string, sides: Pick<ConflictPlace, "editor" | "disk">) => {
  const place = describePlace(editor, ROOM, { path: path.split("."), ...sides });
  return [place.title, place.editor, place.disk];
};

test("each side says its value, and what stands for one that is not written", () => {
  const title = "barrel · Health · Hp";
  expect(text("entities.barrel.Health.hp", { editor: 3, disk: 5 })).toEqual([title, "3", "5"]);
  expect(text("entities.barrel.Health.hp", { disk: 5 })).toEqual([title, "10", "5"]);
  expect(text("entities.moth.overrides.body.Health.hp", { editor: 3 })).toEqual([
    "moth/body · Health · Hp",
    "3",
    "Prefab Value",
  ]);
});

test("a whole entity or component is kept or deleted, also if a prefab has it", () => {
  const [kept, deleted] = ["Present", "Removed"];
  expect(text("entities.barrel", { disk: {} })).toEqual(["barrel", deleted, kept]);
  expect(text("entities.barrel.Health", { editor: {} })).toEqual([
    "barrel · Health",
    kept,
    deleted,
  ]);
  const changed = { overrides: { Health: { hp: 3 } } };
  expect(text("entities.moth.removed.body", { editor: true, disk: changed })).toEqual([
    "moth/body",
    deleted,
    kept,
  ]);
  expect(text("entities.moth.removed.body.Health", { editor: {}, disk: true })).toEqual([
    "moth/body · Health",
    kept,
    deleted,
  ]);
});

test("of two parts with one id, each side says whether it is the one of the prefab", () => {
  const own = { added: { parent: "body", Health: {} } };
  const changed = { overrides: { Health: { hp: 3 } } };
  expect(text("entities.moth.removed.eye", { editor: own, disk: changed })).toEqual([
    "moth/eye",
    "Standalone Entity",
    "Prefab Value",
  ]);
  const component = { editor: { overrides: { hp: 3 } }, disk: { added: { hp: 4 } } };
  expect(text("entities.moth.removed.body.Health", component)).toEqual([
    "moth/body · Health",
    "Prefab Value",
    "Present",
  ]);
});

test("an entity that is an instance on one side only says so", () => {
  const sides = { editor: { Health: {} }, disk: { prefab: "prefabs/moth" } };
  expect(text("entities.barrel", sides)).toEqual(["barrel", "Standalone Entity", "Prefab moth"]);
});
