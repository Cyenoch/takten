import { expect, test } from "bun:test";
import { defineRelation } from "@takten/ecs";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { ComponentRegistry, type ResolvedDocument } from "@takten/scene";
import { Transform2D, transformPlugin } from "@takten/transform";

import { liveDocument } from "./live";

const source: ResolvedDocument = {
  file: "a.scene",
  entities: new Map(),
  instances: new Map(),
  root: null,
  diagnostics: [],
};

test("a relation shows the entity it leads to now", () => {
  const HeldBy = defineRelation("HeldBy");
  const app = buildTestApp(createApp().use(transformPlugin).relation(HeldBy));
  const { world } = app;
  const [lamp, hook] = [world.spawn(), world.spawn()];
  world.relate(lamp, HeldBy, hook);
  const registry = new ComponentRegistry().relation(HeldBy);
  const stableIds = new Map([
    [lamp, "lamp"],
    [hook, "hook"],
  ]);
  const { entities } = liveDocument(app, registry, stableIds, source);
  expect(entities.get("lamp")?.components).toEqual({ HeldBy: { target: "hook" } });
  expect(entities.get("hook")?.components).toEqual({});
});

test("the running entities are all there when the world is full", () => {
  const app = buildTestApp(createApp({ maxEntities: 3 }).use(transformPlugin));
  for (let x = 1; x <= 3; x++) app.world.add(app.world.spawn(), Transform2D, { x });
  const registry = new ComponentRegistry().register(Transform2D);
  const { entities } = liveDocument(app, registry, new Map(), source);
  expect([...entities.values()].map((e) => e.components["Transform2D"]?.["x"])).toEqual([1, 2, 3]);
});
