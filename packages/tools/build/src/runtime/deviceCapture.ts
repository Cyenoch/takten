import { Net } from "@takten/net";
import { logger } from "@takten/log";
import { Assets } from "@takten/assets";
import type { App, AnyAppBuilder } from "@takten/core";
import {
  Debug,
  debugPlugin,
  DEVICE_TRACE_LIMITS as limits,
  deviceGpu,
  encodeDeviceTrace,
  type DeviceFrame,
  type DeviceTrace,
} from "@takten/debug";
import { utf8ByteLength } from "@takten/ecs";
import {
  Render,
  showsLayer,
  isCanvasTextureHandle,
  isPortraitTextureHandle,
  type FrameDiagnosticHandle,
} from "@takten/render";
import {
  buildReproduction,
  serializeTaktenRepro,
  type ReproV2,
  type ReproObservation,
} from "@takten/report";
import type { Recording } from "@takten/replay";
import type { SceneLaunch } from "@takten/scene/runtime";
import { Effect, FiberSet, Schema, Scope } from "effect";
import type { PlatformApi, PlatformSocket } from "@takten/platform";
import { DEVICE_PROTOCOL, DEVICE_ROUTE } from "./deviceProtocol";
import type { StartOptions } from "./createGameApp";

export function deviceStart(start: StartOptions, platform: PlatformApi): StartOptions {
  return {
    ...start,
    validateBuilder(builder: AnyAppBuilder) {
      start.validateBuilder?.(builder);
      if (!builder.has("debug") && builder.has("render") && builder.has("transform"))
        builder.use(debugPlugin({ platform }));
    },
  };
}

/** Never serialize the World or a game's debug command surface. */
export function captureReproduction(
  recording: Recording,
  launch: SceneLaunch,
  host: string,
  observations: readonly ReproObservation[] = [],
  revision?: string,
) {
  if (recording.firstStep !== 0 || recording.steps.length > limits.steps)
    return { replayUnavailable: "outside replay window" };
  let original: ReproV2["launch"];
  if (launch.kind === "layout") original = launch;
  else {
    const { params, ...definition } = launch;
    original = {
      ...definition,
      ...(params !== undefined && { params: Schema.decodeUnknownSync(Schema.Json)(params) }),
    };
  }
  const bundle = buildReproduction(
    recording,
    {
      launch: original,
      ...(revision && { revision }),
      sceneFile: launch.kind === "layout" ? launch.file : (launch.layout ?? launch.id),
      selection: "original",
      currentStep: recording.steps.length,
      initialScenePatch: { fieldEdits: [], entityOps: [] },
      stepOverrides: [],
      environment: {
        runEnv: { mode: "live-dev", sync: "live-attached" },
        multiplayerMode: "solo",
        platformTarget: host,
        engineVersion: "takten-0.1",
      },
      evidence: { phase: "step", gaps: [] },
      sandbox: { changes: [], observations },
      diagnostics: { fault: null, recentLogs: [], recentNetworkCalls: [], truncated: false },
    },
    { maxBytes: limits.replayBytes },
  );
  if (bundle.truncation.length) return { replayUnavailable: "replay exceeds byte limit" };
  return { replay: serializeTaktenRepro(bundle) };
}

export interface CaptureSource {
  readonly app: App;
  readonly launch: SceneLaunch;
  readonly host: string;
  readonly revision?: string;
  readonly spriteGenerations?: Readonly<Record<string, string>>;
  readonly buildId?: string;
  readonly now: () => number;
  readonly recording: () => Recording;
  readonly observations?: readonly ReproObservation[];
}

/** One read-only claim on each submission. Scope owner calls stop even on disconnect. */
export function startDeviceCapture(
  source: CaptureSource,
  run: string,
  phase: string,
  publish?: (text: string) => void,
) {
  const { app, now, host } = source;
  const timings = app.get(Debug).timings;
  const history = timings.frames;
  const render = app.get(Render);
  const assets = app.tryGet(Assets);
  const first = history.total;
  const started = now();
  const epoch = app.timelineEpoch;
  const { width, height, pixelRatio: dpr } = render.size;
  const quality = String(render.quality);
  const backend = render.diagnosticBackend;
  const rows: DeviceFrame[] = [];
  let bytes = 0;
  let handle: FrameDiagnosticHandle | undefined = render.requestFrameDiagnostic();
  const pending = new Map<
    number,
    { handle: FrameDiagnosticHandle; generation: number; index: number }
  >();
  const net = app.tryGet(Net);
  let correction: DeviceFrame["correction"];
  const corrected = (steps: number, ms: number) => {
    const restored = app.stepIndex - steps;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i]!;
      if (row.step <= restored) break;
      rows[i] = { ...row, corrected: true };
    }
    correction = { steps: steps + (correction?.steps ?? 0), ms: ms + (correction?.ms ?? 0) };
  };
  net?.corrections.add(corrected);
  const stopGpu = render.onGpuTiming((sample) => {
    const waiting = pending.get(sample.frame);
    if (
      !waiting ||
      sample.deviceGeneration !== waiting.generation ||
      sample.unavailable === "pending"
    )
      return;
    const row = rows[waiting.index];
    if (row)
      rows[waiting.index] = { ...row, ...deviceGpu(history, row.frame, row.generation, row.epoch) };
    pending.delete(sample.frame);
  });
  const off = timings.onRecorded((frame) => {
    const report = handle?.consume();
    const row = history.frame3D(frame)!;
    if (report?.gpuUnavailable === "pending" && report.frame !== undefined && handle)
      pending.set(report.frame, { handle, generation: row.deviceGeneration, index: rows.length });
    else handle?.cancel();
    handle = undefined;
    if (
      now() - started > limits.durationMs ||
      row.epoch !== epoch ||
      rows.length >= limits.frames
    ) {
      finish();
      return;
    }
    const missing: string[] = [];
    const diagnostic =
      report?.deviceGeneration === row.deviceGeneration &&
      report.step === row.step &&
      !report.captureError
        ? report
        : undefined;
    if (!diagnostic) missing.push(report?.captureError?.slice(0, 512) || "diagnostic unavailable");
    const stats = diagnostic?.stats ?? render.stats;
    const breaks = diagnostic?.batchBreaks ?? [];
    const passes = diagnostic?.passes ?? [];
    if (breaks.length > limits.details || passes.length > limits.details)
      missing.push("detail limit");
    const splits = breaks.slice(0, limits.details).map((split): DeviceFrame["splits"][number] => {
      const {
        passId,
        drawIndex,
        reason,
        detail,
        entity,
        world,
        material,
        texture,
        view,
        sourceSlots,
        ineligible,
      }: DeviceFrame["splits"][number] = split;
      const asset =
        texture && !isCanvasTextureHandle(texture) && !isPortraitTextureHandle(texture)
          ? assets?.nameOf(texture)
          : undefined;
      return {
        passId,
        drawIndex,
        reason,
        detail,
        entity,
        world,
        material,
        texture,
        asset,
        view,
        sourceSlots,
        ineligible,
      };
    });
    const passCosts = passes
      .slice(0, limits.details)
      .map(({ id, cpuMs, draws, material }) => ({ id, cpuMs, draws, material }));
    const uploads = [
      ...(stats.textureUploads ?? []),
      ...row.resources.views.flatMap(
        (view) =>
          view.batches
            ?.filter((batch) => batch.uploadedBytes > 0)
            .map((batch) => ({
              owner: batch.key,
              bytes: batch.uploadedBytes,
              id: view.view.entity,
            })) ?? [],
      ),
    ].slice(0, limits.details);
    if (stats.uploadBytes > uploads.reduce((sum, entry) => sum + entry.bytes, 0))
      missing.push("unattributed upload bytes");
    const sprites: NonNullable<DeviceFrame["sprites"]>[number][] = [];
    const supports: typeof sprites = [];
    const main = render.views.find((view) => view.kind === "2d");
    if (source.spriteGenerations && assets && row.presents)
      render.visitDrawnSprites?.(({ entity, world, texture, matrix, anchor, trim, layer }) => {
        if (isCanvasTextureHandle(texture) || isPortraitTextureHandle(texture)) return true;
        const path = assets.nameOf(texture);
        if (!path || path.length > 512) return true;
        const baked = path.startsWith("sprites/");
        if (!baked && supports.length === limits.details) return true;
        if (sprites.length === limits.details) {
          missing.push("sprite detail limit");
          return false;
        }
        const camera =
          main && showsLayer(main, layer) && render.layers.defs[layer]?.space !== "screen"
            ? main
            : undefined;
        (baked ? sprites : supports).push({
          entity,
          world,
          texture: path,
          matrix,
          anchor,
          ...(trim && { trim }),
          ...(camera && { camera: { ...camera.matrix }, view: camera.camera }),
        });
        return true;
      });
    if (sprites.length) sprites.push(...supports.slice(0, limits.details - sprites.length));
    const sample: DeviceFrame = {
      ...(sprites.length && { sprites }),
      frame,
      generation: row.deviceGeneration,
      epoch,
      step: row.step,
      steps: row.stepCount,
      phase,
      timestampMs: row.timestampMs,
      intervalMs: row.intervalMs,
      cpuMs: row.cpuMs,
      simulationMs: row.simulationMs,
      systems: history.costsAt(history.length - 1),
      ...(row.gpuUnavailable !== "pending" &&
        deviceGpu(history, row.frame, row.deviceGeneration, epoch)),
      correction,
      heapBytes: row.heapBytes,
      residentBytes: assets?.retainedBytes(),
      uploadBytes: stats.uploadBytes,
      textureBytes: stats.textureBytes,
      targetBytes: stats.targetBytes,
      draws: stats.draws,
      visible: stats.drawn,
      programs: stats.programsCompiled,
      passes: stats.passes,
      presents: row.presents,
      breakCount: breaks.length,
      passCosts,
      splits,
      uploads,
      missing,
    };
    bytes += utf8ByteLength(JSON.stringify(sample));
    if (bytes > limits.bytes) {
      finish();
      return;
    }
    rows.push(sample);
    correction = undefined;
    if (rows.length === limits.frames) {
      off();
      clearTimeout(timer);
      timer = setTimeout(finish, Math.max(0, Math.min(250, limits.durationMs - (now() - started))));
      return;
    }
    handle = render.requestFrameDiagnostic();
  });
  let stopped: string | undefined;
  const offSeek = app.onTimelineSeek(() => {
    if (app.timelineEpoch !== epoch) finish();
  });
  let timer = setTimeout(finish, limits.durationMs);
  function finish(): string {
    if (stopped !== undefined) return stopped;
    clearTimeout(timer);
    off();
    offSeek();
    stopGpu();
    net?.corrections.delete(corrected);
    handle?.cancel();
    for (const query of pending.values()) query.handle.cancel();
    pending.clear();
    const elapsedMs = Math.min(limits.durationMs, now() - started);
    const through = Math.min(first + limits.frames - 1, history.total - 1);
    const frames = rows.map((row) =>
      row.gpuMs !== undefined || row.gpuUnavailable
        ? row
        : { ...row, ...deviceGpu(history, row.frame, row.generation, row.epoch) },
    );
    const recording = source.recording();
    const { codeHash, contentHash, layoutHash, seed } = recording;
    let replay: Pick<DeviceTrace, "replay" | "replayUnavailable">;
    if (app.timelineEpoch !== epoch) replay = { replayUnavailable: "timeline changed" };
    else {
      try {
        replay = captureReproduction(
          recording,
          source.launch,
          host,
          source.observations,
          source.revision,
        );
      } catch (error) {
        replay = {
          replayUnavailable:
            (error instanceof Error ? error.message : String(error)).slice(0, 512) ||
            "replay export failed",
        };
      }
    }
    stopped = encodeDeviceTrace({
      version: 1,
      run,
      revision: source.revision,
      ...(source.spriteGenerations && { spriteGenerations: source.spriteGenerations }),
      buildId: source.buildId,
      host,
      backend,
      quality,
      width,
      height,
      dpr,
      codeHash,
      contentHash,
      layoutHash,
      seed,
      first,
      through,
      elapsedMs,
      entries: history.entries,
      frames,
      ...replay,
    });
    publish?.(stopped);
    return stopped;
  }
  return {
    stop: finish,
    phase: (next: string) => {
      phase = next;
    },
  };
}

/** The relay owns the run id. Retain completed rows for offline export after a broken connection. */
export function pairDevice(
  source: CaptureSource,
  socket: PlatformSocket,
  save: (text: string) => void,
  closed: () => void,
) {
  let capture: ReturnType<typeof startDeviceCapture> | undefined;
  let connected = true;
  const detach = () => {
    if (!connected) return;
    connected = false;
    closed();
    unsubscribe();
    capture?.stop();
    if (socket.state !== "closed") socket.close();
  };
  const unsubscribe = socket.onEvent((event) => {
    if (event.type === "close") {
      detach();
      return;
    }
    if (event.type !== "message") return;
    const command = event.data;
    if (command === "stop" && capture) {
      capture.stop();
      return;
    }
    if (capture || typeof command !== "string" || !/^attach [a-f0-9-]{36}$/.test(command)) {
      detach();
      return;
    }
    capture = startDeviceCapture(source, command.slice(7), "gameplay", (text) => {
      save(text);
      if (!connected || socket.state !== "open") return;
      try {
        socket.send(text);
      } catch (error) {
        detach();
        logger("dev").warn("Device frame transfer failed. The capture is available offline.", {
          error,
        });
      }
    });
  });
  return detach;
}

export const exposeDeviceCapture = Effect.fn("Dev.deviceCapture")(function* (
  source: CaptureSource,
  platform: PlatformApi,
) {
  let last: string | undefined;
  let active:
    | ({ kind: "local" } & ReturnType<typeof startDeviceCapture>)
    | { kind: "paired"; stop: () => void }
    | undefined;
  let sequence = 0;
  const save = (text: string) => {
    last = text;
    if (active?.kind === "local") active = undefined;
  };
  const attach = (phase = "gameplay") => {
    if (active) throw new Error("[trace] already attached");
    if (!phase || phase.length > 128) throw new Error("[trace] invalid phase");
    const run =
      globalThis.crypto?.randomUUID?.() ?? [platform.name, source.now(), ++sequence].join("-");
    last = undefined;
    active = { kind: "local", ...startDeviceCapture(source, run, phase, save) };
  };
  const stop = () => {
    const current = active;
    active = undefined;
    current?.stop();
    return last;
  };
  const run = yield* FiberSet.makeRuntimePromise();
  const scope = yield* Effect.scope;
  const connect = (origin: string, token: string) => {
    const controller = new AbortController();
    const connecting = { kind: "paired" as const, stop: () => controller.abort() };
    active = connecting;
    return run(
      Effect.gen(function* () {
        const socket = yield* platform
          .connectSocket(origin + DEVICE_ROUTE + "/device", {
            protocols: [DEVICE_PROTOCOL, "token." + token],
          })
          .pipe(Scope.provide(scope));
        if (controller.signal.aborted) {
          socket.close();
          return;
        }
        const paired = {
          kind: "paired" as const,
          stop: pairDevice(source, socket, save, () => {
            if (active === paired) active = undefined;
          }),
        };
        active = paired;
      }),
    ).finally(() => {
      if (active === connecting) active = undefined;
    });
  };
  const controls = {
    attach,
    stop,
    export: () => last,
    /** Export longer runs without keeping a continuous stream of frame diagnostics. */
    reproduction() {
      const result = captureReproduction(
        source.recording(),
        source.launch,
        source.host,
        source.observations,
        source.revision,
      );
      if (!result.replay) throw Error(result.replayUnavailable);
      return result.replay;
    },
    phase(name: string) {
      if (active?.kind !== "local" || !name || name.length > 128)
        throw Error("[trace] expected a local capture and phase");
      active.phase(name);
    },
    pair(origin: string, token: string) {
      if (active) throw new Error("[trace] already attached");
      if (!/^wss?:\/\/[a-zA-Z0-9.[\]:-]+$/.test(origin) || !/^[a-zA-Z0-9_-]{32,128}$/.test(token))
        throw new Error("[trace] invalid pairing");
      last = undefined;
      return connect(origin, token);
    },
  };
  Object.assign(globalThis, { engineDevice: controls });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      stop();
      Reflect.deleteProperty(globalThis, "engineDevice");
    }),
  );
});
