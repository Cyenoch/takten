import { recordingFromBytes, ReplayError } from "@takten/replay";
import { isReport, reportFromBytes } from "@takten/report";
import { importCode, validateProjectPath, type Project, type ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { looseAssets, type AssetsServiceShape } from "./assets";
import { bundleLoose, type Bundle } from "./bundle";
import { hashCode } from "./codeHash";
import type { HeadlessGame, ReadFile } from "./runtime/headless";
import { askedScene } from "./runtime/runHashes";
import { resolveBuildServices, type BuildServices } from "./services";
import { hasWebPlatformOverrides, replayWeb, reproPlatformTarget } from "./webReplay";

export interface HeadlessRun {
  readonly steps: number;
  /** `world.stateHash()` after the last step. */
  readonly hash: number;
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
  { wasm }: Pick<Bundle, "wasm">,
  compiled?: ReadonlyMap<string, string>,
): ReadFile {
  return async (path) => {
    const wasmFile = wasm.get(path);
    if (wasmFile !== undefined) return Bun.file(wasmFile).bytes();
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
  scene?: string,
  inputScript?: string,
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
      try: () => hashCode(project, new Map(), documents.modules),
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
    const run = { hashes, scene, inputScript: script?.absPath };
    const bundle = yield* Effect.tryPromise({
      try: () =>
        bundleLoose(project, "headless", assets, run, code.files, samePath, documents.modules),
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

export interface StartFrom {
  readonly seed?: number | undefined;
  /** To begin to play in, see `GameStart`. Default: like a player, in `startScene` of `takten.json`. */
  readonly scene?: string | undefined;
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
): Effect.Effect<{ readonly diverged: boolean; readonly summary: string }, unknown> {
  return Effect.gen(function* () {
    const { contentHash } = yield* Effect.try({
      try: () => (isReport(bytes) ? reportFromBytes(bytes).recording : recordingFromBytes(bytes)),
      catch: (cause) => cause,
    });
    const scene = options.scene ?? askedScene(contentHash);
    const { project: projectService } = yield* resolveBuildServices(host);
    const project = yield* projectService.current;
    const target = reproPlatformTarget(bytes);
    const webOverrides = hasWebPlatformOverrides(project);
    if (webOverrides && (target === "web-editor" || target === "web")) {
      return yield* replayWeb(host, bytes, scene);
    }
    const { game, readFile } = yield* load(host, scene);
    const replayEffect = Effect.tryPromise({
      try: () => game.replay({ bytes, readFile }),
      catch: (cause) => cause,
    });
    const outcome = yield* Effect.result(replayEffect);
    if (outcome._tag === "Success") return outcome.success;
    const error = outcome.failure;
    const isLayoutMismatch =
      (error instanceof ReplayError && error.code === "LAYOUT_MISMATCH") ||
      (error instanceof Error && error.message.includes("[replay:LAYOUT_MISMATCH]"));
    if (isLayoutMismatch && (webOverrides || target === "web-editor" || target === "web")) {
      return yield* replayWeb(host, bytes, scene);
    }
    return yield* Effect.fail(error);
  });
}
