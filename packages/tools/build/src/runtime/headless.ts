import { Assets } from "@takten/assets";
import type { App, AppOptions, Plugin } from "@takten/core";
import { NavigationMesh } from "@takten/navigation";
import { formatSyncFault, syncTest, type SyncTestOptions } from "@takten/net/synctest";
import { createSandboxFileStore, Platform, wrapPlatformWithSandbox } from "@takten/platform";
import { createRecorder, recordingToBytes, replayPlugin } from "@takten/replay";
import type { ReplaySource } from "@takten/report";
import type { InspectionRequest, PlaybackResult } from "./inspectionQuery";
import { inspectReplay } from "./inspectReplay";
import { savesPlugin } from "@takten/save";
import type { ComponentRegistry } from "@takten/scene";
import { createReproServices } from "./reproServices";
import { verifyReproduction } from "./reproduction";
import { prepareScene, requestScene, type SceneLaunch } from "@takten/scene/runtime";
import { Effect, type Scope } from "effect";

import {
  createGameApp,
  resolveGameLaunch,
  type GameModule,
  type StartOptions,
} from "./createGameApp";
import { withLaunch, type RunHashes } from "./runHashes";
import { observeLanding, type LandingAttempt, type LandingTrace } from "./landing";

export type ReadFile = (path: string) => Promise<Uint8Array<ArrayBuffer>>;

export interface RunResult {
  readonly steps: number;
  readonly hash: number;
  readonly initialHash: number;
  readonly launch: SceneLaunch;
}

export interface HeadlessGame {
  landing(
    options: LandingAttempt & { readonly readFile: ReadFile; readonly signal: AbortSignal },
  ): Promise<LandingTrace>;
  run(options: {
    readonly steps: number;
    readonly options: AppOptions;
    readonly readFile: ReadFile;
    readonly record: boolean;
  }): Promise<RunResult & { recording?: Uint8Array }>;
  /** Runs every step again after going back `depth` steps. `fault` names the first one that then differs. */
  syncTest(options: {
    readonly steps: number;
    readonly depth: number;
    readonly options: AppOptions;
    readonly readFile: ReadFile;
  }): Promise<RunResult & { fault?: string }>;
  /**
   * Stops at the first step that differs from the recording. For a problem report, the error must recur.
   */
  replay(options: {
    readonly parsed: ReplaySource;
    readonly readFile: ReadFile;
    readonly inspection?: InspectionRequest;
    readonly signal?: AbortSignal;
  }): Promise<PlaybackResult>;
  /** What `NavigationMesh.saveBaked` gives for each scene after its first step. */
  bakeNavigation(options: {
    readonly scenes: readonly string[];
    readonly readFile: ReadFile;
  }): Promise<string[]>;
}

export function headlessGame(
  game: GameModule,
  start: StartOptions,
  hashes: RunHashes,
  inputModule?: { readonly default?: unknown },
  subpackages: readonly string[] = [],
  registry?: ComponentRegistry,
) {
  const launch = resolveGameLaunch(game, start);
  hashes = withLaunch(hashes, launch);
  const open = (app: AppOptions, plugins: readonly Plugin[]) =>
    createGameApp(
      game,
      {
        ...start,
        app,
        plugins,
        loadAllScenes: true,
      },
      launch,
    );
  return {
    landing: (attempt: LandingAttempt) =>
      Effect.gen(function* () {
        const recorder = createRecorder({ inputs: game.inputs, ...hashes });
        const { app } = yield* open({ seed: attempt.seed }, [recorder.plugin]);
        const trace = yield* observeLanding(app, attempt);
        const recording = recorder.recording();
        const stepHashes = [recording.initialHash, ...recording.steps.map((step) => step.hash)].map(
          (hash) => hash.toString(16).padStart(8, "0"),
        );
        return {
          ...trace,
          hashes: stepHashes,
          hash: stepHashes[app.stepIndex]!,
          recording: recordingToBytes(recording),
        };
      }),
    run: ({
      steps,
      options,
      record,
    }: {
      readonly steps: number;
      readonly options: AppOptions;
      readonly record: boolean;
    }): Effect.Effect<RunResult & { recording?: Uint8Array }, unknown, Scope.Scope | Platform> =>
      Effect.gen(function* () {
        const recorder = record ? createRecorder({ inputs: game.inputs, ...hashes }) : undefined;
        const { app } = yield* open(options, recorder ? [recorder.plugin] : []);
        const initialHash = app.world.stateHash();
        app.stepN(steps);
        const result = { steps: app.stepIndex, hash: app.world.stateHash(), initialHash, launch };
        return recorder ? { ...result, recording: recordingToBytes(recorder.recording()) } : result;
      }),
    syncTest: ({
      steps,
      depth,
      options,
    }: {
      readonly steps: number;
      readonly depth: number;
      readonly options: AppOptions;
    }): Effect.Effect<RunResult & { fault?: string }, unknown, Scope.Scope | Platform> =>
      Effect.gen(function* () {
        const { app } = yield* open({ ...options, rollback: true }, []);
        let input: SyncTestOptions["input"];
        if (inputModule) {
          const callback = inputModule.default;
          if (typeof callback !== "function") {
            return yield* Effect.fail(
              new Error(
                "[run] --input-script must default-export a synchronous (app, step) => void function",
              ),
            );
          }
          if (app.stepHookEnabled("input.sample")) app.setStepHookEnabled("input.sample", false);
          input = (app, step) => {
            if (callback(app, step) !== undefined) {
              throw new Error(
                `[run] --input-script must return undefined synchronously (step ${step})`,
              );
            }
          };
        }
        const initialHash = app.world.stateHash();
        const fault = syncTest(app, { steps, depth, ...(input && { input }) });
        const result = { steps: app.stepIndex, hash: app.world.stateHash(), initialHash, launch };
        return fault ? { ...result, fault: formatSyncFault(fault) } : result;
      }),
    replay: ({
      parsed,
      inspection,
    }: {
      readonly parsed: ReplaySource;
      readonly inspection?: InspectionRequest;
    }): Effect.Effect<PlaybackResult, unknown, Scope.Scope | Platform> =>
      Effect.gen(function* () {
        if (subpackages.length > 0) {
          const platform = yield* Platform;
          for (const name of subpackages) {
            if (!game.startupSubpackages?.includes(name)) yield* platform.loadSubpackage(name);
          }
        }
        const bundle = parsed.kind === "repro" ? parsed.bundle : undefined;
        const { seed, stepRate } = parsed.recording;
        let active: App | undefined;
        const services = createReproServices(bundle, () => active?.stepIndex ?? 0);
        const sandbox = wrapPlatformWithSandbox(yield* Platform, {
          ...services,
          fileStore: createSandboxFileStore(),
        });
        const { app } = yield* open(
          { seed, stepRate, ...(bundle && { defaultPlugins: [savesPlugin({ sandbox: true })] }) },
          [replayPlugin],
        ).pipe(Effect.provideService(Platform, sandbox.platform));
        active = app;
        app.sandbox.register(sandbox.storage);
        app.sandbox.register(services.participant);
        const options = {
          launch,
          storage: sandbox.storage,
          serviceGap: services.gap,
          ...(registry && { registry }),
          ...(game.resolveAsset && { resolveAsset: game.resolveAsset(app) }),
        };
        if (inspection) {
          return yield* inspectReplay(
            app,
            game,
            parsed,
            hashes,
            options,
            inspection,
            sandbox.platform.name,
            start,
          );
        }
        return verifyReproduction(app, game, parsed, hashes, options);
      }),
    bakeNavigation: ({
      scenes,
    }: {
      readonly scenes: readonly string[];
    }): Effect.Effect<string[], unknown, Scope.Scope | Platform> =>
      Effect.gen(function* () {
        const { app } = yield* open({}, []);
        const mesh = app.get(NavigationMesh);
        const texts: string[] = [];
        for (const scene of scenes) {
          if (app.tryGet(Assets)) yield* prepareScene(app, scene);
          requestScene(app.world, scene);
          app.step();
          texts.push(mesh.saveBaked());
        }
        return texts;
      }),
  };
}
