import { expect, test } from "bun:test";
import { bool, defineComponent, eid, f32 } from "@takten/ecs";
import { ComponentRegistry, defineAuthoring, parseDocument, resolveWithSources } from "./index";

test("field trace keeps defaults, variant and nested overrides, including explicit falsy values", () => {
  const Lamp = defineComponent("Lamp", { range: f32(10), on: bool(true), target: eid() });
  const registry = new ComponentRegistry().use(defineAuthoring({ components: [[Lamp]] }));
  const files = {
    "lamp.prefab": { root: "bulb", entities: { bulb: { Lamp: { range: 12 } } } },
    "bright.prefab": { base: "lamp", overrides: { bulb: { Lamp: { range: 20 } } } },
    "pair.prefab": { root: "left", entities: { left: { prefab: "bright" } } },
    "room.scene": {
      entities: {
        pair: {
          prefab: "pair",
          overrides: {
            "left/bulb": { Lamp: { range: 0, on: false } },
          },
        },
      },
    },
  };
  const documents = new Map(
    Object.entries(files).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );
  const room = resolveWithSources(documents, registry, "room.scene");
  const range = room.field("pair/left/bulb", "Lamp", "range");
  expect(range).toMatchObject({ effective: 0, inherited: 20 });
  expect(range.sources.map((s) => [s.kind, s.value])).toEqual([
    ["default", 10],
    ["local", 12],
    ["variant", 20],
    ["override", 0],
  ]);
  expect(range.sources.at(-1)).toMatchObject({
    file: "room.scene",
    entity: "pair/left/bulb",
    path: "/entities/pair/overrides/left~1bulb/Lamp/range",
  });
  expect(room.field("pair", "Lamp", "on")).toMatchObject({ effective: false, inherited: true });
  expect(room.field("pair", "Lamp", "target")).toMatchObject({ effective: null, inherited: null });
  expect(
    resolveWithSources(documents, registry, "lamp.prefab").field("bulb", "Lamp", "range"),
  ).not.toHaveProperty("inherited");
});
