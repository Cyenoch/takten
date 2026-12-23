import { join, posix, resolve } from "node:path";
import { DocumentError, documentKind, type SceneData } from "@takten/scene";
import {
  definePlugin,
  documentProblem,
  formatProblem,
  isMiniGameTarget,
  mergeFileChanges,
  platformOf,
  ProblemError,
  problemsOf,
  ProjectServiceKey,
  resolveContainedServerEntry,
  ScopedRegistry,
  writeIfChanged,
  type DuplicateRegistrationError,
  type FileChange,
  type MiniGameTarget,
  type Problem,
  type ProblemPlace,
  type Project,
  type ProjectNotOpenError,
  type ProjectServiceShape,
  type ServerTarget,
  type Target,
} from "@takten/tools-host";
import { Cause, Context, Effect, FileSystem, Layer, Option, type Scope } from "effect";

import {
  AssetsServiceKey,
  scanAssets,
  scenesInSubpackages,
  type AssetBuild,
  type AssetChange,
  type AssetsServiceShape,
  type PreparedModels,
  type RemoteFile,
} from "./assets";
import { packageSizes, type OutputFile, type PackageSize } from "./budget";
import {
  bundleCodeEntries,
  bundleServer,
  compileServerAot,
  gameEntry,
  miniGameSubpackageEntry,
  type Bundle,
  type EntryModuleSpec,
} from "./bundle";
import { configureGame, type ConfiguredGame } from "./configuredGame";
import { generatedEntry } from "./engineResolver";
import { GeneratedFiles, type GeneratedFile } from "./generatedFiles";
import { looseFiles } from "./headless";
import { compileProjectI18n, managedLocaleFiles, type CompiledProjectI18n } from "./i18n";
import { compileProjectMigrations, type MigrationManifestEntry } from "./migrations";
import { packageMiniGame, parseMiniGameAppid } from "./miniGame";
import {
  checkCloudflareLimits,
  packageCloudflare,
  resolveCloudflareMode,
  type CloudflareMode,
} from "./cloudflare";
import { stageNativePackage, type StagedNativePackage } from "./native";
import { buildMark, markedFile, replaceOutput, runCancellablePromise } from "./output";
import {
  ALL_GENERATOR_INPUTS,
  ALL_TYPE_TARGETS,
  documentsInCode,
  documentsModule,
  NO_DOCUMENTS,
  NO_PREFABS,
  selectTypeTargets,
  writeGenerated,
  writeModules,
  type GeneratedDocuments,
  type GeneratorInput,
  type RecordChange,
  type TypeGenInput,
  type TypeGenTarget,
} from "./projectTypes";
import { isAnimationAsset } from "./projectFiles";
import { playedByCode } from "./references";
import { renderChoice, rendererModules, type RenderChoice } from "./renderChoice";
import { sceneDataPath } from "./runtime/sceneData";
import { compileScenes, compileServerDocuments } from "./scenes";
import { compileProjectShaders, isManagedShaderFile, type CompiledProjectShaders } from "./shaders";
import { resolveCodeSubpackages } from "./subpackages";
import {
  compileProjectTables,
  finalizeProjectTablesAssets,
  type CompiledProjectTables,
} from "./tables";
import {
  ALL_FRESHNESS_GROUPS,
  freshnessGroupsForTargets,
  writeTypesManifest,
} from "./typesFreshness";
import { hashWasm, wasmBlobs } from "./wasmImports";
import { mergeBundleImports, packageWeb, type PackagedCode } from "./web";

export interface BuildOutput {
  readonly project: Project;
  readonly target: Target;
  /** A finished build that has not replaced the previous one yet. */
  readonly dir: string;
  readonly files: readonly OutputFile[];
  /** Texts from `build.file(...)` written into the main package, by output path. */
  readonly generatedFiles: Readonly<Record<string, string>>;
  /** Absolute paths of the source files in the bundle. */
  readonly modules: readonly string[];
  /** Absolute paths of every module read during target bundling (even if tree-shaken). */
  readonly inputs: readonly string[];
  /** Absolute paths of worker source files bundled alongside client assets (e.g. Cloudflare `worker.js`). */
  readonly workerModules?: readonly string[];
  /** Absolute paths of all inputs read while bundling a target's worker bundle. */
  readonly workerInputs?: readonly string[];
  /** Per-file resolved import map from target bundling. */
  readonly imports: Bundle["imports"];
  /** Output path of each script to its source map. */
  readonly sourceMaps: PackagedCode["sourceMaps"];
  /** The compiled scenes and prefabs, by file. */
  readonly scenes: Readonly<Record<string, SceneData>>;
  /** Where clips and other data files name files. */
  readonly namedByData: GeneratedDocuments["namedByData"];
  /** For players, by `takten release`. Checks can be stricter then. */
  readonly release: boolean;
  /** What the game draws with on this target. */
  readonly render: RenderChoice;
  readonly configured: ConfiguredGame;
  /** Target-resolved i18n compilation from Batch 1 of this build batch (when `i18n` is configured). */
  readonly i18n?: CompiledProjectI18n;
  /** Immutable `@project/*` module texts generated for this release target (never written over dev `.takten/`). */
  readonly generatedModules?: ReadonlyMap<string, string>;
  /** Main, per-subpackage, and total byte budgets/limits on mini-game targets. */
  readonly packageSizes?: readonly PackageSize[];
  /** Remote subpackage files emitted outside `dir` for CDN upload. */
  readonly remote?: readonly RemoteFile[];
}

/** A message alone is an error. Errors make the build fail. */
export type CheckResult =
  | string
  | (ProblemPlace & Pick<Problem, "message" | "fix"> & { readonly severity: "error" | "warning" });

/** Returns what is wrong with a build. */
export type BuildCheck = (
  output: BuildOutput,
) =>
  | readonly CheckResult[]
  | Promise<readonly CheckResult[]>
  | Effect.Effect<readonly CheckResult[], unknown, FileSystem.FileSystem>;

export interface ModuleContext {
  readonly target: Target | "dev";
  readonly i18n?: CompiledProjectI18n;
}

/** Source code that a plugin makes from the project, e.g. a table of its sounds. */
export interface GeneratedModule {
  /** Which project input categories invalidate this module during incremental type sync. */
  readonly inputs?: readonly GeneratorInput[];
  /** Runs before every bundle of the game. */
  source(project: Project, context?: ModuleContext): Promise<string>;
}

export interface ImportStepOptions {
  /** Which project input categories invalidate this import step during incremental type sync. */
  readonly inputs?: readonly GeneratorInput[];
}

/** Report completed changes using absolute paths and the exact bytes written by the importer. */
export type RecordImport = (
  change:
    | { file: string; content: string | Uint8Array | null; expected?: string | null }
    | { from: string; to: string },
) => void;

type ImportStep = (project: Project, record?: RecordImport) => Promise<void>;

export interface TypeChangeInput {
  readonly paths: ReadonlySet<string>;
  readonly fileChanges: readonly FileChange[];
  readonly assetsFolder: string;
  readonly isDocument: (path: string) => boolean;
}

interface StagedBuildBase extends Omit<BuildOutput, "target">, PackagedCode {
  readonly assetChanges: readonly AssetChange[];
  /** For the game's server. `run` adds them to `remoteFolder(outDir)` with the build. */
  readonly remote: readonly RemoteFile[];
  /** Errors. A build with any must not be used. */
  readonly problems: readonly Problem[];
}

export type StagedBuild<T extends Target = Target> = T extends "web"
  ? StagedBuildBase & { readonly target: "web" }
  : T extends "cloudflare"
    ? StagedBuildBase & {
        readonly target: "cloudflare";
        readonly mode: CloudflareMode;
      }
    : T extends "native"
      ? StagedBuildBase & {
          readonly target: "native";
          readonly aot: true;
          readonly platform: string;
        }
      : T extends MiniGameTarget
        ? StagedBuildBase & {
            readonly target: T;
            /** Final staged bytes of `project.config.json`, captured when `files` was hashed. */
            readonly hostConfig: Uint8Array;
            /** Main, per-subpackage, and total byte budgets/limits for this mini-game build. */
            readonly packageSizes: readonly PackageSize[];
          }
        : never;

type BuildReportFor<T extends Target> = Omit<StagedBuild<T>, "dir" | "problems"> & {
  readonly outDir: string;
};

export type BuildReport<T extends Target = Target> = T extends Target ? BuildReportFor<T> : never;

export interface ServerBuildReport {
  readonly target: ServerTarget;
  readonly outDir: string;
  readonly entry: string;
  readonly buildId: string;
  readonly files: readonly OutputFile[];
  readonly migrations: readonly MigrationManifestEntry[];
  readonly warnings: readonly Problem[];
  readonly remote: readonly RemoteFile[];
  /** True when the target was compiled to a standalone current-platform executable with Bun AOT. */
  readonly aot: boolean;
}

export interface ServerBuildOptions {
  readonly verifyInputs?: () => void;
  /** Compile the bundled server entry to a standalone executable for the current platform with Bun AOT. */
  readonly aot?: boolean;
}

/** Gets what a refused import says, and the rest goes on with the files as they are. Without it, that is an error. */
export type OnRefused = (problems: readonly Problem[]) => void;

interface BuildRunOptions {
  readonly release?: boolean;
  readonly verifyInputs?: () => void;
  readonly recordImport?: RecordImport;
}

export interface StageOptions {
  /** Of the mini-game build that is replaced. */
  readonly previousAppid?: string | undefined;
  readonly release?: boolean;
  /** Cancels in-flight staging writes when the owning build is interrupted. */
  readonly signal?: AbortSignal | undefined;
}

/** Local settings the host's developer tools keep next to the build. */
const PRIVATE_CONFIG = "project.private.config.json";
const HOST_CONFIG = markedFile("wechat");

const sha256 = (content: Uint8Array): string =>
  new Bun.CryptoHasher("sha256").update(content).digest("hex");

async function listFiles(
  dir: string,
  { origins }: Pick<AssetBuild, "origins">,
): Promise<{ readonly files: OutputFile[]; readonly hostConfig: Uint8Array | undefined }> {
  const paths = [...new Bun.Glob("**/*").scanSync({ cwd: dir, onlyFiles: true, dot: true })]
    .map((path) => path.replaceAll("\\", "/"))
    .filter((path) => path !== PRIVATE_CONFIG)
    .sort();
  let hostConfig: Uint8Array | undefined;
  const files = await Promise.all(
    paths.map(async (path) => {
      const content = await Bun.file(join(dir, path)).bytes();
      if (path === HOST_CONFIG) hostConfig = content;
      const asset = origins.get(path.replace(/^public\//, ""));
      const file: OutputFile = { path, bytes: content.length, sha256: sha256(content) };
      return asset === undefined ? file : { ...file, asset };
    }),
  );
  return { files, hostConfig };
}

/** Of an earlier mini-game build. */
export async function readAppid(outDir: string): Promise<string | undefined> {
  const file = Bun.file(join(outDir, markedFile("wechat")));
  if (!(await file.exists())) return undefined;
  try {
    const { appid } = (await file.json()) as { appid?: unknown };
    const parsed = parseMiniGameAppid(appid, "wechat");
    return parsed.kind === "valid" ? parsed.appid : undefined;
  } catch {
    return undefined;
  }
}

/** Structured reason why a project file is managed and cannot be freely renamed or deleted. */
export type OwnedFileInfo =
  | { readonly kind: "tables"; readonly schemaFile: string }
  | { readonly kind: "i18n"; readonly configFile: "takten.json" }
  | { readonly kind: "override"; readonly target: string; readonly configFile: "takten.json" }
  | {
      readonly kind: "compliance-alias";
      readonly target: string;
      readonly configFile: "takten.json";
    }
  | {
      readonly kind: "subpackage-entry";
      readonly subpackage: string;
      readonly configFile: "takten.json";
    }
  | {
      readonly kind: "generated-from";
      readonly source: string;
      readonly tool?: "aseprite" | "maps";
    }
  | { readonly kind: "source-of-generated"; readonly tool: "aseprite" | "maps" }
  | { readonly kind: "referenced-by-map"; readonly folder: string }
  | { readonly kind: "custom"; readonly message: string };

/** Formats an {@link OwnedFileInfo} into the canonical English explanation for CLI, logs, and agents. */
export function formatOwnedReasonEn(info: OwnedFileInfo): string {
  switch (info.kind) {
    case "tables":
      return `managed by tables in takten.json; edit ${info.schemaFile} to rename`;
    case "i18n":
      return `managed by i18n in ${info.configFile}; edit ${info.configFile} to rename`;
    case "override":
      return `target override for "${info.target}" in ${info.configFile}`;
    case "compliance-alias":
      return `referenced by compliance alias for "${info.target}" in ${info.configFile}; edit ${info.configFile} to rename`;
    case "subpackage-entry":
      return `entry of code subpackage "${info.subpackage}" in ${info.configFile}; edit ${info.configFile} to rename`;
    case "generated-from":
      return info.tool === "maps"
        ? `it is imported from ${info.source} and has its name from there`
        : `it is made from ${info.source} and has its name from there`;
    case "source-of-generated":
      return info.tool === "aseprite"
        ? "the pictures and clips made from it have its name"
        : "the documents imported from it have its name";
    case "referenced-by-map":
      return `a map in ${info.folder} names this image; choose another one there first`;
    case "custom":
      return info.message;
  }
}

export interface BuildServiceShape {
  /** When the last imports were done, as `Date.now()`. The build that started them reads the project after that. */
  readonly importedAt: number;
  /** For the dev server and headless runs. */
  readonly files: GeneratedFiles;
  readonly check: (
    name: string,
    check: BuildCheck,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /**
   * Runs before the project's files are read, to write those that are made from others, e.g. clips from drawings. The
   * files it wrote may be changes that others watch, so it has to leave a file alone that is right already.
   * If somebody has to change a document first, it throws a `ProblemError` with the place. Tools that can do that still
   * open the project.
   */
  readonly before: (
    name: string,
    run: ImportStep,
    options?: ImportStepOptions,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /**
   * For imports: why a file has to keep its name, e.g. because a source names it and the next import would bring the old
   * name back. `file` is relative to the project. Undefined for files it has nothing to do with.
   */
  readonly owned: (
    name: string,
    reason: (file: string, project?: Project) => OwnedFileInfo | string | undefined,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /** Structured reason why this file cannot be renamed, as of the last import. */
  readonly ownerInfo: (file: string, project?: Project) => OwnedFileInfo | undefined;
  /** Effect variant reading the currently open project when none is supplied. */
  readonly ownerInfoEffect: (
    file: string,
  ) => Effect.Effect<OwnedFileInfo | undefined, ProjectNotOpenError>;
  /** The reason why this file cannot be renamed, as of the last import. */
  readonly ownerOf: (file: string, project?: Project) => string | undefined;
  /** Effect variant reading the currently open project when none is supplied. */
  readonly ownerOfEffect: (file: string) => Effect.Effect<string | undefined, ProjectNotOpenError>;
  /** Games import it as `@project/<name>`. */
  readonly module: (
    name: string,
    module: GeneratedModule,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /** Adds a file next to `index.html` or `game.js`. Games read it with `platform.fetchText(path)`. */
  readonly file: (
    path: string,
    file: GeneratedFile,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
  /** Two-batch module generation (isolated from active release `stage()` builds). */
  readonly generateModules: (
    onRefused?: OnRefused,
    record?: RecordChange,
    target?: Target | "dev",
  ) => Effect.Effect<
    {
      readonly i18n: CompiledProjectI18n | undefined;
      readonly tables: CompiledProjectTables | undefined;
    },
    unknown
  >;
  /** Routes a watcher batch to only the `.takten/` generator targets whose declared inputs changed. */
  readonly typeTargetsFor: (
    input: TypeChangeInput & { readonly project?: Project },
  ) => ReadonlySet<TypeGenTarget>;
  readonly typeTargetsForEffect: (
    input: TypeChangeInput,
  ) => Effect.Effect<ReadonlySet<TypeGenTarget>, ProjectNotOpenError>;
  /**
   * Ensures `.takten/` tsconfigs and ambient types exist for the language server and editors without failing if a
   * scene document currently has validation errors.
   */
  readonly ensureTypes: (
    onRefused?: OnRefused,
    targets?: ReadonlySet<TypeGenTarget>,
    onWritten?: RecordChange,
    onDocumentProblems?: OnRefused,
  ) => Effect.Effect<readonly FileChange[], unknown>;
  /** Keep a dev page's resources private until its code and startup assets have built. */
  readonly prepareDev: () => Effect.Effect<
    {
      readonly documents: GeneratedDocuments;
      readonly publish: (models: PreparedModels) => boolean;
    },
    unknown
  >;
  /** Compiles the scenes and writes `.takten` (for `"dev"`), returning immutable `modules` and `compiled` snapshots. */
  readonly generate: (
    onRefused?: OnRefused,
    target?: Target | "dev",
  ) => Effect.Effect<GeneratedDocuments, unknown>;
  /** Writes a build into an empty folder and checks it. Broken documents are among the problems. */
  readonly stage: <T extends Target>(
    target: T,
    dir: string,
    options?: StageOptions,
  ) => Effect.Effect<StagedBuild<T>, unknown>;
  /** Replaces the last build in `out` (default `<project>/dist/<target>`) if this one passes every check. */
  readonly run: <T extends Target>(
    target: T,
    out?: string,
    options?: BuildRunOptions,
  ) => Effect.Effect<BuildReport<T>, unknown>;
  /** Bundles a standalone server target (`server`, `api`, `game-server`) into `dist/<target>`. */
  readonly runServer: (
    target: ServerTarget,
    out?: string,
    options?: ServerBuildOptions,
  ) => Effect.Effect<ServerBuildReport, unknown>;
}

export type BuildService = BuildServiceShape;

/** Turns the open project into release builds. */
export class BuildServiceKey extends Context.Service<BuildServiceKey, BuildServiceShape>()(
  "@takten/build/BuildService",
) {}

const createBuildService = (
  projectService: ProjectServiceShape,
  assetsService: AssetsServiceShape,
  fs: FileSystem.FileSystem | undefined,
): Effect.Effect<BuildServiceShape, DuplicateRegistrationError, Scope.Scope> =>
  Effect.gen(function* () {
    const checks = new ScopedRegistry<string, BuildCheck>("build check");
    const modules = new ScopedRegistry<string, GeneratedModule>("generated module");
    const imports = new ScopedRegistry<
      string,
      {
        readonly run: ImportStep;
        readonly inputs: readonly GeneratorInput[];
      }
    >("import");
    const owners = new ScopedRegistry<
      string,
      (file: string, project?: Project) => OwnedFileInfo | string | undefined
    >("owner");
    let importing: Promise<void> = Promise.resolve();
    /** RW gate: concurrent `"dev"` runs share access, while release `stage()` holds exclusive access through bundling/publishing. */
    let activeShared = 0;
    let exclusiveActive = false;
    const sharedWaiters: (() => void)[] = [];
    const exclusiveWaiters: (() => void)[] = [];
    let importedAt = 0;
    const files = new GeneratedFiles(fs);
    let compiledScenesAndAnimations: ReadonlyMap<string, string> = new Map();
    let compiledModels: GeneratedDocuments["models"] | undefined;
    // A started generation supersedes all older publications, even if it later fails.
    let documentsGeneration = 0;
    let modulesGeneration = 0;
    let compiledDataPayloads: ReadonlyMap<string, string> = new Map();
    let lastManagedTables: ReadonlySet<string> = new Set();
    let lastProject: Project | undefined;

    const currentProject = (): Effect.Effect<Project, ProjectNotOpenError> =>
      projectService.current.pipe(
        Effect.tap((project) =>
          Effect.sync(() => {
            lastProject = project;
          }),
        ),
      );

    yield* owners.add(
      "managed-i18n-and-tables",
      (file, explicitProject) => {
        const project = explicitProject ?? lastProject;
        if (!project) return undefined;
        const normalized = posix.normalize(file);
        if (managedLocaleFiles(project).includes(normalized)) {
          return { kind: "i18n", configFile: "takten.json" };
        }
        const tables = project.config.tables;
        if (tables) {
          const dir = tables.dir.replace(/^\/+|\/+$/g, "");
          if (
            lastManagedTables.has(normalized) ||
            (normalized.startsWith(`${dir}/`) &&
              normalized.endsWith(".csv") &&
              !normalized.slice(dir.length + 1).includes("/"))
          ) {
            return { kind: "tables", schemaFile: tables.schema };
          }
        }
        return undefined;
      },
      "build",
    );

    const syncCompiledAssets = (): void => {
      assetsService.setCompiled(
        new Map([...compiledScenesAndAnimations, ...compiledDataPayloads]),
        compiledModels,
      );
    };

    const drainLockWaiters = (): void => {
      if (exclusiveActive) return;
      if (exclusiveWaiters.length > 0) {
        if (activeShared === 0) {
          exclusiveActive = true;
          exclusiveWaiters.shift()!();
        }
        return;
      }
      while (sharedWaiters.length > 0) {
        activeShared++;
        sharedWaiters.shift()!();
      }
    };

    const withSharedEffect = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (exclusiveActive || exclusiveWaiters.length > 0) {
            return Effect.promise(
              () => new Promise<void>((resolveWait) => sharedWaiters.push(resolveWait)),
            );
          }
          activeShared++;
          return Effect.void;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            activeShared--;
            drainLockWaiters();
          }),
      );

    const withExclusiveEffect = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.acquireUseRelease(
        Effect.suspend(() => {
          if (exclusiveActive || activeShared > 0) {
            return Effect.promise(
              () => new Promise<void>((resolveWait) => exclusiveWaiters.push(resolveWait)),
            );
          }
          exclusiveActive = true;
          return Effect.void;
        }),
        () => effect,
        () =>
          Effect.sync(() => {
            exclusiveActive = false;
            drainLockWaiters();
          }),
      );

    const withShared = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (exclusiveActive || exclusiveWaiters.length > 0) {
        await new Promise<void>((resolveWait) => sharedWaiters.push(resolveWait));
      } else {
        activeShared++;
      }
      try {
        return await fn();
      } finally {
        activeShared--;
        drainLockWaiters();
      }
    };

    const withExclusive = async <T>(fn: () => Promise<T>): Promise<T> => {
      if (exclusiveActive || activeShared > 0) {
        await new Promise<void>((resolveWait) => exclusiveWaiters.push(resolveWait));
      } else {
        exclusiveActive = true;
      }
      try {
        return await fn();
      } finally {
        exclusiveActive = false;
        drainLockWaiters();
      }
    };

    const runImports = (
      project: Project,
      onRefused: OnRefused | undefined,
      recordImport?: RecordImport,
    ): Promise<void> => {
      const run = async () => {
        for (const [, each] of imports.entries()) {
          try {
            await each.run(project, recordImport);
          } catch (error) {
            if (!onRefused || !(error instanceof ProblemError)) throw error;
            onRefused(error.problems);
          }
        }
        // Files have fractions of a millisecond.
        importedAt = Date.now() + 1;
      };
      const done = importing.then(run, run);
      importing = done;
      return done;
    };

    const generateModulesUnlocked = async (
      project: Project,
      onRefused?: OnRefused,
      record: RecordChange = () => {},
      target: Target | "dev" = "dev",
      recordImport?: RecordImport,
    ): Promise<{
      readonly i18n: CompiledProjectI18n | undefined;
      readonly tables: CompiledProjectTables | undefined;
      readonly modules: ReadonlyMap<string, string>;
      readonly compiledData: ReadonlyMap<string, string>;
      readonly compiledShaders: CompiledProjectShaders | undefined;
    }> => {
      const writeToDisk = target === "dev";
      const modMap = new Map<string, string>();
      const compiledData = new Map<string, string>();

      // Batch 1: i18n first (provides frozen messageContracts to tables), then tables (asset existence checked post-import).
      const i18n = await compileProjectI18n(project, target);
      if (i18n) {
        modMap.set("messages", i18n.messagesTs);
        if (writeToDisk) {
          const outcome = await writeIfChanged(
            join(project.root, ".takten/messages.ts"),
            i18n.messagesTs,
          );
          if (outcome !== "unchanged") record({ file: ".takten/messages.ts", kind: outcome });
        }
        for (const [path, text] of i18n.compiledLocales) compiledData.set(path, text);
      }

      const preImportAssets = Object.fromEntries(assetsService.kinds(project, onRefused));
      let tables = await compileProjectTables(project, {
        ...(i18n !== undefined && { messageContracts: i18n.contract }),
        assetPathsByKind: preImportAssets,
        validateAssets: false,
      });
      if (tables) {
        lastManagedTables = new Set(tables.managedFiles);
        modMap.set("tables", tables.tablesTs);
        modMap.set("tables.data", tables.tablesDataTs);
        if (writeToDisk) {
          const tablesOutcome = await writeIfChanged(
            join(project.root, ".takten/tables.ts"),
            tables.tablesTs,
          );
          if (tablesOutcome !== "unchanged") {
            record({ file: ".takten/tables.ts", kind: tablesOutcome });
          }
          const dataOutcome = await writeIfChanged(
            join(project.root, ".takten/tables.data.ts"),
            tables.tablesDataTs,
          );
          if (dataOutcome !== "unchanged") {
            record({ file: ".takten/tables.data.ts", kind: dataOutcome });
          }
        }
        for (const [path, text] of tables.compiledSubpackages) compiledData.set(path, text);
      } else {
        lastManagedTables = new Set();
      }

      // Run plugin imports before validating table `col.asset` references and generating Batch-2 modules.
      await runImports(project, onRefused, recordImport);

      if (tables) {
        const postImportAssets = Object.fromEntries(
          assetsService.kinds(project, onRefused === undefined ? undefined : () => {}),
        );
        tables = finalizeProjectTablesAssets(project, tables, {
          ...(i18n !== undefined && { messageContracts: i18n.contract }),
          assetPathsByKind: postImportAssets,
        });
        modMap.set("tables", tables.tablesTs);
        modMap.set("tables.data", tables.tablesDataTs);
        if (writeToDisk) {
          const tablesOutcome = await writeIfChanged(
            join(project.root, ".takten/tables.ts"),
            tables.tablesTs,
          );
          if (tablesOutcome !== "unchanged") {
            record({ file: ".takten/tables.ts", kind: tablesOutcome });
          }
          const dataOutcome = await writeIfChanged(
            join(project.root, ".takten/tables.data.ts"),
            tables.tablesDataTs,
          );
          if (dataOutcome !== "unchanged") {
            record({ file: ".takten/tables.data.ts", kind: dataOutcome });
          }
        }
        for (const [path, text] of tables.compiledSubpackages) compiledData.set(path, text);
      }

      // Batch 2: derived modules (e.g. `@project/characters`), reusing Batch-1 target-resolved i18n.
      const moduleContext: ModuleContext = { target, ...(i18n !== undefined && { i18n }) };
      for (const [name, { source }] of modules.entries()) {
        modMap.set(name, await source(project, moduleContext));
      }
      const compiledShaders = compileProjectShaders(project);
      if (compiledShaders !== undefined) {
        modMap.set("shaders.gen", compiledShaders.code);
      }
      if (writeToDisk) {
        await writeModules(project, modMap, record);
      }
      return { i18n, tables, modules: modMap, compiledData, compiledShaders };
    };

    const generateUnlocked = (
      project: Project,
      onRefused?: OnRefused,
      target: Target | "dev" = "dev",
    ): Effect.Effect<
      {
        readonly documents: GeneratedDocuments;
        readonly publish: (models: PreparedModels) => boolean;
      },
      unknown
    > =>
      Effect.gen(function* () {
        const writeToDisk = target === "dev";
        const generation = writeToDisk ? ++documentsGeneration : undefined;
        const moduleGeneration = writeToDisk ? ++modulesGeneration : undefined;
        const {
          i18n,
          tables,
          modules: generatedModules,
          compiledData,
          compiledShaders,
        } = yield* Effect.tryPromise({
          try: () => generateModulesUnlocked(project, onRefused, undefined, target),
          catch: (cause) => cause,
        });
        const paths = scanAssets(project).map((asset) => asset.path);
        const extraContent = {
          ...(tables !== undefined && { tables: tables.runtimeTables }),
          ...(i18n !== undefined && { messages: i18n.runtimeMessages }),
        };
        const documents: GeneratedDocuments = yield* Effect.tryPromise({
          try: async () => ({
            ...(await compileScenes(
              project,
              assetsService,
              target,
              extraContent,
              generatedModules,
            )),
            playedByCode: playedByCode(project),
          }),
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((error) =>
            Effect.gen(function* () {
              if (generation === documentsGeneration) {
                yield* writeGenerated(
                  assetsService,
                  project,
                  paths,
                  undefined,
                  ALL_TYPE_TARGETS,
                  () => {},
                  compiledShaders ?? null,
                );
              }
              return yield* Effect.fail(error);
            }),
          ),
        );
        const inSubpackages = Object.keys(scenesInSubpackages(project));
        const missing = inSubpackages.find((file) => !Object.hasOwn(documents.data, file));
        if (missing !== undefined) {
          return yield* Effect.fail(
            new ProblemError(
              `[build] takten.json: "subpackages" names ${missing}, which does not exist`,
              [
                {
                  severity: "error",
                  code: "project",
                  message: `"subpackages" names ${missing}, which does not exist`,
                  file: "takten.json",
                  path: "/subpackages",
                },
              ],
            ),
          );
        }
        const sceneData = inSubpackages.map(
          (file) => [sceneDataPath(file), JSON.stringify(documents.data[file])] as const,
        );
        const scenesAndAnimations = new Map([...documents.animations, ...sceneData]);
        const compiled = new Map<string, string>([...scenesAndAnimations, ...compiledData]);
        const fullModules = new Map<string, string>(generatedModules);
        fullModules.set("prefabs", documents.prefabTypes);
        fullModules.set(
          "documents",
          documentsModule(documentsInCode(project, documents.data), documents),
        );
        if (generation === documentsGeneration) {
          yield* writeGenerated(
            assetsService,
            project,
            paths,
            documents,
            ALL_TYPE_TARGETS,
            () => {},
            compiledShaders ?? null,
          );
          yield* Effect.tryPromise({
            try: () =>
              writeTypesManifest(project, ALL_FRESHNESS_GROUPS, documents.authoringSources),
            catch: (cause) => cause,
          });
        }
        const publish = (models: PreparedModels) => {
          if (generation !== documentsGeneration) return false;
          compiledScenesAndAnimations = scenesAndAnimations;
          compiledModels = models;
          if (moduleGeneration === modulesGeneration) compiledDataPayloads = compiledData;
          syncCompiledAssets();
          return true;
        };
        return { documents: { ...documents, modules: fullModules, compiled }, publish };
      });

    const computeTypeTargets = (
      project: Project,
      { paths, fileChanges, assetsFolder, isDocument }: TypeChangeInput,
    ): ReadonlySet<TypeGenTarget> => {
      const inputs = new Set<TypeGenInput>();
      const engineFiles: string[] = [];
      const seen = new Set<string>();
      const isEnginePath = (file: string) => file === ".takten" || file.startsWith(".takten/");
      const isInAssets = (file: string) => `${file}/`.startsWith(assetsFolder);
      const localeDir = project.config.i18n?.dir.replace(/^\/+|\/+$/g, "");
      const tableDir = project.config.tables?.dir.replace(/^\/+|\/+$/g, "");
      const migrationsDir = project.config.server?.migrationsDir.replace(/^\/+|\/+$/g, "");
      const isLocaleFile = (file: string) =>
        (localeDir !== undefined &&
          file.startsWith(`${localeDir}/`) &&
          file.endsWith(".messages")) ||
        managedLocaleFiles(project).includes(posix.normalize(file));
      const isTableFile = (file: string) =>
        tableDir !== undefined && file.startsWith(`${tableDir}/`) && file.endsWith(".csv");
      const isMigrationFile = (file: string) =>
        migrationsDir !== undefined &&
        file.startsWith(`${migrationsDir}/`) &&
        file.endsWith(".sql");
      const isShaderFile = (file: string) => isManagedShaderFile(project, file);

      const classify = (file: string, kind: FileChange["kind"] | "unknown") => {
        if (file === "") {
          inputs.add("code");
          inputs.add("migrations");
          inputs.add("shaders");
          inputs.add("engine");
          return;
        }
        if (isEnginePath(file)) {
          inputs.add("engine");
          engineFiles.push(file);
          return;
        }
        if (file === "takten.json") {
          inputs.add("migrations");
          inputs.add("shaders");
        }
        const inAssets = isInAssets(file);
        const isLocale = isLocaleFile(file);
        const isTable = isTableFile(file);
        const isMigration = isMigrationFile(file);
        const isShader = isShaderFile(file);
        if (isLocale) inputs.add("locales");
        if (isTable) inputs.add("tables");
        if (isMigration) inputs.add("migrations");
        if (isShader) inputs.add("shaders");
        const document = documentKind(file);
        if (document === "prefab" && kind !== "changed") {
          inputs.add("assetPaths");
          inputs.add("tables");
        }
        const doc =
          isDocument(file) ||
          isLocale ||
          isTable ||
          document !== null ||
          file.endsWith(".motion3d.json") ||
          (inAssets && isAnimationAsset(file));
        if (doc) {
          inputs.add("documents");
        }
        if (inAssets && !isShader) {
          if (file.endsWith(".wfc.json")) inputs.add("wfc");
          if (kind === "changed") {
            inputs.add("assetContent");
          } else if (kind === "created" || kind === "deleted") {
            inputs.add("assetPaths");
          } else {
            inputs.add("assetPaths");
            inputs.add("assetContent");
          }
        }
        if (!inAssets && !doc && !isMigration && !isShader) {
          inputs.add("code");
        }
      };

      for (const { file, kind } of fileChanges) {
        seen.add(file);
        classify(file, kind);
      }
      for (const path of paths) {
        if (!seen.has(path)) classify(path, "unknown");
      }

      const moduleInputs = new Set<GeneratorInput>();
      for (const [, imp] of imports.entries()) {
        for (const dep of imp.inputs) moduleInputs.add(dep);
      }
      for (const [, mod] of modules.entries()) {
        for (const dep of mod.inputs ?? ALL_GENERATOR_INPUTS) moduleInputs.add(dep);
      }

      return selectTypeTargets({ inputs, engineFiles, moduleInputs });
    };

    const runCheck = (
      check: BuildCheck,
      output: BuildOutput,
    ): Effect.Effect<readonly CheckResult[], unknown> =>
      Effect.suspend(() => {
        const result = check(output);
        if (Effect.isEffect(result)) {
          return fs
            ? result.pipe(Effect.provideService(FileSystem.FileSystem, fs))
            : (result as Effect.Effect<readonly CheckResult[], unknown, never>);
        }
        if (result instanceof Promise) {
          return Effect.tryPromise({ try: () => result, catch: (cause) => cause });
        }
        return Effect.succeed(result);
      });

    const stage = <T extends Target>(
      target: T,
      dir: string,
      { previousAppid, release = false, signal }: StageOptions = {},
      recordImport?: RecordImport,
    ): Effect.Effect<StagedBuild<T>, unknown> =>
      Effect.gen(function* () {
        const project = yield* currentProject();
        const problems: Problem[] = [];
        const warnings: Problem[] = [];
        const {
          data,
          namedByData,
          batchI18n,
          batchModules,
          configured,
          render,
          assets,
          code,
          nativeStage,
          cfMode,
          cfWorkerArtifacts,
          cfWorkerModules,
          cfWorkerInputs,
          inputs,
          imports: bundleImports,
        } = yield* runCancellablePromise(
          (abortSignal) =>
            withExclusive(async () => {
              abortSignal.throwIfAborted();
              let scenesData: BuildOutput["scenes"] = {};
              let compiledDocuments: GeneratedDocuments | null = null;
              let named: BuildOutput["namedByData"] = [];
              const cfMode = target === "cloudflare" ? resolveCloudflareMode(project) : undefined;
              const isWorkerOnly = cfMode === "worker";
              const {
                i18n: compiledI18n,
                tables,
                modules: baseModules,
                compiledData,
              } = await generateModulesUnlocked(
                project,
                undefined,
                undefined,
                target,
                recordImport,
              );
              abortSignal.throwIfAborted();
              const batchModMap = new Map<string, string>(baseModules);
              const batchCompiled = new Map<string, string>(compiledData);
              let batchModels: GeneratedDocuments["models"] | undefined;
              const extraContent = {
                ...(tables !== undefined && { tables: tables.runtimeTables }),
                ...(compiledI18n !== undefined && { messages: compiledI18n.runtimeMessages }),
              };
              const compileProjectDocuments = async () => {
                const documents: GeneratedDocuments = {
                  ...(await compileScenes(
                    project,
                    assetsService,
                    target,
                    extraContent,
                    batchModMap,
                  )),
                  playedByCode: playedByCode(project),
                };
                abortSignal.throwIfAborted();
                const inSubpackages = Object.keys(scenesInSubpackages(project));
                const missing = inSubpackages.find((file) => !Object.hasOwn(documents.data, file));
                if (missing !== undefined) {
                  throw new ProblemError(
                    `[build] takten.json: "subpackages" names ${missing}, which does not exist`,
                    [
                      {
                        severity: "error",
                        code: "project",
                        message: `"subpackages" names ${missing}, which does not exist`,
                        file: "takten.json",
                        path: "/subpackages",
                      },
                    ],
                  );
                }
                ({ data: scenesData, namedByData: named } = documents);
                batchModels = documents.models;
                compiledDocuments = documents;
                for (const [k, v] of documents.animations) batchCompiled.set(k, v);
                for (const file of inSubpackages) {
                  batchCompiled.set(sceneDataPath(file), JSON.stringify(documents.data[file]));
                }
                batchModMap.set("prefabs", documents.prefabTypes);
                batchModMap.set(
                  "documents",
                  documentsModule(documentsInCode(project, documents.data), documents),
                );
                warnings.push(
                  ...documents.warnings.map((issue) => documentProblem(issue, "warning")),
                );
              };
              if (!isWorkerOnly) {
                try {
                  await compileProjectDocuments();
                } catch (error) {
                  const found = problemsOf(error);
                  // The rest of the build says nothing without the project's own code.
                  if (found.some(({ code: problemCode }) => problemCode !== "document"))
                    throw error;
                  problems.push(...found);
                  batchModMap.set("prefabs", NO_PREFABS);
                  batchModMap.set("documents", NO_DOCUMENTS);
                }
              }
              abortSignal.throwIfAborted();
              if (target === "cloudflare") {
                const workerModMap = new Map<string, string>(batchModMap);
                if (cfMode === "fullstack" || cfMode === "worker") {
                  const compiledMigrations = compileProjectMigrations(project);
                  workerModMap.set("migrations.gen", compiledMigrations.code);
                }
                if (isWorkerOnly) {
                  const cfCode = await packageCloudflare(project, dir, {
                    mode: "worker",
                    renderer: {},
                    workerModules: workerModMap,
                    provideDocuments: async () => {
                      await compileProjectDocuments();
                      const docsMod = batchModMap.get("documents");
                      const prefabsMod = batchModMap.get("prefabs");
                      if (docsMod !== undefined) workerModMap.set("documents", docsMod);
                      if (prefabsMod !== undefined) workerModMap.set("prefabs", prefabsMod);
                    },
                  });
                  return {
                    data: scenesData,
                    namedByData: named,
                    batchI18n: compiledI18n,
                    batchModules: workerModMap,
                    configured: {
                      pixiRender: [],
                      defineShader: [],
                      wechatServices: [],
                      douyinServices: [],
                    },
                    render: { webGPU: undefined, unused: undefined, withoutWgsl: [] },
                    assets: {
                      published: { files: {}, regions: {} },
                      changes: [],
                      remote: [],
                      origins: new Map<string, string>(),
                    },
                    code: cfCode,
                    nativeStage: undefined as StagedNativePackage | undefined,
                    cfMode: "worker" as CloudflareMode,
                    cfWorkerArtifacts: cfCode.workerArtifacts,
                    cfWorkerModules: cfCode.workerModules,
                    cfWorkerInputs: cfCode.workerInputs,
                    inputs: [...cfCode.inputs],
                    imports: cfCode.imports,
                  };
                }
                const noAssets = { files: {}, regions: {} };
                const prePassSpecs: EntryModuleSpec[] = [
                  {
                    key: "main",
                    path: generatedEntry(project),
                    source: gameEntry(project, target, noAssets),
                  },
                ];
                const configuredResult = await configureGame(
                  project,
                  target,
                  (bundle) => looseFiles({ assets: assetsService }, project, bundle, batchCompiled),
                  batchModMap,
                  abortSignal,
                  compiledDocuments,
                );
                abortSignal.throwIfAborted();
                const renderer = rendererModules(configuredResult);
                const {
                  wasm,
                  read,
                  inputs: entryInputs,
                  imports: entryImports,
                } = await bundleCodeEntries(project, target, prePassSpecs, {
                  modules: batchModMap,
                  keepRead: true,
                  ...renderer,
                });
                abortSignal.throwIfAborted();
                const renderResult = await renderChoice(
                  project,
                  target,
                  entryInputs,
                  configuredResult,
                );
                abortSignal.throwIfAborted();
                const publicDir = join(dir, "public");
                const assetsResult = await assetsService.publish(project, "web", publicDir, {
                  graphics3D: renderer.graphics3D,
                  hashNames: true,
                  scenes: scenesData,
                  wasm: wasmBlobs(wasm, read),
                  compiled: batchCompiled,
                  ...(batchModels && { models: batchModels }),
                  animation: configuredResult.animation === true,
                  signal: abortSignal,
                  ...(compiledI18n !== undefined && { i18n: compiledI18n }),
                });
                abortSignal.throwIfAborted();
                const published = files.publish(assetsResult.published, (path) => path);
                const cfCode = await packageCloudflare(project, dir, {
                  mode: cfMode!,
                  webAssets: published,
                  renderer: { ...renderer, files: read, imports: entryImports },
                  batchModules: batchModMap,
                  workerModules: workerModMap,
                });
                return {
                  data: scenesData,
                  namedByData: named,
                  batchI18n: compiledI18n,
                  batchModules: batchModMap,
                  configured: configuredResult,
                  render: renderResult,
                  assets: assetsResult,
                  code: cfCode,
                  nativeStage: undefined as StagedNativePackage | undefined,
                  cfMode: cfMode!,
                  cfWorkerArtifacts: cfCode.workerArtifacts,
                  cfWorkerModules: cfCode.workerModules,
                  cfWorkerInputs: cfCode.workerInputs,
                  inputs: [...new Set([...entryInputs, ...cfCode.inputs])],
                  imports: mergeBundleImports(entryImports, cfCode.imports),
                };
              }
              const codeEntries = resolveCodeSubpackages(project).entries;
              const noAssets = { files: {}, regions: {} };
              const prePassSpecs: EntryModuleSpec[] = [
                {
                  key: "main",
                  path: generatedEntry(project),
                  source: gameEntry(project, target, noAssets),
                },
                ...(!isMiniGameTarget(target)
                  ? []
                  : Object.entries(codeEntries).map(([subName, absPath]) => ({
                      key: `subpkg:${subName}`,
                      path: join(project.root, ".takten", `__subpkg_${subName}.ts`),
                      source: miniGameSubpackageEntry(subName, absPath),
                    }))),
              ];
              const configuredResult = await configureGame(
                project,
                target,
                (bundle) => looseFiles({ assets: assetsService }, project, bundle, batchCompiled),
                batchModMap,
                abortSignal,
                compiledDocuments,
              );
              abortSignal.throwIfAborted();
              const renderer = rendererModules(configuredResult);
              const {
                entries: prePassEntries,
                wasm,
                read,
                inputs: entryInputs,
                imports: entryImports,
              } = await bundleCodeEntries(project, target, prePassSpecs, {
                modules: batchModMap,
                keepRead: true,
                ...renderer,
              });
              abortSignal.throwIfAborted();
              const renderResult = await renderChoice(
                project,
                target,
                entryInputs,
                configuredResult,
              );
              abortSignal.throwIfAborted();
              const platform = platformOf(target);
              const assetsResult = await assetsService.publish(project, platform, dir, {
                graphics3D: renderer.graphics3D,
                hashNames: platform === "web",
                scenes: scenesData,
                wasm: wasmBlobs(wasm, read),
                compiled: batchCompiled,
                ...(batchModels && { models: batchModels }),
                animation: configuredResult.animation === true,
                signal: abortSignal,
                ...(compiledI18n !== undefined && { i18n: compiledI18n }),
              });
              abortSignal.throwIfAborted();
              const published = files.publish(assetsResult.published, (path) => path);
              const releaseInputs = { ...renderer, files: read, imports: entryImports };
              const nativeBuildId =
                platform === "native"
                  ? hashWasm(
                      new Bun.CryptoHasher("sha256")
                        .update(target)
                        .update(await prePassEntries.get("main")!.arrayBuffer()),
                      wasm,
                      read,
                    )
                      .digest("hex")
                      .slice(0, 16)
                  : undefined;
              const nativeStaged =
                platform === "native"
                  ? await stageNativePackage(project, dir, published, {
                      batchModules: batchModMap,
                      ...releaseInputs,
                      ...(nativeBuildId !== undefined && { buildId: nativeBuildId }),
                    })
                  : undefined;
              const codeResult =
                platform === "web"
                  ? await packageWeb(project, dir, published, releaseInputs, batchModMap)
                  : platform === "native"
                    ? {
                        modules: nativeStaged!.modules,
                        inputs: nativeStaged!.inputs,
                        imports: nativeStaged!.imports,
                        warnings: nativeStaged!.warnings,
                        buildId: nativeStaged!.buildId,
                        sourceMaps: nativeStaged!.sourceMaps,
                      }
                    : await packageMiniGame(project, platform, dir, published, {
                        ...releaseInputs,
                        previousAppid,
                        modules: batchModMap,
                      });
              return {
                data: scenesData,
                namedByData: named,
                batchI18n: compiledI18n,
                batchModules: batchModMap,
                configured: configuredResult,
                render: renderResult,
                assets: assetsResult,
                code: codeResult,
                nativeStage: nativeStaged,
                cfMode: undefined,
                cfWorkerArtifacts: undefined,
                cfWorkerModules: undefined,
                cfWorkerInputs: undefined,
                inputs: [...new Set([...entryInputs, ...codeResult.inputs])],
                imports: mergeBundleImports(entryImports, codeResult.imports),
              };
            }),
          (cause) => cause,
          signal,
        );
        const { modules: bundledModules, sourceMaps } = code;
        const licenseModules =
          cfWorkerModules !== undefined && cfWorkerModules.length > 0
            ? [...new Set([...bundledModules, ...cfWorkerModules])]
            : bundledModules;
        // Generated files (e.g. baked navigation meshes, licenses.txt) may invoke `generate()` headlessly after bundling completes.
        const generatedFiles = Object.fromEntries(
          yield* files.contents({ project, target: platformOf(target), modules: licenseModules }),
        );
        const generatedOutRoot =
          nativeStage !== undefined
            ? nativeStage.resourcesDir
            : target === "cloudflare" && cfMode !== "worker"
              ? join(dir, "public")
              : dir;
        for (const [path, text] of Object.entries(generatedFiles)) {
          yield* runCancellablePromise(
            async (abortSignal) => {
              abortSignal.throwIfAborted();
              await Bun.write(join(generatedOutRoot, path), text);
            },
            (cause) => cause,
            signal,
          );
        }
        if (nativeStage !== undefined) {
          yield* runCancellablePromise(
            async (abortSignal) => {
              abortSignal.throwIfAborted();
              await nativeStage.finalize();
            },
            (cause) => cause,
            signal,
          );
        }
        const { files: outputFiles, hostConfig } = yield* Effect.tryPromise({
          try: () => listFiles(dir, assets),
          catch: (cause) => cause,
        });
        const platform = platformOf(target);
        if (isMiniGameTarget(platform) && hostConfig === undefined) {
          return yield* Effect.fail(
            new Error(`[build] staged ${target} build in ${dir} has no ${HOST_CONFIG}`),
          );
        }
        const computedPackageSizes = isMiniGameTarget(platform)
          ? packageSizes(project, platform, outputFiles)
          : undefined;
        const output: BuildOutput = {
          project,
          target,
          dir,
          files: outputFiles,
          generatedFiles,
          modules: bundledModules,
          inputs,
          ...(cfWorkerModules !== undefined && { workerModules: cfWorkerModules }),
          ...(cfWorkerInputs !== undefined && { workerInputs: cfWorkerInputs }),
          imports: bundleImports,
          sourceMaps,
          scenes: data,
          namedByData,
          release,
          render,
          configured,
          ...(batchI18n !== undefined && { i18n: batchI18n }),
          generatedModules: batchModules,
          ...(computedPackageSizes !== undefined && { packageSizes: computedPackageSizes }),
          remote: assets.remote,
        };
        warnings.push(...code.warnings);
        if (target === "cloudflare") {
          const cfPlan = project.config.targets.cloudflare?.plan ?? "free";
          const staticFiles = outputFiles
            .filter((f) => f.path.startsWith("public/"))
            .map((f) => ({ path: f.path, bytes: f.bytes }));
          const limitCheck = checkCloudflareLimits({
            plan: cfPlan,
            staticFiles,
            ...(cfWorkerArtifacts !== undefined && { workerArtifacts: cfWorkerArtifacts }),
          });
          problems.push(...limitCheck.problems);
        }
        const checkOutput: BuildOutput =
          target === "cloudflare"
            ? {
                ...output,
                files: output.files.filter((f) => f.path.startsWith("public/")),
                sourceMaps: Object.fromEntries(
                  Object.entries(output.sourceMaps).filter(([k]) => k.startsWith("public/")),
                ),
              }
            : output;
        for (const [name, check] of checks.entries()) {
          if (target === "cloudflare" && cfMode === "worker" && name !== "licenses") {
            continue;
          }
          for (const result of yield* runCheck(check, checkOutput)) {
            const found =
              typeof result === "string"
                ? ({ severity: "error", message: result } as const)
                : result;
            (found.severity === "error" ? problems : warnings).push({
              code: name,
              target,
              ...found,
            });
          }
        }
        const base: StagedBuildBase = {
          ...code,
          ...output,
          warnings,
          assetChanges: assets.changes,
          remote: assets.remote,
          problems,
        };
        return (
          target === "cloudflare"
            ? { ...base, target, mode: cfMode! }
            : platform === "web"
              ? { ...base, target }
              : platform === "native"
                ? {
                    ...base,
                    target,
                    aot: true as const,
                    platform: `${process.platform}-${process.arch}`,
                  }
                : { ...base, target, hostConfig: hostConfig!, packageSizes: computedPackageSizes! }
        ) as StagedBuild<T>;
      });

    const ownerInfo: BuildServiceShape["ownerInfo"] = (file, project) => {
      for (const [, reason] of owners.entries()) {
        const found = reason(file, project ?? lastProject);
        if (found !== undefined) {
          return typeof found === "string" ? { kind: "custom", message: found } : found;
        }
      }
      return undefined;
    };

    const ownerOf: BuildServiceShape["ownerOf"] = (file, project) => {
      const info = ownerInfo(file, project);
      return info === undefined ? undefined : formatOwnedReasonEn(info);
    };

    return {
      get importedAt() {
        return importedAt;
      },
      files,
      check: (name, check, owner = "build") => checks.add(name, check, owner),
      before: (name, run, options, owner = "build") =>
        imports.add(name, { run, inputs: options?.inputs ?? ALL_GENERATOR_INPUTS }, owner),
      owned: (name, reason, owner = "build") => owners.add(name, reason, owner),
      ownerInfo,
      ownerInfoEffect: (file) =>
        Effect.map(currentProject(), (project) => ownerInfo(file, project)),
      ownerOf,
      ownerOfEffect: (file) => Effect.map(currentProject(), (project) => ownerOf(file, project)),
      module: (name, mod, owner = "build") =>
        Effect.suspend(() => {
          if (!/^[a-z][\w-]*$/.test(name) || ["documents", "prefabs", "main"].includes(name)) {
            return Effect.die(
              new Error(`[build] "${name}" cannot be the name of a generated module`),
            );
          }
          return modules.add(name, mod, owner);
        }),
      file: (path, file, owner = "build") => files.add(path, file, owner),
      generateModules: (onRefused, record = () => {}, target = "dev") =>
        Effect.gen(function* () {
          const project = yield* currentProject();
          const run = async () => {
            const generation = target === "dev" ? ++modulesGeneration : undefined;
            const { i18n, tables, compiledData } = await generateModulesUnlocked(
              project,
              onRefused,
              record,
              target,
            );
            if (generation === modulesGeneration) {
              compiledDataPayloads = compiledData;
              syncCompiledAssets();
            }
            return { i18n, tables };
          };
          return yield* Effect.tryPromise({
            try: () => (target === "dev" ? withShared(run) : withExclusive(run)),
            catch: (cause) => cause,
          });
        }),
      typeTargetsFor: ({ project, ...input }) => {
        const resolved = project ?? lastProject;
        if (!resolved) throw new Error("[build] no open project for typeTargetsFor");
        return computeTypeTargets(resolved, input);
      },
      typeTargetsForEffect: (input) =>
        Effect.map(currentProject(), (project) => computeTypeTargets(project, input)),
      ensureTypes: (onRefused, targets = ALL_TYPE_TARGETS, onWritten, onDocumentProblems) =>
        Effect.gen(function* () {
          if (targets.size === 0) return [];
          const project = yield* currentProject();
          return yield* withSharedEffect(
            Effect.gen(function* () {
              const collected: FileChange[] = [];
              const record: RecordChange = (change) => {
                collected.push(change);
                onWritten?.(change);
              };

              const generation = targets.has("modules") ? ++modulesGeneration : undefined;
              const modules =
                generation === undefined
                  ? undefined
                  : yield* Effect.tryPromise({
                      try: () => generateModulesUnlocked(project, onRefused, record),
                      catch: (cause) => cause,
                    });

              const paths =
                targets.has("assets") || targets.has("wfc")
                  ? scanAssets(project).map((asset) => asset.path)
                  : [];

              const nonDocTargets = new Set(
                [...targets].filter((t) => t !== "modules" && t !== "documents"),
              );
              if (nonDocTargets.size > 0) {
                yield* writeGenerated(
                  assetsService,
                  project,
                  paths,
                  undefined,
                  nonDocTargets,
                  record,
                  undefined,
                  targets.has("modules") && onRefused !== undefined ? () => {} : onRefused,
                );
              }

              let documentsCompiled = true;
              let authoringSources: readonly string[] = [];
              if (targets.has("documents")) {
                let documents: GeneratedDocuments | undefined;
                const compiledExit = yield* Effect.exit(
                  Effect.tryPromise({
                    try: async () => ({
                      ...(await compileScenes(project, assetsService, "dev")),
                      playedByCode: playedByCode(project),
                    }),
                    catch: (cause) => cause,
                  }),
                );
                if (compiledExit._tag === "Success") {
                  documents = compiledExit.value;
                  authoringSources = documents.authoringSources;
                } else {
                  const error = Cause.squash(compiledExit.cause);
                  if (!(error instanceof DocumentError) && !(error instanceof ProblemError)) {
                    return yield* Effect.failCause(compiledExit.cause);
                  }
                  onDocumentProblems?.(problemsOf(error));
                  documents = undefined;
                  documentsCompiled = false;
                }
                yield* writeGenerated(
                  assetsService,
                  project,
                  paths,
                  documents,
                  new Set<TypeGenTarget>(["documents"]),
                  record,
                );
              }

              const manifestGroups = freshnessGroupsForTargets(targets).filter(
                (group) => group !== "documents" || documentsCompiled,
              );
              if (manifestGroups.length > 0) {
                yield* Effect.tryPromise({
                  try: () => writeTypesManifest(project, manifestGroups, authoringSources),
                  catch: (cause) => cause,
                });
              }

              if (modules && generation === modulesGeneration) {
                compiledDataPayloads = modules.compiledData;
                syncCompiledAssets();
              }
              return mergeFileChanges(collected);
            }),
          );
        }),
      prepareDev: () =>
        Effect.flatMap(currentProject(), (project) => withSharedEffect(generateUnlocked(project))),
      generate: (onRefused, target = "dev") =>
        Effect.gen(function* () {
          const project = yield* currentProject();
          const run = Effect.map(
            generateUnlocked(project, onRefused, target),
            ({ documents, publish }) => {
              if (target === "dev") publish(documents.models);
              return documents;
            },
          );
          return yield* target === "dev" ? withSharedEffect(run) : withExclusiveEffect(run);
        }),
      stage,
      run: <T extends Target>(
        target: T,
        out?: string,
        { release = false, verifyInputs, recordImport }: BuildRunOptions = {},
      ) =>
        Effect.gen(function* () {
          const { root } = yield* currentProject();
          const outDir = out === undefined ? join(root, "dist", target) : resolve(out);
          return yield* replaceOutput(outDir, target, (staging, signal) =>
            Effect.gen(function* () {
              const previousAppid = !isMiniGameTarget(target)
                ? undefined
                : yield* Effect.tryPromise({
                    try: () => readAppid(outDir),
                    catch: (cause) => cause,
                  });
              const {
                dir: stagedDir,
                problems,
                ...report
              } = yield* stage(target, staging, { previousAppid, release, signal }, recordImport);
              if (problems.length > 0) {
                const list = problems.map(formatProblem).join("\n");
                return yield* Effect.fail(
                  new ProblemError(`[build] ${target} build failed its checks:\n${list}`, [
                    ...problems,
                    ...report.warnings,
                  ]),
                );
              }
              const privateConfig = Bun.file(join(outDir, PRIVATE_CONFIG));
              const hasPrivate = yield* Effect.tryPromise({
                try: () => privateConfig.exists(),
                catch: (cause) => cause,
              });
              if (hasPrivate) {
                yield* runCancellablePromise(
                  async (abortSignal) => {
                    abortSignal.throwIfAborted();
                    await Bun.write(join(stagedDir, PRIVATE_CONFIG), privateConfig);
                  },
                  (cause) => cause,
                  signal,
                );
              }
              if (verifyInputs) yield* Effect.try({ try: verifyInputs, catch: (cause) => cause });
              return { ...report, outDir } as BuildReport<T>;
            }),
          );
        }),
      runServer: (target: ServerTarget, out?: string, options?: ServerBuildOptions) =>
        Effect.gen(function* () {
          const project = yield* currentProject();
          const serverCfg = project.config.server;
          if (serverCfg === undefined) {
            return yield* Effect.fail(
              new ProblemError(
                `[build] takten.json must configure "server" to build target "${target}"`,
                [
                  {
                    severity: "error",
                    code: "project",
                    file: "takten.json",
                    path: "/server",
                    message: `takten.json must configure "server" to build target "${target}"`,
                  },
                ],
              ),
            );
          }
          const { field, entry: relEntry } = resolveServerEntryConfig(target, serverCfg);
          if (relEntry === undefined) {
            return yield* Effect.fail(
              new ProblemError(
                `[build] takten.json: server.${field} must be configured for target "${target}"`,
                [
                  {
                    severity: "error",
                    code: "project",
                    file: "takten.json",
                    path: `/server/${field}`,
                    message: `server.${field} must be configured for target "${target}"`,
                  },
                ],
              ),
            );
          }
          const absEntry = yield* Effect.try({
            try: () => resolveContainedServerEntry(project, field, relEntry),
            catch: (cause) => cause,
          });

          const outDir = out === undefined ? join(project.root, "dist", target) : resolve(out);
          return yield* replaceOutput(outDir, target, (staging, signal) =>
            runCancellablePromise(
              (abortSignal) =>
                withExclusive(async () => {
                  abortSignal.throwIfAborted();
                  // Compile all `@project/*` server-usable modules strictly in memory without touching workspace `.takten/`.
                  const compiledMigrations = compileProjectMigrations(project);
                  const modMap = new Map<string, string>([
                    ["migrations.gen", compiledMigrations.code],
                  ]);
                  const i18n = await compileProjectI18n(project, "web");
                  if (i18n) modMap.set("messages", i18n.messagesTs);
                  const tables = await compileProjectTables(project, {
                    ...(i18n !== undefined && { messageContracts: i18n.contract }),
                    assetPathsByKind: Object.fromEntries(assetsService.kinds(project)),
                    validateAssets: false,
                  });
                  if (tables) {
                    modMap.set("tables", tables.tablesTs);
                    modMap.set("tables.data", tables.tablesDataTs);
                  }
                  const moduleContext: ModuleContext = {
                    target: "web",
                    ...(i18n !== undefined && { i18n }),
                  };
                  for (const [name, { source }] of modules.entries()) {
                    modMap.set(name, await source(project, moduleContext));
                  }

                  abortSignal.throwIfAborted();
                  const first = await bundleServer(project, target, absEntry, {
                    modules: modMap,
                    async provideDocuments() {
                      abortSignal.throwIfAborted();
                      const data = await compileServerDocuments(project, modMap);
                      modMap.set("prefabs", data.prefabTypes);
                      modMap.set(
                        "documents",
                        documentsModule(data.data, { names: data.names, playedByCode: [] }),
                      );
                    },
                  });
                  const firstBytes = new Uint8Array(await first.entry.arrayBuffer());
                  const hasher = new Bun.CryptoHasher("sha256").update(target).update(firstBytes);
                  for (const file of first.files) {
                    if (file.kind === "asset" && file.path.endsWith(".wasm"))
                      hasher.update(await file.arrayBuffer());
                  }
                  const buildId = hasher.digest("hex").slice(0, 16);

                  abortSignal.throwIfAborted();
                  let entryScript: string;
                  let warnings: readonly Problem[] = [];
                  if (options?.aot === true) {
                    const executableName = process.platform === "win32" ? "server.exe" : "server";
                    const compiled = await compileServerAot(project, target, absEntry, {
                      outfile: join(staging, executableName),
                      files: first.read,
                      buildId,
                      modules: modMap,
                    });
                    entryScript = executableName;
                    warnings = compiled.warnings;
                  } else {
                    const bundled = await bundleServer(project, target, absEntry, {
                      files: first.read,
                      modules: modMap,
                      buildId,
                    });
                    for (const file of bundled.files) {
                      const relOut = file.path.replace(/^\.\//, "").replaceAll("\\", "/");
                      await Bun.write(join(staging, relOut), file);
                    }
                    entryScript = bundled.entry.path.replace(/^\.\//, "").replaceAll("\\", "/");
                  }
                  await Bun.write(
                    join(staging, markedFile(target)),
                    `${JSON.stringify(
                      {
                        description: buildMark(target),
                        target,
                        entry: relEntry,
                        script: entryScript,
                        ...(options?.aot === true && {
                          aot: true,
                          platform: `${process.platform}-${process.arch}`,
                        }),
                        buildId,
                        migrations: compiledMigrations.manifest,
                      },
                      null,
                      2,
                    )}\n`,
                  );
                  const { files } = await listFiles(staging, { origins: new Map() });
                  options?.verifyInputs?.();
                  return {
                    target,
                    outDir,
                    entry: relEntry,
                    buildId,
                    files,
                    migrations: compiledMigrations.manifest,
                    warnings,
                    remote: [],
                    aot: options?.aot === true,
                  };
                }),
              (cause) => cause,
              signal,
            ),
          );
        }),
    };
  });

function resolveServerEntryConfig(
  target: ServerTarget,
  server: NonNullable<Project["config"]["server"]>,
): { readonly field: string; readonly entry: string | undefined } {
  switch (target) {
    case "server":
      return { field: "entry", entry: server.entry };
    case "api":
      return { field: "apiEntry", entry: server.apiEntry };
    case "game-server":
      return { field: "gameEntry", entry: server.gameEntry };
  }
}

export const buildServicePlugin = definePlugin({
  name: "build",
  requires: [ProjectServiceKey, AssetsServiceKey],
  provides: [BuildServiceKey],
  layer: () =>
    Layer.effect(
      BuildServiceKey,
      Effect.gen(function* () {
        const project = yield* ProjectServiceKey;
        const assets = yield* AssetsServiceKey;
        const fs = Option.getOrUndefined(yield* Effect.serviceOption(FileSystem.FileSystem));
        return yield* createBuildService(project, assets, fs);
      }),
    ),
});
