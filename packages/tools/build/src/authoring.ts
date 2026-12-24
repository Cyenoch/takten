import { hasCollisionTools, hasModelTools } from "./modelSources";
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, realpathSync } from "node:fs";
import { join, posix } from "node:path";
import type { AnimationEventDef } from "@takten/animation";
import { findDataKind, projectCommands, type Command, type DataKind } from "@takten/commands";
import { bindParticleRecipes } from "@takten/particles/authoring";
import type { ParticleEffectsInput } from "@takten/particles";
import { ComponentRegistry, FieldContractError } from "@takten/scene";
import {
  changedEngineSources,
  importCode,
  problemFile,
  ProblemError,
  problemsOf,
  type Problem,
  type Project,
} from "@takten/tools-host";

import { Effect } from "effect";

import { bundleCode, type Bundle } from "./bundle";
import {
  discoverComponentFiles,
  registerDiscoveredComponents,
  type DiscoveredComponentFile,
  type DiscoveredComponentRuntimeEntry,
} from "./componentDiscovery";
import { DOC_STUBS } from "./engineResolver";
import { createMessagesDataKind } from "./i18n";
import { resolveBuildSibling } from "./sibling";
import { createTableDataKinds, loadTablesSchema } from "./tables";

/** Exports `registry`, which describes the project's components to the tools. Never part of a game. */
export const authoringFile = (project: Project): string =>
  join(project.root, "src", "authoring.ts");

/** What `src/authoring.ts` exports, as the tools use it. */
export interface LoadedAuthoring {
  /** The same recipe collection passed to particlesPlugin({ effects }). */
  readonly preparationSets?: import("./sceneCompiler").PreparationSets;
  readonly particleEffects?: ParticleEffectsInput;
  readonly navigation3D?: readonly import("@takten/navigation/spatial/map").MapRecipe3D[];
  readonly registry: ComponentRegistry;
  /** Formats of files that are edited besides scenes and prefabs, e.g. tile sets. */
  readonly dataKinds: readonly DataKind[];
  /** The project's commands besides the built-in ones, checked by `projectCommands`. */
  readonly commands: readonly Command[];
  /** The events that clips may fire. */
  readonly animationEvents?: readonly AnimationEventDef[];
  /** Of the project's code that it was made by. The engine's is that of this process. */
  readonly codeHash: string;
  /** Absolute paths of that code, with the engine's. */
  readonly sources: readonly string[];
  /**
   * The project's files that this was made of, with the content that they had then: `Bundle.read`. Whoever needs the
   * same code somewhere else, like the editor for its page, bundles these and never reads the files again.
   */
  readonly files: ReadonlyMap<string, Uint8Array>;
  /** Which file each import of those files meant then: `Bundle.imports`. */
  readonly imports: Bundle["imports"];
  /** Auto-discovered `defineComponent` / `defineTag` modules merged into `registry`. */
  readonly discovered?: readonly DiscoveredComponentFile[];
}

export class EngineRestartRequired extends ProblemError {
  constructor(
    project: Project,
    readonly changed: readonly string[],
  ) {
    super(
      `[authoring] the engine changed after the tools started. Restart \`takten dev\` or the editor.\n${changed.join("\n")}`,
      changed.map((file): Problem => ({
        severity: "error",
        code: "authoring",
        file: problemFile(project, file),
        message: "changed after the tools started, which keep the engine they started with",
        fix: "restart the tools, e.g. `takten dev` or the editor",
      })),
    );
  }
}

/**
 * Refuses to go on with an engine that differs from the one of this process. The project's code shares the engine with
 * the tools, so that commands and errors are the tools' own; a changed engine takes a new process.
 * `used`: the files that are about to be used together with what this process runs, e.g. those of a bundle. Files of
 * the project are never the engine's, also if the project lies in the engine's folder like the examples.
 */
export function assertEngineCurrent(project: Project, used: readonly string[]): void {
  const own = `${realpathSync(project.root)}/`;
  const changed = changedEngineSources(used.filter((file) => !file.startsWith(own))).sort();
  if (changed.length) throw new EngineRestartRequired(project, changed);
}

const isPackage = (file: string) => file.includes("/node_modules/");

/**
 * Throws if `bundle`, which was made of `authoring.files` and `authoring.imports`, took another file for an import of
 * one of them than the load did: a file that is new since, or gone. Such a bundle is not of the code that was loaded,
 * although every file that both read has the same content. What a package imports, and which file of a package an
 * import means, may differ between a bundle for the tools and one for a page.
 */
export function assertSameImports(authoring: LoadedAuthoring, bundle: Bundle): void {
  const other: string[] = [];
  for (const [module, loaded] of authoring.imports) {
    if (!authoring.files.has(module) || isPackage(module)) continue;
    for (const [name, before] of loaded) {
      const now = bundle.imports.get(module)?.get(name);
      // What the load did not read, e.g. a module that the tools make, is no file that another one could replace.
      if (now === undefined || !authoring.files.has(before)) continue;
      if (isPackage(before) && isPackage(now)) continue;
      if (now !== before) other.push(`${module}: "${name}" is ${now} now, and was ${before}`);
    }
  }
  if (other.length === 0) return;
  throw new Error(
    `[authoring] the project's files changed while its code was built, which is not built from two states of them:\n${other.join("\n")}`,
  );
}

function mergeImports(a: Bundle["imports"], b: Bundle["imports"]): Bundle["imports"] {
  if (b.size === 0) return a;
  const out = new Map<string, Map<string, string>>();
  for (const [importer, specs] of a) out.set(importer, new Map(specs));
  for (const [importer, specs] of b) {
    const target = out.get(importer) ?? new Map<string, string>();
    for (const [spec, resolved] of specs) target.set(spec, resolved);
    out.set(importer, target);
  }
  return out;
}

async function mergeDerivedDataKinds(
  project: Project,
  authored: readonly DataKind[],
  derivedTableKinds: readonly DataKind[],
  registry: ComponentRegistry,
  events: readonly AnimationEventDef[],
): Promise<readonly DataKind[]> {
  const { i18n, tables } = project.config;
  const merged = hasModelTools(project)
    ? (await import("@takten/voxel/authoring")).modelDataKinds(authored, { registry, events })
    : [...authored];
  if (hasCollisionTools(project)) merged.push((await import("./collision")).collisionKind);
  if (i18n) {
    const dir = i18n.dir.replace(/^\/+|\/+$/g, "");
    const sample = posix.normalize(`${dir}/${i18n.source}.messages`);
    if (!findDataKind(merged, sample)) {
      merged.push(createMessagesDataKind(i18n));
    }
  }
  if (tables && derivedTableKinds.length > 0) {
    const dir = tables.dir.replace(/^\/+|\/+$/g, "");
    for (const kind of derivedTableKinds) {
      const sample = kind.matches ? undefined : posix.normalize(`${dir}/table${kind.suffix}`);
      const alreadyCovered =
        sample !== undefined
          ? findDataKind(merged, sample) !== undefined
          : merged.some((existing) => existing === kind);
      if (!alreadyCovered) merged.push(kind);
    }
  }
  return merged;
}

function modulesSignature(modules?: ReadonlyMap<string, string>): string {
  if (!modules || modules.size === 0) return "";
  const hasher = new Bun.CryptoHasher("sha256");
  for (const name of [...modules.keys()].sort()) {
    hasher.update(name);
    hasher.update("\0");
    hasher.update(modules.get(name)!);
    hasher.update("\0");
  }
  return hasher.digest("hex");
}

const REGISTER_DISCOVERED = resolveBuildSibling(import.meta.dir, "registerDiscovered.ts");

function buildAuthoringEntrySource(
  authoringPath: string | undefined,
  discovered: readonly DiscoveredComponentFile[],
): string {
  const imports: string[] = [];
  if (authoringPath !== undefined) {
    imports.push(`import * as __authoring from ${JSON.stringify(authoringPath)};`);
  }
  const entries: string[] = [];
  discovered.forEach((item, index) => {
    const varName = `__disc_${index}`;
    imports.push(`import * as ${varName} from ${JSON.stringify(item.absPath)};`);
    for (const exp of item.exports) {
      entries.push(
        `  { relPath: ${JSON.stringify(item.relPath)}, exportName: ${JSON.stringify(exp.exportName)}, def: ${varName}[${JSON.stringify(exp.exportName)}] },`,
      );
    }
  });
  return [
    ...imports,
    ...(authoringPath !== undefined ? [`export { __authoring };`] : []),
    `export const __discovered = [\n${entries.join("\n")}\n];`,
  ].join("\n");
}

/**
 * Generates a browser-safe authoring module merging `src/authoring.ts` (if present) and all
 * auto-discovered `defineComponent` / `defineTag` exports under `src/` so the browser editor's
 * `registry` matches `loadAuthoring(project)` on the server.
 */
export function editorAuthoringSource(
  project: Project,
  discovered: readonly DiscoveredComponentFile[] = discoverComponentFiles(project),
): string {
  const file = authoringFile(project);
  const hasAuthoringFile = existsSync(file);
  const models = hasModelTools(project);
  const lines = [
    buildAuthoringEntrySource(hasAuthoringFile ? file : undefined, discovered),
    ...(models ? ['import { modelDataKinds } from "@takten/voxel/authoring";'] : []),
    ...(hasCollisionTools(project)
      ? ['import { collisionKind } from "@takten/build/collision";']
      : []),
    `import { ComponentRegistry } from "@takten/scene";`,
    `import { mergeDiscoveredComponents } from ${JSON.stringify(REGISTER_DISCOVERED)};`,
    hasAuthoringFile
      ? `export const registry = __authoring.registry ?? new ComponentRegistry();`
      : `export const registry = new ComponentRegistry();`,
    `if (__discovered.length > 0) mergeDiscoveredComponents(registry, __discovered, ${hasAuthoringFile ? JSON.stringify("src/authoring.ts") : "undefined"});`,
    `export const navigation3D = ${hasAuthoringFile ? "__authoring.navigation3D ?? " : ""}[];`,
    `export const commands = ${hasAuthoringFile ? "__authoring.commands ?? " : ""}[];`,
    `export const animationEvents = ${hasAuthoringFile ? "__authoring.animationEvents ?? " : ""}[];`,
    'import { bindParticleRecipes } from "@takten/particles/authoring";',
    `export const particleEffects = ${hasAuthoringFile ? "__authoring.particleEffects" : "undefined"};`,
    `export const vfxSubjects = ${hasAuthoringFile ? "__authoring.vfxSubjects" : "undefined"};`,
    `const authored = bindParticleRecipes(${hasAuthoringFile ? "__authoring.dataKinds ?? " : ""}[], particleEffects);`,
    `export const dataKinds = ${models ? "modelDataKinds(authored, { registry, events: animationEvents })" : "authored"};`,
    ...(hasCollisionTools(project) ? ["dataKinds.push(collisionKind);"] : []),
  ];
  return `${lines.join("\n")}\n`;
}

function withDocStubs(modules?: ReadonlyMap<string, string>): {
  readonly modules: ReadonlyMap<string, string>;
  readonly strictModules: boolean;
} {
  const strictModules = modules !== undefined;
  const needDocuments = !modules?.has("documents");
  const needPrefabs = !modules?.has("prefabs");
  if (!needDocuments && !needPrefabs) {
    return { modules: modules!, strictModules };
  }
  const merged = new Map(modules);
  if (needDocuments) merged.set("documents", DOC_STUBS.documents);
  if (needPrefabs) merged.set("prefabs", DOC_STUBS.prefabs);
  return { modules: merged, strictModules };
}

/**
 * Reads `src/authoring.ts` (when present) and auto-discovered `defineComponent` / `defineTag` modules
 * under `src/`, merges them into one `ComponentRegistry`, and checks project commands.
 * Automatically merges derived `DataKind`s for `takten.json` `i18n` and `tables` so CLI/MCP sessions,
 * `scenes.ts`, and `projectCommands` share one canonical set.
 * `known`: what somebody has loaded of the project before. Code that is still the same does not run again: what it
 * exported then goes on, with the files as they were read now.
 */
async function readAuthoring(
  project: Project,
  known?: LoadedAuthoring,
  modules?: ReadonlyMap<string, string>,
): Promise<LoadedAuthoring> {
  const file = authoringFile(project);
  const hasAuthoringFile = existsSync(file);
  const discovered = discoverComponentFiles(project);

  let entryBlob: Bun.BuildArtifact | undefined;
  let inputs: readonly string[] = [];
  let engine: readonly string[] = [];
  let read: ReadonlyMap<string, Uint8Array> = new Map();
  let imports: Bundle["imports"] = new Map();

  if (hasAuthoringFile || discovered.length > 0) {
    const source = buildAuthoringEntrySource(hasAuthoringFile ? file : undefined, discovered);
    const resolvedModules = withDocStubs(modules);
    const bundled = await bundleCode(project, "headless", source, {
      externalEngine: true,
      keepRead: true,
      modules: resolvedModules.modules,
      strictModules: resolvedModules.strictModules,
    });
    entryBlob = bundled.entry;
    inputs = bundled.inputs;
    engine = bundled.engine;
    read = bundled.read;
    imports = bundled.imports;
  }

  const tablesSchema = await loadTablesSchema(project);
  const allEngine = tablesSchema
    ? [...new Set([...engine, ...tablesSchema.bundle.engine])]
    : engine;
  assertEngineCurrent(project, allEngine);

  const combinedInputs = tablesSchema
    ? [...new Set([...inputs, ...tablesSchema.bundle.inputs])]
    : inputs;
  const combinedRead = new Map(read);
  if (tablesSchema) {
    for (const [k, v] of tablesSchema.bundle.read) combinedRead.set(k, v);
  }
  const combinedImports = tablesSchema
    ? mergeImports(imports, tablesSchema.bundle.imports)
    : imports;

  const configSignature = JSON.stringify({
    models: hasModelTools(project),
    i18n: project.config.i18n ?? null,
    tables: project.config.tables ?? null,
  });
  const entryHash = entryBlob !== undefined ? (entryBlob.hash ?? "") : "no-authoring";
  const codeHash = `${entryHash}|${tablesSchema?.bundle.entry.hash ?? ""}|${configSignature}|${modulesSignature(modules)}`;
  const made = {
    codeHash,
    sources: combinedInputs,
    files: combinedRead,
    imports: combinedImports,
    discovered,
  };
  if (known?.codeHash === codeHash) return { ...known, ...made };

  let registry: ComponentRegistry;
  let preparationSets: LoadedAuthoring["preparationSets"];
  let navigation3D: LoadedAuthoring["navigation3D"];
  let authoredKinds: readonly DataKind[] = [];
  let commands: readonly Command[] = [];
  let animationEvents: readonly AnimationEventDef[] | undefined;
  let particleEffects: ParticleEffectsInput | undefined;

  if (entryBlob !== undefined) {
    const imported = await importCode<{
      readonly __authoring?: Partial<
        Pick<
          LoadedAuthoring,
          | "registry"
          | "dataKinds"
          | "commands"
          | "animationEvents"
          | "navigation3D"
          | "particleEffects"
          | "preparationSets"
        >
      >;
      readonly __discovered?: readonly DiscoveredComponentRuntimeEntry[];
    }>(entryBlob).catch((error: unknown) => {
      if (!(error instanceof FieldContractError)) throw error;
      const inline = discovered.find(({ exports }) =>
        exports.some(({ componentName }) => componentName === error.component),
      );
      const location = inline?.relPath ?? "src/authoring.ts";
      const sources = hasAuthoringFile && inline ? `${location} and src/authoring.ts` : location;
      const message = `${sources}: ${error.message}`;
      throw new ProblemError(
        message,
        [{ severity: "error", code: "authoring", file: location, message }],
        { cause: error },
      );
    });
    if (hasAuthoringFile) {
      const exported = imported.__authoring;
      if (!exported?.registry) throw new Error(`[authoring] ${file} does not export \`registry\``);
      registry = exported.registry;
      preparationSets = exported.preparationSets;
      navigation3D = exported.navigation3D;
      authoredKinds = exported.dataKinds ?? [];
      commands = exported.commands ?? [];
      animationEvents = exported.animationEvents;
      particleEffects = exported.particleEffects;
      authoredKinds = bindParticleRecipes(authoredKinds, particleEffects);
    } else {
      registry = new ComponentRegistry();
    }
    if ((imported.__discovered?.length ?? 0) > 0) {
      registerDiscoveredComponents(
        registry,
        imported.__discovered!,
        hasAuthoringFile ? "src/authoring.ts" : undefined,
      );
    }
  } else {
    registry = new ComponentRegistry();
  }

  const derivedTableKinds =
    tablesSchema && project.config.tables
      ? createTableDataKinds(tablesSchema.db, project.config.tables.dir).filter((kind) => {
          const dir = project.config.tables!.dir.replace(/^\/+|\/+$/g, "");
          const table = tablesSchema.db.tableList.find((t) =>
            kind.matches?.(posix.normalize(`${dir}/${t.name}.csv`)),
          );
          if (!table) return true;
          return !findDataKind(authoredKinds, posix.normalize(`${dir}/${table.name}.csv`));
        })
      : [];
  const dataKinds = await mergeDerivedDataKinds(
    project,
    authoredKinds,
    derivedTableKinds,
    registry,
    animationEvents ?? [],
  );

  let checked: readonly Command[];
  try {
    checked = projectCommands({ registry, dataKinds, commands });
  } catch (error) {
    const place = hasAuthoringFile ? problemFile(project, file) : "takten.json";
    const problems = problemsOf(error).map((problem) => ({ ...problem, file: place }));
    const message = problems.map((problem) => problem.message).join("\n");
    throw new ProblemError(
      `[authoring] ${hasAuthoringFile ? file : "project"}: ${message}`,
      problems,
      { cause: error },
    );
  }
  return {
    registry,
    dataKinds,
    commands: checked,
    ...(preparationSets && { preparationSets }),
    ...(navigation3D && { navigation3D }),
    ...(animationEvents && { animationEvents }),
    ...(particleEffects && { particleEffects }),
    ...made,
  };
}

/** What somebody keeps loaded of a project, like the editor its session's. */
export interface KnownAuthoring {
  readonly project: Project;
  readonly authoring: LoadedAuthoring;
}

interface AuthoringLoadScope {
  /** What it has loaded, by the root of the project. */
  readonly loaded: Map<string, Promise<LoadedAuthoring>>;
  readonly known: KnownAuthoring | undefined;
}

/** Of the piece of work that is running. */
const loads = new AsyncLocalStorage<AuthoringLoadScope | undefined>();

/**
 * Runs `work` as one piece of work on the project's code, e.g. a command or a build of the editor: whatever asks for
 * `src/authoring.ts` while it runs gets one and the same load, also if the file changes meanwhile. So the scenes that
 * are compiled, the session and the commands that are listed are of the same code, which runs once.
 * `known`: what the caller keeps loaded. The files are read all the same, so that nothing saved since is missed, but
 * the code runs only if it is another one now.
 */
export function withOneAuthoring<T>(work: () => Promise<T>, known?: KnownAuthoring): Promise<T> {
  return loads.run({ loaded: new Map(), known }, work);
}

/** Effect-native counterpart of `withOneAuthoring`: shares one `src/authoring.ts` load across `effect` without `Effect.runPromise`. */
export function withOneAuthoringEffect<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  known?: KnownAuthoring,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      const previous = loads.getStore();
      loads.enterWith({ loaded: new Map(), known });
      return previous;
    }),
    () => effect,
    (previous) =>
      Effect.sync(() => {
        loads.enterWith(previous);
      }),
  );
}

/**
 * Loads `src/authoring.ts` with the engine of this process and checks its commands. The only place that does:
 * everything that compiles scenes, edits, runs or lists commands uses what it returns. In `withOneAuthoring` it is
 * the load of that piece of work; anywhere else the file is read as it is on disk now, every time.
 */
export function loadAuthoring(
  project: Project,
  modules?: ReadonlyMap<string, string>,
): Promise<LoadedAuthoring> {
  const work = loads.getStore();
  if (!work) return readAuthoring(project, undefined, modules);
  const key = `${project.root}|${modulesSignature(modules)}`;
  const known = work.known?.project.root === project.root ? work.known.authoring : undefined;
  const load = work.loaded.get(key) ?? readAuthoring(project, known, modules);
  work.loaded.set(key, load);
  return load;
}
