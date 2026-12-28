import { existsSync, lstatSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { logger } from "@takten/log";
import { Deferred, Effect, PubSub, Ref, Result, Semaphore, SubscriptionRef } from "effect";

import { readProjectContentLayout } from "../../contentMapper/controlledConfig";
import {
  checkProjectPath,
  formatFileIdentity,
  isCaseInsensitiveRoot,
  MAX_CODE_FILE_BYTES,
  resolveEngineReadPath,
  type FileIdentity,
} from "../../pathPolicy";
import {
  CLOSED_DOC_STATE,
  isContentMappedFile,
  isTsLspFile,
  transitionChangeEditor,
  transitionCloseEditor,
  transitionDiskChanged,
  transitionMarkSaved,
  transitionOpenAnchor,
  transitionOpenEditor,
  transitionRevertEditor,
  transitionTakeOverEditor,
  type LspContentChange,
  type LspDocNotification,
  type LspDocState,
  type LspDocumentTable,
} from "../documents";
import { collectConfigFileHashes, isResolutionConfigFile } from "../references";
import type { LspTransport } from "../transport";
import {
  LspClosedError,
  type CodeDiagnostic,
  type LspChangeDocumentResult,
  type LspError,
  type LspExternalDocEvent,
  type LspMarkSavedResult,
  type LspOpenDocumentResult,
  type LspRevertDocumentResult,
  type LspTakeOverDocumentResult,
  type WatchedFileChange,
} from "../types";
import {
  discoverProjectSourceFiles,
  inside,
  languageIdOf,
  readPreviewLine,
  WATCH_CHANGE_TYPE,
  type LspPathHelpers,
} from "./helpers";
import type { ReferenceScanner } from "./referenceScanner";
import type { LspSupervisor } from "./supervisor";

const log = logger("lsp");

export interface CanonicalDocumentKey {
  readonly lockKey: string;
  readonly docKey: string;
  readonly identity: FileIdentity | null;
}

export interface DocumentCore {
  readonly canonicalizeDocumentKey: (rawFile: string) => CanonicalDocumentKey;
  readonly withDocumentLock: <A, E, R>(
    file: string,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly previewLineFor: (file: string, line1Based: number) => string | undefined;
  readonly emitDocNotification: (
    transport: LspTransport,
    file: string,
    notification: LspDocNotification | undefined,
    isLspSyncedFile: (file: string) => boolean,
  ) => Effect.Effect<void, LspClosedError>;
  readonly openAnchor: (
    transport: LspTransport,
    relFile: string,
    isLspSyncedFile: (file: string) => boolean,
  ) => Effect.Effect<void, LspError>;
  readonly replayDocuments: (
    transport: LspTransport,
    isLspSyncedFile: (file: string) => boolean,
  ) => Effect.Effect<void, LspError>;
}

export function createDocumentCore(options: {
  readonly projectRoot: string;
  readonly realEngineRoot: string;
  readonly docTable: LspDocumentTable;
  readonly paths: LspPathHelpers;
}): DocumentCore {
  const { projectRoot, realEngineRoot, docTable, paths } = options;

  const docLocks = new Map<string, Semaphore.Semaphore>();
  const getDocLock = (lockKey: string): Semaphore.Semaphore => {
    let lock = docLocks.get(lockKey);
    if (!lock) {
      lock = Semaphore.makeUnsafe(1);
      docLocks.set(lockKey, lock);
    }
    return lock;
  };

  const canonicalizeDocumentKey = (rawFile: string): CanonicalDocumentKey => {
    if (rawFile.startsWith("engine/")) {
      const eng = resolveEngineReadPath(realEngineRoot, rawFile);
      if (Result.isSuccess(eng)) {
        const st = lstatSync(eng.success, { bigint: true, throwIfNoEntry: false });
        const identity =
          st && !st.isSymbolicLink() && (st.isFile() || st.isDirectory())
            ? { dev: st.dev, ino: st.ino }
            : null;
        const rel = inside(realEngineRoot, eng.success);
        const canonical =
          rel !== null ? `engine/${rel.normalize("NFC")}` : rawFile.normalize("NFC");
        const docKey = docTable.resolveKey(canonical, identity);
        const lockKey =
          identity !== null ? `ino:${formatFileIdentity(identity)}` : `engine:${canonical}`;
        return { lockKey, docKey, identity };
      }
      return { lockKey: `raw:${rawFile}`, docKey: rawFile, identity: null };
    }
    const checked = checkProjectPath(projectRoot, rawFile, "read");
    if (Result.isSuccess(checked)) {
      if (!checked.success.exists) {
        const existing = docTable.get(checked.success.canonicalPath);
        if (existing.kind === "editor-open" && existing.identity != null) {
          return {
            lockKey: `ino:${formatFileIdentity(existing.identity)}`,
            docKey: checked.success.canonicalPath,
            identity: existing.identity,
          };
        }
        return {
          lockKey: checked.success.identityKey,
          docKey: checked.success.canonicalPath,
          identity: null,
        };
      }
      const resolvedKey = docTable.resolveKey(
        checked.success.canonicalPath,
        checked.success.identity,
      );
      let docKey = resolvedKey;
      if (resolvedKey !== checked.success.canonicalPath && checked.success.identity !== null) {
        const mappedStat = lstatSync(join(checked.success.realRoot, resolvedKey), {
          bigint: true,
          throwIfNoEntry: false,
        });
        const mappedStillSameInode =
          mappedStat !== undefined &&
          !mappedStat.isSymbolicLink() &&
          mappedStat.dev === checked.success.identity.dev &&
          mappedStat.ino === checked.success.identity.ino;
        if (!mappedStillSameInode) {
          docKey = checked.success.canonicalPath;
        }
      }
      return {
        lockKey: checked.success.identityKey,
        docKey,
        identity: checked.success.identity,
      };
    }
    const normalized = rawFile.normalize("NFC");
    const existing = docTable.get(normalized);
    if (existing.kind === "editor-open" && existing.identity != null) {
      return {
        lockKey: `ino:${formatFileIdentity(existing.identity)}`,
        docKey: normalized,
        identity: existing.identity,
      };
    }
    const fallbackLock = isCaseInsensitiveRoot(projectRoot)
      ? `path:${normalized.toLowerCase()}`
      : `path:${normalized}`;
    return { lockKey: fallbackLock, docKey: normalized, identity: null };
  };

  const withDocumentLock = <A, E, R>(
    file: string,
    effect: Effect.Effect<A, E, R>,
  ): Effect.Effect<A, E, R> =>
    Effect.suspend(() => getDocLock(canonicalizeDocumentKey(file).lockKey).withPermit(effect));

  const previewLineFor = (file: string, line1Based: number): string | undefined => {
    const docKey = canonicalizeDocumentKey(file).docKey;
    const openState = docTable.get(docKey);
    if (openState.kind === "editor-open") {
      const line = openState.text.split(/\r?\n/)[line1Based - 1]?.trim();
      return line && line.length > 0 ? line : undefined;
    }
    return readPreviewLine(paths.toAbsolutePath(file), line1Based);
  };

  const emitDocNotification = Effect.fnUntraced(function* (
    transport: LspTransport,
    file: string,
    notification: LspDocNotification | undefined,
    isLspSyncedFile: (file: string) => boolean,
  ) {
    if (!notification || !isLspSyncedFile(file)) return;
    yield* transport.notify(notification.method, notification.params);
  });

  const openAnchor = Effect.fnUntraced(function* (
    transport: LspTransport,
    relFile: string,
    isLspSyncedFile: (file: string) => boolean,
  ) {
    const absPath = resolve(projectRoot, relFile);
    if (!existsSync(absPath)) return;
    const uri = pathToFileURL(absPath).href;
    const prev = docTable.get(relFile);
    if (prev.kind === "anchor-only" || (prev.kind === "editor-open" && prev.isAnchor)) {
      return;
    }
    const loaded =
      prev.kind === "closed" ? yield* paths.readSourceWithMeta(relFile, absPath) : null;
    const trans = transitionOpenAnchor(prev, {
      uri,
      languageId: languageIdOf(absPath),
      diskText: loaded?.text ?? "",
      ...(loaded !== null ? { hasBom: loaded.hasBom } : {}),
    });
    docTable.set(relFile, trans.state);
    yield* emitDocNotification(transport, relFile, trans.notification, isLspSyncedFile);
  });

  // Replay all tracked `anchor-only` and `editor-open` documents onto a fresh `tsc --lsp`.
  const replayDocuments = Effect.fnUntraced(function* (
    transport: LspTransport,
    isLspSyncedFile: (file: string) => boolean,
  ) {
    for (const entry of docTable.replayEntries()) {
      if (!isLspSyncedFile(entry.file)) continue;
      if (entry.kind === "editor-open") {
        yield* transport.notify("textDocument/didOpen", {
          textDocument: {
            uri: entry.uri,
            languageId: entry.languageId,
            version: entry.version,
            text: entry.text,
          },
        });
      } else {
        const absPath = resolve(projectRoot, entry.file);
        if (!existsSync(absPath)) {
          docTable.set(entry.file, CLOSED_DOC_STATE);
          continue;
        }
        const diskText = yield* paths.readSource(entry.file, absPath);
        yield* transport.notify("textDocument/didOpen", {
          textDocument: {
            uri: entry.uri,
            languageId: entry.languageId,
            version: entry.version,
            text: diskText,
          },
        });
      }
    }
  });

  return {
    canonicalizeDocumentKey,
    withDocumentLock,
    previewLineFor,
    emitDocNotification,
    openAnchor,
    replayDocuments,
  };
}

export interface CreateDocSessionsOptions {
  readonly projectRoot: string;
  readonly contentMapperWanted: boolean;
  readonly docTable: LspDocumentTable;
  readonly docCore: DocumentCore;
  readonly paths: LspPathHelpers;
  readonly supervisor: LspSupervisor;
  readonly referenceScanner: ReferenceScanner;
}

export interface DocSessions {
  readonly externalDocPubSub: PubSub.PubSub<LspExternalDocEvent>;
  readonly documentState: (file: string) => Effect.Effect<LspDocState>;
  readonly openDocument: (
    file: string,
    sessionId: string,
    openOptions?: { readonly forceReadOnly?: boolean },
  ) => Effect.Effect<LspOpenDocumentResult, LspError>;
  readonly changeDocument: (
    file: string,
    sessionId: string,
    version: number,
    changes: readonly LspContentChange[],
  ) => Effect.Effect<LspChangeDocumentResult, LspError>;
  readonly takeOverDocument: (
    file: string,
    newOwnerSessionId: string,
  ) => Effect.Effect<LspTakeOverDocumentResult, LspError>;
  readonly markDocumentSaved: (
    file: string,
    sessionId: string,
    savedVersion: number,
    saveRevision: number,
    baseHash: string,
    normalizedText?: string,
    expectedDocId?: string,
    identity?: FileIdentity | null,
  ) => Effect.Effect<LspMarkSavedResult, LspError>;
  readonly revertDocument: (
    file: string,
    sessionId: string,
  ) => Effect.Effect<LspRevertDocumentResult, LspError>;
  readonly migrateSession: (
    oldSessionId: string,
    newSessionId: string,
    excludeFiles?: ReadonlySet<string>,
  ) => Effect.Effect<readonly string[]>;
  readonly closeDocument: (file: string, sessionId: string) => Effect.Effect<void, LspError>;
  readonly closeSession: (sessionId: string) => Effect.Effect<readonly string[], LspError>;
  readonly dirtyManagedBuffers: () => ReadonlyMap<string, string>;
  readonly activeManagedBuffers: () => ReadonlyMap<
    string,
    {
      readonly text: string;
      readonly dirty: boolean;
      readonly version: number;
      readonly ownerSessionId: string;
      readonly docId: string;
    }
  >;
  readonly notifyFilesChanged: (
    changes: readonly WatchedFileChange[],
  ) => Effect.Effect<void, LspError>;
  readonly refreshDiagnostics: () => Effect.Effect<readonly CodeDiagnostic[], LspError>;
}

export const createDocSessions = Effect.fnUntraced(function* (
  options: CreateDocSessionsOptions,
): Effect.fn.Return<DocSessions> {
  const {
    projectRoot,
    contentMapperWanted,
    docTable,
    docCore,
    paths,
    supervisor,
    referenceScanner,
  } = options;

  const externalDocPubSub = yield* PubSub.unbounded<LspExternalDocEvent>();

  const emitNotification = (
    transport: LspTransport,
    file: string,
    notification: LspDocNotification | undefined,
  ) => docCore.emitDocNotification(transport, file, notification, supervisor.isLspSyncedFile);

  const documentState = (file: string): Effect.Effect<LspDocState> =>
    Effect.sync(() => docTable.get(docCore.canonicalizeDocumentKey(file).docKey));

  const openDocument = Effect.fn("ProjectLsp.openDocument")(function* (
    file: string,
    sessionId: string,
    openOptions?: { readonly forceReadOnly?: boolean },
  ): Effect.fn.Return<LspOpenDocumentResult, LspError> {
    const { canonicalFile, absPath, readOnly, identity, boundaryRoot } =
      yield* paths.resolvePolicyPath("textDocument/didOpen", file);
    const docKey = docCore.canonicalizeDocumentKey(canonicalFile).docKey;
    // Strictly await server readiness OUTSIDE `withDocumentLock` (`serverReady -> documentLock`),
    // preventing lock-order inversion against `initializeServer` opening project anchors.
    const needsLspServer =
      isTsLspFile(docKey) || (contentMapperWanted && isContentMappedFile(docKey));
    const readyServer = needsLspServer
      ? yield* supervisor.getServer()
      : yield* Ref.get(supervisor.activeRef);

    return yield* docCore.withDocumentLock(
      docKey,
      Effect.gen(function* () {
        const forceReadOnly = Boolean(openOptions?.forceReadOnly || readOnly);
        const uri = pathToFileURL(absPath).href;

        const server = (yield* Ref.get(supervisor.activeRef)) ?? readyServer;
        const gen = yield* SubscriptionRef.get(supervisor.lspGeneration);

        const prev = docTable.get(docKey);
        const readLoaded =
          prev.kind === "editor-open"
            ? {
                text: prev.text,
                hasBom: prev.hasBom,
                baseHash: prev.baseHash,
                identity: prev.identity ?? identity,
              }
            : yield* paths.readSourceWithMeta(docKey, absPath, boundaryRoot, identity);
        const diskText = readLoaded.text;
        const baseHash = readLoaded.baseHash;

        const trans = transitionOpenEditor(prev, {
          docId: prev.kind === "editor-open" ? prev.docId : docTable.nextDocId(),
          uri,
          languageId: languageIdOf(absPath),
          sessionId,
          diskText,
          baseHash,
          hasBom: readLoaded.hasBom,
          identity: readLoaded.identity,
          forceReadOnly,
        });
        docTable.set(docKey, trans.state);
        docTable.addViewer(docKey, sessionId);
        if (server !== null && trans.notification) {
          yield* emitNotification(server.transport, docKey, trans.notification).pipe(
            Effect.catchTag("LspClosedError", () => Effect.void),
          );
        }
        if (server !== null && supervisor.isLspSyncedFile(docKey)) {
          yield* supervisor.scheduleSingleFileDiagnostics(server, docKey);
        }
        return {
          file: docKey,
          docId: trans.state.docId,
          serverVersion: trans.state.version,
          lspGeneration: gen,
          text: trans.state.text,
          baseHash: trans.state.baseHash,
          hasBom: trans.state.hasBom,
          dirty: trans.state.dirty,
          access: trans.access,
          ownerSessionId: trans.state.ownerSessionId,
        };
      }),
    );
  });

  const changeDocument = Effect.fn("ProjectLsp.changeDocument")(function* (
    file: string,
    sessionId: string,
    version: number,
    changes: readonly LspContentChange[],
  ): Effect.fn.Return<LspChangeDocumentResult, LspError> {
    return yield* docCore.withDocumentLock(
      file,
      Effect.gen(function* () {
        const gen = yield* SubscriptionRef.get(supervisor.lspGeneration);
        if (!file.startsWith("engine/")) {
          const writeCheck = checkProjectPath(projectRoot, file, "write");
          if (Result.isFailure(writeCheck)) {
            const cur = docTable.get(docCore.canonicalizeDocumentKey(file).docKey);
            return {
              ok: false as const,
              reason: "read-only" as const,
              ...(cur.kind === "editor-open" ? { currentVersion: cur.version } : {}),
              lspGeneration: gen,
            };
          }
        } else {
          return { ok: false as const, reason: "read-only" as const, lspGeneration: gen };
        }
        const docKey = docCore.canonicalizeDocumentKey(file).docKey;
        const prev = docTable.get(docKey);
        const res = transitionChangeEditor(prev, {
          sessionId,
          version,
          changes,
        });
        if (!res.ok) {
          return {
            ok: false as const,
            reason: res.reason,
            ...(res.currentVersion !== undefined ? { currentVersion: res.currentVersion } : {}),
            lspGeneration: gen,
          };
        }
        if (Buffer.byteLength(res.state.text, "utf8") > MAX_CODE_FILE_BYTES) {
          return {
            ok: false as const,
            reason: "too-large" as const,
            ...(prev.kind === "editor-open" ? { currentVersion: prev.version } : {}),
            lspGeneration: gen,
          };
        }
        docTable.set(docKey, res.state);
        if (supervisor.isLspSyncedFile(docKey)) {
          if (isTsLspFile(docKey)) referenceScanner.bumpLiveOverlay();
          const server = yield* supervisor.getServer();
          const activeGen = yield* SubscriptionRef.get(supervisor.lspGeneration);
          yield* emitNotification(server.transport, docKey, res.notification).pipe(
            Effect.catchTag("LspClosedError", () => Effect.void),
          );
          yield* supervisor.scheduleSingleFileDiagnostics(server, docKey);
          if (isContentMappedFile(docKey)) {
            yield* supervisor.scheduleContentImpactDiagnostics(server, docKey);
          }
          return {
            ok: true as const,
            file: docKey,
            serverVersion: res.state.version,
            lspGeneration: activeGen,
            text: res.state.text,
            dirty: res.state.dirty,
          };
        }
        return {
          ok: true as const,
          file: docKey,
          serverVersion: res.state.version,
          lspGeneration: gen,
          text: res.state.text,
          dirty: res.state.dirty,
        };
      }),
    );
  });

  const takeOverDocument = Effect.fn("ProjectLsp.takeOverDocument")(function* (
    file: string,
    newOwnerSessionId: string,
  ): Effect.fn.Return<LspTakeOverDocumentResult, LspError> {
    return yield* docCore.withDocumentLock(
      file,
      Effect.gen(function* () {
        const gen = yield* SubscriptionRef.get(supervisor.lspGeneration);
        if (file.startsWith("engine/")) {
          return { ok: false as const, reason: "read-only" as const, lspGeneration: gen };
        }
        const writeCheck = checkProjectPath(projectRoot, file, "write");
        if (Result.isFailure(writeCheck)) {
          return { ok: false as const, reason: "read-only" as const, lspGeneration: gen };
        }
        const docKey = docCore.canonicalizeDocumentKey(writeCheck.success.canonicalPath).docKey;
        const res = transitionTakeOverEditor(docTable.get(docKey), newOwnerSessionId);
        if (!res.ok) {
          return { ok: false as const, reason: "not-open" as const, lspGeneration: gen };
        }
        docTable.set(docKey, res.state);
        docTable.addViewer(docKey, newOwnerSessionId);
        return {
          ok: true as const,
          file: docKey,
          serverVersion: res.state.version,
          lspGeneration: gen,
          text: res.state.text,
          baseHash: res.state.baseHash,
          hasBom: res.state.hasBom,
          dirty: res.state.dirty,
          previousOwnerSessionId: res.previousOwnerSessionId,
        };
      }),
    );
  });

  const markDocumentSaved = Effect.fn("ProjectLsp.markDocumentSaved")(function* (
    file: string,
    sessionId: string,
    savedVersion: number,
    saveRevision: number,
    baseHash: string,
    normalizedText?: string,
    expectedDocId?: string,
    identity?: FileIdentity | null,
  ): Effect.fn.Return<LspMarkSavedResult, LspError> {
    return yield* docCore.withDocumentLock(
      file,
      Effect.gen(function* () {
        const docKey = docCore.canonicalizeDocumentKey(file).docKey;
        const res = transitionMarkSaved(docTable.get(docKey), {
          sessionId,
          savedVersion,
          saveRevision,
          baseHash,
          ...(expectedDocId !== undefined ? { expectedDocId } : {}),
          ...(identity !== undefined ? { identity } : {}),
          ...(normalizedText !== undefined ? { normalizedText } : {}),
        });
        if (!res.ok) {
          return { ok: false as const, reason: res.reason };
        }
        docTable.set(docKey, res.state);
        if (isTsLspFile(docKey)) {
          referenceScanner.bumpLiveOverlay();
        }
        const server = yield* Ref.get(supervisor.activeRef);
        if (server !== null && res.notification && supervisor.isLspSyncedFile(docKey)) {
          yield* emitNotification(server.transport, docKey, res.notification).pipe(
            Effect.catchTag("LspClosedError", () => Effect.void),
          );
          yield* supervisor.scheduleSingleFileDiagnostics(server, docKey);
          if (isContentMappedFile(docKey)) {
            yield* supervisor.scheduleContentImpactDiagnostics(server, docKey);
          }
        }
        return {
          ok: true as const,
          file: docKey,
          superseded: res.superseded,
          serverVersion: res.state.version,
          savedVersion,
          saveRevision,
          baseHash: res.state.baseHash,
          text: res.state.text,
          dirty: res.state.dirty,
        };
      }),
    );
  });

  const revertDocument = Effect.fn("ProjectLsp.revertDocument")(function* (
    file: string,
    sessionId: string,
  ): Effect.fn.Return<LspRevertDocumentResult, LspError> {
    return yield* docCore.withDocumentLock(
      file,
      Effect.gen(function* () {
        const gen = yield* SubscriptionRef.get(supervisor.lspGeneration);
        const docKey = docCore.canonicalizeDocumentKey(file).docKey;
        const prev = docTable.get(docKey);
        if (prev.kind !== "editor-open") {
          return { ok: false as const, reason: "not-open" as const, lspGeneration: gen };
        }
        if (prev.ownerSessionId === "" || prev.ownerSessionId !== sessionId) {
          return { ok: false as const, reason: "read-only" as const, lspGeneration: gen };
        }
        const { absPath, boundaryRoot, identity } = yield* paths.resolvePolicyPath(
          "textDocument/revert",
          docKey,
        );
        const loaded = yield* paths.readSourceWithMeta(docKey, absPath, boundaryRoot, identity);
        const diskHash = loaded.baseHash;
        const res = transitionRevertEditor(prev, {
          sessionId,
          diskText: loaded.text,
          diskHash,
          hasBom: loaded.hasBom,
          identity: loaded.identity,
        });
        if (!res.ok) {
          return { ok: false as const, reason: res.reason, lspGeneration: gen };
        }
        docTable.set(docKey, res.state);
        if (isTsLspFile(docKey)) {
          referenceScanner.bumpLiveOverlay();
        }
        const server = yield* Ref.get(supervisor.activeRef);
        if (server !== null && res.notification && supervisor.isLspSyncedFile(docKey)) {
          yield* emitNotification(server.transport, docKey, res.notification).pipe(
            Effect.catchTag("LspClosedError", () => Effect.void),
          );
          yield* supervisor.scheduleSingleFileDiagnostics(server, docKey);
          if (isContentMappedFile(docKey)) {
            yield* supervisor.scheduleContentImpactDiagnostics(server, docKey);
          }
        }
        return {
          ok: true as const,
          file: docKey,
          serverVersion: res.state.version,
          lspGeneration: gen,
          text: res.state.text,
          baseHash: res.state.baseHash,
          hasBom: res.state.hasBom,
          dirty: false as const,
        };
      }),
    );
  });

  const migrateSession = (
    oldSessionId: string,
    newSessionId: string,
    excludeFiles?: ReadonlySet<string>,
  ): Effect.Effect<readonly string[]> =>
    Effect.sync(() => docTable.migrateSession(oldSessionId, newSessionId, excludeFiles));

  const closeDocumentInternal = Effect.fnUntraced(function* (
    file: string,
    sessionId: string,
  ): Effect.fn.Return<boolean, LspError> {
    return yield* docCore.withDocumentLock(
      file,
      Effect.gen(function* () {
        const docKey = docCore.canonicalizeDocumentKey(file).docKey;
        docTable.removeViewer(docKey, sessionId);
        const remainingViewers = docTable.viewersOf(docKey).size;
        const prev = docTable.get(docKey);
        let diskText: string | null = null;
        if (prev.kind === "editor-open" && prev.isAnchor) {
          const absPath = paths.toAbsolutePath(docKey);
          if (existsSync(absPath)) {
            diskText = yield* paths.readSource(docKey, absPath).pipe(
              Effect.catch((error) =>
                Effect.sync(() => {
                  log.warn("failed reading anchor {file} during close: {error}", {
                    file: docKey,
                    error: error.message,
                  });
                  return null;
                }),
              ),
            );
          }
        }
        const trans = transitionCloseEditor(prev, {
          sessionId,
          diskText,
          remainingViewers,
        });
        docTable.set(docKey, trans.state);
        if (trans.closedOwner && isTsLspFile(docKey)) {
          referenceScanner.bumpLiveOverlay();
        }
        const server = yield* Ref.get(supervisor.activeRef);
        if (server !== null && trans.notification && supervisor.isLspSyncedFile(docKey)) {
          yield* emitNotification(server.transport, docKey, trans.notification).pipe(
            Effect.catchTag("LspClosedError", () => Effect.void),
          );
          const keepDiagnostics =
            existsSync(paths.toAbsolutePath(docKey)) &&
            (isTsLspFile(docKey)
              ? discoverProjectSourceFiles(projectRoot).includes(docKey)
              : diskText !== null ||
                (supervisor.isControlledMapperActive() &&
                  supervisor.getControlledContentFiles().includes(docKey)));
          if (keepDiagnostics) {
            yield* supervisor.scheduleSingleFileDiagnostics(server, docKey);
          } else {
            yield* supervisor.deleteDiagnosticsForFile(docKey);
          }
          if (isContentMappedFile(docKey)) {
            yield* supervisor.scheduleContentImpactDiagnostics(server, docKey);
          }
        }
        return trans.closedOwner;
      }),
    );
  });

  const closeDocument = Effect.fn("ProjectLsp.closeDocument")(function* (
    file: string,
    sessionId: string,
  ): Effect.fn.Return<void, LspError> {
    yield* closeDocumentInternal(file, sessionId);
  });

  const closeSession = Effect.fn("ProjectLsp.closeSession")(function* (
    sessionId: string,
  ): Effect.fn.Return<readonly string[], LspError> {
    const files = docTable.filesForSession(sessionId);
    const closedOwners: string[] = [];
    for (const file of files) {
      const wasOwner = yield* closeDocumentInternal(file, sessionId).pipe(
        Effect.catch((error) =>
          Effect.sync(() => {
            log.warn("closeSession fallback release for {file}: {error}", {
              file,
              error: String(error),
            });
            return docTable.forceReleaseFileForSession(file, sessionId);
          }),
        ),
      );
      if (wasOwner) closedOwners.push(file);
    }
    return closedOwners;
  });

  const dirtyManagedBuffers = (): ReadonlyMap<string, string> => docTable.dirtyManagedFiles();
  const activeManagedBuffers = () => docTable.activeManagedFiles();

  const relativeKey = (file: string) => file.replaceAll("\\", "/").replace(/^\.\//, "");

  const notifyFilesChanged = Effect.fn("ProjectLsp.notifyFilesChanged")(function* (
    changes: readonly WatchedFileChange[],
  ): Effect.fn.Return<void, LspError> {
    if (changes.length === 0) return;
    const runNotify = Effect.gen(function* () {
      const initialResolved = yield* Effect.forEach(changes, (change) =>
        paths
          .resolveContainedPath("workspace/didChangeWatchedFiles", change.file)
          .pipe(
            Effect.map((absPath) => ({ ...change, absPath, uri: pathToFileURL(absPath).href })),
          ),
      );
      // Capture pre-notification hashes of config files (including `extends` closure) BEFORE
      // evaluating mapper triggers or advancing `syncedConfigHashes`.
      const preNotifyConfigs = collectConfigFileHashes(projectRoot).fileHashes;
      const syncedConfigHashes = referenceScanner.getSyncedConfigHashes();
      const tablesSchemaRel = relativeKey(readProjectContentLayout(projectRoot).tablesSchemaFile);
      const mayAffectMapper =
        contentMapperWanted &&
        initialResolved.some(({ file }) => {
          const clean = relativeKey(file);
          return (
            isContentMappedFile(clean) ||
            isResolutionConfigFile(clean) ||
            clean in syncedConfigHashes ||
            clean in preNotifyConfigs ||
            clean === tablesSchemaRel
          );
        });
      const mapperSetup = mayAffectMapper ? yield* supervisor.applyControlledConfig() : null;
      const resolvedChanges = [...initialResolved];
      if (mapperSetup && mapperSetup.changedFiles.length > 0) {
        const seenFiles = new Set(resolvedChanges.map((c) => c.file));
        for (const extra of mapperSetup.changedFiles) {
          if (seenFiles.has(extra.file)) continue;
          seenFiles.add(extra.file);
          const absPath = resolve(projectRoot, extra.file);
          resolvedChanges.push({
            file: extra.file,
            kind: extra.kind,
            absPath,
            uri: pathToFileURL(absPath).href,
          });
        }
      }
      const notifiedConfigFiles = new Set<string>();
      let notifiedTsconfig = false;
      for (const { file } of resolvedChanges) {
        const rel = relativeKey(file);
        if (isResolutionConfigFile(rel) || rel in syncedConfigHashes || rel in preNotifyConfigs) {
          notifiedConfigFiles.add(rel);
          if (isResolutionConfigFile(rel) && rel !== "package.json") {
            notifiedTsconfig = true;
          }
        }
      }
      yield* supervisor.withServer((server) =>
        Effect.gen(function* () {
          if (mayAffectMapper && server.mapperEnabled !== supervisor.isControlledMapperActive()) {
            // Mode flipped (controlled-mapper <-> fallback-disk): restart tsc so `runExternalCode`
            // and `customConfigFileName` match the new security policy, then retry on the successor.
            server.transport.giveUp("content mapper security mode changed");
            yield* Deferred.await(server.transport.exited);
            return yield* new LspClosedError({
              reason: "content mapper security mode changed",
            });
          }
          // Synchronize any tracked anchor-only or editor-open document against the new disk state.
          for (const { file, kind, absPath } of resolvedChanges) {
            yield* docCore.withDocumentLock(
              file,
              Effect.gen(function* () {
                const prev = docTable.get(file);
                if (prev.kind === "closed") return;
                const deleted = kind === "deleted" || !existsSync(absPath);
                const loaded = deleted ? null : yield* paths.readSourceWithMeta(file, absPath);
                const diskText = loaded === null ? null : loaded.text;
                const diskHash = loaded === null ? null : loaded.baseHash;
                const trans = transitionDiskChanged(prev, {
                  diskText,
                  diskHash,
                  ...(loaded !== null ? { hasBom: loaded.hasBom } : {}),
                });
                docTable.set(file, trans.state);
                yield* emitNotification(server.transport, file, trans.notification);
                if (trans.refreshedCleanEditor && trans.state.kind === "editor-open") {
                  yield* PubSub.publish(externalDocPubSub, {
                    file,
                    kind: "refreshed",
                    diskHash,
                    diskText,
                    hasBom: trans.state.hasBom,
                    serverVersion: trans.state.version,
                  });
                } else if (trans.externalConflict) {
                  yield* PubSub.publish(externalDocPubSub, {
                    file,
                    kind: "conflict",
                    diskHash,
                    diskText,
                    ...(loaded !== null ? { hasBom: loaded.hasBom } : {}),
                  });
                }
              }),
            );
          }
          yield* server.transport.notify("workspace/didChangeWatchedFiles", {
            changes: resolvedChanges.map(({ uri, kind }) => ({
              uri,
              type: WATCH_CHANGE_TYPE[kind],
            })),
          });
          for (const { file, kind } of resolvedChanges) {
            if (kind === "created") server.projectSources.add(relativeKey(file));
            if (kind === "deleted") server.projectSources.delete(relativeKey(file));
          }
          yield* supervisor.pullDiagnosticsWith(server);
        }),
      );
      referenceScanner.updateSyncedConfigHashes(
        notifiedConfigFiles,
        notifiedTsconfig,
        preNotifyConfigs,
      );
    });
    yield* referenceScanner.runWithSyncBatchTracking(runNotify);
  });

  const refreshDiagnostics = Effect.fn("ProjectLsp.refreshDiagnostics")(function* () {
    const runRefresh = supervisor.withServer((server) => supervisor.pullDiagnosticsWith(server));
    return yield* referenceScanner.runWithSyncBatchTracking(runRefresh);
  });

  return {
    externalDocPubSub,
    documentState,
    openDocument,
    changeDocument,
    takeOverDocument,
    markDocumentSaved,
    revertDocument,
    migrateSession,
    closeDocument,
    closeSession,
    dirtyManagedBuffers,
    activeManagedBuffers,
    notifyFilesChanged,
    refreshDiagnostics,
  };
});
