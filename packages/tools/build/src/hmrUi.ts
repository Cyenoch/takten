import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  buildLogProblem,
  enginePackages,
  formatBuildLog,
  ProblemError,
  type Problem,
  type Project,
} from "@takten/tools-host";

import type { Bundle, BundleOptions, EntryModuleSpec } from "./bundle";
import { engineResolver, generatedEntry, generatedModule, toolsEffect } from "./engineResolver";
import { resolveBuildSibling } from "./sibling";
import { tsxAutoReactivePlugin } from "./tsxAutoReactiveTransform";
import { inspectUiHotMountTargets } from "./uiHotMountTransform";

const UI_ENTRY_SPECIFIERS = [
  "@takten/ui",
  "@takten/ui/hmr",
  "@takten/ui/jsx-runtime",
  "@takten/ui/jsx-dev-runtime",
  "@takten/ui-kit",
] as const;

const SHARED_ALWAYS_SPECIFIERS = [...UI_ENTRY_SPECIFIERS, "@takten/signals"] as const;

const SIMULATION_PACKAGES = new Set([
  "@takten/ecs",
  "@takten/physics2d",
  "@takten/physics2d-box2d",
  "@takten/physics2d-rapier",
  "@takten/physics2d-builtin",
  "@takten/replay",
  "@takten/net",
  "@takten/server",
  "@takten/scene",
  "@takten/scene/runtime",
]);

export const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/i;
const transpilers = {
  ts: new Bun.Transpiler({ loader: "ts" }),
  tsx: new Bun.Transpiler({ loader: "tsx" }),
  js: new Bun.Transpiler({ loader: "js" }),
  jsx: new Bun.Transpiler({ loader: "jsx" }),
};

export interface DevUiHmrPlan {
  readonly uiModules: ReadonlySet<string>;
  /** Root UI modules imported by non-UI modules, mapped to all UI modules they transitively reach. */
  readonly rootDependencies: ReadonlyMap<string, ReadonlySet<string>>;
  /** Real absolute path -> served chunk name (e.g. `_hmr_dep_0.js`). */
  sharedDeps: ReadonlyMap<string, string>;
  /** Served URL path for `@takten/ui/hmr` (e.g. `/code/_hmr_dep_1.js`). */
  hmrRegistryUrl: string;
  readonly batchModules: ReadonlyMap<string, string> | undefined;
}

export interface IncrementalUiBundleResult {
  readonly needsFullReload: boolean;
  readonly warnings: readonly Problem[];
  readonly modules: readonly {
    readonly path: string;
    readonly url: string;
    readonly hmrUrl: string;
    readonly key: string;
    readonly blob: Blob;
  }[];
}

export function safeRealpath(path: string): string {
  try {
    return existsSync(path) ? realpathSync(path) : resolve(path);
  } catch {
    return resolve(path);
  }
}

export function isInsideDir(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function hasDefaultExport(filePath: string): boolean {
  try {
    const code = readFileSync(filePath, "utf8");
    const ext = filePath.toLowerCase();
    const loader = ext.endsWith(".tsx")
      ? transpilers.tsx
      : ext.endsWith(".jsx")
        ? transpilers.jsx
        : ext.endsWith(".js") || ext.endsWith(".mjs") || ext.endsWith(".cjs")
          ? transpilers.js
          : transpilers.ts;
    return loader.scan(code).exports.includes("default");
  } catch {
    return false;
  }
}

function makeReexportModule(absPath: string): string {
  const target = JSON.stringify(absPath);
  if (hasDefaultExport(absPath)) {
    return `export { default } from ${target};\nexport * from ${target};\n`;
  }
  return `export * from ${target};\n`;
}

/**
 * Classifies UI-only modules and shared non-UI dependencies from a discovered dev bundle.
 * Returns `undefined` when the game does not use `@takten/ui` or has no isolated UI modules.
 */
export function buildDevUiHmrPlan(
  project: Project,
  bundle: Pick<Bundle, "imports" | "inputs">,
  batchModules?: ReadonlyMap<string, string>,
): DevUiHmrPlan | undefined {
  const gamePkgs = enginePackages("game");
  const uiPkgFiles = new Set<string>();
  for (const spec of UI_ENTRY_SPECIFIERS) {
    const resolved = gamePkgs.get(spec);
    if (resolved) uiPkgFiles.add(safeRealpath(resolved));
  }
  const hmrReal = gamePkgs.get("@takten/ui/hmr")
    ? safeRealpath(gamePkgs.get("@takten/ui/hmr")!)
    : undefined;
  const simPkgFiles = new Set<string>();
  for (const spec of SIMULATION_PACKAGES) {
    const resolved = gamePkgs.get(spec);
    if (resolved) simPkgFiles.add(safeRealpath(resolved));
  }

  const inputReals = new Set(bundle.inputs.map(safeRealpath));
  const usesUi = [...uiPkgFiles].some((f) => inputReals.has(f));
  if (!usesUi || !hmrReal) return undefined;

  const realRoot = safeRealpath(project.root);
  const realEntry = safeRealpath(project.entry);
  const realTakten = safeRealpath(join(project.root, ".takten"));
  const authoringFile = join(project.root, "src/authoring.ts");
  const realAuthoring = existsSync(authoringFile) ? safeRealpath(authoringFile) : undefined;
  const realNodeModules = safeRealpath(join(project.root, "node_modules"));

  const isProjectSource = (realPath: string): boolean =>
    isInsideDir(realPath, realRoot) &&
    !isInsideDir(realPath, realTakten) &&
    !isInsideDir(realPath, realNodeModules) &&
    realPath !== realEntry &&
    realPath !== realAuthoring &&
    SOURCE_FILE_RE.test(realPath);

  const forward = new Map<string, Set<string>>();
  const reverse = new Map<string, Set<string>>();
  for (const [importer, specs] of bundle.imports) {
    const realImp = safeRealpath(importer);
    let targets = forward.get(realImp);
    if (!targets) {
      targets = new Set();
      forward.set(realImp, targets);
    }
    for (const target of specs.values()) {
      const realTarget = safeRealpath(target);
      targets.add(realTarget);
      let callers = reverse.get(realTarget);
      if (!callers) {
        callers = new Set();
        reverse.set(realTarget, callers);
      }
      callers.add(realImp);
    }
  }

  // Candidate UI modules: project source files (excluding entry/authoring) that import UI without simulation deps.
  const candidates = new Set<string>();
  for (const file of forward.keys()) {
    if (!isProjectSource(file)) continue;
    const deps = forward.get(file)!;
    let hasSim = false;
    for (const dep of deps) {
      if (simPkgFiles.has(dep)) {
        hasSim = true;
        break;
      }
    }
    if (!hasSim) candidates.add(file);
  }

  // Keep only candidates that transitively import @takten/ui* within candidate/UI boundaries.
  const reachesUi = new Map<string, boolean>();
  const visiting = new Set<string>();
  const checkReachesUi = (file: string): boolean => {
    const cached = reachesUi.get(file);
    if (cached !== undefined) return cached;
    if (uiPkgFiles.has(file)) return true;
    if (!candidates.has(file) || visiting.has(file)) return false;
    visiting.add(file);
    let ok = false;
    for (const dep of forward.get(file) ?? []) {
      if (checkReachesUi(dep)) {
        ok = true;
        break;
      }
    }
    visiting.delete(file);
    reachesUi.set(file, ok);
    return ok;
  };
  for (const file of candidates) {
    if (!checkReachesUi(file)) candidates.delete(file);
  }

  // Disqualify any candidate imported by a non-UI project module that itself does not touch UI (e.g. ECS systems).
  let changed = true;
  while (changed) {
    changed = false;
    for (const file of candidates) {
      const callers = reverse.get(file) ?? new Set();
      for (const caller of callers) {
        if (caller === realEntry || candidates.has(caller)) continue;
        // Allow UI plugin files (that import @takten/ui) to mount UI modules cleanly.
        const callerDeps = forward.get(caller);
        const callerTouchesUi =
          callerDeps !== undefined && [...callerDeps].some((d) => uiPkgFiles.has(d));
        if (!callerTouchesUi) {
          candidates.delete(file);
          changed = true;
          break;
        }
      }
    }
  }

  if (candidates.size === 0) return undefined;

  const extraRoots = new Set<string>();
  for (const file of candidates) {
    try {
      const text = readFileSync(file, "utf8");
      if (!text.includes("mountHot") && !text.includes(".mount(")) continue;
      for (const target of inspectUiHotMountTargets(project, file, text, "web")) {
        if (target.absPath !== file && candidates.has(target.absPath)) {
          extraRoots.add(target.absPath);
        }
      }
    } catch {
      // Ignore unreadable candidate during root inspection; build step will surface real errors.
    }
  }

  // Build root UI boundaries (UI modules imported directly by non-UI modules, or targeted by mountHot).
  const rootDependencies = new Map<string, Set<string>>();
  for (const file of candidates) {
    const callers = reverse.get(file) ?? new Set();
    const isRoot = extraRoots.has(file) || [...callers].some((c) => !candidates.has(c));
    if (!isRoot) continue;
    const reachable = new Set<string>();
    const stack = [file];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (reachable.has(cur)) continue;
      reachable.add(cur);
      for (const dep of forward.get(cur) ?? []) {
        if (candidates.has(dep) && !reachable.has(dep) && !extraRoots.has(dep)) stack.push(dep);
      }
    }
    rootDependencies.set(file, reachable);
  }

  // Collect all shared non-UI dependencies imported by any UI module + core UI/signals packages.
  const depSet = new Set<string>();
  for (const spec of SHARED_ALWAYS_SPECIFIERS) {
    const resolved = gamePkgs.get(spec);
    if (resolved) depSet.add(safeRealpath(resolved));
  }
  for (const file of candidates) {
    for (const dep of forward.get(file) ?? []) {
      if (!candidates.has(dep) && SOURCE_FILE_RE.test(dep)) {
        depSet.add(dep);
      }
    }
  }

  const sortedDeps = [...depSet].sort();
  const sharedDeps = new Map<string, string>();
  for (let i = 0; i < sortedDeps.length; i++) {
    sharedDeps.set(sortedDeps[i]!, `_hmr_dep_${i}.js`);
  }
  const hmrDepFile = sharedDeps.get(hmrReal)!;

  return {
    uiModules: candidates,
    rootDependencies,
    sharedDeps,
    hmrRegistryUrl: `/code/${hmrDepFile}`,
    batchModules,
  };
}

export function createHmrSharedDepsPlugin(
  project: Project,
  sharedDeps: ReadonlyMap<string, string>,
  options: {
    readonly urlPrefix: string;
    readonly selfEntries?: ReadonlyMap<string, string>;
    readonly allowedInlined?: ReadonlySet<string>;
    readonly onUnsharedImport?: (resolvedPath: string) => void;
  },
): Bun.BunPlugin {
  const gamePkgs = enginePackages("game");
  const toolsPkgs = enginePackages("plugin");
  const runtimeEntry = safeRealpath(resolveBuildSibling(import.meta.dir, "runtime/index.ts"));

  const lookupShared = (
    resolvedPath: string,
    importer: string,
  ): { path: string; external: true } | undefined => {
    const realTarget = safeRealpath(resolvedPath);
    const ownTarget = options.selfEntries?.get(importer);
    if (ownTarget !== undefined && safeRealpath(ownTarget) === realTarget) {
      return undefined;
    }
    const chunk = sharedDeps.get(realTarget);
    if (chunk !== undefined) {
      return { path: `${options.urlPrefix}${chunk}`, external: true };
    }
    if (options.onUnsharedImport && !options.allowedInlined?.has(realTarget)) {
      options.onUnsharedImport(realTarget);
    }
    return undefined;
  };

  return {
    name: "hmr-shared-deps",
    setup(build) {
      build.onResolve({ filter: /^@takten\// }, ({ path, importer }) => {
        if (path === "@takten/build/runtime") {
          return lookupShared(runtimeEntry, importer);
        }
        const resolved = gamePkgs.get(path) ?? toolsPkgs.get(path);
        if (!resolved) return undefined;
        return lookupShared(resolved, importer);
      });

      build.onResolve({ filter: /^@project\// }, ({ path, importer }) => {
        const name = path.slice("@project/".length);
        return lookupShared(generatedModule(project, name), importer);
      });

      build.onResolve({ filter: /^\.\.?\// }, ({ path, importer }) => {
        if (!importer) return undefined;
        try {
          const resolved = Bun.resolveSync(path, dirname(importer));
          return lookupShared(resolved, importer);
        } catch {
          return undefined;
        }
      });

      build.onResolve({ filter: /^(?:effect|pixi\.js)(?:\/.*)?$/ }, ({ path, importer }) => {
        try {
          const resolved = Bun.resolveSync(path, import.meta.dir);
          return lookupShared(resolved, importer);
        } catch {
          return undefined;
        }
      });
    },
  };
}

/** Builds entry specs and plugins for the initial dev page bundle with shared HMR chunks. */
export function prepareHotDevEntries(
  project: Project,
  gameEntrySource: string,
  sharedDeps: ReadonlyMap<string, string>,
): {
  readonly entries: readonly EntryModuleSpec[];
  readonly options: Pick<BundleOptions, "plugins" | "entryNaming" | "toolModules">;
} {
  const selfEntries = new Map<string, string>();
  const depEntries: EntryModuleSpec[] = [];
  for (const [absPath, chunkName] of sharedDeps) {
    const key = chunkName.replace(/\.js$/, "");
    const entryPath = join(project.root, ".takten", `${key}.ts`);
    selfEntries.set(entryPath, absPath);
    depEntries.push({
      key,
      path: entryPath,
      source: makeReexportModule(absPath),
    });
  }

  return {
    entries: [
      { key: "main", path: generatedEntry(project), source: gameEntrySource },
      ...depEntries,
    ],
    options: {
      entryNaming: "[name].[ext]",
      plugins: [
        createHmrSharedDepsPlugin(project, sharedDeps, {
          urlPrefix: "./",
          selfEntries,
        }),
      ],
    },
  };
}

/** Builds entry specs and plugins for the initial dev page bundle with shared UI/signals chunks. */
export function prepareHotUiDevEntries(
  project: Project,
  gameEntrySource: string,
  plan: DevUiHmrPlan,
): {
  readonly entries: readonly EntryModuleSpec[];
  readonly options: Pick<BundleOptions, "plugins" | "entryNaming" | "toolModules">;
} {
  return prepareHotDevEntries(project, gameEntrySource, plan.sharedDeps);
}

/** Rebundles only the affected UI module(s) for incremental ESM hot-swap. */
export async function bundleIncrementalUiModules(
  project: Project,
  changedFiles: readonly string[],
  plan: DevUiHmrPlan,
  version: number,
): Promise<IncrementalUiBundleResult> {
  const changedSet = new Set(changedFiles.map(safeRealpath));
  if (changedSet.size === 0) {
    return { needsFullReload: true, warnings: [], modules: [] };
  }
  for (const file of changedSet) {
    if (!plan.uiModules.has(file)) {
      return { needsFullReload: true, warnings: [], modules: [] };
    }
  }
  const affectedRoots = new Set<string>();
  for (const [rootFile, deps] of plan.rootDependencies) {
    for (const changed of changedSet) {
      if (deps.has(changed)) {
        affectedRoots.add(rootFile);
        break;
      }
    }
  }
  for (const changed of changedSet) {
    if (!plan.rootDependencies.has(changed) && plan.uiModules.has(changed)) {
      const coveredByRoot = [...affectedRoots].some((r) =>
        plan.rootDependencies.get(r)?.has(changed),
      );
      if (!coveredByRoot) affectedRoots.add(changed);
    }
  }
  if (affectedRoots.size === 0) {
    return { needsFullReload: true, warnings: [], modules: [] };
  }

  const realRoot = safeRealpath(project.root);
  const generated = new Map(plan.batchModules);
  const given: Record<string, string | Uint8Array> = Object.fromEntries(
    [...generated].map(([name, text]) => [generatedModule(project, name), text]),
  );

  let unsharedDetected = false;
  const warnings: Problem[] = [];
  const hmrPlugin = createHmrSharedDepsPlugin(project, plan.sharedDeps, {
    urlPrefix: "/code/",
    allowedInlined: plan.uiModules,
    onUnsharedImport: () => {
      unsharedDetected = true;
    },
  });

  const roots = [...affectedRoots];
  const modules: IncrementalUiBundleResult["modules"][number][] = [];

  for (let i = 0; i < roots.length; i++) {
    const entryPath = roots[i]!;
    const result = await Bun.build({
      entrypoints: [entryPath],
      files: given,
      target: "browser",
      format: "esm",
      jsx: { runtime: "automatic", importSource: "@takten/ui", development: true },
      sourcemap: "inline",
      splitting: false,
      define: {
        "process.env.NODE_ENV": JSON.stringify("development"),
        "import.meta.env.PLATFORM": JSON.stringify("web"),
        "import.meta.env.BUILD_ID": JSON.stringify("dev"),
      },
      plugins: [
        hmrPlugin,
        engineResolver(project, generated, {
          strictModules: plan.batchModules !== undefined,
          allowServer: false,
        }),
        toolsEffect(),
        tsxAutoReactivePlugin({
          project,
          hotMountMode: "dev",
          platform: "web",
          given,
          warnings,
        }),
      ],
      throw: false,
    });
    if (!result.success) {
      const details = result.logs.map(formatBuildLog).join("\n");
      throw new ProblemError(
        `[build] incremental UI HMR failed for ${entryPath}:\n${details}`,
        result.logs.map((log) => buildLogProblem(project, log)),
      );
    }
    if (unsharedDetected) {
      return { needsFullReload: true, warnings, modules: [] };
    }
    const output = result.outputs.find((o) => o.kind === "entry-point") ?? result.outputs[0];
    if (!output) {
      return { needsFullReload: true, warnings, modules: [] };
    }
    const relPath = relative(realRoot, entryPath).replaceAll("\\", "/");
    const safeName = relPath.replace(/[^A-Za-z0-9._-]/g, "_");
    const key = `_hmr/${version}-${i}-${safeName}.js`;
    modules.push({
      path: relPath,
      url: `/code/${key}`,
      hmrUrl: plan.hmrRegistryUrl,
      key,
      blob: output,
    });
  }

  return { needsFullReload: false, warnings, modules };
}
