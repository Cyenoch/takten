import type { SceneSelection } from "@takten/scene/runtime";
import { parse } from "@babel/parser";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  buildLogProblem,
  ENGINE_ROOT,
  enginePackages,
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
import { transform } from "esbuild";

import {
  DOCUMENTS,
  engineInputs,
  engineResolver,
  generatedEntry,
  generatedModule,
  toolsEffect,
} from "./engineResolver";
import { isAdminDependency, isSharedAdminSource } from "./projectFiles";
import { installedInputHashes } from "./snapshotDependencies";
import { generatedProjectConfig, NO_DOCUMENTS, NO_PREFABS } from "./projectTypes";
import { pixiStaticCode } from "./pixiStatic";
import { platformFiles, type BuildPlatform } from "./platformFiles";
import { scenesInSubpackages } from "./assets";
import { topContributors } from "./budget";
import { withFiles } from "./generatedFiles";
import type { PublishedAssets } from "./runtime/assetPaths";
import type { RunHashes } from "./runtime/runHashes";
import type { CompiledDocuments } from "./sceneCompiler";
import { resolveBuildSibling } from "./sibling";
import { resolveCodeSubpackages } from "./subpackages";
import { tsxAutoReactivePlugin } from "./tsxAutoReactiveTransform";
import { hashWasm, usedWasm, verifyWasm, wasmImports } from "./wasmImports";

export type BundleTarget = Target | "web-dev" | "headless";

/** The folder `runtime` is the only part of this package that games contain; `dev` and `headless` never ship. */
const RUNTIME = resolveBuildSibling(import.meta.dir, "runtime/index.ts");
const DEV = resolveBuildSibling(import.meta.dir, "runtime/dev.ts");
const START_RUN = resolveBuildSibling(import.meta.dir, "runtime/start/run.ts");
const NATIVE_RUN = resolveBuildSibling(import.meta.dir, "runtime/start/native.ts");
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

/** Shared chunks can load before the main entry, so every entry must import the host globals first. */
export function miniGameSubpackageEntry(name: string, entryAbsPath: string): string {
  return `${MINI_GAME_GLOBALS}
import { registerSubpackageModule } from "@takten/build/runtime";
import * as subpkg from ${JSON.stringify(entryAbsPath)};
registerSubpackageModule(${JSON.stringify(name)}, subpkg);
`;
}

/** How the tools start a game, which are the only ones to record and to start elsewhere. */
export interface LooseRun {
  readonly hashes: RunHashes;
  readonly modelLayers?: boolean;
  readonly navigationInspection?: boolean;
  readonly geometry3D?: CompiledDocuments["geometry3D"];
  readonly inputScript?: string | undefined;
  readonly replayAuthoring?: string | undefined;
  /** To begin in, see `GameStart`. Undefined: like a player, in that of `takten.json`. */
  readonly scene?: SceneSelection | undefined;
}

function entryPrelude(
  project: Project,
  target: BundleTarget,
  assetPaths: PublishedAssets,
  scene?: SceneSelection,
  modelLayers = false,
  navigationInspection = false,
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
    "type PublishedAssets",
    ...(compressed ? ["withCompressedTextures"] : []),
    ...(remote ? ["withRemoteFiles"] : []),
  ];
  const paths = `withPaths(${remote ? "...withRemoteFiles(platform, remote!, assets, scope)" : "platform, assets"}${hasCodeLoaders ? ", codeLoaders" : ""})`;
  const scopeTypeImport = remote ? `\nimport type { Scope } from "effect";` : "";
  const runtime = `import type { PlatformApi } from "@takten/platform";${scopeTypeImport}
import { startGame, ${wrappers.join(", ")} } from ${JSON.stringify(RUNTIME)};${codeLoadersDecl}
const withAssetPaths = <P extends PlatformApi>(platform: P, { compressed, remote, ...assets }: PublishedAssets${remote ? ", scope: Scope.Scope" : ""}): P =>
  ${compressed ? `withCompressedTextures(${paths}, compressed ?? [])` : paths};`;
  const later = scenesInSubpackages(project);
  const scenes =
    Object.keys(later).length > 0 ? `, scenesInSubpackages: ${JSON.stringify(later)}` : "";
  const startScene = JSON.stringify(scene ?? project.config.startScene);
  const asked = scene === undefined ? "" : ", asked: true";
  const hasTables = project.config.tables !== undefined;
  const tablesImport = hasTables ? '\nimport { mainTableData } from "@project/tables.data";' : "";
  const tablesField = hasTables ? ", tablesData: mainTableData" : "";
  const modelPaths = modelLayers
    ? Object.keys(assetPaths.files).filter((path) => /\.(?:glb|voxel)$/i.test(path))
    : [];
  const inspector = modelPaths.length
    ? ", modelLayers: { sample: inspectModelLayers, files: " + JSON.stringify(modelPaths) + " }"
    : "";
  const navigation = navigationInspection ? ", inspectNavigation3d" : "";
  const start = `{ documents, names, navigation3D${navigation}, startScene: ${startScene}${asked}, playedByCode${scenes}${tablesField}${inspector} }`;
  const imports = `
import * as game from ${JSON.stringify(project.entry)};
${navigationInspection ? "import { inspectNavigation3d } from " + JSON.stringify(resolveBuildSibling(import.meta.dir, "runtime/inspectNavigation3d.ts")) + ";" : ""}
${modelPaths.length ? 'import { inspectModelLayers } from "@takten/animation/debug";' : ""}
import { documents, names, navigation3D, playedByCode } from ${JSON.stringify(DOCUMENTS)};${tablesImport}
${runtime}
const published: PublishedAssets = ${JSON.stringify(assetPaths)};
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
  {
    hashes = { contentHash: "", codeHash: "" },
    scene,
    replayAuthoring,
    modelLayers,
    navigationInspection,
  }: Partial<LooseRun> = {},
): string {
  const { imports, wrapScope } = entryPrelude(
    project,
    "web-dev",
    assetPaths,
    scene,
    modelLayers,
    navigationInspection,
  );
  return `
import { webPlatform } from "@takten/platform/web";
import { runWebReplay } from ${JSON.stringify(WEB_REPLAY)};${imports}
${replayAuthoring ?? ""}
await runWebReplay(
  webPlatform({ container: document.getElementById("game") }),
  (platform${wrapScope}) => withAssetPaths(platform, published${wrapScope}),
  game,
  start,
  ${JSON.stringify(hashes)},
  ${JSON.stringify(entrySubpackages(assetPaths))},
  ${replayAuthoring ? "registry" : "undefined"},
);
`;
}

/** A touch laptop can also have a trackpad, mouse or pen. */
export const TOUCH_ONLY =
  "(pointer: coarse) and (hover: none) and (not (any-pointer: fine)) and (not (any-hover: hover))";

/** The page prompt and game suspension must always follow the same device query. */
export function rotationQuery({ config }: Project): string | undefined {
  if (config.targets.web?.fit !== "contain") return;
  const { width, height } = config.viewSize;
  if (width === height) return;
  const input = config.targets.web.minimumViewport ? TOUCH_ONLY : "(pointer: coarse)";
  return `${input} and (orientation: ${width > height ? "portrait" : "landscape"})`;
}

function webHost(project: Project, dev = false): string {
  const query = rotationQuery(project);
  const suspend = query ? `, suspendWhen: matchMedia(${JSON.stringify(query)})` : "";
  return `webPlatform({ container: document.getElementById("game")${suspend}${dev ? ", inputEnabled: globalThis.__taktenInputEnabled" : ""} })`;
}

/** The generated entry of each target. It owns the platform and the loop; the game module only describes the game. */
export function gameEntry(
  project: Project,
  target: BundleTarget,
  assetPaths: PublishedAssets,
  {
    hashes = { contentHash: "", codeHash: "" },
    scene,
    inputScript,
    replayAuthoring,
    geometry3D,
    modelLayers,
    navigationInspection,
    nativeWasm = [],
    deviceContent,
  }: Partial<LooseRun> & {
    readonly nativeWasm?: readonly string[];
    readonly deviceContent?: RunHashes;
  } = {},
): string {
  const { imports, wrapScope } = entryPrelude(
    project,
    target,
    nativeWasm.length ? withFiles(assetPaths, nativeWasm, (path) => path) : assetPaths,
    scene,
    modelLayers,
    navigationInspection,
  );
  switch (target) {
    case "web":
    case "cloudflare":
      return `
import { webPlatform } from "@takten/platform/web";
import { runWeb } from ${JSON.stringify(START_RUN)};${imports}
await runWeb(
  ${webHost(project)},
  (platform${wrapScope}) => withAssetPaths(platform, published${wrapScope}),
  startGame(game, start, globalThis.engineStart),
);
`;
    case "web-dev":
      return `
import { webPlatform } from "@takten/platform/web";
import { runWeb } from ${JSON.stringify(START_RUN)};${imports}
import { runDev, withFreshPictures, withRoomObservation } from ${JSON.stringify(DEV)};
await runWeb(
  ${webHost(project, true)},
  (platform${wrapScope}) => withAssetPaths(withFreshPictures(withRoomObservation(platform)), published${wrapScope}),
  runDev(game, start, ${JSON.stringify(hashes)}, globalThis.engineStart, ${JSON.stringify(entrySubpackages(assetPaths))}),
);
`;
    case "wechat":
    case "douyin":
      return `
${MINI_GAME_GLOBALS}
import { ${target}Platform } from "@takten/platform/${target}";
import { open, runMiniGame } from ${JSON.stringify(MINI_GAME_RUN)};${imports}
const boot = open(${target}Platform(), globalThis.__taktenStart);
const platform = withAssetPaths(boot.host, published${assetPaths.remote ? ", boot.scope" : ""});
${
  deviceContent
    ? `import {startDeviceGame} from ${JSON.stringify(resolveBuildSibling(import.meta.dir, "runtime/deviceGame.ts"))};
runMiniGame(boot,platform,startDeviceGame(game,start,boot.start,${JSON.stringify(deviceContent)},import.meta.env.BUILD_ID));`
    : "runMiniGame(boot, platform, startGame(game, start, boot.start));"
}
`;
    case "native": {
      // Bun AOT interprets modules discovered through a dynamic file path. A static source
      // import compiles the solver with the game and shares the embedded file with fetchBytes.
      const wasmImports = nativeWasm.map((path, i) => {
        const specifier = JSON.stringify(`native-wasm:${path}`);
        return `import source module${i} from ${specifier};
import file${i} from ${specifier} with { type: "file" };`;
      });
      const wasm = nativeWasm.map(
        (path, i) => `[${JSON.stringify(path)}, { module: module${i}, file: file${i} }]`,
      );
      return `
import { nativePlatform } from "@takten/platform/native";
${wasmImports.join("\n")}
import { nativeStart, runNative } from ${JSON.stringify(NATIVE_RUN)};${imports}
await runNative(
  nativePlatform({
    ${wasm.length ? `wasm: new Map([${wasm.join(",")}]),` : ""}
    title: ${JSON.stringify(project.config.name)},
    width: ${JSON.stringify(project.config.viewSize.width)},
    height: ${JSON.stringify(project.config.viewSize.height)},
  }),
  (platform${wrapScope}) => withAssetPaths(platform, published${wrapScope}),
  startGame(game, start, nativeStart()),
);
`;
    }
    case "headless":
      return `
import { headlessPlatform } from "@takten/platform/headless";${imports}
import { openHeadless } from ${JSON.stringify(HEADLESS)};
import { headlessGeometryCheck } from ${JSON.stringify(resolveBuildSibling(import.meta.dir, "runtime/physicsGeometry.ts"))};
${inputScript === undefined ? "" : `import * as inputModule from ${JSON.stringify(inputScript)};`}
${replayAuthoring ?? ""}
export const { run, landing, syncTest, replay, bakeNavigation } = openHeadless(
  game,
  (readFile) => headlessPlatform({ readFile }),
  (platform${wrapScope}) => withAssetPaths(platform, published${wrapScope}),
  { ...start, validateBuilder: headlessGeometryCheck(${JSON.stringify(problemFile(project, project.entry))}, ${JSON.stringify(geometry3D)}) },
  ${JSON.stringify(hashes)},
  ${inputScript === undefined ? "undefined" : "inputModule"},
  ${JSON.stringify(entrySubpackages(assetPaths))},
  ${replayAuthoring ? "registry" : "undefined"},
);
`;
  }
}

// Three r188 uses class static blocks in its core. Mini games already lower the entire script.
const webThree: Bun.BunPlugin = {
  name: "three-browser-syntax",
  setup(build) {
    build.onLoad({ filter: /[/\\]three[/\\]build[/\\]three\.core\.js$/ }, async ({ path }) => {
      const { code } = await transform(await Bun.file(path).text(), {
        sourcefile: path,
        sourcemap: "inline",
        target: ["safari15.5", "chrome94", "firefox93"],
      });
      return { contents: code, loader: "js" };
    });
  },
};

function buildOptions(target: BundleTarget, externalEngine = false): Partial<Bun.BuildConfig> {
  switch (target) {
    case "web":
    case "cloudflare":
      return {
        target: "browser",
        minify: true,
        splitting: true,
        plugins: [toolsEffect(), webThree],
      };
    case "web-dev":
      return { target: "browser", sourcemap: "inline", plugins: [toolsEffect(), webThree] };
    case "headless":
      return { target: "bun", sourcemap: "inline", plugins: [toolsEffect(externalEngine)] };
    case "native":
      return { target: "bun", plugins: [toolsEffect(false, { allowPixi: false })] };
    case "wechat":
    case "douyin":
      // The mini-game linker resolves lazy modules and minifies the final scripts.
      // Browser preloads use import.meta, and Bun's frequency-based identifier
      // renaming can give equivalent inputs different build IDs.
      return {
        target: "browser",
        modulePreload: false,
        minify: { syntax: true, whitespace: true },
        plugins: [toolsEffect(), pixiStaticCode()],
      };
  }
}

/** Package specifiers forbidden in `native` desktop builds (browser/DOM/mini-game-only modules). */
const FORBIDDEN_NATIVE_SPECIFIERS =
  /^(?:(?:pixi\.js|three)(?:\/.*)?|@takten\/render-pixi(?:\/.*)?|@takten\/audio-webaudio(?:\/.*)?|@takten\/audio-minigame(?:\/.*)?|@takten\/platform\/(?:web|wechat|douyin)|@takten\/platform-services\/(?:wechat|douyin))$/;

const FORBIDDEN_NATIVE_PATH_FRAGMENTS = [
  "/node_modules/pixi.js/",
  "/node_modules/three/",
  "/packages/backends/render-pixi/",
  "/packages/backends/audio-webaudio/",
  "/packages/backends/audio-minigame/",
  "/packages/platform/src/web.ts",
  "/packages/platform/src/wechat.ts",
  "/packages/platform/src/douyin.ts",
  "/packages/features/platform-services/src/wechat.ts",
  "/packages/features/platform-services/src/douyin.ts",
] as const;

const FORBIDDEN_NATIVE_ROOTS = [
  join(ENGINE_ROOT, "backends/render-pixi"),
  join(ENGINE_ROOT, "backends/audio-webaudio"),
  join(ENGINE_ROOT, "backends/audio-minigame"),
  join(ENGINE_ROOT, "platform/src/web.ts"),
  join(ENGINE_ROOT, "platform/src/wechat.ts"),
  join(ENGINE_ROOT, "platform/src/douyin.ts"),
  join(ENGINE_ROOT, "features/platform-services/src/wechat.ts"),
  join(ENGINE_ROOT, "features/platform-services/src/douyin.ts"),
].map((path) => (existsSync(path) ? realpathSync(path) : path));

function isForbiddenNativeResolvedPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/");
  if (FORBIDDEN_NATIVE_PATH_FRAGMENTS.some((frag) => normalized.includes(frag))) return true;
  if (!existsSync(path)) return false;
  const real = realpathSync(path);
  return FORBIDDEN_NATIVE_ROOTS.some((root) => real === root || real.startsWith(`${root}/`));
}

function readSourceTextForDiagnostic(
  importer: string,
  given?: Readonly<Record<string, string | Uint8Array>>,
): string | undefined {
  const inMemory = given?.[importer];
  if (typeof inMemory === "string") return inMemory;
  if (inMemory instanceof Uint8Array) return new TextDecoder().decode(inMemory);
  if (importer && existsSync(importer)) {
    try {
      return readFileSync(importer, "utf8");
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function findImportSourceContext(
  importer: string,
  specifier: string,
  given?: Readonly<Record<string, string | Uint8Array>>,
): { readonly line?: number; readonly column?: number; readonly snippet?: string } {
  const text = readSourceTextForDiagnostic(importer, given);
  if (text === undefined) return {};
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i]!;
    const idx = lineText.indexOf(specifier);
    if (idx !== -1) {
      return { line: i + 1, column: idx + 1, snippet: lineText };
    }
  }
  return {};
}

function buildForbiddenNativeProblem(
  project: Project,
  importer: string,
  specifier: string,
  given?: Readonly<Record<string, string | Uint8Array>>,
): Problem {
  const relImporter = importer ? problemFile(project, resolve(importer)) : "<entry>";
  const { line, column, snippet } = findImportSourceContext(importer, specifier, given);
  const location =
    line !== undefined && column !== undefined ? `${relImporter}:${line}:${column}` : relImporter;
  const baseMessage = `native target forbids browser/DOM-only module "${specifier}" imported by ${location}`;
  const message =
    snippet !== undefined && line !== undefined
      ? `${baseMessage}\n  ${line} | ${snippet}`
      : baseMessage;
  return {
    severity: "error",
    code: "native-forbidden-module",
    target: "native",
    file: relImporter,
    ...(line !== undefined && { line }),
    ...(column !== undefined && { column }),
    message,
  };
}

/**
 * Rejects `pixi.js` and browser/DOM/mini-game-only backends from `native` desktop dependency graphs,
 * recording exact importing module path and source line context.
 */
export function forbidBrowserModulesPlugin(
  project: Project,
  problems: Problem[],
  given?: Readonly<Record<string, string | Uint8Array>>,
): Bun.BunPlugin {
  return {
    name: "forbid-browser-modules",
    setup(build) {
      build.onResolve({ filter: FORBIDDEN_NATIVE_SPECIFIERS }, ({ path, importer }) => {
        const problem = buildForbiddenNativeProblem(project, importer, path, given);
        problems.push(problem);
        throw new Error(problem.message);
      });
    },
  };
}

function checkForbiddenNativeMetafile(
  project: Project,
  metafile: NonNullable<Bun.BuildOutput["metafile"]>,
  given?: Readonly<Record<string, string | Uint8Array>>,
): void {
  const problems: Problem[] = [];
  for (const [importerPath, input] of Object.entries(metafile.inputs)) {
    if (
      importerPath === "bun" ||
      importerPath.startsWith("bun:") ||
      importerPath.startsWith("node:")
    ) {
      continue;
    }
    const absImporter = resolve(importerPath);
    for (const { original, path: targetPath, external } of input.imports) {
      if (external && !isAbsolute(targetPath)) continue;
      const absTarget = resolve(targetPath);
      if (
        (original !== undefined && FORBIDDEN_NATIVE_SPECIFIERS.test(original)) ||
        isForbiddenNativeResolvedPath(absTarget)
      ) {
        problems.push(
          buildForbiddenNativeProblem(project, absImporter, original ?? targetPath, given),
        );
      }
    }
  }
  if (problems.length > 0) {
    throw new ProblemError(
      `[build] native target bundling ${project.root} failed:\n${problems.map((p) => p.message).join("\n")}`,
      problems,
    );
  }
}

const isBuiltinModuleId = (p: string): boolean =>
  p === "bun" || p.startsWith("bun:") || p.startsWith("node:");
const normalizeModulePath = (p: string): string => (isBuiltinModuleId(p) ? p : resolve(p));

/** Check resolved inputs, including direct entries and split chunks, regardless of who imports them. */
export function checkBundleOwnership(
  project: Project,
  target: BundleTarget | ServerTarget,
  metafile: Bun.BuildMetafile,
  graph:
    | "server"
    | { readonly toolEntries: ReadonlySet<string>; readonly toolModules: ReadonlySet<string> },
  externalFiles?: ReadonlyMap<string, string>,
): void {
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
  function reject(importer: string, file: string, owner: string) {
    const message = `"${file}" belongs to ${owner} and cannot be part of ${graph === "server" ? "a server" : "a game"}`;
    throw new ProblemError(
      `[build] bundling ${project.root} for ${target} failed:\n${importer}: ${message}`,
      [{ severity: "error", code: "bundle", file: problemFile(project, importer), message }],
    );
  }

  const inputs = Object.entries(metafile.inputs);
  const adminRoot = realOf(join(project.root, "admin")) + sep;
  let installed: ReadonlyMap<string, string> | undefined;
  function checkAdminInput(path: string, file: string) {
    if (!file.startsWith(adminRoot)) return;
    if (graph === "server") {
      const relative = problemFile(project, file);
      if (isSharedAdminSource(relative)) return;
      if (isAdminDependency(relative)) {
        installed ??= installedInputHashes(project.root);
        if (installed.has(relative)) return;
      }
    }
    // For split imports Bun records the chunk in path and the source in entryPoint.
    const source = inputs.find(([, input]) =>
      input.imports.some((imp) => (imp.entryPoint ?? imp.path) === path),
    );
    reject(
      source ? resolve(source[0]) : join(project.root, "takten.json"),
      file,
      "the admin console",
    );
  }
  for (const [path] of inputs) {
    if (!isBuiltinModuleId(path)) checkAdminInput(path, realOf(resolve(path)));
  }
  // Worker WASM is copied separately and appears only as an external import in Bun's graph.
  for (const [name, file] of externalFiles ?? []) checkAdminInput("./" + name, realOf(file));
  if (graph === "server") return;

  const runtimeDir = realpathSync(join(import.meta.dir, "runtime"));
  const toolDirs = toolPackageFolders();
  const inToolPackage = (realPath: string): boolean =>
    realPath !== runtimeDir &&
    !realPath.startsWith(runtimeDir + sep) &&
    toolDirs.some((dir) => realPath === dir || realPath.startsWith(dir + sep));
  const ofTools = new Set(graph.toolEntries);
  for (const name of graph.toolModules) ofTools.add(generatedModule(project, name));
  const packages = enginePackages("game");
  const adminClients = new Set<string>();
  for (const name of ["@takten/api-client/admin", "@takten/api-client/web"]) {
    const file = packages.get(name);
    if (file) adminClients.add(realOf(file));
  }
  for (const [path, input] of inputs) {
    if (isBuiltinModuleId(path)) continue;
    const importer = resolve(path);
    if (inToolPackage(realOf(importer))) continue;
    for (const { original, path, external, entryPoint } of input.imports) {
      if (!entryPoint && ((external && !isAbsolute(path)) || isBuiltinModuleId(path))) continue;
      const file = realOf(resolve(entryPoint ?? path));
      if (adminClients.has(file)) reject(importer, original ?? file, "the admin console");
      if (!ofTools.has(importer) && inToolPackage(file))
        reject(importer, original ?? file, "the tools");
    }
  }
}

export interface RendererModules {
  readonly transform3D?: boolean;
  readonly graphics3D?: boolean;
  readonly webGPU?: boolean;
  readonly ssr?: boolean;
  readonly ssil?: boolean;
  readonly fxaa?: boolean;
  readonly smaa?: boolean;
}

export type ReleaseInputs = RendererModules & Pick<BundleOptions, "files" | "imports">;

function rendererDefines(platform: BuildPlatform, options: RendererModules) {
  const graphics = options.graphics3D === true;
  return {
    // Headless runs load the same scene and timeline data without opening a renderer.
    ENGINE_SPATIAL_SCENE: JSON.stringify(
      platform === "headless" || options.transform3D === true || graphics,
    ),
    ENGINE_GRAPHICS3D: JSON.stringify(platform !== "headless" && graphics),
    ENGINE_SPATIAL_MESHOPT: JSON.stringify(
      graphics && (platform === "web" || platform === "native"),
    ),
    ENGINE_WEBGPU: JSON.stringify(
      platform === "native" || (platform === "web" && options.webGPU === true),
    ),
    ENGINE_SPATIAL_SSR: JSON.stringify(graphics && options.ssr === true),
    ENGINE_SPATIAL_SSIL: JSON.stringify(graphics && options.ssil === true),
    ENGINE_SPATIAL_AA: JSON.stringify(graphics && (options.fxaa === true || options.smaa === true)),
    ENGINE_FXAA: JSON.stringify(graphics && options.fxaa === true),
    ENGINE_SMAA: JSON.stringify(graphics && options.smaa === true),
  };
}

export interface BundleOptions extends RendererModules {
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
  /** False keeps the names and lines of a release, for stacks. */
  readonly minify?: Bun.BuildConfig["minify"];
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

// Virtualizing dependencies through Bun.build({ files }) loses package metadata such as
// sideEffects. Resolve those files normally and serve their frozen bytes in onLoad.
function virtualFiles(given: Record<string, string | Uint8Array>) {
  return Object.fromEntries(
    Object.entries(given).filter(([file]) => !file.includes(`${sep}node_modules${sep}`)),
  );
}

/** Keep inputs that no other plugin loads, serving previously captured bytes before reading disk. */
export function keepRead(
  read: Map<string, Uint8Array> | undefined,
  given: Readonly<Record<string, string | Uint8Array>>,
): Bun.BunPlugin {
  return {
    name: "keep-read",
    setup(build) {
      // For an unknown extension Bun 1.5 reports "js" and drops the file
      // attribute in onLoad. onResolve still has the original import type.
      const explicitFiles = new Set<string>();
      if (build.config.target === "bun") {
        build.onResolve({ filter: /./ }, ({ path, resolveDir, with: attributes }) => {
          if (attributes?.type !== "file") return;
          const file = Bun.resolveSync(path, resolveDir);
          explicitFiles.add(file);
          return { path: file };
        });
      }
      build.onLoad({ filter: /./ }, async ({ path, loader: inferred, with: attributes }) => {
        // Bun reports the extension's loader separately from an explicit import type.
        const type = explicitFiles.has(path) ? "file" : (attributes?.type ?? inferred);
        // Bun spells the import attribute "bytes" and the plugin loader "binary".
        const loader = (type === "bytes" ? "binary" : type) as Bun.Loader;
        const known = given[path];
        if (known !== undefined) {
          if (path.endsWith(".wasm") && typeof known !== "string") verifyWasm(path, known);
          return { contents: known, loader };
        }
        if (!read) return undefined;
        const contents = await Bun.file(path).bytes();
        if (path.endsWith(".wasm")) verifyWasm(path, contents);
        read.set(path, contents);
        return { contents, loader };
      });
    },
  };
}

export interface Bundle {
  readonly entry: Bun.BuildArtifact;
  readonly metafileOutputs: ReadonlyMap<string, Bun.BuildMetafile["outputs"][string]>;
  /** With the entry. */
  readonly files: readonly Bun.BuildArtifact[];
  /** Absolute paths of the modules that ended up in it. */
  readonly modules: readonly string[];
  /** Absolute paths of all modules that were read, also those whose values were inlined or not used. */
  readonly inputs: readonly string[];
  /** With `externalEngine`: absolute paths of the engine's source files that the bundle imports from this process. */
  readonly engine: readonly string[];
  /**
   * Frozen bytes by absolute path for every used WASM binary. With `keepRead`, also includes source files read
   * from disk. Supply them as `files` to reuse the same inputs in subsequent passes.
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
}

export type ScriptEvidence =
  | {
      readonly stage: "bun";
      readonly inputs: readonly { readonly path: string; readonly bytes: number }[];
    }
  | { readonly stage: "unavailable" };

function sourceLabel(project: Project, input: string): string {
  if (isBuiltinModuleId(input)) return input;
  const file = resolve(input).replaceAll("\\", "/");
  const dependency = file.lastIndexOf("/node_modules/");
  if (dependency >= 0) return file.slice(dependency + 1);
  const label = canonicalModuleLabel(project, file);
  if (label.startsWith(".takten/") && label.endsWith(".ts")) {
    return "@project/" + label.slice(".takten/".length, -3);
  }
  return isAbsolute(label) ? "<external>/" + basename(label) : label;
}

/** Attribute only the Bun chunks linked into this script. Later transforms change its shipped size. */
export function scriptEvidence(
  project: Project,
  bundle: Pick<Bundle, "metafileOutputs">,
  chunks: readonly string[],
): ScriptEvidence {
  const sizes = new Map<string, number>();
  for (const chunk of chunks) {
    const output = bundle.metafileOutputs.get(chunk.replace(/^\.\//, ""));
    if (!output) return { stage: "unavailable" };
    for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
      if (bytesInOutput <= 0) continue;
      const path = sourceLabel(project, input);
      sizes.set(path, (sizes.get(path) ?? 0) + bytesInOutput);
    }
  }
  return {
    stage: "bun",
    inputs: topContributors([...sizes].map(([path, bytes]) => ({ path, bytes }))),
  };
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
  const toolEntries = new Set(entrySpecs.map((spec) => resolve(spec.path)));
  const externalEngine = options.externalEngine === true;
  const resolvedEngine = new Set<string>();
  const { plugins = [], ...targetOptions } = buildOptions(target, externalEngine);
  const dev = target === "web-dev" || target === "headless";
  const platform =
    target === "web-dev" ? "web" : target === "headless" ? "headless" : platformOf(target);
  const release = target !== "web-dev" && target !== "headless";
  const transformMode = target === "web-dev" ? "dev" : release ? "production" : undefined;
  const given: Record<string, string | Uint8Array> = {
    ...Object.fromEntries(options.files ?? []),
    ...Object.fromEntries(
      [...generated].map(([name, text]) => [generatedModule(project, name), text]),
    ),
    ...Object.fromEntries(entrySpecs.map((spec) => [spec.path, spec.source])),
  };
  const read = new Map<string, Uint8Array>();
  const warnings: Problem[] = [];
  const forbiddenNative: Problem[] = [];
  const result = await Bun.build({
    entrypoints: entrySpecs.map((spec) => spec.path),
    files: virtualFiles(given),
    format: "esm",
    jsx: { runtime: "automatic", importSource: "@takten/ui", development: dev },
    naming: { entry: options.entryNaming ?? "[name]-[hash].[ext]", chunk: "chunk-[hash].[ext]" },
    define: {
      "process.env.NODE_ENV": JSON.stringify(dev ? "development" : "production"),
      "import.meta.env.PLATFORM": JSON.stringify(platform),
      "import.meta.env.BUILD_ID": JSON.stringify(buildId),
      // Mini-game scripts have no module metadata at runtime. Code that reads
      // the whole record must see the same two values as direct field access.
      ...((target === "wechat" || target === "douyin") && {
        "import.meta.env": JSON.stringify({ PLATFORM: platform, BUILD_ID: buildId }),
      }),
      // Read by @takten/platform-services: a leaderboard without the script would be an empty canvas.
      ENGINE_OPEN_DATA_CONTEXT: JSON.stringify(
        (target === "wechat" || target === "douyin") &&
          project.config.openDataContext !== undefined,
      ),
      ...rendererDefines(platform, options),
      ENGINE_RENDER_DEBUG: JSON.stringify(dev),
      ENGINE_VFX_AUTHORING: JSON.stringify(dev),
      ...options.define,
    },
    metafile: true,
    ...targetOptions,
    ...(sourceMaps ? { sourcemap: "external" as const } : {}),
    ...(splitting ? (entrySpecs.length > 1 ? { splitting: true } : {}) : { splitting: false }),
    ...(options.minify === undefined ? {} : { minify: options.minify }),
    plugins: [
      ...(options.plugins ?? []),
      ...(target === "native" ? [forbidBrowserModulesPlugin(project, forbiddenNative, given)] : []),
      engineResolver(project, generated, {
        external: externalEngine,
        resolvedEngine,
        strictModules: options.strictModules ?? options.modules !== undefined,
        toolModules,
        toolEntries,
        allowServer: target === "headless",
      }),
      platformFiles(dirname(project.entry), platform, options.imports),
      wasmImports(),
      // The same spatial web entry also runs under the desktop WebView's strict CSP.
      ...(platform === "web" && options.graphics3D ? [pixiStaticCode()] : []),
      ...plugins,
      tsxAutoReactivePlugin({
        project,
        ...(transformMode !== undefined && { hotMountMode: transformMode }),
        platform,
        given,
        ...(options.keepRead ? { keepRead: read } : {}),
        warnings,
      }),
      ...(options.keepRead || options.files?.size
        ? [keepRead(options.keepRead ? read : undefined, given)]
        : []),
    ],
    throw: false,
  });
  if (forbiddenNative.length > 0) {
    throw new ProblemError(
      `[build] bundling ${project.root} for ${target} failed:\n${forbiddenNative.map((p) => p.message).join("\n")}`,
      forbiddenNative,
    );
  }
  if (!result.success) failBundle(project, target, result.logs);
  if (!result.metafile) throw new Error("[build] Bun.build produced no metafile");
  checkBundleOwnership(project, target, result.metafile, { toolEntries, toolModules });
  if (target === "native") checkForbiddenNativeMetafile(project, result.metafile, given);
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
  const retained = new Set(modules.map(normalizeModulePath));
  const wasmFiles = usedWasm(retained);
  if (externalEngine) {
    // External `@takten/*` packages bypass `wasmImports`, so Bun resolves their `.wasm` imports to real paths.
    for (const file of externalWasm) {
      wasmFiles.set(file, file);
    }
  }
  await Promise.all(
    [...wasmFiles.values()].map(async (file) => {
      const bytes = options.files?.get(file) ?? (await Bun.file(file).bytes());
      verifyWasm(file, bytes);
      read.set(file, bytes);
    }),
  );
  const metafileInputs = Object.keys(result.metafile.inputs).map((path) =>
    normalizeModulePath(path),
  );
  return {
    entries,
    metafileOutputs: new Map(
      Object.entries(result.metafile.outputs).map(([key, value]) => [normOut(key), value]),
    ),
    files,
    wasm: wasmFiles,
    modules: [...retained],
    inputs: [...new Set([...metafileInputs, ...engine, ...externalWasm])],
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

export function failBundle(
  project: Project,
  target: BundleTarget | ServerTarget,
  logs: readonly (BuildMessage | ResolveMessage)[],
): never {
  const details = logs.map(formatBuildLog).join("\n");
  throw new ProblemError(
    `[build] bundling ${project.root} for ${target} failed:\n${details}`,
    logs.map((log) => ({ ...buildLogProblem(project, log), target })),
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
  readonly read: Bundle["read"];
  readonly entry: Bun.BuildArtifact;
  readonly files: readonly Bun.BuildArtifact[];
  readonly sourceMaps: ReadonlyMap<string, Bun.BuildArtifact>;
  readonly metafile: Bun.BuildMetafile;
}

export interface ServerAotCompileOptions {
  readonly inputHashes?: Readonly<Record<string, string>>;
  readonly files?: Bundle["read"];
  /** Absolute path of the standalone executable to write. */
  readonly outfile: string;
  readonly buildId?: string;
  readonly modules?: ReadonlyMap<string, string>;
}

interface AotDiagnostic {
  readonly severity: "error" | "warning";
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

function mapAotLog(project: Project, log: BuildMessage | ResolveMessage): AotDiagnostic {
  const at = log.position;
  let file: string | undefined;
  let line: number | undefined;
  let column: number | undefined;
  if (at && at.line > 0) {
    file = problemFile(project, resolve(at.file));
    line = at.line;
    column = at.column;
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
  target: ServerTarget | "native",
  logs: readonly (BuildMessage | ResolveMessage)[],
): never {
  const diagnostics = logs.map((log) => mapAotLog(project, log));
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
  target: ServerTarget | "native",
  logs: readonly (BuildMessage | ResolveMessage)[],
): readonly Problem[] {
  return logs
    .filter(
      (log) => log.level === "error" || log.level === "warning" || (log.level as string) === "warn",
    )
    .map((log) => {
      const { severity, message, file, line, column } = mapAotLog(project, log);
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

function projectTsconfig(
  project: Project,
  files: Record<string, string | Uint8Array>,
): string | undefined {
  const path = join(project.root, "tsconfig.json");
  if (!existsSync(path)) return undefined;
  // A fresh checkout can extend the generated config before the editor or 'takten types' has run.
  // Keep the user's root options and supply the base alongside the virtual project modules.
  files[join(project.root, ".takten/tsconfig.json")] = JSON.stringify(
    generatedProjectConfig(project),
  );
  return path;
}

/**
 * Compiles a TypeScript server entry directly into a standalone executable for the current
 * platform with Bun's AOT compiler, preserving TypeScript type information for type-driven
 * AOT optimizations while resolving `@project/*` modules strictly in memory without writing
 * `.takten/` files.
 */
export async function compileServerAot(
  project: Project,
  target: ServerTarget,
  entryPath: string,
  options: ServerAotCompileOptions,
): Promise<{ readonly warnings: readonly Problem[] }> {
  const { buildId = NO_BUILD_ID } = options;
  const generated = new Map(options.modules);
  const files: Record<string, string | Uint8Array> = Object.fromEntries(
    [...generated].map(([name, text]) => [generatedModule(project, name), text]),
  );
  const tsconfig = projectTsconfig(project, files);
  const result = await Bun.build({
    entrypoints: [entryPath],
    ...(Object.keys(files).length > 0 ? { files } : {}),
    ...(tsconfig !== undefined && { tsconfig }),
    target: "bun",
    format: "esm",
    splitting: false,
    metafile: true,
    define: {
      TAKTEN_SERVER_INPUTS: JSON.stringify(options.inputHashes ?? {}),
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.BUILD_ID": JSON.stringify(buildId),
    },
    plugins: [
      engineResolver(project, generated, {
        strictModules: options.modules !== undefined,
        allowServer: true,
      }),
      toolsEffect(),
      ...(options.files ? [keepRead(undefined, Object.fromEntries(options.files))] : []),
    ],
    compile: {
      aot: true,
      outfile: options.outfile,
      autoloadDotenv: true,
    },
    throw: false,
  });
  if (!result.success) failAot(project, target, result.logs);
  if (!result.metafile) throw new Error("[build] Bun.build produced no metafile");
  checkBundleOwnership(project, target, result.metafile, "server");
  if (!existsSync(options.outfile)) {
    throw new Error(`[build] Bun AOT compiler did not write ${options.outfile}`);
  }
  return { warnings: aotProblems(project, target, result.logs) };
}

export interface NativeAotCompileOptions extends ReleaseInputs {
  /** Absolute path of the standalone executable to write. */
  readonly outfile: string;
  readonly wasm?: ReadonlyMap<string, Uint8Array>;
  readonly buildId?: string;
  readonly modules?: ReadonlyMap<string, string>;
  readonly toolModules?: ReadonlySet<string>;
  /** In-memory TypeScript entry source (defaults to reading `entryPath` from disk). */
  readonly entrySource?: string;
}

export interface NativeAotCompileResult {
  readonly warnings: readonly Problem[];
  readonly modules: readonly string[];
  readonly inputs: readonly string[];
  readonly imports: Bundle["imports"];
}

/**
 * Compiles a TypeScript native desktop game entry directly into a standalone executable with
 * Bun 1.5 AOT (`compile: { aot: true, trim: true, functionSource: false }`), rejecting
 * `pixi.js` and browser/DOM-only modules anywhere in the dependency graph.
 */
export async function compileNativeAot(
  project: Project,
  entryPath: string,
  options: NativeAotCompileOptions,
): Promise<NativeAotCompileResult> {
  const { buildId = NO_BUILD_ID } = options;
  const generated = new Map(options.modules);
  const toolModules = new Set(options.toolModules);
  const toolEntries = new Set([resolve(entryPath)]);
  const given: Record<string, string | Uint8Array> = {
    ...Object.fromEntries(options.files ?? []),
    ...Object.fromEntries(
      [...generated].map(([name, text]) => [generatedModule(project, name), text]),
    ),
    ...(options.entrySource !== undefined ? { [entryPath]: options.entrySource } : {}),
  };
  const forbiddenNative: Problem[] = [];
  const warnings: Problem[] = [];
  const generatedConfig = join(project.root, ".takten/tsconfig.json");
  const tsconfig =
    projectTsconfig(project, given) ?? (existsSync(generatedConfig) ? generatedConfig : undefined);
  const result = await Bun.build({
    entrypoints: [entryPath],
    ...(Object.keys(given).length > 0 ? { files: virtualFiles(given) } : {}),
    ...(tsconfig !== undefined && { tsconfig }),
    target: "bun",
    format: "esm",
    jsx: { runtime: "automatic", importSource: "@takten/ui", development: false },
    splitting: false,
    metafile: true,
    define: {
      "process.env.NODE_ENV": JSON.stringify("production"),
      "import.meta.env.PLATFORM": JSON.stringify("native"),
      ENGINE_VFX_AUTHORING: "false",
      "import.meta.env.BUILD_ID": JSON.stringify(buildId),
      ...rendererDefines("native", options),
    },
    plugins: [
      forbidBrowserModulesPlugin(project, forbiddenNative, given),
      engineResolver(project, generated, {
        strictModules: options.modules !== undefined,
        toolModules,
        toolEntries,
        allowServer: false,
      }),
      platformFiles(dirname(project.entry), "native", options.imports),
      wasmImports(options.wasm),
      toolsEffect(false, { allowPixi: false }),
      tsxAutoReactivePlugin({
        project,
        hotMountMode: "production",
        platform: "native",
        given,
        warnings,
        transpileJsxForAot: true,
      }),
      ...(options.files?.size ? [keepRead(undefined, given)] : []),
    ],
    compile: {
      aot: true,
      outfile: options.outfile,
      trim: true,
      functionSource: false,
    } as unknown as Bun.BuildConfig["compile"],
    throw: false,
  });
  if (forbiddenNative.length > 0) {
    throw new ProblemError(
      `[build] AOT compiling ${project.root} for native failed:\n${forbiddenNative.map((p) => p.message).join("\n")}`,
      forbiddenNative,
    );
  }
  if (!result.success) failAot(project, "native", result.logs);
  if (!existsSync(options.outfile)) {
    throw new Error(`[build] Bun AOT compiler did not write ${options.outfile}`);
  }
  if (!result.metafile) throw new Error("[build] Bun.build produced no metafile");
  checkBundleOwnership(project, "native", result.metafile, { toolEntries, toolModules });
  checkForbiddenNativeMetafile(project, result.metafile, given);
  const modules = [
    ...new Set(
      Object.values(result.metafile.outputs).flatMap((output) =>
        Object.entries(output.inputs)
          .filter(([, input]) => input.bytesInOutput > 0)
          .map(([file]) => normalizeModulePath(file)),
      ),
    ),
  ];
  const inputs = [...new Set(Object.keys(result.metafile.inputs).map(normalizeModulePath))];
  const imports: Bundle["imports"] = new Map(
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
  );
  return {
    warnings: [...warnings, ...aotProblems(project, "native", result.logs)],
    modules,
    inputs,
    imports,
  };
}

function canonicalModuleLabel(project: Project, absPath: string): string {
  const relProject = relative(project.root, absPath).replaceAll("\\", "/");
  if (relProject !== "" && relProject !== ".." && !relProject.startsWith("../")) {
    return relProject;
  }
  const relEngine = relative(ENGINE_ROOT, absPath).replaceAll("\\", "/");
  if (relEngine !== "" && relEngine !== ".." && !relEngine.startsWith("../")) {
    return `<takten>/${relEngine}`;
  }
  return problemFile(project, absPath);
}

async function normalizeServerArtifacts(
  project: Project,
  outputs: readonly Bun.BuildArtifact[],
  metafile: Bun.BuildMetafile,
): Promise<readonly Bun.BuildArtifact[]> {
  // Babel CommentLine.value excludes the leading `//`, so Bun's `// <key>` has value ` ${key}`.
  const commentMap = new Map<string, string>();
  for (const key of Object.keys(metafile.inputs)) {
    if (key === "bun" || key.startsWith("bun:") || key.startsWith("node:")) continue;
    commentMap.set(` ${key}`, ` ${canonicalModuleLabel(project, resolve(key))}`);
  }
  return await Promise.all(
    outputs.map(async (artifact) => {
      if (!/\.[cm]?js$/i.test(artifact.path) || commentMap.size === 0) return artifact;
      const text = await artifact.text();
      const ast = parse(text, { sourceType: "module" });
      const edits: Array<{ readonly start: number; readonly end: number; readonly value: string }> =
        [];
      for (const comment of ast.comments ?? []) {
        if (comment.type !== "CommentLine") continue;
        if (typeof comment.start !== "number" || typeof comment.end !== "number") continue;
        const replacement = commentMap.get(comment.value);
        if (replacement !== undefined && replacement !== comment.value) {
          edits.push({ start: comment.start, end: comment.end, value: `//${replacement}` });
        }
      }
      if (edits.length === 0) return artifact;
      edits.sort((a, b) => a.start - b.start);
      let normalized = "";
      let cursor = 0;
      for (const edit of edits) {
        normalized += text.slice(cursor, edit.start) + edit.value;
        cursor = edit.end;
      }
      normalized += text.slice(cursor);
      const blob = new Blob([normalized], { type: artifact.type });
      return Object.assign(blob, {
        path: artifact.path,
        kind: artifact.kind,
        hash: artifact.hash,
        loader: artifact.loader,
        sourcemap: artifact.sourcemap,
      }) as unknown as Bun.BuildArtifact;
    }),
  );
}

/**
 * Bundles a project's Bun server entry (`server`, `api`, or `game-server`) with `@project/migrations.gen`
 * compiled strictly in memory, without reading or mutating workspace `.takten/` when `modules` is passed.
 */
export async function bundleServer(
  project: Project,
  target: ServerTarget,
  entryPath: string,
  options: Pick<BundleOptions, "buildId" | "modules" | "sourceMaps" | "files"> & {
    readonly inputHashes?: Readonly<Record<string, string>>;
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
  const read = new Map(options.files);
  const result = await Bun.build({
    entrypoints: [entryPath],
    ...(Object.keys(files).length > 0 ? { files } : {}),
    target: "bun",
    format: "esm",
    naming: { entry: "server.[ext]", chunk: "chunk-[hash].[ext]" },
    splitting: false,
    metafile: true,
    define: {
      TAKTEN_SERVER_INPUTS: JSON.stringify(options.inputHashes ?? {}),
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
      keepRead(read, { ...Object.fromEntries(read), ...files }),
    ],
    throw: false,
  });
  if (!result.success) failBundle(project, target, result.logs);
  if (!result.metafile) throw new Error("[build] Bun.build produced no metafile");
  checkBundleOwnership(project, target, result.metafile, "server");
  if (provideDocuments) {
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
        files: read,
        ...(options.modules && { modules: options.modules }),
      });
    }
  }
  const normalizedFiles = await normalizeServerArtifacts(
    project,
    result.outputs.filter((output) => output.kind !== "sourcemap"),
    result.metafile,
  );
  const entry = normalizedFiles.find((output) => output.kind === "entry-point");
  if (!entry)
    throw new Error(`[build] Bun.build produced no entry output for ${target} (${entryPath})`);
  return {
    entry,
    read,
    files: normalizedFiles,
    sourceMaps: collectSourceMaps(result.outputs),
    metafile: result.metafile,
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
  const { entries, ...rest } = await bundleCodeEntries(
    project,
    target,
    [{ key: "main", path: generatedEntry(project, target), source }],
    options,
  );
  const entry = entries.get("main");
  if (!entry) throw new Error("[build] Bun.build produced no entry point");
  return { entry, ...rest };
}

/**
 * The entry needs the paths of the modules it actually uses. Freeze inputs beyond the game hash
 * (including replay authoring and input scripts) before publishing those paths in the second pass.
 */
export async function bundleLoose(
  project: Project,
  target: "web-dev" | "headless",
  assets: PublishedAssets,
  locate: (path: string) => string,
  entry: (published: PublishedAssets) => string,
  options: BundleOptions,
): Promise<Bundle> {
  const first = await bundleCode(project, target, entry(assets), { ...options, keepRead: true });
  if (first.wasm.size === 0) return first;
  const published = withFiles(assets, first.wasm.keys(), locate);
  const files = new Map([...(options.files ?? []), ...first.read]);
  const bundle = await bundleCode(project, target, entry(published), {
    ...options,
    files,
    imports: first.imports,
  });
  return { ...bundle, read: first.read };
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
  renderer: ReleaseInputs,
  modules?: ReadonlyMap<string, string>,
  workerId?: string,
): Promise<string> {
  const hasher = new Bun.CryptoHasher("sha256").update(target);
  if (workerId) hasher.update(workerId);
  for (const source of sources) {
    const options = {
      buildId: NO_BUILD_ID,
      splitting: false,
      // Strip Bun's absolute module comments without renaming identifiers by frequency.
      ...(target === "native" && { minify: { whitespace: true } }),
      ...renderer,
      ...(modules !== undefined && { modules }),
    };
    const { entry, wasm, read } = await bundleCode(project, target, source, options);
    hashWasm(hasher.update(await entry.arrayBuffer()), wasm, read);
  }
  return hasher.digest("hex").slice(0, 16);
}
