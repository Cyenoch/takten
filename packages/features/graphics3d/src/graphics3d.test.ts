import { expect, test } from "bun:test";
import { Assets, assetsPlugin, resolveFileAsset } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { authoring as camera } from "@takten/camera/authoring";
import { createApp, FRAME_ORDER } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { createWorld, type World } from "@takten/ecs";
import { headlessRender, Render } from "@takten/render";
import { compileScene, ComponentRegistry, parseDocument, spawnScene } from "@takten/scene";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform3D,
  ChildOf,
  sampleTransform3D,
  Transform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
import { authoring as transform } from "@takten/transform/authoring";

import { authoring } from "./authoring";
import {
  graphics3D,
  Model3D,
  ModelAnimation3D,
  Outline3D,
  OutlineSelection3D,
  replaceTerrainSource,
  tryTerrainSource,
  sampleModelAnimation3D,
  terrainSource,
} from "./index";

const base = [transformPlugin, assetsPlugin, spritePlugin, cameraPlugin];
const options = { maxEntities: 8, seed: 1, stepRate: 4, rollback: true, deterministic: true };

test("graphics and simulation share transform history across registration orders and deferred defaults", () => {
  const simulation = transform3D();
  const views = transform3D({ storage: "presentation" });
  for (const storage of ["simulation", "presentation"] as const) {
    const graphics = graphics3D({ storage });
    const make = (defaults = [transformPlugin, assetsPlugin, spritePlugin, cameraPlugin]) =>
      createApp({ ...options, presentationEntities: 4, defaultPlugins: defaults });
    const configurations = [
      make().use(simulation).use(graphics),
      make().use(graphics).use(transform3D()).use(simulation),
      make([...base, simulation]).use(graphics),
      make([...base, graphics, simulation, views]),
    ];
    for (const config of configurations) {
      const app = buildTestApp(config);
      expect(config.has("transform3D")).toBe(true);
      expect(app.components.has(Model3D.name)).toBe(storage === "simulation");
      expect(app.presentationComponents.has(Model3D.name)).toBe(true);
      expect(app.components.has(Outline3D.name)).toBe(storage === "simulation");
      expect(app.presentationComponents.has(Outline3D.name)).toBe(true);
      const body = app.world.spawn();
      const visual = app.presentation.spawn();
      expect(body).toBe(visual);
      addTransform3D(app.world, body, { x: 3 });
      addTransform3D(app.presentation, visual, { x: 7 });
      app.step();
      app.frame(0);
      expect(sampleTransform3D(app.world, body, 0).m03).toBe(3);
      expect(sampleTransform3D(app.presentation, visual, 0).m03).toBe(7);
    }
  }
});

test("merged preview propagates the local visual branch without overwriting simulation history", () => {
  const app = buildTestApp(
    builder()
      .use(graphics3D({ storage: "presentation" }))
      .use(transform3D())
      .includePresentationComponentsInPreview()
      .system(
        "update",
        "move",
        ({ world }) =>
          () =>
            world.set(body, Transform3D, { x: 8 }),
      ),
  );
  const world = app.world;
  const body = world.spawn(),
    child = world.spawn();
  addTransform3D(world, body);
  world.relate(child, ChildOf, body);
  addTransform3D(world, child, { x: 2 });
  app.step();
  app.frame(0);
  expect(sampleTransform3D(world, child, 0.5).m03).toBe(6);
});

function builder() {
  return createApp(options)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin);
}

test("a preview can replace, restore and delete a terrain without changing another app", () => {
  const ridge = { columns: 1, rows: 1, width: 2, depth: 2, heights: [0, 1, 2, 3] };
  const painted = { ...ridge, colors: [0x40ad35, 0xffffff, 0xffffff, 0xffffff] };
  const plugin = graphics3D({ terrain: Object.freeze({ ridge, other: ridge }) });
  const preview = buildTestApp(builder().use(plugin));
  const play = buildTestApp(builder().use(plugin));
  replaceTerrainSource(preview, "ridge", painted);
  expect(terrainSource(preview, "ridge")).toBe(painted);
  expect(tryTerrainSource(preview, "ridge")).toBe(painted);
  expect(terrainSource(play, "ridge")).toBe(ridge);
  replaceTerrainSource(preview, "ridge", ridge);
  expect(terrainSource(preview, "ridge")).toBe(ridge);
  replaceTerrainSource(preview, "ridge", undefined);
  expect(tryTerrainSource(preview, "ridge")).toBeUndefined();
  expect(() => terrainSource(preview, "ridge")).toThrow(/Terrain3D.source ridge/);
  expect(terrainSource(preview, "other")).toBe(ridge);
  expect(terrainSource(play, "ridge")).toBe(ridge);
  const blank = buildTestApp(builder().use(graphics3D()));
  replaceTerrainSource(blank, "new.terrain.json", painted);
  expect(terrainSource(blank, "new.terrain.json")).toBe(painted);
});

test("offline discovery and both renderer orders expose the same spatial components", () => {
  const explicit = builder().use(graphics3D()).use(headlessRender());
  const seeded = createApp({ ...options, defaultPlugins: [...base, headlessRender()] }).use(
    graphics3D(),
  );
  for (const config of [explicit, seeded]) {
    expect(config.has("graphics3D")).toBe(true);
    expect(config.hasComponent("Model3D")).toBe(true);
    expect(config.checkCapabilities()).toBeUndefined();
    expect(config.serviceCapabilities(Render)?.extra?.["graphics3DInspection"]).toBe(true);
    const app = buildTestApp(config);
    expect(app.get(Render).spatial.kind).toBe("inspection");
    expect(app.components.has("Transform3D")).toBe(true);
    expect(app.components.has("Camera3D")).toBe(true);
    expect(app.components.has("ModelAnimation3D")).toBe(true);
  }
});

test("a compiled scene starts a model at its authored time and resolves the visual handle", () => {
  const app = buildTestApp(builder().use(graphics3D()));
  const assets = app.get(Assets);
  const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(
    transform,
    camera,
    authoring,
  );
  const file = "actor.scene";
  const doc = parseDocument(
    JSON.stringify({
      entities: {
        actor: {
          Transform3D: {},
          Model3D: { source: "actor.glb", scene: "Main" },
          ModelAnimation3D: {
            clip: "Idle",
            clip2: "Wave",
            seconds: 0.25,
            seconds2: 1,
            playing2: false,
            weight: 1,
          },
        },
      },
    }),
    file,
    registry,
  );
  const scene = compileScene(file, {
    registry,
    documents: new Map([[file, doc]]),
    resolveAsset: (kind, path) => resolveFileAsset(assets, kind, path),
  });
  app.step();
  const world = app.world;
  const actor = spawnScene(world, scene).entities.get("actor")!;
  expect(world.getField(actor, Model3D, "source")).toBe(assets.asset("model3d", "actor.glb"));
  app.step();
  const sample = (duration: (name: string) => number | undefined) =>
    sampleModelAnimation3D(app, world, actor, 1, duration);
  expect(sample((name) => (name === "Idle" ? 1 : 2))).toEqual({
    clip: "Idle",
    seconds: 0.5,
    clip2: "Wave",
    seconds2: 1,
    weight: 1,
  });
  expect(() => sample((name) => (name === "Idle" ? 1 : undefined))).toThrow(
    /ModelAnimation3D.clip2.*Wave/,
  );
  world.set(actor, ModelAnimation3D, { weight: 0 });
  expect(sample(() => 2)?.weight).toBe(0);
  expect(() => sample(() => undefined)).toThrow(/ModelAnimation3D.clip\b.*Idle/);
});

test("late selection and missing prerequisites fail during registration", () => {
  expect(() => builder().use(headlessRender()).use(graphics3D())).toThrow(
    /graphics3D.*before.*render/,
  );
  expect(() => createApp().use(graphics3D())).toThrow(/requires/);
  expect(() =>
    buildTestApp(
      builder()
        .use(graphics3D({ storage: "presentation" }))
        .use(headlessRender()),
    ),
  ).toThrow(/presentationEntities/);
});

test("a transform-only simulation can run without assets or a renderer", () => {
  const app = buildTestApp(createApp(options).use(transform3D()));
  app.step();
  expect(app.components.has("Transform3D")).toBe(true);
  expect(app.components.has("Model3D")).toBe(false);
});

test("a presentation-only model follows scaled frame time without changing a room snapshot", () => {
  const create = () => createApp({ ...options, presentationEntities: 4, defaultPlugins: base });
  const control = buildTestApp(create().use(headlessRender()));
  const sampled: (number | undefined)[] = [];
  const app = buildTestApp(
    create()
      .presentationFrame("socket", () => () => sampled.push(pose()?.seconds), FRAME_ORDER.sockets)
      .use(graphics3D({ storage: "presentation" }))
      .use(headlessRender()),
  );
  expect(app.components.has("Model3D")).toBe(false);
  const world = app.presentation;
  const actor = animate(world);
  const pose = () => sampleModelAnimation3D(app, world, actor, 0, () => 1);
  const slow = app.time.hold(0.5);
  app.frame(0.25);
  slow.release();
  expect(pose()?.seconds).toBe(0.125);
  const freeze = app.time.hold(0);
  app.frame(0.25);
  freeze.release();
  expect(pose()?.seconds).toBe(0.125);
  expect(sampled).toEqual([0.125, 0.125]);
  expect(app.world.snapshot()).toEqual(control.world.snapshot());
  expect(app.world.stateHash()).toBe(control.world.stateHash());
  world.remove(actor, ModelAnimation3D);
  expect(pose()).toBeUndefined();
  world.add(actor, ModelAnimation3D, { clip: "New", seconds: 0.5 });
  expect(pose()?.seconds).toBe(0.5);
});

test("the editor can preview presentation components in its single World", () => {
  const app = buildTestApp(
    builder()
      .use(graphics3D({ storage: "presentation" }))
      .use(headlessRender())
      .includePresentationComponentsInPreview(),
  );
  const actor = animate(app.world);
  app.frame(0.125);
  expect(sampleModelAnimation3D(app, app.world, actor, 0, () => 1)?.seconds).toBe(0.125);
});

test("single-stepping advances both Worlds once and resuming keeps the selected pose", () => {
  const app = buildTestApp(
    createApp({ ...options, defaultPlugins: base, presentationEntities: 8 })
      .use(graphics3D())
      .use(headlessRender()),
  );
  const actor = animate(app.world);
  const portrait = animate(app.presentation);
  function frame(seconds: number) {
    const { alpha } = app.frame(seconds);
    return [
      sampleModelAnimation3D(app, app.world, actor, alpha, () => 2)?.seconds,
      sampleModelAnimation3D(app, app.presentation, portrait, alpha, () => 2)?.seconds,
    ];
  }
  expect(frame(0.375)).toEqual([0.125, 0.375]);
  app.setExecutionPhase("paused_idle");
  expect(frame(1)).toEqual([0.25, 0.375]);
  app.setExecutionPhase("stepping_once");
  app.step();
  app.notifyTimelineSeek(1);
  expect(frame(1)).toEqual([0.5, 0.625]);
  expect(frame(1)).toEqual([0.5, 0.625]);
  app.setExecutionPhase("playing");
  app.time.hold(0.5);
  expect(frame(0.25)).toEqual([0.5, 0.75]);
  expect(frame(0.5)).toEqual([0.625, 1]);
});

function animate(world: World) {
  const actor = world.spawn();
  world.add(actor, Model3D, { source: 1 });
  world.add(actor, ModelAnimation3D, {
    clip: "Walk",
    clip2: "Walk",
    seconds2: 0.25,
    speed2: -1,
    weight: 0.4,
  });
  world.flush();
  return actor;
}

test("late loading, repeated views, speed changes and rollback sample two independent clocks", () => {
  const app = buildTestApp(builder().use(graphics3D()).use(headlessRender()));
  const { world } = app;
  app.step();
  const actor = animate(world);
  const pose = (alpha: number, duration = 1) =>
    sampleModelAnimation3D(app, world, actor, alpha, () => duration);
  expect(pose(0)?.seconds).toBe(0);
  app.step();
  app.step();
  const snapshot = world.snapshot();
  const hash = world.stateHash();
  const shown = { clip: "Walk", clip2: "Walk", seconds: 0.375, seconds2: 0.875, weight: 0.4 };
  expect(pose(0.5)).toEqual(shown);
  expect(pose(0.5)).toEqual(shown);
  expect(world.stateHash()).toBe(hash);
  world.set(actor, ModelAnimation3D, { speed: 2, mode: "clamp", playing2: false, seconds2: 0.6 });
  app.step();
  expect(pose(0.5)).toMatchObject({ seconds: 0.75, seconds2: 0.6 });
  app.step();
  expect(pose(1)).toMatchObject({ seconds: 1, seconds2: 0.6 });
  expect(pose(1, 0)).toMatchObject({ seconds: 0, seconds2: 0 });
  world.restore(snapshot);
  expect(pose(0)).toMatchObject({ seconds: 0.5, seconds2: 0.75 });
  app.step();
  expect(pose(0.5)).toMatchObject({ seconds: 0.625, seconds2: 0.625 });
  app.setExecutionPhase("paused_idle");
  expect(pose(0)).toMatchObject({ seconds: 0.75, seconds2: 0.5 });
  world.set(actor, ModelAnimation3D, { clip2: "" });
  expect(pose(0)?.weight).toBe(0);
  world.set(actor, ModelAnimation3D, { clip: "" });
  expect(pose(0)).toBeUndefined();
});

test("live outlines inherit along the selected World and follow reparenting and restore", () => {
  const app = buildTestApp(builder().use(graphics3D()));
  const world = app.world;
  const parent = world.spawn();
  const group = world.spawn();
  const prop = world.spawn();
  const other = world.spawn();
  world.relate(group, ChildOf, parent);
  world.relate(prop, ChildOf, group);
  world.add(parent, Outline3D, { scope: "subtree", color: 0x3fae95, priority: 9 });
  world.add(group, Outline3D, { part: "handle", widthPixels: 2.5 });
  world.flush();
  const saved = world.snapshot();
  const selection = new OutlineSelection3D(world);
  const active = selection.sync();
  expect(active.get(group)).toMatchObject({ owner: group, part: "handle", widthPixels: 2.5 });
  expect(active.get(prop)).toMatchObject({ owner: parent, color: 0x3fae95, occludedOpacity: 0 });
  expect(active.has(other)).toBe(false);
  world.set(group, Outline3D, { scope: "subtree" });
  expect(selection.sync().get(prop)?.owner).toBe(group);
  world.relate(prop, ChildOf, other);
  expect(selection.sync().has(prop)).toBe(false);
  world.restore(saved);
  expect(selection.sync().get(prop)?.owner).toBe(parent);
  world.remove(parent, Outline3D);
  expect(selection.sync().has(prop)).toBe(false);
  world.set(group, Outline3D, { opacity: 0 });
  expect(selection.sync().size).toBe(0);
  world.set(group, Outline3D, { occludedOpacity: 1 });
  expect(selection.sync().get(group)?.occludedOpacity).toBe(1);
  world.set(group, Outline3D, { widthPixels: 128 });
  expect(() => selection.sync()).toThrow(`entity ${group} Outline3D.widthPixels`);
});

test("a snapshot restores the outfit, clip selectors and selected scene", () => {
  const world = createWorld({ maxEntities: 4, components: [Model3D, ModelAnimation3D] });
  const actor = world.spawn();
  world.add(actor, Model3D, { source: 12, scene: "主场景", outfit: 0x80000001 });
  world.add(actor, ModelAnimation3D, { clip: "Walk", clip2: "Run", weight: 0.25 });
  world.flush();
  const snapshot = world.snapshot();
  world.set(actor, Model3D, { scene: "", outfit: 2 });
  world.set(actor, ModelAnimation3D, { clip: "", clip2: "", weight: 0 });
  world.restore(snapshot);
  expect(world.getField(actor, Model3D, "scene")).toBe("主场景");
  expect(world.getField(actor, Model3D, "outfit")).toBe(0x80000001);
  expect(world.getField(actor, ModelAnimation3D, "clip")).toBe("Walk");
  expect(world.getField(actor, ModelAnimation3D, "clip2")).toBe("Run");
  expect(world.getField(actor, ModelAnimation3D, "weight")).toBe(0.25);
  world.dispose();
});
