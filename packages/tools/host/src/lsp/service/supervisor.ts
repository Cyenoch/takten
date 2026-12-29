import { existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { logger } from "@takten/log";
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FiberMap,
  Option,
  Predicate,
  RcRef,
  Ref,
  Result,
  Scope,
  ScopedCache,
  SubscriptionRef,
} from "effect";

import {
  CONTROLLED_TSCONFIG_NAME,
  ensureControlledLspConfig,
  warmupCustomConfigSnapshot,
  type ControlledConfigError,
} from "../../contentMapper/controlledConfig";
import { isContentMappedFile, isTsLspFile, type LspDocumentTable } from "../documents";
import { discoverDiskSnapshotTsconfigs } from "../references";
import { startLspTransport, TSC_SHUTDOWN_GRACE, type LspTransport } from "../transport";
import {
  acquireApiPipeBridge,
  acquireDiskApi,
  acquireTsApiSession,
  type ManagedTsApiSession,
  type TsApiModules,
  type TsSnapshot,
} from "../tsApi";
import {
  LspClosedError,
  LspProtocolError,
  LspTimeoutError,
  type CodeDiagnostic,
  type ContentMapperStatus,
  type LspError,
  type LspExecutableError,
  type LspState,
} from "../types";
import type { DocumentCore } from "./docSessions";
import {
  discoverProjectAnchors,
  discoverProjectSourceFiles,
  LSP_USER_PREFERENCES,
  MAX_RESTART_DELAY_MS,
  parseDiagnosticsItems,
  WATCH_CHANGE_TYPE,
  type ActiveServer,
  type DiagnosticsAnswer,
  type LspPathHelpers,
  type ResolvedTscExecutable,
} from "./helpers";

const log = logger("lsp");

export interface SupervisorLifecycleHooks {
  readonly onServerPublished: () => Effect.Effect<void>;
  readonly onServerWithdrawn: () => Effect.Effect<void>;
  readonly onServerUnavailable: (reason: string) => Effect.Effect<void>;
  readonly onMapperModeChanged: () => void;
}

export interface AppliedControlledConfig {
  readonly mode: "disabled" | "controlled-mapper" | "fallback-disk";
  readonly changedFiles: readonly {
    readonly file: string;
    readonly kind: "created" | "changed";
  }[];
}

export interface CreateSupervisorOptions {
  readonly lspScope: Scope.Scope;
  readonly projectRoot: string;
  readonly resolved: ResolvedTscExecutable;
  readonly resolvedResult: Result.Result<ResolvedTscExecutable, LspExecutableError>;
  readonly tsApiResult: Result.Result<TsApiModules, LspExecutableError>;
  readonly contentMapperWanted: boolean;
  readonly allowedMapperDirs: readonly string[] | undefined;
  readonly responseDeadlineMs: number;
  readonly lookupDeadlineMs: number;
  readonly maxRestarts: number;
  readonly restartWindowMs: number;
  readonly restartBaseDelayMs: number;
  readonly docTable: LspDocumentTable;
  readonly docCore: DocumentCore;
  readonly paths: LspPathHelpers;
}

export interface LspSupervisor {
  readonly state: SubscriptionRef.SubscriptionRef<LspState>;
  readonly contentMapperStatus: SubscriptionRef.SubscriptionRef<ContentMapperStatus>;
  readonly diagnostics: SubscriptionRef.SubscriptionRef<readonly CodeDiagnostic[]>;
  readonly lspGeneration: SubscriptionRef.SubscriptionRef<number>;
  readonly activeRef: Ref.Ref<ActiveServer | null>;
  readonly isLspSyncedFile: (file: string) => boolean;
  readonly isControlledMapperActive: () => boolean;
  readonly getControlledContentFiles: () => readonly string[];
  readonly request: (
    transport: LspTransport,
    method: string,
    params?: unknown,
  ) => Effect.Effect<unknown, LspError>;
  readonly publishDiagnostics: Effect.Effect<readonly CodeDiagnostic[]>;
  readonly deleteDiagnosticsForFile: (file: string) => Effect.Effect<void>;
  readonly pullDiagnosticsWith: (
    server: ActiveServer,
  ) => Effect.Effect<readonly CodeDiagnostic[], LspError>;
  readonly scheduleSingleFileDiagnostics: (
    server: ActiveServer,
    file: string,
  ) => Effect.Effect<void>;
  readonly scheduleContentImpactDiagnostics: (
    server: ActiveServer,
    file: string,
  ) => Effect.Effect<void>;
  readonly getServer: () => Effect.Effect<ActiveServer, LspError>;
  readonly withServer: <A>(
    run: (server: ActiveServer) => Effect.Effect<A, LspError>,
  ) => Effect.Effect<A, LspError>;
  readonly getApiSession: (
    server: ActiveServer,
  ) => Effect.Effect<readonly [number, ManagedTsApiSession], LspError>;
  readonly withIsolatedDiskSnapshot: <A>(
    run: (snapshot: TsSnapshot, tsApi: TsApiModules, signal: AbortSignal) => Promise<A>,
  ) => Effect.Effect<A, LspError>;
  readonly applyControlledConfig: () => Effect.Effect<AppliedControlledConfig, LspProtocolError>;
  readonly start: (hooks: SupervisorLifecycleHooks) => Effect.Effect<void, never, Scope.Scope>;
  readonly currentPid: () => Effect.Effect<number | null>;
}

const diskFailure = (
  error: unknown,
  method = "diskScanner",
): Cause.Cause<LspProtocolError | LspTimeoutError> => {
  // Async disposal can fail as well. Keep the original operation first for the HTTP error mapping.
  if (error instanceof SuppressedError) {
    return Cause.combine(diskFailure(error.suppressed), diskFailure(error.error, "release"));
  }
  if (error instanceof LspTimeoutError) return Cause.fail(error);
  return Cause.fail(
    new LspProtocolError({
      method,
      code: -32603,
      detail: error instanceof Error ? error.message : String(error),
    }),
  );
};

export const createLspSupervisor = Effect.fnUntraced(function* (
  options: CreateSupervisorOptions,
): Effect.fn.Return<LspSupervisor, never, Scope.Scope> {
  const {
    lspScope,
    projectRoot,
    resolved,
    resolvedResult,
    tsApiResult,
    contentMapperWanted,
    allowedMapperDirs,
    responseDeadlineMs,
    lookupDeadlineMs,
    maxRestarts,
    restartWindowMs,
    restartBaseDelayMs,
    docTable,
    docCore,
    paths,
  } = options;

  const state = yield* SubscriptionRef.make<LspState>(
    Result.isSuccess(resolvedResult)
      ? { status: "starting" }
      : { status: "unavailable", reason: resolvedResult.failure.message },
  );
  const diagnostics = yield* SubscriptionRef.make<readonly CodeDiagnostic[]>([]);
  /** What tsc last answered for each source file. */
  const diagnosticsByFile = new Map<string, readonly CodeDiagnostic[]>();
  const lspGeneration = yield* SubscriptionRef.make<number>(0);

  const activeRef = yield* Ref.make<ActiveServer | null>(null);
  const firstReady = yield* Deferred.make<ActiveServer, LspError>();
  if (Result.isFailure(resolvedResult)) {
    yield* Deferred.fail(firstReady, resolvedResult.failure);
  }
  const readyRef = yield* Ref.make<Deferred.Deferred<ActiveServer, LspError>>(firstReady);

  let controlledMapperActive = false;
  let controlledContentFiles: string[] = [];
  const contentMapperStatus = yield* SubscriptionRef.make<ContentMapperStatus>({
    mode: "disabled",
  });
  const contentDiagRefreshHandle = yield* FiberHandle.make<void, never>();
  // Register the reusable compiler before any scan so the project interrupts its users first.
  const diskSession = yield* RcRef.make({
    acquire: Effect.flatMap(Effect.fromResult(tsApiResult), (tsApi) =>
      acquireDiskApi(tsApi, projectRoot, resolved.executable, lookupDeadlineMs),
    ),
    idleTimeToLive: Duration.infinity,
  });

  const isLspSyncedFile = (file: string): boolean =>
    isTsLspFile(file) || (controlledMapperActive && isContentMappedFile(file));

  const isControlledMapperActive = (): boolean => controlledMapperActive;
  const getControlledContentFiles = (): readonly string[] => controlledContentFiles;

  /** Asks tsc with the response deadline. Only the request fails when it passes: tsc stays. */
  const request = (transport: LspTransport, method: string, params?: unknown) =>
    transport.request(method, params).pipe(
      Effect.timeoutOrElse({
        duration: Duration.millis(responseDeadlineMs),
        orElse: () =>
          Effect.fail(
            new LspTimeoutError({
              what: `LSP request ${method}`,
              timeoutMs: responseDeadlineMs,
            }),
          ),
      }),
    );

  const publishDiagnostics = Effect.suspend(() => {
    const all = [...diagnosticsByFile.values()]
      .flat()
      .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column);
    return Effect.as(SubscriptionRef.set(diagnostics, all), all);
  });

  const deleteDiagnosticsForFile = (file: string): Effect.Effect<void> =>
    Effect.suspend(() => {
      diagnosticsByFile.delete(file);
      return Effect.asVoid(publishDiagnostics);
    });

  /**
   * Asks tsc for the diagnostics of one file and records its answer as what it is, however late that comes
   * and whoever still waits for it: the diagnostics, or none for a file that tsc refuses. A tsc that ended
   * gave no answer, so what it answered before stands until its successor is asked.
   */
  const askDiagnostics = (server: ActiveServer, file: string): Effect.Effect<DiagnosticsAnswer> =>
    server.transport
      .request("textDocument/diagnostic", { textDocument: { uri: paths.uriOfFile(file) } })
      .pipe(
        Effect.map((raw) => {
          diagnosticsByFile.set(file, parseDiagnosticsItems(file, raw));
        }),
        // Such as a file that no project holds any more.
        Effect.tapErrorTag("LspProtocolError", (error) =>
          Effect.sync(() => {
            diagnosticsByFile.delete(file);
            log.warn("tsc has no diagnostics for {file}: {error}", {
              file,
              error: error.message,
            });
          }),
        ),
        Effect.result,
      );

  // A diagnostics sweep can see a new file before its watcher batch. Asking TS 7 for diagnostics
  // first puts it in an inferred project, where even a later creation event can miss its symbols.
  const syncProjectSources = Effect.fnUntraced(function* (server: ActiveServer) {
    const files = discoverProjectSourceFiles(projectRoot);
    const added = files.filter((file) => !server.projectSources.has(file));
    if (added.length > 0) {
      yield* server.transport.notify("workspace/didChangeWatchedFiles", {
        changes: added.map((file) => ({
          uri: paths.uriOfFile(file),
          type: WATCH_CHANGE_TYPE.created,
        })),
      });
    }
    server.projectSources.clear();
    for (const file of files) server.projectSources.add(file);
    return files;
  });

  /**
   * Asks tsc for the diagnostics of every source file and publishes together what it answered within the
   * response deadline, however the pull ends, then fails if a file got no answer. tsc goes on with such a
   * file, and its request publishes the answer as it arrives.
   */
  const pullDiagnosticsWith = Effect.fn("ProjectLsp.pullDiagnostics")(function* (
    server: ActiveServer,
  ): Effect.fn.Return<readonly CodeDiagnostic[], LspError> {
    const tsFiles = yield* syncProjectSources(server);
    // Ensure any newly created project folder (e.g., plugins/ or scripts/) has an open anchor.
    for (const anchor of discoverProjectAnchors(projectRoot, tsFiles)) {
      const currentState = docTable.get(anchor);
      if (currentState.kind === "closed") {
        yield* docCore.withDocumentLock(
          anchor,
          docCore.openAnchor(server.transport, anchor, isLspSyncedFile),
        );
      }
    }
    const openEditorTsFiles = docTable
      .replayEntries()
      .filter(
        (entry) =>
          entry.kind === "editor-open" &&
          !entry.file.startsWith("engine/") &&
          isTsLspFile(entry.file),
      )
      .map((entry) => entry.file);
    const files = [
      ...new Set([
        ...tsFiles,
        ...openEditorTsFiles,
        ...(controlledMapperActive
          ? [
              ...controlledContentFiles.filter((f) => existsSync(paths.toAbsolutePath(f))),
              ...docTable
                .replayEntries()
                .map((entry) => entry.file)
                .filter(isContentMappedFile),
            ]
          : []),
      ]),
    ].sort();
    const current = new Set(files);
    const asked = Array.from(server.diagnosticRequests, ([file]) => file);
    for (const file of [...diagnosticsByFile.keys(), ...asked]) {
      if (current.has(file)) continue;
      diagnosticsByFile.delete(file);
      yield* FiberMap.remove(server.diagnosticRequests, file);
    }
    /** The pull publishes the answers that it collects. One that comes after it ended is published on its own. */
    let collecting = true;
    const failures = yield* Effect.forEach(
      files,
      Effect.fnUntraced(function* (file) {
        // Asking again ends the request that an earlier pull left with tsc: only the latest answer counts.
        const asking = yield* FiberMap.run(
          server.diagnosticRequests,
          file,
          Effect.tap(askDiagnostics(server, file), () =>
            collecting ? Effect.void : publishDiagnostics,
          ),
        );
        const answer = yield* Fiber.await(asking).pipe(
          Effect.timeoutOption(Duration.millis(responseDeadlineMs)),
        );
        if (Option.isNone(answer)) {
          return [
            new LspTimeoutError({
              what: `LSP request textDocument/diagnostic for ${file}`,
              timeoutMs: responseDeadlineMs,
            }),
          ];
        }
        // An interrupted request was asked again by a later pull, which has its answer.
        return Exit.isSuccess(answer.value) && Result.isFailure(answer.value.value)
          ? [answer.value.value.failure]
          : [];
      }),
      { concurrency: 6 },
    ).pipe(
      Effect.ensuring(
        Effect.suspend(() => {
          collecting = false;
          return publishDiagnostics;
        }),
      ),
    );
    const failure = failures.flat()[0];
    if (failure !== undefined) return yield* failure;
    return yield* SubscriptionRef.get(diagnostics);
  });

  const isServerClosed = (server: ActiveServer): boolean =>
    Deferred.isDoneUnsafe(server.transport.exited) || server.apiSessions.state._tag === "Closed";

  const scheduleSingleFileDiagnostics = (server: ActiveServer, file: string) => {
    if (!isLspSyncedFile(file) || file.startsWith("engine/")) return Effect.void;
    return FiberMap.run(
      server.diagnosticRequests,
      file,
      Effect.tap(askDiagnostics(server, file), () => publishDiagnostics),
    ).pipe(Effect.asVoid);
  };

  const scheduleContentImpactDiagnostics = (server: ActiveServer, file: string) => {
    if (!controlledMapperActive || !isContentMappedFile(file)) return Effect.void;
    return FiberHandle.run(
      contentDiagRefreshHandle,
      Effect.sleep(Duration.millis(40)).pipe(
        Effect.andThen(
          Effect.suspend(() =>
            Effect.gen(function* () {
              const currentServer = (yield* Ref.get(activeRef)) ?? server;
              if (isServerClosed(currentServer)) return;
              yield* Effect.forEach(
                yield* syncProjectSources(currentServer),
                (tsFile) => scheduleSingleFileDiagnostics(currentServer, tsFile),
                { discard: true },
              );
            }),
          ),
        ),
        Effect.ignore,
      ),
    );
  };

  /**
   * Brings a started tsc up to where it can serve: the LSP handshake, the cache of its API sessions and the
   * open anchor files. What it opens belongs to the scope of that tsc.
   */
  const initializeServer = Effect.fn("ProjectLsp.initializeServer")(function* (
    transport: LspTransport,
    configAnswered: Deferred.Deferred<void>,
    mapperEnabled: boolean,
  ): Effect.fn.Return<ActiveServer, LspError, Scope.Scope> {
    const serverScope = yield* Effect.scope;
    const initResult = (yield* request(transport, "initialize", {
      processId: process.pid,
      rootUri: pathToFileURL(projectRoot).href,
      workspaceFolders: [{ uri: pathToFileURL(projectRoot).href, name: "project" }],
      capabilities: {
        workspace: {
          workspaceFolders: true,
          configuration: mapperEnabled,
          symbol: { dynamicRegistration: false },
          didChangeWatchedFiles: { dynamicRegistration: true },
        },
        textDocument: {
          synchronization: { dynamicRegistration: false, didSave: true },
          diagnostic: { dynamicRegistration: false },
          completion: {
            dynamicRegistration: false,
            completionItem: {
              snippetSupport: true,
              commitCharactersSupport: true,
              documentationFormat: ["markdown", "plaintext"],
              deprecatedSupport: true,
              preselectSupport: true,
              insertReplaceSupport: true,
              resolveSupport: {
                properties: ["documentation", "detail", "additionalTextEdits"],
              },
              labelDetailsSupport: true,
            },
          },
          signatureHelp: {
            dynamicRegistration: false,
            signatureInformation: {
              documentationFormat: ["markdown", "plaintext"],
              parameterInformation: { labelOffsetSupport: true },
              activeParameterSupport: true,
            },
          },
          hover: { contentFormat: ["markdown", "plaintext"] },
          definition: { linkSupport: true },
          typeDefinition: { linkSupport: true },
          references: { dynamicRegistration: false },
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          rename: { dynamicRegistration: false, prepareSupport: true },
        },
      },
      initializationOptions: {
        disablePushDiagnostics: true,
        userPreferences: LSP_USER_PREFERENCES,
        ...(mapperEnabled ? { runExternalCode: true } : {}),
      },
    })) as { readonly serverInfo?: { readonly version?: string } } | null;
    yield* transport.notify("initialized", {});
    if (mapperEnabled) {
      yield* warmupCustomConfigSnapshot({
        awaitConfigurationAnswered: Deferred.await(configAnswered).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(responseDeadlineMs),
            orElse: () =>
              Effect.fail(
                new LspTimeoutError({
                  what: "LSP workspace/configuration warmup",
                  timeoutMs: responseDeadlineMs,
                }),
              ),
          }),
        ),
        sendLspRequest: (method, params) => request(transport, method, params),
      }).pipe(
        Effect.mapError(
          (error) =>
            new LspProtocolError({
              method: "warmupCustomConfigSnapshot",
              code: -32603,
              detail: error.message,
            }),
        ),
      );
    }
    log.info("TypeScript {version} LSP ready for {project} (pid {pid}, source {source})", {
      version: initResult?.serverInfo?.version ?? resolved.version,
      project: projectRoot,
      pid: transport.pid,
      source: resolved.source,
    });
    /** Has tsc open an API session, and returns the pipe that tsc names for it. */
    const requestApiPipe = Effect.gen(function* () {
      // The handshake holds the deadline of this request.
      const raw = yield* transport.request("custom/initializeAPISession", {});
      const pipe =
        Predicate.isObject(raw) && "pipe" in raw && Predicate.isString(raw.pipe) ? raw.pipe : null;
      if (!pipe) {
        return yield* new LspProtocolError({
          method: "custom/initializeAPISession",
          code: -32603,
          detail: `unexpected API session response: ${JSON.stringify(raw)}`,
        });
      }
      return pipe;
    });

    const lookups = { session: 0, suspect: false, retired: false };

    /**
     * What becomes of an API session on which tsc did not finish a lookup in time. It runs before whoever
     * waited for that lookup learns so: the next lookup never gets this session.
     */
    const retire = (key: number, session: ManagedTsApiSession, error: LspTimeoutError) =>
      Effect.suspend(() => {
        // An earlier timeout took this session out of service.
        if (lookups.session !== key) return Effect.void;
        const timedOut = `${error.what} timed out after ${error.timeoutMs}ms`;
        if (lookups.suspect) {
          // Nothing got through since the session before this one timed out: what keeps tsc from answering
          // is not one session's request, so a third session would not fare better.
          transport.giveUp(`${timedOut} on two TS 7 API sessions in a row`);
          return Effect.void;
        }
        if (lookups.retired) {
          // tsc still works on what timed out before, and only its end frees what a second such lookup
          // would hold beside it: a tsc has one session that waits for it to finish, never more.
          transport.giveUp(
            `${timedOut} while tsc had not finished one that timed out on the TS 7 API session before`,
          );
          return Effect.void;
        }
        lookups.session = key + 1;
        lookups.suspect = true;
        lookups.retired = true;
        // The session keeps its pipe until tsc has answered everything that went out on it, and closes then,
        // which drops it from the cache. The server scope owns the wait, and ends it as it closes.
        return Effect.forkIn(
          Effect.andThen(
            session.drain,
            Effect.sync(() => {
              lookups.retired = false;
            }),
          ),
          serverScope,
        );
      });

    const openApiSession = Effect.fn("ProjectLsp.openApiSession")(function* (
      key: number,
    ): Effect.fn.Return<ManagedTsApiSession, LspError, Scope.Scope> {
      if (!Result.isSuccess(tsApiResult)) return yield* tsApiResult.failure;
      const tsApi = tsApiResult.success;
      // The cache entry holds this scope once the handshake succeeded; a failed one frees it at once.
      const handshake = yield* Scope.fork(yield* Effect.scope);
      // The server runs the handshake, and whoever asked for it only waits: tsc opens the session it was
      // asked for even when nobody waits any more. What the handshake opens belongs to `handshake`, so once
      // that scope is closed the bridge closes as it opens, which has tsc end the session.
      const failed = (error: LspError) =>
        new LspClosedError({ reason: `opening a TS 7 API session failed: ${error.message}` });
      // A tsc that opens no API session serves no lookup: it is given up, and whoever asked for the session
      // asks its successor.
      const handshaking = yield* Effect.forkIn(
        Effect.gen(function* () {
          const pipe = yield* requestApiPipe.pipe(
            // tsc answers this request whoever still waits for the session: a refusal is its own.
            Effect.tapError((error) => Effect.sync(() => transport.giveUp(failed(error).reason))),
          );
          const bridge = yield* acquireApiPipeBridge(pipe, transport);
          return yield* acquireTsApiSession(tsApi, bridge, {
            deadlineMs: lookupDeadlineMs,
            onOverdue: (session, error) => retire(key, session, error),
          });
        }).pipe(
          Scope.provide(handshake),
          Effect.mapError(failed),
          Effect.timeoutOrElse({
            duration: Duration.millis(lookupDeadlineMs),
            orElse: () => {
              const error = new LspClosedError({
                reason: `opening a TS 7 API session timed out after ${lookupDeadlineMs}ms`,
              });
              // Also when whoever asked is gone: this tsc may yet open a session that nobody connects to.
              transport.giveUp(error.reason);
              return Effect.fail(error);
            },
          }),
        ),
        serverScope,
      );
      const session = yield* Fiber.await(handshaking).pipe(
        Effect.flatMap((exit) =>
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
            ? // Only closing the server interrupts a handshake that it runs.
              Effect.fail(new LspClosedError({ reason: "language server closed" }))
            : exit,
        ),
        // Connecting to the session fails by the closed scope once whoever asked has left, so such a failure
        // is tsc's own only where somebody still waits for the session.
        Effect.tapError((error) => Effect.sync(() => transport.giveUp(error.reason))),
        Effect.onError((cause) => Scope.close(handshake, Exit.failCause(cause))),
      );
      // Drops the cache entry as soon as its connection closes while tsc stays alive. The server scope owns
      // this fiber, so closing that scope waits for a removal that is under way.
      yield* Effect.forkIn(
        Deferred.await(session.closed).pipe(
          Effect.flatMap(() =>
            ScopedCache.invalidateWhen(apiSessions, key, (cached) => cached === session),
          ),
        ),
        serverScope,
      );
      return session;
    });

    const apiSessions: ScopedCache.ScopedCache<number, ManagedTsApiSession, LspError> =
      yield* ScopedCache.makeWith({
        // Holds two sessions at most, by what `retire` allows. Nothing is evicted: a session that timed out
        // gives up its pipe only once tsc owes it no answer.
        capacity: Number.POSITIVE_INFINITY,
        lookup: openApiSession,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      });

    const files = discoverProjectSourceFiles(projectRoot);
    const server: ActiveServer = {
      transport,
      projectSources: new Set(files),
      mapperEnabled,
      diagnosticRequests: yield* FiberMap.make<string, DiagnosticsAnswer>(),
      apiSessions,
      lookups,
    };
    yield* docCore.replayDocuments(transport, isLspSyncedFile);
    for (const anchor of discoverProjectAnchors(projectRoot, files)) {
      yield* docCore.withDocumentLock(
        anchor,
        docCore.openAnchor(transport, anchor, isLspSyncedFile),
      );
    }
    return server;
  });

  const getServer = Effect.fnUntraced(function* (): Effect.fn.Return<ActiveServer, LspError> {
    const current = yield* Ref.get(activeRef);
    if (current !== null) return current;
    const gate = yield* Ref.get(readyRef);
    return yield* Deferred.await(gate);
  });

  const withServer = <A>(
    run: (server: ActiveServer) => Effect.Effect<A, LspError>,
  ): Effect.Effect<A, LspError> =>
    Effect.gen(function* () {
      return yield* run(yield* getServer());
    }).pipe(
      Effect.retry({
        times: 2,
        while: (error) => error._tag === "LspClosedError",
      }),
    );

  const getApiSession = Effect.fn("ProjectLsp.getApiSession")(function* (
    server: ActiveServer,
  ): Effect.fn.Return<readonly [number, ManagedTsApiSession], LspError> {
    if (!Result.isSuccess(tsApiResult)) return yield* tsApiResult.failure;
    while (true) {
      if (isServerClosed(server)) {
        return yield* new LspClosedError({ reason: "language server closed" });
      }
      const key = server.lookups.session;
      const exit = yield* Effect.uninterruptibleMask((restore) =>
        Effect.exit(restore(ScopedCache.get(server.apiSessions, key))),
      );
      if (Exit.isFailure(exit)) {
        if (Cause.hasInterruptsOnly(exit.cause) && isServerClosed(server)) {
          return yield* new LspClosedError({ reason: "language server scope closed" });
        }
        return yield* Effect.failCause(exit.cause);
      }
      const session = exit.value;
      if (!Deferred.isDoneUnsafe(session.closed)) return [key, session];
      yield* ScopedCache.invalidateWhen(server.apiSessions, key, (cached) => cached === session);
    }
  });

  const withIsolatedDiskSnapshot = <A>(
    run: (snapshot: TsSnapshot, tsApi: TsApiModules, signal: AbortSignal) => Promise<A>,
  ): Effect.Effect<A, LspError> =>
    Effect.scoped(
      Effect.gen(function* () {
        const { api, compiler, tsApi } = yield* RcRef.get(diskSession);
        const openProjects = discoverDiskSnapshotTsconfigs(projectRoot);
        if (openProjects.length === 0) {
          return yield* Effect.failCause(diskFailure("No tsconfig for disk snapshot"));
        }
        const scan = async (signal: AbortSignal) => {
          await using snapshot = await api.createSnapshot({ openProjects });
          signal.throwIfAborted();
          return await run(snapshot, tsApi, signal);
        };
        return yield* Effect.callback<A, LspProtocolError | LspTimeoutError>((resume, signal) => {
          const done = scan(signal).then(
            (value) => resume(Effect.succeed(value)),
            (error) => {
              if (!signal.aborted) return resume(Effect.failCause(diskFailure(error)));
              if (error !== signal.reason) return diskFailure(error);
            },
          );
          // A superseded scan may return its session for reuse. On shutdown, or if tsc stalls
          // opening, reading or releasing a snapshot, stop it to settle all pending requests.
          const drain = Effect.promise(() => done);
          const stop = compiler
            .kill()
            .pipe(
              Effect.andThen(RcRef.invalidate(diskSession)),
              Effect.andThen(drain),
              Effect.asVoid,
            );
          return Effect.gen(function* () {
            if (lspScope.state._tag === "Closed") return yield* stop;
            const failure = yield* drain.pipe(
              Effect.timeoutOrElse({ duration: TSC_SHUTDOWN_GRACE, orElse: () => stop }),
            );
            if (failure) {
              log.warn("disk compiler failed while cancelling a scan: {error}", {
                error: Cause.pretty(failure),
              });
              yield* RcRef.invalidate(diskSession);
            }
          });
        }).pipe(Effect.raceFirst(Effect.flatMap(Deferred.await(compiler.givenUp), Effect.fail)));
      }),
    ).pipe(
      Effect.onError((cause) =>
        Cause.hasInterruptsOnly(cause) ? Effect.void : RcRef.invalidate(diskSession),
      ),
      // Manual rescans and overlay scans share the project's lifetime with background scans.
      Effect.forkIn(lspScope),
      (acquire) => Effect.acquireUseRelease(acquire, Fiber.join, Fiber.interrupt),
    );

  const applyControlledConfig = Effect.fnUntraced(function* (): Effect.fn.Return<
    AppliedControlledConfig,
    LspProtocolError
  > {
    if (!contentMapperWanted) {
      controlledMapperActive = false;
      controlledContentFiles = [];
      yield* SubscriptionRef.set(contentMapperStatus, { mode: "disabled" });
      return {
        mode: "disabled" as const,
        changedFiles: [] as readonly {
          readonly file: string;
          readonly kind: "created" | "changed";
        }[],
      };
    }
    const setup = yield* ensureControlledLspConfig(
      projectRoot,
      allowedMapperDirs !== undefined ? { allowedMapperDirs } : undefined,
    ).pipe(
      Effect.mapError(
        (error: ControlledConfigError) =>
          new LspProtocolError({
            method: "ensureControlledLspConfig",
            code: -32603,
            detail: error.message,
          }),
      ),
    );
    if (setup.mode === "controlled-mapper") {
      controlledMapperActive = true;
      controlledContentFiles = [
        ...setup.contentFiles.tables,
        ...setup.contentFiles.messages,
        ...setup.contentFiles.scenes,
        ...setup.contentFiles.prefabs,
      ];
      yield* SubscriptionRef.set(contentMapperStatus, { mode: "controlled-mapper" });
      return { mode: "controlled-mapper" as const, changedFiles: setup.changedFiles };
    }
    controlledMapperActive = false;
    controlledContentFiles = [];
    const reason = setup.audit.violations.map((v) => `${v.configPath}: ${v.reason}`).join("; ");
    yield* SubscriptionRef.set(contentMapperStatus, { mode: "fallback-disk", reason });
    log.warn("controlled content mapper disabled; using fallback-disk mode: {reason}", {
      reason,
    });
    return {
      mode: "fallback-disk" as const,
      changedFiles: [] as readonly {
        readonly file: string;
        readonly kind: "created" | "changed";
      }[],
    };
  });

  const start = Effect.fnUntraced(function* (
    hooks: SupervisorLifecycleHooks,
  ): Effect.fn.Return<void, never, Scope.Scope> {
    if (!Result.isSuccess(resolvedResult)) return;

    /** Puts a server into service: whoever waits for one gets it. */
    const publish = Effect.fnUntraced(function* (server: ActiveServer) {
      yield* Ref.set(activeRef, server);
      yield* SubscriptionRef.update(lspGeneration, (g) => g + 1);
      yield* SubscriptionRef.set(state, { status: "ready" });
      yield* hooks.onServerPublished();
      yield* Deferred.succeed(yield* Ref.get(readyRef), server);
    });

    /** Takes the server out of service: whoever asks from now on waits for the next one. */
    const withdraw = Effect.gen(function* () {
      yield* Ref.set(activeRef, null);
      yield* Ref.set(readyRef, yield* Deferred.make<ActiveServer, LspError>());
      yield* hooks.onServerWithdrawn();
    });

    /**
     * One tsc, from its start to its end, in a scope that holds all of it. Returns why a tsc that came into
     * service is over, and fails with why one never did.
     *
     * A service that closes interrupts this while tsc is in service: tsc leaves service and its scope closes,
     * which asks it to shut down. A tsc that is over on its own account leaves service first as well, so the
     * requests that its end fails are tried again on its successor and not on it; then the process ends, and
     * only then its connections close, with the scope.
     */
    const runServer = Effect.fnUntraced(function* (): Effect.fn.Return<
      LspClosedError,
      LspError,
      Scope.Scope
    > {
      const prevMode = controlledMapperActive;
      const configSetup = yield* applyControlledConfig();
      const mapperEnabled = configSetup.mode === "controlled-mapper";
      if (prevMode !== mapperEnabled) {
        hooks.onMapperModeChanged();
      }
      const configAnswered = yield* Deferred.make<void>();
      const transport = yield* startLspTransport({
        executable: resolved.executable,
        cwd: projectRoot,
        onServerRequest: (method, params) => {
          if (method === "workspace/configuration") {
            const items =
              Predicate.isObject(params) && "items" in params && Array.isArray(params.items)
                ? (params.items as readonly { readonly section?: unknown }[])
                : [];
            const sectionPref = mapperEnabled
              ? { ...LSP_USER_PREFERENCES, customConfigFileName: CONTROLLED_TSCONFIG_NAME }
              : LSP_USER_PREFERENCES;
            const response =
              items.length === 0
                ? [sectionPref, LSP_USER_PREFERENCES, LSP_USER_PREFERENCES, {}]
                : items.map((item) => {
                    const sec = typeof item?.section === "string" ? item.section : "";
                    return sec === "js/ts" || sec === "typescript"
                      ? sectionPref
                      : LSP_USER_PREFERENCES;
                  });
            if (mapperEnabled) {
              Deferred.doneUnsafe(configAnswered, Effect.void);
            }
            return response;
          }
          return null;
        },
      });
      /** This process is over when it exits, or when the host gives it up. */
      const over = Effect.raceFirst(
        Deferred.await(transport.exited).pipe(
          Effect.map(
            (code) =>
              new LspClosedError({
                reason: `exited unexpectedly with code ${code ?? "signal"}`,
              }),
          ),
        ),
        Deferred.await(transport.givenUp),
      );
      const server = yield* initializeServer(transport, configAnswered, mapperEnabled).pipe(
        Effect.raceFirst(Effect.flatMap(over, Effect.fail)),
      );
      const ended = yield* Effect.acquireUseRelease(
        publish(server),
        () =>
          // Diagnostics start on their own once tsc serves; a failure is logged and leaves tsc in service.
          Effect.forkScoped(
            pullDiagnosticsWith(server).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  log.warn("diagnostic refresh failed: {error}", { error: String(error) });
                }),
              ),
            ),
          ).pipe(Effect.andThen(over)),
        () => withdraw,
      );
      // A tsc that was given up may still run. It ends before its connections close: 7.0.2 panics when it
      // answers on an API pipe that its client left.
      yield* transport.kill();
      return ended;
    });

    // Non-blocking background supervisor: runs one tsc after another, with a bounded exponential backoff
    // between them, for as long as the restarts stay within their intensity: at most `maxRestarts` within
    // `restartWindowMs`. What tsc was doing as it ended, and what it served before, count for nothing. The
    // service's scope owns the supervisor, so a closing service interrupts it, and with it the tsc that runs:
    // nothing here then takes that end for a failure.
    const supervise = Effect.gen(function* () {
      const monotonicMs = Effect.map(Clock.monotonicTimeNanos, (nanos) =>
        Number(nanos / 1_000_000n),
      );
      /** When tsc was restarted within the window. */
      let restarts: number[] = [];
      while (true) {
        const ended = yield* Effect.scoped(runServer()).pipe(
          Effect.catch((error) => Effect.succeed(error)),
        );
        const now = yield* monotonicMs;
        restarts = restarts.filter((at) => now - at < restartWindowMs);
        if (restarts.length >= maxRestarts) return yield* Effect.fail(ended);
        log.warn("TypeScript LSP ended ({error}); restarting", { error: ended.message });
        yield* SubscriptionRef.set(state, { status: "restarting", reason: ended.message });
        yield* Effect.sleep(
          Duration.millis(
            Math.min(restartBaseDelayMs * 2 ** restarts.length, MAX_RESTART_DELAY_MS),
          ),
        );
        restarts.push(yield* monotonicMs);
      }
    });

    yield* Effect.forkScoped(
      supervise.pipe(
        // However the supervisor ends, no server comes any more, and whoever waits for one learns why.
        Effect.onError((cause) =>
          Effect.gen(function* () {
            const gate = yield* Ref.get(readyRef);
            if (Cause.hasInterruptsOnly(cause)) {
              yield* Deferred.fail(gate, new LspClosedError({ reason: "LSP service shut down" }));
              return;
            }
            const error = Cause.squash(cause);
            const reason = error instanceof Error ? error.message : String(error);
            log.error("TypeScript LSP unavailable: {error}", { error: Cause.pretty(cause) });
            yield* hooks.onServerUnavailable(reason);
            yield* SubscriptionRef.set(state, { status: "unavailable", reason });
            yield* Deferred.failCause(gate, cause);
          }),
        ),
      ),
    );
  });

  const currentPid = () =>
    Ref.get(activeRef).pipe(Effect.map((active) => active?.transport.pid ?? null));

  return {
    state,
    contentMapperStatus,
    diagnostics,
    lspGeneration,
    activeRef,
    isLspSyncedFile,
    isControlledMapperActive,
    getControlledContentFiles,
    request,
    publishDiagnostics,
    deleteDiagnosticsForFile,
    pullDiagnosticsWith,
    scheduleSingleFileDiagnostics,
    scheduleContentImpactDiagnostics,
    getServer,
    withServer,
    getApiSession,
    withIsolatedDiskSnapshot,
    applyControlledConfig,
    start,
    currentPid,
  };
});
