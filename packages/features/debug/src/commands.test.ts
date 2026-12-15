import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { defineBinaryResource, defineComponent, i32, u8 } from "@takten/ecs";
import { headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { shapesPlugin } from "@takten/shapes";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { inspect, UiApi, uiPlugin, type InspectedNode } from "@takten/ui";
import { Effect, Exit, Schema, Scope } from "effect";

import {
  attachDebugBridge,
  createDebugCommandHost,
  Debug,
  DebugCommandError,
  DEBUG_GLOBAL_KEY,
  debugPlugin,
  defineDebugCommand,
  getDebugBridge,
  type AnyDebugCommand,
  type DebugCommandBridge,
  type DebugCommandHost,
} from "./index";
import { debugOverlay } from "./overlay";

const Enemy = defineComponent("DebugCmdEnemy", { kind: u8(0) });
const RunState = defineBinaryResource("DebugCmdRunState", {
  depth: i32(1),
  hp: i32(30),
  maxHp: i32(100),
  god: u8(0),
});
const ENEMY_KIND_ID: Record<"slime" | "bat", number> = { slime: 1, bat: 2 };

function withNodeEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.NODE_ENV;
  if (value === undefined) delete process.env.NODE_ENV;
  else process.env.NODE_ENV = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = prev;
  }
}

function makeGameCommands() {
  const spawn = defineDebugCommand({
    name: "spawn",
    category: "combat",
    description: "Spawn enemies in the live World",
    input: Schema.Struct({
      kind: Schema.Literals(["slime", "bat"]),
      count: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 })),
    }),
    presets: [
      { label: "x1 slime", input: { kind: "slime", count: 1 } },
      { label: "x3 bat", input: { kind: "bat", count: 3 } },
    ],
    run({ world }, { kind, count }) {
      for (let i = 0; i < count; i++) {
        const e = world.spawn();
        world.add(e, Enemy, { kind: ENEMY_KIND_ID[kind] });
      }
      world.flush();
      return count;
    },
  });

  const jumpFloor = defineDebugCommand({
    name: "jumpFloor",
    description: "Jump to a floor depth",
    input: Schema.Struct({
      depth: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 5 })),
    }),
    run({ world }, { depth }) {
      world.resource(RunState).depth = depth;
      return depth;
    },
  });

  const setGod = defineDebugCommand({
    name: "setGod",
    description: "Toggle god mode",
    input: Schema.Struct({
      enabled: Schema.Boolean,
    }),
    run({ world }, { enabled }) {
      world.resource(RunState).god = enabled ? 1 : 0;
      return enabled;
    },
  });

  const heal = defineDebugCommand({
    name: "heal",
    description: "Restore hero HP to full",
    run({ world }) {
      const state = world.resource(RunState);
      state.hp = state.maxHp;
      return state.hp;
    },
  });

  return { spawn, jumpFloor, setGod, heal };
}

function setupApp(options: {
  readonly commands?: readonly AnyDebugCommand[];
  readonly withOverlay?: boolean;
  readonly exposeGlobal?: boolean | string;
}) {
  const platform = headlessForTests({ viewport: { width: 420, height: 800 } });
  const ui = uiPlugin({ platform });
  const builder = createApp({ seed: 11 })
    .component(Enemy)
    .resource(RunState)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(shapesPlugin())
    .use(headlessRender({ size: { width: 420, height: 800, pixelRatio: 1 } }))
    .use(textPlugin())
    .use(ui)
    .use(
      debugPlugin({
        platform,
        ...(options.commands !== undefined && { commands: options.commands }),
        ...(options.exposeGlobal !== undefined && { exposeGlobal: options.exposeGlobal }),
      }),
    );
  if (options.withOverlay) builder.use(debugOverlay);
  const app = buildTestApp(builder);
  const frames = (n = 1) => {
    for (let i = 0; i < n; i++) {
      platform.clock.advance(1000 / 60);
      app.frame(1 / 60 + 1e-9);
    }
  };
  const tap = (x: number, y: number) => {
    for (const type of ["pointerdown", "pointerup"] as const) {
      platform.input.emit({
        type,
        id: 1,
        pointerType: "touch",
        x,
        y,
        buttons: type === "pointerdown" ? 1 : 0,
      });
    }
    frames(15);
  };
  const nodes = (): InspectedNode[] => {
    const all = (n: InspectedNode): InspectedNode[] => [n, ...n.children.flatMap(all)];
    return all(inspect(app.get(UiApi).root));
  };
  const tapOn = (what: string) => {
    const found = nodes().find((n) => n.label === what || n.text === what);
    if (!found) throw new Error(`no "${what}" on the screen`);
    const { x, y, width, height } = found.rect;
    tap(x + width / 2, y + height / 2);
  };
  const texts = () => nodes().flatMap((n) => (n.text ? [n.text] : []));
  return { app, platform, frames, tapOn, texts };
}

describe("runtime debug command host", () => {
  test("valid commands mutate the live World and invalid inputs are rejected by Effect Schema", async () => {
    const { spawn, jumpFloor, heal } = makeGameCommands();
    const { app } = setupApp({ commands: [spawn, jumpFloor, heal] });
    const { commands } = app.get(Debug);
    const enemies = app.world.query(Enemy);

    expect(commands.enabled).toBe(true);
    expect(commands.list().map((c) => c.name)).toEqual(["spawn", "jumpFloor", "heal"]);
    expect(commands.list().find((c) => c.name === "spawn")?.fields).toEqual([
      { name: "kind", kind: "enum", required: true, options: ["slime", "bat"] },
      { name: "count", kind: "integer", required: true },
    ]);

    // Valid invocations mutate World and return command results.
    expect(commands.run("spawn", { kind: "bat", count: 4 })).toBe(4);
    expect(enemies.count()).toBe(4);
    expect(commands.run("jumpFloor", { depth: 3 })).toBe(3);
    expect(app.world.resource(RunState).depth).toBe(3);
    expect(commands.run("heal")).toBe(100);
    expect(app.world.resource(RunState).hp).toBe(100);

    // Invalid enum, out-of-range integer, excess property, and invalid no-arg input are rejected.
    const catchError = (fn: () => unknown): DebugCommandError => {
      try {
        fn();
      } catch (err) {
        expect(err).toBeInstanceOf(DebugCommandError);
        return err as DebugCommandError;
      }
      throw new Error("expected DebugCommandError");
    };

    const badKind = catchError(() => commands.run("spawn", { kind: "dragon", count: 2 }));
    expect(badKind.code).toBe("INVALID_INPUT");
    expect(badKind.command).toBe("spawn");
    expect(badKind.message).toContain("kind");

    const badRange = catchError(() => commands.run("jumpFloor", { depth: 99 }));
    expect(badRange.code).toBe("INVALID_INPUT");
    expect(badRange.message).toContain("depth");

    const excess = catchError(() => commands.run("jumpFloor", { depth: 2, unexpected: true }));
    expect(excess.code).toBe("INVALID_INPUT");
    expect(excess.message).toContain("unexpected");

    const badNoArg = catchError(() => commands.run("heal", { amount: 10 }));
    expect(badNoArg.code).toBe("INVALID_INPUT");

    // Failed validations never mutated World.
    expect(enemies.count()).toBe(4);
    expect(app.world.resource(RunState).depth).toBe(3);

    // Unknown command, duplicate registration, and runtime handler failures fail explicitly.
    expect(catchError(() => commands.run("missing")).code).toBe("UNKNOWN_COMMAND");
    expect(catchError(() => commands.register(heal)).code).toBe("DUPLICATE_COMMAND");

    const offBoom = commands.register(
      defineDebugCommand({
        name: "boom",
        description: "Throws during execution",
        run() {
          throw new Error("no room");
        },
      }),
    );
    const failed = catchError(() => commands.run("boom"));
    expect(failed.code).toBe("EXECUTION_FAILED");
    expect(failed.message).toContain("no room");
    offBoom();

    // Bare Schema.Struct({}) is rejected at definition time.
    expect(() =>
      defineDebugCommand({
        name: "badStruct",
        description: "Invalid empty struct",
        input: Schema.Struct({}),
        run() {},
      }),
    ).toThrow(/bare Schema\.Struct\(\{\}\)/);

    // Dynamic registration, async command execution, and unregister lifecycle.
    const Counter = defineComponent("DebugCmdAsync", { n: i32(0) });
    const unregister = commands.register(
      defineDebugCommand({
        name: "asyncMark",
        description: "Async debug action",
        input: Schema.Struct({ label: Schema.String }),
        async run(_ctx, { label }) {
          await Promise.resolve();
          return `done:${label}`;
        },
      }),
    );
    expect(commands.has("asyncMark")).toBe(true);
    expect(await commands.run("asyncMark", { label: Counter.name })).toBe("done:DebugCmdAsync");
    unregister();
    expect(commands.has("asyncMark")).toBe(false);
  });

  test("development global bridge runs validated commands and cleans up when App scope closes", () =>
    runTest(
      Effect.gen(function* () {
        const { spawn } = makeGameCommands();
        const platform = headlessForTests();
        const builder = createApp()
          .component(Enemy)
          .use(transformPlugin)
          .use(headlessRender({ size: { width: 200, height: 200, pixelRatio: 1 } }))
          .use(debugPlugin({ platform, commands: [spawn], exposeGlobal: true }));

        yield* Effect.scoped(
          Effect.gen(function* () {
            const app = yield* buildApp(builder);
            const bridge = getDebugBridge(DEBUG_GLOBAL_KEY);
            expect(bridge).toBeDefined();
            expect(bridge?.enabled).toBe(true);
            expect(bridge?.list().map((c) => c.name)).toEqual(["spawn"]);
            expect(bridge?.run("spawn", { kind: "slime", count: 2 })).toBe(2);
            expect(app.world.query(Enemy).count()).toBe(2);
          }),
        );

        expect(getDebugBridge(DEBUG_GLOBAL_KEY)).toBeUndefined();
      }),
    ));

  test("debug overlay triggers zero-arg commands, presets, schema forms, and shows validation errors", () => {
    const { spawn, jumpFloor, setGod, heal } = makeGameCommands();
    const t = setupApp({ commands: [heal, setGod, jumpFloor, spawn], withOverlay: true });
    const enemies = t.app.world.query(Enemy);

    t.frames(15);
    t.tapOn("Debug");
    t.tapOn("Commands");

    // 1. Trigger zero-arg command directly.
    t.tapOn("Run heal");
    expect(t.app.world.resource(RunState).hp).toBe(100);
    expect(t.texts()).toContain("heal: 100");

    // 2. Expand boolean Toggle form for setGod and run it.
    t.tapOn("Args setGod");
    t.tapOn("setGod.enabled");
    t.tapOn("Run setGod");
    expect(t.app.world.resource(RunState).god).toBe(1);
    expect(t.texts()).toContain("setGod: true");
    t.tapOn("Args setGod");

    // 3. Expand form for jumpFloor, submit valid depth via text input.
    t.tapOn("Args jumpFloor");
    t.tapOn("jumpFloor.depth");
    t.platform.textInput.emit({ type: "value", value: "4" });
    t.platform.textInput.emit({ type: "confirm", value: "4" });
    t.frames(10);
    t.tapOn("Run jumpFloor");
    expect(t.app.world.resource(RunState).depth).toBe(4);
    expect(t.texts()).toContain("jumpFloor: 4");

    // 4. Submit out-of-range value -> rejected by Schema and shown in overlay; World unchanged.
    t.tapOn("jumpFloor.depth");
    t.platform.textInput.emit({ type: "value", value: "99" });
    t.platform.textInput.emit({ type: "confirm", value: "99" });
    t.frames(10);
    t.tapOn("Run jumpFloor");
    expect(t.app.world.resource(RunState).depth).toBe(4);
    expect(t.texts().some((line) => line.includes("invalid input") && line.includes("depth"))).toBe(
      true,
    );
    t.tapOn("Args jumpFloor");

    // 5. Trigger preset button directly.
    t.tapOn("spawn:x3 bat");
    expect(enemies.count()).toBe(3);
    expect(t.texts()).toContain("spawn: 3");
  });

  test("production builds strip registered commands, skip global bridge, hide overlay tab, and fail explicitly", () => {
    withNodeEnv("production", () => {
      const { spawn, heal } = makeGameCommands();
      const t = setupApp({ commands: [spawn, heal], withOverlay: true, exposeGlobal: true });
      const debug = t.app.get(Debug);

      expect(debug.commands.enabled).toBe(false);
      expect(debug.commands.list()).toEqual([]);
      expect(debug.commands.has("spawn")).toBe(false);
      expect(getDebugBridge()).toBeUndefined();

      let runErr: unknown;
      try {
        debug.commands.run("spawn", { kind: "slime", count: 1 });
      } catch (err) {
        runErr = err;
      }
      expect(runErr).toBeInstanceOf(DebugCommandError);
      expect((runErr as DebugCommandError).code).toBe("DISABLED");

      let regErr: unknown;
      try {
        debug.commands.register(heal);
      } catch (err) {
        regErr = err;
      }
      expect(regErr).toBeInstanceOf(DebugCommandError);
      expect((regErr as DebugCommandError).code).toBe("DISABLED");

      // Overlay does not render a Commands tab in production mode.
      t.frames(15);
      t.tapOn("Debug");
      expect(t.texts()).not.toContain("Commands");
    });
  });

  test("Scope.close disposes the host, flips retained bridge.enabled to false, and rejects calls without touching disposed World", () =>
    runTest(
      Effect.gen(function* () {
        let handlerCalls = 0;
        const probe = defineDebugCommand({
          name: "probe",
          description: "Spawns an entity to detect calls against a closed World",
          run({ world }) {
            handlerCalls++;
            world.spawn();
            return handlerCalls;
          },
        });
        const platform = headlessForTests();
        const builder = createApp()
          .use(transformPlugin)
          .use(headlessRender({ size: { width: 200, height: 200, pixelRatio: 1 } }))
          .use(debugPlugin({ platform, commands: [probe], exposeGlobal: true }));

        let retainedHost!: DebugCommandHost;
        let retainedBridge!: DebugCommandBridge;
        const scope = yield* Scope.make("sequential");
        const app = yield* buildApp(builder).pipe(Scope.provide(scope));
        retainedHost = app.get(Debug).commands;
        retainedBridge = getDebugBridge(DEBUG_GLOBAL_KEY)!;

        expect(retainedHost.enabled).toBe(true);
        expect(retainedBridge.enabled).toBe(true);
        expect(retainedBridge.run("probe")).toBe(1);

        yield* Scope.close(scope, Exit.void);

        expect(app.world.disposed).toBe(true);
        expect(getDebugBridge(DEBUG_GLOBAL_KEY)).toBeUndefined();
        expect(retainedHost.enabled).toBe(false);
        expect(retainedBridge.enabled).toBe(false);
        expect(retainedHost.list()).toEqual([]);
        expect(retainedBridge.list()).toEqual([]);
        expect(retainedHost.has("probe")).toBe(false);
        expect(retainedBridge.has("probe")).toBe(false);

        const assertDisabled = (fn: () => unknown) => {
          try {
            fn();
          } catch (err) {
            expect(err).toBeInstanceOf(DebugCommandError);
            expect((err as DebugCommandError).code).toBe("DISABLED");
            return;
          }
          throw new Error("expected DebugCommandError(DISABLED)");
        };

        assertDisabled(() => retainedHost.run("probe"));
        assertDisabled(() => retainedBridge.run("probe"));
        assertDisabled(() => retainedHost.register(probe));
        expect(handlerCalls).toBe(1);

        // Repeat dispose is idempotent.
        expect(() => retainedHost.dispose()).not.toThrow();
        expect(() => retainedHost.dispose()).not.toThrow();
      }),
    ));

  test("global bridge stack preserves FIFO hot-reload, LIFO overlap, and idempotent repeat release", () =>
    runTest(
      Effect.gen(function* () {
        const key = "__taktenDebugStackTest";
        const makeScopedApp = (tag: string) => {
          const platform = headlessForTests();
          return createApp()
            .use(transformPlugin)
            .use(headlessRender({ size: { width: 100, height: 100, pixelRatio: 1 } }))
            .use(
              debugPlugin({
                platform,
                exposeGlobal: key,
                commands: [
                  defineDebugCommand({
                    name: "who",
                    description: "Returns instance tag",
                    run: () => tag,
                  }),
                ],
              }),
            );
        };

        // 1. FIFO hot-reload: A starts -> B starts -> A closes (B stays active) -> B closes (key removed).
        const scopeA = yield* Scope.make("sequential");
        yield* buildApp(makeScopedApp("A")).pipe(Scope.provide(scopeA));
        const bridgeA = getDebugBridge(key)!;
        expect(bridgeA.run("who")).toBe("A");

        const scopeB = yield* Scope.make("sequential");
        yield* buildApp(makeScopedApp("B")).pipe(Scope.provide(scopeB));
        const bridgeB = getDebugBridge(key)!;
        expect(bridgeB.run("who")).toBe("B");

        yield* Scope.close(scopeA, Exit.void);
        expect(bridgeA.enabled).toBe(false);
        expect(getDebugBridge(key)).toBe(bridgeB);
        expect(getDebugBridge(key)?.enabled).toBe(true);
        expect(getDebugBridge(key)?.run("who")).toBe("B");

        yield* Scope.close(scopeB, Exit.void);
        expect(bridgeB.enabled).toBe(false);
        expect(getDebugBridge(key)).toBeUndefined();

        // 2. LIFO overlap: C starts -> D starts -> D closes (restores C, D disabled) -> C closes (key removed).
        const scopeC = yield* Scope.make("sequential");
        yield* buildApp(makeScopedApp("C")).pipe(Scope.provide(scopeC));
        const bridgeC = getDebugBridge(key)!;

        const scopeD = yield* Scope.make("sequential");
        yield* buildApp(makeScopedApp("D")).pipe(Scope.provide(scopeD));
        const bridgeD = getDebugBridge(key)!;
        expect(getDebugBridge(key)).toBe(bridgeD);

        yield* Scope.close(scopeD, Exit.void);
        expect(bridgeD.enabled).toBe(false);
        expect(getDebugBridge(key)).toBe(bridgeC);
        expect(getDebugBridge(key)?.enabled).toBe(true);
        expect(getDebugBridge(key)?.run("who")).toBe("C");

        yield* Scope.close(scopeC, Exit.void);
        expect(bridgeC.enabled).toBe(false);
        expect(getDebugBridge(key)).toBeUndefined();

        // 3. Repeat release of an already-detached bridge never evicts the current stack top.
        const host1 = createDebugCommandHost(buildTestApp(createApp()), {
          commands: [defineDebugCommand({ name: "id", description: "id", run: () => 1 })],
        });
        const host2 = createDebugCommandHost(buildTestApp(createApp()), {
          commands: [defineDebugCommand({ name: "id", description: "id", run: () => 2 })],
        });
        const release1 = attachDebugBridge(host1, key);
        const release2 = attachDebugBridge(host2, key);
        release1();
        release1();
        expect(getDebugBridge(key)?.run("id")).toBe(2);
        release2();
        release2();
        expect(getDebugBridge(key)).toBeUndefined();
      }),
    ));

  test("overlay falls back from Commands tab to Time when all commands are unregistered and overlay rebuilds", () => {
    const t = setupApp({ withOverlay: true });
    const { heal } = makeGameCommands();
    const unregister = t.app.get(Debug).commands.register(heal);

    t.frames(15);
    t.tapOn("Debug");
    t.tapOn("Commands");
    expect(t.texts()).toContain("heal");

    // Close overlay, unregister the only command, and reopen so Tabs rebuilds without "commands".
    t.tapOn("Debug");
    unregister();
    t.tapOn("Debug");

    expect(t.texts()).not.toContain("Commands");
    // Active page must fall back to "time" instead of rendering a blank Switch.
    expect(t.texts()).toEqual(expect.arrayContaining(["Frame", "Step", "Draws"]));
  });
});
