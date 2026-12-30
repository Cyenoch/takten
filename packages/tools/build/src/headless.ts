import type { SceneSelection } from "@takten/scene/runtime";
import { replayFailure } from "./runtime/reproduction";
import { editorAuthoringSource } from "./authoring";
import { hasReproEdits, readReplaySource, type ReplayResult } from "@takten/report";
import type { InspectionRequest, PlaybackResult } from "./runtime/inspectionQuery";
import { importCode, validateProjectPath, type Project, type ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { looseAssets, type AssetsServiceShape } from "./assets";
import { bundleLoose, gameEntry, type Bundle } from "./bundle";
import { codeForRun, hasWebPlatformOverrides } from "./codeHash";
import type { HeadlessGame, ReadFile, RunResult } from "./runtime/headless";
import type { LandingAttempt } from "./runtime/landing";
import { askedTarget, reproScene } from "./runtime/runHashes";
import { resolveBuildServices, type BuildServices } from "./services";
import { replayWeb } from "./webReplay";

export interface HeadlessRun extends RunResult {
  /** For `replayHeadless`, if `record` was set. */
  readonly recording?: Uint8Array;
}

/** Reads what a bundle for Bun loads by path: its WASM files, optional batch-compiled payloads, assets and plugin files. */
export function looseFiles(
  {
    assets,
    generated,
  }: {
    readonly assets: AssetsServiceShape;
    readonly generated?: ReadonlyMap<string, string>;
  },
  project: Project,
  { wasm, read }: Pick<Bundle, "wasm" | "read">,
  compiled?: ReadonlyMap<string, string>,
): ReadFile {
  // A replay can outlive the bundle. Retain only the binaries it can load.
  const modules = new Map([...wasm].map(([key, file]) => [key, read.get(file)!]));
  return async (path) => {
    const bytes = modules.get(path);
    if (bytes !== undefined) return new Uint8Array(bytes);
    const batchText = compiled?.get(path);
    if (batchText !== undefined) return new TextEncoder().encode(batchText);
    const content = await assets.read(project, path);
    if (content) return content.bytes();
    const text = generated?.get(path);
    if (text !== undefined) return new TextEncoder().encode(text);
    throw new Error(`[assets] there is no ${path}`);
  };
}

/** The open project as it is on disk now, in this process. */
function load(
  host: ToolHost | BuildServices,
  scene?: SceneSelection,
  inputScript?: string,
  replayAuthoring?: string,
  modelLayers = false,
): Effect.Effect<{ readonly game: HeadlessGame; readonly readFile: ReadFile }, unknown> {
  return Effect.gen(function* () {
    const {
      project: projectService,
      assets: assetsService,
      build,
    } = yield* resolveBuildServices(host);
    const project = yield* projectService.current;
    const documents = yield* build.generate();
    const samePath = (path: string) => path;
    const assets = build.files.publish(looseAssets(project, samePath), samePath);
    const code = yield* Effect.tryPromise({
      try: () => codeForRun(project, documents, "headless"),
      catch: (cause) => cause,
    });
    const hashes = {
      contentHash: documents.contentHashFrom(project.config.startScene, scene),
      codeHash: code.hash,
    };
    const script =
      inputScript === undefined
        ? undefined
        : yield* validateProjectPath(project.root, inputScript, "read");
    const run = {
      hashes,
      scene,
      replayAuthoring,
      inputScript: script?.absPath,
      geometry3D: documents.geometry3D,
      navigationInspection: !!documents.navigation3D,
      modelLayers,
    };
    const bundle = yield* Effect.tryPromise({
      try: () =>
        bundleLoose(
          project,
          "headless",
          assets,
          samePath,
          (published) => gameEntry(project, "headless", published, run),
          { files: code.files, modules: code.modules },
        ),
      catch: (cause) => cause,
    });
    const generated = yield* build.files.contents({
      project,
      target: "dev",
      modules: bundle.modules,
    });
    const game = yield* Effect.tryPromise({
      try: () => importCode<HeadlessGame>(bundle.entry),
      catch: (cause) => cause,
    });
    return {
      game,
      readFile: looseFiles(
        { assets: assetsService, generated },
        project,
        bundle,
        documents.compiled,
      ),
    };
  });
}

/** Keep the snapshot alive until the interrupted bundle's App finalizers finish. */
function runBundle<A>(start: (signal: AbortSignal) => Promise<A>) {
  return Effect.callback<A, unknown>((resume, signal) => {
    const done = start(signal).then(
      (value) => resume(Effect.succeed(value)),
      (cause) => resume(Effect.fail(cause)),
    );
    return Effect.promise(() => done);
  });
}

/** Reuse the captured bundle, with fresh platform, input bindings and world for each attempt. */
export const openLandingSearch = Effect.fn("Build.openLandingSearch")(function* (host: ToolHost) {
  const { game, readFile } = yield* load(host);
  return (attempt: LandingAttempt) =>
    runBundle(async (signal) => {
      const trace = await game.landing({ ...attempt, readFile, signal });
      signal.throwIfAborted();
      const parsed = readReplaySource(trace.recording);
      const replay = await game.replay({ parsed, readFile, signal });
      return { ...trace, replay };
    });
});

export interface StartFrom {
  readonly seed?: number | undefined;
  /** To begin to play in, see `GameStart`. Default: like a player, in `startScene` of `takten.json`. */
  readonly scene?: SceneSelection | undefined;
}

/** The navigation meshes of scenes as they start, for `NavigationMesh.loadBaked`. */
export function bakeNavigationHeadless(
  host: ToolHost | BuildServices,
  scenes: readonly string[],
): Effect.Effect<string[], unknown> {
  return Effect.gen(function* () {
    const { game, readFile } = yield* load(host);
    return yield* Effect.tryPromise({
      try: () => game.bakeNavigation({ scenes, readFile }),
      catch: (cause) => cause,
    });
  });
}

/** Runs the open project without a screen for exactly `steps` simulation steps. */
export function runHeadless(
  host: ToolHost | BuildServices,
  options: StartFrom & { readonly steps: number; readonly record?: boolean },
): Effect.Effect<HeadlessRun, unknown> {
  return Effect.gen(function* () {
    const { steps, seed, scene, record = false } = options;
    const { game, readFile } = yield* load(host, scene);
    return yield* Effect.tryPromise({
      try: () => game.run({ steps, options: seed === undefined ? {} : { seed }, readFile, record }),
      catch: (cause) => cause,
    });
  });
}

/**
 * Looks for state that a rollback does not undo: runs the open project and, after every step, its last `depth` steps
 * again. `fault` says what differs first.
 */
export function syncTestHeadless(
  host: ToolHost | BuildServices,
  options: StartFrom & {
    readonly steps: number;
    readonly depth: number;
    readonly inputScript?: string | undefined;
  },
): Effect.Effect<HeadlessRun & { readonly fault?: string }, unknown> {
  return Effect.gen(function* () {
    const { steps, depth, seed, scene, inputScript } = options;
    const { game, readFile } = yield* load(host, scene, inputScript);
    return yield* Effect.tryPromise({
      try: () =>
        game.syncTest({
          steps,
          depth,
          options: seed === undefined ? {} : { seed },
          readFile,
        }),
      catch: (cause) => cause,
    });
  });
}

/**
 * Plays a recording with the open project and compares the state after every step. With a problem report,
 * `diverged` also means that its error did not come back.
 */
export function replayHeadless(
  host: ToolHost | BuildServices,
  bytes: Uint8Array,
  options: Pick<StartFrom, "scene"> = {},
): Effect.Effect<ReplayResult, unknown> {
  return openReplay(host, bytes, options).pipe(
    Effect.flatMap(({ play }) => play()),
    Effect.catch((error) => Effect.succeed(replayFailure(error))),
  );
}

/** Bind one decoded artifact to a frozen build. Each call still creates a fresh, scoped App. */
export const openReplay = Effect.fn("Build.openReplay")(function* (
  host: ToolHost | BuildServices,
  bytes: Uint8Array,
  options: Pick<StartFrom, "scene"> = {},
) {
  const parsed = yield* Effect.try({
    try: () => readReplaySource(bytes),
    catch: (cause) => cause,
  });
  const bundle = parsed.kind === "repro" ? parsed.bundle : undefined;
  const scene =
    options.scene ?? (bundle ? reproScene(bundle) : askedTarget(parsed.recording.contentHash));
  const { project: projectService } = yield* resolveBuildServices(host);
  const project = yield* projectService.current;
  const target = bundle?.environment.platformTarget;
  const web = target === "web-editor" || target === "web";
  const authoring = bundle && hasReproEdits(bundle) ? editorAuthoringSource(project) : undefined;
  const webOverrides = hasWebPlatformOverrides(project);
  const loaded = yield* Effect.cached(load(host, scene, undefined, authoring));
  const withModelLayers = yield* Effect.cached(load(host, scene, undefined, authoring, true));
  const play = (inspection?: InspectionRequest): Effect.Effect<PlaybackResult, unknown> =>
    Effect.gen(function* () {
      if (target && !web && target !== "headless")
        return replayFailure(
          `[replay:SETUP_MISMATCH] platformTarget ${target} requires a matching playback host`,
        );
      if (webOverrides && web) return yield* replayWeb(host, bytes, scene, authoring, inspection);
      const { game, readFile } = yield* inspection?.query.op === "motion.layers"
        ? withModelLayers
        : loaded;
      const result = yield* runBundle((signal) =>
        game.replay({ parsed, readFile, signal, ...(inspection && { inspection }) }),
      );
      if (result.field === "layoutHash" && (web || (!target && webOverrides)))
        return yield* replayWeb(host, bytes, scene, authoring, inspection);
      return result;
    }).pipe(Effect.catch((error) => Effect.succeed(replayFailure(error))));
  return { parsed, play };
});
