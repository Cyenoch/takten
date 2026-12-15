import { describe, expect, test } from "bun:test";
import { createSandboxRegistry } from "@takten/core";
import { Context, Effect, Exit, Layer, Scope } from "effect";

import {
  Platform,
  PlatformError,
  utf8Length,
  type PlatformApi,
  type PlatformWebGPU,
} from "./index";
import { headlessPlatform } from "./headless";
import {
  WECHAT_MAX_ITEM_BYTES,
  WECHAT_MAX_TOTAL_BYTES,
  createSandboxClipboard,
  createSandboxFileStore,
  createSandboxStorage,
  withSandboxPlatform,
  wrapPlatformWithSandbox,
} from "./sandbox";

const runSyncExit = <A, E>(effect: Effect.Effect<A, E>): Exit.Exit<A, E> =>
  Effect.runSyncExit(effect);

function expectPlatformReason<A>(
  exit: Exit.Exit<A, PlatformError>,
  expected: "item-too-large" | "quota" | "io",
): void {
  expect(Exit.isFailure(exit)).toBe(true);
  if (!Exit.isFailure(exit)) return;
  const failure = exit.cause.reasons.find((r) => r._tag === "Fail");
  expect(failure?._tag).toBe("Fail");
  if (failure?._tag === "Fail") {
    expect(failure.error).toBeInstanceOf(PlatformError);
    expect(failure.error.reason).toBe(expected);
  }
}

describe("SandboxStorage & SandboxFileStore (R-4)", () => {
  test("enforces exact WeChat 1 MiB (1,048,576 B) UTF-8 single-key limit and 10 MiB total quota", () => {
    const storage = createSandboxStorage();
    expect(WECHAT_MAX_ITEM_BYTES).toBe(1_048_576);
    expect(WECHAT_MAX_TOTAL_BYTES).toBe(10_485_760);

    // Exact 1 MiB ASCII fits cleanly.
    const exact1MiB = "a".repeat(WECHAT_MAX_ITEM_BYTES);
    expect(Exit.isSuccess(runSyncExit(storage.set("k0", exact1MiB)))).toBe(true);

    // 1,048,577 B ASCII fails with item-too-large and preserves existing value.
    const over1MiB = "b".repeat(WECHAT_MAX_ITEM_BYTES + 1);
    expectPlatformReason(runSyncExit(storage.set("k0", over1MiB)), "item-too-large");
    expect(Effect.runSync(storage.get("k0"))).toBe(exact1MiB);

    // Multi-byte UTF-8 (3 bytes per CJK char): 349,526 * 3 = 1,048,578 B > 1 MiB fails with item-too-large.
    const cjkOver = "汉".repeat(349_526);
    expect(utf8Length(cjkOver)).toBe(1_048_578);
    expectPlatformReason(runSyncExit(storage.set("cjk", cjkOver)), "item-too-large");

    // Fill up to exact 10 MiB across 10 keys (k0..k9 each 1 MiB).
    for (let i = 1; i < 10; i++) {
      expect(Exit.isSuccess(runSyncExit(storage.set(`k${i}`, exact1MiB)))).toBe(true);
    }
    expect(storage.usedBytes).toBe(WECHAT_MAX_TOTAL_BYTES);

    // 1 extra byte pushes total to 10,485,761 B -> fails with quota.
    expectPlatformReason(runSyncExit(storage.set("extra", "x")), "quota");
    expect(Effect.runSync(storage.get("extra"))).toBeNull();

    // Even when total storage is 100% full, an oversized >1 MiB item still reports item-too-large first.
    expectPlatformReason(runSyncExit(storage.set("oversizedWhenFull", over1MiB)), "item-too-large");
  });

  test("O(1) CoW capture/restore isolates mutations, quota injection, and half-write power loss", () => {
    const storage = createSandboxStorage();
    Effect.runSync(storage.set("slot/0", '{"level":3,"coins":120}'));
    const snap10 = storage.capture();

    Effect.runSync(storage.set("slot/0", '{"level":4,"coins":250}'));
    const snap20 = storage.capture();

    // Inject full-disk fault.
    storage.injectQuotaFull(true);
    expectPlatformReason(runSyncExit(storage.set("slot/1", "blocked")), "quota");
    storage.injectQuotaFull(false);

    // Inject half-write power-loss fault on next write: leaves torn half-text and blocks subsequent writes until restored/cleared.
    storage.injectNextHalfWrite();
    const payload = '{"level":5,"coins":999,"intact":true}';
    expectPlatformReason(runSyncExit(storage.set("slot/0", payload)), "io");
    const torn = Effect.runSync(storage.get("slot/0"));
    expect(torn).toBe(payload.slice(0, Math.floor(payload.length / 2)));
    expectPlatformReason(runSyncExit(storage.set("afterPowerCut", "nope")), "io");

    // Restoring checkpoint 20 atomically discards torn state and restores full write health.
    storage.restore(snap20);
    expect(Effect.runSync(storage.get("slot/0"))).toBe('{"level":4,"coins":250}');
    expect(Exit.isSuccess(runSyncExit(storage.set("afterRestore", "ok")))).toBe(true);

    // Restoring checkpoint 10 goes further back cleanly without snap20 mutation leaking.
    storage.restore(snap10);
    expect(Effect.runSync(storage.get("slot/0"))).toBe('{"level":3,"coins":120}');
    expect(Effect.runSync(storage.get("afterRestore"))).toBeNull();
  });

  test("SandboxFileStore and SandboxClipboard rewind cleanly via withSandboxPlatform", async () => {
    const registry = createSandboxRegistry();
    const files = createSandboxFileStore({
      download: (url) =>
        Effect.succeed({
          bytes: new TextEncoder().encode(`asset:${url}`),
          status: 200,
        }),
    });
    const clipboard = createSandboxClipboard();

    const scope = Scope.makeUnsafe();
    try {
      const layer = withSandboxPlatform({ registry, fileStore: files, clipboard }).pipe(
        Layer.provide(headlessPlatform()),
      );
      const built = await Effect.runPromise(Layer.buildWithScope(layer, scope));
      const ctx = Context.get(built, Platform);

      await Effect.runPromise(ctx.storage.set("prefs", "v1"));
      await Effect.runPromise(ctx.clipboard!.writeText("clip-10"));
      const dl1 = await Effect.runPromise(ctx.fileStore!.download("https://cdn.example/a.bin"));
      await Effect.runPromise(ctx.fileStore!.keep(dl1.path, "a.bin"));

      const snap10 = registry.captureAll();

      await Effect.runPromise(ctx.storage.set("prefs", "v2"));
      await Effect.runPromise(ctx.clipboard!.writeText("clip-30"));
      const dl2 = await Effect.runPromise(ctx.fileStore!.download("https://cdn.example/b.bin"));
      await Effect.runPromise(ctx.fileStore!.keep(dl2.path, "b.bin"));
      expect((await Effect.runPromise(ctx.fileStore!.list())).has("b.bin")).toBe(true);

      registry.restoreAll(snap10);
      expect(await Effect.runPromise(ctx.storage.get("prefs"))).toBe("v1");
      expect(await Effect.runPromise(ctx.clipboard!.readText())).toBe("clip-10");
      const listed = await Effect.runPromise(ctx.fileStore!.list());
      expect([...listed.keys()]).toEqual(["a.bin"]);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("wrapPlatformWithSandbox preserves prototype-inherited input, clock, lifecycle, and getCanvas", async () => {
    const scope = Scope.makeUnsafe();
    try {
      const built = await Effect.runPromise(Layer.buildWithScope(headlessPlatform(), scope));
      const root = Context.get(built, Platform);
      const canvas = {} as HTMLCanvasElement;
      const webGPU: PlatformWebGPU = {
        gpu: {} as GPU,
        createContext: () => ({}) as GPUCanvasContext,
        replaceCanvas: () => canvas,
      };
      const rootWithExtras: PlatformApi = {
        ...root,
        getCanvas: () => canvas,
        get webGPU() {
          return webGPU;
        },
      };
      // Mirror withAssetPaths / withEditorDataFiles: Object.create(base) places input/clock/lifecycle on the prototype chain.
      const derived: PlatformApi = Object.assign(Object.create(rootWithExtras) as PlatformApi, {
        fetchText: (path: string) => Effect.succeed(`derived:${path}`),
      });

      const wrapped = wrapPlatformWithSandbox(Object.freeze(derived));
      try {
        expect(wrapped.platform.input).toBe(rootWithExtras.input);
        expect(typeof wrapped.platform.input.onEvent).toBe("function");
        expect(wrapped.platform.clock).toBe(rootWithExtras.clock);
        expect(wrapped.platform.lifecycle).toBe(rootWithExtras.lifecycle);
        expect(wrapped.platform.getCanvas?.()).toBe(canvas);
        expect(wrapped.platform.webGPU).toBe(webGPU);
        expect(wrapped.platform.httpSend).toBe(rootWithExtras.httpSend);
        expect(await Effect.runPromise(wrapped.platform.fetchText("data.csv"))).toBe(
          "derived:data.csv",
        );
        expect(wrapped.platform.storage).toBe(wrapped.storage);
      } finally {
        wrapped.unregister();
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});

test("a write between two captures is made again where nothing else has written the key since", () => {
  const storage = createSandboxStorage({ initial: { save: "a", gone: "x" } });
  const before = storage.capture();
  Effect.runSync(storage.set("save", "b"));
  Effect.runSync(storage.remove("gone"));
  const changes = storage.changes!(before, storage.capture());
  const held = () => Object.fromEntries(storage.entries());

  storage.restore(before);
  storage.apply!(changes);
  storage.apply!(changes);
  expect(held()).toEqual({ save: "b" });

  // The steps of an edited game wrote the save themselves: what they wrote stays.
  storage.restore(before);
  Effect.runSync(storage.set("save", "edited"));
  storage.apply!(changes);
  expect(held()).toEqual({ save: "edited" });
  expect(storage.usedBytes).toBe(utf8Length("edited"));
});
