import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import {
  Cause,
  Context,
  Deferred,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Option,
  PlatformError,
  Schema,
  Scope,
} from "effect";

import {
  definePlugin,
  DuplicateRegistrationError,
  formOf,
  PluginConfigError,
  PluginDependencyError,
  PluginHost,
  PluginLoadError,
  ScopedRegistry,
  writeFileAtomic,
} from "./index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("ScopedRegistry", () => {
  test("auto-unregisters entries when the owning scope closes and allows re-registration", async () => {
    const registry = new ScopedRegistry<string, number>("command");

    await Effect.runPromise(
      Effect.gen(function* () {
        const scopeA = yield* Scope.make();
        yield* registry
          .add("build", 1, "plugin-a")
          .pipe(Effect.provideService(Scope.Scope, scopeA));
        expect(registry.get("build")).toBe(1);
        expect(registry.ownerOf("build")).toBe("plugin-a");
        expect(registry.has("build")).toBe(true);
        expect(registry.size).toBe(1);
        expect(registry.entries()).toEqual([["build", 1]]);

        yield* Scope.close(scopeA, Exit.void);
        expect(registry.get("build")).toBeUndefined();
        expect(registry.has("build")).toBe(false);
        expect(registry.size).toBe(0);

        const scopeB = yield* Scope.make();
        yield* registry
          .add("build", 2, "plugin-b")
          .pipe(Effect.provideService(Scope.Scope, scopeB));
        expect(registry.get("build")).toBe(2);
        expect(registry.ownerOf("build")).toBe("plugin-b");
        yield* Scope.close(scopeB, Exit.void);
      }),
    );
  });

  test("fails explicitly on duplicate key naming both plugins and preserves existing owner", async () => {
    const registry = new ScopedRegistry<string, string>("route");

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          yield* registry.add("/api/assets", "handler-a", "plugin-alpha");
          yield* registry.add("/api/assets", "handler-b", "plugin-beta");
        }),
      ),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const error = Cause.squash(exit.cause);
      expect(error).toBeInstanceOf(DuplicateRegistrationError);
      const dup = error as DuplicateRegistrationError;
      expect(dup.owner).toBe("plugin-beta");
      expect(dup.existingOwner).toBe("plugin-alpha");
      expect(dup.message).toContain("plugin-alpha");
      expect(dup.message).toContain("plugin-beta");
      expect(dup.message).toContain("/api/assets");
    }
    // Outer scope closed after failure, so alpha's entry was also cleaned up.
    expect(registry.size).toBe(0);
  });
});

describe("definePlugin & PluginHost", () => {
  class BaseRegistry extends Context.Service<BaseRegistry, ScopedRegistry<string, string>>()(
    "test/BaseRegistry",
  ) {}

  class ServiceA extends Context.Service<
    ServiceA,
    { readonly version: number; readonly label: string }
  >()("test/ServiceA") {}

  class ServiceB extends Context.Service<
    ServiceB,
    { readonly fromA: string; readonly version: number }
  >()("test/ServiceB") {}

  class ServiceC extends Context.Service<ServiceC, { readonly summary: string }>()(
    "test/ServiceC",
  ) {}

  test("loads plugins in topological order and delivers fresh services to dependents on reload", async () => {
    const events: string[] = [];
    const commands = new ScopedRegistry<string, string>("command");

    const makePluginA = (version: number) =>
      definePlugin({
        name: "plugin-a",
        Config: Schema.Struct({
          label: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("default"))),
        }),
        requires: [BaseRegistry],
        provides: [ServiceA],
        layer: (config) =>
          Layer.effect(
            ServiceA,
            Effect.gen(function* () {
              const reg = yield* BaseRegistry;
              events.push(`start:a:v${version}:${config.label}`);
              yield* reg.add("cmd-a", `a-v${version}`, "plugin-a");
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  events.push(`stop:a:v${version}`);
                }),
              );
              return ServiceA.of({ version, label: config.label });
            }),
          ),
      });

    const pluginB = definePlugin({
      name: "plugin-b",
      requires: [BaseRegistry, ServiceA],
      provides: [ServiceB],
      layer: () =>
        Layer.effect(
          ServiceB,
          Effect.gen(function* () {
            const reg = yield* BaseRegistry;
            const a = yield* ServiceA;
            events.push(`start:b:from-v${a.version}`);
            yield* reg.add("cmd-b", `b-from-${a.version}`, "plugin-b");
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                events.push(`stop:b:from-v${a.version}`);
              }),
            );
            return ServiceB.of({ fromA: `${a.label}#${a.version}`, version: a.version });
          }),
        ),
    });

    const pluginC = definePlugin({
      name: "plugin-c",
      requires: [ServiceB],
      provides: [ServiceC],
      layer: () =>
        Layer.effect(
          ServiceC,
          Effect.gen(function* () {
            const b = yield* ServiceB;
            events.push(`start:c:from-v${b.version}`);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                events.push(`stop:c:from-v${b.version}`);
              }),
            );
            return ServiceC.of({ summary: `C(${b.fromA})` });
          }),
        ),
    });

    const hostLayer = PluginHost.layer.pipe(Layer.provide(Layer.succeed(BaseRegistry, commands)));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;

          // Intentionally pass out of dependency order: C, B, A.
          yield* host.loadAll([
            { plugin: pluginC },
            { plugin: pluginB },
            { plugin: makePluginA(1), config: { label: "alpha" } },
          ]);

          expect(yield* host.loaded()).toEqual(["plugin-a", "plugin-b", "plugin-c"]);
          expect(events).toEqual(["start:a:v1:alpha", "start:b:from-v1", "start:c:from-v1"]);
          expect(Option.getOrUndefined(yield* host.getService(ServiceC))).toEqual({
            summary: "C(alpha#1)",
          });
          expect(commands.get("cmd-a")).toBe("a-v1");
          expect(commands.get("cmd-b")).toBe("b-from-1");

          // Reload A with v2 and a new config -> C, B, A must close in reverse topological order,
          // then A, B, C rebuild in forward order and C observes the new ServiceA via ServiceB.
          events.length = 0;
          yield* host.reload("plugin-a", {
            plugin: makePluginA(2),
            config: { label: "beta" },
          });

          expect(events).toEqual([
            "stop:c:from-v1",
            "stop:b:from-v1",
            "stop:a:v1",
            "start:a:v2:beta",
            "start:b:from-v2",
            "start:c:from-v2",
          ]);
          expect(Option.getOrUndefined(yield* host.getService(ServiceC))).toEqual({
            summary: "C(beta#2)",
          });
          expect(commands.get("cmd-a")).toBe("a-v2");
          expect(commands.get("cmd-b")).toBe("b-from-2");

          events.length = 0;
        }).pipe(Effect.provide(hostLayer)),
      ),
    );

    // Closing the outer PluginHost scope closes all plugins in reverse topological order.
    expect(events).toEqual(["stop:c:from-v2", "stop:b:from-v2", "stop:a:v2"]);
    expect(commands.size).toBe(0);
  });

  test("decodes plugin Config strictly with onExcessProperty: error and includes takten.json path", async () => {
    const strictPlugin = definePlugin({
      name: "strict-plugin",
      Config: Schema.Struct({
        port: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65535 })),
      }),
      layer: () => Layer.empty,
    });

    const noConfigPlugin = definePlugin({
      name: "no-config-plugin",
      layer: () => Layer.empty,
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;

          const excessExit = yield* Effect.exit(
            host.load({
              plugin: strictPlugin,
              config: { port: 3000, extraFlag: true },
              configPath: "/my-game/takten.json",
            }),
          );
          expect(Exit.isFailure(excessExit)).toBe(true);
          if (Exit.isFailure(excessExit)) {
            const err = Cause.squash(excessExit.cause);
            expect(err).toBeInstanceOf(PluginConfigError);
            const configErr = err as PluginConfigError;
            expect(configErr.plugin).toBe("strict-plugin");
            expect(configErr.configPath).toBe("/my-game/takten.json");
            expect(configErr.message).toContain("/my-game/takten.json");
            expect(configErr.message).toContain("extraFlag");
          }

          const unexpectedConfigExit = yield* Effect.exit(
            host.load({
              plugin: noConfigPlugin,
              config: { anything: 1 },
              configPath: "/my-game/takten.json",
            }),
          );
          expect(Exit.isFailure(unexpectedConfigExit)).toBe(true);
          if (Exit.isFailure(unexpectedConfigExit)) {
            const err = Cause.squash(unexpectedConfigExit.cause);
            expect(err).toBeInstanceOf(PluginConfigError);
            expect((err as PluginConfigError).message).toContain("/my-game/takten.json");
          }
        }).pipe(Effect.provide(PluginHost.layer)),
      ),
    );
  });

  test("keeps running plugins untouched when reload fails config validation", async () => {
    let closed = false;
    const configurable = definePlugin({
      name: "configurable",
      Config: Schema.Struct({ count: Schema.Int.check(Schema.isGreaterThan(0)) }),
      provides: [ServiceA],
      layer: (config) =>
        Layer.effect(
          ServiceA,
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed = true;
              }),
            );
            return ServiceA.of({ version: config.count, label: "ok" });
          }),
        ),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.load({ plugin: configurable, config: { count: 3 } });

          const reloadExit = yield* Effect.exit(
            host.reload("configurable", { config: { count: -1 }, configPath: "takten.json" }),
          );
          expect(Exit.isFailure(reloadExit)).toBe(true);
          expect(closed).toBe(false);
          expect(Option.getOrUndefined(yield* host.getService(ServiceA))).toEqual({
            version: 3,
            label: "ok",
          });
        }).pipe(Effect.provide(PluginHost.layer)),
      ),
    );
  });

  test("detects missing services, duplicate providers, cycles, unprovided services, and layer failures", async () => {
    const needsA = definePlugin({
      name: "needs-a",
      requires: [ServiceA],
      layer: () => Layer.empty,
    });

    const providesA1 = definePlugin({
      name: "provides-a-1",
      provides: [ServiceA],
      layer: () => Layer.succeed(ServiceA, { version: 1, label: "1" }),
    });
    const providesA2 = definePlugin({
      name: "provides-a-2",
      provides: [ServiceA],
      layer: () => Layer.succeed(ServiceA, { version: 2, label: "2" }),
    });

    const cycle1 = definePlugin({
      name: "cycle-1",
      requires: [ServiceB],
      provides: [ServiceA],
      layer: () => Layer.succeed(ServiceA, { version: 1, label: "c1" }),
    });
    const cycle2 = definePlugin({
      name: "cycle-2",
      requires: [ServiceA],
      provides: [ServiceB],
      layer: () => Layer.succeed(ServiceB, { fromA: "c2", version: 1 }),
    });

    const liar = definePlugin({
      name: "liar",
      provides: [ServiceA],
      layer: () => Layer.empty,
    });

    const failing = definePlugin({
      name: "failing",
      layer: () => Layer.effectDiscard(Effect.fail("boom")),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;

          const missingExit = yield* Effect.exit(host.load({ plugin: needsA }));
          expect(Exit.isFailure(missingExit)).toBe(true);
          if (Exit.isFailure(missingExit)) {
            const err = Cause.squash(missingExit.cause) as PluginDependencyError;
            expect(err).toBeInstanceOf(PluginDependencyError);
            expect(err.reason).toBe("missing-service");
          }

          const dupExit = yield* Effect.exit(
            host.loadAll([{ plugin: providesA1 }, { plugin: providesA2 }]),
          );
          expect(Exit.isFailure(dupExit)).toBe(true);
          if (Exit.isFailure(dupExit)) {
            const err = Cause.squash(dupExit.cause) as PluginDependencyError;
            expect(err).toBeInstanceOf(PluginDependencyError);
            expect(err.reason).toBe("duplicate-service");
            expect(err.message).toContain("provides-a-1");
            expect(err.message).toContain("provides-a-2");
          }

          const cycleExit = yield* Effect.exit(
            host.loadAll([{ plugin: cycle1 }, { plugin: cycle2 }]),
          );
          expect(Exit.isFailure(cycleExit)).toBe(true);
          if (Exit.isFailure(cycleExit)) {
            const err = Cause.squash(cycleExit.cause) as PluginDependencyError;
            expect(err).toBeInstanceOf(PluginDependencyError);
            expect(err.reason).toBe("cycle");
          }

          const liarExit = yield* Effect.exit(host.load({ plugin: liar }));
          expect(Exit.isFailure(liarExit)).toBe(true);
          if (Exit.isFailure(liarExit)) {
            const err = Cause.squash(liarExit.cause) as PluginDependencyError;
            expect(err).toBeInstanceOf(PluginDependencyError);
            expect(err.reason).toBe("unprovided-service");
          }

          const failExit = yield* Effect.exit(host.load({ plugin: failing }));
          expect(Exit.isFailure(failExit)).toBe(true);
          if (Exit.isFailure(failExit)) {
            expect(Cause.squash(failExit.cause)).toBeInstanceOf(PluginLoadError);
          }

          expect(yield* host.loaded()).toEqual([]);
        }).pipe(Effect.provide(PluginHost.layer)),
      ),
    );
  });

  test("rolls back partial loadAll registrations on external Fiber.interrupt and allows clean retry", async () => {
    const commands = new ScopedRegistry<string, string>("command");
    let blockSecond = true;

    const hostLayer = PluginHost.layer.pipe(Layer.provide(Layer.succeed(BaseRegistry, commands)));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          const secondEntered = yield* Deferred.make<void>();
          const neverReady = yield* Deferred.make<void>();

          const pluginFirst = definePlugin({
            name: "first",
            requires: [BaseRegistry],
            provides: [ServiceA],
            layer: () =>
              Layer.effect(
                ServiceA,
                Effect.gen(function* () {
                  const reg = yield* BaseRegistry;
                  yield* reg.add("cmd-first", "ok", "first");
                  return ServiceA.of({ version: 1, label: "first" });
                }),
              ),
          });

          const pluginSecond = definePlugin({
            name: "second",
            requires: [ServiceA],
            provides: [ServiceB],
            layer: () =>
              Layer.effect(
                ServiceB,
                Effect.gen(function* () {
                  const a = yield* ServiceA;
                  if (blockSecond) {
                    yield* Deferred.succeed(secondEntered, undefined);
                    yield* Deferred.await(neverReady);
                  }
                  return ServiceB.of({ fromA: a.label, version: a.version });
                }),
              ),
          });

          const loadFiber = yield* Effect.forkChild(
            host.loadAll([{ plugin: pluginFirst }, { plugin: pluginSecond }]),
          );
          yield* Deferred.await(secondEntered);
          // While second is suspended, nothing has been published to loaded().
          expect(yield* host.loaded()).toEqual([]);

          yield* Fiber.interrupt(loadFiber);

          // Interrupting loadAll rolled back first's scope and ScopedRegistry entry.
          expect(commands.size).toBe(0);
          expect(yield* host.loaded()).toEqual([]);
          expect(Option.isNone(yield* host.getService(ServiceA))).toBe(true);

          // Retrying the exact same loadAll succeeds cleanly.
          blockSecond = false;
          yield* host.loadAll([{ plugin: pluginFirst }, { plugin: pluginSecond }]);
          expect(yield* host.loaded()).toEqual(["first", "second"]);
          expect(commands.get("cmd-first")).toBe("ok");
        }).pipe(Effect.provide(hostLayer)),
      ),
    );
  });

  test("closes all earlier plugin scopes even when a later plugin finalizer throws", async () => {
    const commands = new ScopedRegistry<string, string>("command");
    let firstFinalized = false;

    const first = definePlugin({
      name: "first",
      requires: [BaseRegistry],
      provides: [ServiceA],
      layer: () =>
        Layer.effect(
          ServiceA,
          Effect.gen(function* () {
            const reg = yield* BaseRegistry;
            yield* reg.add("first-cmd", "v1", "first");
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                firstFinalized = true;
              }),
            );
            return ServiceA.of({ version: 1, label: "first" });
          }),
        ),
    });

    const second = definePlugin({
      name: "second",
      requires: [ServiceA],
      layer: () =>
        Layer.effectDiscard(
          Effect.addFinalizer(() =>
            Effect.sync(() => {
              throw new Error("second cleanup exploded");
            }),
          ),
        ),
    });

    const hostLayer = PluginHost.layer.pipe(Layer.provide(Layer.succeed(BaseRegistry, commands)));

    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.loadAll([{ plugin: first }, { plugin: second }]);
          expect(commands.get("first-cmd")).toBe("v1");
        }).pipe(Effect.provide(hostLayer)),
      ),
    );

    // Original defect propagated, AND first's scope & registry entry were still cleaned up.
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      expect(String(Cause.squash(exit.cause))).toContain("second cleanup exploded");
    }
    expect(firstFinalized).toBe(true);
    expect(commands.size).toBe(0);
  });

  test("rolls back to previous working chain when reload dependent fails, and retains failed plugins for retry if rollback also fails", async () => {
    const makeProvider = (version: number) =>
      definePlugin({
        name: "provider",
        provides: [ServiceA],
        layer: () => Layer.succeed(ServiceA, { version, label: `v${version}` }),
      });

    let failAllDependentStarts = false;
    const dependent = definePlugin({
      name: "dependent",
      requires: [ServiceA],
      provides: [ServiceB],
      layer: () =>
        Layer.effect(
          ServiceB,
          Effect.gen(function* () {
            const a = yield* ServiceA;
            if (failAllDependentStarts || a.version === 2) {
              return yield* Effect.fail(`dependent rejects v${a.version}`);
            }
            return ServiceB.of({ fromA: a.label, version: a.version });
          }),
        ),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          const v1 = makeProvider(1);
          const v2 = makeProvider(2);
          yield* host.loadAll([{ plugin: v1 }, { plugin: dependent }]);
          expect(Option.getOrUndefined(yield* host.getService(ServiceB))).toEqual({
            fromA: "v1",
            version: 1,
          });

          // Case 1: v2 starts, dependent rejects v2 -> automatic rollback restores v1 + dependent.
          const failV2 = yield* Effect.exit(host.reload("provider", { plugin: v2 }));
          expect(Exit.isFailure(failV2)).toBe(true);
          expect(yield* host.loaded()).toEqual(["provider", "dependent"]);
          expect(yield* host.failed()).toEqual([]);
          expect(Option.getOrUndefined(yield* host.getService(ServiceA))).toEqual({
            version: 1,
            label: "v1",
          });
          expect(Option.getOrUndefined(yield* host.getService(ServiceB))).toEqual({
            fromA: "v1",
            version: 1,
          });

          // Case 2: Both new chain AND rollback fail -> plugins retained in explicit failed state (NOT deleted),
          // so retrying reload once the transient issue clears recovers cleanly without `not-loaded`.
          failAllDependentStarts = true;
          const doubleFail = yield* Effect.exit(host.reload("provider", { plugin: v2 }));
          expect(Exit.isFailure(doubleFail)).toBe(true);
          expect(yield* host.loaded()).toEqual([]);
          expect((yield* host.failed()).map((f) => f.name).sort()).toEqual([
            "dependent",
            "provider",
          ]);

          failAllDependentStarts = false;
          yield* host.reload("provider", { plugin: v1 });
          expect(yield* host.loaded()).toEqual(["provider", "dependent"]);
          expect(yield* host.failed()).toEqual([]);
          expect(Option.getOrUndefined(yield* host.getService(ServiceB))).toEqual({
            fromA: "v1",
            version: 1,
          });
        }).pipe(Effect.provide(PluginHost.layer)),
      ),
    );
  });

  test("rejects base service collisions and undeclared services produced by a plugin layer", async () => {
    const commands = new ScopedRegistry<string, string>("command");
    const hostLayer = PluginHost.layer.pipe(Layer.provide(Layer.succeed(BaseRegistry, commands)));

    const shadowBase = definePlugin({
      name: "shadow-base",
      provides: [BaseRegistry],
      layer: () => Layer.succeed(BaseRegistry, new ScopedRegistry<string, string>("shadow")),
    });

    const sneakyExtra = definePlugin({
      name: "sneaky-extra",
      provides: [ServiceA],
      layer: () =>
        Layer.merge(
          Layer.succeed(ServiceA, { version: 1, label: "declared" }),
          Layer.succeed(ServiceB, { fromA: "undeclared", version: 99 }),
        ),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;

          const baseExit = yield* Effect.exit(host.load({ plugin: shadowBase }));
          expect(Exit.isFailure(baseExit)).toBe(true);
          if (Exit.isFailure(baseExit)) {
            const err = Cause.squash(baseExit.cause) as PluginDependencyError;
            expect(err).toBeInstanceOf(PluginDependencyError);
            expect(err.reason).toBe("duplicate-service");
          }

          const extraExit = yield* Effect.exit(host.load({ plugin: sneakyExtra }));
          expect(Exit.isFailure(extraExit)).toBe(true);
          if (Exit.isFailure(extraExit)) {
            const err = Cause.squash(extraExit.cause) as PluginDependencyError;
            expect(err).toBeInstanceOf(PluginDependencyError);
            expect(err.reason).toBe("undeclared-service");
            expect(err.message).toContain(ServiceB.key);
          }

          expect(yield* host.loaded()).toEqual([]);
          expect(Option.isNone(yield* host.getService(ServiceA))).toBe(true);
          expect(Option.isNone(yield* host.getService(ServiceB))).toBe(true);
        }).pipe(Effect.provide(hostLayer)),
      ),
    );
  });

  test("blocks undeclared access to other plugins' services while allowing declared requires with cascade reload", async () => {
    const providerV1 = definePlugin({
      name: "provider",
      provides: [ServiceA],
      layer: () => Layer.succeed(ServiceA, { version: 1, label: "v1" }),
    });
    const providerV2 = definePlugin({
      name: "provider",
      provides: [ServiceA],
      layer: () => Layer.succeed(ServiceA, { version: 2, label: "v2" }),
    });

    const undeclaredReader = definePlugin({
      name: "undeclared-reader",
      // Intentionally omits `requires: [ServiceA]` while attempting to yield* ServiceA.
      layer: () =>
        Layer.effectDiscard(
          Effect.gen(function* () {
            yield* ServiceA;
          }),
        ),
    });

    const declaredReader = definePlugin({
      name: "declared-reader",
      requires: [ServiceA],
      provides: [ServiceB],
      layer: () =>
        Layer.effect(
          ServiceB,
          Effect.gen(function* () {
            const a = yield* ServiceA;
            return ServiceB.of({ fromA: a.label, version: a.version });
          }),
        ),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          yield* host.load({ plugin: providerV1 });

          // Undeclared access to ServiceA fails even though provider is already loaded.
          const sneakExit = yield* Effect.exit(host.load({ plugin: undeclaredReader }));
          expect(Exit.isFailure(sneakExit)).toBe(true);
          if (Exit.isFailure(sneakExit)) {
            expect(Cause.squash(sneakExit.cause)).toBeInstanceOf(PluginLoadError);
          }
          expect(yield* host.loaded()).toEqual(["provider"]);

          // Explicit `requires: [ServiceA]` receives ServiceA and cascades on reload/unload.
          yield* host.load({ plugin: declaredReader });
          expect(Option.getOrUndefined(yield* host.getService(ServiceB))).toEqual({
            fromA: "v1",
            version: 1,
          });

          // Even if the caller fiber provides ServiceA via Effect.provideService, an undeclared
          // plugin must not inherit caller-fiber services during layer initialization.
          const currentA = Option.getOrThrow(yield* host.getService(ServiceA));
          const callerProvidedExit = yield* Effect.exit(
            host.load({ plugin: undeclaredReader }).pipe(Effect.provideService(ServiceA, currentA)),
          );
          expect(Exit.isFailure(callerProvidedExit)).toBe(true);
          if (Exit.isFailure(callerProvidedExit)) {
            expect(Cause.squash(callerProvidedExit.cause)).toBeInstanceOf(PluginLoadError);
          }
          expect(yield* host.loaded()).toEqual(["provider", "declared-reader"]);

          yield* host.reload("provider", { plugin: providerV2 });
          expect(Option.getOrUndefined(yield* host.getService(ServiceB))).toEqual({
            fromA: "v2",
            version: 2,
          });

          yield* host.unload("provider");
          expect(yield* host.loaded()).toEqual([]);
        }).pipe(Effect.provide(PluginHost.layer)),
      ),
    );
  });

  test("allows external Fiber.interrupt during hung reload rollback, releases host lock, and supports retry", async () => {
    let providerStarts = 0;
    let blockRollback = false;
    let rollbackEntered!: Deferred.Deferred<void>;
    let rollbackNeverReady!: Deferred.Deferred<void>;

    const providerV1 = definePlugin({
      name: "provider",
      provides: [ServiceA],
      layer: () =>
        Layer.effect(
          ServiceA,
          Effect.gen(function* () {
            providerStarts += 1;
            if (blockRollback) {
              yield* Deferred.succeed(rollbackEntered, undefined);
              yield* Deferred.await(rollbackNeverReady);
            }
            return ServiceA.of({ version: 1, label: `v1#${providerStarts}` });
          }),
        ),
    });

    const providerV2 = definePlugin({
      name: "provider",
      provides: [ServiceA],
      layer: () => Layer.succeed(ServiceA, { version: 2, label: "v2" }),
    });

    const dependent = definePlugin({
      name: "dependent",
      requires: [ServiceA],
      provides: [ServiceB],
      layer: () =>
        Layer.effect(
          ServiceB,
          Effect.gen(function* () {
            const a = yield* ServiceA;
            if (a.version === 2) {
              return yield* Effect.fail("dependent rejects v2");
            }
            return ServiceB.of({ fromA: a.label, version: a.version });
          }),
        ),
    });

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* PluginHost;
          rollbackEntered = yield* Deferred.make<void>();
          rollbackNeverReady = yield* Deferred.make<void>();

          yield* host.loadAll([{ plugin: providerV1 }, { plugin: dependent }]);
          expect(yield* host.loaded()).toEqual(["provider", "dependent"]);

          // Trigger reload with v2 (which dependent rejects) and hang v1 during rollback.
          blockRollback = true;
          const reloadFiber = yield* Effect.forkChild(
            host.reload("provider", { plugin: providerV2 }),
          );
          yield* Deferred.await(rollbackEntered);

          // Interrupting while rollback is hung must return promptly and release the host semaphore.
          yield* Fiber.interrupt(reloadFiber);
          expect(yield* host.loaded()).toEqual([]);
          expect((yield* host.failed()).map((f) => f.name).sort()).toEqual([
            "dependent",
            "provider",
          ]);

          // Host lock is free and retrying reload recovers cleanly.
          blockRollback = false;
          yield* host.reload("provider", { plugin: providerV1 });
          expect(yield* host.loaded()).toEqual(["provider", "dependent"]);
          expect(yield* host.failed()).toEqual([]);
          expect(Option.getOrUndefined(yield* host.getService(ServiceA))?.version).toBe(1);
        }).pipe(Effect.provide(PluginHost.layer)),
      ),
    );
  });
});

describe("formOf", () => {
  test("extracts titles, descriptions, numeric/length ranges, enums, defaults, required flags, and nested structures", () => {
    const configSchema = Schema.Struct({
      host: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))
        .annotate({ title: "Host", description: "Bind address" })
        .pipe(Schema.withDecodingDefaultKey(Effect.succeed("127.0.0.1"))),
      port: Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 })).annotate({
        title: "Port",
        description: "Listening TCP port",
      }),
      scale: Schema.Finite.check(
        Schema.isGreaterThan(0),
        Schema.isLessThanOrEqualTo(4),
        Schema.isMultipleOf(0.5),
      ).pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
      mode: Schema.Literals(["dev", "release", "audit"]).annotate({
        title: "Build Mode",
      }),
      minify: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(true))),
      tag: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z]+$/))),
      alias: Schema.NullOr(Schema.String),
      tags: Schema.Array(Schema.String).check(Schema.isBetweenLength(1, 5)),
      nested: Schema.Struct({
        enabled: Schema.Boolean.pipe(Schema.withDecodingDefaultKey(Effect.succeed(false))),
      }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
      env: Schema.Record(Schema.String, Schema.String),
    }).annotate({ title: "Plugin Settings", description: "Configures the plugin" });

    const form = formOf(configSchema);

    expect(form.title).toBe("Plugin Settings");
    expect(form.description).toBe("Configures the plugin");
    expect(form.fields.map((f) => f.name)).toEqual([
      "host",
      "port",
      "scale",
      "mode",
      "minify",
      "tag",
      "alias",
      "tags",
      "nested",
      "env",
    ]);

    const byName = Object.fromEntries(form.fields.map((f) => [f.name, f]));

    expect(byName["host"]).toEqual({
      name: "host",
      title: "Host",
      description: "Bind address",
      required: false,
      hasDefault: true,
      defaultValue: "127.0.0.1",
      type: { kind: "string", minLength: 1, maxLength: 64 },
    });

    expect(byName["port"]).toEqual({
      name: "port",
      title: "Port",
      description: "Listening TCP port",
      required: true,
      hasDefault: false,
      type: { kind: "number", integer: true, min: 1024, max: 65535 },
    });

    expect(byName["scale"]).toEqual({
      name: "scale",
      required: false,
      hasDefault: true,
      defaultValue: 1,
      type: { kind: "number", exclusiveMin: 0, max: 4, step: 0.5 },
    });

    expect(byName["mode"]).toEqual({
      name: "mode",
      title: "Build Mode",
      required: true,
      hasDefault: false,
      type: { kind: "enum", options: ["dev", "release", "audit"] },
    });

    expect(byName["minify"]).toEqual({
      name: "minify",
      required: false,
      hasDefault: true,
      defaultValue: true,
      type: { kind: "boolean" },
    });

    expect(byName["tag"]).toEqual({
      name: "tag",
      required: false,
      hasDefault: false,
      type: { kind: "string", pattern: "^[a-z]+$" },
    });

    expect(byName["alias"]).toEqual({
      name: "alias",
      required: true,
      nullable: true,
      hasDefault: false,
      type: { kind: "string" },
    });

    expect(byName["tags"]).toEqual({
      name: "tags",
      required: true,
      hasDefault: false,
      type: { kind: "array", item: { kind: "string" }, minLength: 1, maxLength: 5 },
    });

    expect(byName["nested"]).toEqual({
      name: "nested",
      required: false,
      hasDefault: true,
      defaultValue: { enabled: false },
      type: {
        kind: "object",
        fields: [
          {
            name: "enabled",
            required: false,
            hasDefault: true,
            defaultValue: false,
            type: { kind: "boolean" },
          },
        ],
      },
    });

    expect(byName["env"]).toEqual({
      name: "env",
      required: true,
      hasDefault: false,
      type: { kind: "record", value: { kind: "string" } },
    });
  });
});

describe("writeFileAtomic", () => {
  test("creates nested files, preserves mode and symlinks, and leaves no temp files", async () => {
    const dir = await makeTempDir("host-atomic-");
    const nested = join(dir, "a", "b", "state.json");

    await Effect.runPromise(
      writeFileAtomic(nested, '{"v":1}\n').pipe(Effect.provide(BunServices.layer)),
    );
    expect(await readFile(nested, "utf8")).toBe('{"v":1}\n');
    expect(await readdir(join(dir, "a", "b"))).toEqual(["state.json"]);

    // Preserve executable mode and symlink destination.
    const realTarget = join(dir, "real.txt");
    const linkPath = join(dir, "link.txt");
    await writeFile(realTarget, "old");
    if (process.platform !== "win32") await chmod(realTarget, 0o750);
    await symlink(realTarget, linkPath);

    await Effect.runPromise(
      writeFileAtomic(linkPath, "new-content").pipe(Effect.provide(BunServices.layer)),
    );
    expect(await readFile(realTarget, "utf8")).toBe("new-content");
    if (process.platform !== "win32") {
      expect((await stat(realTarget)).mode & 0o777).toBe(0o750);
    }
    expect((await readdir(dir)).filter((name) => name.startsWith(".takten-"))).toEqual([]);
  });

  test("cleans up temp file and preserves original content when commit fails", async () => {
    const dir = await makeTempDir("host-atomic-fail-");
    const target = join(dir, "data.txt");
    await writeFile(target, "original");

    const boom = PlatformError.badArgument({
      module: "FileSystem",
      method: "rename",
      description: "simulated failure before rename",
    });

    const exit = await Effect.runPromiseExit(
      writeFileAtomic(target, "replacement", {
        beforeRename: Effect.fail(boom),
      }).pipe(Effect.provide(BunServices.layer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    expect(await readFile(target, "utf8")).toBe("original");
    expect(await readdir(dir)).toEqual(["data.txt"]);
  });

  test("completes atomic write+rename uninterruptibly and leaves no stray temp files on fiber interruption", async () => {
    const dir = await makeTempDir("host-atomic-interrupt-");
    const target = join(dir, "config.json");
    await writeFile(target, "before");

    await Effect.runPromise(
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();

        const fiber = yield* Effect.forkChild(
          writeFileAtomic(target, "after", {
            beforeRename: Effect.gen(function* () {
              yield* Deferred.succeed(entered, undefined);
              yield* Deferred.await(release);
            }),
          }),
        );

        // Wait until the write has written the temp file and entered the uninterruptible commit region.
        yield* Deferred.await(entered);
        // Request interruption while inside the uninterruptible region, then unblock rename.
        const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(fiber));
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.await(interruptFiber);
        yield* Fiber.await(fiber);
      }).pipe(Effect.provide(BunServices.layer)),
    );

    expect(await readFile(target, "utf8")).toBe("after");
    expect(await readdir(dir)).toEqual(["config.json"]);
  });

  test("rejects broken symlinks without overwriting the symlink", async () => {
    const dir = await makeTempDir("host-atomic-broken-");
    const broken = join(dir, "broken.txt");
    await symlink(join(dir, "does-not-exist.txt"), broken);

    const exit = await Effect.runPromiseExit(
      writeFileAtomic(broken, "hello").pipe(Effect.provide(BunServices.layer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect((await readdir(dir)).filter((name) => name.startsWith(".takten-"))).toEqual([]);
  });

  test("cleans up temp file when rename itself fails in FileSystem", async () => {
    const dir = await makeTempDir("host-atomic-rename-fail-");
    const target = join(dir, "target.txt");
    await writeFile(target, "keep");

    const failingFsLayer = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        return {
          ...realFs,
          rename: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "rename",
                description: "mock rename denied",
              }),
            ),
        };
      }),
    ).pipe(Layer.provide(BunServices.layer));

    const testLayer = Layer.merge(BunServices.layer, failingFsLayer);

    const exit = await Effect.runPromiseExit(
      writeFileAtomic(target, "new").pipe(Effect.provide(testLayer)),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(await readFile(target, "utf8")).toBe("keep");
    expect(await readdir(dir)).toEqual(["target.txt"]);
  });

  test("creates temp file exclusively with 0600 permissions before rename and preserves 0600 target mode", async () => {
    const dir = await makeTempDir("host-atomic-mode-");
    const secretFile = join(dir, "secret.key");
    await writeFile(secretFile, "old-secret", { mode: 0o600 });
    if (process.platform !== "win32") await chmod(secretFile, 0o600);

    const observedWriteOptions: Array<{
      readonly flag?: string | undefined;
      readonly mode?: number | undefined;
    }> = [];
    let observedTempModeOnDisk: number | undefined;

    const spyFsLayer = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        return {
          ...realFs,
          writeFile: (path, data, options) =>
            Effect.gen(function* () {
              observedWriteOptions.push({ flag: options?.flag, mode: options?.mode });
              yield* realFs.writeFile(path, data, options);
              const info = yield* realFs.stat(path);
              observedTempModeOnDisk = info.mode & 0o777;
            }),
        };
      }),
    ).pipe(Layer.provide(BunServices.layer));

    const testLayer = Layer.merge(BunServices.layer, spyFsLayer);

    await Effect.runPromise(
      writeFileAtomic(secretFile, "new-secret").pipe(Effect.provide(testLayer)),
    );

    expect(observedWriteOptions).toEqual([{ flag: "wx", mode: 0o600 }]);
    if (process.platform !== "win32") {
      expect(observedTempModeOnDisk).toBe(0o600);
      expect((await stat(secretFile)).mode & 0o777).toBe(0o600);
    }
    expect(await readFile(secretFile, "utf8")).toBe("new-secret");
    expect(await readdir(dir)).toEqual(["secret.key"]);
  });

  test("combines cleanup failure with commit failure when temp removal also fails", async () => {
    const dir = await makeTempDir("host-atomic-cleanup-fail-");
    const target = join(dir, "target.txt");
    await writeFile(target, "original");

    const cleanupError = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "remove",
      description: "mock cleanup denied",
    });
    const renameError = PlatformError.systemError({
      _tag: "PermissionDenied",
      module: "FileSystem",
      method: "rename",
      description: "mock rename denied",
    });

    const failingFsLayer = Layer.effect(
      FileSystem.FileSystem,
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        return {
          ...realFs,
          rename: () => Effect.fail(renameError),
          remove: () => Effect.fail(cleanupError),
        };
      }),
    ).pipe(Layer.provide(BunServices.layer));

    const testLayer = Layer.merge(BunServices.layer, failingFsLayer);

    const exit = await Effect.runPromiseExit(
      writeFileAtomic(target, "replacement").pipe(Effect.provide(testLayer)),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const rendered = Cause.pretty(exit.cause);
      expect(rendered).toContain("mock rename denied");
      expect(rendered).toContain("mock cleanup denied");
    }
    expect(await readFile(target, "utf8")).toBe("original");
  });
});
