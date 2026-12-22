import { formatFileIdentity, hashLogicalTextAsDiskBytes, type FileIdentity } from "../pathPolicy";
import type { CodeSpan } from "./types";

/**
 * Pure per-document state machine unifying `ProjectLsp`'s anchor documents and interactive editor
 * buffers without implicit boolean flags.
 */
export type LspDocState =
  | { readonly kind: "closed" }
  | {
      readonly kind: "anchor-only";
      readonly uri: string;
      readonly languageId: string;
      /** Server-maintained strictly monotonic document version. */
      readonly version: number;
      readonly hasBom?: boolean;
    }
  | {
      readonly kind: "editor-open";
      /** Unique monotonic server-minted instance ID for this open lifecycle (`closed/anchor -> editor-open`). */
      readonly docId: string;
      readonly uri: string;
      readonly languageId: string;
      /** Monotonic document version shared with the owning client session. */
      readonly version: number;
      /** Latest BOM-free logical UTF-16 text (matching Monaco `ITextModel` & TypeScript LSP coordinates). */
      readonly text: string;
      /** Whether the underlying file on disk carries a leading 3-byte UTF-8 BOM (`0xEF 0xBB 0xBF`). */
      readonly hasBom: boolean;
      readonly dirty: boolean;
      readonly isAnchor: boolean;
      readonly ownerSessionId: string;
      /** SHA-256 hex digest of the complete raw disk bytes (including `0xEF 0xBB 0xBF` when `hasBom === true`). */
      readonly baseHash: string;
      /** Physical `(dev, ino)` identity of the file on disk when known. */
      readonly identity?: FileIdentity | null;
      /** Bounded map from raw-disk-byte SHA-256 digest (`encodeUtf8WithBom(text, hasBom)`) to latest server `version` on this `docId`. */
      readonly recentVersionsByHash?: ReadonlyMap<string, number>;
      /** Monotonic server-minted save revision of the latest accepted save receipt. */
      readonly lastSaveRevision?: number;
    };

export type LspDocAccess = "rw" | "ro";

export interface LspContentChange {
  /** 1-based range in the current buffer; omit to replace the entire buffer. */
  readonly range?: CodeSpan;
  readonly text: string;
}

export type LspDocNotification =
  | {
      readonly method: "textDocument/didOpen";
      readonly params: {
        readonly textDocument: {
          readonly uri: string;
          readonly languageId: string;
          readonly version: number;
          readonly text: string;
        };
      };
    }
  | {
      readonly method: "textDocument/didChange";
      readonly params: {
        readonly textDocument: {
          readonly uri: string;
          readonly version: number;
        };
        readonly contentChanges: readonly [{ readonly text: string }];
      };
    }
  | {
      readonly method: "textDocument/didClose";
      readonly params: {
        readonly textDocument: {
          readonly uri: string;
        };
      };
    };

export const CLOSED_DOC_STATE: LspDocState = { kind: "closed" };

const MAX_RECENT_DIGEST_VERSIONS = 32;

function hashDocBufferText(text: string, hasBom: boolean): string {
  return hashLogicalTextAsDiskBytes(text, hasBom);
}

function recordVersionDigest(
  prev: ReadonlyMap<string, number> | undefined,
  digest: string,
  version: number,
): ReadonlyMap<string, number> {
  const next = new Map(prev);
  next.delete(digest);
  next.set(digest, version);
  while (next.size > MAX_RECENT_DIGEST_VERSIONS) {
    const oldest = next.keys().next().value;
    if (oldest === undefined) break;
    next.delete(oldest);
  }
  return next;
}

function assertNever(value: never): never {
  throw new Error(`Unhandled LspDocState variant: ${JSON.stringify(value)}`);
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetOfPosition(
  text: string,
  lineStarts: readonly number[],
  line1Based: number,
  column1Based: number,
): number {
  if (line1Based <= 1) {
    return Math.max(0, Math.min(text.length, column1Based - 1));
  }
  if (line1Based > lineStarts.length) {
    return text.length;
  }
  const start = lineStarts[line1Based - 1]!;
  return Math.max(start, Math.min(text.length, start + (column1Based - 1)));
}

/**
 * Applies full-document or 1-based UTF-16 range edits sequentially (matching Monaco's
 * end-to-beginning `IModelContentChange[]` order and LSP `contentChanges` semantics).
 */
export function applyTextContentChanges(
  initialText: string,
  changes: readonly LspContentChange[],
): string {
  let current = initialText;
  for (const change of changes) {
    if (change.range === undefined) {
      current = change.text;
      continue;
    }
    const lineStarts = computeLineStarts(current);
    const startOffset = offsetOfPosition(
      current,
      lineStarts,
      change.range.startLine,
      change.range.startColumn,
    );
    const endOffset = offsetOfPosition(
      current,
      lineStarts,
      change.range.endLine,
      change.range.endColumn,
    );
    const lo = Math.min(startOffset, endOffset);
    const hi = Math.max(startOffset, endOffset);
    current = current.slice(0, lo) + change.text + current.slice(hi);
  }
  return current;
}

export interface OpenAnchorTransition {
  readonly state: LspDocState;
  readonly notification?: LspDocNotification;
}

/** Transitions a document when `ProjectLsp` ensures a tsconfig anchor is open. */
export function transitionOpenAnchor(
  state: LspDocState,
  input: {
    readonly uri: string;
    readonly languageId: string;
    readonly diskText: string;
    readonly hasBom?: boolean;
  },
): OpenAnchorTransition {
  const cleanDiskText = input.diskText;
  switch (state.kind) {
    case "closed": {
      const next: LspDocState = {
        kind: "anchor-only",
        uri: input.uri,
        languageId: input.languageId,
        version: 1,
        ...(input.hasBom !== undefined ? { hasBom: input.hasBom } : {}),
      };
      return {
        state: next,
        notification: {
          method: "textDocument/didOpen",
          params: {
            textDocument: {
              uri: input.uri,
              languageId: input.languageId,
              version: 1,
              text: cleanDiskText,
            },
          },
        },
      };
    }
    case "anchor-only":
      return { state };
    case "editor-open":
      return state.isAnchor ? { state } : { state: { ...state, isAnchor: true } };
    default:
      return assertNever(state);
  }
}

export interface OpenEditorTransition {
  readonly state: Extract<LspDocState, { readonly kind: "editor-open" }>;
  readonly access: LspDocAccess;
  readonly notification?: LspDocNotification;
}

/**
 * Transitions a document when an editor session opens a tab:
 * - `closed` -> `editor-open` (`version: 1`, `access: "rw"`, emits `didOpen`)
 * - `anchor-only` -> `editor-open` (seamless upgrade continuing `state.version`, `access: "rw"`, NO duplicate `didOpen`)
 * - `editor-open` -> `rw` if same `ownerSessionId`, else `ro` observer without stealing write ownership
 */
export function transitionOpenEditor(
  state: LspDocState,
  input: {
    readonly docId?: string;
    readonly uri: string;
    readonly languageId: string;
    readonly sessionId: string;
    readonly diskText: string;
    readonly baseHash: string;
    readonly hasBom?: boolean;
    readonly identity?: FileIdentity | null;
    readonly forceReadOnly?: boolean;
  },
): OpenEditorTransition {
  const cleanDiskText = input.diskText;
  const hasBom = Boolean(input.hasBom);
  switch (state.kind) {
    case "closed": {
      const next: Extract<LspDocState, { readonly kind: "editor-open" }> = {
        kind: "editor-open",
        docId: input.docId ?? "doc_1",
        uri: input.uri,
        languageId: input.languageId,
        version: 1,
        text: cleanDiskText,
        hasBom,
        dirty: false,
        isAnchor: false,
        ownerSessionId: input.forceReadOnly ? "" : input.sessionId,
        baseHash: input.baseHash,
        recentVersionsByHash: new Map([[input.baseHash, 1]]),
        ...(input.identity !== undefined ? { identity: input.identity } : {}),
      };
      return {
        state: next,
        access: input.forceReadOnly ? "ro" : "rw",
        notification: {
          method: "textDocument/didOpen",
          params: {
            textDocument: {
              uri: input.uri,
              languageId: input.languageId,
              version: 1,
              text: cleanDiskText,
            },
          },
        },
      };
    }
    case "anchor-only": {
      const resolvedBom = input.hasBom ?? state.hasBom ?? false;
      const next: Extract<LspDocState, { readonly kind: "editor-open" }> = {
        kind: "editor-open",
        docId: input.docId ?? "doc_1",
        uri: state.uri,
        languageId: state.languageId,
        version: state.version,
        text: cleanDiskText,
        hasBom: Boolean(resolvedBom),
        dirty: false,
        isAnchor: true,
        ownerSessionId: input.forceReadOnly ? "" : input.sessionId,
        baseHash: input.baseHash,
        recentVersionsByHash: new Map([[input.baseHash, state.version]]),
        ...(input.identity !== undefined ? { identity: input.identity } : {}),
      };
      return {
        state: next,
        access: input.forceReadOnly ? "ro" : "rw",
      };
    }
    case "editor-open": {
      if (state.ownerSessionId === "" && !input.forceReadOnly) {
        const promoted: Extract<LspDocState, { readonly kind: "editor-open" }> = {
          ...state,
          ownerSessionId: input.sessionId,
          ...(state.identity === undefined && input.identity !== undefined
            ? { identity: input.identity }
            : {}),
        };
        return { state: promoted, access: "rw" };
      }
      const isOwner =
        state.ownerSessionId !== "" &&
        state.ownerSessionId === input.sessionId &&
        !input.forceReadOnly;
      return {
        state,
        access: isOwner ? "rw" : "ro",
      };
    }
    default:
      return assertNever(state);
  }
}

export type ChangeEditorResult =
  | {
      readonly ok: true;
      readonly state: Extract<LspDocState, { readonly kind: "editor-open" }>;
      readonly notification: LspDocNotification;
    }
  | {
      readonly ok: false;
      readonly reason: "not-open" | "read-only" | "non-monotonic-version";
      readonly currentVersion?: number;
    };

/** Applies an edit from `sessionId`, enforcing single-session ownership and strict version monotonicity. */
export function transitionChangeEditor(
  state: LspDocState,
  input: {
    readonly sessionId: string;
    readonly version: number;
    readonly changes: readonly LspContentChange[];
  },
): ChangeEditorResult {
  switch (state.kind) {
    case "closed":
    case "anchor-only":
      return { ok: false, reason: "not-open" };
    case "editor-open": {
      if (state.ownerSessionId === "" || state.ownerSessionId !== input.sessionId) {
        return { ok: false, reason: "read-only", currentVersion: state.version };
      }
      if (!Number.isInteger(input.version) || input.version <= state.version) {
        return { ok: false, reason: "non-monotonic-version", currentVersion: state.version };
      }
      const nextText = applyTextContentChanges(state.text, input.changes);
      const nextDigest = hashDocBufferText(nextText, state.hasBom);
      const nextState: Extract<LspDocState, { readonly kind: "editor-open" }> = {
        ...state,
        version: input.version,
        text: nextText,
        dirty: true,
        recentVersionsByHash: recordVersionDigest(
          state.recentVersionsByHash,
          nextDigest,
          input.version,
        ),
      };
      return {
        ok: true,
        state: nextState,
        notification: {
          method: "textDocument/didChange",
          params: {
            textDocument: { uri: state.uri, version: input.version },
            contentChanges: [{ text: nextText }],
          },
        },
      };
    }
    default:
      return assertNever(state);
  }
}

export type TakeOverEditorResult =
  | {
      readonly ok: true;
      readonly state: Extract<LspDocState, { readonly kind: "editor-open" }>;
      readonly previousOwnerSessionId: string;
    }
  | {
      readonly ok: false;
      readonly reason: "not-open";
    };

/** Explicitly transfers `rw` ownership of an open document to `newOwnerSessionId` without resetting `version` or `text`. */
export function transitionTakeOverEditor(
  state: LspDocState,
  newOwnerSessionId: string,
): TakeOverEditorResult {
  switch (state.kind) {
    case "closed":
    case "anchor-only":
      return { ok: false, reason: "not-open" };
    case "editor-open": {
      const previousOwnerSessionId = state.ownerSessionId;
      const nextState: Extract<LspDocState, { readonly kind: "editor-open" }> = {
        ...state,
        ownerSessionId: newOwnerSessionId,
      };
      return {
        ok: true,
        state: nextState,
        previousOwnerSessionId,
      };
    }
    default:
      return assertNever(state);
  }
}

export type MarkSavedResult =
  | {
      readonly ok: true;
      readonly state: Extract<LspDocState, { readonly kind: "editor-open" }>;
      readonly superseded: boolean;
      readonly notification?: LspDocNotification;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not-open"
        | "not-owner"
        | "doc-instance-mismatch"
        | "stale-save-revision"
        | "future-version";
    };

/**
 * Reconciles a completed disk save backed by a server-minted receipt for `(sessionId, savedVersion, saveRevision)`:
 * - Rejects closed documents, non-owner sessions, mismatched `docId`, replayed/out-of-order `saveRevision`s, and future `savedVersion`s.
 * - When `state.version === savedVersion`, clears `dirty`, updates `baseHash` + `lastSaveRevision`, and applies `normalizedText` (if changed).
 * - When `state.version > savedVersion` (edits arrived while disk I/O ran), marks `superseded: true`,
 *   advances `baseHash` + `lastSaveRevision`, and strictly preserves `dirty: true` and the newer `state.text`.
 */
export function transitionMarkSaved(
  state: LspDocState,
  input: {
    readonly sessionId: string;
    readonly savedVersion: number;
    readonly saveRevision: number;
    readonly baseHash: string;
    readonly expectedDocId?: string;
    readonly identity?: FileIdentity | null;
    readonly normalizedText?: string;
  },
): MarkSavedResult {
  switch (state.kind) {
    case "closed":
    case "anchor-only":
      return { ok: false, reason: "not-open" };
    case "editor-open": {
      if (state.ownerSessionId === "" || state.ownerSessionId !== input.sessionId) {
        return { ok: false, reason: "not-owner" };
      }
      if (input.expectedDocId !== undefined && state.docId !== input.expectedDocId) {
        return { ok: false, reason: "doc-instance-mismatch" };
      }
      if (
        !Number.isInteger(input.saveRevision) ||
        input.saveRevision <= (state.lastSaveRevision ?? 0)
      ) {
        return { ok: false, reason: "stale-save-revision" };
      }
      if (
        !Number.isInteger(input.savedVersion) ||
        input.savedVersion <= 0 ||
        input.savedVersion > state.version
      ) {
        return { ok: false, reason: "future-version" };
      }
      const nextIdentityPatch = input.identity !== undefined ? { identity: input.identity } : {};
      if (state.version > input.savedVersion) {
        return {
          ok: true,
          state: {
            ...state,
            ...nextIdentityPatch,
            baseHash: input.baseHash,
            dirty: true,
            lastSaveRevision: input.saveRevision,
          },
          superseded: true,
        };
      }
      const finalText = input.normalizedText ?? state.text;
      if (finalText !== state.text) {
        const nextVersion = state.version + 1;
        return {
          ok: true,
          state: {
            ...state,
            ...nextIdentityPatch,
            version: nextVersion,
            text: finalText,
            dirty: false,
            baseHash: input.baseHash,
            recentVersionsByHash: recordVersionDigest(
              state.recentVersionsByHash,
              input.baseHash,
              nextVersion,
            ),
            lastSaveRevision: input.saveRevision,
          },
          superseded: false,
          notification: {
            method: "textDocument/didChange",
            params: {
              textDocument: { uri: state.uri, version: nextVersion },
              contentChanges: [{ text: finalText }],
            },
          },
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          ...nextIdentityPatch,
          dirty: false,
          baseHash: input.baseHash,
          lastSaveRevision: input.saveRevision,
        },
        superseded: false,
      };
    }
    default:
      return assertNever(state);
  }
}

export type RevertEditorResult =
  | {
      readonly ok: true;
      readonly state: Extract<LspDocState, { readonly kind: "editor-open" }>;
      readonly notification?: LspDocNotification;
    }
  | {
      readonly ok: false;
      readonly reason: "not-open" | "read-only";
    };

/** Reverts the owning session's in-memory buffer back to verified disk contents, clearing `dirty`. */
export function transitionRevertEditor(
  state: LspDocState,
  input: {
    readonly sessionId: string;
    readonly diskText: string;
    readonly diskHash: string;
    readonly hasBom?: boolean;
    readonly identity?: FileIdentity | null;
  },
): RevertEditorResult {
  const cleanDiskText = input.diskText;
  switch (state.kind) {
    case "closed":
    case "anchor-only":
      return { ok: false, reason: "not-open" };
    case "editor-open": {
      if (state.ownerSessionId === "" || state.ownerSessionId !== input.sessionId) {
        return { ok: false, reason: "read-only" };
      }
      const nextVersion = state.version + 1;
      const nextHasBom = input.hasBom ?? state.hasBom;
      return {
        ok: true,
        state: {
          ...state,
          version: nextVersion,
          text: cleanDiskText,
          hasBom: nextHasBom,
          baseHash: input.diskHash,
          dirty: false,
          recentVersionsByHash: new Map([[input.diskHash, nextVersion]]),
          ...(input.identity !== undefined ? { identity: input.identity } : {}),
        },
        notification: {
          method: "textDocument/didChange",
          params: {
            textDocument: { uri: state.uri, version: nextVersion },
            contentChanges: [{ text: cleanDiskText }],
          },
        },
      };
    }
    default:
      return assertNever(state);
  }
}

export interface CloseEditorTransition {
  readonly state: LspDocState;
  readonly closedOwner: boolean;
  readonly notification?: LspDocNotification;
}

/**
 * Closes a client session's handle on a document:
 * - Non-owner observer closing leaves the owner's `editor-open` state intact.
 * - Owner closing with `isAnchor: true` falls back to `anchor-only` (emitting `didChange` back to
 *   `diskText` if an unsaved draft was discarded, or `didClose` if the file no longer exists on disk).
 * - Owner closing with `isAnchor: false` transitions to `closed` (emitting `didClose`).
 */
export function transitionCloseEditor(
  state: LspDocState,
  input: {
    readonly sessionId: string;
    readonly diskText: string | null;
    readonly remainingViewers?: number;
  },
): CloseEditorTransition {
  switch (state.kind) {
    case "closed":
    case "anchor-only":
      return { state, closedOwner: false };
    case "editor-open": {
      const closingUnownedLastViewer =
        state.ownerSessionId === "" && (input.remainingViewers ?? 0) === 0;
      if (!closingUnownedLastViewer && state.ownerSessionId !== input.sessionId) {
        return { state, closedOwner: false };
      }
      if (!state.isAnchor || input.diskText === null) {
        return {
          state: CLOSED_DOC_STATE,
          closedOwner: true,
          notification: {
            method: "textDocument/didClose",
            params: { textDocument: { uri: state.uri } },
          },
        };
      }
      if (state.dirty || state.text !== input.diskText) {
        const nextVersion = state.version + 1;
        return {
          state: {
            kind: "anchor-only",
            uri: state.uri,
            languageId: state.languageId,
            version: nextVersion,
          },
          closedOwner: true,
          notification: {
            method: "textDocument/didChange",
            params: {
              textDocument: { uri: state.uri, version: nextVersion },
              contentChanges: [{ text: input.diskText }],
            },
          },
        };
      }
      return {
        state: {
          kind: "anchor-only",
          uri: state.uri,
          languageId: state.languageId,
          version: state.version,
        },
        closedOwner: true,
      };
    }
    default:
      return assertNever(state);
  }
}

export interface DiskChangedTransition {
  readonly state: LspDocState;
  readonly externalConflict: boolean;
  readonly refreshedCleanEditor: boolean;
  readonly notification?: LspDocNotification;
}

/**
 * Applies an external filesystem change (`notifyFilesChanged`) to a document's state:
 * - `anchor-only`: `didClose` on delete, or `didChange` (`version + 1`) on create/change.
 * - `editor-open` (clean): refreshes in-memory `text` and `baseHash` when disk hash changed.
 * - `editor-open` (dirty): preserves unsaved editor buffer and reports `externalConflict: true`.
 */
export function transitionDiskChanged(
  state: LspDocState,
  input: {
    readonly diskText: string | null;
    readonly diskHash: string | null;
    readonly hasBom?: boolean;
  },
): DiskChangedTransition {
  const cleanDiskText = input.diskText;
  switch (state.kind) {
    case "closed":
      return { state, externalConflict: false, refreshedCleanEditor: false };
    case "anchor-only": {
      if (cleanDiskText === null) {
        return {
          state: CLOSED_DOC_STATE,
          externalConflict: false,
          refreshedCleanEditor: false,
          notification: {
            method: "textDocument/didClose",
            params: { textDocument: { uri: state.uri } },
          },
        };
      }
      const nextVersion = state.version + 1;
      return {
        state: {
          ...state,
          version: nextVersion,
          ...(input.hasBom !== undefined ? { hasBom: input.hasBom } : {}),
        },
        externalConflict: false,
        refreshedCleanEditor: false,
        notification: {
          method: "textDocument/didChange",
          params: {
            textDocument: { uri: state.uri, version: nextVersion },
            contentChanges: [{ text: cleanDiskText }],
          },
        },
      };
    }
    case "editor-open": {
      if (cleanDiskText === null || input.diskHash === null) {
        return {
          state: { ...state, isAnchor: false },
          externalConflict: state.dirty,
          refreshedCleanEditor: false,
        };
      }
      if (input.diskHash === state.baseHash) {
        return { state, externalConflict: false, refreshedCleanEditor: false };
      }
      if (state.dirty) {
        return { state, externalConflict: true, refreshedCleanEditor: false };
      }
      const nextVersion = state.version + 1;
      const nextHasBom = input.hasBom ?? state.hasBom;
      return {
        state: {
          ...state,
          version: nextVersion,
          text: cleanDiskText,
          hasBom: nextHasBom,
          baseHash: input.diskHash,
          recentVersionsByHash: recordVersionDigest(
            state.recentVersionsByHash,
            input.diskHash,
            nextVersion,
          ),
        },
        externalConflict: false,
        refreshedCleanEditor: true,
        notification: {
          method: "textDocument/didChange",
          params: {
            textDocument: { uri: state.uri, version: nextVersion },
            contentChanges: [{ text: cleanDiskText }],
          },
        },
      };
    }
    default:
      return assertNever(state);
  }
}

export type LspReplayEntry =
  | {
      readonly file: string;
      readonly kind: "anchor-only";
      readonly uri: string;
      readonly languageId: string;
      readonly version: number;
    }
  | {
      readonly file: string;
      readonly kind: "editor-open";
      readonly uri: string;
      readonly languageId: string;
      readonly version: number;
      readonly text: string;
      readonly dirty: boolean;
    };

const TS_OR_JS_LSP_EXT = /\.(?:[cm]?[tj]sx?)$/i;
const CONTENT_MAPPED_LSP_EXT = /\.(?:csv|messages|scene|prefab)$/i;

/** Returns true when `file` is a TypeScript or JavaScript source/declaration file handled directly by `tsc --lsp` in Phase 2. */
export function isTsLspFile(file: string): boolean {
  return TS_OR_JS_LSP_EXT.test(file);
}

/** Returns true when `file` is one of the 4 unified Takten content extensions mapped into TS 7.1.1-rc via the controlled Content Mapper. */
export function isContentMappedFile(file: string): boolean {
  return CONTENT_MAPPED_LSP_EXT.test(file);
}

/**
 * Mutable container over per-file `LspDocState` values, exposing deterministic replay enumeration
 * on `tsc --lsp` crash-restart and viewer tracking per session.
 */
export class LspDocumentTable {
  private docIdSeq = 0;
  private readonly states = new Map<string, LspDocState>();
  private readonly inodeToFile = new Map<string, string>();
  private readonly sessionViewers = new Map<string, Set<string>>();

  nextDocId(): string {
    return `doc_${++this.docIdSeq}`;
  }

  /**
   * Resolves a canonical relative path + optional `(dev, ino)` identity to the single authoritative
   * open document key, so symlinks, hardlinks, and case-insensitive aliases share one write owner.
   */
  resolveKey(canonicalFile: string, identity?: FileIdentity | null): string {
    if (this.states.has(canonicalFile)) return canonicalFile;
    if (identity !== undefined && identity !== null) {
      const inodeKey = formatFileIdentity(identity);
      const existing = this.inodeToFile.get(inodeKey);
      if (existing !== undefined && this.states.has(existing)) {
        return existing;
      }
    }
    return canonicalFile;
  }

  get(file: string): LspDocState {
    return this.states.get(file) ?? CLOSED_DOC_STATE;
  }

  set(file: string, next: LspDocState): void {
    const prev = this.states.get(file);
    if (prev?.kind === "editor-open" && prev.identity != null) {
      const prevKey = formatFileIdentity(prev.identity);
      if (this.inodeToFile.get(prevKey) === file) {
        this.inodeToFile.delete(prevKey);
      }
    }
    if (next.kind === "closed") {
      this.states.delete(file);
      this.sessionViewers.delete(file);
      return;
    }
    this.states.set(file, next);
    if (next.kind === "editor-open" && next.identity != null) {
      this.inodeToFile.set(formatFileIdentity(next.identity), file);
    }
  }

  addViewer(file: string, sessionId: string): void {
    let set = this.sessionViewers.get(file);
    if (!set) {
      set = new Set();
      this.sessionViewers.set(file, set);
    }
    set.add(sessionId);
  }

  removeViewer(file: string, sessionId: string): void {
    const set = this.sessionViewers.get(file);
    if (!set) return;
    set.delete(sessionId);
    if (set.size === 0) this.sessionViewers.delete(file);
  }

  viewersOf(file: string): ReadonlySet<string> {
    return this.sessionViewers.get(file) ?? new Set();
  }

  filesForSession(sessionId: string): string[] {
    const out = new Set<string>();
    for (const [file, state] of this.states) {
      if (state.kind === "editor-open" && state.ownerSessionId === sessionId) {
        out.add(file);
      }
    }
    for (const [file, viewers] of this.sessionViewers) {
      if (viewers.has(sessionId)) out.add(file);
    }
    return [...out].sort();
  }

  hasDirtyTsDocuments(): boolean {
    for (const [file, state] of this.states) {
      if (state.kind === "editor-open" && state.dirty && isTsLspFile(file)) {
        return true;
      }
    }
    return false;
  }

  /** Accepted source overlays and the disk versions on which they are based. */
  dirtySourceBuffers(): ReadonlyMap<string, Extract<LspDocState, { kind: "editor-open" }>> {
    const buffers = new Map<string, Extract<LspDocState, { kind: "editor-open" }>>();
    for (const [file, state] of this.states) {
      if (state.kind === "editor-open" && state.dirty) buffers.set(file, state);
    }
    return buffers;
  }

  /** Sorted project-relative paths of all `editor-open` TypeScript/JavaScript documents. */
  openTsEditorFiles(): string[] {
    const out: string[] = [];
    for (const [file, state] of this.states) {
      if (state.kind === "editor-open" && isTsLspFile(file)) {
        out.push(file);
      }
    }
    return out.sort();
  }

  /** Unsaved non-TS source buffers (`editor-open` & `dirty`) keyed by project-relative file path. */
  dirtyManagedFiles(): Map<string, string> {
    const out = new Map<string, string>();
    for (const [file, state] of this.states) {
      if (state.kind === "editor-open" && state.dirty && !isTsLspFile(file)) {
        out.set(file, state.text);
      }
    }
    return out;
  }

  /** All open non-TS source buffers (`editor-open`, both dirty and clean) for commit-time re-verification. */
  activeManagedFiles(): Map<
    string,
    {
      readonly text: string;
      readonly dirty: boolean;
      readonly version: number;
      readonly ownerSessionId: string;
      readonly docId: string;
    }
  > {
    const out = new Map<
      string,
      {
        readonly text: string;
        readonly dirty: boolean;
        readonly version: number;
        readonly ownerSessionId: string;
        readonly docId: string;
      }
    >();
    for (const [file, state] of this.states) {
      if (state.kind === "editor-open" && !isTsLspFile(file)) {
        out.set(file, {
          text: state.text,
          dirty: state.dirty,
          version: state.version,
          ownerSessionId: state.ownerSessionId,
          docId: state.docId,
        });
      }
    }
    return out;
  }

  /** Atomically transfers ownership and viewer memberships from `oldSessionId` to `newSessionId` (skipping `excludeFiles` closed offline). */
  migrateSession(
    oldSessionId: string,
    newSessionId: string,
    excludeFiles?: ReadonlySet<string>,
  ): string[] {
    if (oldSessionId === newSessionId) return [];
    const migrated = new Set<string>();
    for (const [file, state] of this.states) {
      if (excludeFiles?.has(file)) continue;
      if (state.kind === "editor-open" && state.ownerSessionId === oldSessionId) {
        this.states.set(file, { ...state, ownerSessionId: newSessionId });
        migrated.add(file);
      }
    }
    for (const [file, viewers] of this.sessionViewers) {
      if (excludeFiles?.has(file)) continue;
      if (viewers.delete(oldSessionId)) {
        viewers.add(newSessionId);
        migrated.add(file);
      }
    }
    return [...migrated].sort();
  }

  /**
   * Emergency in-memory fallback when closing a session file hits an unexpected runtime/transport failure:
   * unconditionally detaches `sessionId` as viewer and closes `editor-open` write ownership so a session
   * disconnect can never permanently strand a document lock.
   */
  forceReleaseFileForSession(file: string, sessionId: string): boolean {
    this.removeViewer(file, sessionId);
    const prev = this.get(file);
    if (prev.kind !== "editor-open") return false;
    const remaining = this.viewersOf(file).size;
    const isOwner = prev.ownerSessionId === sessionId;
    const isUnownedLastViewer = prev.ownerSessionId === "" && remaining === 0;
    if (!isOwner && !isUnownedLastViewer) return false;
    this.set(file, CLOSED_DOC_STATE);
    return true;
  }

  /** Ordered list of all open (`anchor-only` and `editor-open`) documents to replay onto a restarted `tsc --lsp`. */
  replayEntries(): LspReplayEntry[] {
    const entries: LspReplayEntry[] = [];
    const files = [...this.states.keys()].sort();
    for (const file of files) {
      const state = this.states.get(file)!;
      switch (state.kind) {
        case "closed":
          break;
        case "anchor-only":
          entries.push({
            file,
            kind: "anchor-only",
            uri: state.uri,
            languageId: state.languageId,
            version: state.version,
          });
          break;
        case "editor-open":
          entries.push({
            file,
            kind: "editor-open",
            uri: state.uri,
            languageId: state.languageId,
            version: state.version,
            text: state.text,
            dirty: state.dirty,
          });
          break;
        default:
          assertNever(state);
      }
    }
    return entries;
  }
}
