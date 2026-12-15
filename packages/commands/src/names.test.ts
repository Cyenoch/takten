import { expect, test } from "bun:test";

import { defineComponent, fixedArray, u32, u8 } from "@takten/ecs";
import { ComponentRegistry, parseDocument, serializeDocument } from "@takten/scene";

import { CommandError, EditSession } from "./index";

const Look = defineComponent("Look", { layer: u8(0), mask: u32(0), trail: fixedArray(u8(0), 2) });
const registry = new ComponentRegistry({ names: { layer: ["world", "actors", "ui"] } }).register(
  Look,
  {
    fields: {
      layer: { names: "layer" },
      mask: { names: "layer", bits: true },
      trail: { names: "layer" },
    },
  },
);

const ROOM = "room.scene";
const HERO = "hero.prefab";
// Written while the layer was still called "actor".
const files = {
  [HERO]: { root: "r", entities: { r: { Look: { layer: "actor", trail: { a: "actor" } } } } },
  [ROOM]: {
    entities: {
      h: { prefab: "hero", overrides: { r: { Look: { mask: "actor ui" } } } },
      w: { Look: { layer: "world", mask: "actor actors" } },
    },
  },
};
const documents = new Map(
  Object.entries(files).map(([file, raw]) => [
    file,
    parseDocument(JSON.stringify(raw), file, registry),
  ]),
);
const texts = (session: EditSession) =>
  [...session.documents].map(([file, doc]) => serializeDocument(doc, file, registry));

test("renaming a layer rewrites every document as one undo step", () => {
  const session = new EditSession({ registry, documents });
  const unknown = () => session.resolve(ROOM).diagnostics.filter((d) => d.code === "unknown-name");
  expect(unknown()).toHaveLength(4);
  const before = texts(session);

  const input = { names: "layer", from: "actor", to: "actors" };
  session.run("names.rename", input, "user:a");
  expect(session.history).toHaveLength(1);
  expect(unknown()).toEqual([]);
  expect(texts(session).map((text) => JSON.parse(text))).toEqual([
    { root: "r", entities: { r: { Look: { layer: "actors", trail: { a: "actors" } } } } },
    {
      entities: {
        h: { prefab: "hero", overrides: { r: { Look: { mask: "actors ui" } } } },
        w: { Look: { layer: "world", mask: "actors" } },
      },
    },
  ]);
  session.undo("user:a");
  expect(texts(session)).toEqual(before);

  const error = (to: string) => {
    try {
      session.run("names.rename", { ...input, to }, "user:a");
    } catch (thrown) {
      return thrown instanceof CommandError ? thrown.message : String(thrown);
    }
    return "";
  };
  expect(error("actor")).toMatch(/there is no layer "actor"; add it in the code first/);
  expect(session.history).toHaveLength(1);
});
