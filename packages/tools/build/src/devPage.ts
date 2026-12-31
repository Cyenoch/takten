import type { SceneSelection } from "@takten/scene/runtime";
import type { Problem, ToolHost } from "@takten/tools-host";
import { Effect } from "effect";

import { looseAssets, scanAssets, toUrl } from "./assets";
import { spriteDigests } from "./spriteGeneration";
import { assertEngineCurrent } from "./authoring";
import { bundleCode, bundleCodeEntries, gameEntry } from "./bundle";
import { codeForRun } from "./codeHash";
import { withFiles } from "./generatedFiles";
import { buildDevUiHmrPlan, prepareHotDevEntries, type DevUiHmrPlan } from "./hmrUi";
import { devRenderer } from "./renderChoice";
import { resolveBuildServices, type BuildServices } from "./services";
import { startScreenAssetInputs } from "./startScreen";
import { buildDevSystemHmrPlan, mergeDevHmrSharedDeps, type DevSystemHmrPlan } from "./systemHmr";
import { wasmBlobs } from "./wasmImports";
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
  readonly revision?: string;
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
  return Effect.map(prepareDevPage(host, head, scene, options), ({ page, publish }) => {
    publish();
    return page;
  });
}

export function prepareDevPage(
  host: ToolHost | BuildServices,
  head: string,
  scene: SceneSelection | undefined,
  options: DevBuildOptions,
): Effect.Effect<{ page: DevBuild; publish: () => boolean }, unknown> {
  return Effect.gen(function* () {
    const {
      project: projectService,
      build,
      assets: assetsService,
    } = yield* resolveBuildServices(host);
    const project = yield* projectService.current;
    const { documents, publish } = yield* build.prepareDev();
    const { contentHashFrom } = documents;
    const code = yield* Effect.tryPromise({
      try: () => codeForRun(project, documents, "web"),
      catch: (cause) => cause,
    });
    const batchModules = code.modules;
    const renderer = yield* Effect.tryPromise({
      try: (signal) =>
        devRenderer(project, assetsService, code.files, batchModules, { signal, documents }),
      catch: (cause) => cause,
    });
    const selected = assetsService.runtimeAssets(scanAssets(project, documents.models.sprites), {
      graphics3D: !!renderer.graphics3D,
      animation: renderer.modelLayers,
      models: documents.models,
    });
    const models = yield* Effect.tryPromise({
      try: (signal) => assetsService.prepareDevModels(project, selected, documents.models, signal),
      catch: (cause) => cause,
    });
    const assets = build.files.publish(
      looseAssets(project, (path) => `assets/${path}`, selected),
      (path) => `code/${path}`,
    );
    const contentHash = contentHashFrom(project.config.startScene, scene);
    const published = withFiles(
      withUrls(assets),
      code.webWasm.keys(),
      (path) => `code/${code.hash}/${toUrl(path)}`,
    );
    const entry = gameEntry(project, "web-dev", published, {
      hashes: {
        contentHash,
        codeHash: code.hash,
        revision: options.revision,
        ...spriteDigests(documents.models.sprites),
      },
      scene,
      modelLayers: renderer.modelLayers,
      navigationInspection: !!documents.navigation3D,
    });
    const bundleOptions = { ...renderer, files: code.files, modules: batchModules };
    const baseBundle = yield* Effect.tryPromise({
      try: () => bundleCode(project, "web-dev", entry, bundleOptions),
      catch: (cause) => cause,
    });
    const hmr = options.hotUi ? buildDevUiHmrPlan(project, baseBundle, batchModules) : undefined;
    const systemHmr =
      (options.hotSystems ?? options.hotUi)
        ? buildDevSystemHmrPlan(project, baseBundle, hmr, batchModules)
        : undefined;
    const mergedSharedDeps = mergeDevHmrSharedDeps(hmr, systemHmr);
    let bundle = baseBundle;
    if (mergedSharedDeps !== undefined) {
      const prepared = prepareHotDevEntries(project, entry, mergedSharedDeps);
      const hot = yield* Effect.tryPromise({
        try: () =>
          bundleCodeEntries(project, "web-dev", prepared.entries, {
            ...bundleOptions,
            imports: baseBundle.imports,
            ...prepared.options,
          }),
        catch: (cause) => cause,
      });
      const mainEntry = hot.entries.get("main");
      if (!mainEntry) throw new Error("[build] hot UI bundle produced no main entry");
      bundle = { ...hot, entry: mainEntry };
    }
    for (const [key, file] of bundle.wasm) {
      if (code.webWasm.get(key) !== file) {
        return yield* Effect.fail(
          new Error(
            `[build] Web WASM import changed during publication: ${key} resolved to ${file}`,
          ),
        );
      }
    }
    const bundleWasm = wasmBlobs(bundle.wasm, code.files);
    const nameOf = (file: Bun.BuildArtifact) => file.path.replace(/^\.\//, "");
    const start = yield* Effect.tryPromise({
      try: () =>
        bundleStart(project, {
          dev: true,
          ...(batchModules !== undefined && { modules: batchModules }),
        }),
      catch: (cause) => cause,
    });
    const modules = [...new Set([...bundle.modules, ...start.modules])];
    const inputs = [
      ...new Set([
        ...code.files.keys(),
        ...baseBundle.inputs,
        ...bundle.inputs,
        ...start.inputs,
        ...startScreenAssetInputs(project),
      ]),
    ];
    const texts = yield* build.files.contents({ project, target: "dev", modules });
    const html = yield* Effect.tryPromise({
      try: () => webPage(project, `./code/${nameOf(bundle.entry)}`, start, head),
      catch: (cause) => cause,
    });
    yield* Effect.try({ try: () => assertEngineCurrent(project, inputs), catch: (error) => error });
    const page: DevBuild = {
      html,
      code: new Map([
        ...bundle.files.map((file): [string, Blob] => [nameOf(file), file]),
        ...[...bundleWasm].map(([path, blob]): [string, Blob] => [`${code.hash}/${path}`, blob]),
        ...[...texts].map(([path, text]): [string, Blob] => [path, new Blob([text])]),
      ]),
      modules,
      inputs,
      warnings: bundle.warnings,
      ...(hmr !== undefined && { hmr }),
      ...(systemHmr !== undefined && { systemHmr }),
    };
    return { page, publish: () => publish(models) };
  });
}
