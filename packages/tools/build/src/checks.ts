import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, extname, isAbsolute, join, resolve, sep } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import { sceneAssets, type AssetValue } from "@takten/scene/runtime";
import {
  definePlugin,
  ENGINE_ROOT,
  enginePackageDir,
  enginePackages,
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
import { sizeProblems, webSizeProblems } from "./budget";
import { BuildServiceKey, type BuildOutput, type CheckResult } from "./build";
import { detectDuplicateWasm, toAuditTarget } from "./targetAudit";
import { formatPlace } from "./configuredGame";
import { generatedEntry, generatedModule } from "./engineResolver";
import { managedLocaleFiles, validateProjectSceneMessages } from "./i18n";
import { parseMiniGameAppid } from "./miniGame";
import { failedConfigure, missingPlugins, wrongTarget } from "./missingPlugins";
import { newerCode } from "./newerCode";
import { checkTargetOverlayLeaks } from "./overlayGate";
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
  if (isMiniGameTarget(platform)) return sizeProblems(project, platform, files);
  return platform === "web" ? webSizeProblems(project, files) : [];
}

function duplicateWasmCheck({ target, files }: BuildOutput): CheckResult[] {
  return detectDuplicateWasm(files, toAuditTarget(target)).map((issue) => ({
    severity: issue.severity,
    ...(issue.file !== undefined ? { file: issue.file } : {}),
    message: issue.detail,
  }));
}

const FRAGMENT_PRECISION_EXT = /\.(?:frag|fs|glsl)$/i;
const HIGHP_FLOAT_DIRECTIVE_RE =
  /^\uFEFF?(?:#version\s+300\s+es\r?\n)?precision\s+highp\s+float\s*;/;
const ES3_FRAGMENT_OUT_RE = /\bout\s+(?:(?:highp|mediump|lowp)\s+)?vec4\b/;

/** Mobile WebGL2 (iOS WeChat ANGLE-Metal) executes `mediump` as fp16; custom fragment shaders must declare `precision highp float;`. */
function mobileFragmentPrecisionCheck({ project, target }: BuildOutput): CheckResult[] {
  const platform = platformOf(target);
  if (!isMiniGameTarget(platform)) return [];
  const results: CheckResult[] = [];
  const checkFragmentText = (absFile: string, source: string, forceFragment: boolean) => {
    if (
      !forceFragment &&
      !/\.(?:frag|fs)$/i.test(absFile) &&
      !/\bgl_FragColor\b/.test(source) &&
      !ES3_FRAGMENT_OUT_RE.test(source)
    ) {
      return;
    }
    if (!HIGHP_FLOAT_DIRECTIVE_RE.test(source)) {
      const rel = problemFile(project, absFile);
      results.push({
        severity: "error",
        file: rel,
        message: `${rel}: mobile WebGL2 fragment shader must declare "precision highp float;" at the top (or immediately after "#version 300 es\\n" with no blank line)`,
        fix: "Add `precision highp float;` at the top of the fragment shader (or right after `#version 300 es\\n`)",
      });
    }
  };
  const scanDir = (rootDir: string) => {
    if (!existsSync(rootDir)) return;
    for (const rel of new Bun.Glob("**/*").scanSync({ cwd: rootDir, onlyFiles: true })) {
      const absFile = join(rootDir, rel);
      if (FRAGMENT_PRECISION_EXT.test(rel)) {
        checkFragmentText(absFile, readFileSync(absFile, "utf8"), false);
      } else if (rel.endsWith(".shader.json")) {
        try {
          const parsed = JSON.parse(readFileSync(absFile, "utf8")) as { fragment?: unknown };
          if (typeof parsed.fragment === "string" && /\bvoid\s+main\s*\(/.test(parsed.fragment)) {
            checkFragmentText(absFile, parsed.fragment, true);
          }
        } catch {
          // Malformed JSON is reported by shader compilation / webgpu check.
        }
      }
    }
  };
  scanDir(project.assetsDir);
  scanDir(join(project.root, "src"));
  return results;
}

/**
 * Authoring files, table schemas, i18n compilers, raw CSV/ICU parsers, and direct business imports
 * of host-only `.takten/tables.data.ts` must never enter a device bundle.
 */
function toolsCode({ project, modules, inputs, imports, target }: BuildOutput): string[] {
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
  const hostEntry = generatedEntry(project, target);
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
 * when they are entered. The main package and startup packages are always available. Scenes in
 * a subpackage also have their own assets. Other scenes can load further dependencies in game code.
 */
function sceneAssetsThere(
  { project, scenes, namedByData, files, configured, target }: BuildOutput,
  fileKinds: ReadonlySet<string>,
): CheckResult[] {
  const entry = configured.entry;
  const launch = entry?.launch;
  const mode = launch?.kind === "definition" ? launch : undefined;
  const startScene = mode ? mode.layout : project.config.startScene;
  const inSubpackages = scenesInSubpackages(project);
  const startup: CheckResult[] = [];
  const loaded = new Set(configured.startupSubpackages);
  for (const name of loaded) {
    if (!Object.hasOwn(project.config.subpackages, name))
      startup.push({
        severity: "error",
        file: problemFile(project, project.entry),
        message: `startupSubpackages names unknown subpackage "${name}"`,
      });
  }
  const entryError = (message: string) => {
    startup.push({
      severity: "error",
      file: "takten.json",
      path: "/startScene",
      message: `definition "${mode?.id}" ${message}`,
    });
  };
  if (mode?.layout && !mode.embedded && inSubpackages[mode.layout]) {
    entryError(
      `requires "${mode.layout}" in the main package, but it is in "${inSubpackages[mode.layout]}"`,
    );
  }
  for (const item of entry?.catalog ?? []) {
    if (item.layout && !item.embedded && !Object.hasOwn(scenes, item.layout)) {
      startup.push({
        severity: "error",
        file: problemFile(project, project.entry),
        message: `definition "${item.id}" needs missing layout "${item.layout}"`,
      });
    }
  }
  const shipped = new Set([
    ...scanAssets(project).map(({ path }) => path),
    // Plugins can make some.
    ...files.flatMap(({ asset }) => asset ?? []),
  ]);
  // `sheet.png#xywh=...` is a part of the file.
  const fileOf = (name: string) => name.replace(/#.*$/, "");
  const notThere = (path: string) =>
    `${path}, which is not in ${problemFile(project, project.assetsDir)}`;
  const problemOf = (
    file: string,
    { asset: kind, path: name, deferred }: AssetValue,
    embedded = false,
  ): string | undefined => {
    if (kind === "model3d") {
      if (!configured.graphics3D) return `${name}, which requires graphics3D() for ${target}`;
      if (!fileKinds.has(kind)) return `${name}, which requires @takten/media/models for ${target}`;
    }
    if (SCHEME.test(name)) return undefined;
    const path = fileOf(name);
    if (!shipped.has(path)) {
      // Names of other kinds are not paths, e.g. the key of a text.
      const isFile = fileKinds.has(kind) || path.endsWith(".json");
      return isFile ? notThere(path) : undefined;
    }
    if (deferred) return undefined;
    const own = embedded ? undefined : inSubpackages[file];
    if (own === undefined && !embedded && (file !== startScene || mode?.embedded)) return undefined;
    const there = subpackageOf(project, path);
    if (there === null || there === own || loaded.has(there)) return undefined;
    const where = own === undefined ? "starts the game" : `is in the subpackage "${own}"`;
    return `${path} of the subpackage "${there}", which may not be loaded then, because the scene ${where}`;
  };
  if (mode?.embedded && mode.layout) {
    for (const asset of entry?.embeddedAssets ?? []) {
      const message = problemOf(mode.layout, asset, true);
      if (message) entryError(`uses ${message}`);
    }
  }
  const inData = namedByData.flatMap(({ file, path, asset, projectFile }): CheckResult[] => {
    if (projectFile) {
      if (projectFile === "source") return [];
      if (
        Object.hasOwn(scenes, asset) &&
        (scenes[asset]?.root !== undefined) === (projectFile === "prefab")
      )
        return [];
      return [
        {
          severity: "error",
          file,
          path,
          message: `it uses ${asset}, which is not a compiled ${projectFile}`,
        },
      ];
    }
    if (SCHEME.test(asset) || shipped.has(fileOf(asset))) return [];
    return [{ severity: "error", file, path, message: `it uses ${notThere(fileOf(asset))}` }];
  });
  const inScenes = Object.values(scenes).flatMap((scene) =>
    [...scene.entities, ...(scene.presentation?.entities ?? [])].flatMap((entity) =>
      sceneAssets([{ entities: [entity] }]).flatMap((asset) => {
        const problem = problemOf(scene.file, asset);
        if (problem === undefined) return [];
        const prefix = mode && scene.file === startScene ? `definition "${mode.id}" ` : "";
        const range = entity.components.VisibilityRange3D;
        const base = range?.base;
        const required =
          base && typeof base === "object" && "path" in base && base.path === asset.path;
        const chunk =
          typeof range?.chunk === "number"
            ? (scene.presentation?.entities ?? scene.entities)[range.chunk]!.id
            : entity.id;
        const message = required
          ? `${prefix}chunk "${chunk}" entity "${entity.id}" uses required base ${problem}`
          : `${prefix}entity "${entity.id}" uses ${problem}`;
        return [{ severity: "error" as const, file: scene.file, entity: entity.id, message }];
      }),
    ),
  );
  return [...startup, ...inScenes, ...inData];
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
 * Audits all client builds for server-only or Bun/Node leaks,
 * including `external` import edges preserved by `bundle.ts`.
 */
export function serverLeakCheck({
  project,
  target,
  modules,
  inputs,
  imports,
}:
  | BuildOutput
  | Pick<BuildOutput, "project" | "target" | "modules" | "inputs" | "imports">): CheckResult[] {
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

  const nativeEntry = target === "native" && enginePackages("game").get("@takten/platform/native");
  const nativePlatformFile = nativeEntry && realOf(nativeEntry);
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
    if (spec === "node:process")
      return importer !== undefined && realOf(importer) === nativePlatformFile;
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

const FORBIDDEN_RPC_CLIENT_MEMBERS = new Set(["layerProtocolHttp", "makeProtocolHttp"]);
const FORBIDDEN_SOCKET_MEMBERS = new Set(["makeWebSocket", "layerWebSocketConstructorGlobal"]);

export interface DirectClientRpcMatch {
  readonly symbol: string;
  readonly line: number;
}

type RpcSocketModuleKind = "rpc-root" | "rpc-client" | "socket-root" | "socket-mod";
type OwnerKind = RpcSocketModuleKind;

interface AstNode {
  readonly type: string;
  readonly loc?: { readonly start: { readonly line: number } } | null;
  readonly [key: string]: unknown;
}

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

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { readonly type?: unknown }).type === "string"
  );
}

function nodeLine(node: AstNode): number {
  return node.loc?.start.line ?? 1;
}

function staticStringValue(node: unknown): string | undefined {
  if (!isAstNode(node)) return undefined;
  if (node.type === "StringLiteral" && typeof node.value === "string") {
    return node.value;
  }
  if (
    node.type === "TemplateLiteral" &&
    Array.isArray(node.expressions) &&
    node.expressions.length === 0 &&
    Array.isArray(node.quasis) &&
    node.quasis.length === 1
  ) {
    const quasi = node.quasis[0] as {
      readonly value?: { readonly cooked?: string | null; readonly raw?: string };
    };
    return quasi.value?.cooked ?? quasi.value?.raw;
  }
  return undefined;
}

function staticPropertyKey(
  key: unknown,
  computed: boolean,
): { readonly name: string; readonly line: number } | undefined {
  if (!isAstNode(key)) return undefined;
  if (!computed && key.type === "Identifier" && typeof key.name === "string") {
    return { name: key.name, line: nodeLine(key) };
  }
  const str = staticStringValue(key);
  if (str !== undefined) {
    return { name: str, line: nodeLine(key) };
  }
  return undefined;
}

function unwrapExpression(node: unknown): AstNode | undefined {
  let cur = isAstNode(node) ? node : undefined;
  while (
    cur &&
    (cur.type === "ParenthesizedExpression" ||
      cur.type === "AwaitExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression")
  ) {
    const inner = cur.type === "AwaitExpression" ? cur.argument : cur.expression;
    cur = isAstNode(inner) ? inner : undefined;
  }
  return cur;
}

function parseClientRpcAst(source: string, filePath?: string): AstNode {
  const tryParse = (plugins: ParserPlugin[], errorRecovery: boolean): AstNode =>
    parse(source, {
      sourceType: "unambiguous",
      errorRecovery,
      plugins,
    }).program as unknown as AstNode;

  if (filePath !== undefined) {
    const lower = filePath.toLowerCase();
    const plugins: ParserPlugin[] = lower.endsWith(".tsx")
      ? ["typescript", "jsx", "decorators-legacy"]
      : lower.endsWith(".jsx")
        ? ["jsx", "decorators-legacy"]
        : lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")
          ? ["typescript", "decorators-legacy"]
          : ["typescript", "jsx", "decorators-legacy"];
    return tryParse(plugins, true);
  }
  try {
    return tryParse(["typescript", "decorators-legacy"], false);
  } catch {
    return tryParse(["typescript", "jsx", "decorators-legacy"], true);
  }
}

const SKIPPED_AST_KEYS = new Set([
  "loc",
  "start",
  "end",
  "extra",
  "leadingComments",
  "trailingComments",
  "innerComments",
  "typeAnnotation",
  "typeParameters",
  "returnType",
]);

/** Finds forbidden direct `effect/rpc` HTTP or `effect/socket` WebSocket references in client JS/TS source. */
export function findDirectClientRpcReferences(
  source: string,
  filePath?: string,
): DirectClientRpcMatch[] {
  const program = parseClientRpcAst(source, filePath);
  const body = Array.isArray(program.body) ? (program.body as readonly AstNode[]) : [];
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

  const addAlias = (kind: OwnerKind, name: string) => {
    if (kind === "rpc-root") rpcBarrelAliases.add(name);
    else if (kind === "rpc-client") rpcClientAliases.add(name);
    else if (kind === "socket-root") socketBarrelAliases.add(name);
    else socketAliases.add(name);
  };

  const recordMemberHit = (
    ownerKind: OwnerKind,
    name: string,
    line: number,
  ): string | undefined => {
    if (
      (ownerKind === "rpc-client" || ownerKind === "rpc-root") &&
      FORBIDDEN_RPC_CLIENT_MEMBERS.has(name)
    ) {
      const canonical = `RpcClient.${name}`;
      record(canonical, line);
      return canonical;
    }
    if (
      (ownerKind === "socket-mod" || ownerKind === "socket-root") &&
      FORBIDDEN_SOCKET_MEMBERS.has(name)
    ) {
      const canonical = `Socket.${name}`;
      record(canonical, line);
      return canonical;
    }
    return undefined;
  };

  const applyNamedMember = (
    kind: OwnerKind,
    importedName: string,
    localName: string | undefined,
    line: number,
    bindLocal: boolean,
  ) => {
    if (kind === "rpc-root" && importedName === "RpcClient" && localName && bindLocal) {
      rpcClientAliases.add(localName);
    } else if (kind === "socket-root" && importedName === "Socket" && localName && bindLocal) {
      socketAliases.add(localName);
    }
    const canonical = recordMemberHit(kind, importedName, line);
    if (canonical !== undefined && localName && bindLocal) {
      directForbiddenIdents.set(localName, canonical);
    }
  };

  // Pass 1: inspect static `import ... from` and `export ... from` declarations.
  for (const stmt of body) {
    if (stmt.type === "ImportDeclaration") {
      if (stmt.importKind === "type") continue;
      const specValue = staticStringValue(stmt.source);
      if (specValue === undefined) continue;
      const modKind = classifyRpcSocketModule(specValue);
      if (!modKind) continue;
      const specifiers = Array.isArray(stmt.specifiers)
        ? (stmt.specifiers as readonly AstNode[])
        : [];
      for (const spec of specifiers) {
        if (spec.type === "ImportNamespaceSpecifier" && isAstNode(spec.local)) {
          if (typeof spec.local.name === "string") addAlias(modKind, spec.local.name);
        } else if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
          const imported = staticPropertyKey(spec.imported, false);
          const localName =
            isAstNode(spec.local) && typeof spec.local.name === "string"
              ? spec.local.name
              : undefined;
          if (imported) {
            applyNamedMember(modKind, imported.name, localName, imported.line, true);
          }
        }
      }
    } else if (stmt.type === "ExportNamedDeclaration" && stmt.source) {
      if (stmt.exportKind === "type") continue;
      const specValue = staticStringValue(stmt.source);
      if (specValue === undefined) continue;
      const modKind = classifyRpcSocketModule(specValue);
      if (!modKind) continue;
      const specifiers = Array.isArray(stmt.specifiers)
        ? (stmt.specifiers as readonly AstNode[])
        : [];
      for (const spec of specifiers) {
        if (spec.type === "ExportNamespaceSpecifier") {
          if (modKind === "rpc-client") {
            record("RpcClient.layerProtocolHttp (re-export effect/rpc/RpcClient)", nodeLine(stmt));
          } else if (modKind === "socket-mod") {
            record("Socket.makeWebSocket (re-export effect/socket/Socket)", nodeLine(stmt));
          }
        } else if (spec.type === "ExportSpecifier" && spec.exportKind !== "type") {
          const imported = staticPropertyKey(spec.local, false);
          if (imported) {
            applyNamedMember(modKind, imported.name, undefined, imported.line, false);
          }
        }
      }
    } else if (stmt.type === "ExportAllDeclaration") {
      if (stmt.exportKind === "type") continue;
      const specValue = staticStringValue(stmt.source);
      if (specValue === undefined) continue;
      const modKind = classifyRpcSocketModule(specValue);
      if (modKind === "rpc-client") {
        record("RpcClient.layerProtocolHttp (re-export effect/rpc/RpcClient)", nodeLine(stmt));
      } else if (modKind === "socket-mod") {
        record("Socket.makeWebSocket (re-export effect/socket/Socket)", nodeLine(stmt));
      }
    }
  }

  const resolveOwnerKind = (expr: unknown): OwnerKind | undefined => {
    const node = unwrapExpression(expr);
    if (!node) return undefined;
    if (
      node.type === "CallExpression" &&
      isAstNode(node.callee) &&
      node.callee.type === "Import" &&
      Array.isArray(node.arguments) &&
      node.arguments.length > 0
    ) {
      const spec = staticStringValue(node.arguments[0]);
      return spec !== undefined ? classifyRpcSocketModule(spec) : undefined;
    }
    if (node.type === "Identifier" && typeof node.name === "string") {
      if (rpcClientAliases.has(node.name)) return "rpc-client";
      if (socketAliases.has(node.name)) return "socket-mod";
      if (rpcBarrelAliases.has(node.name)) return "rpc-root";
      if (socketBarrelAliases.has(node.name)) return "socket-root";
      return undefined;
    }
    if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
      const parentKind = resolveOwnerKind(node.object);
      if (!parentKind) return undefined;
      const prop = staticPropertyKey(node.property, Boolean(node.computed));
      if (!prop) return undefined;
      if (parentKind === "rpc-root" && prop.name === "RpcClient") return "rpc-client";
      if (parentKind === "socket-root" && prop.name === "Socket") return "socket-mod";
    }
    return undefined;
  };

  const applyPatternBinding = (pattern: unknown, ownerKind: OwnerKind): void => {
    if (!isAstNode(pattern)) return;
    if (pattern.type === "AssignmentPattern") {
      applyPatternBinding(pattern.left, ownerKind);
      return;
    }
    if (pattern.type === "Identifier" && typeof pattern.name === "string") {
      addAlias(ownerKind, pattern.name);
      return;
    }
    if (pattern.type === "ObjectPattern" && Array.isArray(pattern.properties)) {
      for (const prop of pattern.properties as readonly AstNode[]) {
        if (prop.type !== "ObjectProperty") continue;
        const key = staticPropertyKey(prop.key, Boolean(prop.computed));
        if (!key) continue;
        const target = isAstNode(prop.value)
          ? prop.value.type === "AssignmentPattern"
            ? prop.value.left
            : prop.value
          : undefined;
        const localName =
          isAstNode(target) && target.type === "Identifier" && typeof target.name === "string"
            ? target.name
            : undefined;
        applyNamedMember(ownerKind, key.name, localName, key.line, true);
        if (isAstNode(target) && target.type === "ObjectPattern") {
          if (ownerKind === "rpc-root" && key.name === "RpcClient") {
            applyPatternBinding(target, "rpc-client");
          } else if (ownerKind === "socket-root" && key.name === "Socket") {
            applyPatternBinding(target, "socket-mod");
          }
        }
      }
    }
  };

  const visitChildren = (node: AstNode, skipKeys?: ReadonlySet<string>): void => {
    for (const [key, value] of Object.entries(node)) {
      if (SKIPPED_AST_KEYS.has(key) || skipKeys?.has(key)) continue;
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) visit(item);
        }
      } else if (isAstNode(value)) {
        visit(value);
      }
    }
  };

  const visit = (node: AstNode): void => {
    if (
      node.type === "ImportDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "TSInterfaceDeclaration" ||
      node.type === "TSTypeAliasDeclaration" ||
      node.type === "TSDeclareFunction" ||
      node.type === "TSModuleDeclaration" ||
      node.type.startsWith("TSType")
    ) {
      return;
    }
    if (node.type === "ExportNamedDeclaration") {
      if (node.exportKind === "type" || node.source) return;
      if (isAstNode(node.declaration)) visit(node.declaration);
      if (Array.isArray(node.specifiers)) {
        for (const spec of node.specifiers as readonly AstNode[]) {
          if (
            spec.type === "ExportSpecifier" &&
            spec.exportKind !== "type" &&
            isAstNode(spec.local)
          ) {
            visit(spec.local);
          }
        }
      }
      return;
    }
    if (
      node.type === "CallExpression" &&
      isAstNode(node.callee) &&
      node.callee.type === "Import" &&
      Array.isArray(node.arguments) &&
      node.arguments.length > 0
    ) {
      const spec = staticStringValue(node.arguments[0]);
      const modKind = spec !== undefined ? classifyRpcSocketModule(spec) : undefined;
      if (modKind === "rpc-client") {
        record("RpcClient.layerProtocolHttp (dynamic import effect/rpc/RpcClient)", nodeLine(node));
      } else if (modKind === "socket-mod") {
        record("Socket.makeWebSocket (dynamic import effect/socket/Socket)", nodeLine(node));
      }
    }
    if (node.type === "VariableDeclarator") {
      if (node.init) {
        const ownerKind = resolveOwnerKind(node.init);
        if (ownerKind) applyPatternBinding(node.id, ownerKind);
        if (isAstNode(node.init)) visit(node.init);
      }
      return;
    }
    if (node.type === "AssignmentExpression" && node.operator === "=") {
      const ownerKind = resolveOwnerKind(node.right);
      if (ownerKind) applyPatternBinding(node.left, ownerKind);
      if (isAstNode(node.right)) visit(node.right);
      return;
    }
    if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
      const ownerKind = resolveOwnerKind(node.object);
      const prop = staticPropertyKey(node.property, Boolean(node.computed));
      if (ownerKind && prop) {
        recordMemberHit(ownerKind, prop.name, prop.line);
      }
      if (isAstNode(node.object)) visit(node.object);
      if (node.computed && isAstNode(node.property)) visit(node.property);
      return;
    }
    if (node.type === "ObjectProperty") {
      if (node.computed && isAstNode(node.key)) visit(node.key);
      if (isAstNode(node.value)) visit(node.value);
      return;
    }
    if (node.type === "Identifier" && typeof node.name === "string") {
      const directCanonical = directForbiddenIdents.get(node.name);
      if (directCanonical !== undefined) {
        record(directCanonical, nodeLine(node));
      }
      return;
    }
    if (
      node.type === "FunctionDeclaration" ||
      node.type === "FunctionExpression" ||
      node.type === "ArrowFunctionExpression" ||
      node.type === "ClassMethod" ||
      node.type === "ObjectMethod"
    ) {
      visitChildren(node, new Set(["id", "key", "params"]));
      return;
    }
    visitChildren(node);
  };

  for (const stmt of body) visit(stmt);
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
    const hits = findDirectClientRpcReferences(source, file);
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
        yield* build.check(
          "prediction",
          ({ configured, inputs, project }) => {
            const file = configured.prediction?.file;
            return file && !inputs.includes(realpathSync(join(project.root, file)))
              ? [
                  {
                    severity: "error",
                    file: problemFile(project, project.entry),
                    path: "/prediction/client",
                    message: "client entry must import " + file,
                  },
                ]
              : [];
          },
          "build-checks",
        );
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
        yield* build.check("duplicate-wasm", duplicateWasmCheck, "build-checks");
        yield* build.check(
          "mobile-fragment-precision",
          mobileFragmentPrecisionCheck,
          "build-checks",
        );
        yield* build.check("remote-url", secureRemoteUrl, "build-checks");
        yield* build.check("webgpu", webGPUShaders, "build-checks");
        yield* build.check("missing-plugins", missingPlugins, "build-checks");
        yield* build.check("wrong-target", wrongTarget, "build-checks");
        yield* build.check("configure", failedConfigure, "build-checks");
      }),
    ),
});
