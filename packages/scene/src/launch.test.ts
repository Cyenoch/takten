import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Schema } from "effect";

import {
  SCENE_DATA_VERSION,
  currentSceneContext,
  defineScene,
  enterScene,
  provideScenes,
  registerScene,
  resolveSceneLaunch,
  sceneRequest,
  scenesPlugin,
} from "./runtime";

const file = "rooms/arena.scene";
const arena = { file, formatVersion: SCENE_DATA_VERSION, entities: [], fields: {} } as const;
const title = defineScene({ id: "title" });
const battle = defineScene({
  id: "battle",
  layout: file,
  params: Schema.Struct({ difficulty: Schema.Int, boss: Schema.String }),
});
const training = defineScene({ id: "training", layout: file });
const embedded = defineScene({ id: "intro", layout: { file: "inline.scene", entities: [] } });
const definitions = [title, battle, training, embedded];

test("scene selection distinguishes modes, layout-only play and code or embedded starts", () => {
  const resolve = (target: Parameters<typeof resolveSceneLaunch>[2]) =>
    resolveSceneLaunch(definitions, [file], target, "direct");
  expect(resolve(file)).toEqual({ intent: "direct", kind: "layout", file });
  expect(resolve({ id: "title" })).toEqual({ intent: "direct", kind: "definition", id: "title" });
  expect(resolve({ id: "intro" })).toMatchObject({ layout: "inline.scene", embedded: true });
  expect(resolve({ id: "battle", params: { difficulty: 2, boss: "hydra" } })).toEqual({
    intent: "direct",
    kind: "definition",
    id: "battle",
    layout: file,
    params: { boss: "hydra", difficulty: 2 },
    paramsJson: '{"boss":"hydra","difficulty":2}',
  });
  expect(() => resolve({ modeFor: file })).toThrow(/battle.*training.*layout-only/);
  expect(() => resolve({ id: "battle", params: { difficulty: "easy" } })).toThrow(/difficulty/);
  expect(() => resolve({ id: "training", params: {} })).toThrow(/training.*params/);
  expect(() => resolve({ id: "unknown" })).toThrow(/unknown/);
});

test("direct launch replay feeds the schema its original encoded arguments", () => {
  const scene = defineScene({ id: "chapter", params: Schema.NumberFromString });
  const target = { id: scene.id, params: "2" };
  const launch = resolveSceneLaunch([scene], [], target, "direct");
  expect(launch).toMatchObject({ params: 2, paramsJson: "2" });
  expect(sceneRequest(launch)).toEqual(target);
});

test("bad registrations and missing layouts leave the active scene intact", () => {
  const app = buildTestApp(createApp().use(scenesPlugin));
  provideScenes(app, [title, arena]);
  enterScene(app, title);
  const active = currentSceneContext(app);
  registerScene(app, title);
  const other = defineScene({ id: "title", layout: file });
  expect(() => registerScene(app, other)).toThrow(/title.*title/);
  expect(() => enterScene(app, other)).toThrow(/title/);
  expect(() => registerScene(app, defineScene({ id: file }))).toThrow(/layout.*arena.scene/);
  expect(() => resolveSceneLaunch([title, other], [file], file, "direct")).toThrow(
    /scenes\[0\].*scenes\[1\]/,
  );
  const missing = defineScene({ id: "lost", layout: "gone.scene" });
  registerScene(app, missing);
  expect(() => enterScene(app, missing)).toThrow(/gone.scene/);
  expect(() => resolveSceneLaunch([missing], [], { id: "lost" }, "project")).toThrow(
    /lost.*gone.scene/,
  );
  expect(() => enterScene(app, "title")).toThrow(/title/);
  expect(currentSceneContext(app)).toBe(active);
  expect(active?.disposed).toBe(false);
});
