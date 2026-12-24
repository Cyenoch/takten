import { describe, expect, test } from "bun:test";
import { buildApp, createApp } from "@takten/core";
import { defineComponent, i32 } from "@takten/ecs";
import {
  createSandboxClipboard,
  createSandboxFileStore,
  createSandboxStorage,
  Platform,
  wrapPlatformWithSandbox,
} from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import {
  buildScene,
  ComponentRegistry,
  enterScene,
  parseDocument,
  resolveDocument,
  scenesPlugin,
} from "@takten/scene";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Effect, Exit, Layer, Scope } from "effect";

import { Store } from "../store";
import {
  createLiveDevGuard,
  defaultRunEnvState,
  LiveDevDryRunError,
  transitionRunEnvState,
  type EditorRunEnvState,
} from "./liveDevGuard";
import { PlaySession } from "./session";
import { Timeline } from "./timeline";

describe("R-13: EditorRunEnvState & Live Dev diverged-dry-run circuit breaker", () => {
  test("discriminated union transitions cleanly between sandbox, live-attached, diverged-dry-run, and reconnect/restart", () => {
    expect(defaultRunEnvState(false)).toEqual({ mode: "sandbox", rpcBackend: "schema-mock" });
    expect(defaultRunEnvState(true)).toEqual({ mode: "sandbox", rpcBackend: "inproc-fullstack" });

    let state: EditorRunEnvState = defaultRunEnvState(true);
    state = transitionRunEnvState(state, { type: "ATTACH_LIVE_DEV" });
    expect(state).toEqual({ mode: "live-dev", sync: "live-attached" });

    state = transitionRunEnvState(state, { type: "DIVERGE_AT_STEP", step: 20 });
    expect(state).toEqual({ mode: "live-dev", sync: "diverged-dry-run", divergedAtStep: 20 });

    // Further scrubs keep diverged-dry-run
    state = transitionRunEnvState(state, { type: "DIVERGE_AT_STEP", step: 10 });
    expect(state).toEqual({ mode: "live-dev", sync: "diverged-dry-run", divergedAtStep: 20 });

    // Reconnect / Restart returns to live-attached
    expect(transitionRunEnvState(state, { type: "RECONNECT_LIVE" })).toEqual({
      mode: "live-dev",
      sync: "live-attached",
    });
    expect(transitionRunEnvState(state, { type: "RESTART_LIVE" })).toEqual({
      mode: "live-dev",
      sync: "live-attached",
    });
  });

  test("diverged-dry-run intercepts write RPCs and httpSend(POST/PUT/DELETE) locally with 0 external server requests while allowing GET", async () => {
    let currentStep = 50;
    let currentEpoch = 1;
    const externalRequests: { method: string; url: string }[] = [];

    const guard = createLiveDevGuard({
      initialState: { mode: "live-dev", sync: "live-attached" },
      currentStep: () => currentStep,
      currentEpoch: () => currentEpoch,
    });

    const guardedHttp = guard.guardHttpSend((req) =>
      Effect.sync(() => {
        externalRequests.push({ method: req.method ?? "GET", url: req.url });
        return { statusCode: 200, data: '{"ok":true}', header: {} };
      }),
    );

    // Live-attached allows POST
    const liveRes = await Effect.runPromise(
      guardedHttp({
        url: "http://localhost:8787/api/reward",
        method: "POST",
        data: JSON.stringify({ idempotencyKey: "k-1" }),
      }),
    );
    expect(liveRes.statusCode).toBe(200);
    expect(externalRequests).toHaveLength(1);

    // Scrub back to step 20 (< maxStep 50) -> diverged-dry-run!
    currentStep = 20;
    guard.transition({ type: "DIVERGE_AT_STEP", step: 20 });
    expect(guard.isWriteBlocked()).toBe(true);

    // POST / PUT / DELETE are intercepted locally as Dry-Run records -> 0 external server hits!
    for (const method of ["POST", "PUT", "DELETE"] as const) {
      const exit = await Effect.runPromiseExit(
        guardedHttp(
          method === "DELETE"
            ? { url: "http://localhost:8787/api/item/1", method }
            : {
                url: "http://localhost:8787/api/item/1",
                method,
                data: JSON.stringify({ idempotencyKey: `idem-${method}` }),
              },
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
    }

    // Write RPC is intercepted with LiveDevDryRunError -> 0 external calls!
    const rpcExit = await Effect.runPromiseExit(
      guard.interceptRpcCall({
        tag: "ClaimReward",
        payload: { questId: "q1", idempotencyKey: "rpc-idem-1" },
      }),
    );
    expect(Exit.isFailure(rpcExit)).toBe(true);
    if (Exit.isFailure(rpcExit)) {
      const err = rpcExit.cause.reasons[0];
      expect(err?._tag === "Fail" && err.error instanceof LiveDevDryRunError).toBe(true);
    }

    // Outbound RoomPacket write is also blocked
    expect(guard.guardOutboundPacket({ tag: "PlayerInput", payload: { x: 1 } })).toBe(false);

    // Read-only GET still passes through
    const getRes = await Effect.runPromise(
      guardedHttp({ url: "http://localhost:8787/api/state", method: "GET" }),
    );
    expect(getRes.statusCode).toBe(200);
    expect(externalRequests).toHaveLength(2);
    expect(externalRequests.map((r) => r.method)).toEqual(["POST", "GET"]);

    // Local Dry-Run records are captured for DevTools inspection
    const dryRuns = guard.records().filter((r) => r.dryRun);
    expect(dryRuns).toHaveLength(5);
    expect(dryRuns.map((r) => r.tag)).toContain("ClaimReward");
  });

  test("PlaySession trips diverged-dry-run on seek < maxStep or historical edit and recovers on reconnect/restart", async () => {
    const Config = defineComponent("Config", { speed: i32(10) });
    const registry = new ComponentRegistry().register(Transform2D).register(Config);
    const documents = new Map([
      [
        "a.scene",
        parseDocument(
          JSON.stringify({
            entities: { hero: { Transform2D: { x: 0 }, Config: { speed: 10 } } },
          }),
          "a.scene",
          registry,
        ),
      ],
    ]);
    const builtScene = buildScene("a.scene", { documents, registry });
    const initialDoc = resolveDocument(documents, registry, "a.scene");

    const storage = createSandboxStorage();
    const fileStore = createSandboxFileStore();
    const clipboard = createSandboxClipboard();
    const scope = Effect.runSync(Scope.make());
    const externalWrites: string[] = [];

    const basePlatform = headlessForTests(
      {
        httpSend: (req) =>
          Effect.sync(() => {
            if (req.method === "POST" || req.method === "PUT" || req.method === "DELETE") {
              externalWrites.push(`${req.method}:${req.url}`);
            }
            return { statusCode: 200, data: "{}", header: {} };
          }),
      },
      scope,
    );
    const timeline = new Timeline({ inputs: [], contentHash: "h1", codeHash: "h2" });

    const builder = createApp()
      .use(scenesPlugin)
      .use(transformPlugin)
      .component(Config)
      .beforeStep("input.sample", () => () => {});
    for (const p of timeline.plugins) builder.use(p);

    const liveGuardRef = { current: null as ReturnType<typeof createLiveDevGuard> | null };
    const wrapped = wrapPlatformWithSandbox(basePlatform, {
      storage,
      fileStore,
      clipboard,
      httpSend: (req) =>
        liveGuardRef.current
          ? liveGuardRef.current.guardHttpSend(basePlatform.httpSend)(req)
          : basePlatform.httpSend(req),
    });

    builder.provide(Platform, {
      backend: "test",
      capabilities: { deterministic: true, rollback: true },
      layer: Layer.succeed(Platform, wrapped.platform),
    });

    const app = Effect.runSync(
      buildApp(builder).pipe(
        Effect.provideService(Platform, wrapped.platform),
        Scope.provide(scope),
      ),
    );
    const { provideScenes } = await import("@takten/scene");
    provideScenes(app, [builtScene], { resolveAsset: () => 0 });
    enterScene(app.world, "a.scene");

    let reconnectCalls = 0;
    const session = new PlaySession(
      {
        registry,
        resolveAsset: () => 0,
        sceneAtStart: () => initialDoc,
        currentSceneFile: () => "a.scene",
        onLiveUpdated: () => {},
        onRewindLog: () => {},
        onReportError: () => {},
        closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
        hasProjectServer: true,
        onReconnectLive: () => {
          reconnectCalls++;
        },
      },
      app,
      scope,
      timeline,
      new Store({ list: [] }),
      { storage, fileStore, clipboard },
    );
    liveGuardRef.current = session.liveDevGuard;

    try {
      // Starts in Sandbox inproc-fullstack by default
      expect(session.state.state.runEnv).toEqual({
        mode: "sandbox",
        rpcBackend: "inproc-fullstack",
      });

      // Advance 5 steps then switch to Live Dev
      session.pause();
      for (let i = 0; i < 5; i++) session.stepOnce();
      session.switchToLiveDev();
      expect(session.state.state.runEnv).toEqual({ mode: "live-dev", sync: "live-attached" });

      // Scrubbing back to step 2 (< 5) triggers diverged-dry-run and blocks external POST!
      session.seek(2);
      expect(session.state.state.runEnv).toEqual({
        mode: "live-dev",
        sync: "diverged-dry-run",
        divergedAtStep: 2,
      });

      const blockedExit = await Effect.runPromiseExit(
        app.get(Platform).httpSend({
          url: "http://localhost:9000/api/claim",
          method: "POST",
          data: "{}",
        }),
      );
      expect(Exit.isFailure(blockedExit)).toBe(true);
      expect(externalWrites).toHaveLength(0);

      // Reconnect restores live-attached and allows writes again
      session.reconnectLiveDev();
      expect(reconnectCalls).toBe(1);
      expect(session.state.state.runEnv).toEqual({ mode: "live-dev", sync: "live-attached" });
      await Effect.runPromise(
        app.get(Platform).httpSend({
          url: "http://localhost:9000/api/claim",
          method: "POST",
          data: "{}",
        }),
      );
      expect(externalWrites).toHaveLength(1);

      // A delayed service restore must keep the external transport detached.
      const ready = Promise.withResolvers<void>();
      const unregister = session.registerSeekHook(() => ready.promise);
      session.seek(1);
      expect(session.reconnectLiveDev()).toBeTrue();
      expect(session.liveDevGuard.isWriteBlocked()).toBeTrue();
      expect(reconnectCalls).toBe(1);
      ready.resolve();
      await session.whenSeekReady();
      expect(reconnectCalls).toBe(2);
      expect(session.liveDevGuard.isWriteBlocked()).toBeFalse();
      unregister();

      // Parameter edit while live-attached also trips diverged-dry-run
      session.edits.set([{ entity: "hero", component: "Config", fields: { speed: 42 } }]);
      expect(session.state.state.runEnv).toEqual({
        mode: "live-dev",
        sync: "diverged-dry-run",
        divergedAtStep: session.timeline.step,
      });

      // Restart Live Dev restores live-attached cleanly
      session.restartLiveDev();
      expect(session.state.state.runEnv).toEqual({ mode: "live-dev", sync: "live-attached" });
    } finally {
      session.dispose();
    }
  });

  test("Must Fix #4: guardConnectSocket blocks WS writes in diverged-dry-run; reconnectLiveDev cancels scrub-slice & refuses faulted; requestSeek preserves live-attached when faulted", async () => {
    const sentFrames: string[] = [];
    const guard = createLiveDevGuard({
      initialState: { mode: "live-dev", sync: "live-attached" },
      currentStep: () => 5,
      currentEpoch: () => 1,
    });

    const guardedConnect = guard.guardConnectSocket((_url) =>
      Effect.succeed({
        state: "open" as const,
        protocol: undefined,
        bufferedAmount: 0,
        send: (data) => sentFrames.push(String(data)),
        close: () => {},
        onEvent: () => () => {},
      }),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const sock = yield* guardedConnect("ws://localhost:8787/rooms/1/ws");
          sock.send("hello-live");
          expect(sentFrames).toEqual(["hello-live"]);

          guard.transition({ type: "DIVERGE_AT_STEP", step: 3 });
          expect(() => sock.send("blocked-write")).toThrow(/dry-run/i);
          expect(sentFrames).toEqual(["hello-live"]);
          expect(
            guard.records().filter((r) => r.channel === "RoomPacket" && r.dryRun),
          ).toHaveLength(1);
        }),
      ),
    );

    // PlaySession edge cases: requestSeek in faulted + reconnectLiveDev during scrub-slice & faulted seek(end)
    const Config = defineComponent("Config", { failAt: i32(3) });
    const registry = new ComponentRegistry().register(Transform2D).register(Config);
    const documents = new Map([
      [
        "a.scene",
        parseDocument(
          JSON.stringify({ entities: { hero: { Transform2D: { x: 0 }, Config: { failAt: 3 } } } }),
          "a.scene",
          registry,
        ),
      ],
    ]);
    const builtScene = buildScene("a.scene", { documents, registry });
    const initialDoc = resolveDocument(documents, registry, "a.scene");
    const scope = Effect.runSync(Scope.make());
    const storage = createSandboxStorage();
    const fileStore = createSandboxFileStore();
    const clipboard = createSandboxClipboard();
    const basePlatform = headlessForTests({}, scope);
    const wrapped = wrapPlatformWithSandbox(basePlatform, { storage, fileStore, clipboard });
    const timeline = new Timeline({ inputs: [], contentHash: "h1", codeHash: "h2" });

    let slowStep = false;
    const builder = createApp()
      .use(scenesPlugin)
      .use(transformPlugin)
      .component(Config)
      .beforeStep("input.sample", () => () => {})
      .system("update", "logic", (sysApp) => () => {
        if (slowStep) {
          const until = performance.now() + 4;
          while (performance.now() < until) {
            // delay for scrub-slice
          }
        }
        sysApp.world.query(Config).each((e) => {
          const { failAt } = sysApp.world.get(e, Config);
          if (failAt > 0 && sysApp.stepIndex >= failAt) {
            throw new Error(`boom at ${sysApp.stepIndex + 1}`);
          }
        });
      });
    for (const p of timeline.plugins) builder.use(p);

    const app = Effect.runSync(
      buildApp(builder).pipe(
        Effect.provideService(Platform, wrapped.platform),
        Scope.provide(scope),
      ),
    );
    const { provideScenes } = await import("@takten/scene");
    provideScenes(app, [builtScene], { resolveAsset: () => 0 });
    enterScene(app.world, "a.scene");

    // Verify initialRunEnv & defaultSandboxBackend=schema-mock when hasProjectServer=false
    const session = new PlaySession(
      {
        registry,
        resolveAsset: () => 0,
        sceneAtStart: () => initialDoc,
        currentSceneFile: () => "a.scene",
        onLiveUpdated: () => {},
        onRewindLog: () => {},
        onReportError: () => {},
        closeScope: (s) => Effect.runSync(Scope.close(s, Effect.void as never)),
        hasProjectServer: false,
        initialRunEnv: { mode: "live-dev", sync: "live-attached" },
      },
      app,
      scope,
      timeline,
      new Store({ list: [] }),
      { storage, fileStore, clipboard },
    );

    try {
      expect(session.defaultSandboxBackend).toBe("schema-mock");
      expect(session.state.state.runEnv).toEqual({ mode: "live-dev", sync: "live-attached" });

      // Trigger fault at step 4 (failAt=3 -> stepIndex 3 throws step 4)
      session.pause();
      for (let i = 0; i < 3; i++) expect(session.stepOnce()).toBeNull();
      const fault = session.stepOnce();
      expect(fault?.step).toBe(4);
      expect(session.state.state.lifecycle.kind).toBe("faulted");

      // requestSeek(>= fault.step) is rejected by faulted guard -> MUST NOT trip DIVERGE_AT_STEP!
      session.requestSeek(4);
      expect(session.state.state.runEnv).toEqual({ mode: "live-dev", sync: "live-attached" });

      // reconnectLiveDev MUST refuse while faulted
      expect(session.reconnectLiveDev()).toBe(false);
      expect(session.state.state.lifecycle.kind).toBe("faulted");

      // Fix fault via retroactive edit -> heals fault & trips diverged-dry-run
      session.edits.set([{ entity: "hero", component: "Config", fields: { failAt: 99 } }]);
      expect(session.state.state.runEnv).toEqual({
        mode: "live-dev",
        sync: "diverged-dry-run",
        divergedAtStep: 3,
      });

      // Seek back to test scrub-slice cancellation when reconnecting succeeds
      session.seek(1);
      expect(session.state.state.lifecycle.kind).toBe("paused");
      slowStep = true;
      session.requestSeek(0);
      session.stepFrame(0);
      // Even if scrub-slice is active, reconnectLiveDev must cancel pendingSeekTarget & exit scrub-slice cleanly
      const reconnected = session.reconnectLiveDev();
      slowStep = false;
      expect(reconnected).toBe(true);
      expect(session.state.state.lifecycle.kind).toBe("paused");
      expect(session.state.state.runEnv).toEqual({ mode: "live-dev", sync: "live-attached" });
      session.stepFrame(0);
      expect(session.timeline.step).toBe(session.timeline.end);

      // Switching back to sandbox uses defaultSandboxBackend ("schema-mock")
      session.switchToSandbox(session.defaultSandboxBackend);
      expect(session.state.state.runEnv).toEqual({ mode: "sandbox", rpcBackend: "schema-mock" });
    } finally {
      session.dispose();
    }
  });
});
