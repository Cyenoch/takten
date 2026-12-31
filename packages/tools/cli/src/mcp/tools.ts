import { readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  AssetsServiceKey,
  auditTargets,
  BuildServiceKey,
  runHeadless,
  captureScreenshot,
  verifyPageCursor,
  type LoadedAuthoring,
} from "@takten/build";
import { emptyInput } from "@takten/commands";
import { vfxBakeRequest } from "@takten/editor/vfx-bake";
import { logger } from "@takten/log";
import {
  modelCapabilities,
  modelTools,
  modelError,
  runModelTool,
  summaryOf,
} from "@takten/media/model-tools";
import { explainTiles, generateTiles, wfcExplainInput } from "@takten/procgen/authoring";
import { findSession, saveScope, type SessionAddress, type SessionCatalog } from "@takten/session";
import { contentCatalog, openWebSocket, SessionClient, SOCKET_PATH } from "@takten/session/client";
import { loopbackOrigin } from "@takten/session/loopback";
import {
  PLATFORM_TARGETS,
  problemsOf,
  watchFolder,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import { Effect, Fiber, Predicate, Queue, Schema, Semaphore, Stream } from "effect";

import { answerText, hashText } from "../answer";
import { buildRoomContainerReceipt } from "../commands/build";
import { bakeVfx, vfxBakeDescription } from "../commands/vfxBake";
import { checkProjectReport, summarizeTargetReports } from "../checkProject";
import { activeLayers } from "../modelLayers";
import { readGameUiGuide } from "../newProject";
import { inspect3d, navigationInspectionInput, physicsInspectionInput } from "../inspection3d";
import { sceneInput } from "../sceneSelection";
import { auditRender, lightingPixel } from "../renderAudit";
import {
  openSnapshot,
  receiptFields,
  runFields,
  runReceipt,
  savedInputs,
  snapshotFields,
  sourceHelp,
} from "../snapshot";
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
  importAgain,
  withSession,
} from "../editing";
import { playTools } from "./playTools";
import { replayTools } from "./replayTools";
import { roomTools } from "./roomTools";
import { scriptTools } from "./scriptTools";
import { inspectEffect, inspectionInput, inspectDescription } from "../commands/vfxInspect";
import { inspectionTools } from "./inspection";
import {
  defineTool,
  json,
  listed,
  png,
  structured,
  text,
  type Content,
  type ListedTool,
  type McpTool,
} from "./server";

const projectIdentity = {
  source: Schema.Literals(["session", "disk"]),
  revision: Schema.NonEmptyString,
};
const paths = Schema.Array(Schema.String);

const step = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100_000 }));
const seedInt = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 0xffffffff }));
const seed = Schema.optionalKey(seedInt);
const nonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const scene = Schema.optionalKey(
  Schema.String.annotate({ description: "Begins to play there, see run_start" }),
);
const side = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4096 }));
const spatialOutput = Schema.Struct({
  source: Schema.Literals(["scene", "run"]),
  revision: Schema.NonEmptyString,
  snapshot: Schema.Struct(receiptFields),
});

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
const inspectionOutput = Schema.Struct({
  source: Schema.String,
  revision: Schema.String,
  rows: Schema.Array(Schema.Unknown),
  total: Schema.Natural,
  nextCursor: Schema.NullOr(Schema.String),
});
const rectSchema = Schema.Struct({
  minX: Schema.Finite,
  minY: Schema.Finite,
  maxX: Schema.Finite,
  maxY: Schema.Finite,
});

const roomContainerInput = Schema.Struct({
  source: Schema.optionalKey(
    Schema.Literals(["disk"]).annotate({
      description: 'Must be "disk" (saved project files only; unsaved session inputs are refused).',
    }),
  ),
  expectedRevision: Schema.optionalKey(
    Schema.NonEmptyString.annotate({
      description: "Require this exact saved project revision before exporting.",
    }),
  ),
});

const roomContainerReportSchema = Schema.Struct({
  dockerfile: Schema.Literal("Dockerfile"),
  ignore: Schema.Literal(".dockerignore"),
  environment: Schema.Literal("ROOM_RUNTIME.md"),
  compose: Schema.Literal("compose.room.yaml"),
  runtimeFileCount: Schema.Int,
  runtimeBytes: Schema.Int,
  baseImage: Schema.NonEmptyString,
  qualification: Schema.Literal("exported"),
});

const roomContainerOutput = Schema.Struct({
  ...receiptFields,
  target: Schema.Literal("server"),
  context: Schema.NonEmptyString,
  dir: Schema.NonEmptyString,
  buildId: Schema.NonEmptyString,
  script: Schema.NonEmptyString,
  migrations: Schema.Int,
  files: Schema.Int,
  bytes: Schema.Int,
  roomContainer: roomContainerReportSchema,
});

const log = logger("mcp");

/** Whether the project that a session is of fills tile maps by rules: only then there is something to explain. */
const generates = ({ commands }: SessionCatalog) =>
  commands.some(({ name }) => name === generateTiles.name);

const catalogSignature = (catalog: SessionCatalog) => JSON.stringify(catalog);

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
export function projectTools(
  host: ToolHost,
  trustScripts = false,
  roomObserver = false,
): Effect.Effect<ProjectTools, unknown> {
  return Effect.gen(function* () {
    if (roomObserver) {
      const room = roomTools(host, { role: "observer" });
      return {
        tools: room.tools,
        list: () => Effect.succeed(room.tools.map(listed)),
        changes: Stream.empty,
        close: room.close,
      };
    }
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

    // The server outlives many changes of `takten.json` and of plugins.
    const refresh = host.project.refresh(new Set([""]));

    const play = playTools(host);
    const replay = replayTools(host);
    const room = roomTools(host);
    const explain = explainTool(host);
    const edit = defineTool(
      "edit",
      "Apply one undoable batch. Use dryRun to preview, then supply its revision as expectedRevision with the same commands. Keep idempotencyKey for retries. Attached edits stay in the session, offline edits save to disk. Asset moves are exclusive and immediate. The structured result identifies the source, revision and operation.",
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
                    description: "Apply the same commands with this expectedRevision",
                    source: preview.source,
                    expectedRevision: preview.revision,
                  },
                  {
                    command: "scene.bounds",
                    description: "Inspect entity bounds after applying",
                  },
                ];
            return structured({ ...preview, next_actions });
          }
          let refused = false;
          const result = yield* applyEdit(host, payload, () => {
            refused = true;
          });
          if (result.replay) {
            return structured(result);
          }
          const done = describeEdit(result);
          return structured(result, !refused ? done : `${done}\n${yield* importAgain(host)}`);
        }),
      Schema.Struct({
        ...projectIdentity,
        operation: Schema.NonEmptyString,
        changed: Schema.Union([Schema.Boolean, paths]),
        dryRun: Schema.optionalKey(Schema.Literal(true)),
        replay: Schema.optionalKey(Schema.Boolean),
        baseRevision: Schema.optionalKey(Schema.String),
        unsaved: Schema.optionalKey(paths),
        affectedFiles: Schema.optionalKey(paths),
      }),
    );
    const listFiles = defineTool(
      "list",
      "Lists editable files, assets, conflicts, revision and contributors to each pending file. Review these before saving. Use list, read and components instead of reading generated .takten/scene.schema.json or .takten/documents.ts.",
      Schema.Struct({
        ...snapshotFields,
        includeSources: Schema.optionalKey(
          Schema.Boolean.annotate({
            description:
              "Include source owners, registered commands, prefab occurrences and regeneration routes.",
          }),
        ),
      }),
      ({ includeSources, ...selection }) =>
        Effect.gen(function* () {
          const project = yield* host.project.current;
          const registry = yield* host.service(AssetsServiceKey);
          return yield* withSession(
            host,
            async ({ client, live }) => {
              const { expectedRevision } = selection;
              const listing = await client.request({
                type: "list",
                ...(expectedRevision !== undefined && { expectedRevision }),
              });
              const { assets, startTarget, startScene, catalog } = client.state;
              const registered = live ? "session" : registry.kinds(project).has("model3d");
              return structured({
                ...listing,
                startScene: startTarget ?? startScene,
                assets,
                ...(includeSources && {
                  sources: contentCatalog(client.state),
                  models: {
                    voxel: modelCapabilities(catalog, registered, "voxel"),
                    motion: modelCapabilities(catalog, registered, "motion"),
                  },
                }),
                openInEditor: live,
              });
            },
            { ...selection, pinUntilClose: true },
          );
        }),
      Schema.Struct({
        ...projectIdentity,
        files: paths,
        assets: paths,
        sources: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
        unsaved: paths,
        openInEditor: Schema.Boolean,
        contributors: Schema.Record(Schema.String, paths),
        conflicts: Schema.Array(Schema.Unknown),
      }),
    );
    const read = defineTool(
      "read",
      "Read one editable file as CSV (LF) or JSON. The structured result includes source, revision, format and text or content. Select disk for the saved version.",
      Schema.Struct({
        ...snapshotFields,
        file: Schema.String.annotate({
          description: "As in list, e.g. scenes/main.scene or tables/weapons.csv",
        }),
      }),
      ({ file, ...selection }) =>
        withSession(
          host,
          async ({ client }) => {
            const { expectedRevision } = selection;
            const result = await client.request({
              type: "read",
              file,
              ...(expectedRevision !== undefined && { expectedRevision }),
            });
            return structured(
              result,
              result.format === "csv" ? result.text : JSON.stringify(result.content),
            );
          },
          { ...selection, pinUntilClose: true },
        ),
      Schema.Struct({
        ...projectIdentity,
        format: Schema.Literals(["csv", "json"]),
        conflicts: Schema.Array(Schema.Unknown),
        text: Schema.optionalKey(Schema.String),
        content: Schema.optionalKey(Schema.Json),
      }),
    );
    const components = defineTool(
      "components",
      "Describes the components that scenes may use, with presets, field types, defaults, constraints, roles, visibility, permissions and denial reasons. Use this instead of reading generated .takten/scene.schema.json.",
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
      "Save exactly the reviewed session files at expectedRevision from list. Include every file in a dependent batch. For shared files, pass their complete contributors lists to accept all pending authors.",
      saveScope,
      (scope) =>
        withSession(
          host,
          async ({ client }) => structured(await client.request({ type: "save", ...scope })),
          { source: "session" },
        ),
      Schema.Struct({ ...projectIdentity, saved: paths, unsaved: paths }),
    );
    const scripts = trustScripts ? scriptTools(host) : [];
    const inspections = inspectionTools(host);
    const models: McpTool[] = modelTools.map((tool) => ({
      ...tool,
      cancellable: true,
      diagnostic: (error) => JSON.stringify(modelError(error).problems[0]),
      output: Schema.Struct(projectIdentity),
      run: (input) =>
        runModelTool(host, tool, input, { activeLayers: activeLayers(host, play.getRun) }).pipe(
          Effect.map(({ result, png: image }) => [
            ...structured(JSON.parse(JSON.stringify(result)), summaryOf(result)),
            ...(image ? png(image) : []),
          ]),
        ),
    }));
    const buildRoomContainer: McpTool = {
      ...defineTool(
        "build_room_container",
        'Exports a self-contained Docker room container context for target "server" from the current project\'s saved disk revision into its managed dist/server directory. Incompatible with AOT, non-server targets, and unsaved editor session inputs. Generates files only; does not build, push, or deploy a container image.',
        roomContainerInput,
        (selection) =>
          Effect.gen(function* () {
            yield* refresh;
            const project = yield* host.project.current;
            const inputs = yield* savedInputs(host, {
              source: selection.source ?? "disk",
              ...(selection.expectedRevision !== undefined && {
                expectedRevision: selection.expectedRevision,
              }),
            });
            const build = yield* host.service(BuildServiceKey);
            const report = yield* build.runServer("server", undefined, {
              roomContainer: true,
              verifyInputs: inputs.verify,
            });
            return structured(buildRoomContainerReceipt(project.root, inputs.receipt, report));
          }),
        roomContainerOutput,
      ),
      cancellable: true,
      diagnostic: (error) => answerText({ problems: problemsOf(error) }),
    };

    const tools: readonly McpTool[] = [
      buildRoomContainer,
      {
        ...defineTool(
          "vfx.inspect",
          inspectDescription,
          inspectionInput,
          (input) =>
            inspectEffect(host, input).pipe(
              Effect.map(({ frames, ...report }) => {
                const images: Content[] = [];
                const samples = frames.map(({ png: image, ...frame }) => {
                  if (image) images.push(...png(Buffer.from(image, "base64")));
                  return frame;
                });
                return [...structured({ ...report, frames: samples }), ...images];
              }),
            ),
          Schema.Struct(projectIdentity),
        ),
        cancellable: true,
      },
      ...scripts,
      ...inspections,
      ...models,
      {
        ...defineTool(
          "vfx.bake",
          vfxBakeDescription,
          vfxBakeRequest,
          (input) =>
            bakeVfx(host, input).pipe(
              Effect.map((result) => {
                if (result.status === "published") return structured(result);
                const { comparison, ...review } = result;
                const { png: image, ...metrics } = comparison;
                return [
                  ...structured({ ...review, comparison: metrics }),
                  ...png(Buffer.from(image, "base64")),
                ];
              }),
            ),
          Schema.Struct(projectIdentity),
        ),
        cancellable: true,
      },
      ...play.tools,
      ...replay.tools,
      ...room.tools,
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
          ...snapshotFields,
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
            const ctx = yield* loadSpatialContext(host, {
              ...query,
              run: activeRun,
              spatial: true,
            });
            const result = querySceneBounds(ctx, query);
            return structured(
              result,
              format === "csv" ? formatRowsCsv(result.entities) : undefined,
            );
          }),
        spatialOutput,
      ),
      defineTool(
        "camera.visible_entities",
        "Returns normalized positions for Camera2D or projected origins and conservative frustum evidence for Camera3D. Respects layer masks and visibility.",
        Schema.Struct({
          scene,
          ...snapshotFields,
          run: queryRun,
          camera: Schema.optionalKey(Schema.String),
          viewportWidth: Schema.optionalKey(side),
          viewportHeight: Schema.optionalKey(side),
          pickX: Schema.optionalKey(
            nonNegativeInt.annotate({
              description: "Logical pixel X for a measured Camera3D hit. Supply run and pickY.",
            }),
          ),
          pickY: Schema.optionalKey(nonNegativeInt),
          includeInvisible: Schema.optionalKey(Schema.Boolean),
          limit: queryLimit,
          cursor: queryCursor,
          fields: queryFields,
          format: queryFormat,
        }),
        ({ run: runName, format, ...query }) =>
          Effect.gen(function* () {
            const activeRun = runName !== undefined ? yield* play.getRun(runName) : undefined;
            const ctx = yield* loadSpatialContext(host, {
              ...query,
              run: activeRun,
              spatial: true,
            });
            const result = queryCameraVisibleEntities(ctx, query);
            return structured(
              result,
              format === "csv" ? formatRowsCsv(result.entities) : undefined,
            );
          }),
        spatialOutput,
      ),
      defineTool(
        "ui.guide",
        "Build in-game HUDs, menus and touch controls on the canvas. Returns a working Takten TSX example with @takten/ui, @takten/ui-kit and game input routing.",
        emptyInput,
        async () => text(await readGameUiGuide()),
      ),
      defineTool(
        "ui.layout_tree",
        "Outputs the retained @takten/ui runtime tree when a live run has UiApi, or falls back to declarative UI-layer scene entities (with depth, parent/children, and rects).",
        Schema.Struct({
          scene,
          ...snapshotFields,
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
              ...query,
              run: activeRun,
              includeUiTree: true,
            });
            const result = queryUiLayoutTree(ctx, query);
            return structured(result, format === "csv" ? formatRowsCsv(result.nodes) : undefined);
          }),
        spatialOutput,
      ),
      defineTool(
        "physics3d.inspect",
        "Read resolved shapes and joints, or select a step, run or recording and step for committed shapes, ray, sweep, overlap, pairs or stats. Use query.kind and reuse nextCursor as cursor. Up to 100 rows and 3600 simulated steps.",
        Schema.Struct({ ...physicsInspectionInput.fields, run: queryRun }),
        ({ run, ...input }) =>
          Effect.gen(function* () {
            const active = run === undefined ? undefined : yield* play.getRun(run);
            return structured(
              yield* inspect3d(host, { op: "physics3d.inspect", ...input }, "project", active),
            );
          }),
        inspectionOutput,
      ),
      defineTool(
        "navigation3d.inspect",
        "Read a baked map, locate an endpoint or route between floors. Select a run, step or recording and step for active agents, senses and link state. Use query.kind and reuse nextCursor as cursor. Up to 100 rows and 3600 simulated steps.",
        Schema.Struct({ ...navigationInspectionInput.fields, run: queryRun }),
        ({ run, ...input }) =>
          Effect.gen(function* () {
            const active = run === undefined ? undefined : yield* play.getRun(run);
            return structured(
              yield* inspect3d(host, { op: "navigation3d.inspect", ...input }, "project", active),
            );
          }),
        inspectionOutput,
      ),
      defineTool(
        "physics.overlaps",
        "Queries overlapping Collider2D shapes (or world bounds) in a scene or live run, respecting layer/mask bitmasks unless disabled.",
        Schema.Struct({
          scene,
          ...snapshotFields,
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
            const ctx = yield* loadSpatialContext(host, { ...query, run: activeRun });
            const result = queryPhysicsOverlaps(ctx, query);
            return structured(
              result,
              format === "csv" ? formatRowsCsv(result.overlaps) : undefined,
            );
          }),
        spatialOutput,
      ),
      defineTool(
        "run",
        `Simulates the game without a screen or input and returns the hash of its state. ${sourceHelp}`,
        Schema.Struct({ ...snapshotFields, steps: step, seed, scene: sceneInput }),
        (options) =>
          Effect.scoped(
            Effect.gen(function* () {
              const view = yield* openSnapshot(host, options);
              const { steps, hash, initialHash, launch } = yield* runHeadless(view.host, options);
              return structured({
                ...runReceipt(view.receipt, "headless", options.seed),
                steps,
                hash: hashText(hash),
                initialHash: hashText(initialHash),
                launch,
              });
            }),
          ),
        Schema.Struct({
          ...runFields,
          steps: Schema.Int,
          hash: Schema.String,
          initialHash: Schema.String,
        }),
      ),
      defineTool(
        "screenshot",
        `Shows the game after some steps without input. ${sourceHelp}`,
        Schema.Struct({
          ...snapshotFields,
          step: step
            .annotate({ default: 0 })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
          seed,
          scene: sceneInput,
          width: side
            .annotate({ default: 1280 })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1280))),
          height: side
            .annotate({ default: 720 })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(720))),
        }),
        (options) =>
          Effect.scoped(
            Effect.gen(function* () {
              const view = yield* openSnapshot(host, options);
              const { bytes, step, state, cameras } = yield* captureScreenshot(view.host, options);
              return [
                ...png(bytes),
                ...structured({
                  ...runReceipt(view.receipt, "web-dev", options.seed),
                  step,
                  hash: state.hash,
                  ...(state.presentationRevision && {
                    presentationRevision: state.presentationRevision,
                  }),
                  cameras,
                  launch: state.launch,
                }),
              ];
            }),
          ),
        Schema.Struct({
          ...runFields,
          step: Schema.Int,
          hash: Schema.String,
          presentationRevision: Schema.optionalKey(Schema.String),
          cameras: Schema.Array(Schema.Unknown),
        }),
      ),
      defineTool(
        "check",
        `Checks types, scenes, game UI portability, assets, target dependencies and features, package sizes, media costs and replay consistency. ${sourceHelp}`,
        Schema.Struct({
          ...snapshotFields,
          frozen: Schema.optionalKey(
            Schema.Boolean.annotate({
              description: "Use saved files only and fail if generated types are out of date.",
            }),
          ),
          targets: Schema.optionalKey(
            Schema.Array(Schema.Literals(PLATFORM_TARGETS)).annotate({
              description:
                "Client platforms to audit. Defaults to web and the configured client targets.",
            }),
          ),
          filesTarget: Schema.optionalKey(
            Schema.Literals(PLATFORM_TARGETS).annotate({
              description: "Target whose staged file evidence should be paged via cursor/limit.",
            }),
          ),
          cursor: queryCursor,
          limit: Schema.optionalKey(
            Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 })),
          ),
        }),
        ({ frozen = false, targets, filesTarget, cursor, limit, ...selection }) =>
          Effect.scoped(
            Effect.gen(function* () {
              const view = yield* openSnapshot(host, selection, { frozen });
              const effectiveTargets = auditTargets(yield* view.host.project.current, targets);
              const wantsPaging =
                cursor !== undefined || limit !== undefined || filesTarget !== undefined;
              const resolvedFilesTarget = wantsPaging
                ? (filesTarget ?? (effectiveTargets.length === 1 ? effectiveTargets[0] : undefined))
                : undefined;
              if (wantsPaging) {
                if (resolvedFilesTarget === undefined) {
                  const problems = [
                    {
                      severity: "error" as const,
                      code: "usage",
                      message: `cursor/limit requires filesTarget (${PLATFORM_TARGETS.join(" | ")}) or a single target`,
                    },
                  ];
                  const result = {
                    ...view.receipt,
                    frozen,
                    targets: effectiveTargets,
                    reports: [],
                    incomplete: [],
                  };
                  return structured(
                    { ...result, ok: false, problems },
                    answerText({ problems, result }),
                  );
                }
                if (!effectiveTargets.includes(resolvedFilesTarget)) {
                  const problems = [
                    {
                      severity: "error" as const,
                      code: "usage",
                      target: resolvedFilesTarget,
                      message: `filesTarget "${resolvedFilesTarget}" is not included in audited targets (${effectiveTargets.join(", ")})`,
                    },
                  ];
                  const result = {
                    ...view.receipt,
                    frozen,
                    targets: effectiveTargets,
                    reports: [],
                    incomplete: [],
                  };
                  return structured(
                    { ...result, ok: false, problems },
                    answerText({ problems, result }),
                  );
                }
                if (cursor !== undefined) {
                  const verified = verifyPageCursor(
                    cursor,
                    view.receipt.revision,
                    resolvedFilesTarget,
                  );
                  if ("stale" in verified) {
                    const problems = [
                      {
                        severity: "error" as const,
                        code: "stale-cursor",
                        target: resolvedFilesTarget,
                        currentRevision: view.receipt.revision,
                        message: verified.reason,
                      },
                    ];
                    const result = {
                      ...view.receipt,
                      frozen,
                      targets: effectiveTargets,
                      reports: [],
                      incomplete: [],
                      filesPage: verified,
                    };
                    return structured(
                      { ...result, ok: false, problems },
                      answerText({ problems, result }),
                    );
                  }
                }
              }
              const report = yield* checkProjectReport(view.host, {
                frozenTypes: frozen,
                revision: view.receipt.revision,
                targets: effectiveTargets,
              });
              const summary = summarizeTargetReports(
                report,
                wantsPaging && resolvedFilesTarget !== undefined
                  ? {
                      filesTarget: resolvedFilesTarget,
                      ...(cursor !== undefined ? { cursor } : {}),
                      ...(limit !== undefined ? { limit } : {}),
                      ...(selection.expectedRevision !== undefined
                        ? { expectedRevision: selection.expectedRevision }
                        : {}),
                    }
                  : undefined,
              );
              const problems = summary.filesPage?.stale
                ? [
                    ...report.problems,
                    {
                      severity: "error" as const,
                      code: "stale-cursor",
                      target: summary.filesPage.target,
                      currentRevision: summary.filesPage.currentRevision,
                      message: summary.filesPage.reason,
                    },
                  ]
                : report.problems;
              const result = { ...view.receipt, frozen, ...summary };
              return structured(
                {
                  ...result,
                  ok: !problems.some((problem) => problem.severity === "error"),
                  problems,
                },
                answerText({ problems, result }),
              );
            }),
          ),
        Schema.Struct({
          ...receiptFields,
          frozen: Schema.Boolean,
          ok: Schema.Boolean,
          problems: Schema.Array(Schema.Unknown),
          targets: Schema.Array(Schema.Literals(PLATFORM_TARGETS)),
          reports: Schema.Array(Schema.Unknown),
          incomplete: Schema.Array(Schema.Unknown),
          filesPage: Schema.optionalKey(Schema.Unknown),
        }),
      ),
      defineTool(
        "audit_render",
        `Audits consecutive frames, headless by default. Set rendered to measure the web renderer and inspect per-camera draws and shared spatial resources. ${sourceHelp}`,
        Schema.Struct({
          ...snapshotFields,
          scene: sceneInput,
          steps: step
            .annotate({
              default: 1,
              description: "Warmup simulation steps before diagnostic capture",
            })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
          seed: seedInt
            .annotate({ default: 0, description: "Deterministic RNG seed" })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
          frames: Schema.optionalKey(
            Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 })),
          ),
          rendered: Schema.optionalKey(Schema.Boolean),
          lighting: Schema.optionalKey(
            Schema.Boolean.annotate({
              description:
                "Capture light admission, clusters, shadow and probe work for each refreshed rendered view",
            }),
          ),
          lightingPixel: Schema.optionalKey(
            lightingPixel.annotate({
              description:
                "Physical pixel from the view's top left. Copy camera, world, seat, target and light IDs from a lighting capture. Set shadowMap to include the local light's depth preview.",
            }),
          ),
          maxOmittedLights: Schema.optionalKey(
            nonNegativeInt.annotate({
              description: "Maximum lights omitted by the local light budget",
            }),
          ),
          maxSuppressedLights: Schema.optionalKey(
            nonNegativeInt.annotate({
              description: "Maximum lights suppressed for missing occlusion",
            }),
          ),
          maxStaticShadowRedraws: Schema.optionalKey(
            nonNegativeInt.annotate({
              description: "Maximum local shadow maps with static geometry redrawn",
            }),
          ),
          maxLightUploadBytes: Schema.optionalKey(
            nonNegativeInt.annotate({ description: "Maximum submitted direct light table bytes" }),
          ),
          maxLightVisibility: Schema.optionalKey(
            Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 })).annotate({
              description:
                "Maximum measured visible fraction at lightingPixel. Fails without a positive linear shadow control.",
            }),
          ),
          maxGpuMs: Schema.optionalKey(
            nonNegativeInt.annotate({
              description: "Maximum measured GPU milliseconds per frame (fails if unavailable)",
            }),
          ),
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
        ({
          source,
          expectedRevision,
          scene,
          steps,
          frames,
          rendered,
          seed,
          lighting,
          lightingPixel,
          ...budgets
        }) =>
          Effect.scoped(
            Effect.gen(function* () {
              const view = yield* openSnapshot(host, { source, expectedRevision });
              const report = yield* auditRender(view.host, {
                scene,
                steps,
                frames,
                rendered,
                lighting,
                lightingPixel,
                seed,
                budgets,
              });
              // Custom render backends may explicitly return undefined for unavailable GPU timings.
              const display = JSON.stringify({ ...view.receipt, ...report });
              return text(display, JSON.parse(display));
            }),
          ),
        Schema.Struct({ ...receiptFields, ok: Schema.Boolean, seed: Schema.Int }),
      ),
    ];

    // Snapshot operations own private hosts. Refreshing the working host here would write
    // generated files and let a later broken edit block access to an older run.
    const sessionTools = new Set([
      explain,
      listFiles,
      read,
      components,
      edit,
      save,
      ...scripts,
      ...inspections,
      ...models,
    ]);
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
      Effect.gen(function* () {
        const current = yield* host.project.current;
        return yield* withSession(host, async ({ client, authoring }) => {
          if (authoring) recordOfflineInputs(current, authoring);
          return client.state.catalog;
        });
      });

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
      tools: tools.map((tool) => ({
        ...tool,
        run(input: unknown) {
          // Two transports can share a pinned run. Its WebView accepts one evaluation at a time.
          if (Predicate.isObject(input) && typeof input.run === "string")
            return inProjectTurn(runTool(tool, input));
          if (tool === buildRoomContainer) return inProjectTurn(runTool(tool, input));
          if (!sessionTools.has(tool)) return tool.run(input);
          return inProjectTurn(
            Effect.gen(function* () {
              // Active layer queries own a snapshot pinned before the latest edits.
              if (
                tool.name === "motion.inspect" &&
                Predicate.isObject(input) &&
                (input.step !== undefined || input.recording !== undefined)
              )
                return yield* runTool(tool, input);
              const disk = Predicate.isObject(input) && input.source === "disk";
              if (disk || !(yield* isLive())) yield* refresh;
              return yield* runTool(tool, input);
            }),
          );
        },
      })),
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
      close: () =>
        play
          .close()
          .pipe(
            Effect.ensuring(replay.close().pipe(Effect.orDie)),
            Effect.ensuring(room.close().pipe(Effect.orDie)),
          ),
    };
  });
}
