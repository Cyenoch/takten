import { existsSync, realpathSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, isAbsolute, join, resolve } from "node:path";
import {
  buildLogProblem,
  formatBuildLog,
  platformOf,
  ProblemError,
  problemFile,
  toolPackageFolders,
  type Problem,
  type Project,
  type ServerTarget,
  type Target,
} from "@takten/tools-host";

import {
  DOCUMENTS,
  engineInputs,
  engineResolver,
  generatedEntry,
  generatedModule,
  toolsEffect,
} from "./engineResolver";
import { NO_DOCUMENTS, NO_PREFABS } from "./projectTypes";
import { pixiStaticCode } from "./pixiStatic";
import { platformFiles } from "./platformFiles";
import { scenesInSubpackages } from "./assets";
import { withFiles } from "./generatedFiles";
import type { PublishedAssets } from "./runtime/assetPaths";
import type { RunHashes } from "./runtime/runHashes";
import { MINI_GAME_START, miniGameStart } from "./startScreen";
import { resolveBuildSibling } from "./sibling";
import { resolveCodeSubpackages } from "./subpackages";
import { tsxAutoReactivePlugin } from "./tsxAutoReactiveTransform";
import { wasmImports } from "./wasmImports";

export type BundleTarget = Target | "web-dev" | "headless";

/** The folder `runtime` is the only part of this package that games contain; `dev` and `headless` never ship. */
const RUNTIME = resolveBuildSibling(import.meta.dir, "runtime/index.ts");
const DEV = resolveBuildSibling(import.meta.dir, "runtime/dev.ts");
const START_RUN = resolveBuildSibling(import.meta.dir, "runtime/start/run.ts");
const MINI_GAME_RUN = resolveBuildSibling(import.meta.dir, "runtime/start/miniGame.ts");
const HEADLESS = resolveBuildSibling(import.meta.dir, "runtime/start/headless.ts");
const WEB_REPLAY = resolveBuildSibling(import.meta.dir, "runtime/start/webReplay.ts");

/** The first imports of every entry for mini games: what libraries expect of a host while they load. */
export const MINI_GAME_GLOBALS = ["prelude", "navigator"]
  .map(
    (name) =>
      `import ${JSON.stringify(resolveBuildSibling(import.meta.dir, `runtime/${name}.ts`))};`,
  )
  .join("\n");

/** How the tools start a game, which are the only ones to record and to start elsewhere. */
export interface LooseRun {
  readonly hashes: RunHashes;
  readonly inputScript?: string | undefined;
  /** To begin in, see `GameStart`. Undefined: like a player, in that of `takten.json`. */
  readonly scene?: string | undefined;
}

function entryPrelude(
  project: Project,
  target: BundleTarget,
  assetPaths: PublishedAssets,
  scene?: string,
): { readonly imports: string; readonly wrapScope: string } {
  // Only games that need them contain the code that unpacks textures, and the code that downloads files.
  const { compressed, remote } = assetPaths;
  const codeEntries =
    target === "wechat" || target === "douyin" ? {} : resolveCodeSubpackages(project).entries;
  const codeEntryPairs = Object.entries(codeEntries);
  const hasCodeLoaders = codeEntryPairs.length > 0;
  const codeLoadersDecl = hasCodeLoaders
    ? `\nconst codeLoaders = {\n${codeEntryPairs.map(([name, entryPath]) => `  ${JSON.stringify(name)}: () => import(${JSON.stringify(entryPath)}),`).join("\n")}\n};`
    : "";
  const wrappers = [
    "withAssetPaths as withPaths",
    ...(compressed ? ["withCompressedTextures"] : []),
    ...(remote ? ["withRemoteFiles"] : []),
  ];
  const paths = `withPaths(${remote ? "...withRemoteFiles(platform, remote, assets, scope)" : "platform, assets"}${hasCodeLoaders ? ", codeLoaders" : ""})`;
  const runtime = `import { startGame, ${wrappers.join(", ")} } from ${JSON.stringify(RUNTIME)};${codeLoadersDecl}
const withAssetPaths = (platform, { compressed, remote, ...assets }${remote ? ", scope" : ""}) =>
  ${compressed ? `withCompressedTextures(${paths}, compressed)` : paths};`;
  const later = scenesInSubpackages(project);
  const scenes =
    Object.keys(later).length > 0 ? `, scenesInSubpackages: ${JSON.stringify(later)}` : "";
  const startScene = JSON.stringify(scene ?? project.config.startScene);
  const asked = scene === undefined ? "" : ", asked: true";
  const hasTables = project.config.tables !== undefined;
  const tablesImport = hasTables ? '\nimport { mainTableData } from "@project/tables.data";' : "";
  const tablesField = hasTables ? ", tablesData: mainTableData" : "";
  const start = `{ documents, names, startScene: ${startScene}${asked}, playedByCode${scenes}${tablesField} }`;
  const imports = `
import * as game from ${JSON.stringify(project.entry)};
import { documents, names, playedByCode } from ${JSON.stringify(DOCUMENTS)};${tablesImport}
${runtime}
const published = ${JSON.stringify(assetPaths)};
const start = ${start};`;
  return { imports, wrapScope: remote ? ", scope" : "" };
}

export function entrySubpackages(assetPaths: PublishedAssets): readonly string[] {
  return [
    ...new Set([
      ...Object.values(assetPaths.subpackages ?? {}),
      ...(assetPaths.codeSubpackages ?? []),
    ]),
  ];
}

/** Browser replay entry built with target `"web-dev"` so `.web.ts` overrides match Editor Play. */
export function webReplayEntry(
  project: Project,
  assetPaths: PublishedAssets,
  { hashes = { contentHash: "", codeHash: "" }, scene }: Partial<LooseRun> = {},
): string {
  const { imports, wrapScope } = entryPrelude(project, "web-dev", assetPaths, scene);
  return `
import { webPlatform } from "@takten/platform/web";
import { runWebReplay } from ${JSON.stringify(WEB_REPLAY)};${imports}
await runWebReplay(
  webPlatform({ container: document.getElementById("game") }),
  (platform${wrapScope}) => withAssetPaths(platform, published${wrapScope}),
  game,
  start,
  ${JSON.stringify(hashes)},
  ${JSON.stringify(entrySubpackages(assetPaths))},
);
`;
}

/** The generated entry of each target. It owns the platform and the loop; the game module only describes the game. */
export function gameEntry(
  project: Project,
  target: BundleTarget,
  assetPaths: PublishedAssets,
  { hashes = { contentHash: "", codeHash: "" }, scene, inputScript }: Partial<LooseRun> = {},
): string {
  const { imports, wrapScope } = entryPrelude(project, target, assetPaths, scene);
  switch (target) {
    case "web":
      return `
import { webPlatform } from "@takten/platform/web";
import { runWeb } from ${JSON.stringify(START_RUN)};${imports}
await runWeb(
  webPlatform({ container: document.getElementById("game") }),
  (platform${wrapScope}) => withAssetPaths(platform, published${wrapScope}),
  startGame(game, start, globalThis.engineStart),
);
`;
    case "web-dev":
      return `
import { webPlatform } from "@takten/platform/web";
import { runWeb } from ${JSON.stringify(START_RUN)};${imports}
import { runDev, withFreshPictures } from ${JSON.stringify(DEV)};
await runWeb(
  webPlatform({ container: document.getElementById("game") }),
  (platform${wrapScope}) => withAssetPaths(withFreshPictures(platform), published${wrapScope}),
  runDev(game, start, ${JSON.stringify(hashes)}, globalThis.engineStart),
);
`;
    case "wechat":
    case "douyin":
      return `
${MINI_GAME_GLOBALS}
import { boot } from "@project/${MINI_GAME_START}";
import { runMiniGame } from ${JSON.stringify(MINI_GAME_RUN)};${imports}
const platform = withAssetPaths(boot.host, published${assetPaths.remote ? ", boot.scope" : ""});
runMiniGame(boot, platform, startGame(game, start, boot.start));
`;
    case "headless":
      return `
import { headlessPlatform } from "@takten/platform/headless";${imports}
import { openHeadless } from ${JSON.stringify(HEADLESS)};
${inputScript === undefined ? "" : `import * as inputModule from ${JSON.stringify(inputScript)};`}
export const { run, syncTest, replay, bakeNavigation } = openHeadless(
  game,
  (readFile) => headlessPlatform({ readFile }),
  (platform${wrapScope}) => withAssetPaths(platform, published${wrapScope}),
  start,
  ${JSON.stringify(hashes)},
  ${inputScript === undefined ? "undefined" : "inputModule"},
  ${JSON.stringify(entrySubpackages(assetPaths))},
);
`;
  }
}

function buildOptions(target: BundleTarget, externalEngine = false): Partial<Bun.BuildConfig> {
  switch (target) {
    case "web":
      return { target: "browser", minify: true, splitting: true, plugins: [toolsEffect()] };
    case "web-dev":
      return { target: "browser", sourcemap: "inline", plugins: [toolsEffect()] };
    case "headless":
      return { target: "bun", sourcemap: "inline", plugins: [toolsEffect(externalEngine)] };
    case "wechat":
    case "douyin":
      return { target: "browser", minify: true, plugins: [toolsEffect(), pixiStaticCode()] };
  }
}

export interface BundleOptions {
  /** `import.meta.env.BUILD_ID`. */
  readonly buildId?: string;
  /** For releases: keeps source maps apart from the code. Other bundles have theirs inside. */
  readonly sourceMaps?: boolean;
  /** False puts the code of a web release into one file. */
  readonly splitting?: boolean;
  /**
   * The text of `@project/<name>` by name, used instead of the file in `.takten`, which does not have to exist.
   * They may import what the game may, except those in `toolModules`.
   */
  readonly modules?: ReadonlyMap<string, string>;
  /** Names in `modules` that are code of the tools and may import what the entry may, like the editor's page. */
  readonly toolModules?: ReadonlySet<string>;
  /**
   * When true (default whenever `modules` is provided), `@project/*` never falls back to disk `.takten/*.ts`.
   * Set to false only when `modules` is a partial overlay (e.g. standalone `hashCode` or `configureGame`).
   */
  readonly strictModules?: boolean;
  /** Run before the engine's own. */
  readonly plugins?: readonly Bun.BunPlugin[];
  /** Whether a web release keeps the code of WebGPU, see `renderChoice`. Mini games never do. */
  readonly webGPU?: boolean;
  /** False keeps the names and lines of a release, for stacks. */
  readonly minify?: boolean;
  /** Code by the expression that it replaces. */
  readonly define?: Readonly<Record<string, string>>;
  /** Keep `@takten/*` external so host tools share live module identity with the bundle. */
  readonly externalEngine?: boolean;
  /** Optional custom entry naming pattern (defaults to `[name]-[hash].[ext]`). */
  readonly entryNaming?: string;
  /** The content of files by the path that `Bundle.read` has for them, used instead of what is on disk. */
  readonly files?: ReadonlyMap<string, Uint8Array>;
  /**
   * `Bundle.imports` of the bundle that `files` were read for: the project's sources among them import here what
   * they imported there, also where this target has a file of its own, see `platformFiles`.
   */
  readonly imports?: Bundle["imports"];
  /** Fills `Bundle.read`. */
  readonly keepRead?: boolean;
}

/**
 * Reads the files of a bundle that no other plugin loads, and keeps what it read in `read`. Bun asks plugins also for
 * the files that it was given as text, so those are answered from `given`.
 */
function keepRead(
  read: Map<string, Uint8Array>,
  given: Readonly<Record<string, string | Uint8Array>>,
): Bun.BunPlugin {
  return {
    name: "keep-read",
    setup(build) {
      build.onLoad({ filter: /./ }, async ({ path, loader }) => {
        const known = given[path];
        if (known !== undefined) return { contents: known, loader };
        const contents = await Bun.file(path).bytes();
        read.set(path, contents);
        return { contents, loader };
      });
    },
  };
}

export interface Bundle {
  readonly entry: Bun.BuildArtifact;
  /** With the entry. */
  readonly files: readonly Bun.BuildArtifact[];
  /** Absolute paths of the modules that ended up in it. */
  readonly modules: readonly string[];
  /** Absolute paths of all modules that were read, also those whose values were inlined or not used. */
  readonly inputs: readonly string[];
  /** With `externalEngine`: absolute paths of the engine's source files that the bundle imports from this process. */
  readonly engine: readonly string[];
  /**
   * With `keepRead`: every file that was read from disk for it, by the path that the bundler has for it, with the
   * content that it had then. Another bundle that gets them as `files` is of the same code, whatever is saved meanwhile.
   */
  readonly read: ReadonlyMap<string, Uint8Array>;
  /** By the path of a module: the file that the bundler took for each of its imports, by the import as it is written. */
  readonly imports: ReadonlyMap<string, ReadonlyMap<string, string>>;
  /** The WASM files the code uses, by the path that `platform.loadWasm` gets. */
  readonly wasm: ReadonlyMap<string, string>;
  /** By the path of the script, with the option `sourceMaps`. */
  readonly sourceMaps: ReadonlyMap<string, Bun.BuildArtifact>;
  /** Build diagnostics/warnings emitted during source transforms. */
  readonly warnings: readonly Problem[];
}

export interface EntryModuleSpec {
  readonly key: string;
  readonly path: string;
  readonly source: string;
}

export interface MultiEntryBundle extends Omit<Bundle, "entry"> {
  readonly entries: ReadonlyMap<string, Bun.BuildArtifact>;
  readonly metafileOutputs: NonNullable<Bun.BuildOutput["metafile"]>["outputs"];
}

/**
 * Bundles one or more entry modules together so shared modules can be split into common chunks
 * while subpackage-only code stays isolated to its subpackage entry graph.
 */
export async function bundleCodeEntries(
  project: Project,
  target: BundleTarget,
  entrySpecs: readonly EntryModuleSpec[],
  options: BundleOptions = {},
): Promise<MultiEntryBundle> {
  if (entrySpecs.length === 0) {
    throw new Error("[build] bundleCodeEntries requires at least one entry");
  }
  const { buildId = "dev", sourceMaps = false, splitting = true } = options;
  const generated = new Map(options.modules);
  const toolModules = new Set(options.toolModules);
  if (target === "wechat" || target === "douyin") {
    generated.set(MINI_GAME_START, miniGameStart(project, target));
    toolModules.add(MINI_GAME_START);
  }
  const toolEntries = new Set(entrySpecs.map((spec) => resolve(spec.path)));
  const externalEngine = options.externalEngine === true;
  const resolvedEngine = new Set<string>();
  const { plugins = [], ...targetOptions } = buildOptions(target, externalEngine);
  const dev = target === "web-dev" || target === "headless";
  const platform =
    target === "web-dev" ? "web" : target === "headless" ? "headless" : platformOf(target);
  const release = target !== "web-dev" && target !== "headless";
  const transformMode = target === "web-dev" ? "dev" : release ? "production" : undefined;
  const wasm = wasmImports();
  const given: Record<string, string | Uint8Array> = {
    ...Object.fromEntries(options.files ?? []),
    ...Object.fromEntries(
      [...generated].map(([name, text]) => [generatedModule(project, name), text]),
    ),
    ...Object.fromEntries(entrySpecs.map((spec) => [spec.path, spec.source])),
  };
  const read = new Map<string, Uint8Array>();
  const warnings: Problem[] = [];
  const result = await Bun.build({
    entrypoints: entrySpecs.map((spec) => spec.path),
    files: given,
    format: "esm",
    jsx: { runtime: "automatic", importSource: "@takten/ui", development: dev },
    naming: { entry: options.entryNaming ?? "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]" },
    define: {
      "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
      "import.meta.env.PLATFORM": JSON.stringify(platform),
      "import.meta.env.BUILD_ID": JSON.stringify(buildId),
      // Read by @takten/platform-services: a leaderboard without the script would be an empty canvas.
      ENGINE_OPEN_DATA_CONTEXT: JSON.stringify(
        (target === "wechat" || target === "douyin") &&
          project.config.openDataContext !== undefined,
      ),
      // Read by @takten/render-pixi. Bundles for the tools keep WebGPU, which it then loads when it is asked for.
      ...(release && {
        ENGINE_WEBGPU: JSON.stringify(platform === "web" && options.webGPU === true),
      }),
      ...options.define,
    },
    metafile: true,
    ...targetOptions,
    ...(sourceMaps ? { sourcemap: "external" as const } : {}),
    ...(splitting ? (entrySpecs.length > 1 ? { splitting: true } : {}) : { splitting: false }),
    ...(options.minify === undefined ? {} : { minify: options.minify }),
    plugins: [
      ...(options.plugins ?? []),
      engineResolver(project, generated, {
        external: externalEngine,
        resolvedEngine,
        strictModules: options.strictModules ?? options.modules !== undefined,
        toolModules,
        toolEntries,
        allowServer: target === "headless",
      }),
      platformFiles(dirname(project.entry), platform, options.imports),
      wasm.plugin,
      ...plugins,
      tsxAutoReactivePlugin({
        project,
        ...(transformMode !== undefined && { hotMountMode: transformMode }),
        platform,
        given,
        ...(options.keepRead ? { keepRead: read } : {}),
        warnings,
      }),
      ...(options.keepRead ? [keepRead(read, given)] : []),
    ],
    throw: false,
  });
  if (!result.success) failBundle(project, target, result.logs);
  if (!result.metafile) throw new Error("[build] Bun.build produced no metafile");
  const normOut = (p: string): string => p.replace(/^\.\//, "");
  const entryOutputs = result.outputs.filter((output) => output.kind === "entry-point");
  if (entryOutputs.length === 0) throw new Error("[build] Bun.build produced no entry point");
  const entryOutByResolvedPath = new Map<string, Bun.BuildArtifact>();
  for (const [outKey, metaOut] of Object.entries(result.metafile.outputs)) {
    if (!metaOut.entryPoint) continue;
    const artifact = entryOutputs.find((out) => normOut(out.path) === normOut(outKey));
    if (artifact) entryOutByResolvedPath.set(resolve(metaOut.entryPoint), artifact);
  }
  const entries = new Map<string, Bun.BuildArtifact>();
  for (const spec of entrySpecs) {
    const matched =
      entryOutByResolvedPath.get(resolve(spec.path)) ??
      (entrySpecs.length === 1 ? entryOutputs[0] : undefined);
    if (!matched) {
      throw new Error(`[build] Bun.build produced no entry output for ${spec.key} (${spec.path})`);
    }
    entries.set(spec.key, matched);
  }

  const runtimeDir = realpathSync(join(import.meta.dir, "runtime"));
  const toolDirs = toolPackageFolders();
  const inToolPackage = (realPath: string): boolean =>
    realPath !== runtimeDir &&
    !realPath.startsWith(`${runtimeDir}/`) &&
    toolDirs.some((dir) => realPath === dir || realPath.startsWith(`${dir}/`));
  const ofTools = new Set([
    ...toolEntries,
    ...[...toolModules].map((name) => generatedModule(project, name)),
  ]);
  /** Modules import the same files many times over. */
  const realPaths = new Map<string, string>();
  const realOf = (path: string): string => {
    let real = realPaths.get(path);
    if (real === undefined) {
      real = existsSync(path) ? realpathSync(path) : path;
      realPaths.set(path, real);
    }
    return real;
  };
  const isBuiltinModuleId = (p: string): boolean =>
    p === "bun" || p.startsWith("bun:") || p.startsWith("node:");
  const normalizeModulePath = (p: string): string => (isBuiltinModuleId(p) ? p : resolve(p));

  for (const [importerPath, input] of Object.entries(result.metafile.inputs)) {
    if (isBuiltinModuleId(importerPath)) continue;
    const absImporter = resolve(importerPath);
    if (ofTools.has(absImporter)) continue;
    const realImporter = realOf(absImporter);
    if (inToolPackage(realImporter)) continue;
    for (const { original, path: targetPath, external } of input.imports) {
      if ((external && !isAbsolute(targetPath)) || isBuiltinModuleId(targetPath)) continue;
      const absTarget = resolve(targetPath);
      const realTarget = realOf(absTarget);
      if (inToolPackage(realTarget)) {
        const message = `"${original ?? targetPath}" (${realTarget}) belongs to the tools and cannot be part of a game`;
        throw new ProblemError(
          `[build] bundling ${project.root} for ${target} failed:\n${absImporter}: ${message}`,
          [
            {
              severity: "error",
              code: "bundle",
              file: problemFile(project, absImporter),
              message,
            },
          ],
        );
      }
    }
  }
  const other = result.outputs.filter((output) => output.kind === "asset");
  if (other.length > 0) {
    throw new Error(
      `[build] the code imports files that are not code; put them into ${project.assetsDir} and load them by path: ${other.map((file) => file.path).join(", ")}`,
    );
  }
  const modules = Object.values(result.metafile.outputs).flatMap((output) =>
    Object.entries(output.inputs)
      .filter(([, input]) => input.bytesInOutput > 0)
      .map(([file]) => file),
  );
  const files = result.outputs.filter((output) => output.kind !== "sourcemap");
  const { sources: engine, wasm: externalWasm } = engineInputs(resolvedEngine);
  const wasmFiles = new Map(await wasm.usedBy(files));
  if (externalEngine) {
    // External `@takten/*` packages bypass `wasmImports`, so Bun resolves their `.wasm` imports to real paths.
    for (const file of externalWasm) {
      wasmFiles.set(file, file);
    }
  }
  const metafileInputs = Object.keys(result.metafile.inputs).map((path) =>
    normalizeModulePath(path),
  );
  return {
    entries,
    metafileOutputs: result.metafile.outputs,
    files,
    wasm: wasmFiles,
    modules: [...new Set(modules.map((path) => normalizeModulePath(path)))],
    inputs: [...new Set([...metafileInputs, ...engine])],
    engine,
    read,
    imports: new Map(
      Object.entries(result.metafile.inputs).map(([path, input]) => [
        normalizeModulePath(path),
        new Map(
          input.imports.flatMap(({ original, path: file, external }) =>
            external || isBuiltinModuleId(file)
              ? [[original ?? file, file]]
              : original === undefined
                ? []
                : [[original, resolve(file)]],
          ),
        ),
      ]),
    ),
    sourceMaps: collectSourceMaps(result.outputs),
    warnings,
  };
}

function failBundle(
  project: Project,
  target: BundleTarget | ServerTarget,
  logs: readonly (BuildMessage | ResolveMessage)[],
): never {
  const details = logs.map(formatBuildLog).join("\n");
  throw new ProblemError(
    `[build] bundling ${project.root} for ${target} failed:\n${details}`,
    logs.map((log) => buildLogProblem(project, log)),
  );
}

function collectSourceMaps(
  outputs: readonly Bun.BuildArtifact[],
): ReadonlyMap<string, Bun.BuildArtifact> {
  return new Map(
    outputs
      .filter((output) => output.kind === "sourcemap")
      .map((map) => [map.path.replace(/\.map$/, ""), map]),
  );
}

export interface ServerBundle {
  readonly entry: Bun.BuildArtifact;
  readonly files: readonly Bun.BuildArtifact[];
  readonly sourceMaps: ReadonlyMap<string, Bun.BuildArtifact>;
}

export interface ServerAotCompileOptions {
  /** Absolute path of the standalone executable to write. */
  readonly outfile: string;
  /** Source map of the bundled JS entry, used to report AOT diagnostics at source locations. */
  readonly sourceMap?: Blob | undefined;
}

interface AotDiagnostic {
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

async function parseAotSourceMap(sourceMap: Blob | undefined): Promise<SourceMap | undefined> {
  if (sourceMap === undefined) return undefined;
  try {
    return new SourceMap(JSON.parse(await sourceMap.text()));
  } catch {
    return undefined;
  }
}

function mapAotLog(
  project: Project,
  log: BuildMessage | ResolveMessage,
  sourceMap: SourceMap | undefined,
): AotDiagnostic {
  const at = log.position;
  let file: string | undefined;
  let line: number | undefined;
  let column: number | undefined;
  if (at && at.line > 0) {
    const found = sourceMap?.findEntry(at.line - 1, at.column - 1);
    if (found && "originalSource" in found) {
      file = problemFile(project, resolve(process.cwd(), found.originalSource));
      line = found.originalLine + 1;
      column = found.originalColumn + 1;
    } else {
      file = problemFile(project, resolve(at.file));
      line = at.line;
      column = at.column;
    }
  }
  return {
    severity: log.level === "error" ? "error" : "warning",
    message: log.message,
    ...(file !== undefined && { file }),
    ...(line !== undefined && { line }),
    ...(column !== undefined && { column }),
  };
}

function formatAotDiagnostic(diagnostic: AotDiagnostic): string {
  return diagnostic.file !== undefined &&
    diagnostic.line !== undefined &&
    diagnostic.column !== undefined
    ? `${diagnostic.file}:${diagnostic.line}:${diagnostic.column}: ${diagnostic.message}`
    : diagnostic.message;
}

function failAot(
  project: Project,
  target: ServerTarget,
  logs: readonly (BuildMessage | ResolveMessage)[],
  sourceMap: SourceMap | undefined,
): never {
  const diagnostics = logs.map((log) => mapAotLog(project, log, sourceMap));
  const details = diagnostics.map(formatAotDiagnostic).join("\n");
  throw new ProblemError(
    `[build] AOT compiling ${project.root} for ${target} failed:\n${details}`,
    diagnostics.map(({ severity, message, file, line, column }) => ({
      severity,
      code: "aot",
      target,
      message,
      ...(file !== undefined && { file }),
      ...(line !== undefined && { line }),
      ...(column !== undefined && { column }),
    })),
  );
}

function aotProblems(
  project: Project,
  target: ServerTarget,
  logs: readonly (BuildMessage | ResolveMessage)[],
  sourceMap: SourceMap | undefined,
): readonly Problem[] {
  return logs
    .filter(
      (log) => log.level === "error" || log.level === "warning" || (log.level as string) === "warn",
    )
    .map((log) => {
      const { severity, message, file, line, column } = mapAotLog(project, log, sourceMap);
      return {
        severity,
        code: "aot",
        target,
        message,
        ...(file !== undefined && { file }),
        ...(line !== undefined && { line }),
        ...(column !== undefined && { column }),
      };
    });
}

/**
 * Compiles an already-bundled server entry into a standalone executable for the current
 * platform with Bun's AOT compiler. It compiles the bundled JS so `@project/*` modules and
 * project plugins keep resolving in memory without writing `.takten/` files. Because the
 * input is already JavaScript, Bun compiles it without TypeScript type information or
 * type-driven optimizations; `takten check` remains the type-checking gate.
 */
export async function compileServerAot(
  project: Project,
  target: ServerTarget,
  entry: Blob,
  options: ServerAotCompileOptions,
): Promise<{ readonly warnings: readonly Problem[] }> {
  const virtualEntry = join(dirname(options.outfile), ".takten-aot-server.js");
  const code = new Uint8Array(await entry.arrayBuffer());
  const result = await Bun.build({
    entrypoints: [virtualEntry],
    files: { [virtualEntry]: code },
    target: "bun",
    compile: {
      aot: true,
      outfile: options.outfile,
      autoloadDotenv: true,
    },
    throw: false,
  });
  const sourceMap = await parseAotSourceMap(options.sourceMap);
  if (!result.success) failAot(project, target, result.logs, sourceMap);
  if (!existsSync(options.outfile)) {
    throw new Error(`[build] Bun AOT compiler did not write ${options.outfile}`);
  }
  return { warnings: aotProblems(project, target, result.logs, sourceMap) };
}

/**
 * Bundles a project's Bun server entry (`server`, `api`, or `game-server`) with `@project/migrations.gen`
 * compiled strictly in memory, without reading or mutating workspace `.takten/` when `modules` is passed.
 */
export async function bundleServer(
  project: Project,
  target: ServerTarget,
  entryPath: string,
  options: Pick<BundleOptions, "buildId" | "modules" | "sourceMaps"> & {
    readonly provideDocuments?: () => Promise<void>;
  } = {},
): Promise<ServerBundle> {
  const { buildId = NO_BUILD_ID, sourceMaps = false } = options;
  const generated = new Map(options.modules);
  const { provideDocuments } = options;
  if (provideDocuments) {
    generated.set("documents", NO_DOCUMENTS);
    generated.set("prefabs", NO_PREFABS);
  }
  const files: Record<string, string | Uint8Array> = Object.fromEntries(
    [...generated].map(([name, text]) => [generatedModule(project, name), text]),
  );
  const result = await Bun.build({
    entrypoints: [entryPath],
    ...(Object.keys(files).length > 0 ? { files } : {}),
    target: "bun",
    format: "esm",
    naming: { entry: "server.[ext]", chunk: "chunk-[hash].[ext]" },
    splitting: false,
    metafile: true,
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.BUILD_ID": JSON.stringify(buildId),
    },
    ...(sourceMaps ? { sourcemap: "external" as const } : {}),
    plugins: [
      engineResolver(project, generated, {
        strictModules: options.modules !== undefined,
        allowServer: true,
      }),
      toolsEffect(),
    ],
    throw: false,
  });
  if (!result.success) failBundle(project, target, result.logs);
  if (provideDocuments) {
    if (!result.metafile) throw new Error("[build] Bun.build produced no metafile");
    // Authoring compiles with Bun.build too, so wait until the discovery build has finished.
    const documentModules = new Set([
      generatedModule(project, "documents"),
      generatedModule(project, "prefabs"),
    ]);
    if (Object.keys(result.metafile.inputs).some((path) => documentModules.has(resolve(path)))) {
      await provideDocuments();
      return bundleServer(project, target, entryPath, {
        buildId,
        sourceMaps,
        ...(options.modules && { modules: options.modules }),
      });
    }
  }
  const entry = result.outputs.find((output) => output.kind === "entry-point");
  if (!entry)
    throw new Error(`[build] Bun.build produced no entry output for ${target} (${entryPath})`);
  return {
    entry,
    files: result.outputs.filter((output) => output.kind !== "sourcemap"),
    sourceMaps: collectSourceMaps(result.outputs),
  };
}

/**
 * Bundles `source`, the text of an entry module, with the engine and the project's platform files. Imports
 * of the project have to be absolute.
 */
export async function bundleCode(
  project: Project,
  target: BundleTarget,
  source: string,
  options: BundleOptions = {},
): Promise<Bundle> {
  const {
    entries,
    metafileOutputs: _metafileOutputs,
    ...rest
  } = await bundleCodeEntries(
    project,
    target,
    [{ key: "main", path: generatedEntry(project), source }],
    options,
  );
  const entry = entries.get("main");
  if (!entry) throw new Error("[build] Bun.build produced no entry point");
  return { entry, ...rest };
}

/**
 * Bundles the game for the tools, with its WASM files at `locate(path)`. The entry has to know those, so code that
 * uses any is bundled a second time.
 * `files`: those that `run.hashes.codeHash` is of, see `hashCode`.
 */
export async function bundleLoose(
  project: Project,
  target: "web-dev" | "headless",
  assets: PublishedAssets,
  run: LooseRun,
  files: ReadonlyMap<string, Uint8Array>,
  locate: (path: string) => string,
  modules?: ReadonlyMap<string, string>,
): Promise<Bundle> {
  const bundle = (published: PublishedAssets) =>
    bundleCode(project, target, gameEntry(project, target, published, run), {
      files,
      ...(modules !== undefined && { modules }),
    });
  const first = await bundle(assets);
  return first.wasm.size === 0 ? first : bundle(withFiles(assets, first.wasm.keys(), locate));
}

/** Looks like an id, so that code which compares `BUILD_ID` with "" or "dev" is in the hash as well. */
export const NO_BUILD_ID = "0".repeat(16);

/**
 * Identifies a release by the code it consists of, which contains the scenes and the names of all assets.
 * The id is part of the code as well, so it comes from bundles without one. They have no chunks, whose names
 * depend on the folder of the project.
 */
export async function buildIdOf(
  project: Project,
  target: Target,
  sources: readonly string[],
  webGPU = false,
  modules?: ReadonlyMap<string, string>,
): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256").update(target);
  for (const source of sources) {
    const options = {
      buildId: NO_BUILD_ID,
      splitting: false,
      webGPU,
      ...(modules !== undefined && { modules }),
    };
    const { entry } = await bundleCode(project, target, source, options);
    hasher.update(await entry.arrayBuffer());
  }
  return hasher.digest("hex").slice(0, 16);
}
