import { expect, test } from "bun:test";

import {
  defineBlueprint,
  defineComponent,
  defineRawResource,
  entry,
  i32,
  u32,
  type EntityId,
} from "@takten/ecs";
import { createApp, type App, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { ReplayPlayer, createRecorder, replayPlugin } from "@takten/replay";
import { ChildOf, Transform2D, addTransform, transformPlugin } from "@takten/transform";
import { Effect, Exit, Layer, Scope } from "effect";

import { ComponentRegistry, buildScene, compilePrefab, compileScene, parseDocument } from "./index";
import { decodeSceneParams, encodeSceneParams, writeSceneParamsBuffer } from "./defineScene";
import { hashOf } from "./library";
import { MAX_SCENE_PARAM_BYTES } from "./members";
import {
  Library,
  Persistent,
  SceneInput,
  SceneScoped,
  SceneScreenHost,
  SceneUiOverlayHost,
  currentScene,
  currentSceneContext,
  currentSceneParams,
  defineScene,
  defineSceneResource,
  enterScene,
  isPersistent,
  isSceneOwned,
  markPersistent,
  markSceneOwned,
  onSceneEnter,
  provideScenes,
  registerScene,
  registerSceneScreenHost,
  registerSceneUiHost,
  requestScene,
  requestSceneChange,
  sceneEntity,
  sceneIdOf,
  sceneRegistryPlugin,
  scenesPlugin,
  spawnPrefabPart,
  type SceneHookContext,
  type SceneScreenHostApi,
  type SceneUiHost,
} from "./runtime";

interface FakeUiNode {
  readonly kind: string;
  readonly props: unknown;
}

function TitleScreen(): FakeUiNode {
  return { kind: "title", props: {} };
}

function BattleScreen(props: {
  readonly level: number;
  readonly wave: number;
  readonly onRetreat: () => void;
}): FakeUiNode {
  return { kind: "battle", props };
}

test("explicit ownership: non-scene Transform2D entities survive while transformless SceneScoped entities despawn", () => {
  const TagData = defineComponent("TagData", { value: i32(0) });
  const registry = new ComponentRegistry().register(Transform2D).register(TagData);
  const docs = new Map([
    [
      "a.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            prop: { Transform2D: { x: 10 } },
            logicOnly: { TagData: { value: 7 } },
          },
        }),
        "a.scene",
        registry,
      ),
    ],
    [
      "b.scene",
      parseDocument(
        JSON.stringify({ entities: { beacon: { TagData: { value: 99 } } } }),
        "b.scene",
        registry,
      ),
    ],
  ]);

  const app = buildTestApp(
    createApp({ maxEntities: 32 }).use(scenesPlugin).use(transformPlugin).component(TagData),
  );
  const { world } = app;
  provideScenes(
    app,
    [
      buildScene("a.scene", { documents: docs, registry }),
      buildScene("b.scene", { documents: docs, registry }),
    ],
    { resolveAsset: () => 0 },
  );

  // Caller-spawned entity WITH Transform2D (e.g. camera/cursor), never marked SceneScoped.
  const callerCamera = world.spawn();
  addTransform(world, callerCamera, { x: 120, y: -30 });

  // Caller-spawned entity WITH Transform2D explicitly marked Persistent, plus a ChildOf child.
  const persistentHero = world.spawn();
  addTransform(world, persistentHero, { x: 40 });
  world.addTag(persistentHero, Persistent);
  const persistentBadge = world.spawn();
  world.add(persistentBadge, TagData, { value: 3 });
  world.relate(persistentBadge, ChildOf, persistentHero);
  markSceneOwned(world, persistentBadge); // child under Persistent ancestor stays even if marked SceneScoped!
  const manualPersistent = world.spawn();
  addTransform(world, manualPersistent, { x: 50 });
  markPersistent(world, manualPersistent);

  // Caller-spawned transformless entity explicitly marked SceneScoped.
  const manualSceneTimer = world.spawn();
  world.add(manualSceneTimer, TagData, { value: 12 });
  markSceneOwned(world, manualSceneTimer);
  expect(world.has(manualSceneTimer, SceneScoped)).toBe(true);
  expect(world.has(manualSceneTimer, Transform2D)).toBe(false);

  const sceneA = enterScene(world, "a.scene");
  const propA = sceneA.entities.get("prop")!;
  const logicA = sceneA.entities.get("logicOnly")!;
  expect(isSceneOwned(world, propA)).toBe(true);
  expect(isSceneOwned(world, logicA)).toBe(true);
  expect(isSceneOwned(world, callerCamera)).toBe(false);
  expect(isPersistent(world, persistentHero)).toBe(true);
  expect(isPersistent(world, persistentBadge)).toBe(true);
  expect(isPersistent(world, manualPersistent)).toBe(true);

  // Switch to B and re-enter A: Transform2D caller entity & Persistent survive; SceneScoped (with or without Transform2D) despawn.
  enterScene(world, "b.scene");
  expect(world.isAlive(callerCamera)).toBe(true);
  expect(world.isAlive(persistentHero)).toBe(true);
  expect(world.isAlive(persistentBadge)).toBe(true);
  expect(world.isAlive(manualPersistent)).toBe(true);
  expect(world.isAlive(propA)).toBe(false);
  expect(world.isAlive(logicA)).toBe(false);
  expect(world.isAlive(manualSceneTimer)).toBe(false);

  enterScene(world, "a.scene");
  expect(world.isAlive(callerCamera)).toBe(true);
  expect(world.isAlive(persistentHero)).toBe(true);
  expect(world.isAlive(persistentBadge)).toBe(true);
  expect(world.isAlive(manualPersistent)).toBe(true);
});

test("defineScene supports typed params, direct TSX screen binding, ctx.spawn/resource, and SceneContext.scope cleanup across leave, re-enter, scrub, and dispose", () => {
  const Enemy = defineComponent("Enemy", { hp: i32(10) });
  const registry = new ComponentRegistry().register(Transform2D).register(Enemy);
  const docs = new Map([
    [
      "arena.scene",
      parseDocument(
        JSON.stringify({
          entities: {
            floor: { Transform2D: { x: 0 } },
          },
        }),
        "arena.scene",
        registry,
      ),
    ],
    [
      "kit.prefab",
      parseDocument(
        JSON.stringify({
          root: "kit",
          entities: {
            kit: { Transform2D: {} },
            minion: { parent: "kit", Transform2D: { x: 5 }, Enemy: { hp: 25 } },
          },
        }),
        "kit.prefab",
        registry,
      ),
    ],
  ]);
  const arenaLayout = buildScene("arena.scene", { documents: docs, registry });
  const kitPrefab = compilePrefab("kit.prefab", {
    documents: docs,
    registry,
    resolveAsset: () => 0,
  });
  const enemyBp = defineBlueprint("inline-enemy", [entry(Enemy, { hp: 55 })]);

  const WaveCounter = defineSceneResource("WaveCounter", {
    create: () => ({ wave: 1 }),
  });

  const events: string[] = [];
  const mountedScreens: Map<string, FakeUiNode> = new Map();

  interface BattleParams {
    readonly level: number;
    readonly boss: string;
  }
  interface BattleProps {
    readonly level: number;
    readonly wave: number;
    readonly onRetreat: () => void;
  }

  const TitleScene = defineScene({
    id: "title",
    screen: TitleScreen,
    onEnter(ctx) {
      events.push(`enter:title#${ctx.switches}`);
      Effect.runSync(
        Scope.addFinalizer(
          ctx.scope,
          Effect.sync(() => events.push(`scope:title#${ctx.switches}`)),
        ),
      );
    },
    onLeave(ctx) {
      events.push(`leave:title#${ctx.switches}`);
    },
  });

  let spawnedPlain: EntityId = 0 as EntityId;
  let spawnedBp: EntityId = 0 as EntityId;
  let spawnedChild: EntityId = 0 as EntityId;

  const BattleScene = defineScene<BattleParams, BattleProps>({
    id: "battle",
    layout: arenaLayout,
    screen: BattleScreen,
    screenProps: (ctx) => ({
      level: ctx.params.level,
      wave: ctx.resource(WaveCounter).wave,
      onRetreat: () => {
        requestSceneChange(ctx.world, TitleScene);
      },
    }),
    onEnter(ctx) {
      const state = ctx.resource(WaveCounter, { wave: ctx.params.level * 10 });
      events.push(
        `enter:battle#${ctx.switches}:level=${ctx.params.level}:boss=${ctx.params.boss}:wave=${state.wave}`,
      );
      spawnedPlain = ctx.spawn();
      ctx.world.add(spawnedPlain, Enemy, { hp: ctx.params.level });
      spawnedBp = ctx.spawn(enemyBp);
      const spawnedPref = ctx.spawn(kitPrefab);
      spawnedChild = spawnedPref.entities.get("minion")!;
      Effect.runSync(
        Scope.addFinalizer(
          ctx.scope,
          Effect.sync(() => events.push(`scope:battle#${ctx.switches}`)),
        ),
      );
    },
    onLeave(ctx) {
      events.push(`leave:battle#${ctx.switches}:level=${ctx.params.level}`);
    },
  });

  // Compile-time type safety assertions
  const verifyTypes = (app: App) => {
    // @ts-expect-error BattleScene requires BattleParams
    enterScene(app, BattleScene);
    // @ts-expect-error BattleScene params reject wrong field type
    requestSceneChange(app, BattleScene, { level: "one", boss: "slime" });
    // @ts-expect-error TitleScene takes no params
    requestSceneChange(app, TitleScene, { extra: true });
    defineScene<BattleParams, BattleProps>({
      id: "bad-screen-props",
      screen: BattleScreen,
      // @ts-expect-error screenProps must return BattleProps
      screenProps: () => ({ level: "wrong" }),
    });
  };
  expect(verifyTypes).toBeFunction();

  const screenHost: SceneScreenHostApi<FakeUiNode> = {
    mount(req) {
      const token = `${req.scene}#${req.switches}`;
      const node = req.screen(req.props);
      mountedScreens.set(token, node);
      events.push(`mount:${token}:${node.kind}`);
      return () => {
        mountedScreens.delete(token);
        events.push(`unmount:${token}:${node.kind}`);
      };
    },
  };

  const appScope = Scope.makeUnsafe("sequential");
  const app = buildTestApp(
    createApp({ maxEntities: 32, seed: 1, rollback: true })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(sceneRegistryPlugin([TitleScene, BattleScene]))
      .component(Enemy)
      .provide(SceneScreenHost, {
        backend: "test-screen-host",
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.succeed(SceneScreenHost, screenHost),
      }),
    appScope,
  );

  // Enter TitleScene
  enterScene(app, TitleScene);
  expect(currentScene(app.world)).toEqual({ file: "title", switches: 1 });
  expect(currentSceneParams(app)).toBeUndefined();
  expect([...mountedScreens.keys()]).toEqual(["title#1"]);

  // Transition to BattleScene with typed params
  enterScene(app, BattleScene, { level: 3, boss: "hydra" });
  app.world.flush();
  expect(currentScene(app.world)).toEqual({ file: "battle", switches: 2 });
  expect(currentSceneParams<BattleParams>(app)).toEqual({ level: 3, boss: "hydra" });
  expect([...mountedScreens.keys()]).toEqual(["battle#2"]);
  expect(mountedScreens.get("battle#2")?.props).toMatchObject({ level: 3, wave: 30 });
  expect(isSceneOwned(app.world, spawnedPlain)).toBe(true);
  expect(isSceneOwned(app.world, spawnedBp)).toBe(true);
  expect(isSceneOwned(app.world, spawnedChild)).toBe(true);
  expect(sceneIdOf(app.world, sceneEntity(app.world, "floor")!)).toBe("floor");

  // Snapshot inside BattleScene (level 3)
  const snapBattle = app.world.snapshot();

  // Trigger retreat callback inside mounted BattleScreen -> queues recordable transition back to TitleScene
  const battleProps = mountedScreens.get("battle#2")!.props as BattleProps;
  battleProps.onRetreat();
  expect(currentScene(app.world).file).toBe("battle"); // pause/step-safe: not switched until step()
  app.step();

  expect(currentScene(app.world)).toEqual({ file: "title", switches: 3 });
  expect([...mountedScreens.keys()]).toEqual(["title#3"]);
  expect(app.world.isAlive(spawnedPlain)).toBe(false);
  expect(app.world.isAlive(spawnedBp)).toBe(false);
  expect(app.world.isAlive(spawnedChild)).toBe(false);

  // Scrub back to BattleScene snapshot: screen remounts with restored params & fresh SceneContext.scope!
  app.world.restore(snapBattle);
  expect(currentScene(app.world)).toEqual({ file: "battle", switches: 2 });
  expect(currentSceneParams<BattleParams>(app)).toEqual({ level: 3, boss: "hydra" });
  expect([...mountedScreens.keys()]).toEqual(["battle#2"]);
  expect(mountedScreens.get("battle#2")?.props).toMatchObject({ level: 3, wave: 1 });

  // Re-enter BattleScene with new params, then dispose World: onLeave + screen unmount + scope finalizer execute cleanly
  enterScene(app, BattleScene, { level: 5, boss: "wyrm" });
  events.length = 0;
  app.world.dispose();
  expect(mountedScreens.size).toBe(0);
  expect(events).toEqual(["leave:battle#3:level=5", "unmount:battle#3:battle", "scope:battle#3"]);
  Effect.runSync(Scope.close(appScope, Exit.void));
});

test("typed requestSceneChange(sceneDef, params) is pause/single-step safe and replays identically with ReplayPlayer", async () => {
  const Input = defineRawResource("TestInput", 4);
  const Progress = defineComponent("Progress", { level: i32(0), score: u32(0) });

  interface StageParams {
    readonly level: number;
    readonly bonus: number;
  }

  const LobbyScene = defineScene({
    id: "lobby",
    onEnter(ctx) {
      const e = ctx.spawn();
      ctx.world.add(e, Progress, { level: 0, score: 1 });
    },
  });

  const StageScene = defineScene<StageParams>({
    id: "stage",
    onEnter(ctx) {
      const e = ctx.spawn();
      ctx.world.add(e, Progress, { level: ctx.params.level, score: ctx.params.bonus });
    },
  });

  function buildGame(recorderPlugin?: Plugin): App {
    const b = createApp({ maxEntities: 16, seed: 9, rollback: true })
      .use(scenesPlugin)
      .use(replayPlugin)
      .component(Progress)
      .resource(Input)
      .system("update", "tick-score", (app) => () => {
        app.world.query(Progress).each((_eid, p) => {
          p.score += 1;
        });
      });
    if (recorderPlugin) b.use(recorderPlugin);
    const app = buildTestApp(b);
    app.world.getResource(Library).register(LobbyScene);
    registerScene(app, StageScene);
    enterScene(app, LobbyScene);
    return app;
  }

  const recorder = createRecorder({
    inputs: [Input, SceneInput],
    contentHash: "v1",
    codeHash: "v1",
  });
  const live = buildGame(recorder.plugin);
  live.stepN(2);

  // Pause and queue typed transition with params
  live.setExecutionPhase("paused_idle");
  const handle = requestSceneChange(live, StageScene, { level: 4, bonus: 500 });
  expect(handle.status).toBe("pending");
  live.frame(1 / 60);
  expect(currentScene(live.world).file).toBe("lobby");

  // Single-step executes the transition
  live.setExecutionPhase("stepping_once");
  live.step();
  expect(handle.status).toBe("completed");
  expect(await handle.completed).toEqual({ status: "completed", file: "stage", switches: 2 });
  expect(currentScene(live.world)).toEqual({ file: "stage", switches: 2 });
  expect(currentSceneParams<StageParams>(live)).toEqual({ level: 4, bonus: 500 });

  live.setExecutionPhase("playing");
  live.stepN(3);

  // Replay into fresh App reproduces typed params & exact state hashes!
  const replayed = buildGame();
  const player = new ReplayPlayer(replayed, recorder.recording(), {
    inputs: [Input, SceneInput],
    inputHooks: [],
    contentHash: "v1",
    codeHash: "v1",
  });
  expect(player.run()).toBeNull();
  expect(currentScene(replayed.world)).toEqual({ file: "stage", switches: 2 });
  expect(currentSceneParams<StageParams>(replayed)).toEqual({ level: 4, bonus: 500 });
  expect(replayed.world.stateHash()).toBe(live.world.stateHash());
});

test("defineScene supports string/CompiledScene layouts, SceneUiHost.mountScreen adapter, requestScene, and nested spawnPrefabPart ownership", () => {
  const Marker = defineComponent("Marker", { tag: i32(0) });
  const registry = new ComponentRegistry().register(Transform2D).register(Marker);
  const docs = new Map([
    [
      "hall.scene",
      parseDocument(
        JSON.stringify({ entities: { pillar: { Transform2D: { x: 15 }, Marker: { tag: 1 } } } }),
        "hall.scene",
        registry,
      ),
    ],
    [
      "kit.prefab",
      parseDocument(
        JSON.stringify({
          root: "kit",
          entities: {
            kit: { Transform2D: {} },
            sword: { parent: "kit", Transform2D: { x: 4 }, Marker: { tag: 2 } },
          },
        }),
        "kit.prefab",
        registry,
      ),
    ],
  ]);
  const builtHall = buildScene("hall.scene", { documents: docs, registry });
  const kit = compilePrefab("kit.prefab", { documents: docs, registry, resolveAsset: () => 0 });

  const mounted: string[] = [];
  const unifiedHost: SceneUiHost<FakeUiNode> = {
    mount(ref, ctx) {
      mounted.push(`overlay:${ctx.scene}:${ref.id}`);
      return () => mounted.push(`unmount-overlay:${ctx.scene}:${ref.id}`);
    },
    mountScreen(req) {
      const node = req.screen(req.props);
      mounted.push(`screen:${req.scene}:${node.kind}`);
      return () => mounted.push(`unmount-screen:${req.scene}:${node.kind}`);
    },
  };

  const compiledNext = compileScene("hall.scene", {
    documents: docs,
    registry,
    resolveAsset: () => 0,
  });
  const HallScene = defineScene<{ readonly label: string }, { readonly label: string }, FakeUiNode>(
    {
      id: "hall-alias",
      layout: "hall.scene",
      screen: (props) => ({ kind: `hall:${props.label}`, props }),
      screenProps: (ctx: SceneHookContext<{ readonly label: string }>) => ({
        label: ctx.params.label,
      }),
    },
  );
  const NextScene = defineScene({ id: "next", layout: compiledNext });

  const app = buildTestApp(
    createApp({ maxEntities: 32 })
      .use(scenesPlugin)
      .use(transformPlugin)
      .component(Marker)
      .provide(SceneUiOverlayHost, {
        backend: "unified-ui",
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.succeed(SceneUiOverlayHost, unifiedHost),
      }),
  );
  provideScenes(app, [builtHall], { resolveAsset: () => 0 });
  registerScene(app, HallScene);
  registerScene(app, NextScene);

  // Registering a failing screen host before any active scene with a screen succeeds, then unsubscribes cleanly
  const unsubEarlyFail = registerSceneScreenHost(app, {
    mount() {
      throw new Error("screen host failed");
    },
  });
  unsubEarlyFail();

  enterScene(app, HallScene, { label: "North" });
  expect(mounted).toEqual(["screen:hall-alias:hall:North"]);
  expect(sceneIdOf(app.world, sceneEntity(app.world, "pillar")!)).toBe("pillar");

  // Throwing on immediate mount removes failed screen host registration cleanly
  expect(() =>
    registerSceneScreenHost(app, {
      mount() {
        throw new Error("boom");
      },
    }),
  ).toThrow(/boom/);

  // spawnPrefabPart onto scene entity vs persistent entity obeys single explicit ownership
  const pillar = sceneEntity(app.world, "pillar")!;
  const callerRoot = app.world.spawn();
  addTransform(app.world, callerRoot);
  const sceneSword = spawnPrefabPart(app, kit, "sword", undefined, pillar);
  const callerSword = spawnPrefabPart(app, kit, "sword", undefined, callerRoot);
  app.world.flush();

  requestScene(app.world, NextScene);
  app.step();
  expect(sceneIdOf(app.world, sceneEntity(app.world, "pillar")!)).toBe("pillar");
  expect(app.world.isAlive(sceneSword.root)).toBe(false);
  expect(app.world.isAlive(callerSword.root)).toBe(true);
  expect(mounted).toEqual(["screen:hall-alias:hall:North", "unmount-screen:hall-alias:hall:North"]);
});

test("defineScene validates scene params and registration errors explicitly", () => {
  const app = buildTestApp(createApp({ maxEntities: 16 }).use(scenesPlugin));
  const Unregistered = defineScene<{ readonly n: number }>({ id: "unregistered" });
  expect(() => enterScene(app, Unregistered, { n: 1 })).toThrow(/not registered/);

  const HeavyScene = defineScene<{ readonly payload: string }>({ id: "heavy" });
  registerScene(app, HeavyScene);
  expect(() => requestSceneChange(app, HeavyScene, { payload: "x".repeat(600) })).toThrow(
    /exceeding limit/,
  );

  const offUi = registerSceneUiHost(app, { mount() {} });
  offUi();
  expect(currentSceneContext(app)).toBeUndefined();
});

test("regressions: re-entrant enterScene in onEnter, same-(hash, switches) param restore, CompiledScene.ui, param validation, headless screenProps skip, and hash consistency", () => {
  // 1. Re-entrant enterScene inside onEnter (both clean return and throwing after re-entrant transition)
  const log: string[] = [];
  const mountedScreens = new Map<string, FakeUiNode>();
  const RedirectTarget = defineScene<
    { readonly tag: string },
    { readonly tag: string },
    FakeUiNode
  >({
    id: "redirect-target",
    screen: (props) => ({ kind: `target:${props.tag}`, props }),
    screenProps: (ctx) => ({ tag: ctx.params.tag }),
    onEnter(ctx) {
      log.push(`enter:target:${ctx.params.tag}`);
    },
  });
  const RedirectSource = defineScene({
    id: "redirect-source",
    screen: TitleScreen,
    onEnter(ctx) {
      log.push("enter:source");
      enterScene(ctx.world, RedirectTarget, { tag: "inner" });
    },
  });
  const ThrowingAfterRedirect = defineScene({
    id: "throw-after-redirect",
    screen: TitleScreen,
    onEnter(ctx) {
      enterScene(ctx.world, RedirectTarget, { tag: "survived" });
      throw new Error("outer failed after redirect");
    },
  });

  const app = buildTestApp(
    createApp({ maxEntities: 16, rollback: true })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(sceneRegistryPlugin([RedirectSource, RedirectTarget, ThrowingAfterRedirect]))
      .provide(SceneScreenHost, {
        backend: "test-screen",
        capabilities: { deterministic: true, rollback: true, presentationOnly: true },
        layer: Layer.succeed(SceneScreenHost, {
          mount(req) {
            const key = `${req.scene}#${req.switches}`;
            const node = req.screen(req.props) as FakeUiNode;
            mountedScreens.set(key, node);
            log.push(`mount:${key}:${node.kind}`);
            return () => {
              mountedScreens.delete(key);
              log.push(`unmount:${key}:${node.kind}`);
            };
          },
        }),
      }),
  );
  onSceneEnter(app, (ev) => log.push(`listener:${ev.file}#${ev.switches}`));

  enterScene(app, RedirectSource);
  expect(currentScene(app.world)).toEqual({ file: "redirect-target", switches: 2 });
  expect([...mountedScreens.entries()]).toEqual([
    ["redirect-target#2", { kind: "target:inner", props: { tag: "inner" } }],
  ]);
  expect(log).toEqual([
    "enter:source",
    "enter:target:inner",
    "mount:redirect-target#2:target:inner",
    "listener:redirect-target#2",
  ]);

  expect(() => enterScene(app, ThrowingAfterRedirect)).toThrow(/outer failed after redirect/);
  expect(currentScene(app.world)).toEqual({ file: "redirect-target", switches: 4 });
  expect(currentSceneContext(app)?.file).toBe("redirect-target");
  expect([...mountedScreens.keys()]).toEqual(["redirect-target#4"]);

  // 2. Same-(hash, switches) different-params rollback restore remounts screen and updates currentSceneParams
  enterScene(app, RedirectTarget, { tag: "branch-a" });
  const snapA = app.world.snapshot();
  // Restore back to switches=4 ("survived"), then branch to switches=5 with "branch-b"
  app.world.restore(snapA);
  expect(currentSceneParams<{ readonly tag: string }>(app)).toEqual({ tag: "branch-a" });
  enterScene(app, RedirectTarget, { tag: "branch-a" }); // switches=6
  const snapBranchA = app.world.snapshot();
  // Rewind to switches=5 and enter RedirectTarget at switches=6 with "branch-b"
  app.world.restore(snapA);
  enterScene(app, RedirectTarget, { tag: "branch-b" }); // switches=6, same hash & switches, different params!
  expect(currentSceneParams<{ readonly tag: string }>(app)).toEqual({ tag: "branch-b" });
  expect(mountedScreens.get("redirect-target#6")?.kind).toBe("target:branch-b");

  app.world.restore(snapBranchA);
  expect(currentScene(app.world)).toEqual({ file: "redirect-target", switches: 6 });
  expect(currentSceneParams<{ readonly tag: string }>(app)).toEqual({ tag: "branch-a" });
  expect(mountedScreens.get("redirect-target#6")?.kind).toBe("target:branch-a");

  // 3. CompiledScene.ui overlays mount when defineScene uses layout: compiledScene
  const reg = new ComponentRegistry().register(Transform2D);
  const compiledWithUi = compileScene("ui-compiled.scene", {
    documents: new Map([
      [
        "ui-compiled.scene",
        parseDocument(
          JSON.stringify({
            entities: { anchor: { Transform2D: {} } },
            ui: { hud: { id: "compiled-hud", order: 1, props: { compact: true } } },
          }),
          "ui-compiled.scene",
          reg,
        ),
      ],
    ]),
    registry: reg,
    resolveAsset: () => 0,
  });
  const CompiledUiScene = defineScene({ id: "compiled-ui", layout: compiledWithUi });
  registerScene(app, CompiledUiScene);
  const overlays: string[] = [];
  const offOverlay = registerSceneUiHost(app, {
    mount(ref) {
      overlays.push(`mount:${ref.id}`);
      return () => overlays.push(`unmount:${ref.id}`);
    },
  });
  enterScene(app, CompiledUiScene);
  expect(overlays).toEqual(["mount:compiled-hud"]);
  enterScene(app, RedirectTarget, { tag: "after-ui" });
  expect(overlays).toEqual(["mount:compiled-hud", "unmount:compiled-hud"]);
  offOverlay();

  // 4. Param serialization validation (multi-byte UTF-8, capacity overflow atomicity, non-plain objects, non-finite, circular)
  const exact506 = { t: "€".repeat(166) }; // canonical JSON: `{"t":"` (6) + 166*3 (498) + `"}` (2) = 506 bytes
  const encodedExact = encodeSceneParams("utf8", exact506);
  expect(encodedExact.length).toBe(MAX_SCENE_PARAM_BYTES);
  const over506 = { t: `${"€".repeat(166)}a` }; // 507 bytes
  expect(() => encodeSceneParams("utf8", over506)).toThrow(/exceeding limit 506/);

  const arenaSlice = new Uint8Array(8);
  arenaSlice.set([3, 0, 123, 34, 97, 0, 0, 0]);
  expect(() => writeSceneParamsBuffer(arenaSlice, 0, new Uint8Array(7))).toThrow(
    /exceed Arena buffer capacity/,
  );
  // Overflow must leave existing Arena buffer completely untouched
  expect([...arenaSlice]).toEqual([3, 0, 123, 34, 97, 0, 0, 0]);

  class CustomParam {
    readonly x = 1;
  }
  const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { ok: true });
  expect(encodeSceneParams("null-proto", nullProto).length).toBeGreaterThan(0);
  expect(() => encodeSceneParams("bad", new Date())).toThrow(
    /plain objects and arrays \(got Date\)/,
  );
  expect(() => encodeSceneParams("bad", new Map())).toThrow(/got Map/);
  expect(() => encodeSceneParams("bad", new Set())).toThrow(/got Set/);
  expect(() => encodeSceneParams("bad", /abc/)).toThrow(/got RegExp/);
  expect(() => encodeSceneParams("bad", new CustomParam())).toThrow(/got CustomParam/);
  expect(() => encodeSceneParams("bad", { v: Number.NaN })).toThrow(/non-finite numbers/);
  expect(() => encodeSceneParams("bad", { v: Number.POSITIVE_INFINITY })).toThrow(
    /non-finite numbers/,
  );
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  expect(() => encodeSceneParams("bad", circular)).toThrow(/circular references/);

  // 5. Headless app without any screen host never invokes screenProps(ctx)
  let screenPropsCalls = 0;
  const LazyRes = defineSceneResource("LazyRes", {
    create: () => {
      screenPropsCalls += 100;
      return { ready: true };
    },
  });
  const HeadlessScreenScene = defineScene<void, { readonly ready: boolean }, FakeUiNode>({
    id: "headless-screen",
    screen: (props) => ({ kind: "headless", props }),
    screenProps: (ctx) => {
      screenPropsCalls++;
      return ctx.resource(LazyRes);
    },
  });
  const headless = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(scenesPlugin)
      .use(sceneRegistryPlugin([HeadlessScreenScene])),
  );
  enterScene(headless, HeadlessScreenScene);
  expect(screenPropsCalls).toBe(0);
  expect(currentSceneContext(headless)?.has(LazyRes)).toBe(false);

  // 6. Hash consistency: SceneDefinition.hash matches hashOf(id) and Library.register honors it
  expect(HeadlessScreenScene.hash).toBe(hashOf(HeadlessScreenScene.id));
  expect(headless.world.getResource(Library).definitions.get(hashOf(HeadlessScreenScene.id))).toBe(
    HeadlessScreenScene,
  );

  // 7. Truncated UTF-8 bytes in scene params are rejected cleanly by decodeSceneParams.
  expect(() => decodeSceneParams("bad", new Uint8Array([0x22, 0xe2, 0x82]))).toThrow(
    /failed to decode scene params/,
  );
});
