import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { logger } from "@takten/log";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Schema,
  Scope,
  Semaphore,
  Stream,
} from "effect";

import {
  PluginDependencyError,
  PluginHost,
  type AnyToolPlugin,
  type PluginHostError,
  type PluginHostService,
  type PluginSpec,
} from "./effectPlugin";
import { ScopedRegistry, type DuplicateRegistrationError } from "./effectRegistry";
import { enginePackages } from "./enginePackages";
import {
  configFile,
  DOUYIN_APPID_ENV,
  loadProject,
  REMOTE_URL_ENV,
  WECHAT_APPID_ENV,
  type PluginEntry,
  type Project,
  type ProjectOverrides,
} from "./project";
import type { ChangedPaths, WatchOptions } from "./watch";
import {
  acquireWatchFolder,
  makeCoalescingWatchQueue,
  type CoalescingWatchQueue,
  type WatchBatch,
  type WatchSubscription,
} from "./watchStream";

const log = logger("project");

/** Packages shared with the host process so project plugins never load duplicate runtimes. */
const HOST_PACKAGES = new Set(["effect", "pixi.js"]);

/** Raised when a project operation requires an open project before `open(dir)` succeeded. */
export class ProjectNotOpenError extends Schema.TaggedError<ProjectNotOpenError>()(
  "ProjectNotOpenError",
  {
    message: Schema.String,
  },
) {}

/** Raised when `takten.json` or the project directory cannot be loaded. */
export class ProjectLoadError extends Schema.TaggedError<ProjectLoadError>()("ProjectLoadError", {
  dir: Schema.String,
  cause: Schema.Defect(),
  message: Schema.String,
}) {}

/** Raised when a project plugin entry cannot be resolved, bundled, imported, or validated. */
export class ProjectPluginError extends Schema.TaggedError<ProjectPluginError>()(
  "ProjectPluginError",
  {
    use: Schema.String,
    configPath: Schema.String,
    cause: Schema.Defect(),
    message: Schema.String,
  },
) {}

export type ProjectServiceError =
  ProjectNotOpenError | ProjectLoadError | ProjectPluginError | PluginHostError;

export interface ProjectOpenOptions {
  readonly watch?: WatchOptions;
  readonly overrides?: ProjectOverrides;
}

function overrideSignature(overrides: ProjectOverrides | undefined): string {
  const env = overrides?.env ?? process.env;
  return JSON.stringify([
    overrides?.remoteUrl,
    overrides?.appid?.wechat,
    overrides?.appid?.douyin,
    env[WECHAT_APPID_ENV],
    env[DOUYIN_APPID_ENV],
    env[REMOTE_URL_ENV],
  ]);
}

export type ProjectWatchListener = (batch: WatchBatch) => Effect.Effect<void> | void;

export interface ProjectPluginSchemaInfo {
  readonly use: string;
  readonly name: string;
  readonly Config: Schema.Decoder<unknown, never> | undefined;
}

interface LoadedProjectPlugin {
  readonly name: string;
  readonly use: string;
  readonly Config: Schema.Decoder<unknown, never> | undefined;
  /** Source files whose modification triggers a reload on `refresh`. Empty for engine packages. */
  readonly files: ReadonlySet<string>;
}

interface PreparedProjectPlugin {
  readonly spec: PluginSpec;
  readonly use: string;
  readonly files: ReadonlySet<string>;
}

type ActiveProjectState =
  | {
      readonly _tag: "Loading";
      readonly project: Project;
      readonly plugins: readonly LoadedProjectPlugin[];
      readonly host: PluginHostService;
      readonly watcherScope: Scope.Closeable;
      readonly watchOptions: WatchOptions | undefined;
      readonly overrides: ProjectOverrides | undefined;
      readonly overrideSig: string;
    }
  | {
      readonly _tag: "Open";
      readonly project: Project;
      readonly plugins: readonly LoadedProjectPlugin[];
      readonly host: PluginHostService;
      readonly watcherScope: Scope.Closeable;
      readonly watchOptions: WatchOptions | undefined;
      readonly overrides: ProjectOverrides | undefined;
      readonly overrideSig: string;
      /** Set when a refresh fails before `Loading` (config/bundle/import); triggers retry on subsequent changes. */
      readonly refreshFailed: boolean;
    }
  | {
      readonly _tag: "Degraded";
      readonly project: Project;
      readonly plugins: readonly LoadedProjectPlugin[];
      readonly host: PluginHostService;
      readonly watcherScope: Scope.Closeable;
      readonly watchOptions: WatchOptions | undefined;
      readonly overrides: ProjectOverrides | undefined;
      readonly overrideSig: string;
      readonly lastError: ProjectServiceError;
    };

type ProjectState = { readonly _tag: "Closed" } | ActiveProjectState;

/**
 * Resolves a package installed on disk under `node_modules` walking up from `fromDir`.
 * Never triggers Bun's auto-install behavior for missing packages.
 */
export function findInstalled(specifier: string, fromDir: string): string | undefined {
  const pkgName = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
  for (let dir = fromDir; ; dir = dirname(dir)) {
    if (existsSync(join(dir, "node_modules", pkgName, "package.json"))) {
      return Bun.resolveSync(specifier, dir);
    }
    if (dir === dirname(dir)) return undefined;
  }
}

/** Three and its addons share the installation owned by the rendering backend. */
export function resolveThree(specifier: string): string {
  const entry = enginePackages("game").get("@takten/render-pixi");
  if (!entry) throw new Error(`[build] "${specifier}" requires @takten/render-pixi`);
  return realpathSync(Bun.resolveSync(specifier, dirname(realpathSync(entry))));
}

function resolveHostPackage(specifier: string): string | undefined {
  const pkgName = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
  if (pkgName === "three") return resolveThree(specifier);
  if (HOST_PACKAGES.has(pkgName)) {
    return realpathSync(Bun.resolveSync(specifier, import.meta.dir));
  }
  const engineEntry = enginePackages("plugin").get(specifier);
  return engineEntry !== undefined ? realpathSync(engineEntry) : undefined;
}

function isWithinRealDir(realRoot: string, candidatePath: string): boolean {
  const realCandidate = realpathSync(candidatePath);
  const rel = relative(realRoot, realCandidate);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function safeIsWithinRealDir(realRoot: string, candidatePath: string): boolean {
  try {
    return isWithinRealDir(realRoot, candidatePath);
  } catch {
    return false;
  }
}

function externalPackagesPlugin(realProjectRoot?: string): Bun.BunPlugin {
  return {
    name: "effect-project-plugin-packages",
    setup(build) {
      build.onResolve({ filter: /^[^./]/ }, ({ path, importer }) => {
        if (isBuiltin(path) || path === "bun" || path.startsWith("bun:")) return undefined;
        const resolved = resolveHostPackage(path) ?? findInstalled(path, dirname(importer));
        if (!resolved) throw new Error(`${importer}: package "${path}" is not installed`);
        return { path: existsSync(resolved) ? realpathSync(resolved) : resolved, external: true };
      });
      if (realProjectRoot !== undefined) {
        build.onResolve({ filter: /^(?:\.\.?\/|\/)/ }, ({ path, importer }) => {
          const resolved = Bun.resolveSync(path, dirname(importer));
          if (!isWithinRealDir(realProjectRoot, resolved)) {
            throw new Error(
              `${importer}: relative/path import "${path}" resolves outside project root`,
            );
          }
          return undefined;
        });
      }
    },
  };
}

function formatBuildLog(entry: BuildMessage | ResolveMessage): string {
  const at = entry.position;
  return at && at.line > 0 ? `${at.file}:${at.line}:${at.column}: ${entry.message}` : entry.message;
}

/** The entry file behind `use`, or `undefined` if it names a package that is not installed. */
export function pluginFile(project: Project, use: string): string | undefined {
  if (/^\.\.?\//.test(use)) return resolve(project.root, use);
  return enginePackages("plugin").get(use) ?? findInstalled(use, project.root);
}

const importBundledBlob = (blob: Blob): Effect.Effect<unknown, unknown> =>
  Effect.scoped(
    Effect.gen(function* () {
      const dir = yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () => mkdtemp(join(tmpdir(), "engine-plugin-")),
          catch: (cause) => cause,
        }),
        (folder) =>
          Effect.promise(() => rm(folder, { recursive: true, force: true })).pipe(Effect.ignore),
      );
      const file = join(dir, "plugin.mjs");
      yield* Effect.tryPromise({
        try: () => Bun.write(file, blob),
        catch: (cause) => cause,
      });
      return yield* Effect.tryPromise({
        try: () => import(file) as Promise<unknown>,
        catch: (cause) => cause,
      });
    }),
  );

/**
 * Bundles and imports an arbitrary TypeScript/JS module inside `project` while pinning engine
 * packages (`@takten/*`, `effect`, `pixi.js`, `three`) to the host process's canonical instances.
 */
export function bundleProjectModule(
  filePath: string,
  label = filePath,
  configPath = "takten.json",
  projectRoot?: string,
): Effect.Effect<
  { readonly module: unknown; readonly files: ReadonlySet<string> },
  ProjectPluginError
> {
  return Effect.gen(function* () {
    const absFile = resolve(filePath);
    if (!existsSync(absFile)) {
      const reason = `${absFile} does not exist`;
      return yield* new ProjectPluginError({
        use: label,
        configPath,
        cause: new Error(reason),
        message: `[plugins] "${label}" in ${configPath} failed to load:\n  ${reason}`,
      });
    }

    const realProjectRoot =
      projectRoot !== undefined ? realpathSync(resolve(projectRoot)) : undefined;
    if (realProjectRoot !== undefined && !safeIsWithinRealDir(realProjectRoot, absFile)) {
      const reason = `${label} resolves outside project root (${realProjectRoot})`;
      return yield* new ProjectPluginError({
        use: label,
        configPath,
        cause: new Error(reason),
        message: `[plugins] "${label}" in ${configPath} failed to load:\n  ${reason}`,
      });
    }

    const built = yield* Effect.tryPromise({
      try: () =>
        Bun.build({
          entrypoints: [absFile],
          target: "bun",
          sourcemap: "inline",
          metafile: true,
          define: {
            "process.env.NODE_ENV": JSON.stringify(process.env.NODE_ENV ?? "development"),
          },
          plugins: [externalPackagesPlugin(realProjectRoot)],
          throw: false,
        }),
      catch: (cause) =>
        new ProjectPluginError({
          use: label,
          configPath,
          cause,
          message: `[plugins] "${label}" in ${configPath} failed to bundle:\n  ${cause instanceof Error ? cause.message : String(cause)}`,
        }),
    });

    const [output] = built.outputs;
    if (!built.success || !output) {
      const detail = built.logs.map(formatBuildLog).join("\n") || "bundle produced no output";
      return yield* new ProjectPluginError({
        use: label,
        configPath,
        cause: new Error(detail),
        message: `[plugins] "${label}" in ${configPath} failed to bundle:\n  ${detail}`,
      });
    }

    const inputs = Object.keys(built.metafile?.inputs ?? {});
    if (realProjectRoot !== undefined) {
      for (const entry of inputs) {
        const absInput = resolve(entry);
        if (!safeIsWithinRealDir(realProjectRoot, absInput)) {
          const reason = `${label} imported module outside project root: ${entry}`;
          return yield* new ProjectPluginError({
            use: label,
            configPath,
            cause: new Error(reason),
            message: `[plugins] "${label}" in ${configPath} failed to bundle:\n  ${reason}`,
          });
        }
      }
    }
    const mod = yield* importBundledBlob(output).pipe(
      Effect.mapError(
        (cause) =>
          new ProjectPluginError({
            use: label,
            configPath,
            cause,
            message: `[plugins] "${label}" in ${configPath} failed to import:\n  ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      ),
    );
    return { module: mod, files: new Set(inputs.map((entry) => resolve(entry))) };
  });
}

const importProjectPluginModule = (
  project: Project,
  use: string,
  configPath: string,
): Effect.Effect<
  { readonly module: unknown; readonly files: ReadonlySet<string> },
  ProjectPluginError
> =>
  Effect.gen(function* () {
    const engineMap = enginePackages("plugin");
    const file = pluginFile(project, use);
    if (file === undefined) {
      const reason = `the package is not installed in ${project.root}; nothing is downloaded automatically`;
      return yield* new ProjectPluginError({
        use,
        configPath,
        cause: new Error(reason),
        message: `[plugins] "${use}" in ${configPath} failed to load:\n  ${reason}`,
      });
    }
    if (file === engineMap.get(use)) {
      const mod = yield* Effect.tryPromise({
        try: () => import(file) as Promise<unknown>,
        catch: (cause) =>
          new ProjectPluginError({
            use,
            configPath,
            cause,
            message: `[plugins] "${use}" in ${configPath} failed to load:\n  ${cause instanceof Error ? cause.message : String(cause)}`,
          }),
      });
      return { module: mod, files: new Set<string>() };
    }
    return yield* bundleProjectModule(file, use, configPath);
  });

function toToolPlugin(
  module: unknown,
  use: string,
  configPath: string,
): Effect.Effect<AnyToolPlugin, ProjectPluginError> {
  const raw =
    typeof module === "object" && module !== null
      ? ((module as { readonly default?: unknown; readonly plugin?: unknown }).default ??
        (module as { readonly plugin?: unknown }).plugin ??
        module)
      : undefined;

  if (
    typeof raw !== "object" ||
    raw === null ||
    typeof (raw as Partial<AnyToolPlugin>).layer !== "function"
  ) {
    const reason = "it does not export an Effect ToolPlugin with a `layer` function";
    return Effect.fail(
      new ProjectPluginError({
        use,
        configPath,
        cause: new Error(reason),
        message: `[plugins] "${use}" in ${configPath} failed to load:\n  ${reason}`,
      }),
    );
  }

  const candidate = raw as Partial<AnyToolPlugin> & { readonly layer: AnyToolPlugin["layer"] };
  return Effect.succeed({
    name: candidate.name && candidate.name.length > 0 ? candidate.name : use,
    Config: candidate.Config,
    requires: candidate.requires ?? [],
    provides: candidate.provides ?? [],
    layer: candidate.layer,
  });
}

const prepareProjectPlugins = Effect.fnUntraced(function* (
  project: Project,
  entries: readonly PluginEntry[],
): Effect.fn.Return<readonly PreparedProjectPlugin[], ProjectPluginError> {
  const cfgPath = configFile(project.root);
  const prepared: PreparedProjectPlugin[] = [];
  for (const { use, config } of entries) {
    const { module, files } = yield* importProjectPluginModule(project, use, cfgPath);
    const plugin = yield* toToolPlugin(module, use, cfgPath);
    prepared.push({
      spec: { plugin, config, configPath: cfgPath },
      use,
      files,
    });
  }
  return prepared;
});

function isNotLoadedError(cause: Cause.Cause<PluginHostError>): boolean {
  const error = Cause.findErrorOption(cause);
  return (
    Option.isSome(error) &&
    error.value instanceof PluginDependencyError &&
    error.value.reason === "not-loaded"
  );
}

/**
 * Attempts to unload every plugin in reverse load order without stopping at the first failure or defect.
 * Combines all non-`not-loaded` causes so every earlier plugin still gets released.
 */
const unloadAllProjectPlugins = Effect.fnUntraced(function* (
  host: PluginHostService,
  plugins: readonly LoadedProjectPlugin[],
): Effect.fn.Return<Cause.Cause<PluginHostError> | undefined> {
  let combinedCause: Cause.Cause<PluginHostError> | undefined;
  for (let i = plugins.length - 1; i >= 0; i--) {
    const name = plugins[i]!.name;
    const exit = yield* Effect.exit(host.unload(name));
    if (Exit.isFailure(exit) && !isNotLoadedError(exit.cause)) {
      combinedCause =
        combinedCause === undefined ? exit.cause : Cause.combine(combinedCause, exit.cause);
    }
  }
  return combinedCause;
});

/** Resolves and imports all plugins configured in `project.config.plugins` without starting their layers. */
export function loadProjectPluginSpecs(
  project: Project,
): Effect.Effect<
  readonly { readonly use: string; readonly plugin: AnyToolPlugin }[],
  ProjectPluginError
> {
  return prepareProjectPlugins(project, project.config.plugins).pipe(
    Effect.map((items) => items.map((item) => ({ use: item.use, plugin: item.spec.plugin }))),
  );
}

export interface ProjectServiceShape {
  /** The currently open `Project` snapshot. Fails with `ProjectNotOpenError` when no project is open. */
  readonly current: Effect.Effect<Project, ProjectNotOpenError>;
  /** Opens `dir`, loads its `takten.json` plugins into `PluginHost`, and starts watching project files. */
  readonly open: (
    dir: string,
    options?: ProjectOpenOptions,
  ) => Effect.Effect<Project, ProjectServiceError, PluginHost>;
  /**
   * Reloads `takten.json` and project plugins if `changed` affects them (or if the previous reload failed).
   * Returns `true` when a reload was triggered, `false` otherwise.
   */
  readonly refresh: (changed: ChangedPaths) => Effect.Effect<boolean, ProjectServiceError>;
  /** Unloads the active project's plugins and stops its file watcher. */
  readonly close: () => Effect.Effect<void, PluginHostError>;
  /** Names of project plugins currently active in `PluginHost`. */
  readonly loadedPlugins: () => Effect.Effect<readonly string[]>;
  /** Config schemas declared by currently active project plugins. */
  readonly pluginSchemas?: () => Effect.Effect<readonly ProjectPluginSchemaInfo[]>;
  /** Stream of coalesced file change batches emitted by the open project's watcher. */
  readonly changes: Stream.Stream<WatchBatch>;
  /**
   * Creates a `Scope`-bound per-subscriber coalescing subscription to project file change batches.
   * Slow consumers receive merged batches via `mergeFileChanges` instead of unbounded queuing.
   */
  readonly subscribe: () => Effect.Effect<WatchSubscription, never, Scope.Scope>;
  /**
   * Registers a scoped file-change listener in the project's `ScopedRegistry`.
   * Automatically unregisters when the caller's `Scope` closes.
   */
  readonly watch: (
    listener: ProjectWatchListener,
    owner?: string,
  ) => Effect.Effect<void, DuplicateRegistrationError, Scope.Scope>;
}

/**
 * Effect-native project lifecycle service.
 * Manages the active `Project`, loads/reloads/unloads project plugins via `PluginHost`,
 * and fans out project file changes via per-subscriber coalescing queues and `ScopedRegistry`.
 */
export class ProjectServiceKey extends Context.Service<ProjectServiceKey, ProjectServiceShape>()(
  "@takten/tools-host/ProjectService",
) {
  static readonly layer: Layer.Layer<ProjectServiceKey> = Layer.effect(
    ProjectServiceKey,
    Effect.gen(function* () {
      const serviceScope = yield* Effect.scope;
      const semaphore = yield* Semaphore.make(1);
      const subscribers = new Set<CoalescingWatchQueue>();
      const watchListeners = new ScopedRegistry<string, ProjectWatchListener>("watch listener");
      let nextListenerId = 0;
      let state: ProjectState = { _tag: "Closed" };

      const dispatchBatch = (batch: WatchBatch): Effect.Effect<void> =>
        Effect.gen(function* () {
          for (const subscriber of subscribers) {
            subscriber.offer(batch.paths, batch.changes);
          }
          for (const [key, listener] of watchListeners.entries()) {
            yield* Effect.suspend(() => {
              const result = listener(batch);
              return Effect.isEffect(result) ? result : Effect.void;
            }).pipe(
              Effect.catchCause((cause) => {
                if (Cause.hasInterruptsOnly(cause)) {
                  return Effect.failCause(cause);
                }
                const squashed = Cause.squash(cause);
                log.error("project watch listener {listener} failed: {error}", {
                  listener: key,
                  error: squashed,
                });
                return Effect.void;
              }),
            );
          }
        });

      const startWatcher = (
        root: string,
        watchOptions: WatchOptions | undefined,
      ): Effect.Effect<Scope.Closeable> =>
        Effect.gen(function* () {
          // Fork a child scope owned by `ProjectServiceKey` so service teardown always closes the watcher.
          const watcherScope = yield* Scope.fork(serviceScope);
          // Acquire the OS watcher synchronously inside `watcherScope` before returning so
          // immediate writes after `open(dir)` are never missed.
          const streamExit = yield* Effect.exit(
            Scope.provide(watcherScope)(acquireWatchFolder(root, watchOptions)),
          );
          if (Exit.isFailure(streamExit)) {
            if (Cause.hasInterruptsOnly(streamExit.cause)) {
              yield* Scope.close(watcherScope, Exit.void);
              return yield* Effect.failCause(streamExit.cause as Cause.Cause<never>);
            }
            log.error("project watcher failed to start for {root}: {error}", {
              root,
              error: Cause.pretty(streamExit.cause),
            });
            return watcherScope;
          }
          yield* Stream.runForEach(streamExit.value, dispatchBatch).pipe(
            Effect.forkIn(watcherScope),
          );
          return watcherScope;
        });

      /**
       * Unified uninterruptible teardown path for `close`, project switching, and service shutdown.
       * Always attempts to unload EVERY plugin in reverse order and closes `watcherScope` (when requested),
       * committing state even if a plugin finalizer fails or throws a defect.
       */
      const teardownActive = (
        prev: ActiveProjectState,
        closeWatcher: boolean,
      ): Effect.Effect<Cause.Cause<PluginHostError> | undefined> =>
        Effect.uninterruptible(
          Effect.gen(function* () {
            let combinedCause = yield* unloadAllProjectPlugins(prev.host, prev.plugins);
            if (closeWatcher) {
              const closeExit = yield* Effect.exit(Scope.close(prev.watcherScope, Exit.void));
              if (Exit.isFailure(closeExit)) {
                combinedCause =
                  combinedCause === undefined
                    ? closeExit.cause
                    : Cause.combine(combinedCause, closeExit.cause);
              }
              state = { _tag: "Closed" };
            } else {
              state = {
                _tag: "Degraded",
                project: prev.project,
                plugins: [],
                host: prev.host,
                watcherScope: prev.watcherScope,
                watchOptions: prev.watchOptions,
                overrides: prev.overrides,
                overrideSig: prev.overrideSig,
                lastError: new ProjectLoadError({
                  dir: prev.project.root,
                  cause: new Error("project reload in progress"),
                  message: "[project] project reload in progress",
                }),
              };
            }
            return combinedCause;
          }),
        );

      const loadIntoHost = Effect.fnUntraced(function* (
        dir: string,
        host: PluginHostService,
        watchOptions: WatchOptions | undefined,
        overrides: ProjectOverrides | undefined,
      ): Effect.fn.Return<Project, ProjectServiceError> {
        const targetDir = resolve(dir);
        const overrideSig = overrideSignature(overrides);
        const markOpenRefreshFailed = () => {
          if (state._tag === "Open" && state.project.root === targetDir) {
            state = { ...state, refreshFailed: true };
          }
        };

        // Parse `takten.json` and bundle/import plugins BEFORE tearing down currently active plugins.
        // If preparation fails for the currently open project, keep existing plugins running but mark
        // `refreshFailed` so adding a previously missing file or fixing config retries on the next refresh.
        const project = yield* Effect.tryPromise({
          try: () => loadProject(dir, overrides),
          catch: (cause) =>
            new ProjectLoadError({
              dir: targetDir,
              cause,
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        }).pipe(Effect.tapError(() => Effect.sync(markOpenRefreshFailed)));
        const prepared = yield* prepareProjectPlugins(project, project.config.plugins).pipe(
          Effect.tapError(() => Effect.sync(markOpenRefreshFailed)),
        );

        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const prev = state;
            const sameRoot =
              prev._tag !== "Closed" &&
              prev.project.root === project.root &&
              prev.watchOptions === watchOptions;

            if (prev._tag !== "Closed") {
              const teardownCause = yield* teardownActive(prev, !sameRoot);
              if (teardownCause !== undefined) {
                if (sameRoot && state._tag === "Degraded") {
                  state = {
                    ...state,
                    lastError: Cause.squash(teardownCause) as ProjectServiceError,
                  };
                }
                return yield* Effect.failCause(teardownCause);
              }
            }

            const watcherScope = sameRoot
              ? prev.watcherScope
              : yield* startWatcher(project.root, watchOptions);

            // Expose the incoming `project` snapshot via `current` while project plugins initialize.
            state = {
              _tag: "Loading",
              project,
              plugins: [],
              host,
              watcherScope,
              watchOptions,
              overrides,
              overrideSig,
            };

            const loadExit = yield* Effect.exit(
              restore(host.loadAll(prepared.map((item) => item.spec))),
            );
            if (Exit.isFailure(loadExit)) {
              if (Cause.hasInterruptsOnly(loadExit.cause)) {
                if (!sameRoot) {
                  yield* Scope.close(watcherScope, Exit.void);
                  state = { _tag: "Closed" };
                } else {
                  state = {
                    _tag: "Degraded",
                    project,
                    plugins: [],
                    host,
                    watcherScope,
                    watchOptions,
                    overrides,
                    overrideSig,
                    lastError: new ProjectLoadError({
                      dir: project.root,
                      cause: new Error("project reload interrupted"),
                      message: "[project] project reload interrupted",
                    }),
                  };
                }
                return yield* Effect.failCause(loadExit.cause);
              }
              const failure = Cause.squash(loadExit.cause) as ProjectServiceError;
              if (sameRoot) {
                state = {
                  _tag: "Degraded",
                  project,
                  plugins: [],
                  host,
                  watcherScope,
                  watchOptions,
                  overrides,
                  overrideSig,
                  lastError: failure,
                };
              } else {
                yield* Scope.close(watcherScope, Exit.void);
                state = { _tag: "Closed" };
              }
              return yield* Effect.failCause(loadExit.cause);
            }

            // Record plugins in the actual topological start order from `PluginHost` so reverse teardown matches startup.
            const activeOrder = yield* host.loaded();
            const preparedByName = new Map(prepared.map((item) => [item.spec.plugin.name, item]));
            const orderedLoaded: LoadedProjectPlugin[] = [];
            for (const name of activeOrder) {
              const item = preparedByName.get(name);
              if (item !== undefined) {
                orderedLoaded.push({
                  name,
                  use: item.use,
                  Config: item.spec.plugin.Config,
                  files: item.files,
                });
                preparedByName.delete(name);
              }
            }
            for (const [name, item] of preparedByName) {
              orderedLoaded.push({
                name,
                use: item.use,
                Config: item.spec.plugin.Config,
                files: item.files,
              });
            }

            state = {
              _tag: "Open",
              project,
              plugins: orderedLoaded,
              host,
              watcherScope,
              watchOptions,
              overrides,
              overrideSig,
              refreshFailed: false,
            };
            return project;
          }),
        );
      });

      const closeInternal = Effect.fnUntraced(function* (): Effect.fn.Return<
        void,
        PluginHostError
      > {
        const prev = state;
        if (prev._tag === "Closed") return;
        const teardownCause = yield* teardownActive(prev, true);
        if (teardownCause !== undefined) {
          return yield* Effect.failCause(teardownCause);
        }
      });

      yield* Effect.addFinalizer(() =>
        semaphore.withPermits(1)(
          Effect.gen(function* () {
            const closeExit = yield* Effect.exit(closeInternal());
            const activeSubs = [...subscribers];
            subscribers.clear();
            for (const subscriber of activeSubs) {
              yield* subscriber.end();
            }
            if (Exit.isFailure(closeExit)) {
              log.error("failed to close project during service shutdown: {cause}", {
                cause: Cause.pretty(closeExit.cause),
              });
            }
          }),
        ),
      );

      const current: ProjectServiceShape["current"] = Effect.suspend(() =>
        state._tag === "Closed"
          ? Effect.fail(new ProjectNotOpenError({ message: "[project] no project is open" }))
          : Effect.succeed(state.project),
      );

      const open: ProjectServiceShape["open"] = (dir, options) =>
        Effect.gen(function* () {
          const host = yield* PluginHost;
          return yield* semaphore.withPermits(1)(
            Effect.gen(function* () {
              const target = resolve(dir);
              const nextSig = overrideSignature(options?.overrides);
              if (
                state._tag === "Open" &&
                !state.refreshFailed &&
                state.project.root === target &&
                state.watchOptions === options?.watch &&
                state.overrideSig === nextSig
              ) {
                return state.project;
              }
              return yield* loadIntoHost(target, host, options?.watch, options?.overrides);
            }),
          );
        });

      const refresh: ProjectServiceShape["refresh"] = (changed) =>
        semaphore.withPermits(1)(
          Effect.gen(function* () {
            if (state._tag === "Closed") {
              return yield* new ProjectNotOpenError({ message: "[project] no project is open" });
            }
            const { project, plugins, host, watchOptions, overrides } = state;
            const realRoot = realpathSync(project.root);
            const concerned =
              state._tag === "Degraded" ||
              (state._tag === "Open" && state.refreshFailed) ||
              changed.has("") ||
              changed.has("takten.json") ||
              [...changed].some((path) =>
                plugins.some((plugin) => plugin.files.has(join(realRoot, path))),
              );
            if (!concerned) return false;
            yield* loadIntoHost(project.root, host, watchOptions, overrides);
            return true;
          }),
        );

      const close: ProjectServiceShape["close"] = () => semaphore.withPermits(1)(closeInternal());

      const loadedPlugins: ProjectServiceShape["loadedPlugins"] = () =>
        Effect.sync(() => (state._tag === "Closed" ? [] : state.plugins.map((p) => p.name)));

      const pluginSchemas: NonNullable<ProjectServiceShape["pluginSchemas"]> = () =>
        Effect.sync(() =>
          state._tag === "Closed"
            ? []
            : state.plugins.map((p) => ({ use: p.use, name: p.name, Config: p.Config })),
        );

      const subscribe: ProjectServiceShape["subscribe"] = () =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const queue = yield* makeCoalescingWatchQueue();
            subscribers.add(queue);
            return queue;
          }),
          (queue) =>
            Effect.sync(() => {
              subscribers.delete(queue);
            }).pipe(Effect.andThen(queue.end())),
        ).pipe(Effect.map((queue) => queue.subscription));

      const changes: Stream.Stream<WatchBatch> = Stream.unwrap(
        Effect.map(subscribe(), (subscription) => subscription.stream),
      );

      const watch: ProjectServiceShape["watch"] = (listener, owner = "listener") =>
        watchListeners.add(`${owner}#${++nextListenerId}`, listener, owner);

      return ProjectServiceKey.of({
        current,
        open,
        refresh,
        close,
        loadedPlugins,
        pluginSchemas,
        changes,
        subscribe,
        watch,
      });
    }),
  );
}
