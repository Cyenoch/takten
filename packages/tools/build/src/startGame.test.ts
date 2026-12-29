import { afterEach, beforeEach, expect, jest, spyOn, test } from "bun:test";
import { defineComponent, u32, type EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp, type App, type AppOptions } from "@takten/core";
import {
  DOWNLOAD_PAUSES,
  downloadError,
  Platform,
  PlatformError,
  statusError,
  WasmError,
  WebGL2Error,
  type PlatformApi,
  type StartState,
  type StartText,
} from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { headlessForTests } from "@takten/platform/testing";
import { NATIVE_EVENT, nativePlatform, type NativeHostBindings } from "@takten/platform/native";
import { DEFAULT_LAYERS, Render, RenderBase, WebGPUError } from "@takten/render";
import {
  buildScene,
  ComponentRegistry,
  onInitialPresentation,
  onSceneEnter,
  parseDocument,
  prepareScenePresentation,
  presentationOf,
} from "@takten/scene";
import {
  GlobalTransform3D,
  Transform2D,
  Transform3D,
  transform3D,
  transformPlugin,
} from "@takten/transform";
import { Context, Deferred, Duration, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { TestClock } from "effect/testing";

import { withAssetPaths } from "./runtime/assetPaths";
import { createGameApp } from "./runtime/createGameApp";
import { runDev } from "./runtime/dev";
import { RESUME, type HotPage } from "./runtime/hotReload";
import { nativeStart, runNative } from "./runtime/start/native";
import type { Start } from "./runtime/start/start";
import { startGame } from "./runtime/startGame";

const openScopes: Scope.Closeable[] = [];

beforeEach(() => {
  // The failures are written to the log, which is not what is tested.
  spyOn(console, "error").mockImplementation(() => {});
  spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(async () => {
  for (const scope of openScopes.splice(0)) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  jest.restoreAllMocks();
});

const Look = defineComponent("StartLook", { picture: u32(0) });
const Ground = defineComponent("StartGround", { map: u32(0) });
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(Look, { fields: { picture: { asset: "texture", inSteps: false } } })
  .register(Ground, { fields: { map: { asset: "map", inSteps: true } } });

const FILE = "room.scene";
const ENTITIES = {
  a: { Transform2D: {}, StartLook: { picture: "a.png" } },
  b: { Transform2D: {}, StartLook: { picture: "b.png" } },
  ground: { Transform2D: {}, StartGround: { map: "room.map" } },
};
const documents = new Map([
  [FILE, parseDocument(JSON.stringify({ entities: ENTITIES }), FILE, registry)],
]);
const scene = buildScene(FILE, { documents, registry });
const options = { documents: { [FILE]: scene }, startScene: FILE, names: {} };

/** Every text is its own name. */
const texts = new Proxy({} as Record<StartText, string>, { get: (_, key) => key });

async function settle() {
  for (let i = 0; i < 100; i++) await Promise.resolve();
}

/** Throws or waits instead of answering with the file. */
type Network = (path: string) => Promise<void> | void;

class StartupRender extends RenderBase {
  constructor(private readonly waitForDrawable: () => Promise<void>) {
    super(DEFAULT_LAYERS, { width: 320, height: 180, pixelRatio: 1 });
  }

  protected override prepareCurrent(onProgress?: (fraction: number) => void) {
    const wait = this.waitForDrawable;
    return Effect.gen(function* () {
      yield* Effect.promise(wait);
      onProgress?.(0.5);
      yield* Effect.promise(wait);
      onProgress?.(1);
    });
  }

  override textureSize() {
    return undefined;
  }

  override screenshot() {
    return Effect.fail(new PlatformError({ detail: "headless probe" }));
  }
}

/** A player whose game loads `engine.wasm` in `configure`, and the files of the room with the registry. */
function play(
  network: Network = () => {},
  {
    draw = () => {},
    kinds = ["texture", "map"],
    render = undefined as StartupRender | undefined,
    screen = undefined as Start | undefined,
    /** The file that needs `golden.egg`, of a kind that nothing loads. */
    needsEgg = "",
  } = {},
) {
  const asked: string[] = [];
  const scope = Scope.makeUnsafe();
  openScopes.push(scope);
  const layer = Layer.mergeAll(
    headlessPlatform({
      async readFile(path) {
        asked.push(path);
        await network(path);
        return new Uint8Array([1]);
      },
    }),
    TestClock.layer(),
  );
  const ctx = Effect.runSync(Layer.buildWithScope(layer, scope));
  const platform = Context.get(ctx, Headless);
  const counts = { configured: 0, drawn: 0, disposed: 0, step: 0 };
  let files: PlatformApi = platform;
  const game = {
    inputs: [],
    configure(appOptions: AppOptions) {
      return Effect.gen(function* () {
        files = yield* Platform;
        counts.configured++;
        yield* files.fetchBytes("engine.wasm");
        const builder = createApp({ ...appOptions, maxEntities: 16 })
          .use(transformPlugin)
          .use(assetsPlugin)
          .component(Look, Ground)
          .layer(
            Layer.effectDiscard(
              Effect.addFinalizer(() => Effect.sync(() => void counts.disposed++)),
            ),
          )
          .startup((app) => {
            const assets = app.get(Assets);
            for (const kind of kinds) {
              assets.setLoader(kind, {
                load: (path, needs) =>
                  Effect.gen(function* () {
                    yield* files.fetchBytes(path);
                    if (path === needsEgg) needs(() => assets.byPath("egg", "golden.egg"));
                  }),
                unload() {},
              });
            }
          })
          .frame("draw", (app) => () => {
            draw();
            counts.drawn++;
            counts.step = app.stepIndex;
          });
        if (render) {
          builder.provide(Render, {
            backend: "startup-probe",
            capabilities: { deterministic: true, rollback: true, presentationOnly: true },
            layer: Layer.succeed(Render, render),
          });
        }
        return builder;
      });
    },
  };
  const states: StartState[] = [];
  const start: Start = {
    ...(screen ?? { texts, takeOver() {}, restart() {} }),
    show(state) {
      states.push(state);
      screen?.show(state);
    },
  };
  const fiber = Effect.runForkWith(ctx)(startGame(game, options, start).pipe(Scope.provide(scope)));
  const result = Effect.runPromiseWith(ctx)(Fiber.join(fiber)).then(
    () => "plays",
    (error: Error) => error.message,
  );
  const last = () => states.at(-1) as StartState;
  return {
    platform,
    /** What the game loads with, also later. */
    files: () => files,
    counts,
    asked,
    states,
    last,
    result,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
    answer: (next: Network) => void (network = next),
    /** Lets this many seconds pass, with their display frames. */
    async wait(seconds: number) {
      await settle();
      for (let i = 0; i < seconds; i++) {
        await Effect.runPromiseWith(ctx)(TestClock.adjust(Duration.seconds(1)));
        await settle();
        platform.clock.advance(16);
        await settle();
      }
    },
    failed() {
      const state = last();
      if (state.status !== "failed") throw new Error(`the start has not failed: ${state.status}`);
      return state;
    },
  };
}

const offline = () => {
  throw downloadError("network", "no answer");
};
const notFound = (path: string) => (asked: string) => {
  if (asked === path) throw statusError(path, 404);
};

test("a slow start shows its progress, which never goes back, until the first picture is drawn", async () => {
  const arrive: (() => void)[] = [];
  const start = play(() => new Promise((resolve) => void arrive.push(resolve)));
  await start.wait(1);
  while (arrive.length > 0) {
    arrive.shift()?.();
    await settle();
  }
  expect(start.counts.drawn).toBe(0);
  const progress = start.states.map((s) => (s.status === "loading" ? s.progress : -1));
  expect(progress).toEqual([...progress].sort((a, b) => a - b));
  expect(progress[0]).toBe(0);
  expect(new Set(progress).size).toBeGreaterThan(3);
  expect(progress.at(-1)).toBeLessThan(1);

  start.platform.clock.advance(16);
  await settle();
  expect(start.counts.drawn).toBe(1);
  expect(start.states.at(-2)).toEqual({ status: "loading", progress: 1 });
  expect(start.last()).toEqual({ status: "started" });
  expect(await start.result).toBe("plays");
});

test("completed warmup work advances startup before the first frame", async () => {
  const drawables: (() => void)[] = [];
  const render = new StartupRender(() => new Promise((resolve) => void drawables.push(resolve)));
  const start = play(undefined, { render });
  const progress = () => {
    const state = start.last();
    if (state.status !== "loading") throw new Error(`expected loading, got ${state.status}`);
    return state.progress;
  };

  await start.wait(1);
  const beforeWarmup = progress();
  drawables.shift()?.();
  await start.wait(1);
  const duringWarmup = progress();
  expect(duringWarmup).toBeGreaterThan(beforeWarmup);
  expect(start.counts.drawn).toBe(0);

  drawables.shift()?.();
  await settle();
  expect(progress()).toBeGreaterThan(duringWarmup);
  expect(progress()).toBeLessThan(1);
  expect(start.counts.drawn).toBe(0);
  start.platform.clock.advance(16);
  expect(await start.result).toBe("plays");
  expect(start.last()).toEqual({ status: "started" });
});

test.each(["play", "cancel", "installation error", "setup error", "late load error", "headless"])(
  "spatial startup owns displays and assets through %s",
  async (action) => {
    const registry = new ComponentRegistry()
      .register(Transform3D)
      .register(Look, { fields: { picture: { asset: "texture", inSteps: false } } });
    const entities = {
      base: { Transform3D: { x: 4, scaleX: 2 }, presentation: { components: {} } },
      sign: {
        domain: "presentation",
        parent: "base",
        Transform3D: { x: 3 },
        StartLook: { picture: "sign.png" },
      },
    };
    const documents = new Map([
      [FILE, parseDocument(JSON.stringify({ entities }), FILE, registry)],
    ]);
    const room = buildScene(FILE, { documents, registry });
    const scope = Scope.makeUnsafe();
    openScopes.push(scope);
    const host = headlessForTests({}, scope);
    const lateTexture =
      action === "late load error" ? Deferred.makeUnsafe<void, Error>() : undefined;
    const platform =
      action === "headless" ? host : { ...host, name: lateTexture ? "native" : "web" };
    const log: string[] = [];
    let app!: App;
    let source!: EntityId;
    let initialHash = 0;
    const setups: string[] = [];
    const warmup = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const unexpected = (): never => {
      throw new Error("renderer used before the first frame");
    };
    const render = new (class extends StartupRender {
      override readonly spatial = {
        kind: "rendered" as const,
        model: unexpected,
        modelSurface: unexpected,
        bindUniforms: unexpected,
        pick: unexpected,
        setCutaway: unexpected,
      };
    })(() => {
      warmup.resolve();
      return finish.promise;
    });
    const game = {
      inputs: [],
      configure: (options: AppOptions) =>
        Effect.succeed(
          createApp({ ...options, maxEntities: 12, presentationEntities: 12 })
            .use(assetsPlugin)
            .use(transform3D())
            .presentationComponent(Look)
            .provide(Render, {
              backend: "startup-probe",
              capabilities: { deterministic: true, rollback: true, presentationOnly: true },
              layer: Layer.succeed(Render, render),
            })
            .startup((active) => {
              app = active;
              const assets = app.get(Assets);
              assets.setLoader("texture", {
                load: (path) => {
                  if (lateTexture && path === "late.png") return Deferred.await(lateTexture);
                  return Effect.sync(() => {
                    log.push("load " + path);
                  });
                },
                unload: () => {
                  log.push("release");
                },
              });
              onSceneEnter(app, ({ context, instance }) => {
                source = instance!.entities.get("base")!;
                initialHash = app.world.stateHash();
                onInitialPresentation(context, () => {
                  const sign = presentationOf(app, source, "sign")!.displayed;
                  app.presentation.setField(sign, Transform3D, "y", 5);
                  setups.push("setup");
                  context.onCleanup(() => setups.push("cleanup"));
                  onInitialPresentation(context, () => setups.push("late"));
                  if (action === "setup error") throw new Error("broken setup");
                  if (lateTexture) {
                    assets.declare("texture", "unused.png");
                    assets.byPath("texture", "late.png");
                  }
                });
              });
              app.onFrameStart(() => log.push("input"));
              app.presentation.onAdd(Look, () => {
                log.push("bind");
                if (action === "installation error") throw new Error("broken sign");
              });
            })
            .presentationFrame("present", () => () => {
              log.push("frame");
            }),
        ),
    };
    const roomOptions = { ...options, documents: { [FILE]: room } };
    const start = lateTexture
      ? startGame(game, roomOptions, nativeStart())
      : createGameApp(game, { ...roomOptions, app: {} }).pipe(Effect.asVoid);
    const fiber = Effect.runFork(
      start.pipe(Effect.provideService(Platform, platform), Scope.provide(scope)),
    );
    const result = Effect.runPromise(Fiber.join(fiber));
    if (action === "headless") {
      finish.resolve();
      await result;
      expect(presentationOf(app, source, "sign")).toBeUndefined();
      expect(app.stepIndex).toBe(0);
      await Effect.runPromise(Scope.close(scope, Exit.void));
    } else if (action === "installation error") {
      await expect(result).rejects.toThrow("broken sign");
    } else if (action === "setup error") {
      await expect(result).rejects.toThrow("broken setup");
    } else {
      await Promise.race([warmup.promise, result]);
      const sign = presentationOf(app, source, "sign")!.displayed;
      expect(app.presentation.getField(sign, GlobalTransform3D, "m03")).toBe(10);
      expect(app.presentation.getField(sign, GlobalTransform3D, "m13")).toBe(5);
      expect(app.world.stateHash()).toBe(initialHash);
      expect(app.stepIndex).toBe(0);
      expect(log).toEqual(["load sign.png", "bind"]);
      if (action === "cancel") {
        await Effect.runPromise(Fiber.interrupt(fiber));
      } else if (lateTexture) {
        finish.resolve();
        await settle();
        host.clock.advance(16);
        await settle();
        expect(log).not.toContain("frame");
        Deferred.doneUnsafe(lateTexture, Effect.fail(new Error("invalid texture")));
        await expect(result).rejects.toThrow("late.png");
      } else {
        finish.resolve();
        await result;
        app.frame(0);
        expect(presentationOf(app, source, "sign")?.displayed).toBe(sign);
        prepareScenePresentation(app);
        expect(log.splice(2)).toEqual(["input", "frame"]);
        await Effect.runPromise(render.prepare());
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    }
    expect(app.presentation.disposed).toBe(true);
    expect(log).toEqual(action === "headless" ? [] : ["load sign.png", "bind", "release"]);
    expect(setups).toEqual(
      action === "headless" || action === "installation error" ? [] : ["setup", "cleanup"],
    );
  },
);

// The registry would try its files again by itself, and nobody else does it for the other one.
test.each(["engine.wasm", "a.png"])(
  "a start that lost the network at %s says so, and goes on when it is back",
  async (lost) => {
    const start = play((path) => (path === lost ? offline() : undefined));
    await start.wait(5);
    expect(start.last()).toMatchObject({
      status: "loading",
      problem: { reason: "network", text: "network" },
    });
    start.answer(() => {});
    start.platform.goOnline();
    await start.wait(1);
    expect(start.last()).toEqual({ status: "started" });
    expect(start.counts.configured).toBe(1);
  },
);

test.each(["engine.wasm", "a.png"])(
  "after a minute without %s the player starts the next attempt, and only one game",
  async (lost) => {
    const start = play((path) => (path === lost ? offline() : undefined));
    await start.wait(70);
    const { problem, retry } = start.failed();
    expect(problem).toEqual({ reason: "network", text: "network" });
    const attempts = () => start.asked.filter((path) => path === lost).length;
    const before = attempts();
    await start.wait(300);
    expect(attempts()).toBe(before);

    start.answer(() => {});
    retry?.();
    retry?.();
    await start.wait(1);
    expect(attempts()).toBe(before + 1);
    expect(start.last()).toEqual({ status: "started" });
    expect(start.counts.configured).toBe(1);
    expect(start.counts.disposed).toBe(0);
  },
);

test("one press tries all files again that wait, and nothing fails in between", async () => {
  const start = play((path) => (path === "engine.wasm" ? undefined : offline()));
  await start.wait(70);
  const { retry } = start.failed();
  const before = start.states.length;
  start.answer(() => {});
  retry?.();
  await start.wait(1);
  // A mini game would open another dialog for it, which nothing but the player can close.
  expect(start.states.slice(before).map(({ status }) => status)).not.toContain("failed");
  expect(start.last()).toEqual({ status: "started" });
});

test("a start that had stopped goes on by itself when the network is back", async () => {
  const start = play(offline);
  await start.wait(70);
  expect(start.failed().problem.reason).toBe("network");
  start.answer(() => {});
  start.platform.goOnline();
  await start.wait(1);
  expect(start.last()).toEqual({ status: "started" });
});

test("what the game loads while it plays is its own business: no screen, and no attempts but its own", async () => {
  const start = play();
  await start.wait(1);
  const shown = start.states.length;
  start.answer(offline);
  const before = start.asked.length;
  const later = Effect.runPromise(start.files().fetchBytes("boss.png"));
  expect(await later.catch((error: Error) => error.message)).toBe("no answer");
  expect(start.asked).toHaveLength(before + 1);
  expect(start.states).toHaveLength(shown);
});

test("a picture the server does not have is named at once, and the player can do without", async () => {
  const start = play(notFound("b.png"));
  await start.wait(1);
  expect(start.failed().problem).toEqual({
    reason: "brokenFile",
    text: "brokenFile",
    detail: "b.png",
  });
  start.failed().retry?.();
  await start.wait(1);
  expect(start.asked.filter((path) => path === "b.png")).toHaveLength(2);
  expect(start.counts.drawn).toBe(0);
  start.failed().playAnyway?.();
  await start.wait(1);
  expect(start.last()).toEqual({ status: "started" });
});

test("without a map the game cannot start, until the map is there", async () => {
  const start = play(notFound("room.map"));
  await start.wait(1);
  const { problem, playAnyway, retry } = start.failed();
  expect([problem.detail, playAnyway]).toEqual(["room.map", undefined]);
  start.answer(() => {});
  retry?.();
  await start.wait(1);
  expect(start.last()).toEqual({ status: "started" });
});

test("a file that the game needs to be built and the server does not have ends the start", async () => {
  const start = play(notFound("engine.wasm"));
  await start.wait(1);
  expect(start.failed()).toMatchObject({
    problem: { reason: "brokenFile", detail: "engine.wasm: 404" },
    retry: expect.any(Function),
  });
  expect(await start.result).toBe("engine.wasm: 404");
});

test("a kind that no plugin loads stops the start at once, with its place in the scene and the plugin", async () => {
  // Nobody has to wait for the map to read it.
  const slow = (path: string) =>
    path === "room.map" ? new Promise<void>(() => {}) : Promise.resolve();
  const start = play(slow, { kinds: ["map"] });
  await start.wait(1);
  const missing = (path: string, entity: string) =>
    `[game] nothing loads "${path}" of kind "texture" (${FILE}, entity "${entity}", StartLook.picture); ` +
    "add a render backend, e.g. pixiRender of @takten/render-pixi";
  const message = `${missing("a.png", "a")}\n${missing("b.png", "b")}`;
  expect(start.failed().problem).toEqual({ reason: "error", text: "failed", detail: message });
  expect(await start.result).toBe(message);
  expect(start.counts).toMatchObject({ drawn: 0, disposed: 1 });
});

test("a file that comes with the next attempt and needs such a kind stops the start too", async () => {
  const start = play(notFound("b.png"), { needsEgg: "b.png" });
  await start.wait(1);
  start.answer(() => {});
  start.failed().retry?.();
  await start.wait(1);
  expect(await start.result).toBe(
    '[game] nothing loads "golden.egg" of kind "egg" (asked for by code or by another file); ' +
      'add the plugin that calls setLoader("egg", ...)',
  );
  expect(start.failed().problem.reason).toBe("error");
});

test("an error in the first picture is shown, and the game is gone", async () => {
  const start = play(undefined, {
    draw() {
      throw new Error("no such shader");
    },
  });
  await start.wait(1);
  expect(start.failed().problem).toEqual({
    reason: "error",
    text: "failed",
    detail: "no such shader",
  });
  expect(await start.result).toBe("no such shader");
  expect(start.states).not.toContainEqual({ status: "started" });
  expect(start.counts.disposed).toBe(1);
});

test.each([
  ["WebGL2", new WebGL2Error({ platform: "wechat", problem: "system" }), "oldSystem"],
  ["WebGPU", new WebGPUError({ reason: "no adapter" }), "noWebGPU"],
])("players are told about missing %s, and the error still surfaces", async (_, refusal, text) => {
  const states: StartState[] = [];
  const game = {
    inputs: [],
    configure: () =>
      Effect.succeed(
        createApp().use({
          name: "render",
          build: (b) => void b.layer(Layer.effectDiscard(Effect.fail(refusal))),
        }),
      ),
  };
  const start: Start = {
    texts,
    show: (state) => void states.push(state),
    takeOver() {},
    restart() {},
  };
  const empty = { documents: { [FILE]: { ...scene, entities: [] } }, startScene: FILE, names: {} };
  const result = Effect.runPromise(
    startGame(game, empty, start).pipe(Effect.scoped, Effect.provide(headlessPlatform())),
  );
  await expect(result).rejects.toThrow(refusal.message);
  expect(states.at(-1)).toEqual({ status: "failed", problem: { reason: "graphics", text } });
});

const solverKey = "wasm/physics.wasm";
const solverAssets = {
  files: { [solverKey]: "subpackages/physics/" + solverKey, "room.wasm": "room.wasm" },
  regions: {},
  subpackages: { [solverKey]: "physics", "room.wasm": "room" },
  packagedWasm: [solverKey],
};

function bootSolver(platform: PlatformApi, load: Effect.Effect<unknown, unknown, Platform>) {
  const states: StartState[] = [];
  const game = {
    inputs: [],
    configure: () => Effect.succeed(createApp().layer(Layer.effectDiscard(load))),
  };
  const result = Effect.runPromise(
    startGame(
      game,
      { documents: { [FILE]: { ...scene, entities: [] } }, startScene: FILE, names: {} },
      {
        texts,
        takeOver() {},
        restart() {},
        show(state) {
          states.push(state);
        },
      },
    ).pipe(Effect.provideService(Platform, platform), Effect.scoped),
  );
  return { result, states };
}

test("packaged WASM shares progress, detaches one waiter and resumes on user retry", async () => {
  const scope = Scope.makeUnsafe();
  openScopes.push(scope);
  const base = Context.get(
    Effect.runSync(Layer.buildWithScope(headlessPlatform(), scope)),
    Headless,
  );
  let calls = 0;
  let instances = 0;
  const fail = Promise.withResolvers<void>();
  const platform = withAssetPaths<PlatformApi>(
    {
      ...base,
      name: "wechat",
      loadSubpackage(name, progress) {
        expect(name).toBe("physics");
        calls++;
        if (calls > 1) return Effect.void;
        progress?.({ loaded: 1, total: 2 });
        return Effect.promise(() => fail.promise).pipe(
          Effect.andThen(Effect.fail(downloadError("network", "exhausted"))),
        );
      },
      loadWasm(path) {
        expect(path).toBe(solverAssets.files[solverKey]);
        instances++;
        return Effect.succeed(
          new WebAssembly.Instance(
            new WebAssembly.Module(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0)),
          ),
        );
      },
    },
    solverAssets,
  );
  const { result, states } = bootSolver(
    platform,
    Effect.gen(function* () {
      const api = yield* Platform;
      const first = yield* Effect.forkChild(api.loadWasm(solverKey), { startImmediately: true });
      const second = yield* Effect.forkChild(api.loadWasm(solverKey), { startImmediately: true });
      yield* Fiber.interrupt(first);
      fail.resolve();
      yield* Fiber.join(second);
    }),
  );
  await settle();
  const failed = states.at(-1);
  expect(failed).toMatchObject({ status: "failed", problem: { reason: "network" } });
  expect(states.filter((state) => state.status === "loading")).toEqual([
    { status: "loading", progress: 0 },
    { status: "loading", progress: 0.125 },
  ]);
  expect(calls).toBe(1);
  expect(instances).toBe(0);
  if (failed?.status === "failed") failed.retry?.();
  await settle();
  base.clock.advance(16);
  await result;
  expect(states.at(-1)).toEqual({ status: "started" });
  expect(calls).toBe(2);
  expect(instances).toBe(1);
  await expect(Effect.runPromise(platform.loadWasm("room.wasm"))).rejects.toThrow(
    /subpackage "room"/,
  );
});

test.each(["instantiate", "bind"])(
  "a permanent %s failure ends startup with the module location",
  async (phase) => {
    const scope = Scope.makeUnsafe();
    openScopes.push(scope);
    let downloads = 0;
    let attempts = 0;
    const base = Context.get(
      Effect.runSync(
        Layer.buildWithScope(
          headlessPlatform({
            async readFile(path) {
              expect(path).toBe(solverAssets.files[solverKey]);
              attempts++;
              return phase === "instantiate"
                ? Uint8Array.of(0)
                : Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0);
            },
          }),
          scope,
        ),
      ),
      Headless,
    );
    const platform = withAssetPaths<PlatformApi>(
      {
        ...base,
        name: "douyin",
        loadSubpackage() {
          downloads++;
          return Effect.void;
        },
      },
      solverAssets,
    );
    const { states, result } = bootSolver(
      platform,
      Effect.gen(function* () {
        const api = yield* Platform;
        yield* api.loadWasm(solverKey);
        return yield* new WasmError({ path: solverKey, detail: "failed to bind" });
      }),
    );
    await expect(result).rejects.toThrow(/douyin.*wasm\/physics.wasm.*subpackage "physics"/);
    expect(states.at(-1)).toMatchObject({
      status: "failed",
      problem: { detail: expect.stringContaining(phase) },
    });
    expect(states.at(-1)).not.toHaveProperty("retry");
    expect([downloads, attempts]).toEqual([1, 1]);
  },
);

test("a hidden game ignores host frames and resumes without simulating background time", async () => {
  const release = play();
  await release.wait(1);
  const { platform, counts } = release;
  platform.clock.advance(20);
  expect(counts.drawn).toBeGreaterThan(1);
  const { drawn, step } = counts;
  platform.hide();
  platform.clock.advance(5_000);
  expect(counts).toMatchObject({ drawn, step });
  platform.show();
  platform.clock.advance(20);
  expect(counts).toMatchObject({ drawn: drawn + 1, step: step + 1 });
  platform.hide();
  await release.close();
  platform.show();
  platform.clock.advance(20);
  expect(counts.drawn).toBe(drawn + 1);
});

test.each(["a.png", "room.map"])(
  "native startup reports %s as broken and releases the app without waiting for input",
  async (file) => {
    const start = play(
      (path) => {
        if (path === file) throw new Error("invalid data");
      },
      { screen: nativeStart() },
    );
    await start.wait(1);
    expect(start.counts).toMatchObject({ drawn: 0, disposed: 1 });
    expect(await start.result).toContain(`"${file}" failed to load: invalid data`);
    expect(start.failed()).toEqual({
      status: "failed",
      problem: {
        reason: "brokenFile",
        text: "Failed to load asset",
        detail: expect.stringContaining(file),
      },
    });
  },
);

test("a native startup storage failure returns to the host without a retry prompt", async () => {
  const start = play(
    () => {
      throw downloadError("storage", "no space for the game");
    },
    { screen: nativeStart() },
  );
  await start.wait(1);
  expect(start.failed()).not.toHaveProperty("retry");
  expect(await start.result).toBe("no space for the game");
});

test.each(["engine.wasm", "a.png"])(
  "native exhausts one automatic retry window for %s, then fails without prompting",
  async (file) => {
    const start = play((path) => (path === file ? offline() : undefined), {
      screen: nativeStart(),
    });
    await start.wait(70);
    expect(start.failed().problem.reason).toBe("network");
    expect(start.failed()).not.toHaveProperty("retry");
    expect(start.asked.filter((path) => path === file)).toHaveLength(1 + DOWNLOAD_PAUSES.length);
    expect(start.counts).toMatchObject({ drawn: 0, disposed: file === "engine.wasm" ? 0 : 1 });
    expect(await start.result).toContain("no answer");
  },
);

test("a native window keeps polling for focus and quit after losing focus", async () => {
  const screen = nativeStart();
  const events = [
    [NATIVE_EVENT.Focus, 0, 0, 0],
    [NATIVE_EVENT.Focus, 1, 0, 0],
    [NATIVE_EVENT.Quit, 0, 0, 0],
  ];
  const seen: string[] = [];
  let started = false;
  const bindings: Pick<NativeHostBindings, "init" | "windowInfo" | "pollEvents" | "free"> = {
    init: () => 1,
    windowInfo: (_, out) => out.set([640, 360, 640, 360, 60]),
    pollEvents(_, out) {
      const event = started && events.shift();
      if (!event) return 0;
      out.set(event);
      return 1;
    },
    free: () => seen.push("closed"),
  };
  const game = {
    inputs: [],
    configure: (options: AppOptions) => Effect.succeed(createApp(options).use(transformPlugin)),
  };
  await runNative(
    nativePlatform({ bindings: bindings as NativeHostBindings }),
    (platform) => {
      platform.lifecycle.onHide(() => seen.push("hidden"));
      platform.lifecycle.onShow(() => seen.push("shown"));
      return platform;
    },
    startGame(
      game,
      { ...options, documents: { [FILE]: { ...scene, entities: [] } } },
      {
        ...screen,
        show(state) {
          screen.show(state);
          if (state.status === "started") started = true;
        },
      },
    ),
  );
  expect(seen).toEqual(["hidden", "shown", "closed"]);
});

test("a dev replay prepares a second layout whose step data is in an asset-only package", async () => {
  const storage = new Map<string, string>();
  const globals = ["location", "sessionStorage", "engineHot", "document"].map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.assign(globalThis, {
    location: { search: "" },
    document: { createElement: () => ({ style: {}, remove() {} }), body: { append() {} } },
    sessionStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      removeItem: (key: string) => storage.delete(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  const game = {
    inputs: [],
    configure: (appOptions: AppOptions) =>
      Effect.gen(function* () {
        const platform = yield* Platform;
        return createApp(appOptions)
          .use(transformPlugin)
          .use(assetsPlugin)
          .component(Ground)
          .startup((app) => {
            app.get(Assets).setLoader("map", {
              load: (path) => platform.fetchBytes(path),
              unload() {},
            });
          });
      }),
  };
  const arena = parseDocument(
    JSON.stringify({ entities: { ground: ENTITIES.ground } }),
    FILE,
    registry,
  );
  const room = buildScene(FILE, { documents: new Map([[FILE, arena]]), registry });
  const menu = { ...room, file: "menu.scene", entities: [] };
  const start = {
    documents: { [FILE]: room, [menu.file]: menu },
    startScene: menu.file,
    names: {},
  };
  const requested: string[] = [];
  async function boot() {
    const scope = Scope.makeUnsafe();
    openScopes.push(scope);
    const ctx = Effect.runSync(
      Layer.buildWithScope(
        headlessPlatform({
          async readFile(path) {
            requested.push(path);
            return new Uint8Array([1]);
          },
        }),
        scope,
      ),
    );
    const host = Context.get(ctx, Headless);
    const platform = withAssetPaths(host, {
      files: { "room.map": "arena/room.map" },
      regions: {},
      subpackages: { "room.map": "arena" },
    });
    const tick = setInterval(() => host.clock.advance(16), 1);
    try {
      await Effect.runPromise(
        runDev(
          game,
          start,
          { contentHash: "a", codeHash: "b" },
          { texts, show() {}, takeOver() {} },
          ["arena"],
        ).pipe(Effect.provideService(Platform, platform), Scope.provide(scope)),
      );
    } finally {
      clearInterval(tick);
    }
    host.clock.advance(20);
    return scope;
  }
  try {
    const first = await boot();
    expect(requested).toEqual([]);
    (Reflect.get(globalThis, "engineHot") as HotPage).keep();
    storage.set(RESUME, "true");
    await Effect.runPromise(Scope.close(first, Exit.void));
    await boot();
    expect(requested).toEqual(["arena/room.map"]);
  } finally {
    for (const [key, prior] of globals) {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test("closing the scope of a running game stops its frame loop before disposing the World", async () => {
  const release = play();
  await release.wait(1);
  release.platform.clock.advance(16);
  const drawnBeforeClose = release.counts.drawn;
  expect(drawnBeforeClose).toBeGreaterThan(1);

  await release.close();
  expect(release.counts.disposed).toBe(1);
  expect(() => release.platform.clock.advance(16)).not.toThrow();
  expect(release.counts.drawn).toBe(drawnBeforeClose);

  const prevLocation = Reflect.get(globalThis, "location");
  const prevSessionStorage = Reflect.get(globalThis, "sessionStorage");
  Object.assign(globalThis, {
    location: { search: "" },
    sessionStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  });
  try {
    const devScope = Scope.makeUnsafe();
    const ctx = Effect.runSync(Layer.buildWithScope(headlessPlatform(), devScope));
    const platform = Context.get(ctx, Headless);
    let devFrames = 0;
    const devGame = {
      inputs: [],
      configure: (appOptions: AppOptions) =>
        Effect.succeed(
          createApp(appOptions)
            .use(transformPlugin)
            .frame("count", () => () => void devFrames++),
        ),
    };
    const devStart: Start = { texts, show() {}, takeOver() {} };
    const empty = {
      documents: { [FILE]: { ...scene, entities: [] } },
      startScene: FILE,
      names: {},
    };
    const devFiber = Effect.runForkWith(ctx)(
      runDev(devGame, empty, { contentHash: "a", codeHash: "b" }, devStart, []).pipe(
        Scope.provide(devScope),
      ),
    );
    await settle();
    platform.clock.advance(16);
    await Effect.runPromiseWith(ctx)(Fiber.join(devFiber));
    platform.clock.advance(16);
    const devBeforeClose = devFrames;
    expect(devBeforeClose).toBeGreaterThan(1);

    await Effect.runPromise(Scope.close(devScope, Exit.void));
    expect(() => platform.clock.advance(16)).not.toThrow();
    expect(devFrames).toBe(devBeforeClose);
  } finally {
    if (prevLocation === undefined) Reflect.deleteProperty(globalThis, "location");
    else Object.assign(globalThis, { location: prevLocation });
    if (prevSessionStorage === undefined) Reflect.deleteProperty(globalThis, "sessionStorage");
    else Object.assign(globalThis, { sessionStorage: prevSessionStorage });
    Reflect.deleteProperty(globalThis, "engineHot");
  }
});
