import type { SceneSelection } from "@takten/scene/runtime";
import type { Problem, ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { looseAssets, toUrl } from "./assets";
import { assertEngineCurrent } from "./authoring";
import { bundleCodeEntries, bundleLoose, gameEntry } from "./bundle";
import { hashCode } from "./codeHash";
import { withFiles } from "./generatedFiles";
import { buildDevUiHmrPlan, prepareHotDevEntries, type DevUiHmrPlan } from "./hmrUi";
import { devRenderer } from "./renderChoice";
import { resolveBuildServices, type BuildServices } from "./services";
import { startScreenAssetInputs } from "./startScreen";
import { buildDevSystemHmrPlan, mergeDevHmrSharedDeps, type DevSystemHmrPlan } from "./systemHmr";
import { bundleStart, webPage, withUrls } from "./web";

export interface DevBuild {
  readonly html: string;
  /** What the page loads from `code/`, by name. */
  readonly code: ReadonlyMap<string, Blob>;
  /** Absolute paths of the source files in it. */
  readonly modules: readonly string[];
  /** All bundle inputs, including the loading screen and tree-shaken imports. */
  readonly inputs: readonly string[];
  /** Incremental UI HMR plan when the game mounts `@takten/ui`. */
  readonly hmr?: DevUiHmrPlan;
  /** Incremental simulation system HMR plan when isolated system modules exist. */
  readonly systemHmr?: DevSystemHmrPlan;
  /** Build diagnostics/warnings emitted while bundling the dev page. */
  readonly warnings: readonly Problem[];
}

export interface DevBuildOptions {
  /** Prepare shared UI/signal chunks for incremental ESM UI hot-swaps. */
  readonly hotUi?: boolean;
  /** Prepare shared ECS/Core chunks for incremental simulation system hot-swaps. */
  readonly hotSystems?: boolean;
}

/** A page with the open project as it is on disk now. It loads `code/*`, and `assets/*` as the project has them. */
export function buildDevPage(
  host: ToolHost | BuildServices,
  head: string,
  /** See `LooseRun`. */
  scene?: SceneSelection,
  options: DevBuildOptions = {},
): Effect.Effect<DevBuild, unknown> {
  return Effect.gen(function* () {
    const {
      project: projectService,
      build,
      assets: assetsService,
    } = yield* resolveBuildServices(host);
    const project = yield* projectService.current;
    const { contentHashFrom, modules: batchModules } = yield* build.generate();
    const assets = build.files.publish(
      looseAssets(project, (path) => `assets/${path}`),
      (path) => `code/${path}`,
    );
    const code = yield* Effect.tryPromise({
      try: () => hashCode(project, new Map(), batchModules),
      catch: (cause) => cause,
    });
    const renderer = yield* Effect.tryPromise({
      try: (signal) => devRenderer(project, assetsService, code.files, batchModules, signal),
      catch: (cause) => cause,
    });
    const hashes = {
      contentHash: contentHashFrom(project.config.startScene, scene),
      codeHash: code.hash,
    };
    const baseBundle = yield* Effect.tryPromise({
      try: () =>
        bundleLoose(
          project,
          "web-dev",
          withUrls(assets),
          { hashes, scene },
          code.files,
          (path) => `code/${toUrl(path)}`,
          batchModules,
          renderer,
        ),
      catch: (cause) => cause,
    });
    const hmr = options.hotUi ? buildDevUiHmrPlan(project, baseBundle, batchModules) : undefined;
    const systemHmr =
      (options.hotSystems ?? options.hotUi)
        ? buildDevSystemHmrPlan(project, baseBundle, hmr, batchModules)
        : undefined;
    const mergedSharedDeps = mergeDevHmrSharedDeps(hmr, systemHmr);
    let entryFile = baseBundle.entry;
    let bundleFiles = baseBundle.files;
    let bundleWasm = baseBundle.wasm;
    let bundleModules = baseBundle.modules;
    let bundleWarnings = baseBundle.warnings;
    let hotInputs: readonly string[] = [];
    if (mergedSharedDeps !== undefined) {
      const locate = (path: string) => `code/${toUrl(path)}`;
      const published =
        baseBundle.wasm.size === 0
          ? withUrls(assets)
          : withFiles(withUrls(assets), baseBundle.wasm.keys(), locate);
      const prepared = prepareHotDevEntries(
        project,
        gameEntry(project, "web-dev", published, { hashes, scene }),
        mergedSharedDeps,
      );
      const hot = yield* Effect.tryPromise({
        try: () =>
          bundleCodeEntries(project, "web-dev", prepared.entries, {
            ...renderer,
            ...prepared.options,
            files: code.files,
            ...(batchModules !== undefined && { modules: batchModules }),
          }),
        catch: (cause) => cause,
      });
      const mainEntry = hot.entries.get("main");
      if (!mainEntry) throw new Error("[build] hot UI bundle produced no main entry");
      entryFile = mainEntry;
      bundleFiles = hot.files;
      bundleWasm = hot.wasm;
      bundleModules = hot.modules;
      bundleWarnings = hot.warnings;
      hotInputs = hot.inputs;
    }
    const nameOf = (file: Bun.BuildArtifact) => file.path.replace(/^\.\//, "");
    const start = yield* Effect.tryPromise({
      try: () =>
        bundleStart(project, {
          dev: true,
          ...(batchModules !== undefined && { modules: batchModules }),
        }),
      catch: (cause) => cause,
    });
    const modules = [...new Set([...bundleModules, ...start.modules])];
    const inputs = [
      ...new Set([
        ...code.files.keys(),
        ...baseBundle.inputs,
        ...hotInputs,
        ...start.inputs,
        ...startScreenAssetInputs(project),
      ]),
    ];
    const texts = yield* build.files.contents({ project, target: "dev", modules });
    const html = yield* Effect.tryPromise({
      try: () => webPage(project, `./code/${nameOf(entryFile)}`, start, head),
      catch: (cause) => cause,
    });
    yield* Effect.try({ try: () => assertEngineCurrent(project, inputs), catch: (error) => error });
    return {
      html,
      code: new Map([
        ...bundleFiles.map((file): [string, Blob] => [nameOf(file), file]),
        ...[...bundleWasm].map(([path, file]): [string, Blob] => [path, Bun.file(file)]),
        ...[...texts].map(([path, text]): [string, Blob] => [path, new Blob([text])]),
      ]),
      modules,
      inputs,
      warnings: bundleWarnings,
      ...(hmr !== undefined && { hmr }),
      ...(systemHmr !== undefined && { systemHmr }),
    };
  });
}
