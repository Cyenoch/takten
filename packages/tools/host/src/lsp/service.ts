import { existsSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { Context, Effect, Layer, Result, Scope, Stream, SubscriptionRef } from "effect";

import { ENGINE_ROOT, enginePackages } from "../enginePackages";
import type { FileIdentity } from "../pathPolicy";
import { LspDocumentTable, type LspContentChange, type LspDocState } from "./documents";
import { resolveTscExecutable } from "./resolveTsc";
import { createDocSessions, createDocumentCore } from "./service/docSessions";
import {
  createPathHelpers,
  DEFAULT_LOOKUP_DEADLINE_MS,
  DEFAULT_MAX_RESTARTS,
  DEFAULT_REFERENCE_SCAN_DEBOUNCE_MS,
  DEFAULT_RESPONSE_DEADLINE_MS,
  DEFAULT_RESTART_BASE_DELAY_MS,
  DEFAULT_RESTART_WINDOW_MS,
  LSP_USER_PREFERENCES,
  resolveEnginePackageDirs,
} from "./service/helpers";
import { createLspProviders } from "./service/providers";
import { createReferenceScanner } from "./service/referenceScanner";
import { createLspSupervisor } from "./service/supervisor";
import { loadTsApi, type TsApiModules } from "./tsApi";
import type {
  CodeComponentInfo,
  CodeDiagnostic,
  CodeHover,
  CodeLocation,
  CodeSymbol,
  ContentMapperStatus,
  DiskFreshnessResult,
  LspChangeDocumentResult,
  LspCompletionContext,
  LspCompletionResult,
  LspDocumentSymbol,
  LspError,
  LspExecutableError,
  LspExternalDocEvent,
  LspHoverResult,
  LspLiveOverlayState,
  LspLocationResult,
  LspMarkSavedResult,
  LspOpenDocumentResult,
  LspPrepareRenameResult,
  LspResolvedCompletion,
  LspRevertDocumentResult,
  LspSignatureHelp,
  LspSignatureHelpContext,
  LspState,
  LspTakeOverDocumentResult,
  LspVersionedOutcome,
  LspWorkspaceEdit,
  ReferenceScanContext,
  SyncBatchTicket,
  TsCodeRefSnapshot,
  WatchedFileChange,
} from "./types";

export { LSP_USER_PREFERENCES };

export interface ProjectLspOptions {
  /** Absolute path to the game project root. */
  readonly projectRoot: string;
  /** Optional explicit TypeScript 7 binary path (useful in tests or benchmarks). */
  readonly executable?: string;
  /** When `true`, forces resolving only the engine-bundled TypeScript 7 binary (`source: "engine"`). */
  readonly requireEngineBinary?: boolean;
  /**
   * The longest a caller waits for tsc to answer one LSP request (default 10_000 ms). A request that passes it
   * fails with `LspTimeoutError`, and tsc is told that nobody waits for it any more. tsc itself stays, whatever
   * keeps it busy: a deadline of this kind never replaces it.
   */
  readonly responseDeadlineMs?: number;
  /**
   * The longest tsc may take to open a TS 7 API session, and to finish one component lookup on it (default
   * 60_000 ms). A lookup that passes it fails with `LspTimeoutError`, and the next lookup gets a session of its
   * own. tsc is replaced when it cannot open a session in time, and when a lookup times out before tsc has made up
   * for the timeout before it: finished the lookup that timed out, and completed one on the session that followed.
   *
   * These are the only deadlines that replace tsc, and its successor starts with nothing loaded, so the default
   * leaves room for a lookup that waits for a cold project to load.
   */
  readonly lookupDeadlineMs?: number;
  /**
   * How many times tsc may be restarted within `restartWindowMs` (default 5). When it ends once more within the
   * window, the service enters `unavailable` and stays there.
   */
  readonly maxRestarts?: number;
  /** The sliding window that `maxRestarts` counts in (default 900_000 ms). */
  readonly restartWindowMs?: number;
  /** Delay in ms before the first restart within the window; it doubles with each further one, up to 5 s (default 250 ms). */
  readonly restartBaseDelayMs?: number;
  /** Optional loader override for isolated TS 7 API modules (used in tests). */
  readonly loadTsApi?: () => Promise<TsApiModules>;
  /**
   * Enables automatic background code-reference scanning (`TsCodeReferenceScanner`) on startup,
   * file changes, sync batch release, and LSP restart. Defaults to false until enabled or a
   * reference API is invoked.
   */
  readonly enableReferenceScanning?: boolean;
  /** Debounce delay in ms before running a background code-reference scan (default 120 ms). */
  readonly referenceScanDebounceMs?: number;
  /** Optional initial metadata context for code-reference scanning. */
  readonly referenceScanContext?: ReferenceScanContext;
  /**
   * Enables Phase 5 controlled 4-extension Content Mapper integration (`tsconfig.engine-lsp.json`,
   * `.takten/*.lsp.ts`, `customConfigFileName`, `runExternalCode: true`, warmup barrier).
   * Defaults to `true` when using the engine-bundled TS 7 binary and a project tsconfig exists.
   */
  readonly enableContentMapper?: boolean;
  /** Override allowed Content Mapper directories during `tsconfig` security auditing (used in tests). */
  readonly allowedMapperDirs?: readonly string[];
}

export interface ProjectLspService {
  readonly projectRoot: string;
  readonly version: string;
  readonly source: "project" | "engine" | "custom" | "none";
  /** Current lifecycle state of the language server (`starting`, `ready`, `restarting`, `unavailable`). */
  readonly state: SubscriptionRef.SubscriptionRef<LspState>;
  /** Current Phase 5 controlled Content Mapper state (`disabled`, `controlled-mapper`, `fallback-disk`). */
  readonly contentMapperStatus: SubscriptionRef.SubscriptionRef<ContentMapperStatus>;
  /** Stream emitting whenever the language server lifecycle state changes. */
  readonly stateStream: Stream.Stream<LspState>;
  /** Resolves once the language server has completed its handshake, or fails if unavailable. */
  readonly ready: Effect.Effect<void, LspError>;
  /** Current live TypeScript diagnostics across all source projects of the game. */
  readonly diagnostics: SubscriptionRef.SubscriptionRef<readonly CodeDiagnostic[]>;
  /** Stream emitting whenever diagnostics change. */
  readonly diagnosticStream: Stream.Stream<readonly CodeDiagnostic[]>;
  /** Current code-reference snapshot and coverage state for tables and i18n messages. */
  readonly codeReferences: SubscriptionRef.SubscriptionRef<TsCodeRefSnapshot>;
  /** Stream emitting whenever the code-reference snapshot changes. */
  readonly codeReferenceStream: Stream.Stream<TsCodeRefSnapshot>;
  /**
   * Acquires a Scope-managed sync batch ticket: uninterruptibly bumps semantic revision, cancels any
   * in-flight reference scan, and marks coverage `"stale"` until the Scope closes or `ticket.release()`
   * is called. Empty saves should not acquire a ticket. LSP restart increments `epoch` and invalidates
   * tickets from older epochs.
   */
  acquireSyncBatch(): Effect.Effect<SyncBatchTicket, never, Scope.Scope>;
  /** Runs `effect` inside a scoped sync batch ticket guaranteed to release on exit or interruption. */
  withSyncBatch<A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  /** Updates known table/message metadata and schedules a fresh code-reference scan. */
  setReferenceScanContext(context: ReferenceScanContext): Effect.Effect<void>;
  /** Immediately scans code references in a single TS 7 snapshot and publishes if still current. */
  scanCodeReferences(context?: ReferenceScanContext): Effect.Effect<TsCodeRefSnapshot, LspError>;
  /**
   * Re-enumerates all project source and managed files on disk and compares content hashes against
   * the current (or provided) `TsCodeRefSnapshot.fileHashes`. Downgrades coverage to `"stale"` if diverged.
   */
  verifyCodeReferencesFresh(snapshot?: TsCodeRefSnapshot): Effect.Effect<DiskFreshnessResult>;
  /** Tells the language server about disk changes and refreshes project diagnostics. */
  notifyFilesChanged(changes: readonly WatchedFileChange[]): Effect.Effect<void, LspError>;
  /** Re-pulls diagnostics for all source files of the game project. */
  refreshDiagnostics(): Effect.Effect<readonly CodeDiagnostic[], LspError>;
  /** Searches workspace symbols across every tsconfig in the project solution. */
  workspaceSymbols(query: string): Effect.Effect<readonly CodeSymbol[], LspError>;
  /** Resolves definitions for a 1-based file:line:column inside the project. */
  definition(
    file: string,
    line: number,
    column: number,
  ): Effect.Effect<readonly CodeLocation[], LspError>;
  /** Finds all references across the game for a 1-based file:line:column. */
  references(
    file: string,
    line: number,
    column: number,
  ): Effect.Effect<readonly CodeLocation[], LspError>;
  /** Fetches TypeScript hover type info for a 1-based file:line:column. */
  hover(file: string, line: number, column: number): Effect.Effect<CodeHover | null, LspError>;
  /** Finds a component's source definition and TypeScript hover types for its schema fields. */
  findComponent(componentName: string): Effect.Effect<CodeComponentInfo, LspError>;
  /** Finds all code usages of a component across the game project. */
  componentReferences(componentName: string): Effect.Effect<readonly CodeLocation[], LspError>;
  /** Monotonic generation counter incremented every time a `tsc --lsp` server finishes initializing. */
  readonly lspGeneration: SubscriptionRef.SubscriptionRef<number>;
  /** Stream emitting whenever `lspGeneration` increments. */
  readonly lspGenerationStream: Stream.Stream<number>;
  /** Stream emitting external disk refreshes or conflicts affecting open editor documents. */
  readonly externalDocStream: Stream.Stream<LspExternalDocEvent>;
  /** Serializes operations against a single document path via a per-document mutex. */
  withDocumentLock<A, E, R>(file: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R>;
  /** Reads the current `LspDocState` of `file`. */
  documentState(file: string): Effect.Effect<LspDocState>;
  /** Opens or attaches a session to a document (`rw` for first owner, `ro` for subsequent tabs or read-only files). */
  openDocument(
    file: string,
    sessionId: string,
    options?: { readonly forceReadOnly?: boolean },
  ): Effect.Effect<LspOpenDocumentResult, LspError>;
  /** Applies an ordered edit from `sessionId` and syncs `tsc --lsp` under the document lock. */
  changeDocument(
    file: string,
    sessionId: string,
    version: number,
    changes: readonly LspContentChange[],
  ): Effect.Effect<LspChangeDocumentResult, LspError>;
  /** Transfers `rw` ownership of `file` to `newOwnerSessionId`. */
  takeOverDocument(
    file: string,
    newOwnerSessionId: string,
  ): Effect.Effect<LspTakeOverDocumentResult, LspError>;
  /** Reconciles a completed disk save backed by a server-minted save receipt under the document lock. */
  markDocumentSaved(
    file: string,
    sessionId: string,
    savedVersion: number,
    saveRevision: number,
    baseHash: string,
    normalizedText?: string,
    expectedDocId?: string,
    identity?: FileIdentity | null,
  ): Effect.Effect<LspMarkSavedResult, LspError>;
  /** Resolves a caller-supplied path to its canonical lock key and canonical document key. */
  canonicalizeDocumentKey(file: string): {
    readonly lockKey: string;
    readonly docKey: string;
    readonly identity: FileIdentity | null;
  };
  /** Reverts `sessionId`'s dirty buffer for `file` back to current disk contents. */
  revertDocument(file: string, sessionId: string): Effect.Effect<LspRevertDocumentResult, LspError>;
  /** Transfers document ownership and viewer memberships from `oldSessionId` to `newSessionId` (skipping `excludeFiles` closed offline). */
  migrateSession(
    oldSessionId: string,
    newSessionId: string,
    excludeFiles?: ReadonlySet<string>,
  ): Effect.Effect<readonly string[]>;
  /** Ensures a fresh reference scan of dirty in-memory TypeScript editor buffers without mutating disk `codeReferences`. */
  ensureLiveOverlayReferences(): Effect.Effect<TsCodeRefSnapshot | null, LspError>;
  /** Synchronous view of uncommitted TypeScript overlay reference state for `codeGuard`. */
  getLiveOverlayState(): LspLiveOverlayState;
  /** Synchronous snapshot of dirty non-TS source buffers (`file -> text`) currently open in `ProjectLsp`. */
  dirtyManagedBuffers(): ReadonlyMap<string, string>;
  /** Synchronous snapshot of all open non-TS source buffers (`editor-open`, dirty or clean) for commit-time re-validation. */
  activeManagedBuffers(): ReadonlyMap<
    string,
    {
      readonly text: string;
      readonly dirty: boolean;
      readonly version: number;
      readonly ownerSessionId: string;
      readonly docId: string;
    }
  >;
  /** Closes `sessionId`'s handle on `file`, falling back to `anchor-only` when `isAnchor` is set. */
  closeDocument(file: string, sessionId: string): Effect.Effect<void, LspError>;
  /** Closes all documents associated with a disconnected `sessionId` and returns files whose `rw` owner closed. */
  closeSession(sessionId: string): Effect.Effect<readonly string[], LspError>;
  /** Interactive completion guarded by `(docVersion, lspGeneration)`. */
  completion(
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
    context?: LspCompletionContext,
  ): Effect.Effect<LspVersionedOutcome<LspCompletionResult>, LspError>;
  /** Resolves completion item details and auto-import `additionalTextEdits` guarded by `(docVersion, lspGeneration)`. */
  completionResolve(
    rawItem: unknown,
    docVersion: number,
    lspGeneration: number,
    file?: string,
  ): Effect.Effect<LspVersionedOutcome<LspResolvedCompletion>, LspError>;
  /** Interactive signature help guarded by `(docVersion, lspGeneration)`. */
  signatureHelp(
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
    context?: LspSignatureHelpContext,
  ): Effect.Effect<LspVersionedOutcome<LspSignatureHelp | null>, LspError>;
  /** Interactive markdown hover guarded by `(docVersion, lspGeneration)`. */
  hoverInteractive(
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ): Effect.Effect<LspVersionedOutcome<LspHoverResult | null>, LspError>;
  /** Interactive definition lookup (including `.takten/*` allowlist & `engine/*`) guarded by `(docVersion, lspGeneration)`. */
  definitionInteractive(
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ): Effect.Effect<LspVersionedOutcome<readonly LspLocationResult[]>, LspError>;
  /** Interactive type definition lookup guarded by `(docVersion, lspGeneration)`. */
  typeDefinition(
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ): Effect.Effect<LspVersionedOutcome<readonly LspLocationResult[]>, LspError>;
  /** Interactive references lookup guarded by `(docVersion, lspGeneration)`. */
  referencesInteractive(
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ): Effect.Effect<LspVersionedOutcome<readonly LspLocationResult[]>, LspError>;
  /** Hierarchical document symbols for breadcrumbs and `Mod+Shift+O` guarded by `(docVersion, lspGeneration)`. */
  documentSymbols(
    file: string,
    docVersion: number,
    lspGeneration: number,
  ): Effect.Effect<LspVersionedOutcome<readonly LspDocumentSymbol[]>, LspError>;
  /** Validates rename eligibility at 1-based cursor guarded by `(docVersion, lspGeneration)`. */
  prepareRename(
    file: string,
    line: number,
    column: number,
    docVersion: number,
    lspGeneration: number,
  ): Effect.Effect<LspVersionedOutcome<LspPrepareRenameResult | null>, LspError>;
  /** Computes rename workspace edits (flagging read-only/external targets) guarded by `(docVersion, lspGeneration)`. */
  rename(
    file: string,
    line: number,
    column: number,
    newName: string,
    docVersion: number,
    lspGeneration: number,
  ): Effect.Effect<LspVersionedOutcome<LspWorkspaceEdit | null>, LspError>;
  /** Returns the current child PID if the language server is running (primarily for tests/observability). */
  currentPid(): Effect.Effect<number | null>;
  /** Forces the current language server child to terminate so supervision/restart can be verified. */
  killServerForTest(): Effect.Effect<void>;
}

/**
 * TypeScript 7 language server service for a single open game project.
 *
 * Shared by both the Electrobun desktop shell's editor service and browser-mode `takten editor`.
 */
export class ProjectLsp extends Context.Service<ProjectLsp, ProjectLspService>()(
  "@takten/tools-host/ProjectLsp",
) {
  static readonly layer = (options: ProjectLspOptions) =>
    Layer.effect(
      ProjectLsp,
      Effect.gen(function* () {
        const lspScope = yield* Effect.scope;
        const projectRoot = realpathSync(resolve(options.projectRoot));
        const realEngineRoot = existsSync(ENGINE_ROOT) ? realpathSync(ENGINE_ROOT) : ENGINE_ROOT;
        const responseDeadlineMs = options.responseDeadlineMs ?? DEFAULT_RESPONSE_DEADLINE_MS;
        const lookupDeadlineMs = options.lookupDeadlineMs ?? DEFAULT_LOOKUP_DEADLINE_MS;
        const maxRestarts = options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
        const restartWindowMs = options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS;
        const restartBaseDelayMs = options.restartBaseDelayMs ?? DEFAULT_RESTART_BASE_DELAY_MS;
        const referenceScanDebounceMs =
          options.referenceScanDebounceMs ?? DEFAULT_REFERENCE_SCAN_DEBOUNCE_MS;

        const resolvedExec: Result.Result<
          {
            readonly executable: string;
            readonly version: string;
            readonly source: "project" | "engine" | "custom";
          },
          LspExecutableError
        > = options.executable
          ? Result.succeed({
              executable: options.executable,
              version: "custom",
              source: "custom" as const,
            })
          : yield* Effect.result(
              resolveTscExecutable(projectRoot, {
                requireEngineBinary: options.requireEngineBinary,
              }),
            );

        const tsApiResult: Result.Result<TsApiModules, LspExecutableError> = Result.isSuccess(
          resolvedExec,
        )
          ? yield* Effect.result(loadTsApi(projectRoot, options.loadTsApi))
          : Result.fail(resolvedExec.failure);

        const resolvedResult = Result.isSuccess(tsApiResult)
          ? resolvedExec
          : Result.fail(tsApiResult.failure);

        const resolved = Result.isSuccess(resolvedResult)
          ? resolvedResult.success
          : { executable: "", version: "unavailable", source: "none" as const };

        const { ecsDirs, engineDirs } = resolveEnginePackageDirs(enginePackages("game"));

        const hasProjectTsconfig =
          existsSync(join(projectRoot, "tsconfig.json")) ||
          existsSync(join(projectRoot, ".takten/tsconfig.json"));
        const contentMapperWanted =
          Boolean(options.enableContentMapper ?? resolved.source === "engine") &&
          hasProjectTsconfig;

        const paths = createPathHelpers(projectRoot, realEngineRoot);
        const docTable = new LspDocumentTable();
        const docCore = createDocumentCore({
          projectRoot,
          realEngineRoot,
          docTable,
          paths,
        });

        const supervisor = yield* createLspSupervisor({
          lspScope,
          projectRoot,
          resolved,
          resolvedResult,
          tsApiResult,
          contentMapperWanted,
          allowedMapperDirs: options.allowedMapperDirs,
          responseDeadlineMs,
          lookupDeadlineMs,
          maxRestarts,
          restartWindowMs,
          restartBaseDelayMs,
          docTable,
          docCore,
          paths,
        });

        const referenceScanner = yield* createReferenceScanner({
          projectRoot,
          enableReferenceScanning: options.enableReferenceScanning,
          referenceScanDebounceMs,
          hasCustomDebounceOption: options.referenceScanDebounceMs !== undefined,
          referenceScanContext: options.referenceScanContext,
          hasCustomTsApiLoader: Boolean(options.loadTsApi),
          resolvedResult,
          tsApiResult,
          engineDirs,
          docTable,
          paths,
          supervisor,
        });

        const docSessions = yield* createDocSessions({
          projectRoot,
          contentMapperWanted,
          docTable,
          docCore,
          paths,
          supervisor,
          referenceScanner,
        });

        const providers = createLspProviders({
          projectRoot,
          tsApiResult,
          ecsDirs,
          docTable,
          docCore,
          paths,
          supervisor,
        });

        yield* supervisor.start(referenceScanner.lifecycleHooks);

        return ProjectLsp.of({
          projectRoot,
          version: resolved.version,
          source: resolved.source,
          state: supervisor.state,
          contentMapperStatus: supervisor.contentMapperStatus,
          stateStream: SubscriptionRef.changes(supervisor.state),
          ready: supervisor.getServer().pipe(Effect.asVoid),
          diagnostics: supervisor.diagnostics,
          diagnosticStream: SubscriptionRef.changes(supervisor.diagnostics),
          codeReferences: referenceScanner.codeReferences,
          codeReferenceStream: SubscriptionRef.changes(referenceScanner.codeReferences),
          acquireSyncBatch: referenceScanner.acquireSyncBatch,
          withSyncBatch: referenceScanner.withSyncBatch,
          setReferenceScanContext: referenceScanner.setReferenceScanContext,
          scanCodeReferences: referenceScanner.scanCodeReferences,
          verifyCodeReferencesFresh: referenceScanner.verifyCodeReferencesFresh,
          notifyFilesChanged: docSessions.notifyFilesChanged,
          refreshDiagnostics: docSessions.refreshDiagnostics,
          workspaceSymbols: providers.workspaceSymbols,
          definition: providers.definition,
          references: providers.references,
          hover: providers.hover,
          findComponent: providers.findComponent,
          componentReferences: providers.componentReferences,
          lspGeneration: supervisor.lspGeneration,
          lspGenerationStream: SubscriptionRef.changes(supervisor.lspGeneration),
          externalDocStream: Stream.fromPubSub(docSessions.externalDocPubSub),
          withDocumentLock: docCore.withDocumentLock,
          canonicalizeDocumentKey: docCore.canonicalizeDocumentKey,
          documentState: docSessions.documentState,
          openDocument: docSessions.openDocument,
          changeDocument: docSessions.changeDocument,
          takeOverDocument: docSessions.takeOverDocument,
          markDocumentSaved: docSessions.markDocumentSaved,
          revertDocument: docSessions.revertDocument,
          migrateSession: docSessions.migrateSession,
          ensureLiveOverlayReferences: referenceScanner.ensureLiveOverlayReferences,
          getLiveOverlayState: referenceScanner.getLiveOverlayState,
          dirtyManagedBuffers: docSessions.dirtyManagedBuffers,
          activeManagedBuffers: docSessions.activeManagedBuffers,
          closeDocument: docSessions.closeDocument,
          closeSession: docSessions.closeSession,
          completion: providers.completion,
          completionResolve: providers.completionResolve,
          signatureHelp: providers.signatureHelp,
          hoverInteractive: providers.hoverInteractive,
          definitionInteractive: providers.definitionInteractive,
          typeDefinition: providers.typeDefinition,
          referencesInteractive: providers.referencesInteractive,
          documentSymbols: providers.documentSymbols,
          prepareRename: providers.prepareRename,
          rename: providers.rename,
          currentPid: supervisor.currentPid,
          killServerForTest: supervisor.killServerForTest,
        });
      }),
    );
}
