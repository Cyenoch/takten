import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  loadAuthoring,
  runHeadless,
  takeScreenshot,
  withOneAuthoringEffect,
  type LoadedAuthoring,
} from "@takten/build";
import { emptyInput } from "@takten/commands";
import { logger } from "@takten/log";
import { explainTiles, generateTiles, wfcExplainInput } from "@takten/procgen/authoring";
import { findSession, type SessionAddress, type SessionCatalog } from "@takten/session";
import { openWebSocket, SessionClient, SOCKET_PATH } from "@takten/session/client";
import { loopbackOrigin } from "@takten/session/loopback";
import { watchFolder, type Project, type ToolHost } from "@takten/tools-host";
import { Effect, Fiber, Queue, Schema, Semaphore, Stream } from "effect";

import { answerText, hashText } from "../answer";
import { checkProject } from "../checkProject";
import { auditRender } from "../renderAudit";
import {
  formatRowsCsv,
  loadSpatialContext,
  queryCameraVisibleEntities,
  queryPhysicsOverlaps,
  querySceneBounds,
  queryUiLayoutTree,
} from "../spatial";
import {
  applyEdit,
  describeEdit,
  dryRunEdit,
  editInputOf,
  editSchema,
  filesOf,
  importAgain,
  importProject,
  withSession,
} from "../editing";
import { playTools } from "./playTools";
import { defineTool, json, listed, png, text, type ListedTool, type McpTool } from "./server";

const step = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }));
const seedInt = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff }));
const seed = Schema.optionalKey(seedInt);
const nonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const scene = Schema.optionalKey(
  Schema.String.annotate({ description: "Begins to play there, see run_start" }),
);
const side = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }));
const ON_DISK = "Uses the files on disk: call save first if edits are not saved yet.";

const queryLimit = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))
  .annotate({ default: 50, description: "Max items per page (1-200)" })
  .pipe(Schema.withDecodingDefaultKey(Effect.succeed(50)));
const queryCursor = Schema.optionalKey(
  Schema.String.annotate({ description: "Pagination cursor from previous response" }),
);
const queryFields = Schema.optionalKey(
  Schema.Array(Schema.String).annotate({
    description: "Projected fields (supports dot paths like bounds.width)",
  }),
);
const queryFormat = Schema.optionalKey(
  Schema.Literals(["json", "csv"]).annotate({ description: "Output format (json or csv)" }),
);
const queryRun = Schema.optionalKey(
  Schema.String.annotate({ description: "Optional handle from run_start to query live state" }),
);
const rectSchema = Schema.Struct({
  minX: Schema.Finite,
  minY: Schema.Finite,
  maxX: Schema.Finite,
  maxY: Schema.Finite,
});

const log = logger("mcp");

/** Whether the project that a session is of fills tile maps by rules: only then there is something to explain. */
const generates = ({ commands }: SessionCatalog) =>
  commands.some(({ name }) => name === generateTiles.name);

const catalogSignature = ({
  commands,
  definitions,
}: Pick<SessionCatalog, "commands" | "definitions">) => JSON.stringify({ commands, definitions });

function openObserverSocket({ url, token }: SessionAddress) {
  const origin = loopbackOrigin(url);
  const address = new URL(SOCKET_PATH, origin);
  address.protocol = "ws:";
  address.search = new URLSearchParams({ kind: "agent" }).toString();
  const headers = { Origin: origin };
  return openWebSocket(
    address,
    token,
    (href, protocols) => new WebSocket(href, { headers, protocols: [...protocols] } as never),
  );
}

const OFFLINE_DEBOUNCE_MS = 100;
const BASE_CONFIG_PATHS = [
  "takten.json",
  "takten.jsonc",
  "package.json",
  "tsconfig.json",
  "src/authoring.ts",
] as const;
const IGNORED_OFFLINE_PREFIXES = [".takten/", ".git/", "node_modules/", "dist/"] as const;
const IGNORED_OFFLINE_EXACT = new Set([".takten", ".git", "node_modules", "dist"]);

const isSessionRecordChange = (paths: ReadonlySet<string>) =>
  paths.has("") || paths.has(".takten") || paths.has(".takten/session.json");

function isIgnoredOfflinePath(path: string): boolean {
  if (IGNORED_OFFLINE_EXACT.has(path)) return true;
  if (IGNORED_OFFLINE_PREFIXES.some((prefix) => path.startsWith(prefix))) return true;
  const base = path.slice(path.lastIndexOf("/") + 1);
  return base.startsWith(".") || base.endsWith(".lock") || base.endsWith(".log");
}

function toProjectRelativePath(realRoot: string, absolutePath: string): string | null {
  let target = absolutePath;
  try {
    target = realpathSync(absolutePath);
  } catch {
    // Keep lexical path for files that do not exist yet.
  }
  const rel = relative(realRoot, target).replaceAll("\\", "/");
  if (rel === "" || rel.startsWith("../") || rel === "..") return null;
  return rel;
}

function collectTrackedInputPaths(project: Project, authoring?: LoadedAuthoring): Set<string> {
  const realRoot = realpathSync(project.root);
  const tracked = new Set<string>(BASE_CONFIG_PATHS);
  const tablesSchema = project.config.tables?.schema ?? "src/tables.ts";
  const relTables = toProjectRelativePath(realRoot, resolve(realRoot, tablesSchema));
  if (relTables !== null) tracked.add(relTables);
  for (const entry of project.config.plugins) {
    const use = typeof entry === "string" ? entry : entry.use;
    if (/^\.\.?\//.test(use)) {
      const relPlugin = toProjectRelativePath(realRoot, resolve(realRoot, use));
      if (relPlugin !== null) tracked.add(relPlugin);
    }
  }
  if (authoring) {
    for (const source of authoring.sources) {
      const rel = toProjectRelativePath(realRoot, source);
      if (rel !== null && !isIgnoredOfflinePath(rel)) tracked.add(rel);
    }
  }
  return tracked;
}

function snapshotInputFiles(realRoot: string, paths: ReadonlySet<string>): Map<string, string> {
  const snapshot = new Map<string, string>();
  for (const rel of paths) {
    try {
      const st = statSync(join(realRoot, rel));
      snapshot.set(rel, `${st.mtimeMs}:${st.size}`);
    } catch {
      snapshot.set(rel, "missing");
    }
  }
  return snapshot;
}

function hashProjectFile(realRoot: string, relPath: string): string {
  try {
    return new Bun.CryptoHasher("sha256")
      .update(readFileSync(join(realRoot, relPath)))
      .digest("hex");
  } catch {
    return "missing";
  }
}

function snapshotsDiffer(
  previous: ReadonlyMap<string, string>,
  next: ReadonlyMap<string, string>,
): boolean {
  if (previous.size !== next.size) return true;
  for (const [path, version] of next) {
    if (previous.get(path) !== version) return true;
  }
  return false;
}

type OfflineCatalogReader = (
  isStopped: () => boolean,
  changedPaths: ReadonlySet<string> | null,
) => Promise<SessionCatalog | null> | Effect.Effect<SessionCatalog | null, unknown>;

const runOfflineReader = (
  reader: OfflineCatalogReader,
  isStopped: () => boolean,
  changedPaths: ReadonlySet<string> | null,
): Effect.Effect<SessionCatalog | null, unknown> =>
  Effect.suspend(() => {
    const res = reader(isStopped, changedPaths);
    return Effect.isEffect(res)
      ? res
      : Effect.tryPromise({ try: () => res, catch: (error) => error });
  });

/**
 * Watches both the live editor session and offline project inputs for command catalog changes, using the same catalog
 * loader as `tools/list`. Event-driven with a shutdown barrier that waits for any started sync and cancels queued ones.
 */
export function watchCatalogChanges(
  root: string,
  readOfflineCatalog: OfflineCatalogReader,
  getLastSignature: () => string | undefined,
  setLastSignature: (signature: string) => void,
): Stream.Stream<void> {
  return Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        const wake = yield* Queue.sliding<void>(1);
        let stopped = false;
        let pendingSession = false;
        let pendingDiskPaths: Set<string> | null = null;
        let offlineDebounce: ReturnType<typeof setTimeout> | undefined;
        let active: {
          readonly url: string;
          readonly token: string;
          readonly client: SessionClient;
        } | null = null;

        const disposeActive = () => {
          if (active === null) return;
          active.client.dispose();
          active = null;
        };

        const reportCatalog = (catalog: SessionCatalog) => {
          const signature = catalogSignature(catalog);
          const previous = getLastSignature();
          setLastSignature(signature);
          if (previous !== undefined && previous !== signature) {
            Queue.offerUnsafe(queue, undefined);
          }
        };

        const scheduleSync = (reason: "session" | "disk") => {
          if (stopped) return;
          if (reason === "session") pendingSession = true;
          Queue.offerUnsafe(wake, undefined);
        };

        const attach = (address: SessionAddress) => {
          const client = new SessionClient(openObserverSocket(address));
          let lastCatalog: SessionCatalog | null = null;
          active = { url: address.url, token: address.token, client };
          client.subscribe(() => {
            if (stopped || active?.client !== client) return;
            const { connection, catalog } = client.state;
            if (connection === "refused") {
              disposeActive();
              scheduleSync("session");
              return;
            }
            if (connection === "lost") {
              scheduleSync("session");
              return;
            }
            if (connection !== "open" || catalog === lastCatalog) return;
            lastCatalog = catalog;
            reportCatalog(catalog);
          });
        };

        const runOneBatch = Effect.gen(function* () {
          while (!stopped && (pendingSession || pendingDiskPaths !== null)) {
            const diskBatch = pendingDiskPaths;
            pendingSession = false;
            pendingDiskPaths = null;

            const address = yield* Effect.tryPromise({
              try: () => findSession(root),
              catch: (error) => error,
            }).pipe(
              Effect.catch((error) => {
                log.warn("could not check live editor session for tool changes: {error}", {
                  error: error instanceof Error ? error.message : String(error),
                });
                return Effect.succeed<SessionAddress | null | "error">("error");
              }),
            );
            if (address === "error") continue;
            if (stopped) return;

            if (address !== null) {
              if (
                active !== null &&
                active.url === address.url &&
                active.token === address.token &&
                active.client.state.connection !== "refused"
              ) {
                continue;
              }
              disposeActive();
              attach(address);
              continue;
            }

            const wasOnline = active !== null;
            disposeActive();
            if (!wasOnline && diskBatch === null) continue;

            // On online->offline transition (`wasOnline`), pass `null` to inspect the full offline catalog once.
            yield* Effect.uninterruptible(
              runOfflineReader(
                readOfflineCatalog,
                () => stopped,
                wasOnline ? null : diskBatch,
              ).pipe(
                Effect.tap((catalog) =>
                  Effect.sync(() => {
                    if (catalog !== null && !stopped && active === null) reportCatalog(catalog);
                  }),
                ),
                Effect.catch((error) => {
                  log.warn("could not refresh offline tool catalog: {error}", {
                    error: error instanceof Error ? error.message : String(error),
                  });
                  return Effect.void;
                }),
              ),
            );
          }
        });

        const syncFiber = yield* Effect.forever(
          Effect.gen(function* () {
            yield* Queue.take(wake);
            if (stopped) return;
            yield* runOneBatch;
          }),
        ).pipe(Effect.forkScoped);

        const queuedDiskPaths = new Set<string>();
        const scheduleOfflineDiskCheck = (paths: ReadonlySet<string>) => {
          if (stopped) return;
          let added = false;
          for (const path of paths) {
            if (path === "" || !isIgnoredOfflinePath(path)) {
              queuedDiskPaths.add(path);
              added = true;
            }
          }
          if (!added) return;
          clearTimeout(offlineDebounce);
          offlineDebounce = setTimeout(() => {
            offlineDebounce = undefined;
            if (stopped || active !== null) {
              queuedDiskPaths.clear();
              return;
            }
            if (queuedDiskPaths.size === 0) return;
            pendingDiskPaths ??= new Set();
            for (const path of queuedDiskPaths) pendingDiskPaths.add(path);
            queuedDiskPaths.clear();
            scheduleSync("disk");
          }, OFFLINE_DEBOUNCE_MS);
        };

        const stopWatch = watchFolder(
          root,
          (paths) => {
            if (isSessionRecordChange(paths)) scheduleSync("session");
            scheduleOfflineDiskCheck(paths);
          },
          { includeDirs: [".takten"] },
        );
        scheduleSync("session");

        return {
          stop: Effect.gen(function* () {
            stopped = true;
            clearTimeout(offlineDebounce);
            queuedDiskPaths.clear();
            stopWatch();
            disposeActive();
            // Interrupt idle waiting while waiting for any uninterruptible in-flight refresh to finish.
            yield* Fiber.interrupt(syncFiber);
          }),
        };
      }),
      ({ stop }) => stop,
    ),
  );
}

const explainTool = (host: ToolHost): McpTool =>
  defineTool(
    "explain_tiles",
    "Says why a cell of a tile map has its tile, or why a region cannot be filled, by the rules of a *.wfc.json file. Includes unsaved changes, and changes nothing.",
    wfcExplainInput,
    (input) =>
      withSession(host, async ({ client }) => {
        if (!generates(client.state.catalog)) {
          throw new Error(`[explain_tiles] the project has no command ${generateTiles.name}`);
        }
        return text(explainTiles(client.state.data, client.state.assetsFolder, input));
      }),
  );

export interface ProjectTools {
  /** All that can be called. */
  readonly tools: readonly McpTool[];
  /**
   * Those that agents are told now, with the commands of an edit. Both depend on the commands of the session that
   * would run an edit at this time: the one of the open editor, or one of the code on disk.
   */
  list(): Effect.Effect<readonly ListedTool[], unknown>;
  /** Emits whenever the live editor session reloads or swaps to a different command catalog. */
  readonly changes: Stream.Stream<void>;
  /** Ends what agents left open. */
  close(): Effect.Effect<void, unknown>;
}

/** What agents can do with the open project. */
export function projectTools(host: ToolHost): Effect.Effect<ProjectTools, unknown> {
  return Effect.gen(function* () {
    const initialProject = yield* host.project.current;
    const isLive = (): Effect.Effect<boolean, unknown> =>
      Effect.gen(function* () {
        const current = yield* host.project.current;
        const found = yield* Effect.tryPromise({
          try: () => findSession(current.root),
          catch: (error) => error,
        });
        return Boolean(found);
      });

    let refused: readonly unknown[] = (yield* isLive()) ? [] : yield* importProject(host);

    // The server outlives many changes of `takten.json` and of plugins.
    const refresh: Effect.Effect<void, unknown> = Effect.gen(function* () {
      yield* host.project.refresh(new Set([""]));
      refused = yield* importProject(host);
    });
    const refreshIfOffline: Effect.Effect<void, unknown> = Effect.gen(function* () {
      if (!(yield* isLive())) yield* refresh;
    });

    const play = playTools(host);
    const explain = explainTool(host);
    const edit = defineTool(
      "edit",
      "Changes scenes, prefabs, tables and other files: all commands together are one undo step. Supports dryRun preview and idempotencyKey deduplication. Saves, unless the project is open in the editor. asset.rename moves the files in any case. Edit through this tool rather than generated .takten/documents.ts.",
      editSchema,
      (payload) =>
        Effect.gen(function* () {
          if (payload.dryRun) {
            const preview = yield* dryRunEdit(host, payload);
            const next_actions = preview.replay
              ? [{ command: "check", description: "Verify project health" }]
              : [
                  {
                    command: "edit",
                    description: "Apply the previewed commands without dryRun",
                  },
                  {
                    command: "scene.bounds",
                    description: "Inspect entity bounds after applying",
                  },
                ];
            return json({ ...preview, next_actions });
          }
          const result = yield* applyEdit(host, payload);
          if (result.replay) {
            return json(result);
          }
          const done = describeEdit(result);
          return text(refused.length === 0 ? done : `${done}\n${yield* importAgain(host)}`);
        }),
    );
    const listFiles = defineTool(
      "list",
      "Lists the scenes, prefabs, tables and other files that can be edited, the assets, and which files have unsaved or conflicting changes. Use list, read and components instead of reading generated .takten/scene.schema.json or .takten/documents.ts.",
      emptyInput,
      () =>
        withSession(host, async ({ client, live }) => {
          const { assets, startScene, status } = client.state;
          return json({
            startScene,
            files: [...filesOf(client).keys()].sort(),
            assets,
            openInEditor: live,
            unsaved: status.unsaved,
            conflicts: status.conflicts,
          });
        }),
    );
    const read = defineTool(
      "read",
      "Returns one of the files that can be edited, with its unsaved changes. Returns standard CSV (LF line endings) for managed .csv tables and JSON for scenes, prefabs and other files (in scenes, fields that have their default value are left out). Do not read generated .takten/documents.ts directly.",
      Schema.Struct({
        file: Schema.String.annotate({
          description: "As in list, e.g. scenes/main.scene or tables/weapons.csv",
        }),
      }),
      ({ file }) =>
        withSession(host, async ({ client }) => {
          const result = await client.read(file);
          return result.format === "csv" ? text(result.text) : json(result.content);
        }),
    );
    const components = defineTool(
      "components",
      "Describes the components that scenes may use, with the type and default of each field, and the presets. Use this instead of reading generated .takten/scene.schema.json.",
      Schema.Struct({
        names: Schema.optionalKey(
          Schema.Array(Schema.String).annotate({ description: "Only these; all if left out" }),
        ),
      }),
      ({ names }) =>
        withSession(host, async ({ client }) => {
          const { components, presets } = client.state.catalog;
          const asked = Object.entries(components).filter(
            ([name]) => names?.includes(name) ?? true,
          );
          return json({ components: Object.fromEntries(asked), presets });
        }),
    );
    const save = defineTool(
      "save",
      "Writes all unsaved documents, including the edits of people who have the project open.",
      emptyInput,
      () =>
        withSession(host, async ({ client }) => {
          const { unsaved } = client.state.status;
          await client.request({ type: "save" });
          return text(unsaved.length === 0 ? "nothing to save" : `saved: ${unsaved.join(", ")}`);
        }),
    );
    const tools: readonly McpTool[] = [
      ...play.tools,
      explain,
      listFiles,
      read,
      components,
      edit,
      save,
      defineTool(
        "scene.bounds",
        "Returns world bounds, layers, and coordinates for entities in a scene (or live run), with deterministic pagination and field projection.",
        Schema.Struct({
          scene,
          run: queryRun,
          ids: Schema.optionalKey(Schema.Array(Schema.String)),
          layer: Schema.optionalKey(Schema.String),
          components: Schema.optionalKey(Schema.Array(Schema.String)),
          within: Schema.optionalKey(rectSchema),
          limit: queryLimit,
          cursor: queryCursor,
          fields: queryFields,
          format: queryFormat,
        }),
        ({ run: runName, format, ...query }) =>
          Effect.gen(function* () {
            const activeRun = runName !== undefined ? yield* play.getRun(runName) : undefined;
            const ctx = yield* loadSpatialContext(host, { scene: query.scene, run: activeRun });
            const result = querySceneBounds(ctx, query);
            return format === "csv" ? text(formatRowsCsv(result.entities)) : json(result);
          }),
      ),
      defineTool(
        "camera.visible_entities",
        "Filters entities visible to the specified or active Camera2D (respecting layerMask and visible flag) and returns viewport-normalized positions.",
        Schema.Struct({
          scene,
          run: queryRun,
          camera: Schema.optionalKey(Schema.String),
          viewportWidth: Schema.optionalKey(side),
          viewportHeight: Schema.optionalKey(side),
          includeInvisible: Schema.optionalKey(Schema.Boolean),
          limit: queryLimit,
          cursor: queryCursor,
          fields: queryFields,
          format: queryFormat,
        }),
        ({ run: runName, format, ...query }) =>
          Effect.gen(function* () {
            const activeRun = runName !== undefined ? yield* play.getRun(runName) : undefined;
            const ctx = yield* loadSpatialContext(host, { scene: query.scene, run: activeRun });
            const result = queryCameraVisibleEntities(ctx, query);
            return format === "csv" ? text(formatRowsCsv(result.entities)) : json(result);
          }),
      ),
      defineTool(
        "ui.layout_tree",
        "Outputs the retained @takten/ui runtime tree when a live run has UiApi, or falls back to declarative UI-layer scene entities (with depth, parent/children, and rects).",
        Schema.Struct({
          scene,
          run: queryRun,
          root: Schema.optionalKey(Schema.String),
          layer: Schema.optionalKey(Schema.String),
          includeAll: Schema.optionalKey(Schema.Boolean),
          maxDepth: Schema.optionalKey(
            Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).annotate({
              description: "Maximum traversal depth from root (0 returns only the root node)",
            }),
          ),
          limit: queryLimit,
          cursor: queryCursor,
          fields: queryFields,
          format: queryFormat,
        }),
        ({ run: runName, format, ...query }) =>
          Effect.gen(function* () {
            const activeRun = runName !== undefined ? yield* play.getRun(runName) : undefined;
            const ctx = yield* loadSpatialContext(host, {
              scene: query.scene,
              run: activeRun,
              includeUiTree: true,
            });
            const result = queryUiLayoutTree(ctx, query);
            return format === "csv" ? text(formatRowsCsv(result.nodes)) : json(result);
          }),
      ),
      defineTool(
        "physics.overlaps",
        "Queries overlapping Collider2D shapes (or world bounds) in a scene or live run, respecting layer/mask bitmasks unless disabled.",
        Schema.Struct({
          scene,
          run: queryRun,
          entity: Schema.optionalKey(Schema.String),
          region: Schema.optionalKey(rectSchema),
          mode: Schema.optionalKey(Schema.Literals(["colliders", "bounds"])),
          respectMasks: Schema.optionalKey(Schema.Boolean),
          includeSensors: Schema.optionalKey(Schema.Boolean),
          limit: queryLimit,
          cursor: queryCursor,
          fields: queryFields,
          format: queryFormat,
        }),
        ({ run: runName, format, ...query }) =>
          Effect.gen(function* () {
            const activeRun = runName !== undefined ? yield* play.getRun(runName) : undefined;
            const ctx = yield* loadSpatialContext(host, { scene: query.scene, run: activeRun });
            const result = queryPhysicsOverlaps(ctx, query);
            return format === "csv" ? text(formatRowsCsv(result.overlaps)) : json(result);
          }),
      ),
      defineTool(
        "run",
        `Simulates the game without a screen or input and returns the hash of its state. ${ON_DISK}`,
        Schema.Struct({ steps: step, seed, scene }),
        (options) =>
          Effect.map(runHeadless(host, options), ({ steps, hash }) =>
            json({ steps, hash: hashText(hash) }),
          ),
      ),
      defineTool(
        "screenshot",
        `Shows the game after some steps without input. ${ON_DISK}`,
        Schema.Struct({
          step: step
            .annotate({ default: 0 })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
          seed,
          scene,
          width: side
            .annotate({ default: 1280 })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1280))),
          height: side
            .annotate({ default: 720 })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(720))),
        }),
        (options) => Effect.map(takeScreenshot(host, options), png),
      ),
      defineTool(
        "check",
        `Says what is wrong with the project: types, scenes and other files, assets, the checks of a build for every target, package sizes, and whether recordings still play the same. ${ON_DISK}`,
        emptyInput,
        () => Effect.map(checkProject(host), (problems) => text(answerText({ problems }))),
      ),
      defineTool(
        "audit_render",
        `Runs a deterministic headless render diagnostic for a scene and evaluates optional render budgets (returns diagnostic, summary, budgets, violations, ok). ${ON_DISK}`,
        Schema.Struct({
          scene: Schema.optionalKey(
            Schema.String.annotate({
              description: "Scene file path or name (defaults to startScene in takten.json)",
            }),
          ),
          steps: step
            .annotate({
              default: 1,
              description: "Warmup simulation steps before diagnostic capture",
            })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
          seed: seedInt
            .annotate({ default: 0, description: "Deterministic RNG seed" })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
          maxDraws: Schema.optionalKey(
            nonNegativeInt.annotate({ description: "Maximum allowed draw calls" }),
          ),
          maxBatchBreaks: Schema.optionalKey(
            nonNegativeInt.annotate({ description: "Maximum allowed batch breaks" }),
          ),
          maxTargetBytes: Schema.optionalKey(
            nonNegativeInt.annotate({ description: "Maximum allowed render target bytes" }),
          ),
          maxOver16Fallbacks: Schema.optionalKey(
            nonNegativeInt.annotate({ description: "Maximum allowed >16 float shader fallbacks" }),
          ),
        }),
        ({ scene: targetScene, steps, seed: targetSeed, ...budgets }) =>
          Effect.map(
            auditRender(host, {
              scene: targetScene,
              steps,
              seed: targetSeed,
              budgets,
            }),
            json,
          ),
      ),
    ];

    // Active runs stay with the project they started with; session tools skip disk imports when a live editor is running.
    const started = new Set(play.tools.filter(({ name }) => name !== "run_start"));
    const sessionToolNames = new Set([
      explain.name,
      listFiles.name,
      read.name,
      components.name,
      edit.name,
      save.name,
      "scene.bounds",
      "camera.visible_entities",
      "ui.layout_tree",
      "physics.overlaps",
    ]);
    const sessionTools = new Set<McpTool>(tools.filter((tool) => sessionToolNames.has(tool.name)));
    const projectTurn = yield* Semaphore.make(1);
    const inProjectTurn = <A, E>(effect: Effect.Effect<A, E>): Effect.Effect<A, E> =>
      projectTurn.withPermits(1)(effect);

    let trackedInputs = collectTrackedInputPaths(initialProject);
    let lastInputSnapshot = snapshotInputFiles(realpathSync(initialProject.root), trackedInputs);
    let lastOfflineLoadFailed = false;
    const failedRetryHashes = new Map<string, string>();
    const recordOfflineInputs = (project: Project, authoring: LoadedAuthoring) => {
      trackedInputs = collectTrackedInputPaths(project, authoring);
      lastInputSnapshot = snapshotInputFiles(realpathSync(project.root), trackedInputs);
      lastOfflineLoadFailed = false;
      failedRetryHashes.clear();
    };

    const loadOfflineSessionCatalog = (): Effect.Effect<SessionCatalog, unknown> =>
      withOneAuthoringEffect(
        Effect.gen(function* () {
          const current = yield* host.project.current;
          const authoring = yield* Effect.tryPromise({
            try: () => loadAuthoring(current),
            catch: (error) => error,
          });
          recordOfflineInputs(current, authoring);
          return yield* withSession(host, async ({ client }) => client.state.catalog);
        }),
      );

    const readCatalog = (): Effect.Effect<SessionCatalog, unknown> =>
      inProjectTurn(
        Effect.gen(function* () {
          if (yield* isLive()) {
            return yield* withSession(host, async ({ client }) => client.state.catalog);
          }
          yield* refresh;
          return yield* loadOfflineSessionCatalog();
        }),
      );

    const readOfflineCatalog = (
      isStopped: () => boolean,
      changedPaths: ReadonlySet<string> | null,
    ): Effect.Effect<SessionCatalog | null, unknown> =>
      inProjectTurn(
        Effect.gen(function* () {
          if (isStopped() || (yield* isLive())) return null;
          const current = yield* host.project.current;
          const realRoot = realpathSync(current.root);
          if (changedPaths !== null) {
            const directPaths = new Set([...changedPaths].filter((path) => path !== ""));
            let hitsTracked = false;
            const untrackedCandidates = new Map<string, string>();
            for (const path of directPaths) {
              if (trackedInputs.has(path)) {
                hitsTracked = true;
              } else if (lastOfflineLoadFailed) {
                const hash = hashProjectFile(realRoot, path);
                if (failedRetryHashes.get(path) !== hash) {
                  untrackedCandidates.set(path, hash);
                }
              }
            }
            if (hitsTracked) failedRetryHashes.clear();
            const recoverFromFailedLoad = !hitsTracked && untrackedCandidates.size > 0;
            if (!hitsTracked && !recoverFromFailedLoad && changedPaths.has("")) {
              const nextSnapshot = snapshotInputFiles(realRoot, trackedInputs);
              hitsTracked = snapshotsDiffer(lastInputSnapshot, nextSnapshot);
            }
            return yield* Effect.gen(function* () {
              const pluginReloaded =
                directPaths.size > 0
                  ? yield* host.project.refresh(directPaths)
                  : hitsTracked && changedPaths.has("")
                    ? yield* host.project.refresh(changedPaths)
                    : false;
              if (!pluginReloaded && !hitsTracked && !recoverFromFailedLoad) return null;
              if (pluginReloaded) refused = yield* importProject(host);
              return yield* loadOfflineSessionCatalog();
            }).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  lastOfflineLoadFailed = true;
                  // Record the pre-load candidate hash so edits made while this load was in flight still trigger a retry.
                  for (const [path, hash] of untrackedCandidates) {
                    failedRetryHashes.set(path, hash);
                  }
                }),
              ),
            );
          }
          return yield* Effect.gen(function* () {
            yield* refresh;
            return yield* loadOfflineSessionCatalog();
          }).pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                lastOfflineLoadFailed = true;
              }),
            ),
          );
        }),
      );

    let lastSignature: string | undefined;
    const changes = watchCatalogChanges(
      initialProject.root,
      readOfflineCatalog,
      () => lastSignature,
      (signature) => {
        lastSignature = signature;
      },
    );

    const runTool = (tool: McpTool, input: unknown) =>
      Effect.suspend(() => {
        const res = tool.run(input);
        return Effect.isEffect(res)
          ? res
          : Effect.tryPromise({ try: () => res, catch: (error) => error });
      });

    return {
      tools: tools.map((tool) => {
        if (started.has(tool)) return tool;
        const prepare = sessionTools.has(tool) ? refreshIfOffline : refresh;
        return {
          ...tool,
          run: (input: unknown) =>
            inProjectTurn(
              Effect.gen(function* () {
                yield* prepare;
                return yield* runTool(tool, input);
              }),
            ),
        };
      }),
      list: () =>
        Effect.gen(function* () {
          const catalog = yield* readCatalog();
          lastSignature = catalogSignature(catalog);
          return tools
            .filter((tool) => tool !== explain || generates(catalog))
            .map((tool) =>
              tool === edit ? { ...listed(tool), inputSchema: editInputOf(catalog) } : listed(tool),
            );
        }),
      changes,
      close: () => play.close(),
    };
  });
}
