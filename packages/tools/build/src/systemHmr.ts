import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { parse } from "@babel/parser";
import _traverse from "@babel/traverse";
import {
  buildLogProblem,
  enginePackages,
  formatBuildLog,
  ProblemError,
  type Problem,
  type Project,
} from "@takten/tools-host";

import type { Bundle } from "./bundle";
import { engineResolver, generatedModule, toolsEffect } from "./engineResolver";
import {
  createHmrSharedDepsPlugin,
  isInsideDir,
  safeRealpath,
  SOURCE_FILE_RE,
  type DevUiHmrPlan,
} from "./hmrUi";
import { tsxAutoReactivePlugin } from "./tsxAutoReactiveTransform";
import { inspectSystemHotTargets } from "./uiHotMountTransform";

const traverse: typeof _traverse =
  typeof _traverse === "function"
    ? _traverse
    : (_traverse as unknown as { readonly default: typeof _traverse }).default;

const TSX_FILE_RE = /\.[jt]sx$/i;

const SCHEMA_DEFINER_NAMES = new Set([
  "defineComponent",
  "defineTag",
  "defineRelation",
  "defineEvent",
  "defineBinaryResource",
  "defineRawResource",
  "defineResizableRawResource",
  "defineRuntimeResource",
  "defineActions",
  "defineBlueprint",
]);

const NON_SYSTEM_HOOK_NAMES = new Set([
  "provide",
  "layer",
  "frame",
  "presentationFrame",
  "beforeStep",
  "observe",
  "onAdd",
  "onRemove",
  "startup",
]);

const SYSTEM_SHARED_ALWAYS_SPECIFIERS = ["@takten/ecs", "@takten/core"] as const;

export interface DevSystemHmrPlan {
  readonly systemModules: ReadonlySet<string>;
  /** Root system modules mapped to all system modules they transitively reach. */
  readonly rootDependencies: ReadonlyMap<string, ReadonlySet<string>>;
  /** Project schema-defining modules (components, relations, resources, events, actions). */
  readonly schemaModules: ReadonlySet<string>;
  /** Real absolute path -> served chunk name (e.g. `_hmr_dep_0.js`). */
  sharedDeps: ReadonlyMap<string, string>;
  readonly batchModules: ReadonlyMap<string, string> | undefined;
}

export interface IncrementalSystemBundleResult {
  readonly needsFullReload: boolean;
  readonly reloadReason?: "layout-changed";
  readonly warnings: readonly Problem[];
  readonly modules: readonly {
    readonly path: string;
    readonly url: string;
    readonly key: string;
    readonly blob: Blob;
  }[];
}

interface ModuleRole {
  readonly definesSchema: boolean;
  readonly hasSystem: boolean;
  readonly hasNonSystemHooks: boolean;
}

function inspectModuleRole(filePath: string, code: string): ModuleRole {
  if (!code.includes("define") && !code.includes(".system(")) {
    return { definesSchema: false, hasSystem: false, hasNonSystemHooks: false };
  }
  let definesSchema = false;
  let hasSystem = false;
  let hasNonSystemHooks = false;
  try {
    const ast = parse(code, {
      sourceType: "module",
      plugins: filePath.toLowerCase().endsWith(".tsx")
        ? ["typescript", "jsx"]
        : filePath.toLowerCase().endsWith(".jsx")
          ? ["jsx"]
          : ["typescript"],
    });
    traverse(ast, {
      CallExpression(path) {
        const { callee } = path.node;
        if (callee.type === "Identifier" && SCHEMA_DEFINER_NAMES.has(callee.name)) {
          definesSchema = true;
        } else if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.property.type === "Identifier"
        ) {
          if (callee.property.name === "system") {
            hasSystem = true;
          } else if (NON_SYSTEM_HOOK_NAMES.has(callee.property.name)) {
            hasNonSystemHooks = true;
          } else if (SCHEMA_DEFINER_NAMES.has(callee.property.name)) {
            definesSchema = true;
          }
        }
      },
    });
  } catch {
    // Unparseable files will be reported by the bundler; skip role classification.
  }
  return { definesSchema, hasSystem, hasNonSystemHooks };
}

/**
 * Classifies simulation system modules, pure system helpers, schema modules, and shared dependencies
 * from a discovered dev bundle. Returns `undefined` when no isolated system modules exist.
 */
export function buildDevSystemHmrPlan(
  project: Project,
  bundle: Pick<Bundle, "imports" | "inputs">,
  uiPlan: DevUiHmrPlan | undefined,
  batchModules?: ReadonlyMap<string, string>,
): DevSystemHmrPlan | undefined {
  const gamePkgs = enginePackages("game");
  const realRoot = safeRealpath(project.root);
  const realEntry = safeRealpath(project.entry);
  const realTakten = safeRealpath(join(project.root, ".takten"));
  const authoringFile = join(project.root, "src/authoring.ts");
  const realAuthoring = existsSync(authoringFile) ? safeRealpath(authoringFile) : undefined;
  const realNodeModules = safeRealpath(join(project.root, "node_modules"));

  const isProjectNonUiSource = (realPath: string): boolean =>
    isInsideDir(realPath, realRoot) &&
    !isInsideDir(realPath, realTakten) &&
    !isInsideDir(realPath, realNodeModules) &&
    realPath !== realEntry &&
    realPath !== realAuthoring &&
    SOURCE_FILE_RE.test(realPath) &&
    !TSX_FILE_RE.test(realPath) &&
    !uiPlan?.uiModules.has(realPath);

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

  const schemaModules = new Set<string>();
  const systemRoots = new Set<string>();
  const roles = new Map<string, ModuleRole>();

  for (const file of forward.keys()) {
    if (!isProjectNonUiSource(file)) continue;
    try {
      const text = readFileSync(file, "utf8");
      const role = inspectModuleRole(file, text);
      roles.set(file, role);
      if (role.definesSchema) {
        schemaModules.add(file);
        continue;
      }
    } catch {
      continue;
    }
  }

  const importedByUi = (file: string): boolean => {
    if (!uiPlan) return false;
    for (const caller of reverse.get(file) ?? []) {
      if (uiPlan.uiModules.has(caller)) return true;
    }
    return false;
  };

  for (const [file, role] of roles) {
    if (role.definesSchema || importedByUi(file)) continue;
    if (role.hasSystem && !role.hasNonSystemHooks) {
      systemRoots.add(file);
    }
  }

  // Also detect direct `b.system(phase, name, importedFn)` targets from entry/plugin files.
  for (const file of forward.keys()) {
    if (
      !isInsideDir(file, realRoot) ||
      isInsideDir(file, realTakten) ||
      isInsideDir(file, realNodeModules)
    ) {
      continue;
    }
    if (!SOURCE_FILE_RE.test(file)) continue;
    try {
      const text = readFileSync(file, "utf8");
      if (!text.includes(".system(")) continue;
      for (const target of inspectSystemHotTargets(project, file, text, "web")) {
        if (
          isProjectNonUiSource(target.absPath) &&
          !schemaModules.has(target.absPath) &&
          !importedByUi(target.absPath)
        ) {
          systemRoots.add(target.absPath);
        }
      }
    } catch {
      // Ignore unreadable files during root inspection; build step surfaces real errors.
    }
  }

  if (systemRoots.size === 0 && schemaModules.size === 0) return undefined;

  // Collect all project non-schema modules reachable from systemRoots as candidate helpers.
  const candidates = new Set<string>(systemRoots);
  const stack = [...systemRoots];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const dep of forward.get(cur) ?? []) {
      if (
        !candidates.has(dep) &&
        isProjectNonUiSource(dep) &&
        !schemaModules.has(dep) &&
        !importedByUi(dep)
      ) {
        candidates.add(dep);
        stack.push(dep);
      }
    }
  }

  // Disqualify non-root helpers imported by any non-system module (e.g. main entry or UI).
  let changed = true;
  while (changed) {
    changed = false;
    for (const file of candidates) {
      if (systemRoots.has(file)) continue;
      const callers = reverse.get(file) ?? new Set();
      for (const caller of callers) {
        if (!candidates.has(caller)) {
          candidates.delete(file);
          changed = true;
          break;
        }
      }
    }
  }

  const rootDependencies = new Map<string, Set<string>>();
  for (const root of systemRoots) {
    if (!candidates.has(root)) continue;
    const reachable = new Set<string>();
    const visit = [root];
    while (visit.length > 0) {
      const cur = visit.pop()!;
      if (reachable.has(cur)) continue;
      reachable.add(cur);
      for (const dep of forward.get(cur) ?? []) {
        if (candidates.has(dep) && !reachable.has(dep) && !systemRoots.has(dep)) visit.push(dep);
      }
    }
    rootDependencies.set(root, reachable);
  }

  // Collect shared dependencies imported by system modules + core ECS/App packages.
  const depSet = new Set<string>();
  if (candidates.size > 0) {
    for (const spec of SYSTEM_SHARED_ALWAYS_SPECIFIERS) {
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
  }

  const sortedDeps = [...depSet].sort();
  const sharedDeps = new Map<string, string>();
  for (let i = 0; i < sortedDeps.length; i++) {
    sharedDeps.set(sortedDeps[i]!, `_hmr_dep_${i}.js`);
  }

  return {
    systemModules: candidates,
    rootDependencies,
    schemaModules,
    sharedDeps,
    batchModules,
  };
}

/**
 * Merges `sharedDeps` from both UI HMR and System HMR plans into a single deterministic chunk table
 * so the initial dev bundle and every incremental UI or System HMR module share identical singletons.
 */
export function mergeDevHmrSharedDeps(
  uiPlan: DevUiHmrPlan | undefined,
  systemPlan: DevSystemHmrPlan | undefined,
): ReadonlyMap<string, string> | undefined {
  const keys = new Set<string>();
  if (uiPlan) {
    for (const absPath of uiPlan.sharedDeps.keys()) keys.add(absPath);
  }
  if (systemPlan) {
    for (const absPath of systemPlan.sharedDeps.keys()) keys.add(absPath);
  }
  if (keys.size === 0) return undefined;

  const sorted = [...keys].sort();
  const merged = new Map<string, string>();
  for (let i = 0; i < sorted.length; i++) {
    merged.set(sorted[i]!, `_hmr_dep_${i}.js`);
  }
  if (uiPlan) {
    uiPlan.sharedDeps = merged;
    const hmrReal = enginePackages("game").get("@takten/ui/hmr");
    if (hmrReal) {
      const chunk = merged.get(safeRealpath(hmrReal));
      if (chunk) uiPlan.hmrRegistryUrl = `/code/${chunk}`;
    }
  }
  if (systemPlan) {
    systemPlan.sharedDeps = merged;
  }
  return merged;
}

/** Rebundles only the affected simulation system root module(s) for incremental snapshot HMR. */
export async function bundleIncrementalSystemModules(
  project: Project,
  changedFiles: readonly string[],
  plan: DevSystemHmrPlan,
  version: number,
): Promise<IncrementalSystemBundleResult> {
  const changedSet = new Set(changedFiles.map(safeRealpath));
  if (changedSet.size === 0) {
    return { needsFullReload: true, warnings: [], modules: [] };
  }
  for (const file of changedSet) {
    if (plan.schemaModules.has(file)) {
      return {
        needsFullReload: true,
        reloadReason: "layout-changed",
        warnings: [],
        modules: [],
      };
    }
    if (!plan.systemModules.has(file)) {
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
    allowedInlined: plan.systemModules,
    onUnsharedImport: () => {
      unsharedDetected = true;
    },
  });

  const roots = [...affectedRoots];
  const modules: IncrementalSystemBundleResult["modules"][number][] = [];

  for (let i = 0; i < roots.length; i++) {
    const entryPath = roots[i]!;
    const result = await Bun.build({
      entrypoints: [entryPath],
      files: given,
      target: "browser",
      format: "esm",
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
        `[build] incremental system HMR failed for ${entryPath}:\n${details}`,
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
    const key = `_hmr/sys-${version}-${i}-${safeName}.js`;
    modules.push({
      path: relPath,
      url: `/code/${key}`,
      key,
      blob: output,
    });
  }

  return { needsFullReload: false, warnings, modules };
}
