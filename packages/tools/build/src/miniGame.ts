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
  MINI_GAME_GLOBALS,
  miniGameSubpackageEntry,
  scriptEvidence,
  type Bundle,
  type EntryModuleSpec,
  type ReleaseInputs,
  type ScriptEvidence,
} from "./bundle";
import { generatedEntry } from "./engineResolver";
import { buildMark } from "./output";
import type { PublishedAssets } from "./runtime/assetPaths";
import { resolveBuildSibling } from "./sibling";
import { miniGameStart } from "./startScreen";
import { localSubpackages, resolveCodeSubpackages, runtimeSubpackage } from "./subpackages";
import { mergeBundleImports, type PackagedCode } from "./web";
import { preloadFields } from "./wechatPreload";
import { prependUtf8Prelude, UTF8_PRELUDE_END, UTF8_PRELUDE_START } from "./utf8Prelude";

export { parseMiniGameAppid, type ParsedMiniGameAppid };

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
  renderer: ReleaseInputs,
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
    evidence: scriptEvidence(project, bundle, [bundle.entry.path]),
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

export function miniGameBootstrap(
  project: Project,
  target: MiniGameTarget,
  runtime: string,
): string {
  return `${MINI_GAME_GLOBALS}
${miniGameStart(project, target)}
const __g = globalThis;
const __m = (__g.__taktenMods = Object.create(null));
const __c = (__g.__taktenChunks = Object.create(null));
const __r = (id) => {
  const hit = __c[id];
  if (hit) return hit.exports;
  const fn = __m[id];
  if (!fn) throw new Error(\`[subpackages] missing chunk "\${id}"\`);
  const mod = (__c[id] = { exports: {} });
  fn(mod.exports, mod, __r);
  return mod.exports;
};
__g.__taktenRequire = __r;
__g.__taktenBoot = undefined;
const name = ${JSON.stringify(runtime)};
const report = (reason) => fail("${target} loadSubpackage " + name + ": " + reason);
if (typeof host.loadSubpackage !== "function") report("API unavailable");
else host.loadSubpackage({
  name,
  success() {
    if (!__g.__taktenBoot) return report("missing runtime entry");
    __g.__taktenBoot();
  },
  fail(error) { report(error?.errMsg || error?.message || String(error)); },
});
`;
}

/** Link the startup closure once. Lazy packages register only their additional chunks. */
async function miniGameSplitScripts(
  project: Project,
  target: MiniGameTarget,
  runtimeFile: string,
  mainSource: string,
  codeEntries: Readonly<Record<string, string>>,
  buildId: string,
  renderer: ReleaseInputs,
  batchModules?: ReadonlyMap<string, string>,
): Promise<{
  readonly scripts: ReadonlyMap<string, string>;
  readonly evidence: Map<string, ScriptEvidence>;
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

  // Bun's temporary filenames include source-map hashes. Give every chunk one
  // runtime address in entry/import order, shared across all lazy packages.
  const chunkIds = new Map<string, string>();
  const reachableChunks = (entryKey: string): string[] => {
    const visited = new Set<string>();
    const ordered: string[] = [];
    const visit = (key: string) => {
      if (visited.has(key)) return;
      visited.add(key);
      if (!chunkIds.has(key)) chunkIds.set(key, "m" + chunkIds.size);
      const meta = multi.metafileOutputs.get(key);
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

  const groups = entrySpecs.map(({ key }) => {
    const entry = norm(multi.entries.get(key)!.path);
    return { entry, chunks: reachableChunks(entry) };
  });
  const cwd = process.cwd();
  const warnings: Problem[] = [...multi.warnings];
  const wrappedChunks = new Map<string, string>();

  for (const [key, id] of chunkIds) {
    const artifact = artifactsByKey.get(key)!;
    const esmMap = await sourceMapsByKey.get(key)?.text();
    if (esmMap === undefined) {
      throw new Error(`[build] chunk ${key} was bundled without a source map`);
    }
    const inputMap = Buffer.from(esmMap).toString("base64");
    const cjs = await esbuildBuild({
      stdin: {
        contents: `${await artifact.text()}\n//# sourceMappingURL=data:application/json;base64,${inputMap}`,
        sourcefile: join(cwd, `__takten_esm_${id}.js`),
        resolveDir: cwd,
      },
      bundle: true,
      write: false,
      // Resolve and shorten import bindings here. Otherwise names derived from
      // temporary filenames influence the final package's identifier frequencies.
      minifyIdentifiers: true,
      logLevel: "silent",
      banner: { js: "export default function(exports, module, require) {" },
      footer: { js: "}" },
      sourcemap: "inline",
      format: "cjs",
      target: "es2018",
      supported: { "dynamic-import": false },
      charset: "utf8",
      plugins: [
        {
          name: "takten-chunk-references",
          setup(b) {
            b.onResolve({ filter: /.*/ }, ({ path }) => {
              const dep = chunkIds.get(norm(path));
              if (!dep) throw new Error(`[build] unresolved chunk ${path} in ${key}`);
              return { path: dep, external: true };
            });
          },
        },
      ],
    });
    for (const { text } of cjs.warnings) {
      warnings.push({
        severity: "warning",
        code: "bundle",
        target,
        message: `${id}: ${text}`,
      });
    }
    wrappedChunks.set(id, cjs.outputFiles[0]!.text);
  }

  const linkChunkGroup = async (
    outFile: string,
    chunkKeys: readonly string[],
    entryKey: string,
  ): Promise<{ readonly code: string; readonly map: string }> => {
    const virtualFiles = new Map<string, string>();
    const importLines: string[] = [];
    const registerLines: string[] = [];
    chunkKeys.forEach((path, idx) => {
      const key = chunkIds.get(path)!;
      const vName = `__takten_wrap_${idx}_${key}`;
      virtualFiles.set(join(cwd, vName), wrappedChunks.get(key)!);
      importLines.push(`import __f${idx} from ${JSON.stringify(`./${vName}`)};`);
      registerLines.push(`__m[${JSON.stringify(key)}] = __m[${JSON.stringify(key)}] || __f${idx};`);
    });
    const bootstrap = `${importLines.join("\n")}
const __m = globalThis.__taktenMods;
${registerLines.join("\n")}
${outFile === runtimeFile ? "globalThis.__taktenBoot = () => " : ""}globalThis.__taktenRequire(${JSON.stringify(chunkIds.get(entryKey))});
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
  const evidence = new Map<string, ScriptEvidence>();
  const sourceMaps: Record<string, string> = {};

  const main = groups[0]!;
  const mainSet = new Set(main.chunks);
  const mainLinked = await linkChunkGroup(runtimeFile, main.chunks, main.entry);
  scripts.set(runtimeFile, mainLinked.code);
  evidence.set(runtimeFile, scriptEvidence(project, multi, main.chunks));
  sourceMaps[runtimeFile] = mainLinked.map;

  for (const [index, subName] of subNames.entries()) {
    const { entry: subEntryKey, chunks } = groups[index + 1]!;
    const subChunks = chunks.filter((key) => !mainSet.has(key));
    const subFile = `subpackages/${subName}/game.js`;
    const subLinked = await linkChunkGroup(subFile, subChunks, subEntryKey);
    scripts.set(subFile, subLinked.code);
    evidence.set(subFile, scriptEvidence(project, multi, subChunks));
    sourceMaps[subFile] = subLinked.map;
  }

  return {
    scripts,
    evidence,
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

function writeJson(dir: string, name: string, value: unknown): Promise<number> {
  return Bun.write(join(dir, name), `${JSON.stringify(value, null, 2)}\n`);
}

export interface MiniGameOptions extends ReleaseInputs {
  readonly deviceContent?: import("./runtime/runHashes").RunHashes;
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
  { previousAppid, modules: batchModules, deviceContent, ...renderer }: MiniGameOptions,
): Promise<PackagedCode> {
  const { config } = project;
  const subConfig = resolveCodeSubpackages(project);
  const codeEntries = subConfig.entries;
  const subpkgNames = Object.keys(codeEntries);
  const runtime = runtimeSubpackage(project, subConfig);
  const runtimeFile = `subpackages/${runtime}/game.js`;
  const main = gameEntry(project, target, assets, { deviceContent });
  const sources: Record<string, string> = {
    "game.js": miniGameBootstrap(project, target, runtime),
  };
  const own = config.openDataContext;
  if (own !== undefined) {
    const path = own.startsWith("./") ? resolve(project.root, own) : own;
    sources[`${OPEN_DATA}/index.js`] = `import ${JSON.stringify(path)};`;
  }
  const subpkgSources = subpkgNames.map((subName) =>
    miniGameSubpackageEntry(subName, codeEntries[subName]!),
  );
  const buildId = await buildIdOf(
    project,
    target,
    [main, ...Object.values(sources), ...subpkgSources],
    renderer,
    batchModules,
  );
  const modules = new Set<string>();
  const inputs = new Set<string>();
  const warnings: Problem[] = [];
  const sourceMaps: Record<string, string> = {};

  let utf8Prelude = await getMiniGameUtf8Prelude();
  if (renderer.graphics3D) {
    // Some dependencies allocate weak references during module evaluation, before configure().
    for (const feature of ["WeakRef", "FinalizationRegistry"]) {
      utf8Prelude += `\nif (typeof ${feature} !== "function") throw new Error("[render-pixi] ${target} graphics3D requires ${feature}");`;
    }
  }
  const split = await miniGameSplitScripts(
    project,
    target,
    runtimeFile,
    main,
    codeEntries,
    buildId,
    renderer,
    batchModules,
  );
  for (const [file, code] of split.scripts) {
    await Bun.write(join(dir, file), code);
    sourceMaps[file] = split.sourceMaps[file]!;
  }
  for (const module of split.modules) modules.add(module);
  for (const input of split.inputs) inputs.add(input);
  let imports = split.imports;
  warnings.push(...split.warnings);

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
    split.evidence.set(file, script.evidence);
    for (const input of script.inputs) inputs.add(input);
    imports = mergeBundleImports(imports, script.imports);
    warnings.push(...script.warnings);
  }
  const localSubpkgNames = localSubpackages(project, target, subConfig);
  const subpackages = localSubpkgNames.map((name) => ({ name, root: `subpackages/${name}/` }));
  // Every local package needs an entry, including packages with only assets or WASM.
  for (const { name, root } of subpackages) {
    if (name === runtime || Object.hasOwn(codeEntries, name)) continue;
    await Bun.write(join(dir, root, "game.js"), '"use strict";\n');
  }
  await writeJson(dir, "game.json", {
    deviceOrientation: config.orientation,
    showStatusBar: false,
    // Without it iOS runs the game without a JIT.
    [target === "wechat" ? "iOSHighPerformance" : "enableIOSHighPerformanceMode"]: true,
    ...(miniGameConfig(project, target).highPerformancePlus ? HIGH_PERFORMANCE_PLUS[target] : {}),
    [target === "wechat" ? "subpackages" : "subPackages"]: subpackages,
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
    scripts: split.evidence,
    inputs: [...inputs],
    imports,
    warnings,
    buildId,
    sourceMaps,
  };
}
