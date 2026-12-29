import { Model3D, Light3D } from "../../features/graphics3d/src/index";
import { Collider3D } from "../../features/physics3d/src/index";
import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { defineComponent, defineRelation, eid, NULL_ENTITY, u32, With } from "@takten/ecs";
import { hashString } from "@takten/math";
import {
  transform3D,
  GlobalTransform3D,
  Transform3D,
  PrevTransform3D,
  refreshTransform3D,
  sampleTransform3D,
} from "@takten/transform";
import { Deferred, Effect } from "effect";
import { EditSession, explainField } from "../../commands/src/index";
import {
  SceneInput,
  contentHash,
  refreshScenePresentation,
  preparePrefabSpawn,
  loadPrefab,
  serializeDocument,
  buildScene,
  ComponentRegistry,
  decodeDocument,
  resolveWithSources,
  resolveDocument,
  type SourceDocument,
  currentSceneContext,
  parseDocument,
  enterScene,
  provideScenes,
  scenesPlugin,
  configurePrefabBindings,
  compilePrefab,
  spawnPrefabPart,
  spawnPrefab,
  sceneEntitiesFor,
  presentationOf,
  presentationPart,
  presentationTransform3D,
  sourceOfPresentation,
  requestSceneChange,
  markPersistent,
  SceneMember,
  despawnInstance,
} from "./index";
const Tint = defineComponent("Tint", { color: u32(1), target: eid() });
const registry = new ComponentRegistry().register(Transform3D).register(Tint);
const base = {
  root: "body",
  entities: {
    body: {
      Transform3D: { x: 3 },
      Tint: { color: 9 },
      presentation: { components: { Tint: { color: 2, target: "bulb" } } },
    },
    bulb: { parent: "body", domain: "presentation", Transform3D: { y: 2 }, Tint: {} },
  },
};
function documentsFor(files: Record<string, unknown>) {
  return new Map<string, SourceDocument>(
    Object.entries(files).map(([file, raw]) => [file, decodeDocument(raw, file, registry)]),
  );
}
function color(value: number) {
  return { presentation: { components: { Tint: { color: value } } } };
}
test("nested variants resolve shared components by domain and reindex both plans", () => {
  const documents = documentsFor({
    "lamp.prefab": base,
    "gold.prefab": { base: "lamp", overrides: { body: color(3) } },
    "rig.prefab": {
      root: "lamp",
      entities: { lamp: { prefab: "gold", overrides: { body: color(4) } } },
    },
    "room.scene": {
      entities: {
        rig: { prefab: "rig", overrides: { "lamp/body": color(5) } },
        a: { Tint: { target: "rig" } },
      },
    },
  });
  const trace = resolveWithSources(documents, registry, "room.scene").field(
    "rig/lamp/body",
    "Tint",
    "color",
    "presentation",
  );
  expect(trace.sources.map((s) => s.value)).toEqual([1, 2, 3, 4, 5]);
  expect(trace.inherited).toBe(4);
  const plan = buildScene("room.scene", { documents, registry });
  expect(plan.entities.map((e) => e.id)).toEqual(["a", "rig/lamp/body"]);
  expect(plan.entities[0]!.components.Tint!.target).toBe(1);
  expect(plan.entities[1]!.components.Tint!.color).toBe(9);
  expect(plan.presentation!.entities[0]!.components.Tint).toMatchObject({ color: 5, target: 1 });
  expect(plan.presentation!.entities[1]!.parent).toBe(0);
});

test("presentation additions and removals report the exact shadowed and missing components", () => {
  const documents = documentsFor({
    "lamp.prefab": base,
    "room.scene": {
      entities: {
        light: {
          prefab: "lamp",
          added: { body: color(5) },
          removed: { body: { presentation: { components: { Transform3D: true } } } },
        },
      },
    },
  });
  expect(
    resolveDocument(documents, registry, "room.scene").diagnostics.map(({ code, path }) => [
      code,
      path,
    ]),
  ).toEqual([
    ["shadowed-component", "/entities/light/added/body/presentation/components/Tint"],
    ["orphan-removed", "/entities/light/removed/body/presentation/components/Transform3D"],
  ]);
});

const lamp = "lamp.prefab";
const rig = "rig.prefab";
const room = "room.scene";
const empty = "empty.scene";
const docs = documentsFor({
  [lamp]: base,
  [rig]: {
    root: "root",
    dynamicBinding: { sources: ["root", "left/body"], appearances: ["night"] },
    entities: {
      root: { Transform3D: { scaleX: 2 }, ...color(1) },
      left: { parent: "root", prefab: "lamp" },
    },
  },
  [room]: {
    entities: { rig: { prefab: "rig" }, sky: { domain: "presentation", Transform3D: { y: 10 } } },
  },
  [empty]: { entities: {} },
});
const build = (file: string) => buildScene(file, { documents: docs, registry });
const config = { documents: docs, registry, resolveAsset: () => 0 };
const compiled = compilePrefab(rig, config);
function host(rendered = true, prefab: typeof compiled = compiled) {
  const builder = createApp({ maxEntities: 32, ...(rendered && { presentationEntities: 48 }) })
    .use(scenesPlugin)
    .use(transform3D())
    .component(Tint);
  const component = configurePrefabBindings(builder, [prefab])!;
  const app = buildTestApp(builder);
  provideScenes(app, [build(room), build(empty)]);
  return { app, component };
}

test("authored display transforms match a fresh scene through visual parents and game anchors", () => {
  const documents = documentsFor({
    [room]: {
      entities: {
        root: { Transform3D: { x: 3, scaleY: 2, qx: 1, qw: 1 } },
        group: { parent: "root" },
        mount: { parent: "group", Transform3D: { y: 2 }, ...color(3) },
        visual: { domain: "presentation", parent: "mount", Transform3D: { z: 4, scaleX: -3 } },
        child: { domain: "presentation", parent: "visual", Transform3D: { x: 5 } },
        free: {
          domain: "presentation",
          Transform3D: { y: -1.25, qy: 0.5, qw: 0.8660254037844385 },
        },
      },
    },
  });
  const scene = buildScene(room, { documents, registry });
  const before = JSON.stringify(scene);
  const poses = scene.presentation!.entities.map((_, index) =>
    presentationTransform3D(scene, index),
  );
  expect(JSON.stringify(scene)).toBe(before);
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(scenesPlugin)
      .use(transform3D())
      .component(Tint),
  );
  provideScenes(app, [scene]);
  const visit = enterScene(app, room);
  app.frame(0);
  for (const [index, { id }] of scene.presentation!.entities.entries()) {
    const part = presentationPart(app, visit, id)!;
    expect(poses[index]).toEqual(sampleTransform3D(app.presentation, part, 1));
  }
});

test("reconcile static, persistent and caller displays by visit and full generation across recorded switches and restore", () => {
  const { app } = host();
  const { world, presentation } = app;
  const unrelated = presentation.spawn();
  presentation.add(unrelated, Transform3D, { x: 99 });
  const first = enterScene(app, room);
  const entities = sceneEntitiesFor<"rig/left/body">(room)(first);
  const part = entities.require(world, "rig/left/body");
  expect(entities.get(presentation, "rig/left/body")).toBeUndefined();
  const caller = spawnPrefab(app, compiled, undefined, undefined, { ownership: "caller" });
  world.flush();
  const archived = world.snapshot();
  app.frame(0);
  const light = presentationOf(app, part, "rig/left/bulb")!;
  expect(sourceOfPresentation(app, light.displayed)).toEqual(light);
  expect(presentation.getField(light.displayed, GlobalTransform3D, "m03")).toBe(6);
  expect(presentation.getField(light.displayed, GlobalTransform3D, "m13")).toBe(2);
  expect(presentation.getField(unrelated, GlobalTransform3D, "m03")).toBe(99);
  const sky = presentationPart(app, first, "sky")!;
  expect(presentation.getField(sky, GlobalTransform3D, "m13")).toBe(10);
  expect(sourceOfPresentation(app, sky)).toBeUndefined();
  markPersistent(world, part);
  requestSceneChange(app, empty);
  app.step();
  app.frame(0);
  expect(presentationOf(app, part)).toBeDefined();
  expect(presentationOf(app, caller.root)?.owner).toBe("caller");
  expect(presentation.isAlive(sky)).toBe(false);
  expect(entities.get(world, "rig/left/body")).toBeUndefined();
  expect(() => entities.require(world, "rig/left/body")).toThrow(
    /room.scene.*visit.*rig\/left\/body/,
  );
  world.restore(archived);
  expect(sourceOfPresentation(app, light.displayed)).toBeUndefined();
  app.frame(0);
  expect(presentationOf(app, part, "rig/left/bulb")!.displayed).not.toBe(light.displayed);
  expect(presentation.aliveCount).toBe(8);
  expect(world.snapshot()).toEqual(archived);
  enterScene(app, room);
  expect(entities.get(world, "rig/left/body")).toBeUndefined();
});
test("selected sources survive art stripping and restore with original indices", () => {
  const rendered = host();
  const { presentation: _, ...bare } = compiled;
  const stripped = host(true, bare);
  const headless = host(false, bare);
  for (const run of [rendered, stripped, headless]) {
    const { app, component } = run;
    const { world } = app;
    const spawn = () =>
      spawnPrefabPart(app, run === rendered ? compiled : bare, "left/body", undefined, undefined, {
        ownership: "caller",
        appearance: "night",
      });
    const left = spawn(),
      right = spawn();
    world.flush();
    expect(world.has(left.root, SceneMember)).toBeFalse();
    expect(world.getField(left.root, component, "partIndex")).toBe(
      compiled.partIds.indexOf("left/body"),
    );
    expect(world.getField(left.root, component, "instanceRoot")).toBe(left.root);
    const checkpoint = world.snapshot();
    app.frame(0);
    const old = presentationOf(app, left.root, "left/bulb");
    expect(Boolean(old)).toBe(run === rendered);
    despawnInstance(left);
    world.flush();
    const next = spawn();
    world.flush();
    app.frame(0);
    if (run === rendered) {
      expect(sourceOfPresentation(app, old!.displayed)).toBeUndefined();
      expect(presentationOf(app, right.root)!.source).toBe(right.root);
      expect(presentationOf(app, next.root)!.source).toBe(next.root);
    }
    world.restore(checkpoint);
    app.frame(0);
    if (run === rendered)
      expect(presentationOf(app, left.root, "left/bulb")!.source).toBe(left.root);
  }
  expect(stripped.app.world.snapshot()).toEqual(rendered.app.world.snapshot());
  expect(headless.app.world.snapshot()).toEqual(rendered.app.world.snapshot());
});

test("a mixed descendant uses its own sampled shear once, including teleports, pause and rewind", () => {
  const { app } = host();
  const { world, presentation } = app;
  const scene = enterScene(app, room);
  const part = scene.entities.get("rig/left/body")!;
  world.set(part, Transform3D, { qz: 0.3826834323650898, qw: 0.9238795325112867 });
  app.step();
  app.frame(app.stepDt / 2);
  const compare = (alpha: number) => {
    const reference = sampleTransform3D(world, part, alpha);
    const body = presentationOf(app, part)!.displayed;
    const bulb = presentationOf(app, part, "rig/left/bulb")!.displayed;
    expect(presentation.get(body, GlobalTransform3D)).toEqual(reference);
    const light = presentation.get(bulb, GlobalTransform3D);
    expect(light.m03).toBeCloseTo(reference.m03 + 2 * reference.m01);
    expect(light.m13).toBeCloseTo(reference.m13 + 2 * reference.m11);
    expect(Math.abs(reference.m00 * reference.m01 + reference.m10 * reference.m11)).toBeGreaterThan(
      0.5,
    );
  };
  compare(0.5);
  const saved = world.snapshot();
  world.setField(part, Transform3D, "x", 44);
  refreshTransform3D(world, part);
  app.frame(0);
  compare(1);
  app.setExecutionPhase("paused_idle");
  app.frame(0);
  compare(1);
  world.restore(saved);
  app.frame(0);
  compare(1);
});

test("invalid domains, references, declarations and duplicate writes report source paths without a partial allocation", () => {
  for (const sources of [[], ["body", "body"], ["missing"], ["bulb"], ["tag"]]) {
    expect(() =>
      buildScene(lamp, {
        registry,
        documents: documentsFor({
          [lamp]: {
            ...base,
            entities: { ...base.entities, tag: { parent: "body" } },
            dynamicBinding: { sources },
          },
        }),
      }),
    ).toThrow(/lamp.prefab.*dynamicBinding\/sources/);
  }
  for (const [entities, path] of [
    [{ a: { domain: "other" } }, /domain/],
    [
      { a: { Transform3D: {}, presentation: { components: { Transform3D: {} } } } },
      /presentation\/components\/Transform3D/,
    ],
    [{ a: { Tint: { target: "b" } }, b: { domain: "presentation" } }, /Tint\/target/],
    [{ a: { parent: "b" }, b: { domain: "presentation" } }, /parent/],
    [{ a: { parent: "b" }, b: { parent: "a" } }, /cycle/],
    [{ a: { Transform3D: {}, components: { Transform3D: { x: 3 } } } }, /duplicate/],
  ] as const)
    expect(() =>
      buildScene(room, { registry, documents: documentsFor({ [room]: { entities } }) }),
    ).toThrow(path);
  const { app } = host();
  const instance = enterScene(app, room);
  const snapshot = app.world.snapshot();
  expect(() => spawnPrefab(app, compiled, undefined, undefined, { appearance: "winter" })).toThrow(
    /rig.prefab.*winter/,
  );
  expect(() => spawnPrefab(app, compilePrefab(lamp, config))).toThrow(/undeclared anchor/);
  expect(() => preparePrefabSpawn(app, compiled)).toThrow(/transformless/);
  expect(() => spawnPrefabPart(app, compiled, "left/bulb")).toThrow(/left\/bulb/);
  expect(app.world.snapshot()).toEqual(snapshot);
  expect(instance.entities.size).toBe(2);
});

test("simulation compatibility covers deferred declarations and rejects a changed source set before restore", () => {
  const early = host().app;
  const create = () =>
    createApp({ maxEntities: 32 }).use(scenesPlugin).use(transform3D()).component(Tint);
  const later = create();
  configurePrefabBindings(later, [build(rig)]);
  const delayed = buildTestApp(later);
  expect(delayed.layoutHash).toBe(early.layoutHash);
  expect(delayed.world.snapshot()).toEqual(early.world.snapshot());
  const changed = create();
  configurePrefabBindings(changed, [{ ...build(rig), dynamicBinding: { sources: ["root"] } }]);
  const other = buildTestApp(changed);
  const prior = other.world.snapshot();
  expect(() => other.world.restore(early.world.snapshot())).toThrow(/layout/);
  expect(other.world.snapshot()).toEqual(prior);
  const plain = createApp({ maxEntities: 8 }).use(scenesPlugin);
  const without = createApp({ maxEntities: 8 }).use(scenesPlugin);
  configurePrefabBindings(without, [build(empty)]);
  const a = buildTestApp(plain),
    b = buildTestApp(without);
  expect(a.world.snapshot()).toEqual(b.world.snapshot());
  expect(a.world.stateHash()).toBe(b.world.stateHash());
});

test("ordinary, prepared and bound caller spawns match the equivalent command stream with source storage enabled", () => {
  const simple = compilePrefab("simple.prefab", {
    ...config,
    documents: documentsFor({ "simple.prefab": { root: "tag", entities: { tag: { Tint: {} } } } }),
  });
  const one = compilePrefab("source.prefab", {
    ...config,
    documents: documentsFor({
      "source.prefab": {
        root: "base",
        entities: { base: { Transform3D: {} } },
        dynamicBinding: { sources: ["base"] },
      },
    }),
  });
  function simulate(manual: boolean) {
    const builder = createApp({ maxEntities: 16 })
      .use(scenesPlugin)
      .use(transform3D())
      .component(Tint);
    const component = configurePrefabBindings(builder, [one])!;
    const app = buildTestApp(builder);
    const { world } = app;
    const order: number[] = [];
    world.onAdd(Tint, (_, id) => {
      order.push(id);
    });
    world.onAdd(component, (_, id) => {
      order.push(id);
    });
    const ownership = "caller" as const;
    const values = { tag: { Tint: { color: 4 } } };
    const prepared = preparePrefabSpawn(app, simple, values, { ownership });
    const ids = [];
    for (const color of [2, 4, 6]) {
      values.tag.Tint.color = color;
      if (manual) {
        const id = world.commands.spawn();
        world.commands.add(id, Tint, { color });
        ids.push(id);
      } else
        ids.push(
          color === 2
            ? spawnPrefab(app, simple, values, undefined, { ownership }).root
            : prepared(),
        );
    }
    if (manual) {
      const id = world.commands.spawn();
      ids.push(id);
      world.commands.add(id, Transform3D);
      world.commands.add(id, PrevTransform3D);
      world.commands.add(id, component, {
        prefabKey: hashString(one.file),
        instanceRoot: id,
        partIndex: 0,
        appearanceKey: 0,
      });
    } else ids.push(spawnPrefab(app, one, undefined, undefined, { ownership }).root);
    world.flush();
    if (manual) refreshTransform3D(world, ids.at(-1)!);
    const iteration: number[] = [];
    world.query(Tint).each((id) => {
      iteration.push(id);
    });
    expect(world.query(component).count()).toBe(1);
    expect(world.query(With(SceneMember)).count()).toBe(0);
    return { order, iteration, ids, bytes: world.snapshot(), hash: world.stateHash() };
  }
  expect(simulate(false)).toEqual(simulate(true));
});

test("an art-only recompile refreshes the selected step while physical edits require a restart", () => {
  const { app } = host();
  const scene = enterScene(app, room);
  app.step();
  app.frame(0);
  const part = scene.entities.get("rig/left/body")!;
  const before = app.world.snapshot();
  const session = new EditSession({ documents: docs, registry });
  const target = {
    file: room,
    entity: "rig/left/body",
    domain: "presentation",
    component: "Tint",
  } as const;
  const values = { ...target, fields: { color: 7 } };
  const artist = "user:artist";
  const original = serializeDocument(docs.get(room)!, room, registry);
  const render = () => buildScene(room, { documents: session.documents, registry });
  const revision = render().presentation!.revision;
  session.dryRun("component.set", values, artist);
  session.run("component.set", values, artist);
  expect(explainField(session, { ...target, field: "color" }).effective).toBe(7);
  expect(contentHash(session.documents, registry, room)).toBe(contentHash(docs, registry, room));
  expect(render().presentation!.revision).not.toBe(revision);
  expect(refreshScenePresentation(app, render())).toBe("refreshed");
  app.frame(0);
  expect(app.presentation.getField(presentationOf(app, part)!.displayed, Tint, "color")).toBe(7);
  expect(app.world.snapshot()).toEqual(before);
  session.undo(artist);
  expect(serializeDocument(session.documents.get(room)!, room, registry)).toBe(original);
  session.redo(artist);
  session.run("override.revert", { ...target, field: "color" }, artist);
  expect(render().presentation!.revision).toBe(revision);
  expect(() =>
    session.run(
      "component.set",
      { ...values, domain: "game", fields: { target: "rig/left/bulb" } },
      artist,
    ),
  ).toThrow();
  session.run(
    "component.set",
    { ...target, domain: "game", component: "Transform3D", fields: { x: 99 } },
    artist,
  );
  expect(refreshScenePresentation(app, render())).toBe("restart");
  expect(app.world.snapshot()).toEqual(before);
});

test("every input, id, snapshot and hash agrees for 900 steps with and without the visual tree", () => {
  const { presentation: _visual, ...bare } = compiled;
  const { presentation: _trees, ...data } = build(room);
  const runs = [host(), host(true, bare), host(false, bare)];
  const instances = runs.map(({ app }, index) => {
    provideScenes(app, [index === 0 ? build(room) : data]);
    return enterScene(app, room);
  });
  expect(instances.map((s) => [...s.entities])).toEqual(
    [0, 1, 2].map(() => [...instances[0]!.entities]),
  );
  for (let step = 0; step < 900; step++) {
    const results = runs.map(({ app }, index) => {
      const { world } = app;
      if (step === 23)
        spawnPrefabPart(app, index === 0 ? compiled : bare, "left/body", undefined, undefined, {
          appearance: "night",
        });
      const input = world.rawResource(SceneInput);
      input[511] = step % 256;
      const bytes = input.slice();
      app.step();
      app.frame(0);
      return { input: bytes, snapshot: world.snapshot(), hash: world.stateHash() };
    });
    expect(results[1]).toEqual(results[0]);
    expect(results[2]).toEqual(results[0]);
  }
});

test("an already visible anchor follows the lifetime of a referenced peer with a pending texture", async () => {
  const Image = defineComponent("Image", { file: u32() });
  const target = defineRelation("PointsAt", { exclusive: true });
  const schema = new ComponentRegistry()
    .register(Transform3D)
    .register(Tint)
    .relation(target)
    .register(Image, { fields: { file: { asset: "texture", inSteps: false } } });
  const doc = decodeDocument(
    {
      entities: {
        arrow: {
          Transform3D: {},
          presentation: {
            components: { Tint: { target: "panel" }, PointsAt: { target: "panel" } },
          },
        },
        panel: { Transform3D: {}, presentation: { components: { Image: { file: "panel.png" } } } },
      },
    },
    room,
    schema,
  );
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(scenesPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .relation(target)
      .presentationComponent(Tint, Image),
  );
  const assets = app.get(Assets);
  const image = Deferred.makeUnsafe<string>();
  assets.setLoader("texture", {
    load: () => Deferred.await(image),
    unload() {},
    inUse: () => false,
  });
  provideScenes(app, [buildScene(room, { documents: new Map([[room, doc]]), registry: schema })], {
    resolveAsset: assets.byPath,
  });
  const visit = enterScene(app, room);
  app.frame(0);
  const arrow = presentationPart(app, visit, "arrow")!;
  expect(app.presentation.getField(arrow, Tint, "target")).toBe(NULL_ENTITY);
  await runTest(Deferred.succeed(image, "panel.png"));
  await runTest(assets.whenLoaded());
  app.frame(0);
  const panel = presentationPart(app, visit, "panel")!;
  expect(app.presentation.isActive(panel)).toBeTrue();
  expect(app.presentation.getField(arrow, Tint, "target")).toBe(panel);
  expect(app.presentation.getTarget(arrow, target)).toBe(panel);
  app.world.destroyImmediate(visit.entities.get("panel")!);
  app.frame(0);
  expect(app.presentation.getField(arrow, Tint, "target")).toBe(NULL_ENTITY);
  expect(app.presentation.getTarget(arrow, target)).toBe(NULL_ENTITY);
});

test("abandoned asset loads never publish into a replacement or a restored visit", async () => {
  const Image = defineComponent("Image", { file: u32() });
  const schema = new ComponentRegistry()
    .register(Transform3D)
    .register(Image, { fields: { file: { asset: "texture", inSteps: false } } });
  const file = "picture.prefab";
  const data = (name: string) => {
    const doc = decodeDocument(
      {
        root: "panel",
        dynamicBinding: { sources: ["panel"] },
        entities: {
          panel: { Transform3D: {}, presentation: { components: { Image: { file: name } } } },
        },
      },
      file,
      schema,
    );
    return buildScene(file, { documents: new Map([[file, doc]]), registry: schema });
  };
  const builder = createApp({ maxEntities: 16, presentationEntities: 16 })
    .use(scenesPlugin)
    .use(transform3D())
    .use(assetsPlugin)
    .presentationComponent(Image);
  configurePrefabBindings(builder, [data("first.png")]);
  const app = buildTestApp(builder);
  const assets = app.get(Assets);
  const delayed = Deferred.makeUnsafe<string>();
  const released: string[] = [];
  assets.setLoader("texture", {
    load: (path) =>
      path === "first.png"
        ? Deferred.await(delayed)
        : path === "bad.png"
          ? Effect.fail(new Error(path))
          : Effect.succeed(path),
    unload: (path: string) => {
      released.push(path);
    },
    inUse: () => false,
  });
  const options = {
    components: app.components,
    relations: app.relations,
    resolveAsset: assets.byPath,
  };
  const first = spawnPrefab(app, loadPrefab(data("first.png"), options));
  app.world.flush();
  app.frame(0);
  expect(presentationOf(app, first.root)).toBeUndefined();
  const failed = spawnPrefabPart(
    app,
    loadPrefab(data("bad.png"), options),
    "panel",
    undefined,
    undefined,
    { replace: first },
  );
  app.world.flush();
  app.frame(0);
  await runTest(Deferred.succeed(delayed, "first.png"));
  await runTest(assets.whenLoaded().pipe(Effect.ignore));
  app.frame(0);
  expect(presentationOf(app, failed.root)).toBeUndefined();
  expect(assets.failures().map((f) => f.path)).toContain("bad.png");
  const valid = spawnPrefabPart(
    app,
    loadPrefab(data("ok.png"), options),
    "panel",
    undefined,
    undefined,
    { replace: failed },
  );
  app.world.flush();
  app.world.setField(valid.root, Transform3D, "x", 7);
  refreshTransform3D(app.world, valid.root);
  await runTest(assets.whenLoaded([assets.byPath("texture", "ok.png")]));
  app.frame(0);
  app.frame(0);
  expect(presentationOf(app, first.root)).toBeUndefined();
  expect(
    app.presentation.getField(presentationOf(app, valid.root)!.displayed, GlobalTransform3D, "m03"),
  ).toBe(7);
  expect(released).toContain("first.png");
});

test("a standalone prefab catalog rebuilds presentation on a fresh checkpoint restore", () => {
  const standalone = () => {
    const builder = createApp({ maxEntities: 32, presentationEntities: 48 })
      .use(scenesPlugin)
      .use(transform3D())
      .component(Tint);
    configurePrefabBindings(builder, [build(rig)]);
    return buildTestApp(builder);
  };
  const original = standalone();
  const instance = spawnPrefab(original, compiled);
  original.world.flush();
  const fresh = standalone();
  fresh.world.restore(original.world.snapshot());
  fresh.frame(0);
  const body = instance.entities.get("left/body")!;
  expect(presentationOf(fresh, body, "left/bulb")?.source).toBe(body);
});

test("a fresh host resolves a context spawn from a checkpoint before any local spawn", () => {
  const original = host();
  enterScene(original.app, room);
  const instance = currentSceneContext(original.app)!.spawn(compiled, undefined, undefined, {
    appearance: "night",
  });
  original.app.world.flush();
  const checkpoint = original.app.world.snapshot();
  const builder = createApp({ maxEntities: 32, presentationEntities: 48 })
    .use(scenesPlugin)
    .use(transform3D())
    .component(Tint);
  const source = configurePrefabBindings(builder, [build(rig)])!;
  const fresh = buildTestApp(builder);
  provideScenes(fresh, [build(room)]);
  fresh.world.restore(checkpoint);
  fresh.frame(0);
  expect(fresh.world.getField(instance.root, source, "appearanceKey")).toBe(hashString("night"));
  const body = instance.entities.get("left/body")!;
  expect(presentationOf(fresh, body, "left/bulb")?.source).toBe(body);
  expect(fresh.world.snapshot()).toEqual(checkpoint);
});

test("mixed model, collider and light retain authored identities across extraction, rename, undo, redo and reopen", () => {
  const file = "test.scene";
  const registry = new ComponentRegistry({ names: { layer: ["world"] } })
    .register(Transform3D)
    .register(Collider3D, { domain: "game" })
    .register(Model3D, { fields: { source: { asset: "model3d", inSteps: false } } })
    .register(Light3D, { fields: { color: { color: true } } });
  const source = decodeDocument(
    {
      entities: {
        fixture: {
          Transform3D: { x: 4 },
          Collider3D: { hx: 3 },
          presentation: { components: { Model3D: { source: "fixture.glb" } } },
        },
        light: {
          parent: "fixture",
          domain: "presentation",
          Transform3D: { y: 3 },
          Light3D: { color: "#ffcc00" },
        },
      },
    },
    file,
    registry,
  );
  const session = new EditSession({ registry, documents: new Map([[file, source]]) });
  const artist = "user:builder";
  session.run("prefab.extract", { file, entity: "fixture", prefab: "prefabs/lamp" }, artist);
  session.run(
    "entity.rename",
    { file: "prefabs/lamp.prefab", entity: "light", to: "bulb" },
    artist,
  );
  const before = buildScene(file, { documents: session.documents, registry });
  const key = "fixture/bulb";
  session.run(
    "component.set",
    {
      file,
      entity: key,
      domain: "presentation",
      component: "Light3D",
      fields: { color: "#112233" },
    },
    artist,
  );
  const next = buildScene(file, { documents: session.documents, registry });
  expect(next.entities).toEqual(before.entities);
  expect(next.presentation!.revision).not.toBe(before.presentation!.revision);
  session.undo(artist);
  expect(buildScene(file, { documents: session.documents, registry })).toEqual(before);
  session.redo(artist);
  const reopened = new Map(
    [...session.documents].map(([path, doc]) => [
      path,
      parseDocument(serializeDocument(doc, path, registry), path, registry),
    ]),
  );
  const cold = buildScene(file, { documents: reopened, registry });
  expect(cold).toEqual(next);
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(scenesPlugin)
      .use(transform3D())
      .component(Collider3D)
      .presentationComponent(Model3D, Light3D),
  );
  provideScenes(app, [cold], { resolveAsset: () => 12 });
  const scene = enterScene(app, file);
  app.frame(0);
  const anchor = scene.entities.get("fixture/fixture")!;
  const bulb = presentationPart(app, scene, key)!;
  expect(app.world.getField(anchor, Collider3D, "hx")).toBe(3);
  expect(app.presentation.getField(bulb, Light3D, "color")).toBe(0x112233);
  expect(app.presentation.getField(bulb, GlobalTransform3D, "m03")).toBe(4);
  expect(app.presentation.getField(presentationOf(app, anchor)!.displayed, Model3D, "source")).toBe(
    12,
  );
  expect(sourceOfPresentation(app, bulb)?.part).toBe(key);
  const access = sceneEntitiesFor<"fixture/fixture">(file)(scene);
  expect(
    sceneEntitiesFor<"fixture/fixture">("other.scene")(scene).get(app.world, "fixture/fixture"),
  ).toBeUndefined();
  app.world.destroyImmediate(anchor);
  expect(access.get(app.world, "fixture/fixture")).toBeUndefined();
  expect(() => access.require(app.world, "fixture/fixture")).toThrow(
    /test.scene.*fixture\/fixture/,
  );
});

test("a foreign relation and a missing display component fail before a transition can spend an id", () => {
  const joint = defineRelation("JointTarget", { exclusive: true });
  const schema = new ComponentRegistry().register(Transform3D).register(Tint).relation(joint);
  const doc = decodeDocument(
    {
      entities: {
        body: { Transform3D: {}, JointTarget: { target: "bulb" } },
        bulb: { domain: "presentation", parent: "body", Transform3D: {} },
      },
    },
    room,
    schema,
  );
  expect(() => buildScene(room, { registry: schema, documents: new Map([[room, doc]]) })).toThrow(
    /JointTarget\/target.*game.*body.*bulb/,
  );
  function run(invalid: boolean) {
    const app = buildTestApp(
      createApp({ maxEntities: 12, presentationEntities: 12 }).use(scenesPlugin).use(transform3D()),
    );
    const doc = decodeDocument(
      { entities: { body: { Transform3D: {}, ...color(8) } } },
      room,
      schema,
    );
    const bad = buildScene(room, { registry: schema, documents: new Map([[room, doc]]) });
    provideScenes(app, [build(empty), bad]);
    const old = enterScene(app, empty);
    if (invalid)
      expect(() => enterScene(app, room)).toThrow(/room.scene.*presentation.*body.*Tint/);
    expect(currentSceneContext(app)?.instance).toBe(old);
    return app.world.spawn();
  }
  expect(run(true)).toBe(run(false));
});
