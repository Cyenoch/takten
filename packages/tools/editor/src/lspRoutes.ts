import { resolve } from "node:path";
import { CommandError } from "@takten/commands";
import { logger } from "@takten/log";
import {
  ManagedSourceConflictError,
  ManagedVisualDirtyError,
  type LiveSession,
  type ManagedEditOwner,
} from "@takten/session";
import {
  definePlugin,
  MAX_CODE_FILE_BYTES,
  ProjectServiceKey,
  readRegularFileWithMeta,
  ServerServiceKey,
  sha256Hex,
  type DuplicateRegistrationError,
  type EffectSocket,
  type FileIdentity,
  type ProjectNotOpenError,
} from "@takten/tools-host";
import { CONTROLLED_TSCONFIG_NAME } from "@takten/tools-host/contentMapper";
import {
  CodeSpan,
  ProjectLsp,
  type CodeDiagnostic,
  type LspCompletionContext,
  type LspDocState,
  type LspExternalDocEvent,
  type LspLiveOverlayState,
  type LspSignatureHelpContext,
  type LspStatus,
  type ProjectLspOptions,
  type ReferenceScanContext,
  type TsCodeRefSnapshot,
  type WatchedFileChange,
} from "@takten/tools-host/lsp";
import { timingSafeTokenEqual, wsAuthProtocols } from "@takten/tools-host/wsAuth";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Layer,
  Result,
  Schema,
  Scope,
  Stream,
  SubscriptionRef,
} from "effect";

import {
  decodeStrictJsonBody,
  refuseBearerRequest,
  refuseEditorWsUpgrade,
  refusePostRequest,
} from "./authGuard";
import { InvalidSaveReceiptError, SaveReceiptRegistry, type SaveReceipt } from "./saveReceipts";

const log = logger("lsp");
const MAX_WS_FRAME_BYTES = MAX_CODE_FILE_BYTES + 64 * 1024;

/** Subprotocol echoed by `/_editor/lsp` on upgrade; the credential travels as a second subprotocol entry, never in the URL. */
export const LSP_WS_PROTOCOL = "engine-lsp";

export const lspWsProtocols = (token: string): readonly [string, string] =>
  wsAuthProtocols(LSP_WS_PROTOCOL, token);

export type LspMessage = {
  readonly diagnostics: readonly CodeDiagnostic[];
  readonly status: LspStatus;
  readonly reason?: string;
  readonly codeReferences?: TsCodeRefSnapshot;
  readonly lspGeneration?: number;
};

export type LspWsServerMessage =
  | LspMessage
  | {
      readonly type: "welcome";
      readonly sessionId: string;
      readonly resumeSecret: string;
      readonly lspGeneration: number;
    }
  | {
      readonly type: "generation";
      readonly lspGeneration: number;
    }
  | ({ readonly type: "externalDoc" } & LspExternalDocEvent)
  | {
      readonly type: "accessChanged";
      readonly file: string;
      readonly access: "ro";
      readonly ownerSessionId: string;
    }
  | {
      readonly type: "managedOwner";
      readonly file: string;
      readonly owner: ManagedEditOwner;
    }
  | {
      readonly type: "response";
      readonly reqId: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "response";
      readonly reqId: string;
      readonly ok: false;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly conflict?: boolean;
        readonly diskText?: string | null;
        readonly baseHash?: string | null;
        readonly issues?: readonly unknown[];
      };
    };

const PositiveInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1));
const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const FilePath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024));
const ReqId = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128));

const SymbolsBody = Schema.Struct({
  query: Schema.String.check(Schema.isMaxLength(200)),
});

const ComponentBody = Schema.Struct({
  component: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
});

const PositionBody = Schema.Struct({
  file: FilePath,
  line: PositiveInt,
  column: PositiveInt,
});

const EmptyBody = Schema.Struct({}).check(
  Schema.makeFilter((body) => Object.keys(body).length === 0),
);

const ReferencesBody = Schema.Union([ComponentBody, PositionBody]);

const ContentChangeSchema = Schema.Struct({
  range: Schema.optional(CodeSpan),
  text: Schema.String,
});

const LspClientFrameSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("resumeSession"),
    reqId: ReqId,
    previousSessionId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
    resumeSecret: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    closedFiles: Schema.optional(Schema.Array(FilePath)),
  }),
  Schema.Struct({
    type: Schema.Literal("openDocument"),
    reqId: ReqId,
    file: FilePath,
    forceReadOnly: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    type: Schema.Literal("changeDocument"),
    reqId: ReqId,
    file: FilePath,
    version: PositiveInt,
    changes: Schema.Array(ContentChangeSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("managedSave"),
    reqId: ReqId,
    file: FilePath,
    docVersion: PositiveInt,
    expectedDiskHash: Schema.optional(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    type: Schema.Literal("markSaved"),
    reqId: ReqId,
    file: FilePath,
    receipt: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
  }),
  Schema.Struct({
    type: Schema.Literal("revertDocument"),
    reqId: ReqId,
    file: FilePath,
  }),
  Schema.Struct({
    type: Schema.Literal("handoff"),
    reqId: ReqId,
    file: FilePath,
  }),
  Schema.Struct({
    type: Schema.Literal("closeDocument"),
    reqId: ReqId,
    file: FilePath,
  }),
  Schema.Struct({
    type: Schema.Literal("takeOver"),
    reqId: ReqId,
    file: FilePath,
  }),
  Schema.Struct({
    type: Schema.Literal("lspRequest"),
    reqId: ReqId,
    method: Schema.Literals([
      "completion",
      "completionResolve",
      "signatureHelp",
      "hover",
      "definition",
      "typeDefinition",
      "references",
      "documentSymbol",
      "prepareRename",
      "rename",
    ]),
    file: Schema.optional(FilePath),
    docVersion: NonNegativeInt,
    lspGeneration: NonNegativeInt,
    line: Schema.optional(PositiveInt),
    column: Schema.optional(PositiveInt),
    newName: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
    context: Schema.optional(Schema.Unknown),
    rawItem: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("cancelRequest"),
    reqId: ReqId,
  }),
]);

type LspClientFrame = Schema.Schema.Type<typeof LspClientFrameSchema>;
const decodeClientFrame = Schema.decodeUnknownResult(LspClientFrameSchema, {
  onExcessProperty: "error",
});

interface LspSocketState {
  readonly sessionId: string;
  readonly resumeSecret: string;
  readonly connEpoch: number;
  readonly inFlight: Map<string, AbortController>;
  closed: boolean;
}

type SessionLifecycleRecord =
  | {
      readonly phase: "connected";
      readonly sessionId: string;
      readonly resumeSecret: string;
      readonly epoch: number;
      readonly socket: EffectSocket<LspSocketState>;
    }
  | {
      readonly phase: "grace";
      readonly sessionId: string;
      readonly resumeSecret: string;
      readonly epoch: number;
      readonly timer: ReturnType<typeof setTimeout>;
    }
  | {
      readonly phase: "migrated";
      readonly sessionId: string;
      readonly epoch: number;
      readonly toSessionId: string;
    }
  | {
      readonly phase: "released";
      readonly sessionId: string;
      readonly epoch: number;
    };

export interface LspController {
  /** Awaits LSP digestion of changed files; failures are recorded inside `ProjectLsp` (reset on restart/epoch). */
  readonly notify: (changes: readonly WatchedFileChange[]) => Promise<void>;
  /** Acquires a scoped `ProjectLsp` sync-batch ticket immediately and returns its idempotent `release()`. */
  readonly acquireSyncBatch: () => Promise<() => Promise<void>>;
  /** Runs `work` inside a scoped `ProjectLsp` sync-batch ticket guaranteed to release on exit. */
  readonly withSyncBatch: <T>(work: () => Promise<T>) => Promise<T>;
  /** Returns the latest `TsCodeRefSnapshot` directly from `ProjectLsp`. */
  readonly getCodeReferences: () => TsCodeRefSnapshot;
  /** Updates known table/message metadata for code-reference scanning. */
  readonly setReferenceScanContext: (context: ReferenceScanContext) => Promise<void>;
  /** Reads the live `LspDocState` of `file` inside `ProjectLsp`. */
  readonly documentState: (file: string) => Promise<LspDocState>;
  /** Runs `work` under `ProjectLsp`'s canonical per-document identity mutex. */
  readonly withDocumentLock: <T>(file: string, work: () => Promise<T>) => Promise<T>;
  /** Resolves `file` to its canonical lock key, canonical document key, and physical identity. */
  readonly canonicalizeDocumentKey: (file: string) => {
    readonly lockKey: string;
    readonly docKey: string;
    readonly identity: FileIdentity | null;
  };
  /** Verifies an HTTP `X-Takten-Lsp-Session` proof (`<sessionId>:<resumeSecret>`) against active connected sessions. */
  readonly verifyHttpSession: (proofHeader: string | null) => string | null;
  /** Scans dirty live TypeScript overlays when uncommitted TS edits exist before destructive deletes. */
  readonly ensureLiveOverlayReferences: () => Promise<void>;
  /** Synchronous view of uncommitted TypeScript overlay reference state for `codeGuard`. */
  readonly getLiveOverlayState: () => LspLiveOverlayState;
  /** Synchronous map of dirty non-TS managed source buffers (`file -> rawText`). */
  readonly dirtyManagedBuffers: () => ReadonlyMap<string, string>;
  /** Synchronous map of all active (`dirty` or `source`-locked) non-TS managed source buffers (`file -> rawText`). */
  readonly activeManagedBuffers: () => ReadonlyMap<string, string>;
  /** Shared server-minted save receipt registry for HTTP + WS saves. */
  readonly saveReceipts: SaveReceiptRegistry;
  /** Forces the underlying `tsc --lsp` child to terminate (for crash-restart integration tests). */
  readonly killServerForTest: () => Promise<void>;
}

export interface LspRoutesOptions {
  readonly token: string;
  readonly origin: string;
  readonly session?: LiveSession;
  readonly saveReceipts?: SaveReceiptRegistry;
  readonly disconnectGraceMs?: number;
  readonly onReady?: (controller: LspController) => void;
  readonly lspOptions?: Omit<ProjectLspOptions, "projectRoot">;
}

const DEFAULT_DISCONNECT_GRACE_MS = 10_000;

const isLspRelevantPath = (path: string): boolean =>
  path !== CONTROLLED_TSCONFIG_NAME &&
  (path === "" || /\.(?:[cm]?[tj]sx?|d\.ts|json|csv|scene|prefab|messages)$/i.test(path));

/**
 * Mounts one scoped `ProjectLsp` instance and bridges it to authenticated read-only HTTP routes
 * and the unified ordered `/_editor/lsp` WebSocket channel.
 */
export const mountLspRoutes = ({
  token,
  origin,
  session,
  saveReceipts: explicitSaveReceipts,
  disconnectGraceMs = DEFAULT_DISCONNECT_GRACE_MS,
  onReady,
  lspOptions,
}: LspRoutesOptions): Effect.Effect<
  LspController,
  ProjectNotOpenError | DuplicateRegistrationError,
  Scope.Scope | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const projectService = yield* ProjectServiceKey;
    const server = yield* ServerServiceKey;
    const projectRoot = (yield* projectService.current).root;
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const runPromiseExit = Effect.runPromiseExitWith(services);
    const auth = { origin, token };
    const saveReceipts = explicitSaveReceipts ?? new SaveReceiptRegistry();

    const lspContext = yield* Layer.build(
      ProjectLsp.layer({
        projectRoot,
        enableReferenceScanning: true,
        requireEngineBinary: true,
        ...lspOptions,
      }),
    );
    const lsp = Context.get(lspContext, ProjectLsp);
    const sockets = new Set<EffectSocket<LspSocketState>>();
    const sessions = new Map<string, SessionLifecycleRecord>();
    const migratedPredecessors = new Map<string, Set<string>>();
    let coordinatorEpoch = 0;
    const bumpEpoch = (): number => ++coordinatorEpoch;
    let coordinatorTail: Promise<void> = Promise.resolve();
    const enqueueSerial = <T>(work: () => Promise<T>): Promise<T> => {
      const run = coordinatorTail.then(work, work);
      coordinatorTail = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    };

    const isActiveConnection = (sid: string, expectedEpoch: number): boolean => {
      const rec = sessions.get(sid);
      return (
        rec !== undefined &&
        rec.phase === "connected" &&
        rec.epoch === expectedEpoch &&
        !rec.socket.data.closed
      );
    };

    const resolveEffectiveSessionId = (sid: string): string => {
      let cur = sid;
      const visited = new Set<string>();
      while (!visited.has(cur)) {
        visited.add(cur);
        const rec = sessions.get(cur);
        if (rec?.phase === "migrated") {
          cur = rec.toSessionId;
          continue;
        }
        break;
      }
      return cur;
    };

    const shutdown = new AbortController();
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        shutdown.abort();
        for (const rec of sessions.values()) {
          if (rec.phase === "grace") clearTimeout(rec.timer);
        }
        sessions.clear();
        for (const sock of sockets) {
          for (const ctrl of sock.data.inFlight.values()) ctrl.abort();
          sock.data.inFlight.clear();
        }
      }),
    );

    const getCodeReferences = (): TsCodeRefSnapshot =>
      SubscriptionRef.getUnsafe(lsp.codeReferences);

    const currentGeneration = (): number => SubscriptionRef.getUnsafe(lsp.lspGeneration);

    const sendTo = (socket: EffectSocket<LspSocketState>, message: LspWsServerMessage) => {
      if (socket.data.closed) return;
      try {
        socket.send(JSON.stringify(message));
      } catch {
        // Ignore send errors on closing sockets.
      }
    };

    const broadcastRaw = (message: LspWsServerMessage) => {
      const payload = JSON.stringify(message);
      for (const socket of sockets) {
        if (socket.data.closed) continue;
        try {
          socket.send(payload);
        } catch {
          // Ignore send errors on closing sockets.
        }
      }
    };

    const snapshot = (): LspMessage => {
      const diagnostics = SubscriptionRef.getUnsafe(lsp.diagnostics);
      const { status, reason } = SubscriptionRef.getUnsafe(lsp.state);
      const codeReferences = getCodeReferences();
      const lspGeneration = currentGeneration();
      return reason === undefined
        ? { diagnostics, status, codeReferences, lspGeneration }
        : { diagnostics, status, reason, codeReferences, lspGeneration };
    };
    const broadcastStatus = () => broadcastRaw(snapshot());

    // Stream live diagnostic, lifecycle, generation, external doc, and code-reference changes.
    yield* Stream.runForEach(lsp.diagnosticStream, () => Effect.sync(broadcastStatus)).pipe(
      Effect.forkScoped,
    );
    yield* Stream.runForEach(lsp.stateStream, () => Effect.sync(broadcastStatus)).pipe(
      Effect.forkScoped,
    );
    yield* Stream.runForEach(lsp.codeReferenceStream, () => Effect.sync(broadcastStatus)).pipe(
      Effect.forkScoped,
    );
    yield* Stream.runForEach(lsp.lspGenerationStream, (gen) =>
      Effect.sync(() => {
        if (gen > 0) broadcastRaw({ type: "generation", lspGeneration: gen });
      }),
    ).pipe(Effect.forkScoped);
    yield* Stream.runForEach(lsp.externalDocStream, (event) =>
      Effect.sync(() => broadcastRaw({ type: "externalDoc", ...event })),
    ).pipe(Effect.forkScoped);

    const notify = async (changes: readonly WatchedFileChange[]): Promise<void> => {
      if (shutdown.signal.aborted) return;
      const relevant = changes.filter((change) => isLspRelevantPath(change.file));
      if (relevant.length === 0) return;
      try {
        if (relevant.some((change) => change.file === "")) {
          await runPromise(lsp.refreshDiagnostics(), { signal: shutdown.signal });
        } else {
          await runPromise(lsp.notifyFilesChanged(relevant), { signal: shutdown.signal });
        }
      } catch (error) {
        if (shutdown.signal.aborted) return;
        const reason = error instanceof Error ? error.message : String(error);
        log.warn("LSP file change sync failed: {error}", { error: reason });
      }
    };

    const acquireSyncBatch = async (): Promise<() => Promise<void>> => {
      if (shutdown.signal.aborted) return async () => {};
      const scope = await runPromise(Scope.make(), { signal: shutdown.signal });
      try {
        await runPromise(lsp.acquireSyncBatch().pipe(Scope.provide(scope)), {
          signal: shutdown.signal,
        });
      } catch (error) {
        await runPromise(Scope.close(scope, Exit.void)).catch(() => {});
        throw error;
      }
      let released = false;
      return async () => {
        if (released) return;
        released = true;
        await runPromise(Scope.close(scope, Exit.void)).catch(() => {});
      };
    };

    const withSyncBatch = async <T>(work: () => Promise<T>): Promise<T> => {
      const release = await acquireSyncBatch();
      try {
        return await work();
      } finally {
        await release();
      }
    };

    const setReferenceScanContext = async (context: ReferenceScanContext): Promise<void> => {
      if (shutdown.signal.aborted) return;
      await runPromise(lsp.setReferenceScanContext(context), { signal: shutdown.signal });
    };

    const killServerForTest = async (): Promise<void> => {
      await runPromise(lsp.killServerForTest());
    };

    const documentState = async (file: string): Promise<LspDocState> =>
      runPromise(lsp.documentState(file), { signal: shutdown.signal });

    const withDocumentLock = async <T>(file: string, work: () => Promise<T>): Promise<T> =>
      runPromise(
        lsp.withDocumentLock(file, Effect.tryPromise({ try: work, catch: (cause) => cause })),
        { signal: shutdown.signal },
      );

    const verifyHttpSession = (proofHeader: string | null): string | null => {
      if (proofHeader === null || proofHeader.length === 0) return null;
      const sep = proofHeader.indexOf(":");
      if (sep <= 0 || sep >= proofHeader.length - 1) return null;
      const sid = proofHeader.slice(0, sep);
      const secret = proofHeader.slice(sep + 1);
      const rec = sessions.get(sid);
      if (rec === undefined || rec.phase !== "connected" || rec.socket.data.closed) {
        return null;
      }
      return timingSafeTokenEqual(secret, rec.resumeSecret) ? rec.sessionId : null;
    };

    const activeManagedBuffers = (): ReadonlyMap<string, string> => {
      const out = new Map<string, string>();
      for (const [file, info] of lsp.activeManagedBuffers()) {
        if (info.dirty || session?.documents.getManagedOwner(file).mode === "source") {
          out.set(file, info.text);
        }
      }
      return out;
    };

    const ensureLiveOverlayReferences = async (): Promise<void> => {
      if (shutdown.signal.aborted) return;
      await runPromise(lsp.ensureLiveOverlayReferences(), { signal: shutdown.signal });
    };

    const controller: LspController = {
      notify,
      acquireSyncBatch,
      withSyncBatch,
      getCodeReferences,
      setReferenceScanContext,
      documentState,
      withDocumentLock,
      canonicalizeDocumentKey: (file) => lsp.canonicalizeDocumentKey(file),
      verifyHttpSession,
      ensureLiveOverlayReferences,
      getLiveOverlayState: () => lsp.getLiveOverlayState(),
      dirtyManagedBuffers: () => lsp.dirtyManagedBuffers(),
      activeManagedBuffers,
      saveReceipts,
      killServerForTest,
    };
    onReady?.(controller);

    const owner = "lsp-routes";
    yield* server.route(
      "/api/content/references",
      (request) => {
        const refused = refuseBearerRequest(request, auth);
        if (refused) return refused;
        return Response.json(getCodeReferences(), { headers: { "Cache-Control": "no-store" } });
      },
      owner,
    );

    const describeWsError = (cause: unknown) => {
      if (cause instanceof InvalidSaveReceiptError) {
        return { code: cause.code, message: cause.message };
      }
      if (cause instanceof ManagedVisualDirtyError) {
        return { code: "MANAGED_VISUAL_DIRTY", message: cause.message };
      }
      if (cause instanceof ManagedSourceConflictError) {
        return {
          code: "FILE_CHANGED",
          message: cause.message,
          conflict: true,
          diskText: cause.diskText,
          baseHash: cause.diskHash,
        };
      }
      if (cause instanceof CommandError) {
        return {
          code: cause.code,
          message: cause.message,
          issues: cause.issues,
        };
      }
      const tag = (cause as { readonly _tag?: string } | null)?.["_tag"];
      const message = cause instanceof Error ? cause.message : String(cause);
      return { code: tag ?? "LSP_ERROR", message };
    };

    const hashUtf8Bytes = (bytes: Uint8Array): string => sha256Hex(bytes);

    const enqueueDoc = (
      state: LspSocketState,
      file: string,
      task: (docKey: string) => Promise<void>,
    ): Promise<void> => {
      const capturedSid = state.sessionId;
      const capturedEpoch = state.connEpoch;
      return enqueueSerial(async () => {
        if (shutdown.signal.aborted || !isActiveConnection(capturedSid, capturedEpoch)) {
          return;
        }
        const { docKey } = lsp.canonicalizeDocumentKey(file);
        await task(docKey);
      });
    };

    const releaseSessionInCoordinator = async (
      sid: string,
      expectedGraceEpoch: number,
    ): Promise<void> => {
      const rec = sessions.get(sid);
      if (rec === undefined || rec.phase !== "grace" || rec.epoch !== expectedGraceEpoch) {
        return;
      }
      clearTimeout(rec.timer);
      sessions.set(sid, { phase: "released", sessionId: sid, epoch: bumpEpoch() });

      const ownersToClean = [sid, ...(migratedPredecessors.get(sid) ?? [])];
      migratedPredecessors.delete(sid);

      for (const ownerSid of ownersToClean) {
        const toRelease = new Set<string>();
        if (session) {
          for (const [lockedFile, lockedOwner] of session.documents.sourceLockedFiles()) {
            if (lockedOwner.ownerSessionId === ownerSid) toRelease.add(lockedFile);
          }
        }

        if (!shutdown.signal.aborted) {
          try {
            const closedFiles = await runPromise(lsp.closeSession(ownerSid), {
              signal: shutdown.signal,
            });
            if (session) {
              for (const file of closedFiles) {
                if (session.documents.isDocument(file)) toRelease.add(file);
              }
            }
          } catch (error) {
            log.warn("lsp.closeSession failed for {sessionId}: {error}", {
              sessionId: ownerSid,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }

        if (session) {
          for (const file of toRelease) {
            try {
              const nextOwner = await session.documents.handoffSourceEdit(file, ownerSid);
              broadcastRaw({ type: "managedOwner", file, owner: nextOwner });
            } catch (error) {
              log.warn("handoffSourceEdit failed during session cleanup for {file}: {error}", {
                file,
                error: error instanceof Error ? error.message : String(error),
              });
            }
          }
        }
      }
    };

    const handleFrame = (socket: EffectSocket<LspSocketState>, frame: LspClientFrame): void => {
      const state = socket.data;
      const { sessionId, connEpoch } = state;

      if (frame.type === "cancelRequest") {
        const ctrl = state.inFlight.get(frame.reqId);
        if (ctrl) {
          ctrl.abort();
          state.inFlight.delete(frame.reqId);
        }
        return;
      }

      const replyOk = (reqId: string, result: unknown) =>
        sendTo(socket, { type: "response", reqId, ok: true, result });
      const replyErr = (reqId: string, error: unknown) =>
        sendTo(socket, { type: "response", reqId, ok: false, error: describeWsError(error) });

      if (frame.type === "resumeSession") {
        void enqueueSerial(async () => {
          if (shutdown.signal.aborted || !isActiveConnection(sessionId, connEpoch)) {
            return;
          }
          try {
            const { previousSessionId, resumeSecret } = frame;
            const prevRec = sessions.get(previousSessionId);
            if (
              previousSessionId === sessionId ||
              prevRec === undefined ||
              prevRec.phase !== "grace"
            ) {
              replyOk(frame.reqId, { resumed: false, sessionId, migratedFiles: [] });
              return;
            }
            if (!timingSafeTokenEqual(resumeSecret, prevRec.resumeSecret)) {
              throw new CommandError({
                code: "NOT_ALLOWED",
                message: "Invalid session resume secret",
              });
            }
            clearTimeout(prevRec.timer);
            sessions.set(previousSessionId, {
              phase: "migrated",
              sessionId: previousSessionId,
              epoch: bumpEpoch(),
              toSessionId: sessionId,
            });
            let predSet = migratedPredecessors.get(sessionId);
            if (!predSet) {
              predSet = new Set();
              migratedPredecessors.set(sessionId, predSet);
            }
            predSet.add(previousSessionId);
            const prevPreds = migratedPredecessors.get(previousSessionId);
            if (prevPreds) {
              for (const p of prevPreds) predSet.add(p);
            }

            const closedSet = new Set<string>();
            for (const rawClosed of frame.closedFiles ?? []) {
              closedSet.add(lsp.canonicalizeDocumentKey(rawClosed).docKey);
            }
            const releasedClosedFiles: string[] = [];
            const unreleasedClosedFiles: string[] = [];
            for (const docKey of closedSet) {
              let failed = false;
              const ownersToRelease = [previousSessionId, ...(prevPreds ?? [])];
              for (const ownerSid of ownersToRelease) {
                try {
                  await runPromise(lsp.closeDocument(docKey, ownerSid), {
                    signal: shutdown.signal,
                  });
                } catch {
                  failed = true;
                }
                if (session?.documents.isDocument(docKey)) {
                  try {
                    const nextOwner = await session.documents.handoffSourceEdit(docKey, ownerSid);
                    broadcastRaw({ type: "managedOwner", file: docKey, owner: nextOwner });
                  } catch {
                    failed = true;
                  }
                }
              }
              if (failed) unreleasedClosedFiles.push(docKey);
              else releasedClosedFiles.push(docKey);
            }

            const migratedFiles = await runPromise(
              lsp.migrateSession(previousSessionId, sessionId, closedSet),
              { signal: shutdown.signal },
            );
            saveReceipts.migrateSession(previousSessionId, sessionId);
            if (session) {
              const transferred = await session.documents.transferSourceEditSession(
                previousSessionId,
                sessionId,
                closedSet,
              );
              for (const file of transferred) {
                broadcastRaw({
                  type: "managedOwner",
                  file,
                  owner: session.documents.getManagedOwner(file),
                });
              }
            }
            replyOk(frame.reqId, {
              resumed: true,
              sessionId,
              migratedFiles,
              releasedClosedFiles,
              unreleasedClosedFiles,
            });
          } catch (error) {
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      if (frame.type === "openDocument") {
        void enqueueDoc(state, frame.file, async (docKey) => {
          try {
            const managed = session?.documents.isDocument(docKey) ?? false;
            const managedOwner = managed ? session!.documents.getManagedOwner(docKey) : undefined;
            const forceReadOnly = Boolean(frame.forceReadOnly || managedOwner?.mode === "visual");
            const opened = await runPromise(
              lsp.openDocument(frame.file, sessionId, { forceReadOnly }),
              { signal: shutdown.signal },
            );
            const resolvedManaged = session?.documents.isDocument(opened.file) ?? managed;
            const resolvedOwner = resolvedManaged
              ? session!.documents.getManagedOwner(opened.file)
              : undefined;
            replyOk(frame.reqId, {
              ...opened,
              managed: resolvedManaged,
              ...(resolvedOwner ? { managedOwner: resolvedOwner } : {}),
            });
          } catch (error) {
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      if (frame.type === "changeDocument") {
        void enqueueDoc(state, frame.file, async (docKey) => {
          let acquiredLockHere = false;
          try {
            // Pre-verify open/ownership/version BEFORE touching `acquireSourceEdit` so rejected
            // edits never acquire or strand a `source` lock.
            const preDoc = await runPromise(lsp.documentState(docKey), {
              signal: shutdown.signal,
            });
            if (preDoc.kind !== "editor-open") {
              replyOk(frame.reqId, {
                ok: false,
                reason: "not-open",
                lspGeneration: currentGeneration(),
              });
              return;
            }
            if (preDoc.ownerSessionId === "" || preDoc.ownerSessionId !== sessionId) {
              replyOk(frame.reqId, {
                ok: false,
                reason: "read-only",
                currentVersion: preDoc.version,
                lspGeneration: currentGeneration(),
              });
              return;
            }
            if (frame.version <= preDoc.version) {
              replyOk(frame.reqId, {
                ok: false,
                reason: "non-monotonic-version",
                currentVersion: preDoc.version,
                lspGeneration: currentGeneration(),
              });
              return;
            }

            const managed = session?.documents.isDocument(docKey) ?? false;
            let managedOwner: ManagedEditOwner | undefined;
            if (managed) {
              const currentOwner = session!.documents.getManagedOwner(docKey);
              if (currentOwner.mode === "source" && currentOwner.ownerSessionId === sessionId) {
                managedOwner = currentOwner;
              } else {
                managedOwner = await session!.documents.acquireSourceEdit(
                  docKey,
                  sessionId,
                  frame.version,
                );
                acquiredLockHere = true;
              }
            }

            const changed = await runPromise(
              lsp.changeDocument(frame.file, sessionId, frame.version, frame.changes),
              { signal: shutdown.signal },
            );
            if (!changed.ok) {
              if (acquiredLockHere && session) {
                await session.documents.handoffSourceEdit(docKey, sessionId);
                acquiredLockHere = false;
              }
              replyOk(frame.reqId, changed);
              return;
            }
            if (managed && !acquiredLockHere && session) {
              managedOwner =
                session.documents.advanceSourceEditVersion(docKey, sessionId, frame.version) ??
                managedOwner;
            }
            if (acquiredLockHere && managedOwner) {
              broadcastRaw({ type: "managedOwner", file: docKey, owner: managedOwner });
            }
            replyOk(frame.reqId, {
              ...changed,
              ...(managedOwner ? { managedOwner } : {}),
            });
          } catch (error) {
            if (acquiredLockHere && session) {
              try {
                const released = await session.documents.handoffSourceEdit(docKey, sessionId);
                broadcastRaw({ type: "managedOwner", file: docKey, owner: released });
              } catch {
                // Best-effort rollback on failed edit.
              }
            }
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      if (frame.type === "managedSave") {
        // Phase A runs inside the serial coordinator + `withDocumentLock` to capture `(docId, version, text)`
        // after all prior `changeDocument` frames, verifying `doc.version === frame.docVersion`.
        // Phase B runs outside the coordinator during disk I/O so newer typing (`changeDocument`) can advance
        // `serverDocVersion` and trigger `superseded: true` during Phase C reconciliation!
        let captured: {
          readonly docKey: string;
          readonly docId: string;
          readonly uri: string;
          readonly version: number;
          readonly text: string;
          readonly expectedHash: string | null;
        } | null = null;
        let captureError: unknown = null;
        let skippedInactive = false;

        const captureDone = enqueueSerial(async () => {
          if (shutdown.signal.aborted || !isActiveConnection(sessionId, connEpoch)) {
            skippedInactive = true;
            return;
          }
          try {
            const { docKey } = lsp.canonicalizeDocumentKey(frame.file);
            if (!session || !session.documents.isDocument(docKey)) {
              throw new CommandError({
                code: "NOT_ALLOWED",
                message: `${docKey} is not a managed document`,
              });
            }
            captured = await runPromise(
              lsp.withDocumentLock(
                docKey,
                Effect.gen(function* () {
                  const doc = yield* lsp.documentState(docKey);
                  if (doc.kind !== "editor-open") {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "NOT_ALLOWED",
                        message: `${docKey} is not open in editor`,
                      }),
                    );
                  }
                  if (doc.ownerSessionId !== sessionId) {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "NOT_ALLOWED",
                        message: `${docKey} is read-only in this session`,
                      }),
                    );
                  }
                  if (doc.version !== frame.docVersion) {
                    return yield* Effect.fail(
                      new CommandError({
                        code: "CONFLICT",
                        message: `${docKey} version mismatch (client requested v${frame.docVersion}, server is at v${doc.version})`,
                      }),
                    );
                  }
                  return {
                    docKey,
                    docId: doc.docId,
                    uri: doc.uri,
                    version: doc.version,
                    text: doc.text,
                    expectedHash:
                      frame.expectedDiskHash !== undefined ? frame.expectedDiskHash : doc.baseHash,
                  };
                }),
              ),
              { signal: shutdown.signal },
            );
          } catch (error) {
            captureError = error;
          }
        });

        void captureDone.then(async () => {
          if (skippedInactive) return;
          if (captureError !== null || captured === null) {
            replyErr(frame.reqId, captureError ?? new Error("Failed to capture document state"));
            return;
          }
          const phaseA = captured;
          try {
            const currentRoot = (await runPromise(projectService.current)).root;
            const saved = await session!.documents.saveManagedSource(
              phaseA.docKey,
              phaseA.text,
              phaseA.expectedHash,
              { ownerSessionId: sessionId, docVersion: phaseA.version },
            );
            await enqueueSerial(async () => {
              const effectiveSid = resolveEffectiveSessionId(sessionId);
              const liveDoc = await runPromise(lsp.documentState(phaseA.docKey), {
                signal: shutdown.signal,
              });
              if (liveDoc.kind !== "editor-open") {
                if (!isActiveConnection(sessionId, connEpoch)) return;
                throw new InvalidSaveReceiptError(`${phaseA.docKey} closed during save`);
              }
              const diskMeta = readRegularFileWithMeta(
                resolve(currentRoot, phaseA.docKey),
                MAX_CODE_FILE_BYTES,
                phaseA.docKey,
                { boundaryRoot: currentRoot },
              );
              if (Result.isFailure(diskMeta)) {
                throw new InvalidSaveReceiptError(diskMeta.failure.message);
              }
              const minted: SaveReceipt = saveReceipts.issue({
                docId: phaseA.docId,
                absPath: resolve(currentRoot, phaseA.docKey),
                file: phaseA.docKey,
                identity: diskMeta.success.identity,
                ownerSessionId: effectiveSid,
                version: phaseA.version,
                baseHash: saved.baseHash,
              });
              const consumed = saveReceipts.consume({
                receipt: minted.receipt,
                file: phaseA.docKey,
                docId: liveDoc.docId,
                docUri: liveDoc.uri,
                identity: diskMeta.success.identity,
                contentHash: hashUtf8Bytes(diskMeta.success.bytes),
                sessionId: effectiveSid,
              });
              if (!consumed.ok) {
                throw new InvalidSaveReceiptError(consumed.reason);
              }
              const marked = await runPromise(
                lsp.markDocumentSaved(
                  phaseA.docKey,
                  effectiveSid,
                  consumed.entry.version,
                  consumed.entry.saveRevision,
                  consumed.entry.baseHash,
                  saved.normalizedText,
                  consumed.entry.docId,
                  diskMeta.success.identity,
                ),
                { signal: shutdown.signal },
              );
              if (!marked.ok) {
                throw new InvalidSaveReceiptError(
                  `Cannot mark ${phaseA.docKey} saved: ${marked.reason}`,
                );
              }
              const managedOwner = session!.documents.getManagedOwner(phaseA.docKey);
              replyOk(frame.reqId, {
                ...marked,
                normalizedText: saved.normalizedText,
                managedOwner,
                saveReceipt: consumed.entry,
              });
            });
          } catch (error) {
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      if (frame.type === "markSaved") {
        void enqueueDoc(state, frame.file, async (docKey) => {
          try {
            const currentRoot = (await runPromise(projectService.current)).root;
            const doc = await runPromise(lsp.documentState(docKey), {
              signal: shutdown.signal,
            });
            if (doc.kind !== "editor-open") {
              throw new CommandError({
                code: "NOT_ALLOWED",
                message: `${docKey} is not open in editor`,
              });
            }
            const diskMeta = readRegularFileWithMeta(
              resolve(currentRoot, docKey),
              MAX_CODE_FILE_BYTES,
              docKey,
              { boundaryRoot: currentRoot },
            );
            if (Result.isFailure(diskMeta)) {
              throw new InvalidSaveReceiptError(diskMeta.failure.message);
            }
            const consumed = saveReceipts.consume({
              receipt: frame.receipt,
              file: docKey,
              docId: doc.docId,
              docUri: doc.uri,
              identity: diskMeta.success.identity,
              contentHash: hashUtf8Bytes(diskMeta.success.bytes),
              sessionId,
            });
            if (!consumed.ok) {
              throw new InvalidSaveReceiptError(consumed.reason);
            }
            const marked = await runPromise(
              lsp.markDocumentSaved(
                docKey,
                sessionId,
                consumed.entry.version,
                consumed.entry.saveRevision,
                consumed.entry.baseHash,
                undefined,
                consumed.entry.docId,
                diskMeta.success.identity,
              ),
              { signal: shutdown.signal },
            );
            if (!marked.ok) {
              throw new InvalidSaveReceiptError(`Cannot mark ${docKey} saved: ${marked.reason}`);
            }
            replyOk(frame.reqId, { ...marked, saveReceipt: consumed.entry });
          } catch (error) {
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      if (frame.type === "revertDocument") {
        void enqueueDoc(state, frame.file, async (docKey) => {
          try {
            const reverted = await runPromise(lsp.revertDocument(docKey, sessionId), {
              signal: shutdown.signal,
            });
            if (!reverted.ok) {
              throw new CommandError({
                code: "NOT_ALLOWED",
                message: `Cannot revert ${docKey}: ${reverted.reason}`,
              });
            }
            replyOk(frame.reqId, reverted);
          } catch (error) {
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      if (frame.type === "handoff") {
        void enqueueDoc(state, frame.file, async (docKey) => {
          try {
            if (!session || !session.documents.isDocument(docKey)) {
              replyOk(frame.reqId, { file: docKey, owner: { mode: "clean" } });
              return;
            }
            const doc = await runPromise(lsp.documentState(docKey), {
              signal: shutdown.signal,
            });
            if (doc.kind === "editor-open" && doc.ownerSessionId === sessionId && doc.dirty) {
              throw new CommandError({
                code: "UNSAVED_FILE",
                message: `${docKey} has unsaved source edits; save or discard before handoff`,
              });
            }
            const nextOwner = await session.documents.handoffSourceEdit(docKey, sessionId);
            broadcastRaw({ type: "managedOwner", file: docKey, owner: nextOwner });
            replyOk(frame.reqId, { file: docKey, owner: nextOwner });
          } catch (error) {
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      if (frame.type === "closeDocument") {
        void enqueueDoc(state, frame.file, async (docKey) => {
          let closeError: unknown = null;
          const candidateOwners = [sessionId, ...(migratedPredecessors.get(sessionId) ?? [])];
          for (const ownerSid of candidateOwners) {
            try {
              await runPromise(lsp.closeDocument(docKey, ownerSid), {
                signal: shutdown.signal,
              });
            } catch (error) {
              if (closeError === null) closeError = error;
            }
            if (session?.documents.isDocument(docKey)) {
              try {
                const nextOwner = await session.documents.handoffSourceEdit(docKey, ownerSid);
                broadcastRaw({ type: "managedOwner", file: docKey, owner: nextOwner });
              } catch (handoffError) {
                if (closeError === null) closeError = handoffError;
              }
            }
          }
          if (closeError !== null) {
            replyErr(frame.reqId, closeError);
            return;
          }
          replyOk(frame.reqId, { file: docKey, closed: true });
        });
        return;
      }

      if (frame.type === "takeOver") {
        void enqueueDoc(state, frame.file, async (docKey) => {
          try {
            const managed = session?.documents.isDocument(docKey) ?? false;
            if (managed && session!.documents.getManagedOwner(docKey).mode === "visual") {
              throw new ManagedVisualDirtyError(docKey);
            }
            const res = await runPromise(lsp.takeOverDocument(frame.file, sessionId), {
              signal: shutdown.signal,
            });
            if (res.ok) {
              if (managed && session!.documents.getManagedOwner(res.file).mode === "source") {
                const nextOwner = await session!.documents.transferSourceEdit(
                  res.file,
                  sessionId,
                  res.serverVersion,
                );
                broadcastRaw({ type: "managedOwner", file: res.file, owner: nextOwner });
              }
              if (res.previousOwnerSessionId !== "" && res.previousOwnerSessionId !== sessionId) {
                const prevRec = sessions.get(res.previousOwnerSessionId);
                if (prevRec?.phase === "connected") {
                  sendTo(prevRec.socket, {
                    type: "accessChanged",
                    file: res.file,
                    access: "ro",
                    ownerSessionId: sessionId,
                  });
                }
              }
            }
            replyOk(frame.reqId, res);
          } catch (error) {
            replyErr(frame.reqId, error);
          }
        });
        return;
      }

      // Interactive `lspRequest`: wait for queued mutations on the serial coordinator so didChange(V+1)
      // strictly precedes lspRequest(V+1), then run concurrently with cancellation & epoch guards.
      const waitQueue = coordinatorTail;
      const abort = new AbortController();
      state.inFlight.set(frame.reqId, abort);
      const signal = AbortSignal.any([abort.signal, shutdown.signal]);

      void waitQueue.then(async () => {
        if (abort.signal.aborted || !isActiveConnection(sessionId, connEpoch)) {
          state.inFlight.delete(frame.reqId);
          return;
        }
        try {
          const runEffect = (): Effect.Effect<unknown, unknown> => {
            switch (frame.method) {
              case "completion":
                if (!frame.file || frame.line === undefined || frame.column === undefined) {
                  return Effect.fail(new Error("completion requires file, line, column"));
                }
                return lsp.completion(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.docVersion,
                  frame.lspGeneration,
                  frame.context as LspCompletionContext | undefined,
                );
              case "completionResolve":
                return lsp.completionResolve(
                  frame.rawItem,
                  frame.docVersion,
                  frame.lspGeneration,
                  frame.file,
                );
              case "signatureHelp":
                if (!frame.file || frame.line === undefined || frame.column === undefined) {
                  return Effect.fail(new Error("signatureHelp requires file, line, column"));
                }
                return lsp.signatureHelp(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.docVersion,
                  frame.lspGeneration,
                  frame.context as LspSignatureHelpContext | undefined,
                );
              case "hover":
                if (!frame.file || frame.line === undefined || frame.column === undefined) {
                  return Effect.fail(new Error("hover requires file, line, column"));
                }
                return lsp.hoverInteractive(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.docVersion,
                  frame.lspGeneration,
                );
              case "definition":
                if (!frame.file || frame.line === undefined || frame.column === undefined) {
                  return Effect.fail(new Error("definition requires file, line, column"));
                }
                return lsp.definitionInteractive(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.docVersion,
                  frame.lspGeneration,
                );
              case "typeDefinition":
                if (!frame.file || frame.line === undefined || frame.column === undefined) {
                  return Effect.fail(new Error("typeDefinition requires file, line, column"));
                }
                return lsp.typeDefinition(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.docVersion,
                  frame.lspGeneration,
                );
              case "references":
                if (!frame.file || frame.line === undefined || frame.column === undefined) {
                  return Effect.fail(new Error("references requires file, line, column"));
                }
                return lsp.referencesInteractive(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.docVersion,
                  frame.lspGeneration,
                );
              case "documentSymbol":
                if (!frame.file) {
                  return Effect.fail(new Error("documentSymbol requires file"));
                }
                return lsp.documentSymbols(frame.file, frame.docVersion, frame.lspGeneration);
              case "prepareRename":
                if (!frame.file || frame.line === undefined || frame.column === undefined) {
                  return Effect.fail(new Error("prepareRename requires file, line, column"));
                }
                return lsp.prepareRename(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.docVersion,
                  frame.lspGeneration,
                );
              case "rename":
                if (
                  !frame.file ||
                  frame.line === undefined ||
                  frame.column === undefined ||
                  frame.newName === undefined
                ) {
                  return Effect.fail(new Error("rename requires file, line, column, newName"));
                }
                return lsp.rename(
                  frame.file,
                  frame.line,
                  frame.column,
                  frame.newName,
                  frame.docVersion,
                  frame.lspGeneration,
                );
            }
          };

          const exit = await runPromiseExit(runEffect(), { signal });
          if (abort.signal.aborted || !isActiveConnection(sessionId, connEpoch)) return;
          if (exit._tag === "Failure") {
            if (Cause.hasInterruptsOnly(exit.cause)) return;
            replyErr(frame.reqId, Cause.squash(exit.cause));
          } else {
            replyOk(frame.reqId, exit.value);
          }
        } catch (error) {
          if (!abort.signal.aborted && isActiveConnection(sessionId, connEpoch)) {
            replyErr(frame.reqId, error);
          }
        } finally {
          state.inFlight.delete(frame.reqId);
        }
      });
    };

    yield* server.socket<LspSocketState>(
      "/_editor/lsp",
      {
        protocol: LSP_WS_PROTOCOL,
        maxQueuedMessages: 1024,
        maxQueuedBytes: 16 * 1024 * 1024,
        upgrade(request) {
          const refused = refuseEditorWsUpgrade(request, {
            origin,
            protocol: LSP_WS_PROTOCOL,
            token,
          });
          if (refused) return refused;
          return {
            sessionId: crypto.randomUUID(),
            resumeSecret: crypto.randomUUID(),
            connEpoch: bumpEpoch(),
            inFlight: new Map(),
            closed: false,
          };
        },
        open(socket) {
          sockets.add(socket);
          sessions.set(socket.data.sessionId, {
            phase: "connected",
            sessionId: socket.data.sessionId,
            resumeSecret: socket.data.resumeSecret,
            epoch: socket.data.connEpoch,
            socket,
          });
          sendTo(socket, {
            type: "welcome",
            sessionId: socket.data.sessionId,
            resumeSecret: socket.data.resumeSecret,
            lspGeneration: currentGeneration(),
          });
          sendTo(socket, snapshot());
        },
        message(socket, raw) {
          if (!isActiveConnection(socket.data.sessionId, socket.data.connEpoch)) {
            return;
          }
          if (typeof raw !== "string") {
            socket.close(1003, "only text frames are understood");
            return;
          }
          if (Buffer.byteLength(raw, "utf8") > MAX_WS_FRAME_BYTES) {
            const match = /"reqId"\s*:\s*"([^"]{1,128})"/.exec(raw);
            if (match?.[1]) {
              sendTo(socket, {
                type: "response",
                reqId: match[1],
                ok: false,
                error: {
                  code: "PAYLOAD_TOO_LARGE",
                  message: `WebSocket frame exceeds ${MAX_WS_FRAME_BYTES} bytes limit`,
                },
              });
            }
            return;
          }
          let json: unknown;
          try {
            json = JSON.parse(raw);
          } catch {
            return;
          }
          const decoded = decodeClientFrame(json);
          if (Result.isFailure(decoded)) {
            const reqId =
              typeof json === "object" &&
              json !== null &&
              "reqId" in json &&
              typeof (json as { reqId?: unknown }).reqId === "string"
                ? (json as { reqId: string }).reqId
                : "";
            if (reqId) {
              sendTo(socket, {
                type: "response",
                reqId,
                ok: false,
                error: { code: "BAD_MESSAGE", message: String(decoded.failure) },
              });
            }
            return;
          }
          handleFrame(socket, decoded.success);
        },
        close(socket) {
          socket.data.closed = true;
          sockets.delete(socket);
          for (const ctrl of socket.data.inFlight.values()) ctrl.abort();
          socket.data.inFlight.clear();

          const sid = socket.data.sessionId;
          const rec = sessions.get(sid);
          if (
            rec === undefined ||
            rec.phase !== "connected" ||
            rec.epoch !== socket.data.connEpoch
          ) {
            return;
          }
          const graceEpoch = bumpEpoch();
          if (disconnectGraceMs <= 0) {
            const dummyTimer = setTimeout(() => {}, 0);
            clearTimeout(dummyTimer);
            sessions.set(sid, {
              phase: "grace",
              sessionId: sid,
              resumeSecret: rec.resumeSecret,
              epoch: graceEpoch,
              timer: dummyTimer,
            });
            void enqueueSerial(() => releaseSessionInCoordinator(sid, graceEpoch));
          } else {
            const timer = setTimeout(() => {
              void enqueueSerial(() => releaseSessionInCoordinator(sid, graceEpoch));
            }, disconnectGraceMs);
            timer.unref();
            sessions.set(sid, {
              phase: "grace",
              sessionId: sid,
              resumeSecret: rec.resumeSecret,
              epoch: graceEpoch,
              timer,
            });
          }
        },
      },
      owner,
    );

    const NO_STORE = { "Cache-Control": "no-store" };
    const withNoStore = (response: Response): Response => {
      if (!response.headers.has("Cache-Control")) {
        response.headers.set("Cache-Control", "no-store");
      }
      return response;
    };
    const sanitizeLspHttpError = (cause: unknown): string => {
      const stripFrames = (text: string): string =>
        text.replace(/\r?\n\s+at\s+[\s\S]*$/u, "").trim();
      if (!cause || typeof cause !== "object") return "LSP request failed";
      const err = cause as {
        readonly _tag?: unknown;
        readonly reason?: unknown;
        readonly method?: unknown;
        readonly code?: unknown;
        readonly detail?: unknown;
        readonly what?: unknown;
        readonly timeoutMs?: unknown;
        readonly file?: unknown;
        readonly message?: unknown;
      };
      switch (err._tag) {
        case "LspExecutableError":
          return `[lsp] ${typeof err.reason === "string" ? err.reason : "TypeScript executable unavailable"}`;
        case "LspSpawnError":
          return "[lsp] could not start TypeScript language server";
        case "LspProtocolError":
          return `[lsp] ${String(err.method)} failed (${String(err.code)}): ${stripFrames(String(err.detail ?? ""))}`;
        case "LspClosedError":
          return `[lsp] language server closed: ${stripFrames(String(err.reason ?? ""))}`;
        case "LspTimeoutError":
          return `[lsp] ${String(err.what)} timed out after ${String(err.timeoutMs)}ms`;
        case "LspFileError":
          return `[lsp] cannot read ${String(err.file)}: ${stripFrames(String(err.reason ?? ""))}`;
        default: {
          if (typeof err.message === "string") {
            const firstLine = stripFrames(err.message).split(/\r?\n/u, 1)[0]?.trim() ?? "";
            if (firstLine.length > 0) return firstLine;
          }
          return "LSP request failed";
        }
      }
    };

    const post = <A>(
      path: string,
      schema: Schema.Decoder<A, never>,
      run: (body: A) => Effect.Effect<unknown, unknown>,
    ) =>
      server.route(
        path,
        async (request) => {
          const refused = refusePostRequest(request, auth);
          if (refused) return withNoStore(refused);
          const parsed = await decodeStrictJsonBody(request, schema);
          if (Result.isFailure(parsed)) return withNoStore(parsed.failure);
          // A client that goes away—or an editor that closes—takes its request with it.
          const signal = AbortSignal.any([request.signal, shutdown.signal]);
          const exit = await runPromiseExit(run(parsed.success), { signal });
          if (exit._tag === "Failure") {
            if (Cause.hasInterruptsOnly(exit.cause)) {
              return new Response("The request was cancelled", { status: 503, headers: NO_STORE });
            }
            const error = Cause.squash(exit.cause) as {
              readonly _tag?: string;
              readonly code?: number;
            };
            const status =
              error._tag === "LspProtocolError" && error.code === -32602
                ? 400
                : error._tag === "LspTimeoutError"
                  ? 504
                  : error._tag === "LspExecutableError" ||
                      error._tag === "LspSpawnError" ||
                      error._tag === "LspClosedError" ||
                      error._tag === "LspFileError"
                    ? 503
                    : 500;
            log.warn("LSP route {path} failed: {message}", {
              path,
              message: Cause.pretty(exit.cause),
            });
            return new Response(sanitizeLspHttpError(error), { status, headers: NO_STORE });
          }
          return Response.json(exit.value, { headers: NO_STORE });
        },
        owner,
      );

    yield* post("/api/content/references/resync", EmptyBody, () => lsp.scanCodeReferences());
    yield* post("/_editor/lsp/symbols", SymbolsBody, ({ query }) =>
      lsp.workspaceSymbols(query).pipe(Effect.map((symbols) => ({ symbols }))),
    );
    yield* post("/_editor/lsp/component", ComponentBody, ({ component }) =>
      lsp.findComponent(component),
    );
    yield* post("/_editor/lsp/references", ReferencesBody, (body) =>
      ("component" in body
        ? lsp.componentReferences(body.component)
        : lsp.references(body.file, body.line, body.column)
      ).pipe(Effect.map((locations) => ({ locations }))),
    );
    yield* post("/_editor/lsp/definition", PositionBody, ({ file, line, column }) =>
      lsp.definition(file, line, column).pipe(Effect.map((locations) => ({ locations }))),
    );
    yield* post("/_editor/lsp/hover", PositionBody, ({ file, line, column }) =>
      lsp.hover(file, line, column).pipe(Effect.map((hover) => ({ hover }))),
    );
    return controller;
  });

/**
 * Hosts one `ProjectLsp` instance for the open game project and bridges it to the editor frontend over
 * authenticated HTTP routes and `/_editor/lsp` WebSocket push. Shared by both the Electrobun desktop shell and
 * browser-mode `takten editor`.
 */
export const lspRoutes = (options: LspRoutesOptions) =>
  definePlugin({
    name: "lsp-routes",
    requires: [ProjectServiceKey, ServerServiceKey],
    layer: () => Layer.effectDiscard(mountLspRoutes(options)),
  });
