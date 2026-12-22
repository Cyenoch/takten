import { join, resolve } from "node:path";
import {
  miniGameConfig,
  parseMiniGameAppid,
  WECHAT_TOURIST_APPID,
  type MiniGameTarget,
  type ParsedMiniGameAppid,
  type Problem,
  type Project,
} from "@takten/tools-host";
import { build as esbuildBuild, transform } from "esbuild";

import {
  buildIdOf,
  bundleCode,
  bundleCodeEntries,
  gameEntry,
  miniGameSubpackageEntry,
  type Bundle,
  type EntryModuleSpec,
  type RendererModules,
} from "./bundle";
import { generatedEntry } from "./engineResolver";
import { buildMark } from "./output";
import type { PublishedAssets } from "./runtime/assetPaths";
import { resolveBuildSibling } from "./sibling";
import { resolveCodeSubpackages } from "./subpackages";
import { mergeBundleImports, type PackagedCode } from "./web";
import { preloadFields } from "./wechatPreload";
import {
  prependUtf8Prelude,
  shiftSourceMapMappings,
  UTF8_PRELUDE_END,
  UTF8_PRELUDE_START,
} from "./utf8Prelude";

export { parseMiniGameAppid, type ParsedMiniGameAppid };

const WRAPPER_PREFIX = "export default function(exports, module, require) {\n";
const WRAPPER_PREFIX_LINES = WRAPPER_PREFIX.split("\n").length - 1;

function offsetInlineSourceMapComment(mapComment: string, prependedLines: number): string {
  if (mapComment === "" || prependedLines <= 0) return mapComment;
  const match =
    /^(\s*\/\/# sourceMappingURL=data:application\/json;base64,)([A-Za-z0-9+/=]+)(\s*)$/.exec(
      mapComment,
    );
  if (!match) return mapComment;
  const [, prefix = "", b64 = "", suffix = ""] = match;
  const shifted = shiftSourceMapMappings(
    Buffer.from(b64, "base64").toString("utf8"),
    prependedLines,
  );
  return `${prefix}${Buffer.from(shifted, "utf8").toString("base64")}${suffix}`;
}

let cachedUtf8PreludePromise: Promise<string> | undefined;

/** Compiles and caches the zero-DOM UTF-8 codec prelude banner injected at the top of `game.js`. */
export function getMiniGameUtf8Prelude(): Promise<string> {
  if (cachedUtf8PreludePromise === undefined) {
    const preludeFile = resolveBuildSibling(import.meta.dir, "utf8Prelude.ts");
    cachedUtf8PreludePromise = esbuildBuild({
      stdin: {
        contents: `import { ensureUtf8TextCodecGlobal } from ${JSON.stringify(preludeFile)};\nensureUtf8TextCodecGlobal();`,
        resolveDir: import.meta.dir,
        loader: preludeFile.endsWith(".js") ? "js" : "ts",
      },
      bundle: true,
      write: false,
      format: "iife",
      target: "es2018",
      minify: true,
      charset: "utf8",
      legalComments: "none",
    })
      .then((res) => {
        const out = res.outputFiles[0]?.text.trim();
        if (!out) {
          throw new Error("[build] failed to compile mini-game UTF-8 prelude");
        }
        return `${UTF8_PRELUDE_START}\n${out}\n${UTF8_PRELUDE_END}`;
      })
      .catch((cause) => {
        cachedUtf8PreludePromise = undefined;
        throw cause;
      });
  }
  return cachedUtf8PreludePromise;
}

/** Bundles `source` into one script that the hosts can run, with the map of exactly that script. */
async function miniGameScript(
  project: Project,
  target: MiniGameTarget,
  file: string,
  source: string,
  buildId: string,
  renderer: RendererModules,
  batchModules?: ReadonlyMap<string, string>,
) {
  const bundle = await bundleCode(project, target, source, {
    buildId,
    ...renderer,
    sourceMaps: true,
    ...(batchModules !== undefined && { modules: batchModules }),
  });
  const bundleMap = await bundle.sourceMaps.get(bundle.entry.path)?.text();
  if (bundleMap === undefined) throw new Error(`[build] ${file} was bundled without a source map`);
  const inputMap = Buffer.from(bundleMap).toString("base64");
  const { code, map, warnings } = await transform(
    `${await bundle.entry.text()}\n//# sourceMappingURL=data:application/json;base64,${inputMap}`,
    {
      sourcefile: file,
      sourcemap: "external",
      format: "iife",
      target: "es2018",
      minify: true,
      // Without it every CJK character takes six bytes of the package budget.
      charset: "utf8",
      legalComments: "none",
    },
  );
  return {
    code,
    map,
    modules: bundle.modules,
    inputs: bundle.inputs,
    imports: bundle.imports,
    warnings: [
      ...bundle.warnings,
      ...warnings.map(({ text }): Problem => ({
        severity: "warning",
        code: "bundle",
        target,
        message: `${file}: ${text}`,
      })),
    ],
  };
}

/** Bundles `main` (`game.js`) together with code subpackage entries so shared chunks stay in `game.js` and subpackage-only code moves into `subpackages/<name>/game.js`. */
async function miniGameSplitScripts(
  project: Project,
  target: MiniGameTarget,
  mainSource: string,
  codeEntries: Readonly<Record<string, string>>,
  buildId: string,
  renderer: RendererModules,
  batchModules?: ReadonlyMap<string, string>,
): Promise<{
  readonly scripts: ReadonlyMap<string, string>;
  readonly sourceMaps: Readonly<Record<string, string>>;
  readonly modules: readonly string[];
  readonly inputs: readonly string[];
  readonly imports: Bundle["imports"];
  readonly warnings: readonly Problem[];
}> {
  const subNames = Object.keys(codeEntries);
  const entrySpecs: EntryModuleSpec[] = [
    { key: "main", path: generatedEntry(project), source: mainSource },
    ...subNames.map((subName) => ({
      key: `subpkg:${subName}`,
      path: join(project.root, ".takten", `__subpkg_${subName}.ts`),
      source: miniGameSubpackageEntry(subName, codeEntries[subName]!),
    })),
  ];
  const multi = await bundleCodeEntries(project, target, entrySpecs, {
    buildId,
    ...renderer,
    sourceMaps: true,
    splitting: true,
    ...(batchModules !== undefined && { modules: batchModules }),
  });

  const norm = (path: string): string => path.replace(/^\.\//, "");
  const artifactsByKey = new Map(multi.files.map((file) => [norm(file.path), file]));
  const sourceMapsByKey = new Map(
    [...multi.sourceMaps].map(([path, artifact]) => [norm(path), artifact]),
  );
  const metaOutputsByKey = new Map(
    Object.entries(multi.metafileOutputs).map(([key, value]) => [norm(key), value]),
  );

  const reachableChunks = (entryKey: string): string[] => {
    const visited = new Set<string>();
    const ordered: string[] = [];
    const visit = (key: string) => {
      if (visited.has(key)) return;
      visited.add(key);
      const meta = metaOutputsByKey.get(key);
      if (meta) {
        for (const imp of meta.imports) {
          const depKey = norm(imp.path);
          if (artifactsByKey.has(depKey)) visit(depKey);
        }
      }
      ordered.push(key);
    };
    visit(entryKey);
    return ordered;
  };

  const cwd = process.cwd();
  const warnings: Problem[] = [...multi.warnings];
  const wrappedChunks = new Map<string, string>();

  for (const [key, artifact] of artifactsByKey) {
    const esmMap = await sourceMapsByKey.get(key)?.text();
    if (esmMap === undefined) {
      throw new Error(`[build] chunk ${key} was bundled without a source map`);
    }
    const inputMap = Buffer.from(esmMap).toString("base64");
    const cjs = await transform(
      `${await artifact.text()}\n//# sourceMappingURL=data:application/json;base64,${inputMap}`,
      {
        sourcefile: join(cwd, `__takten_esm_${key}`),
        sourcemap: "inline",
        format: "cjs",
        target: "es2018",
        supported: { "dynamic-import": false },
        charset: "utf8",
      },
    );
    for (const { text } of cjs.warnings) {
      warnings.push({
        severity: "warning",
        code: "bundle",
        target,
        message: `${key}: ${text}`,
      });
    }
    const mapMatch = /\n\/\/# sourceMappingURL=data:application\/json;base64,[^\n]+\s*$/.exec(
      cjs.code,
    );
    const body = mapMatch ? cjs.code.slice(0, mapMatch.index) : cjs.code;
    const mapComment = mapMatch
      ? offsetInlineSourceMapComment(mapMatch[0], WRAPPER_PREFIX_LINES)
      : "";
    wrappedChunks.set(key, `${WRAPPER_PREFIX}${body}\n}\n${mapComment}`);
  }

  const linkChunkGroup = async (
    outFile: string,
    chunkKeys: readonly string[],
    entryKey: string,
  ): Promise<{ readonly code: string; readonly map: string }> => {
    const virtualFiles = new Map<string, string>();
    const importLines: string[] = [];
    const registerLines: string[] = [];
    chunkKeys.forEach((key, idx) => {
      const vName = `__takten_wrap_${idx}_${key}`;
      virtualFiles.set(join(cwd, vName), wrappedChunks.get(key) ?? "");
      importLines.push(`import __f${idx} from ${JSON.stringify(`./${vName}`)};`);
      registerLines.push(`__m[${JSON.stringify(key)}] = __m[${JSON.stringify(key)}] || __f${idx};`);
    });
    const bootstrap = `${importLines.join("\n")}
const __g = globalThis;
const __m = (__g.__taktenMods = __g.__taktenMods || Object.create(null));
const __c = (__g.__taktenChunks = __g.__taktenChunks || Object.create(null));
const __n = (id) => (id.startsWith("./") ? id.slice(2) : id);
const __r = (raw) => {
  const id = __n(raw);
  const hit = __c[id];
  if (hit) return hit.exports;
  const fn = __m[id];
  if (!fn) throw new Error(\`[subpackages] missing chunk "\${id}"\`);
  const mod = (__c[id] = { exports: {} });
  fn(mod.exports, mod, __r);
  return mod.exports;
};
${registerLines.join("\n")}
__r(${JSON.stringify(entryKey)});
`;
    const outBase = `__takten_out_${outFile.replaceAll("/", "_")}`;
    const linked = await esbuildBuild({
      stdin: {
        contents: bootstrap,
        resolveDir: cwd,
        sourcefile: join(cwd, `__takten_boot_${outBase}`),
        loader: "js",
      },
      bundle: true,
      write: false,
      absWorkingDir: cwd,
      outfile: outBase,
      format: "iife",
      target: "es2018",
      minify: true,
      charset: "utf8",
      legalComments: "none",
      sourcemap: "external",
      plugins: [
        {
          name: "takten-virtual-chunks",
          setup(b) {
            b.onResolve({ filter: /^\.\/__takten_wrap_/ }, (args) => ({
              path: resolve(args.resolveDir, args.path),
              namespace: "takten-chunk",
            }));
            b.onLoad({ filter: /.*/, namespace: "takten-chunk" }, (args) => ({
              contents: virtualFiles.get(args.path) ?? "",
              loader: "js",
              resolveDir: cwd,
            }));
          },
        },
      ],
    });
    for (const { text } of linked.warnings) {
      warnings.push({
        severity: "warning",
        code: "bundle",
        target,
        message: `${outFile}: ${text}`,
      });
    }
    const jsOut = linked.outputFiles.find((file) => !file.path.endsWith(".map"));
    const mapOut = linked.outputFiles.find((file) => file.path.endsWith(".map"));
    if (!jsOut || !mapOut) {
      throw new Error(`[build] linking ${outFile} produced no output or source map`);
    }
    return { code: jsOut.text, map: mapOut.text };
  };

  const scripts = new Map<string, string>();
  const sourceMaps: Record<string, string> = {};

  const mainEntryKey = norm(multi.entries.get("main")!.path);
  const mainChunks = reachableChunks(mainEntryKey);
  const mainSet = new Set(mainChunks);
  const mainLinked = await linkChunkGroup("game.js", mainChunks, mainEntryKey);
  scripts.set("game.js", mainLinked.code);
  sourceMaps["game.js"] = mainLinked.map;

  for (const subName of subNames) {
    const subEntryKey = norm(multi.entries.get(`subpkg:${subName}`)!.path);
    const subChunks = reachableChunks(subEntryKey).filter((key) => !mainSet.has(key));
    const subFile = `subpackages/${subName}/game.js`;
    const subLinked = await linkChunkGroup(subFile, subChunks, subEntryKey);
    scripts.set(subFile, subLinked.code);
    sourceMaps[subFile] = subLinked.map;
  }

  return {
    scripts,
    sourceMaps,
    modules: multi.modules,
    inputs: multi.inputs,
    imports: multi.imports,
    warnings,
  };
}

const HIGH_PERFORMANCE_PLUS: Readonly<Record<MiniGameTarget, object>> = {
  // Since WeChat 8.0.45.
  wechat: { "iOSHighPerformance+": true },
  // Unverified: nobody has read the official page that names this field.
  douyin: { enableIOSHighPerformanceModePlus: true },
};

const OPEN_DATA = "openDataContext";

/** Output path to entry module. The hosts run the second one in a context of its own. */
function scripts(
  project: Project,
  target: MiniGameTarget,
  assets: PublishedAssets,
): Record<string, string> {
  const { openDataContext: own } = project.config;
  const game = { "game.js": gameEntry(project, target, assets) };
  if (own === undefined) return game;
  const path = own.startsWith("./") ? resolve(project.root, own) : own;
  return { ...game, [`${OPEN_DATA}/index.js`]: `import ${JSON.stringify(path)};` };
}

function writeJson(dir: string, name: string, value: unknown): Promise<number> {
  return Bun.write(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
}

export interface MiniGameOptions extends RendererModules {
  /** From the build being replaced, for projects that set it in the host's developer tools. */
  readonly previousAppid: string | undefined;
  /** Immutable in-memory `@project/*` modules for this release batch (never touches disk `.takten/`). */
  readonly modules?: ReadonlyMap<string, string>;
}

/** Writes `game.js` and the configuration of the host next to the assets. */
export async function packageMiniGame(
  project: Project,
  target: MiniGameTarget,
  dir: string,
  assets: PublishedAssets,
  { previousAppid, modules: batchModules, ...renderer }: MiniGameOptions,
): Promise<PackagedCode> {
  const { config } = project;
  const codeEntries = resolveCodeSubpackages(project).entries;
  const subpkgNames = Object.keys(codeEntries);
  const sources = scripts(project, target, assets);
  const subpkgSources = subpkgNames.map((subName) =>
    miniGameSubpackageEntry(subName, codeEntries[subName]!),
  );
  const buildId = await buildIdOf(
    project,
    target,
    [...Object.values(sources), ...subpkgSources],
    renderer,
    batchModules,
  );
  const modules = new Set<string>();
  const inputs = new Set<string>();
  let imports: Bundle["imports"] = new Map();
  const warnings: Problem[] = [];
  const sourceMaps: Record<string, string> = {};

  let utf8Prelude = await getMiniGameUtf8Prelude();
  if (renderer.graphics3D) {
    // Some dependencies allocate weak references during module evaluation, before configure().
    for (const feature of ["WeakRef", "FinalizationRegistry"]) {
      utf8Prelude += `\nif (typeof ${feature} !== "function") throw new Error("[render-pixi] ${target} graphics3D requires ${feature}");`;
    }
  }
  if (subpkgNames.length > 0) {
    const split = await miniGameSplitScripts(
      project,
      target,
      sources["game.js"]!,
      codeEntries,
      buildId,
      renderer,
      batchModules,
    );
    for (const [file, code] of split.scripts) {
      if (file === "game.js") {
        const injected = prependUtf8Prelude(code, split.sourceMaps["game.js"]!, utf8Prelude);
        await Bun.write(join(dir, file), injected.code);
        sourceMaps[file] = injected.map;
      } else {
        await Bun.write(join(dir, file), code);
        sourceMaps[file] = split.sourceMaps[file]!;
      }
    }
    for (const module of split.modules) modules.add(module);
    for (const input of split.inputs) inputs.add(input);
    imports = mergeBundleImports(imports, split.imports);
    warnings.push(...split.warnings);

    const openDataFile = `${OPEN_DATA}/index.js`;
    if (sources[openDataFile] !== undefined) {
      const script = await miniGameScript(
        project,
        target,
        openDataFile,
        sources[openDataFile]!,
        buildId,
        {},
        batchModules,
      );
      await Bun.write(join(dir, openDataFile), script.code);
      sourceMaps[openDataFile] = script.map;
      for (const module of script.modules) modules.add(module);
      for (const input of script.inputs) inputs.add(input);
      imports = mergeBundleImports(imports, script.imports);
      warnings.push(...script.warnings);
    }
  } else {
    for (const [file, source] of Object.entries(sources)) {
      const script = await miniGameScript(
        project,
        target,
        file,
        source,
        buildId,
        file === "game.js" ? renderer : {},
        batchModules,
      );
      if (file === "game.js") {
        const injected = prependUtf8Prelude(script.code, script.map, utf8Prelude);
        await Bun.write(join(dir, file), injected.code);
        sourceMaps[file] = injected.map;
      } else {
        await Bun.write(join(dir, file), script.code);
        sourceMaps[file] = script.map;
      }
      for (const module of script.modules) modules.add(module);
      for (const input of script.inputs) inputs.add(input);
      imports = mergeBundleImports(imports, script.imports);
      warnings.push(...script.warnings);
    }
  }

  const localSubpkgNames = [
    ...new Set([
      ...Object.entries(config.subpackages)
        .filter(([, { remote }]) => !remote)
        .map(([name]) => name),
      ...subpkgNames,
    ]),
  ];
  const subpackages = localSubpkgNames.map((name) => ({ name, root: `subpackages/${name}/` }));
  // Asset-only subpackages still receive a minimal valid entry script for the host.
  for (const { name, root } of subpackages) {
    if (Object.hasOwn(codeEntries, name)) continue;
    await Bun.write(join(dir, root, "game.js"), '"use strict";\n');
  }
  await writeJson(dir, "game.json", {
    deviceOrientation: config.orientation,
    showStatusBar: false,
    // Without it iOS runs the game without a JIT.
    [target === "wechat" ? "iOSHighPerformance" : "enableIOSHighPerformanceMode"]: true,
    ...(miniGameConfig(project, target).highPerformancePlus ? HIGH_PERFORMANCE_PLUS[target] : {}),
    ...(subpackages.length > 0
      ? { [target === "wechat" ? "subpackages" : "subPackages"]: subpackages }
      : {}),
    ...(target === "wechat" ? preloadFields(config.targets.wechat?.preload ?? {}) : {}),
    ...(config.openDataContext === undefined ? {} : { [OPEN_DATA]: OPEN_DATA }),
  });

  const configuredAppid = parseMiniGameAppid(miniGameConfig(project, target).appid, target);
  const fallbackAppid = parseMiniGameAppid(previousAppid, target);
  let appid: string | undefined;
  if (configuredAppid.kind === "valid") {
    appid = configuredAppid.appid;
  } else if (configuredAppid.kind === "absent" && fallbackAppid.kind === "valid") {
    appid = fallbackAppid.appid;
  }
  if (configuredAppid.kind !== "invalid" && (!appid || appid === WECHAT_TOURIST_APPID)) {
    warnings.push({
      severity: "warning",
      code: "appid",
      target,
      message: "no appid",
      file: "takten.json",
      path: `/targets/${target}`,
      fix: `set "targets.${target}.appid"`,
    });
    if (target === "wechat") appid = WECHAT_TOURIST_APPID;
  } else if (configuredAppid.kind === "invalid" && target === "wechat") {
    appid = WECHAT_TOURIST_APPID;
  }
  await writeJson(dir, "project.config.json", {
    description: buildMark(target),
    ...(appid ? { appid } : {}),
    projectname: config.name,
    ...(target === "wechat" ? { compileType: "game" } : {}),
    // The code is already ES2018 and minified.
    setting: { es6: false, minified: false, ...(target === "wechat" ? { enhance: false } : {}) },
  });
  return {
    modules: [...modules],
    inputs: [...inputs],
    imports,
    warnings,
    buildId,
    sourceMaps,
  };
}
