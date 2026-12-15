import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Option,
  Predicate,
  Schema,
  SchemaIssue,
  Scope,
  Semaphore,
} from "effect";

/** Any Effect `Context.Key` / `Context.Service` tag accepted in `requires` / `provides`. */
export type AnyServiceKey = Context.Key<any, any>;

export interface PluginConfigIssue {
  readonly path: string;
  readonly message: string;
}

/** Raised when a plugin's config fails Effect Schema decoding (carrying the `takten.json` path). */
export class PluginConfigError extends Schema.TaggedError<PluginConfigError>()(
  "PluginConfigError",
  {
    plugin: Schema.String,
    configPath: Schema.String,
    issues: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        message: Schema.String,
      }),
    ),
    message: Schema.String,
  },
) {}

export type PluginDependencyReason =
  | "missing-service"
  | "duplicate-service"
  | "duplicate-plugin"
  | "cycle"
  | "unprovided-service"
  | "undeclared-service"
  | "not-loaded"
  | "name-mismatch";

/** Raised when the plugin dependency graph is invalid (missing/duplicate/undeclared services, cycles, etc.). */
export class PluginDependencyError extends Schema.TaggedError<PluginDependencyError>()(
  "PluginDependencyError",
  {
    reason: Schema.Literals([
      "missing-service",
      "duplicate-service",
      "duplicate-plugin",
      "cycle",
      "unprovided-service",
      "undeclared-service",
      "not-loaded",
      "name-mismatch",
    ]),
    plugin: Schema.String,
    details: Schema.String,
    message: Schema.String,
  },
) {}

/** Raised when a plugin's `layer` fails while starting or rebuilding. */
export class PluginLoadError extends Schema.TaggedError<PluginLoadError>()("PluginLoadError", {
  plugin: Schema.String,
  configPath: Schema.optionalKey(Schema.String),
  cause: Schema.Defect(),
  message: Schema.String,
}) {}

export type PluginHostError = PluginConfigError | PluginDependencyError | PluginLoadError;

export interface ToolPlugin<
  ConfigSchema extends Schema.Decoder<unknown, never> | undefined =
    Schema.Decoder<unknown, never> | undefined,
  ROut = any,
  E = any,
  RIn = any,
> {
  readonly name: string;
  readonly Config: ConfigSchema;
  readonly requires: readonly AnyServiceKey[];
  readonly provides: readonly AnyServiceKey[];
  readonly layer: (
    config: ConfigSchema extends Schema.Decoder<unknown, never> ? ConfigSchema["Type"] : undefined,
  ) => Layer.Layer<ROut, E, RIn>;
}

/** Erased plugin type stored by `PluginHost`. */
export interface AnyToolPlugin {
  readonly name: string;
  readonly Config: Schema.Decoder<unknown, never> | undefined;
  readonly requires: readonly AnyServiceKey[];
  readonly provides: readonly AnyServiceKey[];
  readonly layer: (config: any) => Layer.Layer<never, unknown, unknown>;
}

/** Defines a tools plugin with optional Effect Schema config and explicit service dependencies. */
export function definePlugin<ROut = never, E = never, RIn = never>(definition: {
  readonly name: string;
  readonly Config?: undefined;
  readonly requires?: readonly AnyServiceKey[];
  readonly provides?: readonly AnyServiceKey[];
  readonly layer: () => Layer.Layer<ROut, E, RIn>;
}): ToolPlugin<undefined, ROut, E, RIn>;
export function definePlugin<
  ConfigSchema extends Schema.Decoder<unknown, never>,
  ROut = never,
  E = never,
  RIn = never,
>(definition: {
  readonly name: string;
  readonly Config: ConfigSchema;
  readonly requires?: readonly AnyServiceKey[];
  readonly provides?: readonly AnyServiceKey[];
  readonly layer: (config: ConfigSchema["Type"]) => Layer.Layer<ROut, E, RIn>;
}): ToolPlugin<ConfigSchema, ROut, E, RIn>;
export function definePlugin(definition: {
  readonly name: string;
  readonly Config?: Schema.Decoder<unknown, never> | undefined;
  readonly requires?: readonly AnyServiceKey[];
  readonly provides?: readonly AnyServiceKey[];
  readonly layer: (config: any) => Layer.Layer<never, unknown, unknown>;
}): AnyToolPlugin {
  return {
    name: definition.name,
    Config: definition.Config,
    requires: definition.requires ?? [],
    provides: definition.provides ?? [],
    layer: definition.layer,
  };
}

export interface PluginSpec {
  readonly plugin: AnyToolPlugin;
  readonly config?: unknown;
  /** Path to `takten.json` (or other config file) reported on config errors. Defaults to `"takten.json"`. */
  readonly configPath?: string;
}

export interface PluginReloadUpdate {
  readonly plugin?: AnyToolPlugin;
  readonly config?: unknown;
  readonly configPath?: string;
}

export interface FailedPluginInfo {
  readonly name: string;
  readonly error: PluginHostError;
}

export interface LoadedPluginSchemaEntry {
  readonly name: string;
  readonly Config: Schema.Decoder<unknown, never> | undefined;
}

export interface PluginHostService {
  /** Loads a single plugin against the host base context and currently loaded plugins. */
  readonly load: (spec: PluginSpec) => Effect.Effect<void, PluginHostError>;
  /** Validates and loads a batch of plugins in topological order. Fails/interrupts atomically without leaks. */
  readonly loadAll: (specs: readonly PluginSpec[]) => Effect.Effect<void, PluginHostError>;
  /**
   * Reloads a registered plugin (optionally with an updated definition or config).
   * Closes active dependent scopes in reverse topological order, then rebuilds in forward order.
   * If rebuilding fails, attempts to restore the previous working chain; if restoration also fails,
   * retains the last valid definitions in an explicit failed state so callers can diagnose and retry `reload`.
   */
  readonly reload: (
    name: string,
    update?: PluginReloadUpdate,
  ) => Effect.Effect<void, PluginHostError>;
  /** Unloads a plugin (active or failed) and all transitive dependents in reverse topological order. */
  readonly unload: (name: string) => Effect.Effect<void, PluginHostError>;
  /** Looks up a service currently provided by an active plugin or the host base context. */
  readonly getService: <I, S>(service: Context.Key<I, S>) => Effect.Effect<Option.Option<S>>;
  /** Names of currently active plugins in topological order. */
  readonly loaded: () => Effect.Effect<readonly string[]>;
  /** Active plugins alongside their declared Effect `Config` schemas in topological order. */
  readonly pluginSchemas?: () => Effect.Effect<readonly LoadedPluginSchemaEntry[]>;
  /** Plugins currently retained in a recoverable failed state after a failed reload/rollback. */
  readonly failed: () => Effect.Effect<readonly FailedPluginInfo[]>;
}

const DEFAULT_CONFIG_PATH = "takten.json";

const decodePluginConfig = Effect.fnUntraced(function* (
  plugin: AnyToolPlugin,
  rawConfig: unknown,
  configPath: string,
): Effect.fn.Return<unknown, PluginConfigError> {
  if (plugin.Config === undefined) {
    if (
      rawConfig === undefined ||
      (Predicate.isObject(rawConfig) &&
        !Array.isArray(rawConfig) &&
        Object.keys(rawConfig).length === 0)
    ) {
      return undefined;
    }
    const issue: PluginConfigIssue = { path: "config", message: "this plugin takes no config" };
    return yield* new PluginConfigError({
      plugin: plugin.name,
      configPath,
      issues: [issue],
      message: `[plugins] "${plugin.name}" in ${configPath} has invalid config:\n  ${issue.path}: ${issue.message}`,
    });
  }

  const input = rawConfig === undefined ? {} : rawConfig;
  const decoded = yield* Schema.decodeUnknownEffect(plugin.Config)(input, {
    errors: "all",
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError((error) => {
      const formatted = SchemaIssue.makeFormatterStandardSchemaV1()(error.issue);
      const issues: PluginConfigIssue[] = formatted.issues.map(({ message, path }) => {
        const segments = (path ?? []).map((seg) =>
          Predicate.isObject(seg) && "key" in seg ? String(seg.key) : String(seg),
        );
        return {
          path: ["config", ...segments].join("."),
          message,
        };
      });
      const detail = issues.map(({ path, message }) => `${path}: ${message}`).join("\n  ");
      return new PluginConfigError({
        plugin: plugin.name,
        configPath,
        issues,
        message: `[plugins] "${plugin.name}" in ${configPath} has invalid config:\n  ${detail}`,
      });
    }),
  );
  return decoded;
});

interface ResolvedGraph {
  readonly order: readonly string[];
  readonly dependentsByPlugin: ReadonlyMap<string, ReadonlySet<string>>;
}

function resolveGraph(
  plugins: ReadonlyMap<string, AnyToolPlugin>,
  baseContext: Context.Context<never>,
): Effect.Effect<ResolvedGraph, PluginDependencyError> {
  return Effect.suspend(() => {
    const providerByService = new Map<string, string>();
    for (const [name, plugin] of plugins) {
      for (const service of plugin.provides) {
        if (Option.isSome(Context.getOption(baseContext, service))) {
          const details = `service "${service.key}" provided by plugin "${name}" conflicts with a host base service`;
          return Effect.fail(
            new PluginDependencyError({
              reason: "duplicate-service",
              plugin: name,
              details,
              message: `[plugins] ${details}`,
            }),
          );
        }
        const existing = providerByService.get(service.key);
        if (existing !== undefined) {
          const details = `service "${service.key}" is provided by both "${existing}" and "${name}"`;
          return Effect.fail(
            new PluginDependencyError({
              reason: "duplicate-service",
              plugin: name,
              details,
              message: `[plugins] ${details}`,
            }),
          );
        }
        providerByService.set(service.key, name);
      }
    }

    const dependentsByPlugin = new Map<string, Set<string>>();
    const inDegree = new Map<string, number>();
    for (const name of plugins.keys()) {
      dependentsByPlugin.set(name, new Set());
      inDegree.set(name, 0);
    }

    for (const [name, plugin] of plugins) {
      const seenProviders = new Set<string>();
      for (const required of plugin.requires) {
        const provider = providerByService.get(required.key);
        if (provider === name) {
          const details = `plugin "${name}" requires service "${required.key}" that it provides itself`;
          return Effect.fail(
            new PluginDependencyError({
              reason: "cycle",
              plugin: name,
              details,
              message: `[plugins] ${details}`,
            }),
          );
        }
        if (provider !== undefined) {
          if (!seenProviders.has(provider)) {
            seenProviders.add(provider);
            dependentsByPlugin.get(provider)!.add(name);
            inDegree.set(name, (inDegree.get(name) ?? 0) + 1);
          }
          continue;
        }
        if (Option.isSome(Context.getOption(baseContext, required))) {
          continue;
        }
        const details = `plugin "${name}" requires service "${required.key}", which no plugin or host service provides`;
        return Effect.fail(
          new PluginDependencyError({
            reason: "missing-service",
            plugin: name,
            details,
            message: `[plugins] ${details}`,
          }),
        );
      }
    }

    const queue: string[] = [];
    for (const [name, degree] of inDegree) {
      if (degree === 0) queue.push(name);
    }

    const order: string[] = [];
    while (queue.length > 0) {
      const current = queue.shift()!;
      order.push(current);
      for (const dependent of dependentsByPlugin.get(current) ?? []) {
        const nextDegree = (inDegree.get(dependent) ?? 1) - 1;
        inDegree.set(dependent, nextDegree);
        if (nextDegree === 0) queue.push(dependent);
      }
    }

    if (order.length < plugins.size) {
      const involved = [...plugins.keys()].filter((name) => !order.includes(name));
      const details = `dependency cycle involving plugins: ${involved.join(", ")}`;
      return Effect.fail(
        new PluginDependencyError({
          reason: "cycle",
          plugin: involved[0] ?? "",
          details,
          message: `[plugins] ${details}`,
        }),
      );
    }

    return Effect.succeed({ order, dependentsByPlugin });
  });
}

function collectTransitiveDependents(
  root: string,
  dependentsByPlugin: ReadonlyMap<string, ReadonlySet<string>>,
): Set<string> {
  const affected = new Set<string>([root]);
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const dep of dependentsByPlugin.get(current) ?? []) {
      if (!affected.has(dep)) {
        affected.add(dep);
        stack.push(dep);
      }
    }
  }
  return affected;
}

interface PreparedPluginSpec {
  readonly plugin: AnyToolPlugin;
  readonly rawConfig: unknown;
  readonly decodedConfig: unknown;
  readonly configPath: string;
}

interface ActivePluginEntry extends PreparedPluginSpec {
  readonly status: "active";
  readonly scope: Scope.Closeable;
  readonly providedContext: Context.Context<never>;
}

interface FailedPluginEntry extends PreparedPluginSpec {
  readonly status: "failed";
  readonly lastError: PluginHostError;
}

type PluginEntryState = ActivePluginEntry | FailedPluginEntry;

/**
 * Closes every scope in reverse order without stopping on individual finalizer failures,
 * combining all failure causes so every scope is released before propagating.
 */
const closeScopesReverse = Effect.fnUntraced(function* (
  scopes: readonly Scope.Closeable[],
): Effect.fn.Return<void> {
  let combinedCause: Cause.Cause<never> | undefined;
  for (let i = scopes.length - 1; i >= 0; i--) {
    const exit = yield* Effect.exit(Scope.close(scopes[i]!, Exit.void));
    if (Exit.isFailure(exit)) {
      combinedCause =
        combinedCause === undefined ? exit.cause : Cause.combine(combinedCause, exit.cause);
    }
  }
  if (combinedCause !== undefined) {
    return yield* Effect.failCause(combinedCause);
  }
});

const buildPluginInScope = Effect.fnUntraced(function* (
  item: PreparedPluginSpec,
  scope: Scope.Closeable,
  baseContext: Context.Context<never>,
  availableContext: Context.Context<never>,
): Effect.fn.Return<Context.Context<never>, PluginHostError> {
  const { plugin, decodedConfig, configPath } = item;
  const layer = yield* Effect.try({
    try: () => plugin.layer(decodedConfig),
    catch: (cause) =>
      new PluginLoadError({
        plugin: plugin.name,
        configPath,
        cause,
        message: `[plugins] "${plugin.name}" failed to construct layer: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });

  // Expose only host base services + services explicitly declared in `plugin.requires`.
  const inputEntries = new Map(baseContext.mapUnsafe);
  for (const required of plugin.requires) {
    const value = Context.getOption(availableContext, required);
    if (Option.isSome(value)) {
      inputEntries.set(required.key, value.value);
    }
  }
  const pluginInputContext = Context.makeUnsafe(inputEntries);

  const built = yield* Layer.buildWithScope(layer, scope).pipe(
    Effect.setContext(pluginInputContext as Context.Context<unknown>),
    Effect.catchCause((cause) => {
      if (Cause.hasInterruptsOnly(cause)) {
        return Effect.failCause(cause as Cause.Cause<never>);
      }
      const squashed = Cause.squash(cause);
      return Effect.fail(
        new PluginLoadError({
          plugin: plugin.name,
          configPath,
          cause: squashed,
          message: `[plugins] "${plugin.name}" failed to start: ${squashed instanceof Error ? squashed.message : String(squashed)}`,
        }),
      );
    }),
  );

  const declaredKeys = new Set<string>();
  const declaredValues = new Map<string, unknown>();
  for (const service of plugin.provides) {
    declaredKeys.add(service.key);
    const value = Context.getOption(built, service);
    if (Option.isNone(value)) {
      const details = `plugin "${plugin.name}" declared provides "${service.key}" but its layer did not provide it`;
      return yield* new PluginDependencyError({
        reason: "unprovided-service",
        plugin: plugin.name,
        details,
        message: `[plugins] ${details}`,
      });
    }
    declaredValues.set(service.key, value.value);
  }

  const undeclared: string[] = [];
  for (const key of built.mapUnsafe.keys()) {
    if (key === Layer.CurrentMemoMap.key) continue;
    if (!declaredKeys.has(key)) {
      undeclared.push(key);
    }
  }
  if (undeclared.length > 0) {
    const details = `plugin "${plugin.name}" layer provided undeclared service(s): ${undeclared.join(", ")}`;
    return yield* new PluginDependencyError({
      reason: "undeclared-service",
      plugin: plugin.name,
      details,
      message: `[plugins] ${details}`,
    });
  }

  return Context.makeUnsafe(declaredValues);
});

/**
 * Starts a topologically ordered batch of plugins transactionally.
 * Any failure, defect, or external interruption closes every scope created in the batch
 * in reverse order before the error/interruption leaves `startBatch`.
 */
const startBatch = Effect.fnUntraced(function* (
  specsInOrder: readonly PreparedPluginSpec[],
  baseContext: Context.Context<never>,
  initialAvailableContext: Context.Context<never>,
): Effect.fn.Return<readonly ActivePluginEntry[], PluginHostError> {
  const pendingScopes: Scope.Closeable[] = [];
  const started: ActivePluginEntry[] = [];

  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      let runningContext = initialAvailableContext;
      for (const item of specsInOrder) {
        const scope = yield* Scope.make();
        pendingScopes.push(scope);
        const providedContext = yield* restore(
          buildPluginInScope(item, scope, baseContext, runningContext),
        );
        const entry: ActivePluginEntry = {
          status: "active",
          plugin: item.plugin,
          rawConfig: item.rawConfig,
          decodedConfig: item.decodedConfig,
          configPath: item.configPath,
          scope,
          providedContext,
        };
        started.push(entry);
        runningContext = Context.merge(runningContext, providedContext);
      }
      return started;
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isSuccess(exit) ? Effect.void : closeScopesReverse(pendingScopes),
      ),
    ),
  );
});

function extractHostError(cause: Cause.Cause<PluginHostError>, plugin: string, configPath: string) {
  const typed = Cause.findErrorOption(cause);
  if (Option.isSome(typed)) return typed.value;
  const squashed = Cause.squash(cause);
  return new PluginLoadError({
    plugin,
    configPath,
    cause: squashed,
    message: `[plugins] "${plugin}" failed: ${squashed instanceof Error ? squashed.message : String(squashed)}`,
  });
}

function toPreparedSpec(entry: PluginEntryState): PreparedPluginSpec {
  return {
    plugin: entry.plugin,
    rawConfig: entry.rawConfig,
    decodedConfig: entry.decodedConfig,
    configPath: entry.configPath,
  };
}

/**
 * Effect-native plugin host that manages plugin lifecycles via per-plugin `Scope`s.
 * Resolves `requires`/`provides` topologically and cascades reloads in reverse/forward topological order.
 */
export class PluginHost extends Context.Service<PluginHost, PluginHostService>()(
  "@takten/tools-host/PluginHost",
) {
  static readonly layer = Layer.effect(
    PluginHost,
    Effect.gen(function* () {
      const baseContext = yield* Effect.context<never>();
      const semaphore = yield* Semaphore.make(1);
      const entries = new Map<string, PluginEntryState>();
      let activeOrder: readonly string[] = [];
      let graphOrder: readonly string[] = [];
      let graphDependents: ReadonlyMap<string, ReadonlySet<string>> = new Map();

      const buildActiveContextExcluding = (
        excluded?: ReadonlySet<string>,
      ): Context.Context<never> => {
        let combined = baseContext;
        for (const name of activeOrder) {
          if (excluded?.has(name)) continue;
          const entry = entries.get(name);
          if (entry?.status === "active") {
            combined = Context.merge(combined, entry.providedContext);
          }
        }
        return combined;
      };

      const refreshGraph = Effect.fnUntraced(function* () {
        const allPlugins = new Map<string, AnyToolPlugin>();
        for (const [name, entry] of entries) allPlugins.set(name, entry.plugin);
        const resolved = yield* resolveGraph(allPlugins, baseContext).pipe(
          Effect.catch(() =>
            Effect.succeed<ResolvedGraph>({
              order: [...entries.keys()],
              dependentsByPlugin: new Map(),
            }),
          ),
        );
        graphOrder = resolved.order;
        graphDependents = resolved.dependentsByPlugin;
        activeOrder = resolved.order.filter((name) => entries.get(name)?.status === "active");
      });

      yield* Effect.addFinalizer(() =>
        semaphore.withPermits(1)(
          Effect.gen(function* () {
            const scopesToClose: Scope.Closeable[] = [];
            for (const name of activeOrder) {
              const entry = entries.get(name);
              if (entry?.status === "active") scopesToClose.push(entry.scope);
            }
            entries.clear();
            activeOrder = [];
            graphOrder = [];
            graphDependents = new Map();
            yield* closeScopesReverse(scopesToClose);
          }),
        ),
      );

      const loadAll = Effect.fn("PluginHost.loadAll")(function* (
        specs: readonly PluginSpec[],
      ): Effect.fn.Return<void, PluginHostError> {
        yield* semaphore.withPermits(1)(
          Effect.gen(function* () {
            if (specs.length === 0) return;

            const candidatePlugins = new Map<string, AnyToolPlugin>();
            for (const [name, entry] of entries) candidatePlugins.set(name, entry.plugin);

            const staged = new Map<string, PreparedPluginSpec>();
            for (const spec of specs) {
              const { name } = spec.plugin;
              if (candidatePlugins.has(name)) {
                const details = `plugin "${name}" is already loaded or duplicated in load batch`;
                return yield* new PluginDependencyError({
                  reason: "duplicate-plugin",
                  plugin: name,
                  details,
                  message: `[plugins] ${details}`,
                });
              }
              const configPath = spec.configPath ?? DEFAULT_CONFIG_PATH;
              const decodedConfig = yield* decodePluginConfig(spec.plugin, spec.config, configPath);
              candidatePlugins.set(name, spec.plugin);
              staged.set(name, {
                plugin: spec.plugin,
                rawConfig: spec.config,
                decodedConfig,
                configPath,
              });
            }

            const nextGraph = yield* resolveGraph(candidatePlugins, baseContext);

            // Reject if any new plugin depends on an existing plugin currently in a failed state.
            for (const [name, item] of staged) {
              for (const req of item.plugin.requires) {
                for (const [existingName, existingEntry] of entries) {
                  if (
                    existingEntry.status === "failed" &&
                    existingEntry.plugin.provides.some((svc) => svc.key === req.key)
                  ) {
                    const details = `plugin "${name}" requires service "${req.key}" from failed plugin "${existingName}"`;
                    return yield* new PluginDependencyError({
                      reason: "missing-service",
                      plugin: name,
                      details,
                      message: `[plugins] ${details}`,
                    });
                  }
                }
              }
            }

            const batchInOrder = nextGraph.order
              .filter((name) => staged.has(name))
              .map((name) => staged.get(name)!);

            // Start the entire batch off-state; only publish into `entries`/`activeOrder` on full success.
            const started = yield* startBatch(
              batchInOrder,
              baseContext,
              buildActiveContextExcluding(),
            );
            for (const entry of started) {
              entries.set(entry.plugin.name, entry);
            }
            graphOrder = nextGraph.order;
            graphDependents = nextGraph.dependentsByPlugin;
            activeOrder = nextGraph.order.filter((name) => entries.get(name)?.status === "active");
          }),
        );
      });

      const load = Effect.fn("PluginHost.load")(function* (
        spec: PluginSpec,
      ): Effect.fn.Return<void, PluginHostError> {
        yield* loadAll([spec]);
      });

      const reload = Effect.fn("PluginHost.reload")(function* (
        name: string,
        update?: PluginReloadUpdate,
      ): Effect.fn.Return<void, PluginHostError> {
        yield* semaphore.withPermits(1)(
          Effect.gen(function* () {
            const existing = entries.get(name);
            if (existing === undefined) {
              const details = `plugin "${name}" is not loaded`;
              return yield* new PluginDependencyError({
                reason: "not-loaded",
                plugin: name,
                details,
                message: `[plugins] ${details}`,
              });
            }

            const nextPlugin = update?.plugin ?? existing.plugin;
            if (nextPlugin.name !== name) {
              const details = `cannot reload plugin "${name}" with mismatched plugin name "${nextPlugin.name}"`;
              return yield* new PluginDependencyError({
                reason: "name-mismatch",
                plugin: name,
                details,
                message: `[plugins] ${details}`,
              });
            }

            const nextRawConfig =
              update !== undefined && "config" in update ? update.config : existing.rawConfig;
            const nextConfigPath = update?.configPath ?? existing.configPath;

            // Validate config and full dependency graph BEFORE closing any running scopes.
            const nextDecodedConfig = yield* decodePluginConfig(
              nextPlugin,
              nextRawConfig,
              nextConfigPath,
            );

            const candidatePlugins = new Map<string, AnyToolPlugin>();
            for (const [key, entry] of entries) {
              candidatePlugins.set(key, key === name ? nextPlugin : entry.plugin);
            }
            const nextGraph = yield* resolveGraph(candidatePlugins, baseContext);

            const affected = collectTransitiveDependents(name, graphDependents);
            for (const dep of collectTransitiveDependents(name, nextGraph.dependentsByPlugin)) {
              affected.add(dep);
            }

            // Snapshot last valid definitions & configs before tearing down active instances.
            const previousOrder = graphOrder;
            const previousDependents = graphDependents;
            const previousSnapshots = new Map<string, PreparedPluginSpec>();
            const previousActiveNames: string[] = [];
            const scopesToClose: Scope.Closeable[] = [];

            for (const pluginName of previousOrder) {
              if (!affected.has(pluginName)) continue;
              const entry = entries.get(pluginName)!;
              previousSnapshots.set(pluginName, toPreparedSpec(entry));
              if (entry.status === "active") {
                previousActiveNames.push(pluginName);
                scopesToClose.push(entry.scope);
              }
            }

            const newSpecsByName = new Map<string, PreparedPluginSpec>();
            for (const targetName of affected) {
              if (targetName === name) {
                newSpecsByName.set(name, {
                  plugin: nextPlugin,
                  rawConfig: nextRawConfig,
                  decodedConfig: nextDecodedConfig,
                  configPath: nextConfigPath,
                });
              } else {
                newSpecsByName.set(targetName, previousSnapshots.get(targetName)!);
              }
            }

            const unaffectedContext = buildActiveContextExcluding(affected);
            const newBatchOrder = nextGraph.order
              .filter((pluginName) => affected.has(pluginName))
              .map((pluginName) => newSpecsByName.get(pluginName)!);

            // Transition affected plugins out of active before closing scopes so host state stays accurate even on teardown defects.
            const markAffectedFailed = (error: PluginHostError) => {
              for (const [pluginName, snapshot] of previousSnapshots) {
                entries.set(pluginName, {
                  ...snapshot,
                  status: "failed",
                  lastError: error,
                });
              }
              activeOrder = graphOrder.filter((n) => entries.get(n)?.status === "active");
            };

            yield* Effect.uninterruptibleMask((restore) =>
              Effect.gen(function* () {
                activeOrder = activeOrder.filter((pluginName) => !affected.has(pluginName));
                const closeExit = yield* Effect.exit(closeScopesReverse(scopesToClose));
                if (Exit.isFailure(closeExit)) {
                  const teardownError = extractHostError(
                    closeExit.cause as Cause.Cause<PluginHostError>,
                    name,
                    nextConfigPath,
                  );
                  markAffectedFailed(teardownError);
                  yield* refreshGraph();
                  return yield* Effect.failCause(closeExit.cause);
                }

                const newExit = yield* Effect.exit(
                  restore(startBatch(newBatchOrder, baseContext, unaffectedContext)),
                );
                if (Exit.isSuccess(newExit)) {
                  for (const entry of newExit.value) {
                    entries.set(entry.plugin.name, entry);
                  }
                  graphOrder = nextGraph.order;
                  graphDependents = nextGraph.dependentsByPlugin;
                  activeOrder = nextGraph.order.filter(
                    (pluginName) => entries.get(pluginName)?.status === "active",
                  );
                  return;
                }

                // New chain failed: attempt interruptible rollback of the previous working chain (unless interrupted).
                const reloadError = extractHostError(newExit.cause, name, nextConfigPath);
                if (!Cause.hasInterruptsOnly(newExit.cause) && previousActiveNames.length > 0) {
                  const previousSpecsInOrder = previousActiveNames.map((pluginName) =>
                    previousSnapshots.get(pluginName)!,
                  );
                  const restoreExit = yield* Effect.exit(
                    restore(startBatch(previousSpecsInOrder, baseContext, unaffectedContext)),
                  );
                  if (Exit.isSuccess(restoreExit)) {
                    for (const restored of restoreExit.value) {
                      entries.set(restored.plugin.name, restored);
                    }
                    graphOrder = previousOrder;
                    graphDependents = previousDependents;
                    activeOrder = previousOrder.filter(
                      (pluginName) => entries.get(pluginName)?.status === "active",
                    );
                    return yield* Effect.failCause(newExit.cause);
                  }
                  if (Cause.hasInterruptsOnly(restoreExit.cause)) {
                    markAffectedFailed(reloadError);
                    yield* refreshGraph();
                    return yield* Effect.failCause(restoreExit.cause);
                  }
                }

                // Rollback failed or interrupted: keep last valid definitions in explicit failed state for retry.
                markAffectedFailed(reloadError);
                yield* refreshGraph();
                return yield* Effect.failCause(newExit.cause);
              }),
            );
          }),
        );
      });

      const unload = Effect.fn("PluginHost.unload")(function* (
        name: string,
      ): Effect.fn.Return<void, PluginHostError> {
        yield* semaphore.withPermits(1)(
          Effect.gen(function* () {
            if (!entries.has(name)) {
              const details = `plugin "${name}" is not loaded`;
              return yield* new PluginDependencyError({
                reason: "not-loaded",
                plugin: name,
                details,
                message: `[plugins] ${details}`,
              });
            }
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const affected = collectTransitiveDependents(name, graphDependents);
                const scopesToClose: Scope.Closeable[] = [];
                for (const pluginName of graphOrder) {
                  if (!affected.has(pluginName)) continue;
                  const entry = entries.get(pluginName);
                  if (entry?.status === "active") scopesToClose.push(entry.scope);
                  entries.delete(pluginName);
                }
                yield* refreshGraph();
                yield* closeScopesReverse(scopesToClose);
              }),
            );
          }),
        );
      });

      const getService = <I, S>(service: Context.Key<I, S>): Effect.Effect<Option.Option<S>> =>
        Effect.sync(() => {
          for (let i = activeOrder.length - 1; i >= 0; i--) {
            const entry = entries.get(activeOrder[i]!);
            if (entry?.status !== "active") continue;
            const found = Context.getOption(entry.providedContext, service);
            if (Option.isSome(found)) return found;
          }
          return Context.getOption(baseContext, service);
        });

      const loaded = (): Effect.Effect<readonly string[]> => Effect.sync(() => [...activeOrder]);

      const pluginSchemas = (): Effect.Effect<readonly LoadedPluginSchemaEntry[]> =>
        Effect.sync(() => {
          const out: LoadedPluginSchemaEntry[] = [];
          for (const name of activeOrder) {
            const entry = entries.get(name);
            if (entry?.status === "active") {
              out.push({ name: entry.plugin.name, Config: entry.plugin.Config });
            }
          }
          return out;
        });

      const failed = (): Effect.Effect<readonly FailedPluginInfo[]> =>
        Effect.sync(() => {
          const out: FailedPluginInfo[] = [];
          for (const [name, entry] of entries) {
            if (entry.status === "failed") {
              out.push({ name, error: entry.lastError });
            }
          }
          return out;
        });

      return PluginHost.of({
        load,
        loadAll,
        reload,
        unload,
        getService,
        loaded,
        pluginSchemas,
        failed,
      });
    }),
  );
}
