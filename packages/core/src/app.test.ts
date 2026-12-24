import { describe, expect, test } from "bun:test";
import {
  EcsError,
  defineComponent,
  defineEvent,
  defineRawResource,
  defineRelation,
  defineRuntimeResource,
  entityGeneration,
  entitySlot,
  f32,
  type EntityId,
  type World,
} from "@takten/ecs";
import { Cause, Context, Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";

import {
  AppBuildError,
  SandboxRegistry,
  buildApp,
  createApp,
  CurrentApp,
  withCapacity,
  type AnyAppBuilder,
  type App,
  type Plugin,
} from "./index";
import { buildTestApp, runTest } from "./testing";

const Pos = defineComponent("TestPos", { x: f32(0) });
const Vel = defineComponent("TestVel", { vx: f32(1) });

const motion: Plugin = {
  name: "motion",
  build(b) {
    b.component(Pos, Vel).system("update", "integrate", (app) => {
      const q = app.world.query(Pos, Vel);
      const [pos, vel] = q.cursors;
      return (_w, dt) => {
        for (let i = 0, n = q.count(); i < n; i++) {
          q.seek(i);
          pos.x += vel.vx * dt;
        }
      };
    });
  },
};

describe("App", () => {
  test("frame() runs the steps owed by real time and reports interpolation alpha", () => {
    const app = buildTestApp(createApp({ stepRate: 10 }).use(motion));
    const e = app.world.spawn();
    app.world.add(e, Pos);
    app.world.add(e, Vel, { vx: 10 });
    const info = app.frame(0.25);
    expect(info.steps).toBe(2);
    expect(info.alpha).toBeCloseTo(0.5);
    expect(app.world.getField(e, Pos, "x")).toBeCloseTo(2);
    expect(app.stepIndex).toBe(2);
  });

  test("same seed and steps give the same state hash", () => {
    const run = () => {
      const app = buildTestApp(createApp({ seed: 7 }).use(motion));
      for (let i = 0; i < 5; i++) {
        const e = app.world.spawn();
        app.world.add(e, Pos, { x: app.world.rng.nextFloat() });
        app.world.add(e, Vel);
      }
      app.stepN(30);
      return app.world.stateHash();
    };
    expect(run()).toBe(run());
  });

  test("a non-rollback backend fails with AppBuildError before building any layer", () =>
    runTest(
      Effect.gen(function* () {
        class Physics extends Context.Service<Physics, { raycast(): void }>()(
          "@takten/test/Physics",
        ) {}
        let built = false;
        const builder = createApp({ rollback: true }).use({
          name: "wasm-physics",
          build: (b) => {
            b.provide(Physics, {
              backend: "wasm",
              capabilities: { deterministic: false, rollback: false },
              layer: Layer.effect(
                Physics,
                Effect.sync(() => {
                  built = true;
                  return { raycast() {} };
                }),
              ),
            });
          },
        });
        const error = yield* Effect.flip(buildApp(builder));
        expect(error).toBeInstanceOf(AppBuildError);
        expect(error._tag).toBe("AppBuildError");
        expect(error.message).toMatch(/rollback is on.*"wasm"/);
        expect(built).toBe(false);
      }),
    ));

  test("a layer that resolves to Layer.empty leaves its service out, and get names the plugin", () => {
    const capabilities = { deterministic: false, rollback: false, presentationOnly: true };
    class Haptics extends Context.Service<Haptics, { buzz(): void }>()("@takten/test/Haptics") {}
    class Lamp extends Context.Service<Lamp, { on: boolean }>()("@takten/test/Lamp") {}
    class Printer extends Context.Service<Printer, { print(): void }>()("@takten/test/Printer") {}
    const supported = false;
    const app = buildTestApp(
      createApp().use({
        name: "phone",
        build: (b) => {
          b.provide(Haptics, {
            backend: "phone",
            capabilities,
            layer: Layer.unwrap(
              Effect.sync(() => (supported ? Layer.succeed(Haptics, { buzz() {} }) : Layer.empty)),
            ),
          }).provide(Lamp, {
            backend: "phone",
            capabilities,
            layer: Layer.succeed(Lamp, { on: true }),
          });
        },
      }),
    );
    expect(app.tryGet(Haptics)).toBeUndefined();
    expect(() => app.get(Haptics)).toThrow(
      'plugin "phone" does not provide "@takten/test/Haptics" on this device',
    );
    expect(app.get(Lamp).on).toBe(true);
    expect(app.providedContracts().map(({ service }) => service.key)).toEqual([
      "@takten/test/Lamp",
    ]);
    expect(() => app.get(Printer)).toThrow('no backend provides "@takten/test/Printer"');
  });

  test("a plugin that needs another must come after it, and its layer can read earlier services", () => {
    expect(() => createApp().use({ name: "sprite", requires: ["transform"], build() {} })).toThrow(
      /requires "transform"/,
    );

    class Base extends Context.Service<Base, { readonly factor: number }>()("@takten/test/Base") {}
    class Derived extends Context.Service<Derived, { readonly value: number }>()(
      "@takten/test/Derived",
    ) {}
    const capabilities = { deterministic: true, rollback: true };
    const app = buildTestApp(
      createApp()
        .use({
          name: "base",
          build: (b) => {
            b.provide(Base, {
              backend: "mem",
              capabilities,
              layer: Layer.succeed(Base, { factor: 6 }),
            });
          },
        })
        .use({
          name: "derived",
          requires: ["base"],
          build: (b) => {
            b.provide(Derived, {
              backend: "mem",
              capabilities,
              layer: Layer.effect(
                Derived,
                Effect.gen(function* () {
                  const base = yield* Base;
                  return { value: base.factor * 7 };
                }),
              ),
            });
          },
        }),
    );
    expect(app.get(Derived).value).toBe(42);
  });

  test("closing the App scope interrupts app.fork tasks before releasing backend layers", () =>
    runTest(
      Effect.gen(function* () {
        class Gpu extends Context.Service<Gpu, { readonly alive: boolean }>()("@takten/test/Gpu") {}
        const events: string[] = [];
        const started = yield* Deferred.make<void>();
        const builder = createApp().use({
          name: "gpu",
          build: (b) => {
            b.provide(Gpu, {
              backend: "mock",
              capabilities: { deterministic: false, rollback: false, presentationOnly: true },
              layer: Layer.effect(
                Gpu,
                Effect.gen(function* () {
                  events.push("gpu:open");
                  yield* Effect.addFinalizer(() =>
                    Effect.sync(() => {
                      events.push("gpu:close");
                    }),
                  );
                  return { alive: true };
                }),
              ),
            });
          },
        });

        let built: App | undefined;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(builder);
            built = app;
            app.fork(
              Effect.gen(function* () {
                const gpu = yield* Gpu;
                expect(gpu.alive).toBe(true);
                yield* Deferred.succeed(started, undefined);
                return yield* Effect.never;
              }).pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    events.push(`fork:interrupt:${app.world.disposed}`);
                  }),
                ),
              ),
            );
            yield* Deferred.await(started);
          }),
        );

        expect(events).toEqual(["gpu:open", "fork:interrupt:false", "gpu:close"]);
        expect(built?.world.disposed).toBe(true);
      }),
    ));

  test("startup failure interrupts app.fork tasks and releases backends before disposing the World", () =>
    runTest(
      Effect.gen(function* () {
        class Gpu extends Context.Service<Gpu, { readonly alive: boolean }>()("@takten/test/Gpu") {}
        const events: string[] = [];
        let seenWorld: World | undefined;
        const outerScope = yield* Scope.make("parallel");
        const builder = createApp()
          .use({
            name: "gpu",
            build: (b) => {
              b.provide(Gpu, {
                backend: "mock",
                capabilities: { deterministic: false, rollback: false, presentationOnly: true },
                layer: Layer.effect(
                  Gpu,
                  Effect.gen(function* () {
                    const app = yield* CurrentApp;
                    seenWorld = app.world;
                    events.push("gpu:open");
                    yield* Effect.addFinalizer(() =>
                      Effect.sync(() => {
                        events.push(`gpu:close:${app.world.disposed}`);
                      }),
                    );
                    return { alive: true };
                  }),
                ),
              });
            },
          })
          .startup((app) => {
            app.fork(
              Effect.never.pipe(
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    events.push(`fork:interrupt:${app.world.disposed}`);
                  }),
                ),
              ),
            );
            throw new Error("startup boom");
          });

        const exit = yield* Effect.exit(buildApp(builder).pipe(Scope.provide(outerScope)));
        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          expect(Cause.squash(exit.cause)).toMatchObject({ message: "startup boom" });
        }
        expect(events).toEqual(["gpu:open", "fork:interrupt:false", "gpu:close:false"]);
        expect(seenWorld?.disposed).toBe(true);

        yield* Scope.close(outerScope, Exit.void);
        expect(events).toEqual(["gpu:open", "fork:interrupt:false", "gpu:close:false"]);
      }),
    ));

  test("app.fork throws in development builds when called during step(), naming the system", () => {
    const app = buildTestApp(
      createApp().use({
        name: "bad",
        build(b) {
          b.system("update", "rogueSystem", (a) => () => {
            a.fork(Effect.void);
          });
        },
      }),
    );
    expect(() => app.step()).toThrow(/app\.fork cannot be called during step\(\).*rogueSystem/);
  });
});

test("events are delivered to step sinks and cleared, so a snapshot can follow any step", () => {
  const Ping = defineEvent("TestPing", () => ({ n: 0 }));
  const seen: number[] = [];
  const app = buildTestApp(
    createApp().use({
      name: "pinger",
      build: (b) =>
        b.event(Ping).system("update", "ping", (a) => () => {
          a.world.events.emit(Ping, (ev) => {
            ev.n = a.stepIndex;
          });
        }),
    }),
  );
  app.onStepEvent(Ping, (ev) => seen.push(ev.n));
  app.stepN(3);
  expect(seen).toEqual([0, 1, 2]);
  expect(() => app.world.snapshot()).not.toThrow();
});

test("starting a step neither allocates nor copies a second multi-megabyte Arena", () => {
  const size = 4 * 1024 * 1024;
  const app = buildTestApp(
    createApp({ rollback: false }).resource(defineRawResource("Large", size)),
  );
  expect(app.world.snapshotByteLength).toBeGreaterThan(size);
  const Bytes = Uint8Array;
  const set = Bytes.prototype.set;
  const descriptor = Object.getOwnPropertyDescriptor(Bytes.prototype, "set");
  let allocated = 0;
  let copied = 0;
  try {
    globalThis.Uint8Array = new Proxy(Bytes, {
      construct(target, args) {
        if (typeof args[0] === "number") allocated += args[0];
        return Reflect.construct(target, args);
      },
    });
    Bytes.prototype.set = function (source, offset) {
      copied += source.length;
      set.call(this, source, offset);
    };
    app.stepN(3);
  } finally {
    globalThis.Uint8Array = Bytes;
    if (descriptor) Object.defineProperty(Bytes.prototype, "set", descriptor);
    else Reflect.deleteProperty(Bytes.prototype, "set");
  }
  expect(allocated).toBe(0);
  expect(copied).toBe(0);
});

test("onStepEnd also runs when a step throws, and the error still reaches the caller", () => {
  let broken = true;
  const calls: string[] = [];
  const app = buildTestApp(
    createApp().use({
      name: "probe",
      build(b) {
        b.system("update", "explode", () => () => {
          if (broken) throw new Error("boom");
        });
      },
    }),
  );
  app.onAfterStep(() => calls.push("after"));
  app.onStepEnd(() => calls.push("end"));
  expect(() => app.step()).toThrow("boom");
  expect(calls).toEqual(["end"]);
  broken = false;
  app.step();
  expect(calls).toEqual(["end", "after", "end"]);
});

test("every onStepEvent listener of an event gets it", () => {
  const Ping = defineEvent("PingAll", () => ({ n: 0 }));
  const first: number[] = [];
  const second: number[] = [];
  const app = buildTestApp(
    createApp().use({
      name: "pinger",
      build(b) {
        b.event(Ping);
        b.system("update", "ping", (a) => () => a.world.events.emit(Ping, (ev) => (ev.n = 7)));
      },
    }),
  );
  app.onStepEvent(Ping, (ev) => first.push(ev.n));
  app.onStepEvent(Ping, (ev) => second.push(ev.n));
  app.stepN(2);
  expect([first, second]).toEqual([
    [7, 7],
    [7, 7],
  ]);
});

test("the profiler times systems, steps and frames without changing the state", () => {
  let clock = 0;
  const build = () =>
    buildTestApp(
      createApp({ stepRate: 10 }).use({
        name: "work",
        build(b) {
          b.system("update", "slow", () => () => void (clock += 3));
          b.system("update", "off", () => () => void (clock += 50));
          b.frame("draw", () => () => void (clock += 2));
        },
      }),
    );
  const app = build();
  const plain = build();
  const ms = (name: string) => app.systems.find((s) => s.name === name)?.lastMs;

  app.frame(0.1);
  expect([ms("slow"), app.lastStepMs, app.lastFrameMs]).toEqual([0, 0, 0]);

  app.setProfiler(() => clock);
  app.frame(0.1);
  expect([ms("slow"), ms("off"), app.lastStepMs]).toEqual([3, 50, 53]);
  expect([app.frames.map((f) => [f.name, f.lastMs]), app.lastFrameMs]).toEqual([[["draw", 2]], 55]);

  app.setSystemEnabled("update", "off", false);
  app.frame(0.1);
  expect([ms("off"), app.lastStepMs]).toEqual([0, 3]);

  plain.stepN(3);
  expect(app.world.stateHash()).toBe(plain.world.stateHash());
});

test("a stepper decides when steps run, and removing it leaves no time owed", () => {
  const frames: number[][] = [];
  const app = buildTestApp(
    createApp({ stepRate: 10 }).use({
      name: "probe",
      build: (b) => b.frame("probe", () => (f) => void frames.push([f.steps, f.alpha, f.dt])),
    }),
  );
  app.frame(0.09);
  app.setStepper(() => {
    app.step();
    app.step();
    return { steps: 2, alpha: 0.5 };
  });
  app.frame(0.01);
  expect(app.stepIndex).toBe(2);
  expect(frames.at(-1)).toEqual([2, 0.5, 0.01]);
  app.setStepper(undefined);
  app.frame(0.05);
  expect(app.stepIndex).toBe(2);
  app.frame(0.06);
  expect(app.stepIndex).toBe(3);
});

test("a phase put before another runs after every phase put after the one before it, in any order of plugins", () => {
  const plugin = (name: string, where: string | { before: string }): Plugin => ({
    name,
    build(b) {
      b.phase(name, where).system(name, name, () => () => ran.push(name));
    },
  });
  const ran: string[] = [];
  const late = plugin("late", { before: "last" });
  const early = plugin("early", "postUpdate");
  for (const plugins of [
    [late, early],
    [early, late],
  ]) {
    ran.length = 0;
    const builder = createApp();
    for (const p of plugins) builder.use(p);
    buildTestApp(builder).step();
    expect(ran).toEqual(["early", "late"]);
  }
  expect(() => createApp().phase("x", { before: "nowhere" })).toThrow(
    'phase "nowhere" does not exist (adding "x")',
  );
});

test("a full component names the plugin option that makes room, in a step and at startup", () => {
  const Spark = defineComponent("TestSpark", { x: f32(0) }, { storage: "sparse", capacity: 8 });
  const sparks: Plugin = {
    name: "sparks",
    build: (b) => b.component(withCapacity("sparks", "sparks", Spark, 1)),
  };
  const add = (world: World) => world.add(world.spawn(), Spark);
  const thrownBy = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (error) {
      return error;
    }
    throw new Error("nothing was thrown");
  };
  const raise = /"TestSpark" capacity \(1\) exceeded; raise capacity\.sparks of the sparks plugin$/;

  const inStep = buildTestApp(
    createApp()
      .use(sparks)
      .system("update", "spawn", () => (world) => {
        add(world);
        try {
          add(world);
        } catch (cause) {
          throw new Error(`cannot spawn: ${(cause as Error).message}`, { cause });
        }
      }),
  );
  const error = thrownBy(() => inStep.step()) as Error;
  expect(error.message).toMatch(raise);
  expect((error.cause as Error).cause).toBeInstanceOf(EcsError);

  const atStartup = createApp()
    .use(sparks)
    .startup(({ world }) => {
      add(world);
      add(world);
    });
  expect(() => buildTestApp(atStartup)).toThrow(raise);
});

test("R-3: timelineEpoch interrupts in-flight app.fork fibers and commitOnTimeline blocks cross-branch (slot, gen) collision", () =>
  runTest(
    Effect.gen(function* () {
      const app = yield* buildApp(createApp({ rollback: true }).component(Pos));
      const { world } = app;

      // Advance slot 5 to generation 1, destroy it, then snapshot at step 10 so the next spawn in slot 5 gets generation 2.
      const fillers: EntityId[] = [];
      for (let i = 0; i < 5; i++) fillers.push(world.spawn());
      const slot5Gen1 = fillers[4]!;
      expect([entitySlot(slot5Gen1), entityGeneration(slot5Gen1)]).toEqual([5, 1]);
      world.destroyImmediate(slot5Gen1);

      app.stepN(10);
      const snapAt10 = world.snapshot();

      // Timeline A: advance to step 50, spawn E_A = (slot=5, gen=2) with Pos.x = 10, start slow app.fork.
      app.stepN(40);
      expect(app.stepIndex).toBe(50);
      const entityA = world.spawn();
      world.add(entityA, Pos, { x: 10 });
      expect([entitySlot(entityA), entityGeneration(entityA)]).toEqual([5, 2]);

      const epochA = app.timelineEpoch;
      let forkInterrupted = false;
      let engineAlive = true;
      const slowGate = yield* Deferred.make<void>();
      const forkStarted = yield* Deferred.make<void>();

      // Engine-level fiber must survive timelineEpoch advancement.
      const engineFiber = app.forkEngine(
        Effect.never.pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              engineAlive = false;
            }),
          ),
        ),
      );

      const branchAFiber = app.fork(
        Effect.gen(function* () {
          yield* Deferred.succeed(forkStarted, undefined);
          yield* Deferred.await(slowGate);
          app.commitOnTimeline(epochA, entityA, (w) => {
            w.setField(entityA, Pos, "x", 999);
          });
        }).pipe(
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              forkInterrupted = true;
            }),
          ),
        ),
      );
      yield* Deferred.await(forkStarted);

      // Rewind to step 10 -> branch B spawns a completely unrelated entity in the SAME (slot=5, gen=2)!
      world.restore(snapAt10);
      app.notifyTimelineSeek(10 - 50);
      expect(app.timelineEpoch).toBeGreaterThan(epochA);

      const entityB = world.spawn();
      world.add(entityB, Pos, { x: 42 });
      expect([entitySlot(entityB), entityGeneration(entityB)]).toEqual([5, 2]);
      expect(entityB).toBe(entityA);
      expect(world.isAlive(entityA)).toBe(true);

      // Release slowGate and verify old fiber was already interrupted and engine fiber survived.
      yield* Deferred.succeed(slowGate, undefined);
      const branchAExit = yield* Fiber.await(branchAFiber);
      expect(Exit.isFailure(branchAExit) && Cause.hasInterruptsOnly(branchAExit.cause)).toBe(true);
      expect(forkInterrupted).toBe(true);
      expect(engineAlive).toBe(true);

      // Even a late uninterruptible JS callback attempting commitOnTimeline with epochA is 100% rejected.
      const staleCommitted = app.commitOnTimeline(epochA, entityA, (w) => {
        w.setField(entityA, Pos, "x", -777);
      });
      expect(staleCommitted).toBe(false);
      expect(world.getField(entityB, Pos, "x")).toBe(42);

      // Current-epoch commitOnTimeline succeeds cleanly.
      const validCommitted = app.commitOnTimeline(app.timelineEpoch, entityB, (w) => {
        w.setField(entityB, Pos, "x", 84);
      });
      expect(validCommitted).toBe(true);
      expect(world.getField(entityB, Pos, "x")).toBe(84);

      yield* Fiber.interrupt(engineFiber);
    }),
  ));

test("SandboxRegistry is exposed on App and Context, capturing and restoring participants atomically", () =>
  runTest(
    Effect.gen(function* () {
      let value = "init";
      let seenInLayer = false;
      const app = yield* buildApp(
        createApp().layer(
          Layer.effectDiscard(
            Effect.gen(function* () {
              const registry = yield* SandboxRegistry;
              seenInLayer = true;
              registry.register({
                id: "test.counter",
                capture: () => value,
                restore: (snap) => {
                  value = snap;
                },
                inspect: () => ({ value }),
              });
            }),
          ),
        ),
      );
      expect(seenInLayer).toBe(true);
      const snap0 = app.sandbox.captureAll();
      value = "changed";
      expect(app.sandbox.inspectAll()).toEqual({ "test.counter": { value: "changed" } });
      app.sandbox.restoreAll(snap0);
      expect(value).toBe("init");
    }),
  ));

test("defaultPlugins seed builder before .use(), allow a single explicit override preserving layer order, and reject duplicate explicit mounts", () => {
  class ConfigSvc extends Context.Service<ConfigSvc, { readonly value: string }>()(
    "@takten/test/ConfigSvc",
  ) {}
  class ConsumerSvc extends Context.Service<ConsumerSvc, { readonly seen: string }>()(
    "@takten/test/ConsumerSvc",
  ) {}
  const caps = { deterministic: true, rollback: true };
  const makeConfigPlugin = (value: string) => ({
    name: "config",
    build(b: AnyAppBuilder) {
      b.provide(ConfigSvc, {
        backend: "test",
        capabilities: caps,
        layer: Layer.succeed(ConfigSvc, { value }),
      });
    },
  });
  const sharedPlugin = {
    name: "shared",
    build() {},
  };
  const consumerPlugin = {
    name: "consumer",
    requires: ["config", "shared"],
    build(b: AnyAppBuilder) {
      b.provide(ConsumerSvc, {
        backend: "test",
        capabilities: caps,
        layer: Layer.effect(
          ConsumerSvc,
          Effect.gen(function* () {
            const { value } = yield* ConfigSvc;
            return { seen: `got:${value}` };
          }),
        ),
      });
    },
  };

  // 1. Seeded defaultPlugins satisfy requires immediately and strip defaultPlugins from app.options.
  const defaultApp = buildTestApp(
    createApp({ seed: 11, defaultPlugins: [sharedPlugin, makeConfigPlugin("default")] }).use(
      consumerPlugin,
    ),
  );
  expect(defaultApp.get(ConfigSvc).value).toBe("default");
  expect(defaultApp.get(ConsumerSvc).seen).toBe("got:default");
  expect("defaultPlugins" in defaultApp.options).toBe(false);

  // 2. Explicit override replaces the seeded plugin once while preserving layer order for already-mounted consumers.
  const overriddenApp = buildTestApp(
    createApp({ defaultPlugins: [sharedPlugin, makeConfigPlugin("default")] })
      .use(sharedPlugin)
      .use(consumerPlugin)
      .use(makeConfigPlugin("custom")),
  );
  expect(overriddenApp.get(ConfigSvc).value).toBe("custom");
  expect(overriddenApp.get(ConsumerSvc).seen).toBe("got:custom");

  // 3. A second explicit plugin with the same name still fails after overriding or confirming a default.
  expect(() =>
    createApp({ defaultPlugins: [sharedPlugin, makeConfigPlugin("default")] })
      .use(sharedPlugin)
      .use({ name: "shared", build() {} }),
  ).toThrow(/two different plugins are named "shared"/);
  expect(() =>
    createApp({ defaultPlugins: [makeConfigPlugin("default")] })
      .use(makeConfigPlugin("custom"))
      .use(makeConfigPlugin("duplicate")),
  ).toThrow(/two different plugins are named "config"/);
});

test("deferred defaultPlugins do not execute build() when overridden, avoid leaking phases/components/events, and order layers around mid-chain dependencies", () => {
  class DepSvc extends Context.Service<DepSvc, { readonly base: number }>()(
    "@takten/test/DepSvc",
  ) {}
  class TablesSvc extends Context.Service<TablesSvc, { readonly total: number }>()(
    "@takten/test/TablesSvc",
  ) {}
  class ConsumerSvc extends Context.Service<ConsumerSvc, { readonly doubled: number }>()(
    "@takten/test/ConsumerSvc",
  ) {}
  const caps = { deterministic: true, rollback: true };
  const LeakedComp = defineComponent("LeakedComp", { n: f32(0) });
  const LeakedEv = defineEvent("LeakedEv", () => ({}));

  let defaultBuildCount = 0;
  const defaultTables = {
    name: "tables",
    requires: ["assets"],
    build(b: AnyAppBuilder) {
      defaultBuildCount += 1;
      b.phase("tablesPhase", "update")
        .component(LeakedComp)
        .requireEvent(LeakedEv)
        .provide(TablesSvc, {
          backend: "default",
          capabilities: caps,
          layer: Layer.succeed(TablesSvc, { total: 1 }),
        });
    },
  };
  const assetsStub = { name: "assets", build() {} };
  const depPlugin = {
    name: "dep",
    build(b: AnyAppBuilder) {
      b.provide(DepSvc, {
        backend: "mem",
        capabilities: caps,
        layer: Layer.succeed(DepSvc, { base: 21 }),
      });
    },
  };
  const earlyConsumer = {
    name: "early-consumer",
    requires: ["tables"],
    build(b: AnyAppBuilder) {
      b.provide(ConsumerSvc, {
        backend: "mem",
        capabilities: caps,
        layer: Layer.effect(
          ConsumerSvc,
          Effect.gen(function* () {
            const { total } = yield* TablesSvc;
            return { doubled: total * 2 };
          }),
        ),
      });
    },
  };
  const overrideRequiringDep = {
    name: "tables",
    requires: ["assets", "dep"],
    build(b: AnyAppBuilder) {
      b.phase("tablesPhase", "update").provide(TablesSvc, {
        backend: "custom",
        capabilities: caps,
        layer: Layer.effect(
          TablesSvc,
          Effect.gen(function* () {
            const { base } = yield* DepSvc;
            return { total: base + 9 };
          }),
        ),
      });
    },
  };

  // Override registers the same phase while depPlugin sits before earlyConsumer and overrideRequiringDep sits after both.
  const app = buildTestApp(
    createApp({ defaultPlugins: [assetsStub, defaultTables] })
      .use(depPlugin)
      .use(earlyConsumer)
      .use(overrideRequiringDep),
  );
  expect(defaultBuildCount).toBe(0);
  expect(app.components.has("LeakedComp")).toBe(false);
  expect(app.get(TablesSvc).total).toBe(30);
  expect(app.get(ConsumerSvc).doubled).toBe(60);
  // Stepping succeeds without LeakedEv triggering unconsumed-event failure.
  expect(() => app.step()).not.toThrow();

  // True cycle introduced via overridden default + mid-chain dependency fails explicitly.
  const cyclicOverride = {
    name: "tables",
    requires: ["early-consumer"],
    build(b: AnyAppBuilder) {
      b.provide(TablesSvc, {
        backend: "cyclic",
        capabilities: caps,
        layer: Layer.succeed(TablesSvc, { total: 0 }),
      });
    },
  };
  expect(() =>
    buildTestApp(
      createApp({ defaultPlugins: [assetsStub, defaultTables] })
        .use(earlyConsumer)
        .use(cyclicOverride),
    ),
  ).toThrow(/dependency cycle/i);
});

describe("presentation World", () => {
  const spawner: Plugin = {
    name: "spawner",
    build(b) {
      b.component(Pos).system("update", "spawn", (app) => () => {
        const e = app.world.spawn();
        app.world.add(e, Pos, { x: app.stepIndex });
      });
    },
  };
  const game = () =>
    buildTestApp(createApp({ maxEntities: 64, presentationEntities: 16 }).use(spawner));
  const newest = (world: World): EntityId => {
    let last = 0 as EntityId;
    world.query(Pos).each((e) => {
      last = e;
    });
    return last;
  };

  test("spawning, moving and destroying visuals leaves ids, snapshot bytes and hash of the simulation as they are", () => {
    const [plain, shown] = [game(), game()];
    const visuals: EntityId[] = [];
    for (let step = 0; step < 12; step++) {
      // Between steps, as a frame does: some appear, all move, some go.
      const visual = shown.presentation.spawn();
      shown.presentation.add(visual, Pos, { x: 1000 + step });
      visuals.push(visual);
      for (const each of visuals) shown.presentation.setField(each, Pos, "x", step * 3);
      if (step % 3 === 2) shown.presentation.destroyImmediate(visuals.shift() as EntityId);

      plain.step();
      shown.step();
      expect(newest(shown.world)).toBe(newest(plain.world));
      expect(shown.world.stateHash()).toBe(plain.world.stateHash());
      expect(shown.world.snapshot()).toEqual(plain.world.snapshot());
    }
  });

  test("a restore of the simulation keeps a visual, its handle and its pose, also one with the id of a gameplay entity", () => {
    const app = game();
    const visual = app.presentation.spawn();
    app.presentation.add(visual, Pos, { x: 7 });
    app.step();
    const before = app.world.snapshot();
    const gameplay = newest(app.world);
    // The two Worlds count their entities on their own, so the same number is alive in both.
    expect(visual).toBe(gameplay);
    for (let i = 0; i < 5; i++) app.step();
    app.presentation.setField(visual, Pos, "x", 42);

    app.world.restore(before);
    expect(app.presentation.isAlive(visual)).toBe(true);
    expect(app.presentation.getField(visual, Pos, "x")).toBe(42);
    expect(app.world.getField(gameplay, Pos, "x")).toBe(0);
  });

  test("an App that did not ask for one says so", () => {
    const app = buildTestApp(createApp().use(spawner));
    expect(app.hasPresentation).toBe(false);
    expect(() => app.presentation).toThrow(/presentationEntities/);
  });
});

test("AppBuilder onAdd/onRemove/observe hooks fire on startup and runtime mutations and clean up on scope close", () => {
  const log: string[] = [];
  const appScope = Scope.makeUnsafe("sequential");
  const builder = createApp()
    .component(Pos)
    .observe(Pos, {
      onAdd: (_app, eid, data) => {
        log.push(`observe+:${eid}:${data.x}`);
        return () => log.push(`observe-cleanup:${eid}`);
      },
      onRemove: (_app, eid, data) => {
        log.push(`observe-:${eid}:${data.x}`);
      },
    })
    .onAdd(Pos, (_app, eid, data) => {
      log.push(`onAdd:${eid}:${data.x}`);
    })
    .onRemove(Pos, (_app, eid, data) => {
      log.push(`onRemove:${eid}:${data.x}`);
    })
    .startup((app) => {
      const e = app.world.spawn();
      app.world.add(e, Pos, { x: 42 });
    });

  const app = buildTestApp(builder, appScope);
  expect(app.scope).toBeDefined();
  const e2 = app.world.spawn();
  app.world.add(e2, Pos, { x: 7 });
  app.world.remove(e2, Pos);

  expect(log).toHaveLength(7);
  expect(log[0]).toMatch(/^observe\+:\d+:42$/);
  expect(log[1]).toMatch(/^onAdd:\d+:42$/);
  expect(log[2]).toMatch(/^observe\+:\d+:7$/);
  expect(log[3]).toMatch(/^onAdd:\d+:7$/);
  expect(log[4]).toMatch(/^observe-:\d+:7$/);
  expect(log[5]).toMatch(/^observe-cleanup:\d+$/);
  expect(log[6]).toMatch(/^onRemove:\d+:7$/);

  Effect.runSync(Scope.close(appScope, Exit.void));
  expect(log).toHaveLength(8);
  expect(log[7]).toMatch(/^observe-cleanup:\d+$/);
});

test("App.isStepping is true in step hooks and systems and false in onStepEnd even in production", () => {
  const prevEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const observations: { readonly where: string; readonly stepping: boolean }[] = [];
    let builtApp: App | undefined;
    const prodPlugin: Plugin = {
      name: "prod-stepping-probe",
      build(b) {
        b.beforeStep("probe-hook", (app) => () => {
          observations.push({ where: "beforeStep", stepping: app.isStepping });
        });
        b.system("update", "probe-sys", (app) => () => {
          observations.push({ where: "system", stepping: app.isStepping });
        });
      },
    };
    builtApp = buildTestApp(createApp().use(prodPlugin));
    builtApp.onStepEnd(() => {
      observations.push({ where: "onStepEnd", stepping: builtApp!.isStepping });
    });

    expect(builtApp.isStepping).toBe(false);
    builtApp.step();
    expect(builtApp.isStepping).toBe(false);
    expect(observations).toEqual([
      { where: "beforeStep", stepping: true },
      { where: "system", stepping: true },
      { where: "onStepEnd", stepping: false },
    ]);
  } finally {
    process.env.NODE_ENV = prevEnv;
  }
});

describe("App system snapshot HMR", () => {
  test("hotSwapSystems captures world.snapshot(), swaps system logic in place, calls world.restore(), and applies new logic on next step", () => {
    const Pos = defineComponent("HmrPos", { x: f32(0), y: f32(0) });
    const Vel = defineComponent("HmrVel", { vx: f32(0), vy: f32(0) });
    const trace: string[] = [];

    const app = buildTestApp(
      createApp({ maxEntities: 32, seed: 7 })
        .component(Pos, Vel)
        .system("preUpdate", "order.pre", () => () => trace.push("pre"))
        .system("update", "move", (a) => {
          const q = a.world.query(Pos, Vel);
          const [p, v] = q.cursors;
          return (_w, dt) => {
            trace.push("move-v1");
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              p.x += v.vx * dt;
              p.y += v.vy * dt;
            }
          };
        })
        .system("postUpdate", "order.post", () => () => trace.push("post")),
    );

    const eid = app.world.spawn();
    app.world.add(eid, Pos, { x: 0, y: 0 });
    app.world.add(eid, Vel, { vx: 10, vy: 0 });
    app.stepN(5);

    const xBefore = app.world.get(eid, Pos).x;
    const stepBefore = app.stepIndex;
    const restoresBefore = app.world.restoreCount;
    expect(xBefore).toBeGreaterThan(0);
    expect(stepBefore).toBe(5);
    trace.length = 0;

    const result = app.hotSwapSystems(
      [
        {
          phase: "update",
          name: "move",
          factory: (a) => {
            const q = a.world.query(Pos, Vel);
            const [p, v] = q.cursors;
            return (_w, dt) => {
              trace.push("move-v2");
              for (let i = 0, n = q.count(); i < n; i++) {
                q.seek(i);
                // Updated gameplay formula: 10x speed boost + drift in Y.
                p.x += v.vx * 10 * dt;
                p.y += 60 * dt;
              }
            };
          },
        },
      ],
      { expectedLayoutHash: app.layoutHash, components: [Pos, Vel] },
    );

    expect(result).toEqual({
      swapped: true,
      swappedSystems: [{ phase: "update", name: "move" }],
      layoutHash: app.layoutHash,
    });
    // Live entity position and stepIndex stayed intact across snapshot -> restore.
    expect(app.stepIndex).toBe(stepBefore);
    expect(app.world.get(eid, Pos).x).toBeCloseTo(xBefore, 5);
    expect(app.world.restoreCount).toBe(restoresBefore + 1);

    app.step();
    expect(app.stepIndex).toBe(stepBefore + 1);
    expect(trace).toEqual(["pre", "move-v2", "post"]);
    expect(app.world.get(eid, Pos).x).toBeCloseTo(xBefore + 100 * app.stepDt, 4);
    expect(app.world.get(eid, Pos).y).toBeCloseTo(60 * app.stepDt, 4);
  });

  test("hotSwapSystems rejects layout mismatches and rolls back cleanly on factory or restore failure", () => {
    const Pos = defineComponent("RollPos", { x: f32(0) });
    const PosV2 = defineComponent("RollPos", { x: f32(0), y: f32(0) });
    const Extra = defineComponent("RollExtra", { z: f32(0) });
    let failOnRestore = false;
    const GuardRes = defineRuntimeResource<"GuardRes", { ok: boolean }>("GuardRes", {
      onRestore() {
        if (failOnRestore) throw new Error("restore boom");
      },
    });

    const app = buildTestApp(
      createApp({ maxEntities: 16 })
        .component(Pos)
        .resource(GuardRes)
        .system("update", "tick", (a) => {
          const q = a.world.query(Pos);
          const [p] = q.cursors;
          return () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              p.x += 1;
            }
          };
        }),
    );

    app.world.setResource(GuardRes, { ok: true });

    const eid = app.world.spawn();
    app.world.add(eid, Pos, { x: 10 });
    app.step();
    expect(app.world.get(eid, Pos).x).toBe(11);

    // 1. expectedLayoutHash mismatch -> layout-changed without touching live world or systems.
    const hashMismatch = app.hotSwapSystems(
      [{ phase: "update", name: "tick", factory: () => () => {} }],
      { expectedLayoutHash: "deadbeef" },
    );
    expect(hashMismatch.swapped).toBe(false);
    if (!hashMismatch.swapped) {
      expect(hashMismatch.reason).toBe("layout-changed");
    }

    // 2. Resized or added component schema -> layout-changed.
    const schemaMismatch = app.hotSwapSystems(
      [{ phase: "update", name: "tick", factory: () => () => {} }],
      { components: [PosV2] },
    );
    expect(schemaMismatch.swapped).toBe(false);
    if (!schemaMismatch.swapped) expect(schemaMismatch.reason).toBe("layout-changed");

    const extraComp = app.hotSwapSystems(
      [{ phase: "update", name: "tick", factory: () => () => {} }],
      { components: [Extra] },
    );
    expect(extraComp.swapped).toBe(false);
    if (!extraComp.swapped) expect(extraComp.reason).toBe("layout-changed");

    // 3. Factory throws -> factory-failed, existing system still runs cleanly.
    const factoryFail = app.hotSwapSystems([
      {
        phase: "update",
        name: "tick",
        factory: () => {
          throw new Error("broken query");
        },
      },
    ]);
    expect(factoryFail.swapped).toBe(false);
    if (!factoryFail.swapped) expect(factoryFail.reason).toBe("factory-failed");
    app.step();
    expect(app.world.get(eid, Pos).x).toBe(12);

    // 4. world.restore throws -> restore-failed and system callback rolls back to previous working function.
    const knownGood = app.world.snapshot();
    failOnRestore = true;
    const restoreFail = app.hotSwapSystems([
      {
        phase: "update",
        name: "tick",
        factory: (a) => {
          const q = a.world.query(Pos);
          const [p] = q.cursors;
          return () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              p.x += 999;
            }
          };
        },
      },
    ]);
    expect(restoreFail.swapped).toBe(false);
    if (!restoreFail.swapped) {
      expect(restoreFail.reason).toBe("restore-failed");
      expect(String(restoreFail.error)).toContain("restore boom");
    }
    expect(app.world.restoreStatus).toBe("faulted");
    expect(() => app.step()).toThrow("faulted");
    failOnRestore = false;
    app.world.restore(knownGood);
    app.step();
    expect(app.world.get(eid, Pos).x).toBe(13);
  });

  test("hotSwapPlugin validates plugin baseline and rejects added/removed components and non-system changes", () => {
    const Stat = defineComponent("PluginStat", { hp: f32(10) });
    const Extra = defineComponent("PluginExtra", { mp: f32(5) });

    const pluginV1: Plugin = {
      name: "combat",
      build(b) {
        b.component(Stat);
        b.system("update", "combat.regen", (a) => {
          const q = a.world.query(Stat);
          const [s] = q.cursors;
          return () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              s.hp += 1;
            }
          };
        });
      },
    };

    const app = buildTestApp(createApp({ maxEntities: 16 }).use(pluginV1));
    const eid = app.world.spawn();
    app.world.add(eid, Stat, { hp: 10 });
    app.step();
    expect(app.world.get(eid, Stat).hp).toBe(11);

    // Valid system edit swaps cleanly.
    const swapped = app.hotSwapPlugin({
      name: "combat",
      build(b) {
        b.component(Stat);
        b.system("update", "combat.regen", (a) => {
          const q = a.world.query(Stat);
          const [s] = q.cursors;
          return () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              s.hp += 5;
            }
          };
        });
      },
    });
    expect(swapped.swapped).toBe(true);
    app.step();
    expect(app.world.get(eid, Stat).hp).toBe(16);

    // Added component -> layout-changed.
    const addedComp = app.hotSwapPlugin({
      name: "combat",
      build(b) {
        b.component(Stat, Extra);
        b.system("update", "combat.regen", () => () => {});
      },
    });
    expect(addedComp.swapped).toBe(false);
    if (!addedComp.swapped) expect(addedComp.reason).toBe("layout-changed");

    // Removed component -> layout-changed.
    const removedComp = app.hotSwapPlugin({
      name: "combat",
      build(b) {
        b.system("update", "combat.regen", () => () => {});
      },
    });
    expect(removedComp.swapped).toBe(false);
    if (!removedComp.swapped) expect(removedComp.reason).toBe("layout-changed");

    // Added frame hook -> non-system-change.
    const addedFrame = app.hotSwapPlugin({
      name: "combat",
      build(b) {
        b.component(Stat);
        b.frame("combat.hud", () => () => {});
        b.system("update", "combat.regen", () => () => {});
      },
    });
    expect(addedFrame.swapped).toBe(false);
    if (!addedFrame.swapped) expect(addedFrame.reason).toBe("non-system-change");
  });

  test("hotSwapPlugin rejects reordered systems/phases/schemas and hotSwapSystemModule respects excludeKeys", () => {
    const CompA = defineComponent("OrderA", { v: f32(1) });
    const CompB = defineComponent("OrderB", { v: f32(2) });
    const trace: string[] = [];

    const orderedPlugin: Plugin = {
      name: "ordered",
      build(b) {
        b.component(CompA, CompB);
        b.phase("customA", "update");
        b.phase("customB", "customA");
        b.system("update", "ordered.first", () => () => trace.push("first"));
        b.system("update", "ordered.second", () => () => trace.push("second"));
      },
    };

    const app = buildTestApp(createApp({ maxEntities: 16 }).use(orderedPlugin));
    app.step();
    expect(trace).toEqual(["first", "second"]);

    // 1. Reordered systems -> schedule-changed without running in wrong order.
    const reorderedSys = app.hotSwapPlugin({
      name: "ordered",
      build(b) {
        b.component(CompA, CompB);
        b.phase("customA", "update");
        b.phase("customB", "customA");
        b.system("update", "ordered.second", () => () => trace.push("new-second"));
        b.system("update", "ordered.first", () => () => trace.push("new-first"));
      },
    });
    expect(reorderedSys.swapped).toBe(false);
    if (!reorderedSys.swapped) expect(reorderedSys.reason).toBe("schedule-changed");

    // 2. Repositioned phase constraint (after -> before) -> schedule-changed.
    const movedPhase = app.hotSwapPlugin({
      name: "ordered",
      build(b) {
        b.component(CompA, CompB);
        b.phase("customA", { before: "update" });
        b.phase("customB", "customA");
        b.system("update", "ordered.first", () => () => {});
        b.system("update", "ordered.second", () => () => {});
      },
    });
    expect(movedPhase.swapped).toBe(false);
    if (!movedPhase.swapped) expect(movedPhase.reason).toBe("schedule-changed");

    // 3. Reordered phase declaration -> schedule-changed.
    const reorderedPhases = app.hotSwapPlugin({
      name: "ordered",
      build(b) {
        b.component(CompA, CompB);
        b.phase("customB", "customA");
        b.phase("customA", "update");
        b.system("update", "ordered.first", () => () => {});
        b.system("update", "ordered.second", () => () => {});
      },
    });
    expect(reorderedPhases.swapped).toBe(false);
    if (!reorderedPhases.swapped) expect(reorderedPhases.reason).toBe("schedule-changed");

    // 4. Reordered component registration -> layout-changed.
    const reorderedComps = app.hotSwapPlugin({
      name: "ordered",
      build(b) {
        b.component(CompB, CompA);
        b.phase("customA", "update");
        b.phase("customB", "customA");
        b.system("update", "ordered.first", () => () => {});
        b.system("update", "ordered.second", () => () => {});
      },
    });
    expect(reorderedComps.swapped).toBe(false);
    if (!reorderedComps.swapped) expect(reorderedComps.reason).toBe("layout-changed");

    trace.length = 0;
    app.step();
    expect(trace).toEqual(["first", "second"]);

    // 5. hotSwapSystemModule skips slots already owned/swapped via excludeKeys.
    const directPluginApp = buildTestApp(
      createApp({ maxEntities: 16 }).system("update", "owned.move", () => () => {}, {
        modulePath: "src/gameplay.ts",
        exportName: "moveSystem",
      }),
    );
    const skipped = directPluginApp.hotSwapSystemModule(
      "src/gameplay.ts",
      { renamedMoveSystem: () => () => {} },
      { excludeKeys: new Set(["update\0owned.move"]) },
    );
    expect(skipped.swapped).toBe(true);
    if (skipped.swapped) expect(skipped.swappedSystems).toEqual([]);
  });

  test("hotSwapPlugin sees the selected service capabilities before and after overrides", () => {
    class SvcA extends Context.Service<SvcA, { readonly tag: string }>()("hmr/SvcA") {}
    class SvcB extends Context.Service<SvcB, { readonly tag: string }>()("hmr/SvcB") {}
    const BaseComp = defineComponent("HmrIntroBase", { v: f32(0) });
    const OwnComp = defineComponent("HmrIntroOwn", { v: f32(1) });
    const OwnRel = defineRelation("HmrIntroRel");

    const basePlugin: Plugin = {
      name: "base",
      build(b) {
        b.component(BaseComp).provide(SvcA, {
          backend: "base-a",
          capabilities: { deterministic: true, rollback: true, extra: { base: true } },
          layer: Layer.succeed(SvcA, { tag: "base-a" }),
        });
      },
    };

    const makeConsumer = (delta: number, overrideBackend = "override-a"): Plugin => ({
      name: "consumer",
      build(b) {
        if (b.serviceBackend(SvcA) === "base-a") {
          expect(b.serviceCapabilities(SvcA)?.extra).toEqual({ base: true });
          b.override(SvcA, {
            backend: overrideBackend,
            capabilities: { deterministic: true, rollback: true },
            layer: Layer.succeed(SvcA, { tag: overrideBackend }),
          });
        }
        if (!b.hasService(SvcB)) {
          b.provide(SvcB, {
            backend: "own-b",
            capabilities: { deterministic: true, rollback: true },
            layer: Layer.succeed(SvcB, { tag: "own-b" }),
          });
        }
        expect(b.serviceCapabilities(SvcA)?.extra).toBeUndefined();
        expect(b.serviceCapabilities(SvcB)?.deterministic).toBeTrue();
        if (!b.hasComponent(BaseComp.name)) b.component(BaseComp);
        if (!b.hasComponent(OwnComp.name)) b.component(OwnComp);
        if (!b.hasRelation(OwnRel.name)) b.relation(OwnRel);
        b.system("update", "consumer.tick", (a) => {
          const q = a.world.query(OwnComp);
          const [c] = q.cursors;
          return () => {
            for (let i = 0, n = q.count(); i < n; i++) {
              q.seek(i);
              c.v += delta;
            }
          };
        });
      },
    });

    const app = buildTestApp(createApp({ maxEntities: 16 }).use(basePlugin).use(makeConsumer(1)));
    expect(app.get(SvcA).tag).toBe("override-a");
    expect(app.get(SvcB).tag).toBe("own-b");

    const eid = app.world.spawn();
    app.world.add(eid, OwnComp, { v: 10 });
    app.step();
    expect(app.world.get(eid, OwnComp).v).toBe(11);

    // Hot-swap with identical builder introspection/registrations succeeds cleanly.
    const ok = app.hotSwapPlugin(makeConsumer(5));
    expect(ok.swapped).toBe(true);
    app.step();
    expect(app.world.get(eid, OwnComp).v).toBe(16);

    // Changing the override backend is detected as a non-system-change (via HMR baseline).
    const changedOverride = app.hotSwapPlugin(makeConsumer(5, "override-a-v2"));
    expect(changedOverride.swapped).toBe(false);
    if (!changedOverride.swapped) expect(changedOverride.reason).toBe("non-system-change");
  });

  test("AppBuilder.override() reconciles with deferred defaultPlugins without breaking name-based replacement, and materializeDefaults() preserves observer order", () => {
    class AudioSvc extends Context.Service<AudioSvc, { readonly impl: string }>()("def/Audio") {}
    class RenderSvc extends Context.Service<RenderSvc, { readonly impl: string }>()("def/Render") {}
    const Tag = defineComponent("DefObsTag", { v: f32(0) });
    const observerOrder: string[] = [];

    const defaultAudio: Plugin = {
      name: "audio",
      build(b) {
        b.component(Tag)
          .onAdd(Tag, () => void observerOrder.push("default-audio"))
          .provide(AudioSvc, {
            backend: "default-audio",
            capabilities: { deterministic: true, rollback: true },
            layer: Layer.succeed(AudioSvc, { impl: "default-audio" }),
          });
      },
    };
    const defaultRender: Plugin = {
      name: "render",
      build(b) {
        b.provide(RenderSvc, {
          backend: "default-render",
          capabilities: { deterministic: true, rollback: true },
          layer: Layer.succeed(RenderSvc, { impl: "default-render" }),
        });
      },
    };
    const customRender: Plugin = {
      name: "render",
      build(b) {
        b.provide(RenderSvc, {
          backend: "custom-render",
          capabilities: { deterministic: true, rollback: true },
          layer: Layer.succeed(RenderSvc, { impl: "custom-render" }),
        });
      },
    };

    // Call override(AudioSvc) BEFORE name-based use(customRender) and user onAdd(Tag).
    const app = buildTestApp(
      createApp({ defaultPlugins: [defaultAudio, defaultRender] })
        .component(Tag)
        .onAdd(Tag, () => void observerOrder.push("user-app"))
        .override(AudioSvc, {
          backend: "override-audio",
          capabilities: { deterministic: true, rollback: true },
          layer: Layer.succeed(AudioSvc, { impl: "override-audio" }),
        })
        .use(customRender),
    );

    expect(app.get(AudioSvc).impl).toBe("override-audio");
    expect(app.get(RenderSvc).impl).toBe("custom-render");

    const eid = app.world.spawn();
    app.world.add(eid, Tag, { v: 1 });
    // Default plugin observer must run before user observer.
    expect(observerOrder).toEqual(["default-audio", "user-app"]);
  });
});
