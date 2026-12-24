import { expect, test } from "bun:test";

import { defineComponent, defineRawResource, enumField, i32, shortString } from "@takten/ecs";
import { Assets, createAssets } from "@takten/assets";
import { createApp, type App, type Plugin } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { ReplayPlayer, createRecorder, replayPlugin } from "@takten/replay";
import { Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { Context, Deferred, Effect, Exit, Layer, Scope } from "effect";

import {
  ComponentRegistry,
  DocumentError,
  buildScene,
  encodeScalar,
  encodeScalarValue,
  generateJsonSchema,
  generatePrefabTypes,
  parseDocument,
  serializeDocument,
  uiOf,
  type ScalarFieldType,
} from "./index";
import {
  Persistent,
  SceneInput,
  SceneMember,
  SceneUiOverlayHost,
  clearSceneOwnership,
  currentScene,
  currentSceneContext,
  defineSceneResource,
  enterScene,
  isPersistent,
  isSceneOwned,
  loadPrefab,
  markPersistent,
  markSceneOwned,
  onSceneEnter,
  onSceneLeave,
  onSceneTransition,
  prepareScene,
  provideScenes,
  registerSceneUiHost,
  requestSceneChange,
  sceneIdOf,
  scenesPlugin,
  spawnPrefab,
  spawnScene,
  type SceneData,
  type SceneUiHost,
} from "./runtime";

test("#29 enumField and shortString round-trip through scene JSON, prefabs, ECS, and snapshots", () => {
  const Route = defineComponent("Route", {
    screen: enumField(["lobby", "run", "results"], "lobby"),
    subroute: shortString(24, "entry"),
  });
  const registry = new ComponentRegistry()
    .register(Transform2D)
    .register(Route, { fields: { screen: { enumTitles: { results: { en: "Results" } } } } });

  const sceneFile = "lobby.scene";
  const prefabFile = "prefabs/button.prefab";
  const sceneRaw = {
    entities: {
      router: {
        Route: { screen: "run", subroute: "boss-room" },
      },
      btn: {
        prefab: "prefabs/button",
        overrides: {
          root: { Route: { screen: "results" } },
        },
      },
    },
  };
  const prefabRaw = {
    root: "root",
    entities: {
      root: {
        Transform2D: {},
        Route: { screen: "lobby", subroute: "start" },
      },
    },
  };

  const documents = new Map([
    [sceneFile, parseDocument(JSON.stringify(sceneRaw), sceneFile, registry)],
    [prefabFile, parseDocument(JSON.stringify(prefabRaw), prefabFile, registry)],
  ]);

  // Canonical serialization round-trip
  const canonical = serializeDocument(documents.get(sceneFile)!, sceneFile, registry);
  expect(
    serializeDocument(parseDocument(canonical, sceneFile, registry), sceneFile, registry),
  ).toBe(canonical);

  // Validation rejects unknown symbols and oversized UTF-8 short strings with JSON pointer paths
  expect(() =>
    parseDocument(
      JSON.stringify({ entities: { bad: { Route: { screen: "unknown" } } } }),
      "bad.scene",
      registry,
    ),
  ).toThrow(DocumentError);
  expect(() =>
    parseDocument(
      JSON.stringify({ entities: { bad: { Route: { subroute: "x".repeat(25) } } } }),
      "bad.scene",
      registry,
    ),
  ).toThrow(/24 UTF-8 bytes/);

  // Prefab types emit exact string union & string types
  const typesCode = generatePrefabTypes(documents, registry);
  expect(typesCode).toContain('screen: "lobby" | "results" | "run"');
  expect(typesCode).toContain("subroute: string");

  const builtScene = buildScene(sceneFile, { documents, registry });
  const builtPrefab = buildScene(prefabFile, { documents, registry });

  const app = buildTestApp(
    createApp({ maxEntities: 16 }).use(scenesPlugin).use(transformPlugin).component(Route),
  );
  provideScenes(app, [builtScene], { resolveAsset: () => 0 });
  const instance = enterScene(app.world, sceneFile);

  const router = instance.entities.get("router")!;
  const btnRoot = instance.entities.get("btn/root")!;
  expect(app.world.get(router, Route)).toEqual({ screen: "run", subroute: "boss-room" });
  expect(app.world.get(btnRoot, Route)).toEqual({ screen: "results", subroute: "start" });

  // Snapshot & restore preserves string/symbol values identically
  const snap = app.world.snapshot();
  const hash = app.world.stateHash();
  app.world.set(router, Route, { screen: "lobby", subroute: "mutated" });
  expect(app.world.stateHash()).not.toBe(hash);
  app.world.restore(snap);
  expect(app.world.stateHash()).toBe(hash);
  expect(app.world.get(router, Route)).toEqual({ screen: "run", subroute: "boss-room" });

  // Runtime prefab spawning supports symbolic/string overrides
  const compiledPrefab = loadPrefab(builtPrefab, {
    components: app.components,
    relations: app.relations,
    resolveAsset: () => 0,
  });
  const spawned = spawnPrefab(app, compiledPrefab, {
    root: { Route: { screen: "run", subroute: "override-route" } },
  });
  app.world.flush();
  expect(app.world.get(spawned.root, Route)).toEqual({
    screen: "run",
    subroute: "override-route",
  });
});

test("#2 #33 explicit scene ownership preserves caller-owned and persistent entities/layers across switches", () => {
  const Marker = defineComponent("Marker", { tag: shortString(16, "") });
  const registry = new ComponentRegistry()
    .register(Transform2D)
    .register(Marker)
    .register(Persistent);

  const docs = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            floor: { Transform2D: {}, Marker: { tag: "a-floor" } },
            hud: { Transform2D: {}, KeepOnSceneSwitch: {}, Marker: { tag: "hud" } },
          },
        }),
        "a.scene",
        registry,
      ),
    ],
    [
      "b.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            wall: { Transform2D: {}, Marker: { tag: "b-wall" } },
          },
        }),
        "b.scene",
        registry,
      ),
    ],
    [
      "prop.prefab",
      parseDocument(
        JSON.stringify({
          root: "prop",
          entities: { prop: { Transform2D: {}, Marker: { tag: "prop" } } },
        }),
        "prop.prefab",
        registry,
      ),
    ],
    [
      "layer.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            bg: { Transform2D: {}, Marker: { tag: "persistent-layer" } },
          },
        }),
        "layer.scene",
        registry,
      ),
    ],
  ]);

  const builtA = buildScene("a.scene", { documents: docs, registry });
  const builtB = buildScene("b.scene", { documents: docs, registry });
  const builtProp = buildScene("prop.prefab", { documents: docs, registry });
  const builtLayer = buildScene("layer.scene", { documents: docs, registry });

  const app = buildTestApp(
    createApp({ maxEntities: 32 }).use(scenesPlugin).use(transformPlugin).component(Marker),
  );
  const { world } = app;
  provideScenes(app, [builtA, builtB], { resolveAsset: () => 0 });

  // Caller-owned entity with Transform2D (camera/HUD)
  const callerCamera = world.spawn();
  addTransform(world, callerCamera, { x: 100 });
  world.add(callerCamera, Marker, { tag: "camera" });
  expect(isSceneOwned(world, callerCamera)).toBe(false);

  // Explicitly spawned persistent layer scene
  const layer = spawnScene(
    world,
    {
      file: builtLayer.file,
      entities: loadPrefab(
        { ...builtLayer, root: 0 },
        { components: app.components, relations: app.relations, resolveAsset: () => 0 },
      ).entities,
    },
    { ownership: "persistent" },
  );
  const layerBg = layer.entities.get("bg")!;
  expect(isPersistent(world, layerBg)).toBe(true);

  const sceneA = enterScene(world, "a.scene");
  const floorA = sceneA.entities.get("floor")!;
  const hudA = sceneA.entities.get("hud")!;
  expect(world.has(floorA, SceneMember)).toBe(true);
  expect(isSceneOwned(world, floorA)).toBe(true);
  expect(isPersistent(world, hudA)).toBe(true);

  const prefab = loadPrefab(builtProp, {
    components: app.components,
    relations: app.relations,
    resolveAsset: () => 0,
  });
  const sceneOwnedPrefab = spawnPrefab(app, prefab);
  const callerOwnedPrefab = spawnPrefab(app, prefab, undefined, undefined, { ownership: "caller" });
  const persistentPrefab = spawnPrefab(app, prefab, undefined, undefined, {
    ownership: "persistent",
  });
  const promotedEntity = world.spawn();
  addTransform(world, promotedEntity);
  markSceneOwned(world, promotedEntity);
  const demotedEntity = world.spawn();
  addTransform(world, demotedEntity);
  markSceneOwned(world, demotedEntity);
  clearSceneOwnership(world, demotedEntity);

  const manualPersistent = world.spawn();
  addTransform(world, manualPersistent);
  markPersistent(world, manualPersistent);
  world.flush();

  enterScene(world, "b.scene");

  expect(world.isAlive(floorA)).toBe(false);
  expect(world.isAlive(sceneOwnedPrefab.root)).toBe(false);
  expect(world.isAlive(promotedEntity)).toBe(false);

  // Caller-owned & persistent entities survive
  expect(world.isAlive(callerCamera)).toBe(true);
  expect(world.isAlive(layerBg)).toBe(true);
  expect(world.isAlive(hudA)).toBe(true);
  expect(world.isAlive(callerOwnedPrefab.root)).toBe(true);
  expect(world.isAlive(persistentPrefab.root)).toBe(true);
  expect(world.isAlive(demotedEntity)).toBe(true);
  expect(world.isAlive(manualPersistent)).toBe(true);
});

test("#31 #34 scene-scoped runtime resources, Effect Scope, and component/scene lifecycle hooks", () => {
  const Counter = defineComponent("Counter", { value: i32(0) });
  const registry = new ComponentRegistry().register(Transform2D).register(Counter);
  const docs = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({ entities: { node: { Counter: { value: 1 } } } }),
        "a.scene",
        registry,
      ),
    ],
    [
      "b.scene",
      parseDocument(
        JSON.stringify({ entities: { node: { Counter: { value: 2 } } } }),
        "b.scene",
        registry,
      ),
    ],
  ]);
  const builtA = buildScene("a.scene", { documents: docs, registry });
  const builtB = buildScene("b.scene", { documents: docs, registry });

  const log: string[] = [];
  const AudioHandle = defineSceneResource("AudioHandle", {
    create: (scene) => {
      const token = { id: `${scene.file}#${scene.switches}` };
      log.push(`res:create:${token.id}`);
      return token;
    },
    dispose: (token) => {
      log.push(`res:dispose:${token.id}`);
    },
  });

  const appScope = Scope.makeUnsafe("sequential");
  const app = buildTestApp(createApp().use(scenesPlugin).component(Counter), appScope);
  provideScenes(app, [builtA, builtB], { resolveAsset: () => 0 });

  onSceneEnter(app, ({ file, switches, reason, context }) => {
    log.push(`enter:${file}#${switches}:${reason}`);
    // Lazily create scene-scoped resource + cleanup + Effect Scope finalizer + scene.observe
    const handle = context.get(AudioHandle);
    context.onCleanup(() => log.push(`cleanup:1:${handle.id}`));
    context.onCleanup(() => log.push(`cleanup:2:${handle.id}`));
    Effect.runSync(
      Scope.addFinalizer(
        context.scope,
        Effect.sync(() => log.push(`effect-scope:close:${handle.id}`)),
      ),
    );
    context.observe(
      Counter,
      {
        onAdd: (_w, eid, data) => {
          log.push(`comp+:${file}:${eid}:${data.value}`);
          return () => log.push(`comp-cleanup:${file}:${eid}`);
        },
        onRemove: (_w, eid, data) => {
          log.push(`comp-:${file}:${eid}:${data.value}`);
        },
      },
      { immediate: true },
    );
  });

  onSceneLeave(app, ({ file, switches, reason }) => {
    log.push(`leave:${file}#${switches}:${reason}`);
  });

  const sceneA1 = enterScene(app, "a.scene");
  const nodeA = sceneA1.entities.get("node")!;
  const ctxA1 = currentSceneContext(app)!;
  expect(ctxA1.file).toBe("a.scene");
  expect(ctxA1.disposed).toBe(false);
  expect(ctxA1.has(AudioHandle)).toBe(true);

  // Transition to B: leave A (LIFO cleanups + resource dispose + Effect Scope close) then enter B
  const sceneB = enterScene(app, "b.scene");
  const nodeB = sceneB.entities.get("node")!;
  expect(ctxA1.disposed).toBe(true);
  expect(() => ctxA1.get(AudioHandle)).toThrow(/after scene leave/);

  expect(log).toEqual([
    "enter:a.scene#1:enter",
    "res:create:a.scene#1",
    `comp+:a.scene:${nodeA}:1`,
    "leave:a.scene#1:leave",
    `comp-cleanup:a.scene:${nodeA}`,
    "cleanup:2:a.scene#1",
    "cleanup:1:a.scene#1",
    "res:dispose:a.scene#1",
    "effect-scope:close:a.scene#1",
    "enter:b.scene#2:enter",
    "res:create:b.scene#2",
    `comp+:b.scene:${nodeB}:2`,
  ]);

  // Re-enter A: gets a fresh SceneContext and fresh SceneResource
  log.length = 0;
  const sceneA3 = enterScene(app, "a.scene");
  const nodeA3 = sceneA3.entities.get("node")!;
  expect(currentSceneContext(app)?.get(AudioHandle).id).toBe("a.scene#3");

  // Direct world.dispose() executes active scene teardown and SceneContext.scope Effect finalizers
  log.length = 0;
  app.world.dispose();
  expect(log).toEqual([
    "leave:a.scene#3:dispose",
    `comp-cleanup:a.scene:${nodeA3}`,
    "cleanup:2:a.scene#3",
    "cleanup:1:a.scene#3",
    "res:dispose:a.scene#3",
    "effect-scope:close:a.scene#3",
  ]);
  Effect.runSync(Scope.close(appScope, Exit.void));
});

test("#31 SceneContext.scope closes in order before backend layers finalize on App.scope close", () => {
  const registry = new ComponentRegistry().register(Transform2D);
  const docs = new Map([
    [
      "a.scene",
      parseDocument(JSON.stringify({ entities: { n: { Transform2D: {} } } }), "a.scene", registry),
    ],
  ]);
  const builtA = buildScene("a.scene", { documents: docs, registry });
  const order: string[] = [];

  class BackendSvc extends Context.Service<BackendSvc, { readonly ok: boolean }>()(
    "TestBackendSvc",
  ) {}
  const backendPlugin: Plugin = {
    name: "backend-order-probe",
    requires: ["scenes"],
    build(b) {
      b.provide(BackendSvc, {
        backend: "test",
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.effect(
          BackendSvc,
          Effect.acquireRelease(
            Effect.sync(() => ({ ok: true })),
            () => Effect.sync(() => order.push("backend:finalize")),
          ),
        ),
      });
    },
  };

  const Res = defineSceneResource("OrderRes", {
    create: () => ({ id: "res" }),
    dispose: () => {
      order.push("res:dispose");
    },
  });

  const appScope = Scope.makeUnsafe("sequential");
  const app = buildTestApp(
    createApp().use(scenesPlugin).use(transformPlugin).use(backendPlugin),
    appScope,
  );
  provideScenes(app, [builtA], { resolveAsset: () => 0 });

  onSceneLeave(app, () => {
    order.push("scene:leave");
  });
  enterScene(app, "a.scene");
  const ctx = currentSceneContext(app)!;
  ctx.get(Res);
  ctx.onCleanup(() => order.push("scene:cleanup"));
  Effect.runSync(
    Scope.addFinalizer(
      ctx.scope,
      Effect.sync(() => order.push("scene:effect-scope-close")),
    ),
  );

  Effect.runSync(Scope.close(appScope, Exit.void));
  expect(order).toEqual([
    "scene:leave",
    "scene:cleanup",
    "res:dispose",
    "scene:effect-scope-close",
    "backend:finalize",
  ]);
});

test("#32 requestSceneChange is pause/single-step safe and integrates with deterministic replay", async () => {
  const Input = defineRawResource("TestInput", 4);
  const TickTag = defineComponent("TickTag", { count: i32(0) });
  const registry = new ComponentRegistry().register(Transform2D).register(TickTag);
  const docs = new Map([
    [
      "lobby.scene",
      parseDocument(
        JSON.stringify({ entities: { counter: { TickTag: { count: 1 } } } }),
        "lobby.scene",
        registry,
      ),
    ],
    [
      "run.scene",
      parseDocument(
        JSON.stringify({ entities: { hero: { TickTag: { count: 100 } } } }),
        "run.scene",
        registry,
      ),
    ],
  ]);
  const builtLobby = buildScene("lobby.scene", { documents: docs, registry });
  const builtRun = buildScene("run.scene", { documents: docs, registry });

  function buildGame(recorderPlugin?: Plugin) {
    const b = createApp({ maxEntities: 16, seed: 11, rollback: true })
      .use(scenesPlugin)
      .use(replayPlugin)
      .component(TickTag)
      .resource(Input);
    if (recorderPlugin) b.use(recorderPlugin);
    b.system("update", "count", (app) => () => {
      app.world.query(TickTag).each((_e, c) => {
        c.count += 1;
      });
    });
    const app = buildTestApp(b);
    provideScenes(app, [builtLobby, builtRun], { resolveAsset: () => 0 });
    enterScene(app.world, "lobby.scene");
    return app;
  }

  const recorder = createRecorder({
    inputs: [Input, SceneInput],
    contentHash: "v1",
    codeHash: "v1",
  });
  const live = buildGame(recorder.plugin);

  live.stepN(3);
  expect(currentScene(live.world)).toEqual({ file: "lobby.scene", switches: 1 });

  // Pause the app and queue a scene change from presentation/UI
  live.setExecutionPhase("paused_idle");
  const outcomes: string[] = [];
  onSceneTransition(live, (outcome) => outcomes.push(`${outcome.status}:${outcome.file}`));

  const firstReq = requestSceneChange(live, "lobby.scene");
  const cancelledReq = requestSceneChange(live, "run.scene");
  expect(firstReq.status).toBe("superseded");
  expect(cancelledReq.cancel()).toBe(true);
  expect(cancelledReq.status).toBe("cancelled");

  const req = requestSceneChange(live, "run.scene");
  expect(req.status).toBe("pending");

  // Running frames while paused MUST NOT execute the transition or mutate the World
  const pausedHash = live.world.stateHash();
  live.frame(1 / 60);
  live.frame(1 / 60);
  expect(req.status).toBe("pending");
  expect(currentScene(live.world).file).toBe("lobby.scene");
  expect(live.world.stateHash()).toBe(pausedHash);

  // Single-step executes the queued transition deterministically and resolves the handle
  live.setExecutionPhase("stepping_once");
  live.step();
  expect(req.status).toBe("completed");
  expect(req.switches).toBe(2);
  expect(await req.completed).toEqual({ status: "completed", file: "run.scene", switches: 2 });
  expect(currentScene(live.world)).toEqual({ file: "run.scene", switches: 2 });
  expect(outcomes).toEqual([
    "superseded:lobby.scene",
    "cancelled:run.scene",
    "completed:run.scene",
  ]);

  live.setExecutionPhase("playing");
  live.stepN(4);

  // Deterministic replay reproduces the UI-initiated transition at the exact same step
  const recording = recorder.recording();
  const replayed = buildGame();
  const player = new ReplayPlayer(replayed, recording, {
    inputs: [Input, SceneInput],
    inputHooks: [],
    contentHash: "v1",
    codeHash: "v1",
  });
  expect(player.run()).toBeNull();
  expect(currentScene(replayed.world)).toEqual({ file: "run.scene", switches: 2 });
  expect(replayed.world.stateHash()).toBe(live.world.stateHash());
});

test("#32 requestSceneChange marks transition handle as failed when required inSteps asset is missing", async () => {
  await runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const deferred = yield* Deferred.make<void>();
      assets.setLoader("map", {
        load: () => Deferred.await(deferred),
        unload: () => {},
      });
      const MapComp = defineComponent("MapComp", { map: i32(0) });
      const registry = new ComponentRegistry()
        .register(Transform2D)
        .register(MapComp, { fields: { map: { asset: "map", inSteps: true } } });
      const docs = new Map([
        ["a.scene", parseDocument(JSON.stringify({ entities: {} }), "a.scene", registry)],
        [
          "b.scene",
          parseDocument(
            JSON.stringify({ entities: { level: { MapComp: { map: "cave.map" } } } }),
            "b.scene",
            registry,
          ),
        ],
      ]);
      const builtA = buildScene("a.scene", { documents: docs, registry });
      const builtB = buildScene("b.scene", { documents: docs, registry });
      const app = buildTestApp(
        createApp()
          .use(scenesPlugin)
          .component(MapComp)
          .provide(Assets, {
            backend: "test-assets",
            capabilities: { deterministic: true, rollback: true, presentationOnly: true },
            layer: Layer.succeed(Assets, assets),
          }),
      );
      provideScenes(app, [builtA, builtB], {
        resolveAsset: (kind, path) => assets.byPath(kind, path),
      });
      enterScene(app.world, "a.scene");

      const checkpoint = app.world.snapshot();
      const handle = requestSceneChange(app, "b.scene");
      expect(() => app.step()).toThrow(/cannot switch to b\.scene without "cave\.map"/);
      expect(handle.status).toBe("failed");
      expect(handle.error).toBeInstanceOf(Error);
      const outcome = yield* Effect.promise(() => handle.completed);
      expect(outcome.status).toBe("failed");
      expect(currentScene(app.world).file).toBe("a.scene");

      expect(app.world.restoreStatus).toBe("faulted");
      app.world.restore(checkpoint);
      yield* Deferred.succeed(deferred, undefined);
      yield* prepareScene(app, "b.scene");
      const retry = requestSceneChange(app, "b.scene");
      app.step();
      expect(retry.status).toBe("completed");
      expect(currentScene(app.world).file).toBe("b.scene");
    }),
  );
});

test("#1 #30 .scene UI overlay declarations compile, mount on enter, unmount on leave, and sync on scrub/restore", () => {
  const Input = defineRawResource("TestInput", 4);
  const registry = new ComponentRegistry().register(Transform2D);

  const aDoc = parseDocument(
    JSON.stringify({
      entities: { floor: { Transform2D: {} } },
      ui: {
        hud: { id: "game-hud", layer: "hud", order: 10, props: { compact: true } },
        screen: { id: "lobby-screen", props: { title: "Lobby", nested: { maxPlayers: 4 } } },
      },
    }),
    "a.scene",
    registry,
  );
  const bDoc = parseDocument(
    JSON.stringify({
      entities: { boss: { Transform2D: {} } },
      ui: {
        bossBar: { id: "boss-bar", layer: "overlay", order: 2 },
      },
    }),
    "b.scene",
    registry,
  );

  // Document helpers & JSON Schema include ui declarations, and invalid ui props (arrays) are rejected
  expect(Object.keys(uiOf(aDoc))).toEqual(["hud", "screen"]);
  const jsonSchema = JSON.parse(generateJsonSchema("scene", registry)) as {
    properties: Record<string, unknown>;
  };
  expect(jsonSchema.properties.ui).toBeDefined();
  expect(() =>
    parseDocument(
      JSON.stringify({ entities: {}, ui: { bad: { id: "x", props: { items: [1, 2] } } } }),
      "bad.scene",
      registry,
    ),
  ).toThrow(/documents have no arrays/);

  const docs = new Map([
    ["a.scene", aDoc],
    ["b.scene", bDoc],
  ]);
  const builtA: SceneData = buildScene("a.scene", { documents: docs, registry });
  const builtB: SceneData = buildScene("b.scene", { documents: docs, registry });

  // Compiled UI overlays are deterministically sorted by (order, key)
  expect(builtA.ui).toEqual([
    {
      key: "screen",
      id: "lobby-screen",
      order: 0,
      props: { nested: { maxPlayers: 4 }, title: "Lobby" },
    },
    {
      key: "hud",
      id: "game-hud",
      layer: "hud",
      order: 10,
      props: { compact: true },
    },
  ]);

  const mounted = new Map<string, { scene: string; id: string; props: unknown }>();
  const events: string[] = [];
  const host: SceneUiHost = {
    mount(ref, ctx) {
      const token = `${ctx.scene}#${ctx.switches}:${ref.key}`;
      mounted.set(token, { scene: ctx.scene, id: ref.id, props: ref.props });
      events.push(`mount:${token}:${ref.id}`);
      return () => {
        mounted.delete(token);
        events.push(`unmount:${token}:${ref.id}`);
      };
    },
  };

  function makeApp(withServiceHost: boolean, recorderPlugin?: Plugin): App {
    const b = createApp({ maxEntities: 16, seed: 3, rollback: true })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(replayPlugin)
      .resource(Input);
    if (recorderPlugin) b.use(recorderPlugin);
    if (withServiceHost) {
      b.provide(SceneUiOverlayHost, {
        backend: "test-ui",
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.succeed(SceneUiOverlayHost, host),
      });
    }
    const app = buildTestApp(b);
    provideScenes(app, [builtA, builtB], { resolveAsset: () => 0 });
    return app;
  }

  // Headless App without UI host runs scenes declaring UI overlays cleanly
  const headless = makeApp(false);
  enterScene(headless.world, "a.scene");
  expect(currentScene(headless.world).file).toBe("a.scene");

  // App with SceneUiOverlayHost service mounts on enter, unmounts on leave, and syncs on scrub/restore
  const recorder = createRecorder({ inputs: [Input, SceneInput], contentHash: "c", codeHash: "c" });
  const app = makeApp(true, recorder.plugin);

  enterScene(app.world, "a.scene");
  expect([...mounted.values()].map((m) => m.id)).toEqual(["lobby-screen", "game-hud"]);
  app.stepN(2);

  requestSceneChange(app, "b.scene");
  app.stepN(3);
  expect([...mounted.values()].map((m) => m.id)).toEqual(["boss-bar"]);
  expect(events).toEqual([
    "mount:a.scene#1:screen:lobby-screen",
    "mount:a.scene#1:hud:game-hud",
    "unmount:a.scene#1:hud:game-hud",
    "unmount:a.scene#1:screen:lobby-screen",
    "mount:b.scene#2:bossBar:boss-bar",
  ]);

  // Replay & scrub backward across the transition back into scene A, then forward to scene B
  mounted.clear();
  events.length = 0;
  const replayApp = makeApp(false);
  const unsubHost = registerSceneUiHost(replayApp, host);
  enterScene(replayApp.world, "a.scene");
  const player = new ReplayPlayer(replayApp, recorder.recording(), {
    inputs: [Input, SceneInput],
    inputHooks: [],
    contentHash: "c",
    codeHash: "c",
  });
  player.run();
  expect([...mounted.values()].map((m) => m.id)).toEqual(["boss-bar"]);

  // Scrub back before the transition (step 1 is inside a.scene)
  player.seek(1);
  expect(currentScene(replayApp.world).file).toBe("a.scene");
  expect([...mounted.values()].map((m) => m.id)).toEqual(["lobby-screen", "game-hud"]);

  // Scrub forward past the transition (step 5 is inside b.scene)
  player.seek(5);
  expect(currentScene(replayApp.world).file).toBe("b.scene");
  expect([...mounted.values()].map((m) => m.id)).toEqual(["boss-bar"]);

  unsubHost();
  expect(mounted.size).toBe(0);
});

test("regressions: clearSceneOwnership, UI host failure cleanup, transition handle settlement, and encodeScalar", () => {
  const Route = defineComponent("Route", {
    screen: enumField(["lobby", "run"], "lobby"),
    label: shortString(16, "entry"),
  });
  const registry = new ComponentRegistry().register(Transform2D).register(Route);
  const docs = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            hero: { Transform2D: {}, Route: { screen: "lobby", label: "hero" } },
            crate: { Transform2D: {} },
          },
          ui: { overlay: { id: "a-overlay" } },
        }),
        "a.scene",
        registry,
      ),
    ],
    [
      "b.scene",
      parseDocument(
        JSON.stringify({ entities: { wall: { Transform2D: {} } } }),
        "b.scene",
        registry,
      ),
    ],
  ]);
  const builtA = buildScene("a.scene", { documents: docs, registry });
  const builtB = buildScene("b.scene", { documents: docs, registry });

  // #7: encodeScalarValue and encodeScalar support enumField & shortString and validate errors
  const routeFields = registry.get("Route")!.fields;
  const screenField = routeFields.get("screen")! as ScalarFieldType;
  const labelField = routeFields.get("label")! as ScalarFieldType;
  expect(encodeScalarValue(screenField, "run", () => 0)).toBe("run");
  expect(encodeScalar(screenField, "run", () => 0) as unknown).toBe("run");
  expect(encodeScalarValue(labelField, "boss-1", () => 0)).toBe("boss-1");
  expect(encodeScalar(labelField, "boss-1", () => 0) as unknown).toBe("boss-1");
  expect(() => encodeScalarValue(screenField, "invalid", () => 0)).toThrow(
    /there is no value "invalid"/,
  );
  expect(() => encodeScalarValue(labelField, "exceeds-16-utf8-bytes!", () => 0)).toThrow(
    /exceeding maxBytes/,
  );

  let shouldThrowBeforeSwitch = false;
  const blockerPlugin: Plugin = {
    name: "switch-blocker",
    build(b) {
      b.phase("preSwitch", { before: "first" }).system(
        "preSwitch",
        "throw-before-switch",
        () => () => {
          if (shouldThrowBeforeSwitch) throw new Error("step aborted before switch");
        },
      );
    },
  };
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(blockerPlugin)
      .use(scenesPlugin)
      .use(transformPlugin)
      .component(Route),
  );
  provideScenes(app, [builtA, builtB], { resolveAsset: () => 0 });
  const sceneA = enterScene(app, "a.scene");
  const hero = sceneA.entities.get("hero")!;
  const crate = sceneA.entities.get("crate")!;

  // #1: clearSceneOwnership on a scene-spawned entity keeps it across scene switch and retains sceneIdOf
  expect(isSceneOwned(app.world, hero)).toBe(true);
  expect(clearSceneOwnership(app.world, hero)).toBe(true);
  expect(isSceneOwned(app.world, hero)).toBe(false);
  expect(sceneIdOf(app.world, hero)).toBe("hero");

  // #6.1: registerSceneUiHost throwing during initial mount removes the failed host registration
  let mountAttempts = 0;
  const badHost: SceneUiHost = {
    mount() {
      mountAttempts++;
      throw new Error("mount failed");
    },
  };
  expect(() => registerSceneUiHost(app, badHost)).toThrow(/mount failed/);
  expect(mountAttempts).toBe(1);

  // #6.2: inFlightTransition settles as failed at step end when step aborts after scenes.sample or scenes.switch is disabled
  shouldThrowBeforeSwitch = true;
  const checkpoint = app.world.snapshot();
  const abortedHandle = requestSceneChange(app, "b.scene");
  expect(() => app.step()).toThrow(/step aborted before switch/);
  expect(abortedHandle.status).toBe("failed");
  expect(abortedHandle.cancel()).toBe(false);
  expect(app.world.restoreStatus).toBe("faulted");
  app.world.restore(checkpoint);
  shouldThrowBeforeSwitch = false;

  app.setSystemEnabled("first", "scenes.switch", false);
  const disabledHandle = requestSceneChange(app, "b.scene");
  app.step();
  expect(disabledHandle.status).toBe("failed");
  expect(currentScene(app.world).file).toBe("a.scene");
  app.setSystemEnabled("first", "scenes.switch", true);

  // #6.3: re-entrant requestSceneChange inside superseded listener does not overwrite innermost request
  const offTrans = onSceneTransition(app, (outcome) => {
    if (outcome.file === "b.scene" && outcome.status === "superseded") {
      requestSceneChange(app, "a.scene");
    }
  });
  const h1 = requestSceneChange(app, "b.scene");
  const h2 = requestSceneChange(app, "b.scene");
  expect(h1.status).toBe("superseded");
  expect(h2.status).toBe("superseded");
  app.step();
  expect(currentScene(app.world).file).toBe("a.scene");
  expect(mountAttempts).toBe(1);
  offTrans();

  // #1: switching away despawns crate while detached hero survives
  enterScene(app, "b.scene");
  expect(app.world.isAlive(crate)).toBe(false);
  expect(app.world.isAlive(hero)).toBe(true);
  expect(sceneIdOf(app.world, hero)).toBe("hero");

  // #2 + #3: in production builds, step() still marks app.isStepping=true and defers Scope close uninterruptibly until onStepEnd
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  let leaveStepping: boolean | undefined;
  let finalizedDuringLeave = false;
  let finalizedAfterStep = false;
  const offProdLeave = onSceneLeave(app, () => {
    leaveStepping = app.isStepping;
  });
  try {
    Effect.runSync(
      Scope.addFinalizer(
        currentSceneContext(app)!.scope,
        Effect.sync(() => {
          finalizedDuringLeave = app.isStepping;
          finalizedAfterStep = true;
        }),
      ),
    );
    requestSceneChange(app, "a.scene");
    app.step();
    expect(leaveStepping).toBe(true);
    expect(finalizedDuringLeave).toBe(false);
    expect(finalizedAfterStep).toBe(true);
  } finally {
    offProdLeave();
    process.env.NODE_ENV = prevEnv;
  }
});
