import { expect, test } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  defineComponent,
  defineRelation,
  defineBlueprint,
  entry,
  eid,
  fixedArray,
  i32,
  u32,
} from "@takten/ecs";
import { hashString } from "@takten/math";
import { buildScene, ComponentRegistry, parseDocument } from "./index";
import {
  refreshScenePresentation,
  markPersistent,
  requestScene,
  requestSceneChange,
  sceneSourceOf,
  sceneIdOf,
  SceneInput,
  defineScene,
  enterScene,
  loadScene,
  provideScenes,
  sceneIdentities,
  scenesPlugin,
  type SceneData,
  type CompiledScene,
} from "./runtime";

const Link = defineComponent("Link", { value: u32(0), target: eid() });
const Owner = defineRelation("Owner", { onDeleteTarget: "cascade" });
const file = "dock.scene";
function dock({ id = "rope", parent = 0, value = 4, target = 0, owner = 0 } = {}): SceneData {
  return {
    formatVersion: 1,
    file,
    fields: { Link: { value: "u32", target: "eid" } },
    entities: [
      { id: "anchor", parent: -1, components: {} },
      { id: "boat", parent: -1, components: {} },
      { id, parent, components: { Link: { value, target } }, relations: { Owner: owner } },
    ],
  };
}
function game() {
  return buildTestApp(
    createApp({ maxEntities: 12 }).use(scenesPlugin).component(Link).relation(Owner),
  );
}

function identity(
  data: SceneData,
  form: "direct" | "path" | "embedded" | "compiled" | "custom",
  handle = 0,
) {
  const app = game();
  const resolveAsset = () => handle;
  const compiled = loadScene(data, {
    components: app.components,
    relations: app.relations,
    resolveAsset,
  });
  const layouts = {
    direct: file,
    path: file,
    embedded: data,
    compiled,
    custom: { ...compiled, entities: [...compiled.entities] },
  };
  const mode = defineScene({ id: "play", layout: layouts[form] });
  provideScenes(app, [data, mode], { resolveAsset });
  const instance = form === "direct" ? enterScene(app, file) : enterScene(app, mode);
  const part = data.entities[0]!.id;
  expect(sceneSourceOf(app.world, instance.entities.get(part)!)).toEqual({
    file: data.file,
    entity: part,
  });
  return sceneIdentities(app.world)![0]!;
}

test("the same simulation has one revision across layout forms and ignores overlays and presentation", () => {
  const data = dock();
  const visual = {
    ...data,
    ui: [{ key: "hud", id: "stats", order: 1, props: {} }],
    presentation: { revision: "art", fields: {}, entities: [], links: [] },
  };
  const revision = identity(data, "direct").revision;
  for (const form of ["direct", "path", "embedded", "compiled", "custom"] as const) {
    expect(identity(visual, form)).toEqual({
      kind: form === "direct" ? "layout" : "definition",
      name: form === "direct" ? file : "play",
      file,
      revision,
    });
    for (const edit of [
      { id: "string" },
      { parent: 1 },
      { value: 5 },
      { target: 1 },
      { owner: 1 },
    ]) {
      expect(identity(dock(edit), form).revision).not.toBe(revision);
    }
  }
  const app = game();
  const title = defineScene({ id: "title" });
  provideScenes(app, [title]);
  enterScene(app, title);
  expect(sceneIdentities(app.world)).toEqual([
    { kind: "definition", name: "title", file: null, revision: null },
  ]);
});

test("a compiled simulation identifies the source asset, independent of its local handle", () => {
  const source = (path: string): SceneData => ({
    ...dock(),
    entities: [
      {
        id: "sign",
        parent: -1,
        components: { Link: { value: { asset: "string", path }, target: null } },
      },
    ],
  });
  const first = identity(source("Start"), "embedded", 9);
  expect(identity(source("Start"), "compiled", 10)).toEqual(first);
  expect(identity(source("Finish"), "compiled", 9)).not.toEqual(first);
});

test("references follow the current visit, persistent origins and both recorded transition channels", () => {
  const app = game();
  const mode = defineScene({ id: "play", layout: file });
  const title = defineScene({ id: "title" });
  const next = defineScene({ id: "next" });
  const sampled = defineScene({ id: "sampled" });
  const unrelated = defineScene({ id: "unrelated" });
  const layouts = [title, next, sampled, unrelated, mode, dock()];
  const add = provideScenes(app, layouts);
  const { world } = app;
  const anchor = enterScene(app, mode).entities.get("anchor")!;
  markPersistent(world, anchor);
  const earlier = world.snapshot();
  enterScene(app, title);
  requestScene(world, next);
  requestSceneChange(app, unrelated);
  const input = world.rawResource(SceneInput);
  new DataView(input.buffer, input.byteOffset).setUint32(0, hashString("sampled"), true);
  const before = sceneIdentities(world);
  expect(before!.map((target) => target.name)).toEqual(["next", "play", "sampled", "title"]);
  expect(() => add(dock({ value: 8 }))).toThrow(/dock.scene/);
  expect(() => provideScenes(app, [dock({ id: "other" })])).toThrow(/dock.scene/);
  expect(() => provideScenes(app, [])).toThrow(/dock.scene/);
  expect(sceneIdOf(world, anchor)).toBe("anchor");
  provideScenes(app, layouts.reverse());
  expect(sceneIdentities(world)).toEqual(before);
  world.restore(earlier);
  expect(sceneIdentities(world)!.map((target) => target.name)).toEqual(["play"]);
  expect(world.snapshot()).toEqual(earlier);
});

test("refreshing an embedded scene cannot relabel a persistent part from a direct layout", () => {
  const app = game();
  const direct = dock();
  const embedded = { ...dock(), entities: [{ id: "other", parent: -1, components: {} }] };
  const mode = defineScene({ id: "play", layout: embedded });
  provideScenes(app, [direct, mode]);
  const kept = enterScene(app, file).entities.get("anchor")!;
  markPersistent(app.world, kept);
  enterScene(app, mode);
  const before = sceneIdentities(app.world);
  refreshScenePresentation(app, {
    ...embedded,
    presentation: { revision: "paint", entities: [], fields: {}, links: [] },
  });
  expect(sceneIdOf(app.world, kept)).toBe("anchor");
  expect(sceneIdentities(app.world)).toEqual(before);
});

test("custom compiled layouts preserve fixed-array values and references from built scenes", () => {
  const Channels = defineComponent("Channels", {
    levels: fixedArray(i32(7), 3),
    targets: fixedArray(eid(), 2),
  });
  const registry = new ComponentRegistry().register(Channels);
  const source = {
    entities: {
      a: { Channels: { levels: { "slot-0": 9 }, targets: { "slot-0": "b" } } },
      b: { Channels: {} },
    },
  };
  const documents = new Map([[file, parseDocument(JSON.stringify(source), file, registry)]]);
  const data = buildScene(file, { documents, registry });
  const custom = (levels: readonly number[], targets: readonly number[]): CompiledScene => ({
    file,
    entities: [
      {
        id: "a",
        parent: -1,
        blueprint: defineBlueprint("a", [entry(Channels, { levels })]),
        references: [{ def: Channels, fields: { targets } }],
        relations: [],
      },
      {
        id: "b",
        parent: -1,
        blueprint: defineBlueprint("b", [entry(Channels)]),
        references: [],
        relations: [],
      },
    ],
  });
  const spawn = (layout: SceneData | CompiledScene, channels = Channels) => {
    const app = buildTestApp(createApp({ maxEntities: 4 }).use(scenesPlugin).component(channels));
    const mode = defineScene({ id: "play", layout });
    provideScenes(app, [mode]);
    const { entities } = enterScene(app, mode);
    const a = app.world.get(entities.get("a")!, channels);
    return { levels: a.levels, targets: a.targets, identity: sceneIdentities(app.world) };
  };
  const built = spawn(data);
  expect(built.levels).toEqual([9, 7, 7]);
  expect(spawn(custom([9], [1]))).toEqual(built);
  expect(spawn(custom([9, 7, 7], [1, -1]))).toEqual(built);
  expect(spawn(custom([8], [1])).identity).not.toEqual(built.identity);
  expect(spawn(custom([9], [0])).identity).not.toEqual(built.identity);
  const changedDefaults = defineComponent("Channels", {
    levels: fixedArray(i32(6), 3),
    targets: fixedArray(eid(), 2),
  });
  const changed = spawn(data, changedDefaults);
  expect(changed.levels).toEqual([9, 6, 6]);
  expect(changed.identity).not.toEqual(built.identity);
});
