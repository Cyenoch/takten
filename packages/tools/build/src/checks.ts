import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { sceneAssets, type AssetValue } from "@takten/scene/runtime";
import {
  definePlugin,
  ENGINE_ROOT,
  enginePackageDir,
  isMiniGameTarget,
  miniGameConfig,
  platformOf,
  pluginFile,
  problemFile,
  toolPackageFolders,
  type MiniGameTarget,
  type Project,
} from "@takten/tools-host";
import { Effect, Layer } from "effect";
import { transform } from "esbuild";

import { AssetsServiceKey, scanAssets, scenesInSubpackages, subpackageOf } from "./assets";
import { authoringFile } from "./authoring";
import { sizeProblems } from "./budget";
import { BuildServiceKey, type BuildOutput, type CheckResult } from "./build";
import { formatPlace } from "./configuredGame";
import { generatedEntry, generatedModule } from "./engineResolver";
import { managedLocaleFiles, validateProjectSceneMessages } from "./i18n";
import { parseMiniGameAppid } from "./miniGame";
import { failedConfigure, missingPlugins, wrongTarget } from "./missingPlugins";
import { newerCode } from "./newerCode";
import { checkTargetOverlayLeaks, decodeTextEscapes } from "./overlayGate";
import { validateTargetOverrides } from "./overrides";
import { sourceFiles } from "./references";
import { discoverProjectShaders } from "./shaders";

/**
 * File types the hosts accept; anything else is dropped or rejected on upload.
 * WeChat: https://servicewechat.com/wxa/ci/getwhiteextlist ("game").
 * Douyin: the "bytedance-mini-game" development guide on developer.open-douyin.com. Both read in December 2026.
 */
const UPLOADABLE: Readonly<Record<MiniGameTarget, ReadonlySet<string>>> = {
  wechat: new Set(
    (
      ".png .jpg .jpeg .gif .svg .js .json .cer .obj .dae .fbx .mtl .stl .3ds .mp3 .pvr .wav .plist .ttf .fnt .gz " +
      ".ccz .m4a .mp4 .bmp .atlas .swf .ani .part .proto .bin .sk .mipmaps .txt .zip .ogg .silk .dbbin .dbmv .etc " +
      ".lmat .lm .ls .lh .lani .lav .lsani .ltc .csv .scene .prefab .lml .lmani .ktx .dds .xml .aac .pkm .skel .cur " +
      ".ico .wasm .br .gltf .glb .astc .dat .tt .xnet .pem"
    ).split(" "),
  ),
  douyin: new Set(
    (
      ".png .jpg .jpeg .gif .svg .js .json .cer .mp3 .aac .m4a .mp4 .wav .flac .ape .ogg .wma .midi .ogv .webm .mkv " +
      ".ttc .ttf .woff .otf .obj .dae .fbx .mtl .stl .3ds .pvr .plist .fnt .gz .ccz .bmp .atlas .swf .ani .part " +
      ".proto .bin .sk .mipmaps .txt .zip .tt .map .silk .dbbin .dbmv .etc .lmat .lm .ls .lh .lani .lav .lsani .ltc " +
      ".xml .pkm .scene .csv .prefab .mesh .astc .wasm .br .heic .ico .cur .dat .dds .glb .gltf .ktx .lmani .lml .skel"
    ).split(" "),
  ),
};

/** esbuild knows which names are the globals, and not a method, a parameter or part of a text. */
const EVAL = "__ENGINE_EVAL__";
const FUNCTION = "__ENGINE_FUNCTION__";
const MARK_GLOBALS = Object.fromEntries(
  ["", "globalThis.", "window.", "self."].flatMap((owner) => [
    [`${owner}eval`, EVAL],
    [`${owner}Function`, FUNCTION],
  ]),
);
/** `x instanceof Function` is harmless. */
const DYNAMIC_CODE = new RegExp(`${EVAL}|${FUNCTION}(?:\\?\\.)?\\(`);

/** Files that are dropped or rejected on upload, and scripts the hosts would run without our checks. */
function rejectedAssets({ project, target, files }: BuildOutput): string[] {
  const platform = platformOf(target);
  if (!isMiniGameTarget(platform)) return [];
  const rejected = files.filter(({ path, asset }) => {
    if (asset === undefined) return false;
    const type = extname(path).toLowerCase();
    return type === ".js" || !UPLOADABLE[platform].has(type);
  });
  if (rejected.length === 0) return [];
  const list = rejected.map(({ asset }) => `  ${join(project.assetsDir, asset ?? "")}`).join("\n");
  return [
    `${target} does not accept these files as assets; the plugin "@takten/build/images" converts images, and scripts belong in the source folder:\n${list}`,
  ];
}

/** Targets that forbid `eval` and `new Function` (mini games and strict-CSP builds). */
async function dynamicCode({ target, dir, files }: BuildOutput): Promise<string[]> {
  if (!isMiniGameTarget(target)) return [];
  const problems: string[] = [];
  for (const { path } of files.filter((file) => file.path.endsWith(".js"))) {
    const source = await Bun.file(join(dir, path)).text();
    const { code } = await transform(source, { define: MARK_GLOBALS, charset: "utf8" });
    const found = DYNAMIC_CODE.exec(code);
    if (!found) continue;
    const around = code
      .slice(Math.max(0, found.index - 60), found.index + 60)
      .replaceAll(EVAL, "eval")
      .replaceAll(FUNCTION, "Function");
    problems.push(`${path} builds code from strings, which ${target} forbids, near: ${around}`);
  }
  return problems;
}

function sizes({ project, target, files }: BuildOutput) {
  const platform = platformOf(target);
  return isMiniGameTarget(platform) ? sizeProblems(project, platform, files) : [];
}

/**
 * Authoring files, table schemas, i18n compilers, raw CSV/ICU parsers, and direct business imports
 * of host-only `.takten/tables.data.ts` must never enter a device bundle.
 */
function toolsCode({ project, modules, inputs, imports }: BuildOutput): string[] {
  const authPath = authoringFile(project);
  const own = existsSync(authPath) ? realpathSync(authPath) : undefined;
  const folder = join(realpathSync(project.root), "plugins/");
  const plugins = new Set(
    project.config.plugins.flatMap(({ use }) => {
      const file = pluginFile(project, use);
      return file === undefined ? [] : [realpathSync(file)];
    }),
  );
  const tablesSchemaPath = project.config.tables
    ? resolve(project.root, project.config.tables.schema)
    : undefined;
  const realTablesSchema =
    tablesSchemaPath && existsSync(tablesSchemaPath) ? realpathSync(tablesSchemaPath) : undefined;
  const managedRawFiles = new Set<string>();
  for (const rel of managedLocaleFiles(project)) {
    const abs = resolve(project.root, rel);
    managedRawFiles.add(existsSync(abs) ? realpathSync(abs) : abs);
  }
  if (project.config.tables) {
    const tableDir = project.config.tables.dir.replace(/^\/+|\/+$/g, "");
    for (const rel of new Bun.Glob(`${tableDir}/*.csv`).scanSync({ cwd: project.root })) {
      const abs = resolve(project.root, rel);
      managedRawFiles.add(existsSync(abs) ? realpathSync(abs) : abs);
    }
  }
  for (const rel of discoverProjectShaders(project)) {
    const abs = resolve(project.root, rel);
    managedRawFiles.add(existsSync(abs) ? realpathSync(abs) : abs);
  }

  const toolDirs = toolPackageFolders();
  const buildRuntimeDir = realpathSync(resolve(import.meta.dir, "runtime"));
  const inToolPackage = (realPath: string): boolean =>
    toolDirs.some((dir) => realPath === dir || realPath.startsWith(`${dir}/`));

  const isForbiddenInput = (file: string): boolean => {
    const normalized = file.replaceAll("\\", "/");
    const realFile = existsSync(file) ? realpathSync(file) : file;
    return (
      (own !== undefined && file === own) ||
      file.startsWith(folder) ||
      plugins.has(file) ||
      (realTablesSchema !== undefined && realFile === realTablesSchema) ||
      managedRawFiles.has(realFile) ||
      (!realFile.startsWith(`${buildRuntimeDir}/`) && inToolPackage(realFile)) ||
      normalized.includes("/features/tables/src/schema") ||
      normalized.includes("/features/i18n/src/compiler") ||
      normalized.endsWith("/features/i18n/src/message.ts") ||
      (file.startsWith(ENGINE_ROOT) &&
        file.endsWith("/src/authoring.ts") &&
        !file.endsWith("/scene/src/authoring.ts"))
    );
  };

  const allChecked = [...new Set([...modules, ...inputs])];
  const found = allChecked.filter(isForbiddenInput);
  const problems: string[] = [];
  if (found.length > 0) {
    const list = found.map((file) => `  ${file}`).join("\n");
    problems.push(
      `the game imports files that are only for tools/authoring (schema/compiler/parser); move runtime data to generated modules:\n${list}`,
    );
  }

  // Only the generated host entrypoint (`.takten/main.ts`) may import `.takten/tables.data.ts`.
  const hostEntry = generatedEntry(project);
  const tablesDataFile = generatedModule(project, "tables.data");
  const realTablesData = existsSync(tablesDataFile) ? realpathSync(tablesDataFile) : tablesDataFile;
  const badImporters: string[] = [];
  for (const [importer, targets] of imports) {
    if (importer === hostEntry) continue;
    for (const [spec, resolved] of targets) {
      const resolvedReal = existsSync(resolved) ? realpathSync(resolved) : resolved;
      if (
        resolvedReal === realTablesData ||
        spec === "@project/tables.data" ||
        spec === "@project/tables.data.ts" ||
        spec.endsWith("/.takten/tables.data") ||
        spec.endsWith("/.takten/tables.data.ts")
      ) {
        badImporters.push(problemFile(project, importer));
      }
    }
  }
  if (badImporters.length > 0) {
    problems.push(
      `business source code must not import .takten/tables.data.ts directly (read via app.get(Tables) and @project/tables):\n${badImporters.map((f) => `  ${f}`).join("\n")}`,
    );
  }

  return problems;
}

/** Validates every scene/prefab `Text2D` (`message === true`) key & JSON `params` against the frozen i18n contract. */
function sceneMessageContracts({
  project,
  target,
  scenes,
  i18n,
}: BuildOutput): Promise<CheckResult[]> {
  return validateProjectSceneMessages(project, target, scenes, i18n);
}

/** `inline:`, `system:` and the like: not files. */
const SCHEME = /^[a-z][\w-]*:/;

/**
 * Clips and other data files that name files which do not exist, and scenes whose assets do not exist or are not there
 * when they are entered. Those of a subpackage may use it
 * and the main package; the first scene only the latter. For the rest of the scenes it depends on what the game loads
 * before.
 */
function sceneAssetsThere(
  { project, scenes, namedByData, files }: BuildOutput,
  fileKinds: ReadonlySet<string>,
): CheckResult[] {
  const { startScene } = project.config;
  const inSubpackages = scenesInSubpackages(project);
  const shipped = new Set([
    ...scanAssets(project).map(({ path }) => path),
    // Plugins can make some.
    ...files.flatMap(({ asset }) => asset ?? []),
  ]);
  // `sheet.png#xywh=...` is a part of the file.
  const fileOf = (name: string) => name.replace(/#.*$/, "");
  const notThere = (path: string) =>
    `${path}, which is not in ${problemFile(project, project.assetsDir)}`;
  const problemOf = (file: string, { asset: kind, path: name }: AssetValue): string | undefined => {
    if (SCHEME.test(name)) return undefined;
    const path = fileOf(name);
    if (!shipped.has(path)) {
      // Names of other kinds are not paths, e.g. the key of a text.
      const isFile = fileKinds.has(kind) || path.endsWith(".json");
      return isFile ? notThere(path) : undefined;
    }
    const own = inSubpackages[file];
    if (own === undefined && file !== startScene) return undefined;
    const there = subpackageOf(project, path);
    if (there === null || there === own) return undefined;
    const where = own === undefined ? "starts the game" : `is in the subpackage "${own}"`;
    return `${path} of the subpackage "${there}", which may not be loaded then, because the scene ${where}`;
  };
  const inData = namedByData.flatMap(({ file, path, asset, projectRelative }): CheckResult[] => {
    if (projectRelative) {
      if (Object.hasOwn(scenes, asset) && scenes[asset]?.root !== undefined) return [];
      return [
        {
          severity: "error",
          file,
          path,
          message: `it uses ${asset}, which is not a compiled prefab`,
        },
      ];
    }
    if (SCHEME.test(asset) || shipped.has(fileOf(asset))) return [];
    return [{ severity: "error", file, path, message: `it uses ${notThere(fileOf(asset))}` }];
  });
  const inScenes = Object.values(scenes).flatMap((scene) =>
    scene.entities.flatMap((entity) =>
      sceneAssets([{ ...scene, entities: [entity] }]).flatMap((asset) => {
        const problem = problemOf(scene.file, asset);
        if (problem === undefined) return [];
        const message = `entity "${entity.id}" uses ${problem}`;
        return [{ severity: "error" as const, file: scene.file, entity: entity.id, message }];
      }),
    ),
  );
  return [...inScenes, ...inData];
}

/** The hosts refuse them on phones, where nobody sees why. */
function secureRemoteUrl({ project, release, target }: BuildOutput): CheckResult[] {
  const { remoteUrl, subpackages } = project.config;
  const used =
    isMiniGameTarget(platformOf(target)) && Object.values(subpackages).some(({ remote }) => remote);
  if (!release || !used || remoteUrl?.startsWith("https://")) return [];
  return [
    {
      severity: "error",
      message: `players cannot download from ${remoteUrl}; ${target} only allows https://`,
      file: "takten.json",
      path: "/remoteUrl",
    },
  ];
}

/** Shader files without `wgsl`, with the place for a problem. */
async function shaderFilesWithoutWgsl(project: Project): Promise<string[]> {
  const found: string[] = [];
  for (const { path, file } of scanAssets(project).filter((a) => a.path.endsWith(".shader.json"))) {
    const at = problemFile(project, file);
    let def: unknown;
    try {
      def = await Bun.file(file).json();
    } catch (cause) {
      throw new Error(`[build] ${at} is not valid JSON: ${(cause as Error).message}`, { cause });
    }
    const { name = path, wgsl } = def as { name?: string; wgsl?: unknown };
    if (wgsl === undefined) found.push(`"${name}" (${at})`);
  }
  return found;
}

/** WebGPU is only for the web, and there every shader needs WGSL. Not a reason to fall back: the game is wrong. */
async function webGPUShaders({
  project,
  target,
  render,
  configured,
}: BuildOutput): Promise<CheckResult[]> {
  const { webGPU, unused, withoutWgsl } = render;
  const platform = platformOf(target);
  // Otherwise it is not known what the game would have asked for.
  const isDecided = !configured.failure || configured.pixiRender.length > 0;
  if (unused !== undefined && platform === "web" && isDecided) {
    return [
      {
        severity: "warning",
        file: unused,
        message:
          'the code says "webgpu", but pixiRender() did not get it when the build called configure(), so this release has no WebGPU and does not start for a player for whom the code decides otherwise',
        fix: 'give backend: "webgpu" with fallback: "webgl2" and let the engine find out what works',
      },
    ];
  }
  if (webGPU === undefined) return [];
  const { file, line } = webGPU;
  const place = { file, ...(line !== undefined && { line }) };
  if (platform !== "web") {
    return [
      {
        severity: "error",
        ...place,
        message: `pixiRender() is given backend: "webgpu", and ${target} has no WebGPU`,
        fix: 'give it only where import.meta.env.PLATFORM is "web"',
      },
    ];
  }
  const missing = [
    ...withoutWgsl.map((shader) => `"${shader.name}" (${formatPlace(shader)})`),
    ...(await shaderFilesWithoutWgsl(project)),
  ];
  if (missing.length === 0) return [];
  return [
    {
      severity: "error",
      ...place,
      message: `backend: "webgpu" needs "wgsl" in every shader, and these have none:\n${missing.map((m) => `  ${m}`).join("\n")}`,
      fix: "add the same effect in WGSL as `wgsl`, see the README of @takten/render",
    },
  ];
}

function targetOverridesCheck({ project, target }: BuildOutput): CheckResult[] {
  const basePaths = new Set(scanAssets(project).map(({ path }) => path));
  return validateTargetOverrides(project, basePaths, platformOf(target)).map(
    ({ code: _code, target: _target, stack: _stack, severity, ...rest }) => ({
      ...rest,
      severity: severity === "warning" ? ("warning" as const) : ("error" as const),
    }),
  );
}

/** Rejects whitespace-only `appid` and any case/whitespace variant of Mini Program `"touristappid"` on mini-game targets. */
function miniGameAppidCheck({ project, target }: BuildOutput): CheckResult[] {
  const platform = platformOf(target);
  if (!isMiniGameTarget(platform)) return [];
  const parsed = parseMiniGameAppid(miniGameConfig(project, platform).appid, platform);
  if (parsed.kind !== "invalid") return [];
  return [
    {
      severity: "error",
      file: "takten.json",
      path: `/targets/${platform}/appid`,
      message:
        parsed.reason === "blank"
          ? `"targets.${platform}.appid" cannot be empty or whitespace-only; omit it or set a valid appid`
          : `"${parsed.raw}" ("touristappid") is for WeChat Mini Programs and breaks Mini Games; omit "targets.${platform}.appid" for local testing or set a real Mini Game appid`,
    },
  ];
}

const SERVER_PERSISTENCE_MODULES = new Set([
  "Redis",
  "PersistedQueue",
  "PersistedCache",
  "UserDirectories",
]);

function serverTargetsForProject(project: Project): {
  readonly serverEntries: ReadonlySet<string>;
  readonly serverDirs: ReadonlySet<string>;
  readonly taktenDir: string;
} {
  const realOf = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path));
  const serverEntries = new Set<string>();
  const serverDirs = new Set<string>();
  const projectRoot = realOf(project.root);
  const clientEntryDir = dirname(realOf(project.entry));

  const addServerEntry = (relPath: string | undefined) => {
    if (!relPath) return;
    const absEntry = realOf(resolve(project.root, relPath));
    serverEntries.add(absEntry);
    const dir = dirname(absEntry);
    if (
      dir !== projectRoot &&
      dir !== clientEntryDir &&
      !realOf(project.entry).startsWith(`${dir}${sep}`)
    ) {
      serverDirs.add(dir);
    }
  };

  const serverCfg = project.config.server as
    | { readonly entry?: string; readonly apiEntry?: string; readonly gameEntry?: string }
    | undefined;
  if (serverCfg) {
    addServerEntry(serverCfg.entry);
    addServerEntry(serverCfg.apiEntry);
    addServerEntry(serverCfg.gameEntry);
  }

  const defaultServerDir = realOf(join(project.root, "src/server"));
  if (
    defaultServerDir !== clientEntryDir &&
    !realOf(project.entry).startsWith(`${defaultServerDir}${sep}`)
  ) {
    serverDirs.add(defaultServerDir);
  }

  return { serverEntries, serverDirs, taktenDir: realOf(join(project.root, ".takten")) };
}

function classifyServerLeakTarget(
  specOrPath: string,
  resolvedPath: string | undefined,
  serverPkgDir: string,
  targets: ReturnType<typeof serverTargetsForProject>,
  realOf: (path: string) => string,
): string | undefined {
  const checkExternalSpecifier = (value: string): string | undefined => {
    if (value === "bun" || value.startsWith("bun:")) {
      return `Bun runtime module "${value}"`;
    }
    if (value.startsWith("node:")) {
      return `Node builtin "${value}"`;
    }
    if (value === "@takten/server" || value.startsWith("@takten/server/")) {
      return `server package "${value}"`;
    }
    if (value === "@effect/platform-bun" || value.startsWith("@effect/platform-bun/")) {
      return `Bun platform package "${value}"`;
    }
    if (value === "effect/sql" || value.startsWith("effect/sql/")) {
      return `server SQL module "${value}"`;
    }
    if (
      value === "effect/persistence" ||
      [...SERVER_PERSISTENCE_MODULES].some(
        (mod) =>
          value === `effect/persistence/${mod}` || value.startsWith(`effect/persistence/${mod}.`),
      )
    ) {
      return `server persistence module "${value}"`;
    }
    if (
      value === "@project/migrations.gen" ||
      value === "@project/migrations.gen.ts" ||
      value === "@project/services" ||
      value.startsWith("@project/services.")
    ) {
      return `generated server module "${value}"`;
    }
    return undefined;
  };

  const specHit = checkExternalSpecifier(specOrPath);
  if (specHit !== undefined) return specHit;

  const isExternalOrUnresolved =
    resolvedPath === undefined || resolvedPath === specOrPath || !isAbsolute(resolvedPath);
  if (isExternalOrUnresolved && isBuiltin(specOrPath)) {
    return `Node builtin "${specOrPath}"`;
  }

  const candidate = resolvedPath ?? specOrPath;
  const resolvedSpecHit = checkExternalSpecifier(candidate);
  if (resolvedSpecHit !== undefined) return resolvedSpecHit;

  const normCandidate = candidate.replaceAll("\\", "/");
  if (/\/\.takten\/(?:migrations\.gen(?:\.[^/]+)?|services(?:\.[^/]+)?)$/.test(normCandidate)) {
    return `generated server file "${candidate}"`;
  }
  if (/[/\\]@effect[/\\]platform-bun(?:[/\\]|$)|[/\\]@effect\+platform-bun@/.test(candidate)) {
    return `"@effect/platform-bun"`;
  }
  if (/[/\\]effect[/\\](?:dist|src)[/\\]sql(?:[/\\]|$)/.test(candidate)) {
    return `server SQL module "${candidate}"`;
  }
  if (
    /[/\\]effect[/\\](?:dist|src)[/\\]persistence[/\\](?:index|Redis|PersistedQueue|PersistedCache|UserDirectories)(?:\.[cm]?[jt]s)?$/.test(
      candidate,
    )
  ) {
    return `server persistence module "${candidate}"`;
  }

  const realCandidate = realOf(candidate);
  if (realCandidate === serverPkgDir || realCandidate.startsWith(`${serverPkgDir}${sep}`)) {
    return `@takten/server (${realCandidate})`;
  }
  if (targets.taktenDir && realCandidate.startsWith(`${targets.taktenDir}${sep}`)) {
    const rel = realCandidate.slice(targets.taktenDir.length + 1).replaceAll("\\", "/");
    if (/^(?:migrations\.gen(?:\.[^/]+)?|services(?:\.[^/]+)?)$/.test(rel)) {
      return `.takten/${rel}`;
    }
  }
  if (targets.serverEntries.has(realCandidate)) {
    return `server entry "${realCandidate}"`;
  }
  for (const dir of targets.serverDirs) {
    if (realCandidate === dir || realCandidate.startsWith(`${dir}${sep}`)) {
      return `server entry directory "${dir}"`;
    }
  }
  if (/\.server\.[cm]?[jt]sx?$/i.test(realCandidate)) {
    return `server-only module "${realCandidate}"`;
  }
  return undefined;
}

/**
 * Audits all client builds (`web`, `wechat`, `douyin`) for zero server-only or Bun/Node leaks,
 * including `external` import edges preserved by `bundle.ts`.
 */
export function serverLeakCheck({
  project,
  target,
  modules,
  inputs,
  imports,
}: BuildOutput): CheckResult[] {
  const realCache = new Map<string, string>();
  const realOf = (path: string): string => {
    let hit = realCache.get(path);
    if (hit === undefined) {
      hit = existsSync(path) ? realpathSync(path) : resolve(path);
      realCache.set(path, hit);
    }
    return hit;
  };
  const serverPkgDir = realOf(enginePackageDir("@takten/server") ?? join(ENGINE_ROOT, "server"));
  const targets = serverTargetsForProject(project);
  const results: CheckResult[] = [];
  const seen = new Set<string>();

  const pushViolation = (importer: string | undefined, targetLabel: string, reason: string) => {
    const file = importer && isAbsolute(importer) ? problemFile(project, importer) : undefined;
    const key = `${file ?? "<bundle>"}::${targetLabel}::${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      severity: "error",
      ...(file !== undefined && { file }),
      message: `${file ? `${file}: ` : ""}client ${target} build must not import ${reason} (${targetLabel})`,
      fix: "move server-only logic to the server entry, share only pure types via `import type`, and use `@takten/api-client` on the client",
    });
  };

  const nativePlatformFile = realOf(join(ENGINE_ROOT, "platform", "src", "native.ts"));
  const allowedNativeBuiltins = new Set([
    "bun:ffi",
    "bun:wrap",
    "node:fs",
    "node:fs/promises",
    "node:os",
    "node:path",
    "node:util",
    "node:zlib",
  ]);
  const isAllowedNativeBuiltinEdge = (importer: string | undefined, spec: string): boolean => {
    if (target !== "native") return false;
    if (spec === "bun:wrap") return true;
    if (!allowedNativeBuiltins.has(spec)) return false;
    if (importer === undefined) return false;
    const realImporter = realOf(importer);
    if (realImporter === nativePlatformFile) return true;
    // Bun's `target: "bun"` selects conditional "node"/"bun" exports inside third-party packages.
    return spec.startsWith("node:") && /(?:^|[/\\])node_modules(?:[/\\]|$)/.test(realImporter);
  };

  const reportedTargets = new Set<string>();
  const allowedVirtualTargets = new Set<string>();
  for (const [importer, specs] of imports) {
    for (const [spec, resolved] of specs) {
      if (isAllowedNativeBuiltinEdge(importer, spec)) {
        allowedVirtualTargets.add(spec);
        if (resolved) allowedVirtualTargets.add(resolved);
        continue;
      }
      const reason = classifyServerLeakTarget(spec, resolved, serverPkgDir, targets, realOf);
      if (reason === undefined) continue;
      reportedTargets.add(spec);
      if (resolved) reportedTargets.add(resolved);
      pushViolation(importer, spec, reason);
    }
  }

  for (const filePath of new Set([...modules, ...inputs])) {
    const reason = classifyServerLeakTarget(filePath, filePath, serverPkgDir, targets, realOf);
    if (reason === undefined) continue;
    const isVirtualBuiltin =
      filePath === "bun" || filePath.startsWith("bun:") || filePath.startsWith("node:");
    if (
      isVirtualBuiltin &&
      (reportedTargets.has(filePath) || allowedVirtualTargets.has(filePath))
    ) {
      continue;
    }
    pushViolation(
      isVirtualBuiltin ? undefined : filePath,
      isVirtualBuiltin ? filePath : problemFile(project, filePath),
      reason,
    );
  }

  return results;
}

interface JsToken {
  readonly kind: "ident" | "punct" | "string";
  readonly text: string;
  readonly line: number;
}

const RPC_REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "else",
  "do",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "yield",
  "await",
  "of",
]);

const isJsIdentStart = (code: number): boolean =>
  (code >= 65 && code <= 90) ||
  (code >= 97 && code <= 122) ||
  code === 95 ||
  code === 36 ||
  code > 0x7f;

const isJsIdentPart = (code: number): boolean => isJsIdentStart(code) || (code >= 48 && code <= 57);

/** Tokenizes JS/TS source with 1-based line numbers while skipping comments, regexes, and string contents. */
function scanJsTokens(source: string): JsToken[] {
  const tokens: JsToken[] = [];
  const len = source.length;
  let i = 0;
  let line = 1;
  let canStartRegex = true;
  let afterDot = false;

  const advance = (count = 1) => {
    for (let k = 0; k < count && i < len; k += 1) {
      if (source[i] === "\n") line += 1;
      i += 1;
    }
  };

  const scanQuoted = (quote: string) => {
    const startLine = line;
    i += 1;
    let raw = "";
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        const next = source[i + 1] ?? "";
        if (next === "\n") line += 1;
        raw += ch + next;
        i += next === "" ? 1 : 2;
        continue;
      }
      if (ch === quote) {
        i += 1;
        break;
      }
      if (ch === "\n") {
        line += 1;
        i += 1;
        break;
      }
      raw += ch;
      i += 1;
    }
    tokens.push({ kind: "string", text: decodeTextEscapes(raw), line: startLine });
    canStartRegex = false;
    afterDot = false;
  };

  const scanRegex = () => {
    i += 1;
    let inCharClass = false;
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        const next = source[i + 1] ?? "";
        if (next === "\n") line += 1;
        i += next === "" ? 1 : 2;
        continue;
      }
      if (ch === "\n") {
        line += 1;
        i += 1;
        break;
      }
      if (ch === "[") {
        inCharClass = true;
        i += 1;
        continue;
      }
      if (ch === "]" && inCharClass) {
        inCharClass = false;
        i += 1;
        continue;
      }
      if (ch === "/" && !inCharClass) {
        i += 1;
        while (i < len && isJsIdentPart(source.charCodeAt(i))) i += 1;
        break;
      }
      i += 1;
    }
    canStartRegex = false;
    afterDot = false;
  };

  const scanTemplate = () => {
    const startLine = line;
    i += 1;
    let raw = "";
    let hasInterpolation = false;
    while (i < len) {
      const ch = source[i]!;
      if (ch === "\\") {
        const next = source[i + 1] ?? "";
        if (next === "\n") line += 1;
        if (!hasInterpolation) raw += ch + next;
        i += next === "" ? 1 : 2;
        continue;
      }
      if (ch === "`") {
        tokens.push({
          kind: "string",
          text: hasInterpolation ? "" : decodeTextEscapes(raw),
          line: startLine,
        });
        i += 1;
        canStartRegex = false;
        afterDot = false;
        return;
      }
      if (ch === "$" && source[i + 1] === "{") {
        hasInterpolation = true;
        tokens.push({ kind: "string", text: "", line: startLine });
        i += 2;
        canStartRegex = true;
        afterDot = false;
        let braceDepth = 1;
        while (i < len && braceDepth > 0) {
          const inner = source[i]!;
          if (inner === "{") {
            tokens.push({ kind: "punct", text: "{", line });
            braceDepth += 1;
            canStartRegex = true;
            afterDot = false;
            i += 1;
          } else if (inner === "}") {
            braceDepth -= 1;
            if (braceDepth > 0) tokens.push({ kind: "punct", text: "}", line });
            i += 1;
          } else {
            stepToken();
          }
        }
        continue;
      }
      if (!hasInterpolation) raw += ch;
      advance(1);
    }
    canStartRegex = false;
    afterDot = false;
  };

  const stepToken = () => {
    const ch = source[i]!;
    const code = source.charCodeAt(i);
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance(1);
      return;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") i += 1;
      return;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) advance(1);
      if (i < len) i += 2;
      return;
    }
    if (ch === '"' || ch === "'") {
      scanQuoted(ch);
      return;
    }
    if (ch === "`") {
      scanTemplate();
      return;
    }
    if (ch === "/") {
      if (canStartRegex) {
        scanRegex();
      } else {
        const two = source[i + 1] === "=";
        tokens.push({ kind: "punct", text: two ? "/=" : "/", line });
        i += two ? 2 : 1;
        canStartRegex = true;
        afterDot = false;
      }
      return;
    }
    if (isJsIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < len && isJsIdentPart(source.charCodeAt(i))) i += 1;
      const word = source.slice(start, i);
      tokens.push({ kind: "ident", text: word, line });
      canStartRegex = !afterDot && RPC_REGEX_PRECEDING_KEYWORDS.has(word);
      afterDot = false;
      return;
    }
    if (code >= 48 && code <= 57) {
      i += 1;
      while (i < len && (isJsIdentPart(source.charCodeAt(i)) || source[i] === ".")) i += 1;
      canStartRegex = false;
      afterDot = false;
      return;
    }
    if (ch === "?" && source[i + 1] === ".") {
      tokens.push({ kind: "punct", text: "?.", line });
      i += 2;
      afterDot = true;
      canStartRegex = false;
      return;
    }
    if (ch === ".") {
      tokens.push({ kind: "punct", text: ".", line });
      i += 1;
      afterDot = true;
      canStartRegex = false;
      return;
    }
    if ((ch === "+" && source[i + 1] === "+") || (ch === "-" && source[i + 1] === "-")) {
      tokens.push({ kind: "punct", text: source.slice(i, i + 2), line });
      i += 2;
      canStartRegex = false;
      afterDot = false;
      return;
    }
    if (ch === ")" || ch === "]") {
      tokens.push({ kind: "punct", text: ch, line });
      i += 1;
      canStartRegex = false;
      afterDot = false;
      return;
    }
    tokens.push({ kind: "punct", text: ch, line });
    i += 1;
    canStartRegex = true;
    afterDot = false;
  };

  while (i < len) stepToken();
  return tokens;
}

const FORBIDDEN_RPC_CLIENT_MEMBERS = new Set(["layerProtocolHttp", "makeProtocolHttp"]);
const FORBIDDEN_SOCKET_MEMBERS = new Set(["makeWebSocket", "layerWebSocketConstructorGlobal"]);

export interface DirectClientRpcMatch {
  readonly symbol: string;
  readonly line: number;
}

type RpcSocketModuleKind = "rpc-root" | "rpc-client" | "socket-root" | "socket-mod";
type OwnerKind = RpcSocketModuleKind;

function classifyRpcSocketModule(spec: string): RpcSocketModuleKind | undefined {
  switch (spec) {
    case "effect/rpc":
      return "rpc-root";
    case "effect/rpc/RpcClient":
      return "rpc-client";
    case "effect/socket":
      return "socket-root";
    case "effect/socket/Socket":
      return "socket-mod";
    default:
      return undefined;
  }
}

function findStatementModuleFrom(tokens: readonly JsToken[], startIdx: number): number {
  let braceDepth = 0;
  for (let j = startIdx + 1; j < tokens.length; j += 1) {
    const cur = tokens[j]!;
    if (cur.kind === "punct") {
      if (cur.text === "{") {
        braceDepth += 1;
        continue;
      }
      if (cur.text === "}") {
        if (braceDepth > 0) braceDepth -= 1;
        continue;
      }
      if (cur.text === ";" && braceDepth === 0) return -1;
    }
    if (
      braceDepth === 0 &&
      cur.kind === "ident" &&
      (cur.text === "import" || cur.text === "export")
    ) {
      return -1;
    }
    if (
      braceDepth === 0 &&
      cur.kind === "ident" &&
      cur.text === "from" &&
      tokens[j + 1]?.kind === "string"
    ) {
      return j;
    }
  }
  return -1;
}

function findMatchingClose(
  tokens: readonly JsToken[],
  openIdx: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let k = openIdx; k < tokens.length; k += 1) {
    const text = tokens[k]!.text;
    if (text === openChar) depth += 1;
    else if (text === closeChar) {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function findMatchingOpen(
  tokens: readonly JsToken[],
  closeIdx: number,
  openChar: string,
  closeChar: string,
): number {
  let depth = 0;
  for (let k = closeIdx; k >= 0; k -= 1) {
    const text = tokens[k]!.text;
    if (text === closeChar) depth += 1;
    else if (text === openChar) {
      depth -= 1;
      if (depth === 0) return k;
    }
  }
  return -1;
}

function findAssignmentLhsEnd(tokens: readonly JsToken[], assignIdx: number): number {
  let parens = 0;
  let brackets = 0;
  let braces = 0;
  let angles = 0;
  for (let k = assignIdx - 1; k >= 0; k -= 1) {
    const tok = tokens[k]!;
    if (tok.kind === "punct") {
      if (tok.text === ")") parens += 1;
      else if (tok.text === "(") {
        if (parens === 0) break;
        parens -= 1;
      } else if (tok.text === "]") brackets += 1;
      else if (tok.text === "[") {
        if (brackets === 0) break;
        brackets -= 1;
      } else if (tok.text === "}") braces += 1;
      else if (tok.text === "{") {
        if (braces === 0) break;
        braces -= 1;
      } else if (tok.text === ">") angles += 1;
      else if (tok.text === "<") {
        if (angles > 0) angles -= 1;
      } else if (parens === 0 && brackets === 0 && braces === 0 && angles === 0) {
        if (tok.text === ":") return k - 1;
        if (tok.text === ";" || tok.text === "=") break;
      }
    } else if (
      parens === 0 &&
      brackets === 0 &&
      braces === 0 &&
      angles === 0 &&
      tok.kind === "ident" &&
      (tok.text === "const" || tok.text === "let" || tok.text === "var")
    ) {
      break;
    }
  }
  return assignIdx - 1;
}

function resolveMemberAccess(
  tokens: readonly JsToken[],
  ownerEndIdx: number,
): { readonly name: string; readonly line: number; readonly endIdx: number } | undefined {
  const op = tokens[ownerEndIdx + 1];
  if (!op) return undefined;
  if (op.text === "." || op.text === "?.") {
    const prop = tokens[ownerEndIdx + 2];
    if (!prop) return undefined;
    if (prop.kind === "ident") {
      return { name: prop.text, line: prop.line, endIdx: ownerEndIdx + 2 };
    }
    if (
      prop.text === "[" &&
      tokens[ownerEndIdx + 3]?.kind === "string" &&
      tokens[ownerEndIdx + 4]?.text === "]"
    ) {
      const str = tokens[ownerEndIdx + 3]!;
      return { name: str.text, line: str.line, endIdx: ownerEndIdx + 4 };
    }
    return undefined;
  }
  if (
    op.text === "[" &&
    tokens[ownerEndIdx + 2]?.kind === "string" &&
    tokens[ownerEndIdx + 3]?.text === "]"
  ) {
    const str = tokens[ownerEndIdx + 2]!;
    return { name: str.text, line: str.line, endIdx: ownerEndIdx + 3 };
  }
  return undefined;
}

/** Finds forbidden direct `effect/rpc` HTTP or `effect/socket` WebSocket references in client JS/TS source. */
export function findDirectClientRpcReferences(source: string): DirectClientRpcMatch[] {
  const tokens = scanJsTokens(source);
  const matches: DirectClientRpcMatch[] = [];
  const rpcClientAliases = new Set(["RpcClient"]);
  const socketAliases = new Set(["Socket"]);
  const rpcBarrelAliases = new Set<string>();
  const socketBarrelAliases = new Set<string>();
  const directForbiddenIdents = new Map<string, string>();
  const seen = new Set<string>();

  const record = (symbol: string, line: number) => {
    const key = `${line}:${symbol}`;
    if (seen.has(key)) return;
    seen.add(key);
    matches.push({ symbol, line });
  };

  const applyNamedSpecifiers = (
    openBraceIdx: number,
    closeBraceIdx: number,
    kind: OwnerKind,
    mode: "import" | "export" | "destructure",
  ) => {
    let braceDepth = 0;
    let atEntryStart = true;
    for (let j = openBraceIdx + 1; j < closeBraceIdx; j += 1) {
      const cur = tokens[j]!;
      if (cur.kind === "punct") {
        if (cur.text === "{") braceDepth += 1;
        else if (cur.text === "}") {
          if (braceDepth > 0) braceDepth -= 1;
        } else if (cur.text === "," && braceDepth === 0) {
          atEntryStart = true;
        }
        continue;
      }
      if (braceDepth !== 0 || !atEntryStart) continue;
      atEntryStart = false;

      if (
        mode !== "destructure" &&
        cur.kind === "ident" &&
        cur.text === "type" &&
        (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string")
      ) {
        continue;
      }

      if (cur.kind !== "ident" && cur.kind !== "string") continue;
      const keyName = cur.text;
      let localName = cur.kind === "ident" ? cur.text : undefined;
      if (mode !== "destructure") {
        if (tokens[j + 1]?.text === "as" && tokens[j + 2]?.kind === "ident") {
          localName = tokens[j + 2]!.text;
        }
      } else if (tokens[j + 1]?.text === ":" && tokens[j + 2]?.kind === "ident") {
        localName = tokens[j + 2]!.text;
      }

      if (kind === "rpc-root") {
        if (keyName === "RpcClient" && localName && mode !== "export") {
          rpcClientAliases.add(localName);
        }
        if (FORBIDDEN_RPC_CLIENT_MEMBERS.has(keyName)) {
          const canonical = `RpcClient.${keyName}`;
          record(canonical, cur.line);
          if (localName && mode !== "export") directForbiddenIdents.set(localName, canonical);
        }
      } else if (kind === "rpc-client") {
        if (FORBIDDEN_RPC_CLIENT_MEMBERS.has(keyName)) {
          const canonical = `RpcClient.${keyName}`;
          record(canonical, cur.line);
          if (localName && mode !== "export") directForbiddenIdents.set(localName, canonical);
        }
      } else if (kind === "socket-root") {
        if (keyName === "Socket" && localName && mode !== "export") {
          socketAliases.add(localName);
        }
        if (FORBIDDEN_SOCKET_MEMBERS.has(keyName)) {
          const canonical = `Socket.${keyName}`;
          record(canonical, cur.line);
          if (localName && mode !== "export") directForbiddenIdents.set(localName, canonical);
        }
      } else if (kind === "socket-mod") {
        if (FORBIDDEN_SOCKET_MEMBERS.has(keyName)) {
          const canonical = `Socket.${keyName}`;
          record(canonical, cur.line);
          if (localName && mode !== "export") directForbiddenIdents.set(localName, canonical);
        }
      }
    }
  };

  // Pass 1: inspect static `import ... from` and `export ... from` declarations cleanly bounded per statement.
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "ident") continue;
    const prev = tokens[i - 1];
    if (prev && (prev.text === "." || prev.text === "?.")) continue;

    if (tok.text === "import") {
      const next = tokens[i + 1];
      if (!next || next.text === "(") continue;
      if (next.kind === "string") {
        i += 1;
        continue;
      }
      if (next.kind === "ident" && next.text === "type") {
        const afterType = tokens[i + 2];
        if (
          afterType &&
          (afterType.kind === "string" ||
            (afterType.kind === "ident" && afterType.text !== "from") ||
            afterType.text === "{" ||
            afterType.text === "*")
        ) {
          continue;
        }
      }
      const fromIdx = findStatementModuleFrom(tokens, i);
      if (fromIdx < 0) continue;
      const modKind = classifyRpcSocketModule(tokens[fromIdx + 1]!.text);
      if (!modKind) {
        i = fromIdx + 1;
        continue;
      }

      if (
        tokens[i + 1]?.text === "*" &&
        tokens[i + 2]?.text === "as" &&
        tokens[i + 3]?.kind === "ident"
      ) {
        const alias = tokens[i + 3]!.text;
        if (modKind === "rpc-root") rpcBarrelAliases.add(alias);
        else if (modKind === "rpc-client") rpcClientAliases.add(alias);
        else if (modKind === "socket-root") socketBarrelAliases.add(alias);
        else socketAliases.add(alias);
      }

      for (let j = i + 1; j < fromIdx; j += 1) {
        if (tokens[j]!.text === "{") {
          const closeIdx = findMatchingClose(tokens, j, "{", "}");
          if (closeIdx > j && closeIdx < fromIdx) {
            applyNamedSpecifiers(j, closeIdx, modKind, "import");
          }
          break;
        }
      }
      i = fromIdx + 1;
      continue;
    }

    if (tok.text === "export") {
      const next = tokens[i + 1];
      if (!next) continue;
      const isReexportHead =
        next.text === "{" ||
        next.text === "*" ||
        (next.text === "type" && (tokens[i + 2]?.text === "{" || tokens[i + 2]?.text === "*"));
      if (!isReexportHead || next.text === "type") continue;

      const fromIdx = findStatementModuleFrom(tokens, i);
      if (fromIdx < 0) continue;
      const modKind = classifyRpcSocketModule(tokens[fromIdx + 1]!.text);
      if (!modKind) {
        i = fromIdx + 1;
        continue;
      }

      if (tokens[i + 1]?.text === "*") {
        if (modKind === "rpc-client") {
          record("RpcClient.layerProtocolHttp (re-export effect/rpc/RpcClient)", tok.line);
        } else if (modKind === "socket-mod") {
          record("Socket.makeWebSocket (re-export effect/socket/Socket)", tok.line);
        }
      } else {
        for (let j = i + 1; j < fromIdx; j += 1) {
          if (tokens[j]!.text === "{") {
            const closeIdx = findMatchingClose(tokens, j, "{", "}");
            if (closeIdx > j && closeIdx < fromIdx) {
              applyNamedSpecifiers(j, closeIdx, modKind, "export");
            }
            break;
          }
        }
      }
      i = fromIdx + 1;
    }
  }

  const recordMemberHit = (
    ownerKind: OwnerKind,
    member: { readonly name: string; readonly line: number },
  ) => {
    if (
      (ownerKind === "rpc-client" || ownerKind === "rpc-root") &&
      FORBIDDEN_RPC_CLIENT_MEMBERS.has(member.name)
    ) {
      record(`RpcClient.${member.name}`, member.line);
    } else if (
      (ownerKind === "socket-mod" || ownerKind === "socket-root") &&
      FORBIDDEN_SOCKET_MEMBERS.has(member.name)
    ) {
      record(`Socket.${member.name}`, member.line);
    }
  };

  const applyAssignmentBinding = (exprStartIdx: number, ownerKind: OwnerKind) => {
    let bindStart = exprStartIdx;
    while (bindStart > 0 && tokens[bindStart - 1]?.text === "(") {
      bindStart -= 1;
    }
    if (bindStart > 0 && tokens[bindStart - 1]?.text === "await") {
      bindStart -= 1;
      while (bindStart > 0 && tokens[bindStart - 1]?.text === "(") {
        bindStart -= 1;
      }
    }
    if (bindStart <= 0 || tokens[bindStart - 1]?.text !== "=") return;

    const lhsEnd = findAssignmentLhsEnd(tokens, bindStart - 1);
    if (lhsEnd < 0) return;
    const lhsTok = tokens[lhsEnd]!;
    if (lhsTok.text === "}") {
      const openBrace = findMatchingOpen(tokens, lhsEnd, "{", "}");
      if (openBrace >= 0) {
        applyNamedSpecifiers(openBrace, lhsEnd, ownerKind, "destructure");
      }
      return;
    }
    if (lhsTok.kind === "ident") {
      if (ownerKind === "rpc-root") rpcBarrelAliases.add(lhsTok.text);
      else if (ownerKind === "rpc-client") rpcClientAliases.add(lhsTok.text);
      else if (ownerKind === "socket-root") socketBarrelAliases.add(lhsTok.text);
      else if (ownerKind === "socket-mod") socketAliases.add(lhsTok.text);
    }
  };

  const resolveChainAfter = (startExprIdx: number, startKind: OwnerKind, startEndIdx: number) => {
    let curKind: OwnerKind = startKind;
    let curEnd = startEndIdx;
    let parenStart = startExprIdx;
    while (parenStart > 0 && tokens[parenStart - 1]?.text === "await") {
      parenStart -= 1;
    }
    while (
      parenStart > 0 &&
      tokens[parenStart - 1]?.text === "(" &&
      tokens[curEnd + 1]?.text === ")"
    ) {
      parenStart -= 1;
      curEnd += 1;
    }
    const firstMember = resolveMemberAccess(tokens, curEnd);
    if (!firstMember) {
      return { kind: curKind, endIdx: curEnd, consumedMember: false };
    }
    if (curKind === "rpc-root" && firstMember.name === "RpcClient") {
      curKind = "rpc-client";
      curEnd = firstMember.endIdx;
      const secondMember = resolveMemberAccess(tokens, curEnd);
      if (secondMember) {
        recordMemberHit(curKind, secondMember);
        return { kind: curKind, endIdx: secondMember.endIdx, consumedMember: true };
      }
      return { kind: curKind, endIdx: curEnd, consumedMember: false };
    }
    if (curKind === "socket-root" && firstMember.name === "Socket") {
      curKind = "socket-mod";
      curEnd = firstMember.endIdx;
      const secondMember = resolveMemberAccess(tokens, curEnd);
      if (secondMember) {
        recordMemberHit(curKind, secondMember);
        return { kind: curKind, endIdx: secondMember.endIdx, consumedMember: true };
      }
      return { kind: curKind, endIdx: curEnd, consumedMember: false };
    }
    recordMemberHit(curKind, firstMember);
    return { kind: curKind, endIdx: firstMember.endIdx, consumedMember: true };
  };

  // Pass 2: left-to-right scan for dynamic `import(...)`, chained barrel members, destructuring (with TS types), and direct calls.
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "ident") continue;

    const prev = tokens[i - 1];
    const isAfterDot = prev !== undefined && (prev.text === "." || prev.text === "?.");

    if (tok.text === "import" && tokens[i + 1]?.text === "(" && !isAfterDot) {
      const closeParen = findMatchingClose(tokens, i + 1, "(", ")");
      if (closeParen > i + 1 && tokens[i + 2]?.kind === "string") {
        const modKind = classifyRpcSocketModule(tokens[i + 2]!.text);
        if (modKind) {
          if (modKind === "rpc-client") {
            record("RpcClient.layerProtocolHttp (dynamic import effect/rpc/RpcClient)", tok.line);
          } else if (modKind === "socket-mod") {
            record("Socket.makeWebSocket (dynamic import effect/socket/Socket)", tok.line);
          }
          const resolved = resolveChainAfter(i, modKind, closeParen);
          if (!resolved.consumedMember) {
            applyAssignmentBinding(i, resolved.kind);
          }
          i = resolved.endIdx;
          continue;
        }
      }
    }

    const directCanonical = !isAfterDot ? directForbiddenIdents.get(tok.text) : undefined;
    if (directCanonical !== undefined) {
      record(directCanonical, tok.line);
    }

    if (isAfterDot) continue;

    let baseKind: OwnerKind | undefined;
    if (rpcClientAliases.has(tok.text)) baseKind = "rpc-client";
    else if (socketAliases.has(tok.text)) baseKind = "socket-mod";
    else if (rpcBarrelAliases.has(tok.text)) baseKind = "rpc-root";
    else if (socketBarrelAliases.has(tok.text)) baseKind = "socket-root";
    if (!baseKind) continue;

    const resolved = resolveChainAfter(i, baseKind, i);
    if (!resolved.consumedMember) {
      applyAssignmentBinding(i, resolved.kind);
    }
  }

  return matches;
}

const CLIENT_SOURCE_EXT = /\.[cm]?[jt]sx?$/i;
const TEST_OR_SERVER_FILE = /\.(?:test|spec|server)\.[cm]?[jt]sx?$|\.d\.[cm]?ts$/i;

/** Scans client user source files (excluding `node_modules`, server dirs, tests, plugins) for direct HTTP/WS RPC calls. */
export function clientRpcGate(output: BuildOutput): CheckResult[] {
  const { project, target, modules, inputs } = output;
  const realOf = (path: string): string => (existsSync(path) ? realpathSync(path) : resolve(path));
  const projectRoot = realOf(project.root);
  const targets = serverTargetsForProject(project);
  const ignoredDirs = [
    realOf(join(project.root, "node_modules")),
    realOf(join(project.root, "dist")),
    realOf(join(project.root, "plugins")),
    realOf(join(project.root, "scripts")),
    targets.taktenDir,
    ...targets.serverDirs,
  ];

  const isClientUserSource = (absPath: string): boolean => {
    const real = realOf(absPath);
    if (!CLIENT_SOURCE_EXT.test(real) || TEST_OR_SERVER_FILE.test(real)) return false;
    if (!real.startsWith(`${projectRoot}${sep}`)) return false;
    if (/(?:^|[/\\])node_modules(?:[/\\]|$)/.test(real)) return false;
    if (targets.serverEntries.has(real)) return false;
    if (ignoredDirs.some((dir) => real === dir || real.startsWith(`${dir}${sep}`))) return false;
    return existsSync(real);
  };

  const candidates = new Set<string>();
  for (const file of sourceFiles(project)) {
    if (isClientUserSource(file)) candidates.add(realOf(file));
  }
  for (const file of [...modules, ...inputs]) {
    if (isClientUserSource(file)) candidates.add(realOf(file));
  }

  const results: CheckResult[] = [];
  for (const file of [...candidates].sort()) {
    const source = readFileSync(file, "utf8");
    const hits = findDirectClientRpcReferences(source);
    if (hits.length === 0) continue;
    const rel = problemFile(project, file);
    for (const hit of hits) {
      results.push({
        severity: "error",
        file: rel,
        line: hit.line,
        message: `${rel}:${hit.line}: client ${target} code must not use ${hit.symbol} directly; use @takten/api-client + @takten/platform instead`,
        fix: 'replace direct HTTP/WebSocket RPC calls with "@takten/api-client" over "@takten/platform"',
      });
    }
  }
  return results;
}

export const buildChecks = definePlugin({
  name: "build-checks",
  requires: [BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        const assets = yield* AssetsServiceKey;
        yield* build.check("tools-code", toolsCode, "build-checks");
        yield* build.check("server-leak", serverLeakCheck, "build-checks");
        yield* build.check("client-rpc-gate", clientRpcGate, "build-checks");
        yield* build.check("overrides", targetOverridesCheck, "build-checks");
        yield* build.check("target-overlays", checkTargetOverlayLeaks, "build-checks");
        yield* build.check("appid", miniGameAppidCheck, "build-checks");
        yield* build.check("message-keys", sceneMessageContracts, "build-checks");
        yield* build.check("uploadable-files", rejectedAssets, "build-checks");
        yield* build.check("dynamic-code", dynamicCode, "build-checks");
        yield* build.check("newer-code", newerCode, "build-checks");
        yield* build.check(
          "scene-assets",
          (output) => sceneAssetsThere(output, new Set(assets.kinds(output.project).keys())),
          "build-checks",
        );
        yield* build.check("sizes", sizes, "build-checks");
        yield* build.check("remote-url", secureRemoteUrl, "build-checks");
        yield* build.check("webgpu", webGPUShaders, "build-checks");
        yield* build.check("missing-plugins", missingPlugins, "build-checks");
        yield* build.check("wrong-target", wrongTarget, "build-checks");
        yield* build.check("configure", failedConfigure, "build-checks");
      }),
    ),
});
