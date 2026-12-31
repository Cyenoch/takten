import { test, expect } from "bun:test";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { assetsPlugin } from "@takten/assets";
import {
  Debug,
  debugPlugin,
  deviceGpu,
  FrameHistory,
  DEVICE_TRACE_LIMITS,
  missingDeviceFrames,
  summarizeDeviceFrames,
  encodeDeviceTrace,
} from "@takten/debug";
import { connectTestSocket, headlessForTests } from "@takten/platform/testing";
import { headlessRender } from "@takten/render";
import { transformPlugin } from "@takten/transform";
import { createRecorder } from "@takten/replay";
import { Net, NetSeats, netPlugin, blockInput } from "@takten/net";
import { Timeline } from "@takten/net/testing/device";
import { createSocket, type SocketSink } from "../../../platform/src/socket";
import { ServerServiceKey, wsAuthProtocols } from "@takten/tools-host";
import { Effect, Scope } from "effect";
import { SCENE_DATA_VERSION } from "@takten/scene/runtime";
import { hotReplay } from "./runtime/hotReload";
import { openRun } from "./runtime/gameRun";
import { deviceStart, startDeviceCapture, pairDevice } from "./runtime/deviceCapture";
import {
  decodeDeviceTrace,
  deviceReplayAt,
  DEVICE_PROTOCOL,
  DEVICE_ROUTE,
} from "./runtime/deviceProtocol";
import { registerDeviceRoutes } from "./deviceRoutes";
import { gameplayIdentity, qualifyGameplay, type GameplayEvidence } from "./gameplayBudget";

function fixture() {
  const platform = headlessForTests({ viewport: { width: 640, height: 360 } });
  const recorder = createRecorder({
    inputs: [],
    codeHash: "test-code",
    contentHash: "test-content",
  });
  const app = buildTestApp(
    createApp({ seed: 7 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender({ platform }))
      .use(recorder.plugin)
      .use(debugPlugin({ platform })),
  );
  return {
    app,
    platform,
    host: "web",
    now: () => platform.clock.now(),
    launch: { kind: "layout", intent: "project", file: "scenes/main.scene" } as const,
    recording: () => recorder.recording(),
    frame() {
      platform.clock.advance(17);
      app.frame(1 / 60);
    },
  };
}

function capture(run = "test") {
  const source = fixture();
  const recording = startDeviceCapture(source, run, "battle");
  for (let i = 0; i < 4; i++) {
    source.frame();
  }
  const text = recording.stop();
  source.frame();
  expect(recording.stop()).toBe(text);
  return decodeDeviceTrace(text);
}

test("hot replay during capture preserves the previous frame and starts a new epoch", () => {
  const source = fixture();
  const recording = startDeviceCapture(source, "reload", "battle");
  for (let i = 0; i < 15; i++) source.frame();
  const debug = source.app.get(Debug);
  const last = debug.frame3D()!;
  const hash = source.app.world.stateHash();
  const reloaded = fixture();
  const after = startDeviceCapture(reloaded, "new-app", "battle");
  const replay = hotReplay(source.recording(), reloaded.app, {
    inputs: [],
    inputHooks: [],
    codeHash: "new-code",
    contentHash: "test-content",
    targetStep: 5,
  });
  expect(replay.codeChanged).toBe(true);
  for (let i = 0; i < 10; i++) reloaded.frame();
  const current = reloaded.app.get(Debug).frame3D()!;
  expect(current.step).toBe(last.step);
  expect(current.epoch).toBeGreaterThan(last.epoch);
  expect(debug.frame3D(last.frame)).toEqual(last);
  expect(reloaded.app.world.stateHash()).toBe(hash);
  expect(decodeDeviceTrace(after.stop()).frames).toHaveLength(0);
  const saved = decodeDeviceTrace(recording.stop());
  expect(saved.frames.at(-1)?.step).toBe(last.step);
  expect(saved.frames.every((row) => row.epoch === last.epoch)).toBe(true);
});

test("bounded transfer retains frame gaps, original recording and expiry", () => {
  const trace = capture();
  const rows = trace.frames;
  expect(rows).toHaveLength(4);
  const part = decodeDeviceTrace(encodeDeviceTrace({ ...trace, frames: [rows[1]!, rows[3]!] }));
  expect(missingDeviceFrames(part)).toEqual([
    { from: 0, through: 0 },
    { from: 2, through: 2 },
  ]);
  expect(JSON.parse(deviceReplayAt(trace, 1)).currentStep).toBe(2);
  expect(() => deviceReplayAt(trace, 1, { ...trace, codeHash: "changed" })).toThrow("codeHash");
  expect(() => decodeDeviceTrace(JSON.stringify({ ...trace, contentHash: "other" }))).toThrow(
    "contentHash",
  );
  expect(() => decodeDeviceTrace(JSON.stringify({ ...trace, version: 2 }))).toThrow();
  expect(() => decodeDeviceTrace(JSON.stringify({ ...trace, revision: "other" }))).toThrow(
    "revision",
  );
  expect(() => decodeDeviceTrace(JSON.stringify({ ...trace, elapsedMs: 30_001 }))).toThrow();
  expect(() =>
    decodeDeviceTrace(JSON.stringify({ ...trace, frames: [rows[1], rows[0]] })),
  ).toThrow();
  expect(() => decodeDeviceTrace("x".repeat(DEVICE_TRACE_LIMITS.bytes + 1))).toThrow("byte limit");
  const giant = { ...rows[0]!, missing: ["中".repeat(3_000_000)] };
  const small = decodeDeviceTrace(encodeDeviceTrace({ ...trace, frames: [giant, rows[3]!] }));
  expect(missingDeviceFrames(small)).toEqual([{ from: 0, through: 2 }]);
});

test("goTo freezes prior frames and records the next epoch independently", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const platform = headlessForTests({}, yield* Scope.Scope);
        const file = "room.scene";
        const room = {
          file,
          formatVersion: SCENE_DATA_VERSION,
          fields: {},
          entities: [],
          ui: [],
        } as const;
        const run = yield* openRun(
          {
            inputs: [],
            configure: (options) =>
              Effect.succeed(
                createApp(options)
                  .use(transformPlugin)
                  .use(assetsPlugin)
                  .use(headlessRender({ platform })),
              ),
          },
          platform,
          deviceStart({ documents: { [file]: room }, names: {}, startScene: file }, platform),
          { codeHash: "test", contentHash: "0123456789abcdef" },
        );
        const source = {
          app: run.app,
          launch: run.launch,
          host: "web",
          now: () => platform.clock.now(),
          recording: () => run.recordedInputs(),
        };
        const trace = startDeviceCapture(source, "first", "battle");
        run.frame(4);
        run.goTo(1);
        run.frame();
        const previous = decodeDeviceTrace(trace.stop());
        expect(previous.frames.map((row) => row.step)).toEqual([1, 2, 3, 4]);
        expect(previous.replayUnavailable).toBe("timeline changed");
        const next = startDeviceCapture(source, "second", "battle");
        run.frame(3);
        const current = decodeDeviceTrace(next.stop());
        expect(current.frames[0]!.epoch).toBeGreaterThan(previous.frames[0]!.epoch);
        expect(current.replay).toBeDefined();
      }),
    ),
  );
});

test("a corrected prediction keeps original costs but only the replacement can replay", () => {
  const platform = headlessForTests({});
  const input = blockInput({ name: "test", seats: 2, byteLength: 1, sample: () => {} });
  const recorder = createRecorder({
    inputs: [NetSeats, ...input.resources],
    codeHash: "test",
    contentHash: "test",
  });
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(headlessRender({ platform }))
      .use(netPlugin({ mode: "rollback", seats: 2, input, version: "test" }))
      .use(recorder.plugin)
      .use(debugPlugin({ platform }))
      .system("update", "marker", () => () => {
        platform.clock.advance(2);
      }),
  );
  const timeline = new Timeline(app, app.get(Net));
  const capture = startDeviceCapture(
    {
      app,
      launch: { kind: "layout", intent: "project", file: "room.scene" },
      host: "web",
      now: () => platform.clock.now(),
      recording: () => recorder.recording(),
    },
    "probe",
    "battle",
  );
  app.setStepper(() => {
    if (timeline.step === 0) {
      timeline.streams[0]!.push(new Uint8Array([1, 1]));
      timeline.advance();
      return { steps: 1, alpha: 1 };
    }
    timeline.streams[1]!.push(new Uint8Array([1, 1]));
    timeline.reconcile();
    return { steps: 0, alpha: 1 };
  });
  app.frame(1 / 60);
  const predicted = app.world.stateHash();
  app.frame(1 / 120);
  expect(app.world.stateHash()).not.toBe(predicted);
  const trace = decodeDeviceTrace(capture.stop());
  expect(trace.frames[1]).toMatchObject({
    cpuMs: 2,
    simulationMs: 2,
    steps: 0,
    correction: { steps: 1, ms: 2 },
  });
  expect(trace.frames[1]!.systems[trace.entries.findIndex((row) => row.name === "marker")]).toBe(2);
  expect(() => deviceReplayAt(trace, trace.first)).toThrow("corrected");
  expect(JSON.parse(deviceReplayAt(trace, trace.through)).currentStep).toBe(1);
});

test("a failed device send releases the connection and lets the game keep drawing", async () => {
  const source = fixture();
  let sink!: SocketSink;
  const socket = createSocket("ws://localhost", (observer) => {
    sink = observer;
    return {
      bufferedAmount: 0,
      send() {
        throw Error("host failed");
      },
      close() {},
    };
  });
  let saved = "";
  let detached = 0;
  pairDevice(
    source,
    socket,
    (text) => {
      saved = text;
    },
    () => detached++,
  );
  await Promise.resolve();
  sink.opened(DEVICE_PROTOCOL);
  sink.message("attach " + crypto.randomUUID());
  source.frame();
  source.frame();
  source.platform.clock.advance(31_000);
  source.frame();
  source.frame();
  expect(detached).toBe(1);
  expect(decodeDeviceTrace(saved).frames).toHaveLength(2);
  expect(source.app.stepIndex).toBe(4);
});

test("valid GPU quantiles exclude stale, disjoint and unsupported readings", () => {
  const ring = new FrameHistory(2);
  const push = () =>
    ring.push(0, 0, 10, 2, new Float32Array(), {
      epoch: 3,
      deviceGeneration: 7,
      timestampMs: 0,
      owner: "test",
      appFrames: 1,
      frameRequests: 1,
      presents: 1,
      offscreenWrites: 0,
      gpuUnavailable: "pending",
    });
  const first = push();
  push();
  expect(ring.attachGpuTiming(first, 8, 10)).toBeFalse();
  expect(ring.attachGpuTiming(first, 7, 2.5)).toBeTrue();
  expect(deviceGpu(ring, first, 7, 3)).toEqual({ gpuMs: 2.5 });
  expect(deviceGpu(ring, first, 8, 3)).toEqual({ gpuUnavailable: "loss" });
  expect(ring.attachGpuTiming(first, 7, undefined, "disjoint")).toBeTrue();
  expect(deviceGpu(ring, first, 7, 3)).toEqual({ gpuUnavailable: "disjoint" });
  push();
  expect(ring.attachGpuTiming(first, 7, 12)).toBeFalse();
  expect(deviceGpu(ring, first, 7, 3)).toEqual({ gpuUnavailable: "expired" });
  const trace = capture();
  const base = trace.frames[0]!;
  const frames = Array.from({ length: 100 }, (_, i) => ({
    ...base,
    frame: i,
    intervalMs: i + 1,
    gpuMs: i % 2 === 0 ? i : undefined,
    gpuUnavailable: i % 2 === 0 ? undefined : "unsupported",
    correction: { steps: 10, ms: 2 },
  }));
  const phase = summarizeDeviceFrames({ ...trace, frames })[0]!;
  expect(phase.windows.intervalMs).toMatchObject({ samples: 100, p50: 50, p95: 95, p99: 99 });
  expect(phase.windows.gpuMs).toMatchObject({ samples: 50, p95: 94 });
  expect(phase.windows.correctionMs?.p99).toBe(2);
});

test("device gates fail closed for changed workloads, incomplete runs and a failed tail", () => {
  const trace = capture();
  const baseline: GameplayEvidence = {
    version: 1,
    target: "web",
    deviceClass: "phone",
    device: "fixture",
    evidence: "physical",
    game: "game",
    runtime: "browser",
    os: "test",
    thermalRange: "cool",
    revision: "r1",
    content: trace.contentHash,
    physics: "wasm",
    seed: 7,
    hz: 60,
    buildMode: "dev",
    ...gameplayIdentity(trace),
    warmed: [{ ...trace, frames: trace.frames.map((row) => ({ ...row, intervalMs: 50 })) }],
  };
  const result = qualifyGameplay(baseline);
  expect(result.metrics[0]).toEqual({
    metric: "intervalP95",
    actual: 50,
    limit: 16.7,
    verdict: "fail",
  });
  expect(result.passed).toBeFalse();
  for (const key of ["inputDigest", "deviceClass", "target", "physics"] as const)
    expect(
      qualifyGameplay({ ...baseline, [key]: key === "target" ? "wechat" : "changed" }, baseline)
        .mismatches,
    ).toContain(key);
  const build = qualifyGameplay({ ...baseline, target: "douyin", evidence: "build", warmed: [] });
  expect(build.missing).toContain("douyin · physical device");
  expect(build.passed).toBeFalse();
  const incomplete = qualifyGameplay({
    ...baseline,
    warmed: [
      {
        ...trace,
        frames: trace.frames.map((row) => ({
          ...row,
          missing: ["diagnostic unavailable"],
          passCosts: [],
          splits: [],
        })),
      },
    ],
    soak: { durationMs: 600000, recording: "unrelated", offlineRecovered: true, transitions: [] },
  });
  expect(incomplete.missing).toContain("test · diagnostics");
  expect(incomplete.mismatches).toContain("soak recording");
});

test("authorized relay is single use, rejects stale sessions and drops both peers on detach", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* ServerServiceKey;
        const { url } = yield* server.listen({ hostname: "127.0.0.1", port: 0 });
        const origin = new URL(url).origin;
        const token = crypto.randomUUID();
        yield* registerDeviceRoutes(server, token, origin);
        const connect = (side: string, key = token) =>
          new WebSocket(origin.replace("http:", "ws:") + DEVICE_ROUTE + "/" + side, {
            protocols: [...wsAuthProtocols(DEVICE_PROTOCOL, key)],
            headers: { Origin: origin },
          } as never);
        const closed = (ws: WebSocket) =>
          new Promise<void>((resolve) => {
            ws.onclose = () => resolve();
          });
        yield* Effect.promise(async () => {
          await closed(connect("editor", crypto.randomUUID()));
          const editor = connect("editor");
          const device = connect("device");
          const end = closed(device);
          const result = new Promise<string>((resolve, reject) => {
            editor.onmessage = (event) =>
              event.data.startsWith("attached ") ? editor.send("stop") : resolve(event.data);
            editor.onclose = () => reject(Error("closed without transfer"));
          });
          let id = "";
          device.onmessage = (event) => {
            if (event.data !== "stop") {
              id = event.data.slice(7);
              return;
            }
            const trace = capture(id);
            const frames = Array.from({ length: 600 }, (_, frame) => ({
              ...trace.frames[0]!,
              frame,
              splits: [
                { passId: "world", drawIndex: 0, reason: "initial", detail: "x".repeat(4096) },
              ],
            }));
            device.send(encodeDeviceTrace({ ...trace, frames, through: 599 }));
          };
          const received = decodeDeviceTrace(await result);
          expect(received.run).toBe(id);
          expect(received.frames).toHaveLength(600);
          await end;
          await closed(connect("device"));
        });
      }),
    ).pipe(Effect.provide(ServerServiceKey.layer)),
  );
});

test("a disconnect freezes the offline copy before the frame ring wraps", async () => {
  const source = fixture();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* ServerServiceKey;
        const { url } = yield* server.listen({ hostname: "127.0.0.1", port: 0 });
        const id = crypto.randomUUID();
        yield* server.socket(
          "/pair",
          {
            upgrade: () => id,
            open(socket) {
              socket.send("attach " + id);
            },
            message(socket) {
              socket.close(1000, "detach");
            },
          },
          "disconnect",
        );
        const socket = yield* connectTestSocket(new URL("/pair", url).href.replace("http:", "ws:"));
        let saved = "";
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              pairDevice(
                source,
                socket,
                (text) => {
                  saved = text;
                },
                resolve,
              );
              socket.onEvent((event) => {
                if (event.type !== "message") return;
                source.frame();
                source.frame();
                socket.send("disconnect");
              });
            }),
        );
        for (let i = 0; i < 605; i++) source.frame();
        const trace = decodeDeviceTrace(saved);
        expect(trace.run).toBe(id);
        expect(trace.frames.map((row) => row.step)).toEqual([1, 2]);
        expect(JSON.parse(trace.replay!).endStep).toBe(2);
      }),
    ).pipe(Effect.provide(ServerServiceKey.layer)),
  );
});
