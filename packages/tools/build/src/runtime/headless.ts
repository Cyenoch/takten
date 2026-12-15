import { Assets } from "@takten/assets";
import type { App, AppOptions, Plugin } from "@takten/core";
import { NavigationMesh } from "@takten/navigation";
import { formatSyncFault, syncTest, type SyncTestOptions } from "@takten/net/synctest";
import { Platform } from "@takten/platform";
import {
  createRecorder,
  formatDivergence,
  recordingFromBytes,
  recordingToBytes,
  ReplayPlayer,
  replayPlugin,
  type Recording,
} from "@takten/replay";
import { describeReport, isReport, replayReport, reportFromBytes } from "@takten/report";
import { prepareScene, requestScene } from "@takten/scene/runtime";
import { Effect, type Scope } from "effect";

import { createGameApp, type GameModule, type StartOptions } from "./createGameApp";
import type { RunHashes } from "./runHashes";

export type ReadFile = (path: string) => Promise<Uint8Array<ArrayBuffer>>;

export interface HeadlessGame {
  run(options: {
    readonly steps: number;
    readonly options: AppOptions;
    readonly readFile: ReadFile;
    readonly record: boolean;
  }): Promise<{ steps: number; hash: number; recording?: Uint8Array }>;
  /** Runs every step again after going back `depth` steps. `fault` names the first one that then differs. */
  syncTest(options: {
    readonly steps: number;
    readonly depth: number;
    readonly options: AppOptions;
    readonly readFile: ReadFile;
  }): Promise<{ steps: number; hash: number; fault?: string }>;
  /**
   * Stops at the first step that does not end as recorded. `bytes` can also be a problem report, whose error then has
   * to come back.
   */
  replay(options: {
    readonly bytes: Uint8Array;
    readonly readFile: ReadFile;
  }): Promise<{ diverged: boolean; summary: string }>;
  /** What `NavigationMesh.saveBaked` gives for each scene after its first step. */
  bakeNavigation(options: {
    readonly scenes: readonly string[];
    readonly readFile: ReadFile;
  }): Promise<string[]>;
}

/** Runs a parsed recording or problem report against an already constructed replay App. */
export function executeReplay(
  app: App,
  game: GameModule,
  parsed:
    | { readonly kind: "report"; readonly report: ReturnType<typeof reportFromBytes> }
    | { readonly kind: "recording"; readonly recording: Recording },
  hashes: RunHashes,
): { readonly diverged: boolean; readonly summary: string } {
  // Without input there is no plugin that samples it.
  const inputHooks = game.inputs.length === 0 ? { inputHooks: [] } : {};
  if (parsed.kind === "report") {
    const { report } = parsed;
    const { error, divergence } = replayReport(app, report, {
      inputs: game.inputs,
      ...inputHooks,
    });
    const outcome =
      divergence ??
      (error !== undefined
        ? `the error came back: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`
        : `no error in ${app.stepIndex} steps`);
    const diverged = divergence !== undefined || (report.error !== null && error === undefined);
    return { diverged, summary: `${describeReport(report)}\n\n${outcome}` };
  }
  const player = new ReplayPlayer(app, parsed.recording, {
    inputs: game.inputs,
    ...hashes,
    ...inputHooks,
  });
  const diverged = player.run({ stopAtDivergence: true }) !== null;
  return { diverged, summary: formatDivergence(player) };
}

export function headlessGame(
  game: GameModule,
  start: StartOptions,
  hashes: RunHashes,
  inputModule?: { readonly default?: unknown },
  subpackages: readonly string[] = [],
) {
  const open = (app: AppOptions, plugins: readonly Plugin[]) =>
    createGameApp(game, {
      ...start,
      app,
      plugins,
      loadAllScenes: true,
    });
  return {
    run: ({
      steps,
      options,
      record,
    }: {
      readonly steps: number;
      readonly options: AppOptions;
      readonly record: boolean;
    }): Effect.Effect<
      { steps: number; hash: number; recording?: Uint8Array },
      unknown,
      Scope.Scope | Platform
    > =>
      Effect.gen(function* () {
        const recorder = record ? createRecorder({ inputs: game.inputs, ...hashes }) : undefined;
        const { app } = yield* open(options, recorder ? [recorder.plugin] : []);
        app.stepN(steps);
        const result = { steps: app.stepIndex, hash: app.world.stateHash() };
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
    }): Effect.Effect<
      { steps: number; hash: number; fault?: string },
      unknown,
      Scope.Scope | Platform
    > =>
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
          if (game.inputs.length > 0) app.setStepHookEnabled("input.sample", false);
          input = (app, step) => {
            if (callback(app, step) !== undefined) {
              throw new Error(
                `[run] --input-script must return undefined synchronously (step ${step})`,
              );
            }
          };
        }
        const fault = syncTest(app, { steps, depth, ...(input && { input }) });
        const result = { steps: app.stepIndex, hash: app.world.stateHash() };
        return fault ? { ...result, fault: formatSyncFault(fault) } : result;
      }),
    replay: ({
      bytes,
    }: {
      readonly bytes: Uint8Array;
    }): Effect.Effect<{ diverged: boolean; summary: string }, unknown, Scope.Scope | Platform> =>
      Effect.gen(function* () {
        if (subpackages.length > 0) {
          const platform = yield* Platform;
          for (const name of subpackages) {
            yield* platform.loadSubpackage(name);
          }
        }
        const report = isReport(bytes) ? reportFromBytes(bytes) : undefined;
        const recording = report ? report.recording : recordingFromBytes(bytes);
        const { seed, stepRate } = recording;
        const { app } = yield* open({ seed, stepRate }, [replayPlugin]);
        return executeReplay(
          app,
          game,
          report ? { kind: "report", report } : { kind: "recording", recording },
          hashes,
        );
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
