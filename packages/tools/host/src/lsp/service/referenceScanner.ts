import { resolve } from "node:path";
import { logger } from "@takten/log";
import {
  Cause,
  Duration,
  Effect,
  Exit,
  FiberHandle,
  Result,
  Scope,
  Semaphore,
  SubscriptionRef,
} from "effect";

import { MAX_CODE_FILE_BYTES, readRegularFileUtf8 } from "../../pathPolicy";
import { isContentMappedFile, isTsLspFile, type LspDocumentTable } from "../documents";
import {
  collectConfigFileHashes,
  diffConfigHashes,
  discoverDiskSnapshotTsconfigs,
  makeLifecycleSnapshot,
  scanCodeReferencesInSnapshot,
  verifySnapshotAgainstDisk,
} from "../references";
import type { TsApiModules } from "../tsApi";
import type {
  CodeRefScanActivity,
  DiskFreshnessResult,
  LspError,
  LspExecutableError,
  LspLiveOverlayState,
  ReferenceScanContext,
  SyncBatchTicket,
  TsCodeRefSnapshot,
} from "../types";
import type { EnginePackageDirs, LspPathHelpers, ResolvedTscExecutable } from "./helpers";
import type { LspSupervisor, SupervisorLifecycleHooks } from "./supervisor";

const log = logger("lsp");

export interface CreateReferenceScannerOptions {
  readonly projectRoot: string;
  readonly enableReferenceScanning: boolean | undefined;
  readonly referenceScanDebounceMs: number;
  readonly hasCustomDebounceOption: boolean;
  readonly referenceScanContext: ReferenceScanContext | undefined;
  readonly hasCustomTsApiLoader: boolean;
  readonly resolvedResult: Result.Result<ResolvedTscExecutable, LspExecutableError>;
  readonly tsApiResult: Result.Result<TsApiModules, LspExecutableError>;
  readonly engineDirs: EnginePackageDirs;
  readonly docTable: LspDocumentTable;
  readonly paths: LspPathHelpers;
  readonly supervisor: LspSupervisor;
}

export interface ReferenceScanner {
  readonly codeReferences: SubscriptionRef.SubscriptionRef<TsCodeRefSnapshot>;
  readonly acquireSyncBatch: () => Effect.Effect<SyncBatchTicket, never, Scope.Scope>;
  readonly withSyncBatch: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>;
  readonly setReferenceScanContext: (context: ReferenceScanContext) => Effect.Effect<void>;
  readonly scanCodeReferences: (
    context?: ReferenceScanContext,
  ) => Effect.Effect<TsCodeRefSnapshot, LspError>;
  readonly verifyCodeReferencesFresh: (
    snapshot?: TsCodeRefSnapshot,
  ) => Effect.Effect<DiskFreshnessResult>;
  readonly ensureLiveOverlayReferences: () => Effect.Effect<TsCodeRefSnapshot | null, LspError>;
  readonly getLiveOverlayState: () => LspLiveOverlayState;
  readonly isEnabled: () => boolean;
  readonly getSyncedConfigHashes: () => Readonly<Record<string, string>>;
  readonly updateSyncedConfigHashes: (
    notifiedConfigFiles: ReadonlySet<string>,
    notifiedTsconfig: boolean,
    preNotifyConfigs: Readonly<Record<string, string>>,
  ) => void;
  readonly bumpLiveOverlay: () => void;
  readonly runWithSyncBatchTracking: <A>(
    effect: Effect.Effect<A, LspError>,
  ) => Effect.Effect<A, LspError>;
  readonly lifecycleHooks: SupervisorLifecycleHooks;
}

export const createReferenceScanner = Effect.fnUntraced(function* (
  options: CreateReferenceScannerOptions,
): Effect.fn.Return<ReferenceScanner, never, Scope.Scope> {
  const {
    projectRoot,
    enableReferenceScanning,
    referenceScanDebounceMs,
    hasCustomDebounceOption,
    referenceScanContext,
    hasCustomTsApiLoader,
    resolvedResult,
    tsApiResult,
    engineDirs,
    docTable,
    paths,
    supervisor,
  } = options;

  let refScanEnabled = Boolean(
    enableReferenceScanning || referenceScanContext !== undefined || hasCustomDebounceOption,
  );
  let referenceContext: ReferenceScanContext | undefined = referenceScanContext;
  const discoveredTables = new Set<string>(Object.keys(referenceContext?.tables ?? {}));
  let refEpoch = 0;
  let refSemanticRevision = 0;
  let refLspReady = false;
  let refNotifyFailure: string | null = null;
  /** Config hashes (`tsconfig*.json`, `package.json`) that the active `tsc --lsp` has loaded/synced. */
  let syncedConfigHashes: Record<string, string> = {};
  let liveOverlayRevision = 0;
  let liveOverlayScannedRevision = 0;
  let liveOverlayEpoch = 0;
  let liveOverlaySnapshot: TsCodeRefSnapshot | null = null;

  const bumpLiveOverlay = (): void => {
    liveOverlayRevision += 1;
    liveOverlaySnapshot = null;
    if (!docTable.hasDirtyTsDocuments()) {
      liveOverlayScannedRevision = liveOverlayRevision;
    }
  };

  const activeTickets = new Set<symbol>();
  let nextScanAttemptId = 0;
  let activeScanAttemptId: number | null = null;
  let refPublicationSeq = 0;
  const stampPublishedSnapshot = (snapshot: TsCodeRefSnapshot): TsCodeRefSnapshot => ({
    ...snapshot,
    publicationSeq: ++refPublicationSeq,
  });

  const refScanHandle = yield* FiberHandle.make<void, never>();
  const refScanSemaphore = Semaphore.makeUnsafe(1);

  const codeReferences = yield* SubscriptionRef.make<TsCodeRefSnapshot>(
    stampPublishedSnapshot(
      makeLifecycleSnapshot(
        "unavailable",
        0,
        0,
        [...discoveredTables].sort(),
        Result.isSuccess(resolvedResult) ? "LSP starting" : resolvedResult.failure.message,
        "idle",
      ),
    ),
  );

  const knownTableNames = (): readonly string[] => {
    if (referenceContext?.tables) {
      for (const name of Object.keys(referenceContext.tables)) discoveredTables.add(name);
    }
    return [...discoveredTables].sort();
  };

  const publishRefLifecycle = (
    status: "stale" | "unavailable",
    reason?: string,
    activity: CodeRefScanActivity = "idle",
  ) =>
    SubscriptionRef.set(
      codeReferences,
      stampPublishedSnapshot(
        makeLifecycleSnapshot(
          status,
          refSemanticRevision,
          refEpoch,
          knownTableNames(),
          reason,
          activity,
        ),
      ),
    );

  const checkConfigSyncReason = (): string | null => {
    const disk = collectConfigFileHashes(projectRoot);
    const diff = diffConfigHashes(syncedConfigHashes, disk.fileHashes);
    if (
      disk.unreadablePaths.length === 0 &&
      diff.changed.length === 0 &&
      diff.added.length === 0 &&
      diff.removed.length === 0
    ) {
      return null;
    }
    const parts: string[] = [];
    if (disk.unreadablePaths.length > 0) {
      parts.push(`unreadable: ${disk.unreadablePaths.join(", ")}`);
    }
    if (diff.added.length > 0) parts.push(`added: ${diff.added.join(", ")}`);
    if (diff.removed.length > 0) parts.push(`removed: ${diff.removed.join(", ")}`);
    if (diff.changed.length > 0) parts.push(`changed: ${diff.changed.join(", ")}`);
    return `Project configuration diverged from LSP baseline (${parts.join("; ")})`;
  };

  const isCurrentScanAttempt = (targetRevision: number, targetEpoch: number): boolean =>
    targetRevision === refSemanticRevision &&
    targetEpoch === refEpoch &&
    activeTickets.size === 0 &&
    refLspReady &&
    refNotifyFailure === null;

  const runReferenceScanOnce = Effect.fn("ProjectLsp.runReferenceScanOnce")(function* (
    targetRevision: number,
    targetEpoch: number,
  ): Effect.fn.Return<TsCodeRefSnapshot, LspError> {
    if (!Result.isSuccess(tsApiResult)) {
      if (targetEpoch === refEpoch && targetRevision === refSemanticRevision) {
        yield* publishRefLifecycle("unavailable", tsApiResult.failure.message, "idle");
      }
      return yield* tsApiResult.failure;
    }
    const configDriftBefore = checkConfigSyncReason();
    if (configDriftBefore !== null) {
      if (targetRevision === refSemanticRevision && targetEpoch === refEpoch) {
        yield* publishRefLifecycle("stale", configDriftBefore, "idle");
      }
      return yield* SubscriptionRef.get(codeReferences);
    }
    const tsApi = tsApiResult.success;
    const ctx = referenceContext;
    const baselineConfig = { ...syncedConfigHashes };
    const hasActiveContentMapping =
      supervisor.getControlledContentFiles().length > 0 ||
      docTable.replayEntries().some((entry) => isContentMappedFile(entry.file));
    const useIsolatedDiskScanner =
      supervisor.isControlledMapperActive() &&
      hasActiveContentMapping &&
      !hasCustomTsApiLoader &&
      discoverDiskSnapshotTsconfigs(projectRoot).length > 0;

    yield* refScanSemaphore.withPermit(
      Effect.uninterruptibleMask((restore) => {
        let ownedAttemptId: number | null = null;
        return Effect.gen(function* () {
          if (!isCurrentScanAttempt(targetRevision, targetEpoch)) {
            return;
          }
          const attemptId = ++nextScanAttemptId;
          ownedAttemptId = attemptId;
          activeScanAttemptId = attemptId;
          const executeScan = useIsolatedDiskScanner
            ? supervisor.withIsolatedDiskSnapshot((snapshot, diskTsApi, signal) =>
                scanCodeReferencesInSnapshot({
                  projectRoot,
                  tsApi: diskTsApi,
                  snapshot,
                  revision: targetRevision,
                  epoch: targetEpoch,
                  engineDirs,
                  toDisplayPath: paths.toDisplayFsPath,
                  context: ctx,
                  syncedConfigHashes: baselineConfig,
                  signal,
                }),
              )
            : supervisor.withServer((server) =>
                Effect.gen(function* () {
                  const [key, session] = yield* supervisor.getApiSession(server);
                  const result = yield* session.withSnapshot(async (snapshot, signal) => {
                    const openTsFiles = docTable.openTsEditorFiles();
                    if (openTsFiles.length === 0) {
                      return scanCodeReferencesInSnapshot({
                        projectRoot,
                        tsApi,
                        snapshot,
                        revision: targetRevision,
                        epoch: targetEpoch,
                        engineDirs,
                        toDisplayPath: paths.toDisplayFsPath,
                        context: ctx,
                        syncedConfigHashes: baselineConfig,
                        signal,
                      });
                    }
                    // Isolate disk reference scanning from interactive `didChange` overlays so live editor
                    // typing never pollutes disk `codeReferences` or vice-versa.
                    const tsFs = tsApi.fs ?? (await import("typescript/fs"));
                    const entries: Array<[string, string]> = [];
                    const removedPaths: string[] = [];
                    for (const relFile of openTsFiles) {
                      const absPath = resolve(projectRoot, relFile);
                      const diskRead = readRegularFileUtf8(absPath, MAX_CODE_FILE_BYTES, relFile);
                      if (Result.isSuccess(diskRead)) {
                        entries.push([absPath, diskRead.success]);
                      } else if (diskRead.failure.reason === "not-found") {
                        removedPaths.push(absPath);
                      }
                    }
                    const diskLayer = tsFs.createFileSystemLayer(
                      entries,
                      removedPaths.length > 0 ? { removedPaths } : undefined,
                    );
                    const diskSnapshot = await snapshot.update({
                      fileSystem: diskLayer,
                      ensurePrograms: true,
                    });
                    try {
                      return await scanCodeReferencesInSnapshot({
                        projectRoot,
                        tsApi,
                        snapshot: diskSnapshot,
                        revision: targetRevision,
                        epoch: targetEpoch,
                        engineDirs,
                        toDisplayPath: paths.toDisplayFsPath,
                        context: ctx,
                        syncedConfigHashes: baselineConfig,
                        signal,
                      });
                    } finally {
                      await diskSnapshot.dispose().catch(() => undefined);
                    }
                  });
                  if (server.lookups.session === key) server.lookups.suspect = false;
                  return result;
                }),
              );

          const result = yield* restore(
            Effect.gen(function* () {
              yield* publishRefLifecycle("stale", "Scanning code references", "scanning");
              return yield* executeScan;
            }),
          );

          // Claim settlement synchronously inside `onExit`/normal completion paths; keep state update atomic.
          if (activeScanAttemptId !== attemptId) return;
          const configDriftAfter = checkConfigSyncReason();
          if (configDriftAfter !== null) {
            activeScanAttemptId = null;
            if (targetRevision === refSemanticRevision && targetEpoch === refEpoch) {
              yield* publishRefLifecycle("stale", configDriftAfter, "idle");
            }
            return;
          }
          if (!isCurrentScanAttempt(targetRevision, targetEpoch)) {
            // Never publish a stale scan result once revision, epoch, or ticket state moved on.
            activeScanAttemptId = null;
            return;
          }
          activeScanAttemptId = null;
          for (const table of Object.keys(result.tablesCoverage)) {
            discoveredTables.add(table);
          }
          yield* SubscriptionRef.set(codeReferences, stampPublishedSnapshot(result));
        }).pipe(
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              if (
                Exit.isSuccess(exit) ||
                ownedAttemptId === null ||
                activeScanAttemptId !== ownedAttemptId
              ) {
                return;
              }
              activeScanAttemptId = null;

              if (Cause.hasInterruptsOnly(exit.cause)) {
                if (isCurrentScanAttempt(targetRevision, targetEpoch)) {
                  yield* publishRefLifecycle("stale", "Code reference scan cancelled", "idle");
                }
                return;
              }

              const error = Cause.squash(exit.cause);
              const message = error instanceof Error ? error.message : String(error);
              if (targetEpoch === refEpoch && targetRevision === refSemanticRevision) {
                log.warn("code reference scan failed: {error}", { error: message });
                yield* publishRefLifecycle("unavailable", message, "idle");
              }
            }),
          ),
        );
      }),
    );
    return yield* SubscriptionRef.get(codeReferences);
  });

  const scheduleCodeRefScan = Effect.gen(function* () {
    if (!refScanEnabled || activeTickets.size > 0 || !refLspReady || refNotifyFailure !== null) {
      return;
    }
    const targetRevision = refSemanticRevision;
    const targetEpoch = refEpoch;
    yield* FiberHandle.run(
      refScanHandle,
      Effect.gen(function* () {
        if (referenceScanDebounceMs > 0) {
          yield* Effect.sleep(Duration.millis(referenceScanDebounceMs));
        }
        if (!isCurrentScanAttempt(targetRevision, targetEpoch)) {
          return;
        }
        yield* runReferenceScanOnce(targetRevision, targetEpoch).pipe(Effect.ignore);
      }),
    );
  });

  const acquireSyncBatch = (): Effect.Effect<SyncBatchTicket, never, Scope.Scope> =>
    Effect.acquireRelease(
      Effect.gen(function* () {
        refScanEnabled = true;
        const ticketEpoch = refEpoch;
        const token = Symbol("sync-batch");
        activeTickets.add(token);
        refSemanticRevision += 1;
        const ticketRevision = refSemanticRevision;
        yield* FiberHandle.clear(refScanHandle);
        if (refLspReady && refNotifyFailure === null) {
          yield* publishRefLifecycle("stale", "sync batch in progress", "scanning");
        }
        let released = false;
        const release = Effect.fn("ProjectLsp.releaseSyncBatch")(function* () {
          if (released) return;
          released = true;
          if (ticketEpoch !== refEpoch) return;
          activeTickets.delete(token);
          if (activeTickets.size === 0 && refLspReady && refNotifyFailure === null) {
            yield* scheduleCodeRefScan;
          }
        });
        return {
          revision: ticketRevision,
          epoch: ticketEpoch,
          release,
        } satisfies SyncBatchTicket;
      }),
      (ticket) => ticket.release(),
    );

  const withSyncBatch = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.scoped(acquireSyncBatch().pipe(Effect.andThen(effect)));

  const applyReferenceContext = Effect.fnUntraced(function* (context: ReferenceScanContext) {
    refScanEnabled = true;
    referenceContext = context;
    refSemanticRevision += 1;
    bumpLiveOverlay();
    yield* FiberHandle.clear(refScanHandle);
    if (refLspReady && refNotifyFailure === null) {
      yield* publishRefLifecycle("stale", "reference scan context updated", "scanning");
    }
  });

  const ensureLiveOverlayReferences = Effect.fn("ProjectLsp.ensureLiveOverlayReferences")(
    function* (): Effect.fn.Return<TsCodeRefSnapshot | null, LspError> {
      if (!docTable.hasDirtyTsDocuments()) {
        liveOverlayScannedRevision = liveOverlayRevision;
        liveOverlaySnapshot = null;
        return null;
      }
      if (!Result.isSuccess(tsApiResult)) return yield* tsApiResult.failure;
      if (
        liveOverlaySnapshot !== null &&
        liveOverlayScannedRevision === liveOverlayRevision &&
        liveOverlayEpoch === refEpoch &&
        liveOverlaySnapshot.status !== "stale"
      ) {
        return liveOverlaySnapshot;
      }
      const tsApi = tsApiResult.success;
      const ctx = referenceContext;
      const baselineConfig = { ...syncedConfigHashes };
      const targetRevision = liveOverlayRevision;
      const targetEpoch = refEpoch;
      const useIsolatedOverlay =
        supervisor.isControlledMapperActive() &&
        !hasCustomTsApiLoader &&
        discoverDiskSnapshotTsconfigs(projectRoot).length > 0;
      const scanned = yield* refScanSemaphore.withPermit(
        useIsolatedOverlay
          ? supervisor.withIsolatedDiskSnapshot(async (baseSnapshot, diskTsApi, signal) => {
              const dirtyEntries: Array<[string, string]> = [];
              for (const entry of docTable.replayEntries()) {
                if (entry.kind === "editor-open" && entry.dirty && isTsLspFile(entry.file)) {
                  dirtyEntries.push([resolve(projectRoot, entry.file), entry.text]);
                }
              }
              if (dirtyEntries.length === 0) {
                return scanCodeReferencesInSnapshot({
                  projectRoot,
                  tsApi: diskTsApi,
                  snapshot: baseSnapshot,
                  revision: targetRevision,
                  epoch: targetEpoch,
                  engineDirs,
                  toDisplayPath: paths.toDisplayFsPath,
                  context: ctx,
                  syncedConfigHashes: baselineConfig,
                  signal,
                });
              }
              const tsFs = diskTsApi.fs ?? (await import("typescript/fs"));
              const overlayLayer = tsFs.createFileSystemLayer(dirtyEntries);
              const overlaySnapshot = await baseSnapshot.update({
                fileSystem: overlayLayer,
                ensurePrograms: true,
              });
              try {
                return await scanCodeReferencesInSnapshot({
                  projectRoot,
                  tsApi: diskTsApi,
                  snapshot: overlaySnapshot,
                  revision: targetRevision,
                  epoch: targetEpoch,
                  engineDirs,
                  toDisplayPath: paths.toDisplayFsPath,
                  context: ctx,
                  syncedConfigHashes: baselineConfig,
                  signal,
                });
              } finally {
                await overlaySnapshot.dispose().catch(() => undefined);
              }
            })
          : supervisor.withServer((server) =>
              Effect.gen(function* () {
                const [key, session] = yield* supervisor.getApiSession(server);
                const result = yield* session.withSnapshot((snapshot, signal) =>
                  scanCodeReferencesInSnapshot({
                    projectRoot,
                    tsApi,
                    snapshot,
                    revision: targetRevision,
                    epoch: targetEpoch,
                    engineDirs,
                    toDisplayPath: paths.toDisplayFsPath,
                    context: ctx,
                    syncedConfigHashes: baselineConfig,
                    signal,
                  }),
                );
                if (server.lookups.session === key) server.lookups.suspect = false;
                return result;
              }),
            ),
      );
      if (targetRevision === liveOverlayRevision && targetEpoch === refEpoch) {
        liveOverlaySnapshot = scanned;
        liveOverlayScannedRevision = targetRevision;
        liveOverlayEpoch = targetEpoch;
      }
      return liveOverlaySnapshot ?? scanned;
    },
  );

  const getLiveOverlayState = (): LspLiveOverlayState => {
    const hasDirtyTs = docTable.hasDirtyTsDocuments();
    if (!hasDirtyTs) {
      return { hasDirtyTs: false, fresh: true, snapshot: null };
    }
    const fresh =
      refLspReady &&
      liveOverlaySnapshot !== null &&
      liveOverlayScannedRevision === liveOverlayRevision &&
      liveOverlayEpoch === refEpoch;
    return { hasDirtyTs: true, fresh, snapshot: liveOverlaySnapshot };
  };

  const setReferenceScanContext = Effect.fn("ProjectLsp.setReferenceScanContext")(function* (
    context: ReferenceScanContext,
  ) {
    yield* applyReferenceContext(context);
    if (refLspReady && refNotifyFailure === null && activeTickets.size === 0) {
      yield* scheduleCodeRefScan;
    }
  });

  const scanCodeReferences = Effect.fn("ProjectLsp.scanCodeReferences")(function* (
    overrideContext?: ReferenceScanContext,
  ): Effect.fn.Return<TsCodeRefSnapshot, LspError> {
    refScanEnabled = true;
    if (overrideContext !== undefined) {
      yield* applyReferenceContext(overrideContext);
    }
    yield* supervisor.getServer();
    if (activeTickets.size > 0) {
      return yield* SubscriptionRef.get(codeReferences);
    }
    refNotifyFailure = null;
    yield* FiberHandle.clear(refScanHandle);
    const targetRevision = refSemanticRevision;
    const targetEpoch = refEpoch;
    return yield* runReferenceScanOnce(targetRevision, targetEpoch);
  });

  const verifyCodeReferencesFresh = Effect.fn("ProjectLsp.verifyCodeReferencesFresh")(function* (
    snapshotOverride?: TsCodeRefSnapshot,
  ): Effect.fn.Return<DiskFreshnessResult> {
    const latest = yield* SubscriptionRef.get(codeReferences);
    const current = snapshotOverride ?? latest;
    if (!refLspReady || refNotifyFailure !== null || current.status === "unavailable") {
      return {
        fresh: false,
        status: "unavailable",
        reason: refNotifyFailure ?? current.reason ?? "LSP is unavailable",
        changedFiles: [],
        addedFiles: [],
        removedFiles: [],
        unreadablePaths: [],
      };
    }
    if (
      activeTickets.size > 0 ||
      current.status === "stale" ||
      current.revision !== refSemanticRevision ||
      current.epoch !== refEpoch
    ) {
      if (snapshotOverride === undefined && latest.status !== "stale") {
        yield* publishRefLifecycle("stale", "code reference snapshot is behind current sync state");
      }
      return {
        fresh: false,
        status: "stale",
        reason:
          activeTickets.size > 0
            ? "sync batch is still in progress"
            : "code reference snapshot is stale",
        changedFiles: [],
        addedFiles: [],
        removedFiles: [],
        unreadablePaths: [],
      };
    }
    const diskCheck = verifySnapshotAgainstDisk(
      projectRoot,
      current,
      referenceContext?.managedFiles,
    );
    if (!diskCheck.fresh) {
      refSemanticRevision += 1;
      yield* FiberHandle.clear(refScanHandle);
      const canRescan =
        refScanEnabled && activeTickets.size === 0 && refLspReady && refNotifyFailure === null;
      const activity: CodeRefScanActivity =
        refScanEnabled && refLspReady && refNotifyFailure === null ? "scanning" : "idle";
      yield* publishRefLifecycle("stale", diskCheck.reason, activity);
      if (canRescan) {
        yield* scheduleCodeRefScan;
      }
    }
    return diskCheck;
  });

  const isEnabled = (): boolean => refScanEnabled;
  const getSyncedConfigHashes = (): Readonly<Record<string, string>> => syncedConfigHashes;

  const updateSyncedConfigHashes = (
    notifiedConfigFiles: ReadonlySet<string>,
    notifiedTsconfig: boolean,
    preNotifyConfigs: Readonly<Record<string, string>>,
  ): void => {
    for (const rel of notifiedConfigFiles) {
      const nextHash = preNotifyConfigs[rel];
      if (nextHash === undefined) delete syncedConfigHashes[rel];
      else syncedConfigHashes[rel] = nextHash;
    }
    if (notifiedTsconfig) {
      // Add newly referenced `extends` targets (and drop unreferenced ones) without masking
      // unnotified edits to already-tracked config files.
      for (const [file, hash] of Object.entries(preNotifyConfigs)) {
        if (!(file in syncedConfigHashes)) syncedConfigHashes[file] = hash;
      }
      for (const file of Object.keys(syncedConfigHashes)) {
        if (!(file in preNotifyConfigs)) delete syncedConfigHashes[file];
      }
    }
  };

  const runWithSyncBatchTracking = <A>(
    effect: Effect.Effect<A, LspError>,
  ): Effect.Effect<A, LspError> =>
    Effect.suspend(() => {
      if (!refScanEnabled) return effect;
      return withSyncBatch(
        Effect.gen(function* () {
          refNotifyFailure = null;
          return yield* effect.pipe(
            Effect.tapError((error) =>
              Effect.gen(function* () {
                refNotifyFailure = error.message;
                yield* publishRefLifecycle("unavailable", error.message);
              }),
            ),
          );
        }),
      );
    });

  const lifecycleHooks: SupervisorLifecycleHooks = {
    onServerPublished: () =>
      Effect.gen(function* () {
        refEpoch += 1;
        activeTickets.clear();
        refSemanticRevision += 1;
        refLspReady = true;
        refNotifyFailure = null;
        syncedConfigHashes = { ...collectConfigFileHashes(projectRoot).fileHashes };
        bumpLiveOverlay();
        yield* FiberHandle.clear(refScanHandle);
        yield* publishRefLifecycle(
          "stale",
          "LSP ready; waiting for code reference scan",
          refScanEnabled ? "scanning" : "idle",
        );
        yield* scheduleCodeRefScan;
      }),
    onServerWithdrawn: () =>
      Effect.gen(function* () {
        refEpoch += 1;
        activeTickets.clear();
        refLspReady = false;
        bumpLiveOverlay();
        yield* FiberHandle.clear(refScanHandle);
        yield* publishRefLifecycle("unavailable", "LSP restarting or stopped");
      }),
    onServerUnavailable: (reason) =>
      Effect.gen(function* () {
        refEpoch += 1;
        activeTickets.clear();
        refLspReady = false;
        yield* FiberHandle.clear(refScanHandle);
        yield* publishRefLifecycle("unavailable", reason);
      }),
    onMapperModeChanged: () => {
      bumpLiveOverlay();
    },
  };

  return {
    codeReferences,
    acquireSyncBatch,
    withSyncBatch,
    setReferenceScanContext,
    scanCodeReferences,
    verifyCodeReferencesFresh,
    ensureLiveOverlayReferences,
    getLiveOverlayState,
    isEnabled,
    getSyncedConfigHashes,
    updateSyncedConfigHashes,
    bumpLiveOverlay,
    runWithSyncBatchTracking,
    lifecycleHooks,
  };
});
