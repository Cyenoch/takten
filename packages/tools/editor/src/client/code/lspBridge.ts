import type { ManagedEditOwner } from "@takten/session";
import type {
  CodeDiagnostic,
  CodeSpan,
  CodeTextEdit,
  LspCompletionItem,
  LspCompletionResult,
  LspDocumentSymbol,
  LspHoverResult,
  LspLocationResult,
  LspPrepareRenameResult,
  LspResolvedCompletion,
  LspSignatureHelp,
  LspVersionedOutcome,
  LspWorkspaceEdit,
} from "@takten/tools-host/lsp";
import type * as MonacoApi from "monaco-editor";

import { previewMediaMime } from "../../codeMedia";
import type { CodeReadResponse, CodeTreeEntry } from "../../codeRoutes";
import type { GitDiffMode, GitRepoState, GitShowOutcome } from "../../git";
import type { LspMessage, LspWsServerMessage } from "../../lspRoutes";
import type { SaveReceipt } from "../../saveReceipts";
import {
  codeDiagnostics,
  liveCodeReferences,
  LSP_SESSION_HEADER,
  lspWebSocketProtocols,
  lspWebSocketUrl,
} from "../codeIntel";
import type { EditorService } from "../editor";
import type { LoadedMonaco } from "./monacoLoader";
import { registerEngineLinks } from "./engineLinks";
import {
  ReverseNavigationController,
  type ReverseJumpOutcome,
  type ReverseNavigationState,
} from "./engineLinksModel";
import { mergeDirtyBufferSearchResults, type CodeSearchResponse } from "./searchModel";
import {
  inferLanguageId,
  isTabTextDirty,
  NO_TAB_MIGRATION,
  type CodeReadOnlyReason,
  type CodeTab,
  type CodeWorkspaceStore,
} from "./store";

export const CODE_MODEL_SCHEME = "takten-code";

export function modelUriForFile(monaco: LoadedMonaco, file: string): MonacoApi.Uri {
  const normalized = file.startsWith("/") ? file : `/${file}`;
  return monaco.Uri.from({ scheme: CODE_MODEL_SCHEME, path: normalized });
}

export function fileFromModelUri(uri: MonacoApi.Uri): string {
  return uri.path.replace(/^\/+/, "");
}

function computeClientLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) {
      starts.push(i + 1);
    } else if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) {
        i++;
      }
      starts.push(i + 1);
    }
  }
  return starts;
}

function clientOffsetOfPosition(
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

function applyClientRangeChanges(
  initialText: string,
  changes: readonly { readonly range?: CodeSpan; readonly text: string }[],
): string {
  let current = initialText;
  for (const change of changes) {
    if (change.range === undefined) {
      current = change.text;
      continue;
    }
    const lineStarts = computeClientLineStarts(current);
    const startOffset = clientOffsetOfPosition(
      current,
      lineStarts,
      change.range.startLine,
      change.range.startColumn,
    );
    const endOffset = clientOffsetOfPosition(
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

function spanToRange(span: CodeSpan): MonacoApi.IRange {
  return {
    startLineNumber: span.startLine,
    startColumn: span.startColumn,
    endLineNumber: span.endLine,
    endColumn: span.endColumn,
  };
}

function mapLspCompletionKind(
  monaco: LoadedMonaco,
  lspKind: number,
): MonacoApi.languages.CompletionItemKind {
  const K = monaco.languages.CompletionItemKind;
  switch (lspKind) {
    case 2:
      return K.Method;
    case 3:
      return K.Function;
    case 4:
      return K.Constructor;
    case 5:
      return K.Field;
    case 6:
      return K.Variable;
    case 7:
      return K.Class;
    case 8:
      return K.Interface;
    case 9:
      return K.Module;
    case 10:
      return K.Property;
    case 12:
      return K.Value;
    case 13:
      return K.Enum;
    case 14:
      return K.Keyword;
    case 15:
      return K.Snippet;
    case 17:
      return K.File;
    case 19:
      return K.Folder;
    case 20:
      return K.EnumMember;
    case 21:
      return K.Constant;
    case 22:
      return K.Struct;
    case 23:
      return K.Event;
    case 24:
      return K.Operator;
    case 25:
      return K.TypeParameter;
    default:
      return K.Text;
  }
}

function mapLspSymbolKind(monaco: LoadedMonaco, lspKind: number): MonacoApi.languages.SymbolKind {
  const S = monaco.languages.SymbolKind;
  switch (lspKind) {
    case 1:
      return S.File;
    case 2:
      return S.Module;
    case 3:
      return S.Namespace;
    case 5:
      return S.Class;
    case 6:
      return S.Method;
    case 7:
      return S.Property;
    case 8:
      return S.Field;
    case 9:
      return S.Constructor;
    case 10:
      return S.Enum;
    case 11:
      return S.Interface;
    case 12:
      return S.Function;
    case 13:
      return S.Variable;
    case 14:
      return S.Constant;
    case 22:
      return S.EnumMember;
    case 23:
      return S.Struct;
    case 26:
      return S.TypeParameter;
    default:
      return S.Variable;
  }
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error & { readonly details?: Record<string, unknown> }) => void;
}

interface LspOpenDocumentPayload {
  readonly file: string;
  readonly serverVersion: number;
  readonly lspGeneration: number;
  readonly text: string;
  readonly baseHash: string;
  readonly hasBom?: boolean;
  readonly dirty: boolean;
  readonly access: "rw" | "ro";
  readonly ownerSessionId: string;
  readonly managed?: boolean;
  readonly managedOwner?: ManagedEditOwner;
}

interface LspManagedSavePayload {
  readonly ok?: boolean;
  readonly file: string;
  readonly superseded: boolean;
  readonly serverVersion: number;
  readonly savedVersion: number;
  readonly saveRevision?: number;
  readonly baseHash: string;
  readonly hasBom?: boolean;
  readonly text: string;
  readonly dirty: boolean;
  readonly normalizedText?: string;
  readonly managedOwner?: ManagedEditOwner;
  readonly saveReceipt?: SaveReceipt;
}

export interface CodeLspBridgeOptions {
  /** Custom confirmation callback invoked before discarding a dirty tab without `force: true`; defaults to `false` (UI callers use built-in `<Dialog>` and pass `{ force: true }`). */
  readonly confirmDiscard?: (file: string) => boolean | Promise<boolean>;
  /** Optional explicit WebSocket URL override for headless integration tests. */
  readonly wsUrl?: string;
  /** Optional base HTTP origin override (e.g. `http://127.0.0.1:PORT`) for headless integration tests. */
  readonly baseOrigin?: string;
  /** Optional WebSocket factory override (e.g. injecting `Origin` header in Bun WebSocket tests). */
  readonly createWebSocket?: (url: string, protocols: readonly string[]) => WebSocket;
  /** Initial reconnect delay in milliseconds (defaults to `400`). */
  readonly reconnectInitialDelayMs?: number;
  /** Initial background retry delay in milliseconds for transient lock release / draft sync failures (defaults to `150`). */
  readonly retrySyncDelayMs?: number;
}

function isValidReceiptFor(
  receipt: SaveReceipt | undefined,
  file: string,
  expectedVersion?: number,
): receipt is SaveReceipt {
  return (
    receipt !== undefined &&
    typeof receipt.receipt === "string" &&
    receipt.receipt.length > 0 &&
    typeof receipt.docId === "string" &&
    receipt.docId.length > 0 &&
    (receipt.file === file || receipt.file.toLowerCase() === file.toLowerCase()) &&
    Number.isInteger(receipt.version) &&
    receipt.version >= 1 &&
    (expectedVersion === undefined || receipt.version === expectedVersion) &&
    Number.isInteger(receipt.saveRevision) &&
    receipt.saveRevision > 0 &&
    typeof receipt.baseHash === "string"
  );
}

export type DraftTransferOutcome =
  | { readonly status: "transferred" }
  | {
      readonly status: "blocked_readonly" | "target_dirty_conflict" | "failed";
      readonly reason: string;
    };

interface SessionAuthCredentials {
  readonly sessionId: string;
  readonly secret: string;
}

interface PendingTabCloseRelease {
  readonly phase: "pending_release";
  readonly retries: number;
}

interface ActiveRenameForwardSession {
  readonly oldFile: string;
  readonly nextFile: string;
  lastSourceText: string;
  lastForwardedTargetText: string | null;
  blockedReason: string | null;
}

export interface CodeNavigationHooks {
  captureBeforeNavigation(): void;
  captureCodeOrigin(file: string, line: number, column: number): void;
  onCodeFileOpened(
    file: string,
    options?: { readonly line?: number; readonly column?: number },
  ): void;
  onCodeDiffOpened(file: string, diffMode: GitDiffMode): void;
  onPathsRenamed(from: string, to: string): void;
  onPathsDeleted(path: string): void;
}

export interface LoadDiskConflictResult {
  readonly status: "applied" | "stale" | "failed" | "noop";
  readonly error?: string;
}

export interface ModelTextReplaceOptions {
  readonly preserveUndo?: boolean;
}

const MAX_RECOVERABLE_CANDIDATES = 8;

export class CodeLspBridge {
  private socket: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private retrySyncTimer: ReturnType<typeof setTimeout> | null = null;
  private retrySyncAttempt = 0;
  private delayMs = 400;
  private closed = false;
  private connectedOnce = false;
  private activeSocketAuth: SessionAuthCredentials | null = null;
  /**
   * Ordered candidate session credentials eligible for `resumeSession` recovery across consecutive
   * disconnects. Never overwritten on `welcome` until the server authoritatively confirms migration
   * or grace expiry!
   */
  private recoverableAuthChain: SessionAuthCredentials[] = [];
  private activeResync: Promise<void> | null = null;
  private readonly outboundQueueByFile = new Map<string, Promise<void>>();
  private readonly pendingCloseReleases = new Map<string, PendingTabCloseRelease>();
  private readonly pendingCleanReverts = new Set<string>();
  private readonly activeRenameSessions = new Map<string, ActiveRenameForwardSession>();
  private readonly lastNonRetryableVersion = new Map<string, number>();
  private readonly conflictGenByFile = new Map<string, number>();
  private reqCounter = 0;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly modelUpdateListeners = new Set<
    (file: string, nextText: string, options?: ModelTextReplaceOptions) => void
  >();
  private providersRegistered = false;
  private providerDisposables: MonacoApi.IDisposable[] = [];
  private loadedMonaco: LoadedMonaco | null = null;
  private diagUnsub: (() => void) | null = null;
  private gitStatusEpoch = 0;
  private gitStatusAbort: AbortController | null = null;
  private gitDiffEpoch = 0;
  private gitDiffAbort: AbortController | null = null;
  private altKeyHeld = false;
  private navHooks: CodeNavigationHooks | null = null;
  readonly reverseNav: ReverseNavigationController;

  constructor(
    private readonly token: string,
    private readonly editor: EditorService,
    readonly store: CodeWorkspaceStore,
    private readonly options?: CodeLspBridgeOptions,
  ) {
    this.delayMs = options?.reconnectInitialDelayMs ?? 400;
    this.reverseNav = new ReverseNavigationController({
      visualNav: this.editor,
      getOpenDocuments: () => {
        const { documents, data } = this.editor.connection.state;
        return new Set([...documents.keys(), ...(data ? data.keys() : [])]);
      },
      getDirtyBufferText: (file) => {
        const tab = this.store.tabOf(file);
        if (!tab || !tab.dirty || tab.binary) return undefined;
        return this.readCurrentTabDraft(file, tab.text);
      },
      readTargetFile: async (file, signal) => {
        const res = (await this.editor.service.post(
          "/_editor/code/read",
          { file },
          signal,
        )) as CodeReadResponse;
        return { text: res.text, binary: Boolean(res.binary) };
      },
      openSourceFile: async (file, line, column, signal) => {
        await this.openFile(file, {
          ...(line !== undefined ? { line } : {}),
          ...(column !== undefined ? { column } : {}),
          signal,
        });
      },
      handoffCleanManagedTabs: () => this.handoffCleanManagedTabs(),
      enterVisualMode: () => this.store.setMode("visual"),
      notifyError: (title, description) => this.editor.notices.add({ title, description }),
    });
  }

  setNavigationHooks(hooks: CodeNavigationHooks | null): void {
    this.navHooks = hooks;
  }

  get reverseNavigationState(): ReverseNavigationState {
    return this.reverseNav.state;
  }

  async jumpToDefinitionTarget(target: {
    readonly file: string;
    readonly line?: number;
    readonly column?: number;
    readonly mode?: "visual" | "source";
  }): Promise<ReverseJumpOutcome> {
    return this.reverseNav.jump({
      ...target,
      mode: target.mode ?? (this.altKeyHeld ? "source" : "visual"),
    });
  }

  start(): () => void {
    this.closed = false;
    this.connect();
    return () => this.dispose();
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.gitStatusEpoch += 1;
    this.gitStatusAbort?.abort();
    this.gitStatusAbort = null;
    this.gitDiffEpoch += 1;
    this.gitDiffAbort?.abort();
    this.gitDiffAbort = null;
    this.reverseNav.dispose();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.retrySyncTimer !== null) {
      clearTimeout(this.retrySyncTimer);
      this.retrySyncTimer = null;
    }
    this.diagUnsub?.();
    this.diagUnsub = null;
    for (const d of this.providerDisposables) d.dispose();
    this.providerDisposables = [];
    this.providersRegistered = false;
    this.pendingCleanReverts.clear();
    this.disposeAllCodeModels();
    this.rejectAllPending("LSP connection closed");
    this.socket?.close();
    this.socket = null;
  }

  private confirmDiscardTab(file: string): Promise<boolean> {
    if (this.options?.confirmDiscard) {
      return Promise.resolve(this.options.confirmDiscard(file));
    }
    return Promise.resolve(false);
  }

  disposeModelForFile(file: string): void {
    const monaco = this.loadedMonaco;
    if (!monaco) return;
    monaco.editor.getModel(modelUriForFile(monaco, file))?.dispose();
  }

  /**
   * Called when `CodeWorkspace` unmounts (e.g. switching from Code view to Scene view):
   * immediately disposes all clean or orphaned `takten-code:` models so stale models never linger,
   * while retaining unsaved dirty draft models governed by `this.store`.
   */
  disposeUnmountedModels(): void {
    const monaco = this.loadedMonaco;
    if (!monaco) return;
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme !== CODE_MODEL_SCHEME) continue;
      const file = fileFromModelUri(model.uri);
      const tab = this.store.tabOf(file);
      if (!tab || !tab.dirty || tab.binary) {
        model.dispose();
      }
    }
  }

  private disposeAllCodeModels(): void {
    const monaco = this.loadedMonaco;
    if (!monaco) return;
    for (const model of monaco.editor.getModels()) {
      if (model.uri.scheme === CODE_MODEL_SCHEME) {
        model.dispose();
      }
    }
  }

  private activeEditableModel(): MonacoApi.editor.ITextModel | null {
    const monaco = this.loadedMonaco;
    const tab = this.store.activeTab;
    if (!monaco || !tab || tab.readOnly || tab.binary || this.store.state.activeDiff !== null) {
      return null;
    }
    const model = monaco.editor.getModel(modelUriForFile(monaco, tab.file));
    return model && !model.isDisposed() ? model : null;
  }

  private activeCodeEditorInstance(
    model: MonacoApi.editor.ITextModel | null,
  ): MonacoApi.editor.ICodeEditor | null {
    const monaco = this.loadedMonaco;
    if (!monaco || !model) return null;
    const editors = monaco.editor.getEditors?.() ?? [];
    return editors.find((ed) => ed.getModel() === model) ?? null;
  }

  private activeFindEditorInstance(): MonacoApi.editor.ICodeEditor | null {
    const monaco = this.loadedMonaco;
    if (!monaco) return null;
    const editors = monaco.editor.getEditors?.() ?? [];
    const diff = this.store.state.activeDiff;
    if (diff !== null) {
      if (diff.originalBinary || diff.modifiedBinary || diff.truncated) return null;
      const expectedPath = diff.file.startsWith("/") ? diff.file : `/${diff.file}`;
      return (
        editors.find((ed) => {
          const uri = ed.getModel()?.uri;
          return (
            uri?.scheme === "takten-git-diff" &&
            uri.authority === "modified" &&
            uri.path === expectedPath
          );
        }) ?? null
      );
    }
    const tab = this.store.activeTab;
    if (!tab || tab.binary) return null;
    const model = monaco.editor.getModel(modelUriForFile(monaco, tab.file));
    if (!model || model.isDisposed()) return null;
    return editors.find((ed) => ed.getModel() === model) ?? null;
  }

  canUndoActiveEditor(): boolean {
    const model = this.activeEditableModel();
    return Boolean(model && typeof model.canUndo === "function" && model.canUndo());
  }

  canRedoActiveEditor(): boolean {
    const model = this.activeEditableModel();
    return Boolean(model && typeof model.canRedo === "function" && model.canRedo());
  }

  canFindInActiveEditor(): boolean {
    return this.activeFindEditorInstance() !== null;
  }

  undoActiveEditor(): boolean {
    const model = this.activeEditableModel();
    if (!model || typeof model.canUndo !== "function" || !model.canUndo()) return false;
    const ed = this.activeCodeEditorInstance(model);
    if (ed) {
      ed.focus();
      ed.trigger("takten-toolbar", "undo", null);
    } else {
      model.undo();
    }
    return true;
  }

  redoActiveEditor(): boolean {
    const model = this.activeEditableModel();
    if (!model || typeof model.canRedo !== "function" || !model.canRedo()) return false;
    const ed = this.activeCodeEditorInstance(model);
    if (ed) {
      ed.focus();
      ed.trigger("takten-toolbar", "redo", null);
    } else {
      model.redo();
    }
    return true;
  }

  findInActiveEditor(): boolean {
    const ed = this.activeFindEditorInstance();
    if (!ed) return false;
    ed.focus();
    const findAction = ed.getAction("actions.find");
    if (findAction) {
      void findAction.run();
    } else {
      ed.trigger("takten-toolbar", "actions.find", null);
    }
    return true;
  }

  onModelTextReplaced(
    listener: (file: string, nextText: string, options?: ModelTextReplaceOptions) => void,
  ): () => void {
    this.modelUpdateListeners.add(listener);
    return () => this.modelUpdateListeners.delete(listener);
  }

  private emitModelTextReplaced(
    file: string,
    nextText: string,
    options?: ModelTextReplaceOptions,
  ): void {
    for (const listener of this.modelUpdateListeners) {
      listener(file, nextText, options);
    }
  }

  private rejectAllPending(reason: string): void {
    const err = new Error(reason);
    for (const entry of this.pending.values()) entry.reject(err);
    this.pending.clear();
  }

  private connect(): void {
    if (this.closed) return;
    const url = String(this.options?.wsUrl ?? lspWebSocketUrl());
    const protocols = lspWebSocketProtocols(this.token);
    const ws = this.options?.createWebSocket
      ? this.options.createWebSocket(url, protocols)
      : new WebSocket(url, protocols);
    this.socket = ws;

    ws.onopen = () => {
      if (this.closed || this.socket !== ws) return;
      this.delayMs = this.options?.reconnectInitialDelayMs ?? 400;
      this.store.set({ wsStatus: "open", statusMessage: null });
    };

    ws.onmessage = ({ data }) => {
      if (this.closed || this.socket !== ws || typeof data !== "string") return;
      let msg: LspWsServerMessage;
      try {
        msg = JSON.parse(data) as LspWsServerMessage;
      } catch {
        return;
      }
      this.handleMessage(msg);
    };

    ws.onclose = () => {
      if (this.closed || this.socket !== ws) return;
      this.socket = null;
      this.rejectAllPending("LSP WebSocket disconnected");
      for (const tab of this.store.state.tabs) {
        if (tab.confirmedServerVersion !== undefined) {
          this.store.patchTab(tab.file, { confirmedServerVersion: undefined });
        }
      }
      this.store.set({
        wsStatus: "offline",
        statusMessage: "Language service disconnected; local drafts preserved",
      });
      const wait = this.delayMs;
      this.delayMs = Math.min(5000, this.delayMs * 2);
      this.reconnectTimer = setTimeout(() => this.connect(), wait);
    };
  }

  private handleMessage(msg: LspWsServerMessage): void {
    if (!("type" in msg)) {
      const statusMsg = msg as LspMessage;
      codeDiagnostics.set({
        ...(Array.isArray(statusMsg.diagnostics) ? { diagnostics: statusMsg.diagnostics } : {}),
        ...(statusMsg.status
          ? { status: statusMsg.status === "restarting" ? "unavailable" : statusMsg.status }
          : {}),
        reason: statusMsg.reason ?? null,
      });
      if (statusMsg.codeReferences) {
        liveCodeReferences.set({ snapshot: statusMsg.codeReferences });
      }
      if (typeof statusMsg.lspGeneration === "number") {
        this.store.set({ lspGeneration: statusMsg.lspGeneration });
      }
      return;
    }

    switch (msg.type) {
      case "welcome": {
        const isReconnect = this.connectedOnce;
        this.connectedOnce = true;
        const currentAuth: SessionAuthCredentials = {
          sessionId: msg.sessionId,
          secret: msg.resumeSecret,
        };
        this.activeSocketAuth = currentAuth;
        const priorCandidates = this.recoverableAuthChain.filter(
          (entry) => entry.sessionId !== currentAuth.sessionId,
        );
        this.recoverableAuthChain = [...priorCandidates, currentAuth].slice(
          -MAX_RECOVERABLE_CANDIDATES,
        );
        this.store.set({
          sessionId: msg.sessionId,
          lspGeneration: msg.lspGeneration,
          wsStatus: "open",
        });
        if (
          isReconnect ||
          priorCandidates.length > 0 ||
          this.store.state.tabs.length > 0 ||
          this.pendingCloseReleases.size > 0
        ) {
          const p = this.resyncTabsAfterReconnect(priorCandidates, currentAuth).finally(() => {
            if (this.activeResync === p) {
              this.activeResync = null;
            }
          });
          this.activeResync = p;
        }
        return;
      }
      case "generation": {
        this.store.set({ lspGeneration: msg.lspGeneration });
        return;
      }
      case "externalDoc": {
        const tab = this.store.tabOf(msg.file);
        if (!tab) return;
        const cleanDiskText = msg.diskText;
        if (msg.kind === "refreshed" && !tab.dirty && cleanDiskText !== null) {
          const resolvedVer = msg.serverVersion ?? tab.version;
          this.lastNonRetryableVersion.delete(msg.file);
          this.store.patchTab(msg.file, {
            text: cleanDiskText,
            savedText: cleanDiskText,
            baseHash: msg.diskHash ?? tab.baseHash,
            ...(msg.hasBom !== undefined ? { hasBom: msg.hasBom } : {}),
            version: resolvedVer,
            savedVersion: resolvedVer,
            confirmedServerVersion: resolvedVer,
            conflict: undefined,
          });
          this.emitModelTextReplaced(msg.file, cleanDiskText);
        } else if (msg.kind === "conflict") {
          this.conflictGenByFile.set(msg.file, (this.conflictGenByFile.get(msg.file) ?? 0) + 1);
          this.store.patchTab(msg.file, {
            ...(msg.hasBom !== undefined ? { hasBom: msg.hasBom } : {}),
            savedText: undefined,
            conflict: { diskText: cleanDiskText, baseHash: msg.diskHash },
          });
        }
        return;
      }
      case "accessChanged": {
        const tab = this.store.tabOf(msg.file);
        if (!tab) return;
        this.store.patchTab(msg.file, {
          access: "ro",
          readOnly: true,
          readOnlyReason: "other-tab",
          ownerSessionId: msg.ownerSessionId,
        });
        return;
      }
      case "managedOwner": {
        const tab = this.store.tabOf(msg.file);
        if (!tab) return;
        const visualLocked = msg.owner.mode === "visual";
        this.store.patchTab(msg.file, {
          managedOwner: msg.owner,
          ...(visualLocked
            ? { readOnly: true, readOnlyReason: "visual-dirty" as const, access: "ro" as const }
            : {}),
        });
        return;
      }
      case "response": {
        const entry = this.pending.get(msg.reqId);
        if (!entry) return;
        this.pending.delete(msg.reqId);
        if (msg.ok) {
          entry.resolve(msg.result);
        } else {
          const err = new Error(msg.error.message) as Error & {
            details?: Record<string, unknown>;
          };
          err.details = msg.error as unknown as Record<string, unknown>;
          entry.reject(err);
        }
        return;
      }
    }
  }

  private sendRpc<T>(payload: Record<string, unknown>): Promise<T> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error("LSP WebSocket is offline"));
    }
    const reqId = `r-${++this.reqCounter}`;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(reqId, {
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.socket!.send(JSON.stringify({ ...payload, reqId }));
    });
  }

  private cancelRpc(reqId: string): void {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    this.socket.send(JSON.stringify({ type: "cancelRequest", reqId }));
  }

  private async sendVersionedLspRequest<T>(
    payload: Record<string, unknown>,
    token?: MonacoApi.CancellationToken,
  ): Promise<LspVersionedOutcome<T> | null> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    const targetFile = typeof payload["file"] === "string" ? payload["file"] : undefined;
    if (
      targetFile &&
      (targetFile.startsWith("engine/") ||
        this.store.tabOf(targetFile)?.migration.status === "pending_migration")
    ) {
      return null;
    }
    if (token?.isCancellationRequested) return null;

    const requestedDocVersion =
      typeof payload["docVersion"] === "number" ? payload["docVersion"] : undefined;
    if (targetFile) {
      // Wait for queued open/changeDocument syncs so the server sees the typed character (e.g. `.`).
      while (this.outboundQueueByFile.has(targetFile)) {
        const pendingOutbound = this.outboundQueueByFile.get(targetFile);
        if (!pendingOutbound) break;
        await pendingOutbound.catch(() => {});
        if (token?.isCancellationRequested) return null;
      }
    }

    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      return null;
    }
    const latestTab = targetFile ? this.store.tabOf(targetFile) : undefined;
    if (latestTab?.migration.status === "pending_migration") {
      return null;
    }
    if (
      requestedDocVersion !== undefined &&
      latestTab &&
      latestTab.version !== requestedDocVersion
    ) {
      return null;
    }
    const effectivePayload =
      latestTab && requestedDocVersion !== undefined
        ? {
            ...payload,
            docVersion: latestTab.confirmedServerVersion ?? requestedDocVersion,
            lspGeneration: this.store.state.lspGeneration,
          }
        : payload;

    const reqId = `r-${++this.reqCounter}`;
    return new Promise<LspVersionedOutcome<T> | null>((resolve) => {
      let settled = false;
      const finish = (value: LspVersionedOutcome<T> | null) => {
        if (settled) return;
        settled = true;
        disposable?.dispose();
        this.pending.delete(reqId);
        resolve(value);
      };
      const disposable = token?.onCancellationRequested(() => {
        this.cancelRpc(reqId);
        finish(null);
      });
      this.pending.set(reqId, {
        resolve: (value) => finish(value as LspVersionedOutcome<T>),
        reject: () => finish(null),
      });
      this.socket!.send(JSON.stringify({ type: "lspRequest", ...effectivePayload, reqId }));
    });
  }

  private enqueueFileOutbound<T>(file: string, work: () => Promise<T>): Promise<T> {
    const prev = this.outboundQueueByFile.get(file) ?? Promise.resolve();
    const run = prev.catch(() => {}).then(work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.outboundQueueByFile.set(file, tail);
    void tail.finally(() => {
      if (this.outboundQueueByFile.get(file) === tail) {
        this.outboundQueueByFile.delete(file);
      }
    });
    return run;
  }

  private scheduleRetrySync(): void {
    if (this.closed || this.retrySyncTimer !== null) return;
    const baseDelay = this.options?.retrySyncDelayMs ?? 150;
    const delay = Math.min(3000, baseDelay * Math.pow(2, Math.min(this.retrySyncAttempt, 4)));
    this.retrySyncAttempt += 1;
    this.retrySyncTimer = setTimeout(() => {
      this.retrySyncTimer = null;
      void this.runRetrySync();
    }, delay);
  }

  private async flushPendingCloseReleases(): Promise<void> {
    if (this.pendingCloseReleases.size === 0) return;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    const snapshot = [...this.pendingCloseReleases.keys()];
    let anyFailed = false;
    for (const file of snapshot) {
      if (!this.pendingCloseReleases.has(file)) continue;
      if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
        anyFailed = true;
        break;
      }
      try {
        await this.sendRpc({ type: "closeDocument", file });
        this.pendingCloseReleases.delete(file);
      } catch {
        const cur = this.pendingCloseReleases.get(file);
        if (cur) {
          this.pendingCloseReleases.set(file, {
            phase: "pending_release",
            retries: cur.retries + 1,
          });
        }
        anyFailed = true;
      }
    }
    if (anyFailed && this.pendingCloseReleases.size > 0) {
      this.scheduleRetrySync();
    }
  }

  /**
   * Synchronizes server LSP buffer cleanliness after local edits undo back to `savedText`,
   * preventing stale `doc.dirty = true` from blocking rename/delete or misreporting external changes.
   */
  private async revertServerBufferToClean(file: string, expectedVersion: number): Promise<void> {
    try {
      const reverted = await this.sendRpc<{
        readonly ok: boolean;
        readonly serverVersion: number;
        readonly text: string;
        readonly baseHash: string;
        readonly hasBom?: boolean;
      }>({ type: "revertDocument", file });
      if (!reverted.ok) {
        if (!this.store.tabOf(file)?.dirty) {
          this.pendingCleanReverts.add(file);
        }
        throw new Error(`revertDocument returned ok:false for ${file}`);
      }
      this.pendingCleanReverts.delete(file);
      this.lastNonRetryableVersion.delete(file);
      const latest = this.store.tabOf(file);
      if (!latest) return;
      if (latest.dirty || latest.version !== expectedVersion) {
        if (reverted.baseHash !== latest.baseHash) {
          this.store.patchTab(file, {
            savedText: undefined,
            confirmedServerVersion: reverted.serverVersion,
            conflict: { diskText: reverted.text, baseHash: reverted.baseHash },
          });
        } else {
          this.store.patchTab(file, {
            confirmedServerVersion: reverted.serverVersion,
          });
        }
        return;
      }
      const nextVersion = Math.max(latest.version, reverted.serverVersion);
      const diskChanged = reverted.text !== latest.text;
      this.store.patchTab(file, {
        text: reverted.text,
        savedText: reverted.text,
        baseHash: reverted.baseHash,
        ...(reverted.hasBom !== undefined ? { hasBom: reverted.hasBom } : {}),
        version: nextVersion,
        confirmedServerVersion: reverted.serverVersion,
        savedVersion: nextVersion,
        dirty: false,
        conflict: undefined,
      });
      if (diskChanged) {
        this.emitModelTextReplaced(file, reverted.text);
      }
    } catch (error) {
      const details = (error as { details?: Record<string, unknown> })?.details;
      if (details?.["code"] === "NOT_ALLOWED") {
        this.pendingCleanReverts.delete(file);
        return;
      }
      if (!this.store.tabOf(file)?.dirty) {
        this.pendingCleanReverts.add(file);
      }
      throw error;
    }
  }

  /**
   * Reconciles a rejected `changeDocument` (`ok: false`, e.g. `non-monotonic-version` after
   * managed-save formatting or concurrent server preemption) against authoritative `openDocument`
   * server state without ever spinning in a stale-version retry loop.
   */
  private async reconcilePreemptedChange(
    file: string,
    attemptedVersion: number,
    targetText: string,
    rejectReason?: string,
  ): Promise<
    | { readonly kind: "confirmed"; readonly confirmedVersion: number }
    | { readonly kind: "conflict" | "readonly" | "rejected"; readonly message: string }
  > {
    const cur = this.store.tabOf(file);
    if (!cur || cur.binary) {
      return { kind: "rejected", message: `${file} is closed` };
    }
    if (rejectReason === "too-large") {
      this.lastNonRetryableVersion.set(file, cur.version);
      return { kind: "rejected", message: `${file} exceeds size limit` };
    }
    const opened = await this.sendRpc<LspOpenDocumentPayload>({
      type: "openDocument",
      file,
    });
    const latest = this.store.tabOf(file);
    if (!latest || latest.binary) {
      return { kind: "rejected", message: `${file} closed during resync` };
    }
    const resolvedHasBom = opened.hasBom ?? latest.hasBom ?? false;
    if (opened.access === "ro" || opened.managedOwner?.mode === "visual") {
      const reason: CodeReadOnlyReason =
        opened.managedOwner?.mode === "visual" ? "visual-dirty" : "other-tab";
      const nextVer = Math.max(latest.version, opened.serverVersion);
      this.lastNonRetryableVersion.set(file, nextVer);
      this.store.patchTab(file, {
        version: nextVer,
        confirmedServerVersion: undefined,
        hasBom: resolvedHasBom,
        access: "ro",
        readOnly: true,
        readOnlyReason: reason,
        ownerSessionId: opened.ownerSessionId,
        ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
      });
      return { kind: "readonly", message: `${file} is read-only on server` };
    }

    // If local text already matches the server's formatted/current buffer, adopt server version cleanly!
    if (latest.text === opened.text) {
      this.lastNonRetryableVersion.delete(file);
      const resolvedSavedText = opened.dirty
        ? opened.baseHash === latest.baseHash
          ? latest.savedText
          : undefined
        : opened.text;
      const resolvedDirty =
        resolvedSavedText !== undefined ? opened.text !== resolvedSavedText : opened.dirty;
      this.store.patchTab(file, {
        text: opened.text,
        savedText: resolvedSavedText,
        baseHash: opened.baseHash,
        hasBom: resolvedHasBom,
        version: opened.serverVersion,
        confirmedServerVersion: opened.serverVersion,
        savedVersion: resolvedDirty ? 0 : opened.serverVersion,
        dirty: resolvedDirty,
        conflict: undefined,
        ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
      });
      return { kind: "confirmed", confirmedVersion: opened.serverVersion };
    }

    // Formatting or concurrent commit preempted the version AND updated the server's base/text:
    // resync `confirmedServerVersion` & `version` to the server's actual version and surface conflict
    // WITHOUT re-submitting the stale version!
    const serverPreemptedContent =
      opened.baseHash !== latest.baseHash ||
      (!opened.dirty && opened.serverVersion >= attemptedVersion && opened.text !== targetText);
    if (serverPreemptedContent) {
      const nextVer = Math.max(latest.version, opened.serverVersion);
      this.lastNonRetryableVersion.set(file, nextVer);
      this.store.patchTab(file, {
        version: nextVer,
        confirmedServerVersion: opened.serverVersion,
        savedVersion: 0,
        savedText: undefined,
        hasBom: resolvedHasBom,
        dirty: true,
        conflict: { diskText: opened.text, baseHash: opened.baseHash },
        ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
      });
      return {
        kind: "conflict",
        message: `${file} server version v${opened.serverVersion} preempted local v${attemptedVersion}`,
      };
    }

    // Same disk base (e.g. server reopened or advanced version without changing base): advance strictly
    // above `opened.serverVersion` ONCE and confirm.
    const nextSyncVer = Math.max(latest.version, opened.serverVersion) + 1;
    const retried = await this.sendRpc<{
      readonly ok: boolean;
      readonly reason?: string;
      readonly serverVersion?: number;
      readonly managedOwner?: ManagedEditOwner;
    }>({
      type: "changeDocument",
      file,
      version: nextSyncVer,
      changes: [{ text: targetText }],
    });
    if (!retried.ok) {
      this.lastNonRetryableVersion.set(file, nextSyncVer);
      this.store.patchTab(file, {
        version: nextSyncVer,
        confirmedServerVersion: opened.serverVersion,
      });
      return {
        kind: "rejected",
        message: `Server rejected ${file} v${nextSyncVer} (${retried.reason ?? "unknown"})`,
      };
    }
    const resolvedServerVer = retried.serverVersion ?? nextSyncVer;
    this.lastNonRetryableVersion.delete(file);
    const afterRetry = this.store.tabOf(file);
    if (afterRetry) {
      const bumpedVer =
        afterRetry.text !== targetText
          ? Math.max(afterRetry.version, resolvedServerVer + 1)
          : Math.max(afterRetry.version, resolvedServerVer);
      this.store.patchTab(file, {
        version: bumpedVer,
        confirmedServerVersion: resolvedServerVer,
        hasBom: resolvedHasBom,
        ...(retried.managedOwner ? { managedOwner: retried.managedOwner } : {}),
      });
    }
    return { kind: "confirmed", confirmedVersion: resolvedServerVer };
  }

  private async ensureTabConfirmedOnServer(
    file: string,
    snapshotOverride?: { readonly version: number; readonly text: string },
  ): Promise<{ readonly confirmedVersion: number }> {
    const cur = this.store.tabOf(file);
    if (!cur || cur.binary || cur.readOnly) {
      throw new Error(`${file} is read-only or closed`);
    }
    if (cur.migration.status === "pending_migration") {
      throw new Error(
        `${file} is pending migration to ${cur.migration.toPath}; syncing or writing back to the defunct path is blocked`,
      );
    }
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error("LSP WebSocket is offline");
    }
    const targetVersion = snapshotOverride?.version ?? cur.version;
    const targetText = snapshotOverride?.text ?? cur.text;
    if (
      cur.confirmedServerVersion !== undefined &&
      cur.confirmedServerVersion >= targetVersion &&
      (snapshotOverride !== undefined || cur.confirmedServerVersion === cur.version)
    ) {
      return { confirmedVersion: targetVersion };
    }

    let baseServerVer = cur.confirmedServerVersion;
    if (baseServerVer === undefined) {
      const opened = await this.sendRpc<LspOpenDocumentPayload>({
        type: "openDocument",
        file,
      });
      if (!this.store.tabOf(file) || this.pendingCloseReleases.has(file)) {
        throw new Error(`${file} is read-only or closed`);
      }
      if (opened.access === "ro" || opened.managedOwner?.mode === "visual") {
        const reason: CodeReadOnlyReason =
          opened.managedOwner?.mode === "visual" ? "visual-dirty" : "other-tab";
        this.store.patchTab(file, {
          access: "ro",
          readOnly: true,
          readOnlyReason: reason,
          ownerSessionId: opened.ownerSessionId,
          ...(opened.hasBom !== undefined ? { hasBom: opened.hasBom } : {}),
          ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
        });
        throw new Error(`${file} is read-only on server`);
      }
      baseServerVer = opened.serverVersion;
      if (opened.hasBom !== undefined) {
        this.store.patchTab(file, { hasBom: opened.hasBom });
      }
    }

    const syncVer = Math.max(targetVersion, baseServerVer + 1);
    let nonRetryableFailure = false;
    try {
      const changed = await this.sendRpc<{
        readonly ok: boolean;
        readonly reason?: string;
        readonly currentVersion?: number;
        readonly serverVersion?: number;
        readonly managedOwner?: ManagedEditOwner;
      }>({
        type: "changeDocument",
        file,
        version: syncVer,
        changes: [{ text: targetText }],
      });
      if (!changed.ok) {
        const reconciled = await this.reconcilePreemptedChange(
          file,
          syncVer,
          targetText,
          changed.reason,
        );
        if (reconciled.kind === "confirmed") {
          return { confirmedVersion: reconciled.confirmedVersion };
        }
        nonRetryableFailure = true;
        throw new Error(reconciled.message);
      }
      const resolvedServerVer = changed.serverVersion ?? syncVer;
      this.lastNonRetryableVersion.delete(file);
      const latest = this.store.tabOf(file);
      if (latest) {
        const bumpedNextVersion =
          latest.version > targetVersion
            ? Math.max(latest.version, resolvedServerVer + 1)
            : resolvedServerVer;
        this.store.patchTab(file, {
          version: bumpedNextVersion,
          confirmedServerVersion: resolvedServerVer,
          ...(changed.managedOwner ? { managedOwner: changed.managedOwner } : {}),
        });
      }
      return { confirmedVersion: resolvedServerVer };
    } catch (error) {
      const errDetails = (error as { details?: Record<string, unknown> })?.details;
      if (errDetails?.["code"] === "MANAGED_VISUAL_DIRTY") {
        this.store.patchTab(file, {
          readOnly: true,
          readOnlyReason: "visual-dirty",
          access: "ro",
        });
      } else if (!nonRetryableFailure) {
        this.scheduleRetrySync();
      }
      throw error;
    }
  }

  private async runRetrySync(): Promise<void> {
    if (this.closed) return;
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    if (this.activeResync !== null) {
      await this.activeResync.catch(() => {});
    }
    await this.flushPendingCloseReleases();
    let needsAnotherRetry = this.pendingCloseReleases.size > 0;
    const openTabs = this.store.state.tabs.slice();
    for (const tab of openTabs) {
      const cur = this.store.tabOf(tab.file);
      if (
        !cur ||
        cur.binary ||
        cur.readOnly ||
        cur.conflict !== undefined ||
        cur.migration.status !== "none"
      ) {
        this.pendingCleanReverts.delete(tab.file);
        continue;
      }
      if (!cur.dirty) {
        if (!this.pendingCleanReverts.has(cur.file)) continue;
        try {
          await this.enqueueFileOutbound(cur.file, () =>
            this.revertServerBufferToClean(cur.file, cur.version),
          );
        } catch {
          const after = this.store.tabOf(cur.file);
          if (after && !after.dirty && !after.readOnly && after.conflict === undefined) {
            needsAnotherRetry = true;
          }
        }
        continue;
      }
      this.pendingCleanReverts.delete(cur.file);
      if (cur.confirmedServerVersion === cur.version) continue;
      if (this.lastNonRetryableVersion.get(cur.file) === cur.version) continue;
      try {
        await this.enqueueFileOutbound(cur.file, () => this.ensureTabConfirmedOnServer(cur.file));
      } catch {
        const after = this.store.tabOf(cur.file);
        if (
          after &&
          !after.readOnly &&
          after.conflict === undefined &&
          this.lastNonRetryableVersion.get(cur.file) !== after.version
        ) {
          needsAnotherRetry = true;
        }
      }
    }
    if (needsAnotherRetry) {
      this.scheduleRetrySync();
    } else {
      this.retrySyncAttempt = 0;
    }
  }

  private async resyncTabsAfterReconnect(
    priorCandidates: readonly SessionAuthCredentials[],
    currentAuth: SessionAuthCredentials,
  ): Promise<void> {
    if (priorCandidates.length > 0) {
      let settledAllOrResumed = true;
      for (const candidate of priorCandidates) {
        if (this.activeSocketAuth?.sessionId !== currentAuth.sessionId) {
          return;
        }
        try {
          const closedFiles = [...this.pendingCloseReleases.keys()];
          const res = await this.sendRpc<{
            readonly resumed: boolean;
            readonly releasedClosedFiles?: readonly string[];
            readonly unreleasedClosedFiles?: readonly string[];
          }>({
            type: "resumeSession",
            previousSessionId: candidate.sessionId,
            resumeSecret: candidate.secret,
            ...(closedFiles.length > 0 ? { closedFiles } : {}),
          });
          if (res.releasedClosedFiles) {
            for (const released of res.releasedClosedFiles) {
              this.pendingCloseReleases.delete(released);
            }
          }
          if (res.resumed) {
            break;
          }
          // Authoritative `resumed: false`: this specific candidate is no longer in grace.
          this.recoverableAuthChain = this.recoverableAuthChain.filter(
            (entry) => entry.sessionId !== candidate.sessionId,
          );
        } catch (err) {
          const code = (err as { details?: Record<string, unknown> })?.details?.["code"];
          if (typeof code === "string") {
            // Authoritative server rejection for this candidate; drop it and try any newer candidate.
            this.recoverableAuthChain = this.recoverableAuthChain.filter(
              (entry) => entry.sessionId !== candidate.sessionId,
            );
            continue;
          }
          // Transport closed before server confirmed `resumeSession` — preserve `recoverableAuthChain`
          // so the next reconnect retries recovering ownership!
          settledAllOrResumed = false;
          return;
        }
      }
      if (settledAllOrResumed && this.activeSocketAuth?.sessionId === currentAuth.sessionId) {
        this.recoverableAuthChain = [currentAuth];
      }
    }

    await this.flushPendingCloseReleases();

    const tabs = [...this.store.state.tabs];
    for (const initialTab of tabs) {
      if (this.pendingCloseReleases.has(initialTab.file)) continue;
      const currentTab = this.store.tabOf(initialTab.file);
      if (!currentTab || currentTab.binary || currentTab.migration.status !== "none") continue;
      try {
        const opened = await this.sendRpc<LspOpenDocumentPayload>({
          type: "openDocument",
          file: currentTab.file,
          ...(currentTab.readOnlyReason === "policy" ? { forceReadOnly: true } : {}),
        });
        if (this.pendingCloseReleases.has(currentTab.file)) {
          await this.flushPendingCloseReleases();
          continue;
        }
        const latest = this.store.tabOf(currentTab.file);
        if (!latest) continue;

        const openedText = opened.text;
        const openedHasBom = opened.hasBom ?? latest.hasBom ?? false;
        const hasLocalDraft = latest.dirty || latest.version !== latest.savedVersion;
        const sameDisk = opened.baseHash === latest.baseHash;

        if (hasLocalDraft && sameDisk && opened.access === "rw") {
          let replayVersion = Math.max(latest.version, opened.serverVersion) + 1;
          let draftText = latest.text;
          const changed = await this.sendRpc<{
            readonly ok: boolean;
            readonly serverVersion?: number;
            readonly lspGeneration: number;
            readonly managedOwner?: ManagedEditOwner;
          }>({
            type: "changeDocument",
            file: latest.file,
            version: replayVersion,
            changes: [{ text: draftText }],
          });
          let after = this.store.tabOf(latest.file);
          if (changed.ok && after) {
            let finalServerVersion = changed.serverVersion ?? replayVersion;
            if (after.text !== draftText) {
              draftText = after.text;
              replayVersion = Math.max(after.version, finalServerVersion) + 1;
              const followUp = await this.sendRpc<{
                readonly ok: boolean;
                readonly serverVersion?: number;
              }>({
                type: "changeDocument",
                file: latest.file,
                version: replayVersion,
                changes: [{ text: draftText }],
              });
              if (followUp.ok) {
                finalServerVersion = followUp.serverVersion ?? replayVersion;
              }
              after = this.store.tabOf(latest.file);
            }
            if (after) {
              const resolvedTabVer = Math.max(after.version, finalServerVersion);
              this.store.patchTab(latest.file, {
                version: resolvedTabVer,
                confirmedServerVersion: after.text === draftText ? finalServerVersion : undefined,
                savedVersion: 0,
                hasBom: openedHasBom,
                dirty: true,
                access: "rw",
                readOnly: false,
                readOnlyReason: undefined,
                ownerSessionId: opened.ownerSessionId,
                conflict: undefined,
                ...(changed.managedOwner
                  ? { managedOwner: changed.managedOwner }
                  : opened.managedOwner
                    ? { managedOwner: opened.managedOwner }
                    : {}),
              });
              this.emitModelTextReplaced(latest.file, after.text);
            }
          }
        } else if (hasLocalDraft && !sameDisk) {
          this.store.patchTab(latest.file, {
            version: Math.max(latest.version, opened.serverVersion),
            confirmedServerVersion: undefined,
            savedVersion: 0,
            savedText: undefined,
            hasBom: openedHasBom,
            dirty: true,
            access: opened.access,
            ownerSessionId: opened.ownerSessionId,
            readOnly: opened.access === "ro",
            ...(opened.managedOwner?.mode === "visual"
              ? { readOnlyReason: "visual-dirty" as const }
              : opened.access === "ro"
                ? { readOnlyReason: (latest.readOnlyReason ?? "other-tab") as CodeReadOnlyReason }
                : { readOnlyReason: undefined }),
            ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
            conflict: { diskText: openedText, baseHash: opened.baseHash },
          });
          this.emitModelTextReplaced(latest.file, latest.text);
        } else if (hasLocalDraft && opened.access === "ro") {
          const reason: CodeReadOnlyReason =
            opened.managedOwner?.mode === "visual"
              ? "visual-dirty"
              : (latest.readOnlyReason ?? "other-tab");
          this.store.patchTab(latest.file, {
            version: Math.max(latest.version, opened.serverVersion),
            confirmedServerVersion: undefined,
            savedVersion: 0,
            savedText: sameDisk ? latest.savedText : undefined,
            hasBom: openedHasBom,
            dirty: true,
            access: "ro",
            ownerSessionId: opened.ownerSessionId,
            readOnly: true,
            readOnlyReason: reason,
            ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
          });
          this.emitModelTextReplaced(latest.file, latest.text);
        } else {
          let finalText = openedText;
          let finalBaseHash = opened.baseHash;
          let finalHasBom = openedHasBom;
          let finalVersion = opened.serverVersion;
          let revertedOk = false;
          if (
            opened.dirty &&
            opened.access === "rw" &&
            opened.baseHash === latest.baseHash &&
            (opened.text === latest.text || latest.text === latest.savedText)
          ) {
            try {
              const reverted = await this.sendRpc<{
                readonly ok: boolean;
                readonly serverVersion: number;
                readonly text: string;
                readonly baseHash: string;
                readonly hasBom?: boolean;
              }>({ type: "revertDocument", file: latest.file });
              if (!reverted.ok) {
                this.pendingCleanReverts.add(latest.file);
                this.scheduleRetrySync();
                continue;
              }
              revertedOk = true;
              this.pendingCleanReverts.delete(latest.file);
              finalText = reverted.text;
              finalBaseHash = reverted.baseHash;
              finalHasBom = reverted.hasBom ?? finalHasBom;
              finalVersion = reverted.serverVersion;
            } catch {
              this.pendingCleanReverts.add(latest.file);
              this.scheduleRetrySync();
              continue;
            }
          }
          const postRevert = this.store.tabOf(latest.file);
          if (!postRevert || postRevert.dirty) continue;
          const nextVersion = revertedOk
            ? Math.max(postRevert.version, finalVersion)
            : finalVersion;
          const visualLocked = opened.managedOwner?.mode === "visual";
          const readOnlyReason: CodeReadOnlyReason | undefined = visualLocked
            ? "visual-dirty"
            : postRevert.readOnlyReason === "policy"
              ? "policy"
              : opened.access === "ro"
                ? "other-tab"
                : undefined;
          this.store.patchTab(latest.file, {
            text: finalText,
            savedText: !opened.dirty || revertedOk ? finalText : undefined,
            baseHash: finalBaseHash,
            hasBom: finalHasBom,
            version: nextVersion,
            confirmedServerVersion: finalVersion,
            savedVersion: nextVersion,
            dirty: false,
            access: opened.access,
            ownerSessionId: opened.ownerSessionId,
            readOnly: opened.access === "ro" || visualLocked,
            readOnlyReason,
            ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
            conflict: undefined,
          });
          this.emitModelTextReplaced(latest.file, finalText);
        }
      } catch {
        this.scheduleRetrySync();
      }
    }
  }

  /** Switches workspace to `"code"` mode and refreshes all clean open tabs from authoritative server state. */
  enterCodeMode(): void {
    this.store.setMode("code");
    void this.refreshCleanTabs();
  }

  /** Synchronizes visual-mode unsaved flags onto open clean managed tabs so `visual-dirty` badges stay immediate. */
  syncVisualUnsaved(unsavedFiles: Iterable<string>): void {
    const unsavedSet = new Set(unsavedFiles);
    for (const tab of this.store.state.tabs) {
      if (!tab.managed || tab.dirty || tab.binary) continue;
      const visuallyDirty = unsavedSet.has(tab.file);
      if (visuallyDirty && tab.readOnlyReason !== "visual-dirty") {
        this.store.patchTab(tab.file, {
          readOnly: true,
          readOnlyReason: "visual-dirty",
          access: "ro",
        });
      } else if (!visuallyDirty && tab.readOnlyReason === "visual-dirty") {
        void this.refreshTabFromServer(tab.file);
      }
    }
  }

  async refreshCleanTabs(): Promise<void> {
    const cleanTabs = this.store.state.tabs.filter((tab) => !tab.dirty && !tab.binary);
    for (const tab of cleanTabs) {
      await this.refreshTabFromServer(tab.file).catch(() => {});
    }
  }

  async refreshTabFromServer(file: string, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted || this.closed) return;
    const current = this.store.tabOf(file);
    if (!current || current.dirty || current.binary || current.migration.status !== "none") return;
    const openEpoch = current.openEpoch;
    const read = (await this.editor.service.post(
      "/_editor/code/read",
      { file },
      signal,
    )) as CodeReadResponse;
    if (signal?.aborted || this.closed) return;
    const afterRead = this.store.tabOf(file);
    if (
      !afterRead ||
      afterRead.openEpoch !== openEpoch ||
      afterRead.dirty ||
      afterRead.migration.status !== "none"
    ) {
      return;
    }
    let version = current.version;
    let confirmedServerVersion = current.confirmedServerVersion;
    let text = read.text;
    let baseHash = read.baseHash;
    let hasBom = Boolean(read.hasBom);
    let access: "rw" | "ro" = read.readOnly ? "ro" : "rw";
    let ownerSessionId = this.store.state.sessionId;
    let managed = read.managed;
    let managedOwner = read.managedOwner;

    if (!file.startsWith("engine/") && this.socket && this.socket.readyState === WebSocket.OPEN) {
      try {
        const opened = await this.sendRpc<LspOpenDocumentPayload>({
          type: "openDocument",
          file,
          ...(current.readOnlyReason === "policy" || read.readOnly ? { forceReadOnly: true } : {}),
        });
        if (signal?.aborted || this.closed) return;
        const wsLatest = this.store.tabOf(file);
        if (!wsLatest || wsLatest.openEpoch !== openEpoch || wsLatest.dirty) return;
        version = opened.serverVersion;
        confirmedServerVersion = opened.serverVersion;
        text = opened.text;
        baseHash = opened.baseHash;
        hasBom = opened.hasBom ?? hasBom;
        access = opened.access;
        ownerSessionId = opened.ownerSessionId;
        managed = opened.managed ?? managed;
        managedOwner = opened.managedOwner ?? managedOwner;
        this.store.set({ lspGeneration: opened.lspGeneration });
      } catch {
        if (signal?.aborted || this.closed) return;
        // Use HTTP read payload if WS is temporarily unavailable.
      }
    }

    if (signal?.aborted || this.closed) return;
    const latest = this.store.tabOf(file);
    if (!latest || latest.openEpoch !== openEpoch || latest.dirty) return;

    let readOnlyReason: CodeReadOnlyReason | undefined;
    if (managedOwner?.mode === "visual") {
      readOnlyReason = "visual-dirty";
      access = "ro";
    } else if (read.readOnly) {
      readOnlyReason = "policy";
      access = "ro";
    } else if (access === "ro") {
      readOnlyReason = "other-tab";
    }

    this.store.patchTab(file, {
      text,
      savedText: text,
      baseHash,
      hasBom,
      version,
      confirmedServerVersion,
      savedVersion: version,
      dirty: false,
      readOnly: access === "ro",
      readOnlyReason,
      access,
      ownerSessionId,
      managed,
      ...(managedOwner !== undefined ? { managedOwner } : {}),
      conflict: undefined,
    });
    this.emitModelTextReplaced(file, text);
  }

  async searchCode(
    params: {
      readonly query: string;
      readonly caseSensitive: boolean;
      readonly wholeWord: boolean;
      readonly maxResults?: number;
      readonly maxFiles?: number;
    },
    signal?: AbortSignal,
  ): Promise<CodeSearchResponse> {
    const serverRes = (await this.editor.service.post(
      "/_editor/code/search",
      {
        query: params.query,
        caseSensitive: params.caseSensitive,
        wholeWord: params.wholeWord,
        ...(params.maxResults !== undefined ? { maxResults: params.maxResults } : {}),
        ...(params.maxFiles !== undefined ? { maxFiles: params.maxFiles } : {}),
      },
      signal,
    )) as CodeSearchResponse;
    const dirtyTabs = this.store.state.tabs
      .filter((t) => t.dirty && !t.binary && !t.file.startsWith("engine/"))
      .map((t) => ({ file: t.file, text: this.readCurrentTabDraft(t.file, t.text) }));
    return mergeDirtyBufferSearchResults(serverRes, dirtyTabs, {
      query: params.query,
      caseSensitive: params.caseSensitive,
      wholeWord: params.wholeWord,
      maxResults: params.maxResults ?? 500,
      maxFiles: params.maxFiles ?? 100,
    });
  }

  async refreshGitStatus(): Promise<void> {
    this.gitStatusAbort?.abort();
    const epoch = ++this.gitStatusEpoch;
    const ac = new AbortController();
    this.gitStatusAbort = ac;

    const current = this.store.state.gitStatus;
    const previous =
      current.kind === "ready"
        ? current.repo
        : current.kind === "loading" || current.kind === "error"
          ? current.previous
          : undefined;
    this.store.set({
      gitStatus: {
        kind: "loading",
        ...(previous !== undefined ? { previous } : {}),
      },
    });

    try {
      const repo = (await this.editor.service.post(
        "/_editor/git/status",
        {},
        ac.signal,
      )) as GitRepoState;
      if (epoch !== this.gitStatusEpoch || ac.signal.aborted || this.closed) return;
      this.gitStatusAbort = null;
      if (repo.kind === "error") {
        this.store.set({
          gitStatus: {
            kind: "error",
            message: repo.message,
            ...(previous !== undefined ? { previous } : {}),
          },
        });
        return;
      }
      this.store.set({ gitStatus: { kind: "ready", repo } });
    } catch (error) {
      if (epoch !== this.gitStatusEpoch || ac.signal.aborted || this.closed) return;
      this.gitStatusAbort = null;
      this.store.set({
        gitStatus: {
          kind: "error",
          message: error instanceof Error ? error.message : String(error),
          ...(previous !== undefined ? { previous } : {}),
        },
      });
    }
  }

  async openGitDiff(
    file: string,
    mode: GitDiffMode = "working-vs-staged",
    options?: {
      readonly recordHistory?: boolean;
      readonly signal?: AbortSignal;
    },
  ): Promise<void> {
    if (options?.signal?.aborted) return;
    if (options?.recordHistory !== false) {
      this.navHooks?.captureBeforeNavigation();
    }
    this.gitDiffAbort?.abort();
    const epoch = ++this.gitDiffEpoch;
    const ac = new AbortController();
    this.gitDiffAbort = ac;
    const onOuterAbort = () => ac.abort();
    options?.signal?.addEventListener("abort", onOuterAbort, { once: true });

    try {
      const res = (await this.editor.service.post(
        "/_editor/git/show",
        { file, mode },
        ac.signal,
      )) as GitShowOutcome;
      if (
        epoch !== this.gitDiffEpoch ||
        ac.signal.aborted ||
        options?.signal?.aborted ||
        this.closed
      ) {
        return;
      }
      this.gitDiffAbort = null;
      if (!res.ok) {
        throw new Error(res.message);
      }
      this.store.set({
        mode: "code",
        activeDiff: {
          file: res.file,
          mode: res.mode,
          languageId: inferLanguageId(res.file),
          originalLabel: res.originalLabel,
          modifiedLabel: res.modifiedLabel,
          originalText: res.originalText,
          modifiedText: res.modifiedText,
          originalBinary: res.originalBinary,
          modifiedBinary: res.modifiedBinary,
          truncated: res.truncated,
        },
      });
      if (options?.recordHistory !== false) {
        this.navHooks?.onCodeDiffOpened(res.file, res.mode);
      }
    } catch (error) {
      if (
        epoch !== this.gitDiffEpoch ||
        ac.signal.aborted ||
        options?.signal?.aborted ||
        this.closed
      ) {
        return;
      }
      this.gitDiffAbort = null;
      throw error;
    } finally {
      options?.signal?.removeEventListener("abort", onOuterAbort);
    }
  }

  closeGitDiff(): void {
    this.gitDiffEpoch += 1;
    this.gitDiffAbort?.abort();
    this.gitDiffAbort = null;
    this.store.setActiveDiff(null);
  }

  async requestDocumentSymbols(file: string): Promise<readonly LspDocumentSymbol[]> {
    if (file.startsWith("engine/")) return [];
    const tab = this.store.tabOf(file);
    const outcome = await this.sendVersionedLspRequest<readonly LspDocumentSymbol[]>({
      method: "documentSymbol",
      file,
      docVersion: tab?.version ?? 1,
      lspGeneration: this.store.state.lspGeneration,
    });
    if (!outcome || outcome.status !== "ok") return [];
    return outcome.result;
  }

  async refreshTree(): Promise<void> {
    this.store.set({ treeLoading: true });
    try {
      const res = (await this.editor.service.post("/_editor/code/tree", {})) as {
        readonly entries?: readonly CodeTreeEntry[];
      };
      this.store.applyTree(res.entries ?? []);
    } catch (error) {
      this.store.set({ treeLoading: false });
      this.editor.report(error);
    }
  }

  async openFile(
    file: string,
    options: {
      readonly line?: number;
      readonly column?: number;
      readonly forceReadOnly?: boolean;
      readonly switchMode?: boolean;
      readonly activate?: boolean;
      readonly recordHistory?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    if (options.signal?.aborted || this.closed) return;
    const shouldActivate = options.activate !== false;
    const shouldRecord = shouldActivate && options.recordHistory !== false;
    // Defer UI/history mutations until async reads complete when a caller supplies an AbortSignal.
    const deferActivation = options.signal !== undefined;
    const beginNavigationAndClearDiff = () => {
      if (shouldRecord) {
        this.navHooks?.captureBeforeNavigation();
      }
      if (shouldActivate) this.closeGitDiff();
    };
    if (!deferActivation) {
      beginNavigationAndClearDiff();
    }
    if (this.pendingCloseReleases.has(file)) {
      await this.flushPendingCloseReleases();
      if (options.signal?.aborted || this.closed) return;
      this.pendingCloseReleases.delete(file);
    }
    const existing = this.store.tabOf(file);
    if (existing) {
      const openEpoch = existing.openEpoch;
      if (!deferActivation) {
        if (shouldActivate) this.store.setActiveFile(file);
        if (options.switchMode !== false) this.store.setMode("code");
      }
      if (!existing.dirty && !existing.binary) {
        await this.refreshTabFromServer(file, options.signal).catch(() => {});
        if (options.signal?.aborted || this.closed) return;
      }
      const latest = this.store.tabOf(file);
      if (!latest || latest.openEpoch !== openEpoch) return;
      if (deferActivation) {
        beginNavigationAndClearDiff();
        if (shouldActivate) this.store.setActiveFile(file);
        if (options.switchMode !== false) this.store.setMode("code");
      }
      if (options.line !== undefined) {
        this.store.requestReveal(file, options.line, options.column ?? 1);
      }
      if (shouldActivate && options.switchMode !== false) {
        this.store.requestFocus(file);
      }
      if (shouldRecord) {
        this.navHooks?.onCodeFileOpened(
          file,
          options.line !== undefined
            ? { line: options.line, column: options.column ?? 1 }
            : undefined,
        );
      }
      return;
    }

    const openBinaryTab = (managed: boolean, managedOwner?: ManagedEditOwner) => {
      if (deferActivation) beginNavigationAndClearDiff();
      else if (shouldActivate) this.store.setActiveDiff(null);
      this.store.upsertTab(
        {
          file,
          languageId: "plaintext",
          text: "",
          baseHash: "",
          version: 1,
          savedVersion: 1,
          dirty: false,
          readOnly: true,
          readOnlyReason: "binary",
          access: "ro",
          ownerSessionId: "",
          managed,
          managedOwner,
          binary: true,
        },
        shouldActivate,
      );
      if (options.switchMode !== false) this.store.setMode("code");
      if (shouldRecord) {
        this.navHooks?.onCodeFileOpened(
          file,
          options.line !== undefined
            ? { line: options.line, column: options.column ?? 1 }
            : undefined,
        );
      }
    };

    if (previewMediaMime(file) !== null) {
      openBinaryTab(false);
      return;
    }

    const read = (await this.editor.service.post(
      "/_editor/code/read",
      { file },
      options.signal,
    )) as CodeReadResponse;
    if (options.signal?.aborted || this.closed) return;

    if (read.binary) {
      openBinaryTab(read.managed, read.managedOwner);
      return;
    }

    let version = 1;
    let confirmedServerVersion: number | undefined;
    let text = read.text;
    let baseHash = read.baseHash;
    let hasBom = Boolean(read.hasBom);
    let access: "rw" | "ro" = read.readOnly || options.forceReadOnly ? "ro" : "rw";
    let ownerSessionId = this.store.state.sessionId;
    let managed = read.managed;
    let managedOwner = read.managedOwner;
    let dirty = false;

    if (!file.startsWith("engine/") && this.socket && this.socket.readyState === WebSocket.OPEN) {
      try {
        const opened = await this.sendRpc<LspOpenDocumentPayload>({
          type: "openDocument",
          file,
          ...(options.forceReadOnly ? { forceReadOnly: true } : {}),
        });
        if (options.signal?.aborted || this.closed) return;
        version = opened.serverVersion;
        confirmedServerVersion = opened.serverVersion;
        text = opened.text;
        baseHash = opened.baseHash;
        hasBom = opened.hasBom ?? hasBom;
        access = opened.access;
        ownerSessionId = opened.ownerSessionId;
        dirty = opened.dirty;
        managed = opened.managed ?? managed;
        managedOwner = opened.managedOwner ?? managedOwner;
        this.store.set({ lspGeneration: opened.lspGeneration });
      } catch {
        if (options.signal?.aborted || this.closed) return;
        // Fallback to HTTP read payload when WS is offline/restarting.
      }
    }
    if (options.signal?.aborted || this.closed) return;

    let readOnlyReason: CodeReadOnlyReason | undefined;
    if (managedOwner?.mode === "visual") {
      readOnlyReason = "visual-dirty";
      access = "ro";
    } else if (read.readOnly) {
      readOnlyReason = "policy";
      access = "ro";
    } else if (access === "ro") {
      readOnlyReason = "other-tab";
    }

    const savedText = !dirty
      ? text
      : !read.binary && baseHash === read.baseHash
        ? read.text
        : undefined;
    if (deferActivation) beginNavigationAndClearDiff();
    else if (shouldActivate) this.store.setActiveDiff(null);
    this.store.upsertTab(
      {
        file,
        languageId: inferLanguageId(file),
        text,
        ...(savedText !== undefined ? { savedText } : {}),
        baseHash,
        hasBom,
        version,
        ...(confirmedServerVersion !== undefined ? { confirmedServerVersion } : {}),
        savedVersion: dirty ? 0 : version,
        dirty,
        readOnly: access === "ro",
        ...(readOnlyReason !== undefined ? { readOnlyReason } : {}),
        access,
        ownerSessionId,
        managed,
        ...(managedOwner !== undefined ? { managedOwner } : {}),
      },
      shouldActivate,
    );

    if (options.switchMode !== false) this.store.setMode("code");
    if (options.line !== undefined) {
      this.store.requestReveal(file, options.line, options.column ?? 1);
    }
    if (shouldActivate && options.switchMode !== false) {
      this.store.requestFocus(file);
    }
    if (shouldRecord) {
      this.navHooks?.onCodeFileOpened(
        file,
        options.line !== undefined
          ? { line: options.line, column: options.column ?? 1 }
          : undefined,
      );
    }
  }

  private readCurrentTabDraft(file: string, fallbackText: string): string {
    if (this.loadedMonaco !== null) {
      const liveModel = this.loadedMonaco.editor.getModel(modelUriForFile(this.loadedMonaco, file));
      if (liveModel !== null && !liveModel.isDisposed()) {
        return liveModel.getValue();
      }
    }
    return this.store.tabOf(file)?.text ?? fallbackText;
  }

  private bindLiveModelDraftSync(
    file: string,
    model: MonacoApi.editor.ITextModel | null,
  ): MonacoApi.IDisposable | null {
    if (model === null || model.isDisposed()) return null;
    return model.onDidChangeContent(() => {
      if (model.isDisposed()) return;
      const nextVal = model.getValue();
      const cur = this.store.tabOf(file);
      if (cur && cur.text !== nextVal) {
        this.store.patchTab(file, {
          text: nextVal,
          version: cur.version + 1,
          dirty: true,
          supersededNotice: false,
        });
      }
    });
  }

  private forwardLiveRenameEdits(
    session: ActiveRenameForwardSession,
    changes: readonly { readonly range?: CodeSpan; readonly text: string }[],
    sourceFullText: string,
  ): void {
    const { oldFile, nextFile } = session;
    session.lastSourceText = sourceFullText;
    // Always preserve every keystroke onto `oldFile`'s own tab buffer as well so if `nextFile`
    // turns read-only or closes mid-wait, zero characters are ever lost from `oldFile`!
    const oldTab = this.store.tabOf(oldFile);
    if (oldTab) {
      this.store.patchTab(oldFile, {
        text: sourceFullText,
        version: oldTab.version + 1,
        dirty: true,
        supersededNotice: false,
      });
    }
    if (session.blockedReason !== null) return;

    const targetTab = this.store.tabOf(nextFile);
    if (!targetTab || targetTab.binary) {
      session.blockedReason = `Target tab ${nextFile} closed before migration finished; unsaved input was preserved on ${oldFile}`;
      return;
    }
    if (targetTab.readOnly || targetTab.access === "ro") {
      session.blockedReason = `Target tab ${nextFile} became read-only before migration finished; unsaved input was preserved on ${oldFile}`;
      return;
    }
    const currentTargetText = this.readCurrentTabDraft(nextFile, targetTab.text);
    const targetHasIndependentDraft =
      session.lastForwardedTargetText !== null
        ? currentTargetText !== session.lastForwardedTargetText
        : (targetTab.dirty || currentTargetText !== targetTab.text) &&
          currentTargetText !== sourceFullText;
    if (targetHasIndependentDraft) {
      session.blockedReason = `Target tab ${nextFile} has an independent unsaved draft; refused to overwrite and kept original draft on ${oldFile}`;
      return;
    }
    const allRanged = changes.length > 0 && changes.every((c) => c.range !== undefined);
    const nextTargetText = allRanged
      ? applyClientRangeChanges(targetTab.text, changes)
      : sourceFullText;
    this.applyLocalEdits(
      nextFile,
      allRanged ? changes : [{ text: nextTargetText }],
      nextTargetText,
    );
    this.emitModelTextReplaced(nextFile, nextTargetText);
    if (this.modelUpdateListeners.size === 0 && this.loadedMonaco !== null) {
      const nextModel = this.loadedMonaco.editor.getModel(
        modelUriForFile(this.loadedMonaco, nextFile),
      );
      if (nextModel && !nextModel.isDisposed() && nextModel.getValue() !== nextTargetText) {
        nextModel.setValue(nextTargetText);
      }
    }
    const verifyTarget = this.store.tabOf(nextFile);
    if (
      !verifyTarget ||
      verifyTarget.binary ||
      verifyTarget.readOnly ||
      verifyTarget.access === "ro" ||
      !verifyTarget.dirty ||
      verifyTarget.text !== nextTargetText
    ) {
      session.blockedReason = `Target tab ${nextFile} failed to receive live edits; unsaved input was preserved on ${oldFile}`;
      return;
    }
    session.lastForwardedTargetText = nextTargetText;
  }

  applyLocalEdits(
    file: string,
    changes: readonly { readonly range?: CodeSpan; readonly text: string }[],
    fullText: string,
  ): void {
    const renameSession = this.activeRenameSessions.get(file);
    if (renameSession !== undefined) {
      this.forwardLiveRenameEdits(renameSession, changes, fullText);
      return;
    }

    const tab = this.store.tabOf(file);
    if (!tab || tab.readOnly) return;
    this.lastNonRetryableVersion.delete(file);
    const prevVersion = tab.version;
    const nextVersion = prevVersion + 1;
    const dirty = isTabTextDirty(tab, fullText);
    this.store.patchTab(file, {
      text: fullText,
      version: nextVersion,
      savedVersion: dirty ? tab.savedVersion : nextVersion,
      dirty,
      supersededNotice: false,
    });
    if (this.modelUpdateListeners.size === 0 && this.loadedMonaco !== null) {
      const liveModel = this.loadedMonaco.editor.getModel(modelUriForFile(this.loadedMonaco, file));
      if (liveModel && !liveModel.isDisposed() && liveModel.getValue() !== fullText) {
        liveModel.setValue(fullText);
      }
    }
    // Never open or sync a defunct `fromPath` during rename handoff or while in `pending_migration`.
    if (tab.migration.status === "pending_migration" || this.pendingCloseReleases.has(file)) {
      return;
    }
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      void this.enqueueFileOutbound(file, async () => {
        if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
        const cur = this.store.tabOf(file);
        if (!cur || cur.readOnly || cur.conflict !== undefined) return;
        if (!dirty && !cur.dirty && cur.version === nextVersion) {
          await this.revertServerBufferToClean(file, nextVersion);
          return;
        }
        this.pendingCleanReverts.delete(file);
        let baseConfirmed = cur.confirmedServerVersion;
        if (baseConfirmed === undefined) {
          const opened = await this.sendRpc<LspOpenDocumentPayload>({
            type: "openDocument",
            file,
          });
          if (!this.store.tabOf(file) || this.pendingCloseReleases.has(file)) return;
          if (opened.access === "ro" || opened.managedOwner?.mode === "visual") {
            const reason: CodeReadOnlyReason =
              opened.managedOwner?.mode === "visual" ? "visual-dirty" : "other-tab";
            this.store.patchTab(file, {
              access: "ro",
              readOnly: true,
              readOnlyReason: reason,
              ownerSessionId: opened.ownerSessionId,
              ...(opened.managedOwner ? { managedOwner: opened.managedOwner } : {}),
            });
            return;
          }
          baseConfirmed = opened.serverVersion;
        }
        const canSendIncremental = baseConfirmed === prevVersion;
        const wireVersion = canSendIncremental
          ? nextVersion
          : Math.max(nextVersion, baseConfirmed + 1);
        const wireChanges = canSendIncremental ? changes : [{ text: fullText }];
        const res = await this.sendRpc<{
          readonly ok: boolean;
          readonly reason?: string;
          readonly serverVersion?: number;
          readonly managedOwner?: ManagedEditOwner;
        }>({
          type: "changeDocument",
          file,
          version: wireVersion,
          changes: wireChanges,
        });
        if (!res.ok) {
          await this.reconcilePreemptedChange(file, wireVersion, fullText, res.reason);
          return;
        }
        const resolvedServerVer = res.serverVersion ?? wireVersion;
        this.lastNonRetryableVersion.delete(file);
        const after = this.store.tabOf(file);
        if (after) {
          this.store.patchTab(file, {
            ...(resolvedServerVer > after.version ? { version: resolvedServerVer } : {}),
            confirmedServerVersion: resolvedServerVer,
            ...(res.managedOwner ? { managedOwner: res.managedOwner } : {}),
          });
        }
      }).catch((error: Error & { details?: Record<string, unknown> }) => {
        if (error.details?.["code"] === "MANAGED_VISUAL_DIRTY") {
          this.store.patchTab(file, {
            readOnly: true,
            readOnlyReason: "visual-dirty",
            access: "ro",
          });
          this.editor.notices.add({
            title: "Cannot edit as source",
            description: "Visual editor has unsaved changes; save before editing source",
          });
        } else {
          const cur = this.store.tabOf(file);
          if (
            cur &&
            !cur.readOnly &&
            cur.conflict === undefined &&
            this.lastNonRetryableVersion.get(file) !== cur.version
          ) {
            this.scheduleRetrySync();
          }
        }
      });
    } else {
      this.scheduleRetrySync();
    }
  }

  async saveFile(file: string): Promise<boolean> {
    const initialTab = this.store.tabOf(file);
    if (!initialTab || initialTab.readOnly || initialTab.binary || initialTab.saving) return false;
    // Never write back to a defunct `fromPath`; route saves of a pending-migration tab through explicit recovery to `toPath`!
    if (initialTab.migration.status === "pending_migration") {
      return this.retryPendingMigration(file, { save: true });
    }
    let capturedVersion = initialTab.version;
    const capturedText = initialTab.text;
    const capturedBaseHash = initialTab.baseHash;
    const capturedHasBom = Boolean(initialTab.hasBom);
    this.store.patchTab(file, { saving: true, supersededNotice: false });

    try {
      if (this.activeResync !== null) {
        await this.activeResync.catch(() => {});
        const postResyncTab = this.store.tabOf(file);
        if (postResyncTab && postResyncTab.text === capturedText) {
          capturedVersion = postResyncTab.version;
        }
      }

      // Strictly serialize behind all prior queued outbound edits on `file` AND verify the server
      // has confirmed `capturedVersion` BEFORE dispatching either `managedSave` or `/_editor/code/save`.
      const barrierOutcome = await this.enqueueFileOutbound(file, async () => {
        const cur = this.store.tabOf(file);
        if (!cur || cur.readOnly || cur.binary) {
          throw new Error(`${file} is read-only or closed and cannot be saved`);
        }
        const wsOpen = Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
        if (cur.managed || wsOpen) {
          const { confirmedVersion } = await this.ensureTabConfirmedOnServer(file, {
            version: capturedVersion,
            text: capturedText,
          });
          capturedVersion = confirmedVersion;
        }
        if (cur.managed) {
          const rpc = this.sendRpc<LspManagedSavePayload>({
            type: "managedSave",
            file,
            docVersion: capturedVersion,
            expectedDiskHash: capturedBaseHash,
          });
          return { kind: "managed" as const, rpc };
        }
        return { kind: "code" as const };
      });

      if (barrierOutcome.kind === "managed") {
        const res = await barrierOutcome.rpc;
        if (!isValidReceiptFor(res.saveReceipt, file, capturedVersion)) {
          throw new Error("Server did not return a matching save receipt; local draft preserved");
        }
        const latest = this.store.tabOf(file);
        if (!latest) return true;
        const finalText = res.normalizedText ?? res.text;
        if (res.superseded || latest.version !== capturedVersion || latest.text !== capturedText) {
          if (!res.superseded && finalText !== capturedText && latest.text !== finalText) {
            const nextVer = Math.max(latest.version, res.serverVersion);
            this.lastNonRetryableVersion.set(file, nextVer);
            this.store.patchTab(file, {
              saving: false,
              savedText: finalText,
              ...(res.hasBom !== undefined ? { hasBom: res.hasBom } : {}),
              version: nextVer,
              confirmedServerVersion: res.serverVersion,
              savedVersion: 0,
              dirty: true,
              conflict: { diskText: finalText, baseHash: res.baseHash },
              ...(res.managedOwner ? { managedOwner: res.managedOwner } : {}),
            });
            return true;
          }
          const bumpedVer =
            latest.text !== finalText
              ? Math.max(latest.version, res.serverVersion + 1)
              : Math.max(latest.version, res.serverVersion);
          this.store.patchTab(file, {
            saving: false,
            savedText: finalText,
            baseHash: res.baseHash,
            ...(res.hasBom !== undefined ? { hasBom: res.hasBom } : {}),
            version: bumpedVer,
            confirmedServerVersion: res.serverVersion,
            savedVersion: 0,
            dirty: true,
            supersededNotice: true,
            ...(res.managedOwner ? { managedOwner: res.managedOwner } : {}),
          });
          return true;
        }
        this.lastNonRetryableVersion.delete(file);
        this.store.patchTab(file, {
          saving: false,
          text: finalText,
          savedText: finalText,
          baseHash: res.baseHash,
          ...(res.hasBom !== undefined ? { hasBom: res.hasBom } : {}),
          version: res.serverVersion,
          confirmedServerVersion: res.serverVersion,
          savedVersion: res.serverVersion,
          dirty: false,
          conflict: undefined,
          supersededNotice: false,
          ...(res.managedOwner ? { managedOwner: res.managedOwner } : {}),
        });
        if (finalText !== latest.text) {
          this.emitModelTextReplaced(file, finalText);
        }
        return true;
      }

      const wsOpen = Boolean(this.socket && this.socket.readyState === WebSocket.OPEN);
      const sockAuth = this.activeSocketAuth;
      const hasSessionProof = wsOpen && sockAuth !== null;
      const response = await fetch(`${this.options?.baseOrigin ?? ""}/_editor/code/save`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.token}`,
          "Content-Type": "application/json",
          ...(this.options?.baseOrigin ? { Origin: this.options.baseOrigin } : {}),
          ...(hasSessionProof
            ? { [LSP_SESSION_HEADER]: `${sockAuth.sessionId}:${sockAuth.secret}` }
            : {}),
        },
        body: JSON.stringify({
          file,
          text: capturedText,
          baseHash: capturedBaseHash,
          hasBom: capturedHasBom,
        }),
      });
      if (response.status === 409) {
        const conflict = (await response.json()) as {
          readonly conflict?: boolean;
          readonly error?: string;
          readonly diskText?: string | null;
          readonly baseHash?: string | null;
          readonly hasBom?: boolean;
        };
        if (conflict.conflict === false) {
          throw new Error(conflict.error ?? "Current session is not permitted to save this file");
        }
        this.store.patchTab(file, {
          saving: false,
          savedText: undefined,
          ...(conflict.hasBom !== undefined ? { hasBom: conflict.hasBom } : {}),
          conflict: {
            diskText: conflict.diskText ?? null,
            baseHash: conflict.baseHash ?? null,
          },
        });
        return false;
      }
      if (!response.ok) {
        throw new Error(await response.text());
      }
      const saved = (await response.json()) as {
        readonly baseHash: string;
        readonly hasBom?: boolean;
        readonly saveReceipt?: SaveReceipt;
      };
      if (hasSessionProof && !isValidReceiptFor(saved.saveReceipt, file)) {
        throw new Error("Server did not return a matching save receipt; local draft preserved");
      }

      let serverSuperseded = false;
      let serverVersionAfterSave: number | undefined;
      if (wsOpen && saved.saveReceipt) {
        const marked = await this.sendRpc<{
          readonly superseded: boolean;
          readonly serverVersion: number;
          readonly saveReceipt?: SaveReceipt;
        }>({
          type: "markSaved",
          file,
          receipt: saved.saveReceipt.receipt,
        });
        serverSuperseded = marked.superseded;
        serverVersionAfterSave = marked.serverVersion;
      }

      const latest = this.store.tabOf(file);
      if (!latest) return true;
      if (serverSuperseded || latest.version !== capturedVersion || latest.text !== capturedText) {
        this.store.patchTab(file, {
          saving: false,
          savedText: capturedText,
          baseHash: saved.baseHash,
          ...(saved.hasBom !== undefined ? { hasBom: saved.hasBom } : {}),
          savedVersion: 0,
          dirty: true,
          supersededNotice: true,
          conflict: undefined,
        });
      } else {
        const resolvedVer = serverVersionAfterSave ?? capturedVersion;
        this.store.patchTab(file, {
          saving: false,
          savedText: capturedText,
          baseHash: saved.baseHash,
          ...(saved.hasBom !== undefined ? { hasBom: saved.hasBom } : {}),
          version: resolvedVer,
          confirmedServerVersion: resolvedVer,
          savedVersion: resolvedVer,
          dirty: false,
          conflict: undefined,
          supersededNotice: false,
        });
      }
      return true;
    } catch (error) {
      this.store.patchTab(file, { saving: false });
      const details = (error as { details?: Record<string, unknown> })?.details;
      if (details?.["conflict"] || details?.["code"] === "CONFLICT") {
        if (!details?.["conflict"] && this.socket && this.socket.readyState === WebSocket.OPEN) {
          const cur = this.store.tabOf(file);
          if (cur) {
            await this.reconcilePreemptedChange(file, cur.version, cur.text).catch(() => {});
          }
          return false;
        }
        const cur = this.store.tabOf(file);
        if (cur) {
          this.lastNonRetryableVersion.set(file, cur.version);
        }
        this.store.patchTab(file, {
          savedText: undefined,
          conflict: {
            diskText: (details["diskText"] as string | null) ?? null,
            baseHash: (details["baseHash"] as string | null) ?? null,
          },
        });
        return false;
      }
      this.editor.notices.add({
        title: "Save failed",
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  async keepLocalConflict(file: string): Promise<void> {
    const tab = this.store.tabOf(file);
    if (!tab?.conflict) return;
    const nextVer = Math.max(tab.version, tab.confirmedServerVersion ?? 0) + 1;
    this.lastNonRetryableVersion.delete(file);
    this.store.patchTab(file, {
      version: nextVer,
      savedText: undefined,
      baseHash: tab.conflict.baseHash ?? tab.baseHash,
      conflict: undefined,
    });
    await this.saveFile(file);
  }

  async loadDiskConflict(
    file: string,
    options?: { readonly notifyOnError?: boolean },
  ): Promise<LoadDiskConflictResult> {
    const initial = this.store.tabOf(file);
    if (!initial?.conflict) return { status: "noop" };
    const capturedOpenEpoch = initial.openEpoch;
    const capturedVersion = initial.version;
    const capturedText = initial.text;
    const capturedConflict = initial.conflict;
    const capturedConflictGen = this.conflictGenByFile.get(file) ?? 0;
    const notifyOnError = options?.notifyOnError ?? true;

    const fail = (error: string): LoadDiskConflictResult => {
      if (notifyOnError) {
        this.editor.notices.add({
          title: `Failed to load ${file} from disk`,
          description: error,
        });
      }
      return { status: "failed", error };
    };

    const stale = (error: string): LoadDiskConflictResult => {
      if (notifyOnError) {
        this.editor.notices.add({
          title: `Disk conflict updated for ${file}`,
          description: error,
        });
      }
      return { status: "stale", error };
    };

    const hasConflictChanged = (latest: CodeTab): boolean =>
      latest.conflict !== capturedConflict ||
      (this.conflictGenByFile.get(file) ?? 0) !== capturedConflictGen ||
      latest.conflict.diskText !== capturedConflict.diskText ||
      latest.conflict.baseHash !== capturedConflict.baseHash;

    const isStaleBuffer = (latest: CodeTab): boolean =>
      latest.version !== capturedVersion ||
      latest.text !== capturedText ||
      this.readCurrentTabDraft(file, latest.text) !== capturedText;

    this.lastNonRetryableVersion.delete(file);
    if (this.socket && this.socket.readyState === WebSocket.OPEN && !initial.readOnly) {
      try {
        const reverted = await this.sendRpc<{
          readonly ok: boolean;
          readonly serverVersion: number;
          readonly text: string;
          readonly baseHash: string;
          readonly hasBom?: boolean;
        }>({ type: "revertDocument", file });
        const latest = this.store.tabOf(file);
        if (!latest || latest.openEpoch !== capturedOpenEpoch || !latest.conflict) {
          return { status: "noop" };
        }
        if (!reverted.ok) {
          return fail(`Server rejected loading the disk version of ${file}.`);
        }
        if (hasConflictChanged(latest)) {
          return stale(
            "A newer disk change arrived while loading from disk; retry to load the latest disk version.",
          );
        }
        if (isStaleBuffer(latest)) {
          this.conflictGenByFile.set(file, (this.conflictGenByFile.get(file) ?? 0) + 1);
          this.store.patchTab(file, {
            savedText: undefined,
            confirmedServerVersion: reverted.serverVersion,
            conflict: { diskText: reverted.text, baseHash: reverted.baseHash },
          });
          return stale(
            "File changed while loading from disk; review your edits and retry revert if needed.",
          );
        }
        this.conflictGenByFile.set(file, (this.conflictGenByFile.get(file) ?? 0) + 1);
        this.store.patchTab(file, {
          text: reverted.text,
          savedText: reverted.text,
          baseHash: reverted.baseHash,
          ...(reverted.hasBom !== undefined ? { hasBom: reverted.hasBom } : {}),
          version: reverted.serverVersion,
          confirmedServerVersion: reverted.serverVersion,
          savedVersion: reverted.serverVersion,
          dirty: false,
          conflict: undefined,
          supersededNotice: false,
        });
        this.emitModelTextReplaced(file, reverted.text, { preserveUndo: true });
        return { status: "applied" };
      } catch (error) {
        const latest = this.store.tabOf(file);
        if (!latest || latest.openEpoch !== capturedOpenEpoch || !latest.conflict) {
          return { status: "noop" };
        }
        return fail(error instanceof Error ? error.message : String(error));
      }
    }

    const latest = this.store.tabOf(file);
    if (!latest || latest.openEpoch !== capturedOpenEpoch || !latest.conflict) {
      return { status: "noop" };
    }
    if (hasConflictChanged(latest)) {
      return stale(
        "A newer disk change arrived while loading from disk; retry to load the latest disk version.",
      );
    }
    if (isStaleBuffer(latest)) {
      return stale(
        "File changed while loading from disk; review your edits and retry revert if needed.",
      );
    }
    const diskText = latest.conflict.diskText;
    const baseHash = latest.conflict.baseHash;
    if (diskText === null || baseHash === null) {
      return fail(`Cannot load ${file} from disk offline because no disk snapshot is available.`);
    }
    this.conflictGenByFile.set(file, (this.conflictGenByFile.get(file) ?? 0) + 1);
    const nextVersion = Math.max(latest.version, latest.confirmedServerVersion ?? 0) + 1;
    this.store.patchTab(file, {
      text: diskText,
      savedText: diskText,
      baseHash,
      version: nextVersion,
      confirmedServerVersion: undefined,
      savedVersion: nextVersion,
      dirty: false,
      conflict: undefined,
      supersededNotice: false,
    });
    this.emitModelTextReplaced(file, diskText, { preserveUndo: true });
    return { status: "applied" };
  }

  async takeOverFile(file: string): Promise<void> {
    try {
      const res = await this.sendRpc<{
        readonly ok: boolean;
        readonly serverVersion?: number;
        readonly text?: string;
        readonly baseHash?: string;
        readonly hasBom?: boolean;
        readonly dirty?: boolean;
      }>({ type: "takeOver", file });
      if (!res.ok) return;
      this.lastNonRetryableVersion.delete(file);
      const tab = this.store.tabOf(file);
      if (tab?.dirty) {
        const replayVer = Math.max(tab.version, res.serverVersion ?? tab.version) + 1;
        const changed = await this.sendRpc<{
          readonly ok: boolean;
          readonly serverVersion?: number;
          readonly managedOwner?: ManagedEditOwner;
        }>({
          type: "changeDocument",
          file,
          version: replayVer,
          changes: [{ text: tab.text }],
        });
        const resolvedVer = changed.serverVersion ?? replayVer;
        this.store.patchTab(file, {
          access: "rw",
          readOnly: false,
          readOnlyReason: undefined,
          ownerSessionId: this.store.state.sessionId,
          version: resolvedVer,
          confirmedServerVersion: resolvedVer,
          savedVersion: 0,
          savedText:
            res.baseHash === undefined || res.baseHash === tab.baseHash ? tab.savedText : undefined,
          dirty: true,
          ...(res.baseHash !== undefined ? { baseHash: res.baseHash } : {}),
          ...(res.hasBom !== undefined ? { hasBom: res.hasBom } : {}),
          ...(changed.managedOwner ? { managedOwner: changed.managedOwner } : {}),
        });
        return;
      }
      const cleanTakenText = res.text;
      const takenSavedText =
        res.dirty === true
          ? res.baseHash === undefined || res.baseHash === tab?.baseHash
            ? tab?.savedText
            : undefined
          : (cleanTakenText ?? tab?.savedText);
      this.store.patchTab(file, {
        access: "rw",
        readOnly: false,
        readOnlyReason: undefined,
        ownerSessionId: this.store.state.sessionId,
        savedText: takenSavedText,
        ...(res.serverVersion !== undefined
          ? {
              version: res.serverVersion,
              confirmedServerVersion: res.serverVersion,
              savedVersion: res.dirty ? 0 : res.serverVersion,
            }
          : {}),
        ...(cleanTakenText !== undefined ? { text: cleanTakenText } : {}),
        ...(res.baseHash !== undefined ? { baseHash: res.baseHash } : {}),
        ...(res.hasBom !== undefined ? { hasBom: res.hasBom } : {}),
        ...(res.dirty !== undefined ? { dirty: res.dirty } : {}),
      });
      if (cleanTakenText !== undefined && tab && cleanTakenText !== tab.text) {
        this.emitModelTextReplaced(file, cleanTakenText);
      }
    } catch (error) {
      this.editor.notices.add({
        title: "Failed to take over editing",
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async handoffFile(file: string): Promise<void> {
    const tab = this.store.tabOf(file);
    if (!tab || !tab.managed) return;
    if (tab.dirty) {
      this.editor.notices.add({
        title: "Save current changes first",
        description: `${file} has unsaved source edits`,
      });
      return;
    }
    try {
      const res = await this.sendRpc<{ readonly owner: ManagedEditOwner }>({
        type: "handoff",
        file,
      });
      this.store.patchTab(file, { managedOwner: res.owner });
    } catch (error) {
      const errCode = (error as { details?: Record<string, unknown> })?.details?.["code"];
      const latest = this.store.tabOf(file);
      if (
        errCode === "UNSAVED_FILE" &&
        latest &&
        !latest.dirty &&
        latest.conflict === undefined &&
        latest.migration.status === "none"
      ) {
        try {
          const reverted = await this.sendRpc<{
            readonly ok: boolean;
            readonly serverVersion: number;
            readonly text: string;
            readonly baseHash: string;
            readonly hasBom?: boolean;
          }>({ type: "revertDocument", file });
          if (reverted.ok && !this.store.tabOf(file)?.dirty) {
            this.store.patchTab(file, {
              text: reverted.text,
              savedText: reverted.text,
              baseHash: reverted.baseHash,
              ...(reverted.hasBom !== undefined ? { hasBom: reverted.hasBom } : {}),
              version: reverted.serverVersion,
              confirmedServerVersion: reverted.serverVersion,
              savedVersion: reverted.serverVersion,
              dirty: false,
              conflict: undefined,
            });
            if (reverted.text !== latest.text) {
              this.emitModelTextReplaced(file, reverted.text);
            }
            const retried = await this.sendRpc<{ readonly owner: ManagedEditOwner }>({
              type: "handoff",
              file,
            });
            this.store.patchTab(file, { managedOwner: retried.owner });
            return;
          }
        } catch (retryError) {
          this.editor.notices.add({
            title: "Failed to hand off edit ownership",
            description: retryError instanceof Error ? retryError.message : String(retryError),
          });
          return;
        }
      }
      this.editor.notices.add({
        title: "Failed to hand off edit ownership",
        description: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async handoffCleanManagedTabs(): Promise<void> {
    if (!this.socket || this.socket.readyState !== WebSocket.OPEN) return;
    for (const tab of this.store.state.tabs) {
      if (tab.managed && !tab.dirty && tab.managedOwner?.mode === "source") {
        await this.handoffFile(tab.file);
      }
    }
  }

  async closeTab(file: string, options?: { readonly force?: boolean }): Promise<boolean> {
    const tab = this.store.tabOf(file);
    if (!tab) {
      if (this.pendingCloseReleases.has(file)) {
        await this.flushPendingCloseReleases();
      }
      return true;
    }
    if (tab.dirty && !options?.force) {
      const confirmed = await this.confirmDiscardTab(file);
      if (!confirmed) return false;
    }
    const wasPendingMigration = tab.migration.status === "pending_migration";
    this.pendingCleanReverts.delete(file);
    this.store.removeTab(file);
    this.disposeModelForFile(file);
    if (!wasPendingMigration || this.pendingCloseReleases.has(file)) {
      this.pendingCloseReleases.set(file, { phase: "pending_release", retries: 0 });
      await this.flushPendingCloseReleases();
    }
    return true;
  }

  async createEntry(path: string, kind: "file" | "dir", content?: string): Promise<void> {
    await this.editor.service.post("/_editor/code/create", {
      path,
      kind,
      ...(content !== undefined ? { content } : {}),
    });
    await this.refreshTree();
    if (kind === "file") {
      await this.openFile(path);
    }
  }

  private transferDraftToRenamedTab(
    oldFile: string,
    nextFile: string,
    draftText: string,
    options?: { readonly expectedTargetDraftText?: string | null },
  ): DraftTransferOutcome {
    const targetTab = this.store.tabOf(nextFile);
    if (!targetTab || targetTab.binary) {
      return {
        status: "failed",
        reason: `Target tab ${nextFile} could not be opened as editable text; unsaved draft was preserved on ${oldFile}`,
      };
    }
    if (targetTab.readOnly || targetTab.access === "ro") {
      return {
        status: "blocked_readonly",
        reason: `Target tab ${nextFile} is read-only; unsaved draft was preserved on ${oldFile}`,
      };
    }
    const currentTargetText = this.readCurrentTabDraft(nextFile, targetTab.text);
    const hasTargetUnsavedEdits = targetTab.dirty || currentTargetText !== targetTab.text;
    const matchesExpectedForwardedDraft =
      options?.expectedTargetDraftText !== undefined &&
      options.expectedTargetDraftText !== null &&
      currentTargetText === options.expectedTargetDraftText;
    if (
      hasTargetUnsavedEdits &&
      currentTargetText !== draftText &&
      !matchesExpectedForwardedDraft
    ) {
      return {
        status: "target_dirty_conflict",
        reason: `Target tab ${nextFile} has an independent unsaved draft; refused to overwrite and kept original draft on ${oldFile}`,
      };
    }
    this.applyLocalEdits(nextFile, [{ text: draftText }], draftText);
    this.emitModelTextReplaced(nextFile, draftText);
    const updatedTarget = this.store.tabOf(nextFile);
    if (!updatedTarget || !updatedTarget.dirty || updatedTarget.text !== draftText) {
      return {
        status: "failed",
        reason: `Failed to write draft to target tab ${nextFile}; preserved on ${oldFile}`,
      };
    }
    return { status: "transferred" };
  }

  private enterPendingMigrationTab(
    initialOldTab: CodeTab,
    fromPath: string,
    toPath: string,
    draftText: string,
    reason: string,
    liveOldModel: MonacoApi.editor.ITextModel | null,
    forwardedTargetText?: string,
  ): void {
    const freshestDraft = this.readCurrentTabDraft(fromPath, draftText);
    const migration = {
      status: "pending_migration" as const,
      fromPath,
      toPath,
      reason,
      ...(forwardedTargetText !== undefined ? { forwardedTargetText } : {}),
    };
    const curOld = this.store.tabOf(fromPath);
    if (curOld) {
      this.store.patchTab(fromPath, {
        text: freshestDraft,
        savedText: undefined,
        version: curOld.version + 1,
        savedVersion: 0,
        confirmedServerVersion: undefined,
        dirty: true,
        readOnly: false,
        readOnlyReason: undefined,
        access: "rw",
        ownerSessionId: "",
        conflict: undefined,
        migration,
      });
    } else {
      this.store.upsertTab(
        {
          ...initialOldTab,
          text: freshestDraft,
          savedText: undefined,
          version: initialOldTab.version + 1,
          savedVersion: 0,
          confirmedServerVersion: undefined,
          dirty: true,
          readOnly: false,
          readOnlyReason: undefined,
          access: "rw",
          ownerSessionId: "",
          conflict: undefined,
          migration,
        },
        true,
      );
    }
    if (liveOldModel !== null && !liveOldModel.isDisposed()) {
      if (liveOldModel.getValue() !== freshestDraft) {
        liveOldModel.setValue(freshestDraft);
      }
    }
    this.emitModelTextReplaced(fromPath, freshestDraft);
    this.editor.notices.add({
      title: "Draft not migrated; awaiting recovery to new path",
      description: reason,
    });
  }

  /**
   * Explicitly retries migrating a `pending_migration` draft from `fromPath` into `toPath`,
   * optionally taking over `toPath` if another tab holds it and/or saving `toPath` to disk.
   */
  async retryPendingMigration(
    fileOrTarget: string,
    options?: { readonly takeOverTarget?: boolean; readonly save?: boolean },
  ): Promise<boolean> {
    const sourceTab =
      this.store.tabOf(fileOrTarget) ??
      this.store.state.tabs.find(
        (t) => t.migration.status === "pending_migration" && t.migration.toPath === fileOrTarget,
      );
    if (!sourceTab || sourceTab.migration.status !== "pending_migration") {
      return false;
    }
    const { fromPath, toPath, forwardedTargetText: priorForwardedText } = sourceTab.migration;
    const liveOldModel =
      this.loadedMonaco?.editor.getModel(modelUriForFile(this.loadedMonaco, fromPath)) ?? null;
    const preOpenDraft = this.readCurrentTabDraft(fromPath, sourceTab.text);
    const openWaitSub = this.bindLiveModelDraftSync(fromPath, liveOldModel);

    try {
      await this.openFile(toPath, { switchMode: false, activate: false });
    } catch (err) {
      openWaitSub?.dispose();
      const latestOnOpenErr = this.readCurrentTabDraft(fromPath, preOpenDraft);
      const curFrom = this.store.tabOf(fromPath);
      const reason = `Could not open target path ${toPath} (${err instanceof Error ? err.message : String(err)}); draft remains pending migration`;
      this.store.patchTab(fromPath, {
        text: latestOnOpenErr,
        ...(curFrom && curFrom.text !== latestOnOpenErr ? { version: curFrom.version + 1 } : {}),
        dirty: true,
        migration: {
          status: "pending_migration",
          fromPath,
          toPath,
          reason,
          ...(priorForwardedText !== undefined ? { forwardedTargetText: priorForwardedText } : {}),
        },
      });
      this.editor.notices.add({ title: "Draft migration incomplete", description: reason });
      return false;
    }
    openWaitSub?.dispose();

    const targetBeforeTakeOver = this.store.tabOf(toPath);
    const draftBeforeTakeOver = this.readCurrentTabDraft(fromPath, preOpenDraft);
    const targetTextBeforeTakeOver = targetBeforeTakeOver
      ? this.readCurrentTabDraft(toPath, targetBeforeTakeOver.text)
      : "";
    const targetAlreadyHasIndependentDraft =
      targetBeforeTakeOver !== undefined &&
      (targetBeforeTakeOver.dirty || targetTextBeforeTakeOver !== targetBeforeTakeOver.text) &&
      targetTextBeforeTakeOver !== draftBeforeTakeOver &&
      (priorForwardedText === undefined || targetTextBeforeTakeOver !== priorForwardedText);

    if (
      !targetAlreadyHasIndependentDraft &&
      options?.takeOverTarget &&
      targetBeforeTakeOver?.readOnlyReason === "other-tab"
    ) {
      const takeOverWaitSub = this.bindLiveModelDraftSync(fromPath, liveOldModel);
      try {
        await this.takeOverFile(toPath);
      } finally {
        takeOverWaitSub?.dispose();
      }
    }

    const latestDraft = this.readCurrentTabDraft(fromPath, draftBeforeTakeOver);
    const outcome = this.transferDraftToRenamedTab(fromPath, toPath, latestDraft, {
      expectedTargetDraftText: priorForwardedText ?? null,
    });
    const verifiedTarget = this.store.tabOf(toPath);
    if (
      outcome.status !== "transferred" ||
      !verifiedTarget ||
      verifiedTarget.binary ||
      verifiedTarget.readOnly ||
      verifiedTarget.access === "ro" ||
      !verifiedTarget.dirty ||
      verifiedTarget.text !== latestDraft
    ) {
      const latestOnFail = this.readCurrentTabDraft(fromPath, latestDraft);
      const curFrom = this.store.tabOf(fromPath);
      const reason =
        outcome.status !== "transferred"
          ? outcome.reason
          : `Target path ${toPath} is currently not writable; draft remains pending migration`;
      const keepForwarded =
        outcome.status === "target_dirty_conflict" ? undefined : priorForwardedText;
      this.store.patchTab(fromPath, {
        text: latestOnFail,
        ...(curFrom && curFrom.text !== latestOnFail ? { version: curFrom.version + 1 } : {}),
        dirty: true,
        migration: {
          status: "pending_migration",
          fromPath,
          toPath,
          reason,
          ...(keepForwarded !== undefined ? { forwardedTargetText: keepForwarded } : {}),
        },
      });
      this.editor.notices.add({ title: "Draft migration incomplete", description: reason });
      return false;
    }

    // Ensure `toPath` clears any stale migration marker, switch active tab, and retire `fromPath`.
    this.store.patchTab(toPath, { migration: NO_TAB_MIGRATION });
    const wasActive = this.store.state.activeFile === fromPath;
    if (wasActive) {
      this.store.setActiveFile(toPath);
    }
    this.store.removeTab(fromPath);
    this.disposeModelForFile(fromPath);

    if (options?.save) {
      return this.saveFile(toPath);
    }
    if (this.socket && this.socket.readyState === WebSocket.OPEN) {
      await this.enqueueFileOutbound(toPath, () => this.ensureTabConfirmedOnServer(toPath)).catch(
        () => {
          this.scheduleRetrySync();
        },
      );
    }
    return true;
  }

  async renameEntry(from: string, to: string): Promise<void> {
    const preRenameSnapshots = new Map<
      string,
      { readonly version: number; readonly text: string; readonly dirty: boolean }
    >();
    const initialAffected = this.store.state.tabs.filter(
      (tab) => tab.file === from || tab.file.startsWith(`${from}/`),
    );
    for (const tab of initialAffected) {
      if (!tab.dirty) {
        await this.outboundQueueByFile.get(tab.file)?.catch(() => {});
      }
      const latestTab = this.store.tabOf(tab.file);
      if (!latestTab) continue;
      const liveModelText = this.loadedMonaco?.editor
        .getModel(modelUriForFile(this.loadedMonaco, latestTab.file))
        ?.getValue();
      preRenameSnapshots.set(latestTab.file, {
        version: latestTab.version,
        text: liveModelText ?? latestTab.text,
        dirty: latestTab.dirty,
      });
      // Release clean source locks without closing tabs or touching dirty drafts so a failed rename
      // NEVER discards open tabs or unsaved in-memory edits.
      if (latestTab.managed && !latestTab.dirty && latestTab.managedOwner?.mode === "source") {
        await this.handoffFile(latestTab.file);
      }
    }

    await this.editor.service.post("/_editor/code/rename", { from, to });
    await this.refreshTree();

    // Re-read live tabs AFTER the async rename & tree refresh, keeping each old tab + Monaco model
    // mounted while opening `nextFile` and ONLY closing `oldFile` AFTER proving any unsaved/in-flight
    // draft was actually transferred into a writable `nextFile` tab!
    const currentAffected = this.store.state.tabs.filter(
      (t) => t.file === from || t.file.startsWith(`${from}/`),
    );
    const activeBeforeSwap = this.store.state.activeFile;
    const preservedOldTabs = new Set<string>();

    for (const initialOldTab of currentAffected) {
      const oldFile = initialOldTab.file;
      const nextFile = oldFile === from ? to : `${to}${oldFile.slice(from.length)}`;

      let openError: string | null = null;
      try {
        await this.openFile(nextFile, { switchMode: false, activate: false });
      } catch (err) {
        openError = err instanceof Error ? err.message : String(err);
      }

      const latestOldTab = this.store.tabOf(oldFile);
      const liveOldModel =
        this.loadedMonaco?.editor.getModel(modelUriForFile(this.loadedMonaco, oldFile)) ?? null;
      const latestText = this.readCurrentTabDraft(
        oldFile,
        latestOldTab?.text ?? initialOldTab.text,
      );
      const pre = preRenameSnapshots.get(oldFile);
      const hasInFlightOrDirtyEdit =
        Boolean(latestOldTab?.dirty) ||
        pre === undefined ||
        (latestOldTab !== undefined && latestOldTab.version > pre.version) ||
        latestText !== pre.text;

      if (hasInFlightOrDirtyEdit) {
        const outcome: DraftTransferOutcome =
          openError !== null
            ? {
                status: "failed",
                reason: `Could not open renamed file ${nextFile} (${openError}); unsaved draft was preserved on ${oldFile}`,
              }
            : this.transferDraftToRenamedTab(oldFile, nextFile, latestText);
        if (outcome.status !== "transferred") {
          preservedOldTabs.add(oldFile);
          this.pendingCloseReleases.set(oldFile, { phase: "pending_release", retries: 0 });
          const flushSub = this.bindLiveModelDraftSync(oldFile, liveOldModel);
          try {
            await this.flushPendingCloseReleases();
          } finally {
            flushSub?.dispose();
          }
          const postFlushDraft = this.readCurrentTabDraft(oldFile, latestText);
          this.enterPendingMigrationTab(
            initialOldTab,
            oldFile,
            nextFile,
            postFlushDraft,
            outcome.reason,
            liveOldModel,
          );
          continue;
        }
      } else if (openError !== null) {
        preservedOldTabs.add(oldFile);
        this.pendingCloseReleases.set(oldFile, { phase: "pending_release", retries: 0 });
        const flushSub = this.bindLiveModelDraftSync(oldFile, liveOldModel);
        try {
          await this.flushPendingCloseReleases();
        } finally {
          flushSub?.dispose();
        }
        const postFlushDraft = this.readCurrentTabDraft(oldFile, latestText);
        this.enterPendingMigrationTab(
          initialOldTab,
          oldFile,
          nextFile,
          postFlushDraft,
          openError,
          liveOldModel,
        );
        continue;
      }

      // Forward any incremental keystrokes typed on `oldFile` (either via Monaco model or
      // `applyLocalEdits(oldFile, ...)`) throughout the `closeDocument(oldFile)` RPC wait window,
      // and ONLY retire `oldFile` AFTER verifying `nextFile` is still open, writable, and holds
      // 100% of typed characters up to the completion moment!
      const renameSession: ActiveRenameForwardSession = {
        oldFile,
        nextFile,
        lastSourceText: latestText,
        lastForwardedTargetText: hasInFlightOrDirtyEdit ? latestText : null,
        blockedReason: null,
      };
      this.activeRenameSessions.set(oldFile, renameSession);
      const modelSub = liveOldModel?.onDidChangeContent((event) => {
        if (liveOldModel.isDisposed()) return;
        const currentModelVal = liveOldModel.getValue();
        if (renameSession.lastSourceText === currentModelVal) return;
        const spans = event.changes.map((c) => ({
          range: {
            startLine: c.range.startLineNumber,
            startColumn: c.range.startColumn,
            endLine: c.range.endLineNumber,
            endColumn: c.range.endColumn,
          },
          text: c.text,
        }));
        this.forwardLiveRenameEdits(renameSession, spans, currentModelVal);
      });

      this.pendingCloseReleases.set(oldFile, { phase: "pending_release", retries: 0 });
      try {
        await this.flushPendingCloseReleases();
      } finally {
        modelSub?.dispose();
        this.activeRenameSessions.delete(oldFile);
      }

      const finalSourceText = this.readCurrentTabDraft(oldFile, renameSession.lastSourceText);
      const hadAnyUnsavedEdit =
        hasInFlightOrDirtyEdit ||
        Boolean(this.store.tabOf(oldFile)?.dirty) ||
        finalSourceText !== (pre?.text ?? initialOldTab.text);

      let finalFailureReason: string | null = renameSession.blockedReason;
      let hitDirtyTargetConflict = false;
      const targetAtCompletion = this.store.tabOf(nextFile);
      if (!targetAtCompletion || targetAtCompletion.binary) {
        finalFailureReason =
          finalFailureReason ??
          `Target tab ${nextFile} closed before migration finished; preserved on ${oldFile}`;
      } else if (
        hadAnyUnsavedEdit &&
        (targetAtCompletion.readOnly || targetAtCompletion.access === "ro")
      ) {
        finalFailureReason =
          finalFailureReason ??
          `Target tab ${nextFile} became read-only before migration finished; unsaved draft was preserved on ${oldFile}`;
      } else if (
        finalFailureReason === null &&
        hadAnyUnsavedEdit &&
        (!targetAtCompletion.dirty || targetAtCompletion.text !== finalSourceText)
      ) {
        const finalOutcome = this.transferDraftToRenamedTab(oldFile, nextFile, finalSourceText, {
          expectedTargetDraftText: renameSession.lastForwardedTargetText,
        });
        if (finalOutcome.status !== "transferred") {
          hitDirtyTargetConflict = finalOutcome.status === "target_dirty_conflict";
          finalFailureReason = finalOutcome.reason;
        }
      }

      if (finalFailureReason === null && hadAnyUnsavedEdit) {
        const verifiedTarget = this.store.tabOf(nextFile);
        if (
          !verifiedTarget ||
          verifiedTarget.binary ||
          verifiedTarget.readOnly ||
          verifiedTarget.access === "ro" ||
          !verifiedTarget.dirty ||
          verifiedTarget.text !== finalSourceText
        ) {
          finalFailureReason = `Target tab ${nextFile} failed final draft verification; preserved on ${oldFile}`;
        }
      }

      if (finalFailureReason !== null) {
        // Target became read-only, closed, or held an independent dirty draft before final migration
        // completed — transition `oldFile` into explicit `pending_migration` (`{ fromPath, toPath, reason }`)
        // while keeping any unfinished server `closeDocument(oldFile)` release queued!
        preservedOldTabs.add(oldFile);
        this.enterPendingMigrationTab(
          initialOldTab,
          oldFile,
          nextFile,
          finalSourceText,
          finalFailureReason,
          liveOldModel,
          hitDirtyTargetConflict ? undefined : (renameSession.lastForwardedTargetText ?? undefined),
        );
        continue;
      }

      if (this.store.state.activeFile === oldFile && this.store.tabOf(nextFile)) {
        this.store.setActiveFile(nextFile);
      }
      this.store.removeTab(oldFile);
      this.disposeModelForFile(oldFile);

      const postTarget = this.store.tabOf(nextFile);
      if (
        postTarget?.dirty &&
        postTarget.conflict === undefined &&
        postTarget.confirmedServerVersion !== postTarget.version &&
        this.lastNonRetryableVersion.get(nextFile) !== postTarget.version
      ) {
        this.scheduleRetrySync();
      }
    }

    if (activeBeforeSwap !== null) {
      if (preservedOldTabs.has(activeBeforeSwap)) {
        this.store.setActiveFile(activeBeforeSwap);
      } else {
        const nextActive =
          activeBeforeSwap === from
            ? to
            : activeBeforeSwap.startsWith(`${from}/`)
              ? `${to}${activeBeforeSwap.slice(from.length)}`
              : activeBeforeSwap;
        if (this.store.tabOf(nextActive)) {
          this.store.setActiveFile(nextActive);
        }
      }
    }
    this.navHooks?.onPathsRenamed(from, to);
  }

  async deleteEntry(path: string): Promise<void> {
    const affectedTabs = this.store.state.tabs.filter(
      (t) => t.file === path || t.file.startsWith(`${path}/`),
    );
    const dirtyAffected = affectedTabs.find((t) => t.dirty);
    if (dirtyAffected) {
      throw new Error(`${dirtyAffected.file} has unsaved changes; save or close before deleting`);
    }
    for (const tab of affectedTabs) {
      if (!tab.dirty) {
        await this.outboundQueueByFile.get(tab.file)?.catch(() => {});
      }
      if (tab.managed && !tab.dirty && tab.managedOwner?.mode === "source") {
        await this.handoffFile(tab.file);
      }
    }
    await this.editor.service.post("/_editor/code/delete", { path });
    for (const tab of affectedTabs) {
      await this.closeTab(tab.file, { force: true });
    }
    await this.refreshTree();
    this.navHooks?.onPathsDeleted(path);
  }

  /** Registers all Phase 2 Monaco language providers and diagnostic marker synchronization. */
  attachMonaco(monaco: LoadedMonaco): void {
    this.loadedMonaco = monaco;
    this.syncMarkers();
    if (!this.diagUnsub) {
      this.diagUnsub = codeDiagnostics.subscribe(() => this.syncMarkers());
    }
    if (this.providersRegistered) return;
    this.providersRegistered = true;

    this.providerDisposables.push(
      registerEngineLinks(monaco, this.editor, this.store, () => this.handoffCleanManagedTabs()),
    );

    const langs = ["typescript", "javascript", "json", "csv", "plaintext"];

    const currentContextFor = (model: MonacoApi.editor.ITextModel) => {
      const file = fileFromModelUri(model.uri);
      const tab = this.store.tabOf(file);
      return {
        file,
        docVersion: tab?.version ?? 1,
        lspGeneration: this.store.state.lspGeneration,
      };
    };

    const mapEdits = (edits: readonly CodeTextEdit[]): MonacoApi.editor.ISingleEditOperation[] =>
      edits.map((e) => ({ range: spanToRange(e.range), text: e.newText }));

    const mapLocations = (locs: readonly LspLocationResult[]): MonacoApi.languages.LocationLink[] =>
      locs.map((loc) => ({
        uri: modelUriForFile(monaco, loc.file),
        range: spanToRange(loc.range),
        targetSelectionRange: spanToRange(loc.selectionRange ?? loc.range),
        ...(loc.originSelectionRange
          ? { originSelectionRange: spanToRange(loc.originSelectionRange) }
          : {}),
      }));

    const mapSymbols = (
      symbols: readonly LspDocumentSymbol[],
    ): MonacoApi.languages.DocumentSymbol[] =>
      symbols.map((s) => ({
        name: s.name,
        detail: s.detail ?? "",
        kind: mapLspSymbolKind(monaco, s.kind),
        tags: [],
        range: spanToRange(s.range),
        selectionRange: spanToRange(s.selectionRange),
        ...(s.children ? { children: mapSymbols(s.children) } : {}),
      }));

    // Completion + resolveCompletionItem (auto-imports)
    type TaggedCompletion = MonacoApi.languages.CompletionItem & {
      _taktenRaw?: unknown;
      _taktenFile?: string;
      _taktenVersion?: number;
      _taktenGen?: number;
    };

    for (const lang of langs) {
      this.providerDisposables.push(
        monaco.languages.registerCompletionItemProvider(lang, {
          triggerCharacters: [".", '"', "'", "/", "@", "<"],
          provideCompletionItems: async (model, position, context, token) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<LspCompletionResult>(
              {
                method: "completion",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
                context: {
                  triggerKind: context.triggerKind === 1 ? 2 : context.triggerKind === 2 ? 3 : 1,
                  ...(context.triggerCharacter
                    ? { triggerCharacter: context.triggerCharacter }
                    : {}),
                },
              },
              token,
            );
            if (!outcome || outcome.status !== "ok") return { suggestions: [] };
            const word = model.getWordUntilPosition(position);
            const defaultRange: MonacoApi.IRange = {
              startLineNumber: position.lineNumber,
              endLineNumber: position.lineNumber,
              startColumn: word.startColumn,
              endColumn: word.endColumn,
            };
            const suggestions: TaggedCompletion[] = outcome.result.items.map(
              (item: LspCompletionItem) => ({
                label:
                  item.labelDetail || item.labelDescription
                    ? {
                        label: item.label,
                        ...(item.labelDetail ? { detail: item.labelDetail } : {}),
                        ...(item.labelDescription ? { description: item.labelDescription } : {}),
                      }
                    : item.label,
                kind: mapLspCompletionKind(monaco, item.kind),
                insertText: item.textEdit?.newText ?? item.insertText ?? item.label,
                ...(item.insertTextFormat === 2
                  ? {
                      insertTextRules:
                        monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
                    }
                  : {}),
                range: item.textEdit
                  ? {
                      insert: spanToRange(item.textEdit.insert),
                      replace: spanToRange(item.textEdit.replace),
                    }
                  : defaultRange,
                ...(item.detail ? { detail: item.detail } : {}),
                ...(item.documentation ? { documentation: { value: item.documentation } } : {}),
                ...(item.sortText ? { sortText: item.sortText } : {}),
                ...(item.filterText ? { filterText: item.filterText } : {}),
                ...(item.preselect ? { preselect: true } : {}),
                ...(item.deprecated
                  ? { tags: [monaco.languages.CompletionItemTag.Deprecated] }
                  : {}),
                ...(item.commitCharacters ? { commitCharacters: [...item.commitCharacters] } : {}),
                ...(item.additionalTextEdits
                  ? { additionalTextEdits: mapEdits(item.additionalTextEdits) }
                  : {}),
                _taktenRaw: item.raw,
                _taktenFile: ctx.file,
                _taktenVersion: ctx.docVersion,
                _taktenGen: ctx.lspGeneration,
              }),
            );
            return {
              incomplete: outcome.result.isIncomplete,
              suggestions,
            };
          },
          resolveCompletionItem: async (item, token) => {
            const tagged = item as TaggedCompletion;
            if (!tagged._taktenRaw) return item;
            const outcome = await this.sendVersionedLspRequest<LspResolvedCompletion>(
              {
                method: "completionResolve",
                file: tagged._taktenFile,
                docVersion: tagged._taktenVersion ?? 1,
                lspGeneration: tagged._taktenGen ?? this.store.state.lspGeneration,
                rawItem: tagged._taktenRaw,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok") return item;
            return {
              ...item,
              ...(outcome.result.detail ? { detail: outcome.result.detail } : {}),
              ...(outcome.result.documentation
                ? { documentation: { value: outcome.result.documentation } }
                : {}),
              ...(outcome.result.additionalTextEdits
                ? { additionalTextEdits: mapEdits(outcome.result.additionalTextEdits) }
                : {}),
            };
          },
        }),
      );

      this.providerDisposables.push(
        monaco.languages.registerSignatureHelpProvider(lang, {
          signatureHelpTriggerCharacters: ["(", ",", "<"],
          signatureHelpRetriggerCharacters: [","],
          provideSignatureHelp: async (model, position, token, context) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<LspSignatureHelp | null>(
              {
                method: "signatureHelp",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
                context: {
                  triggerKind: context.triggerKind,
                  ...(context.triggerCharacter
                    ? { triggerCharacter: context.triggerCharacter }
                    : {}),
                  isRetrigger: context.isRetrigger,
                },
              },
              token,
            );
            if (!outcome || outcome.status !== "ok" || !outcome.result) return null;
            return {
              value: {
                signatures: outcome.result.signatures.map((sig) => ({
                  label: sig.label,
                  ...(sig.documentation ? { documentation: { value: sig.documentation } } : {}),
                  parameters: sig.parameters.map((p) => ({
                    label: Array.isArray(p.label)
                      ? ([p.label[0], p.label[1]] as [number, number])
                      : (p.label as string),
                    ...(p.documentation ? { documentation: { value: p.documentation } } : {}),
                  })),
                  ...(sig.activeParameter !== undefined
                    ? { activeParameter: sig.activeParameter }
                    : {}),
                })),
                activeSignature: outcome.result.activeSignature,
                activeParameter: outcome.result.activeParameter,
              },
              dispose: () => {},
            };
          },
        }),
      );

      this.providerDisposables.push(
        monaco.languages.registerHoverProvider(lang, {
          provideHover: async (model, position, token) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<LspHoverResult | null>(
              {
                method: "hover",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok" || !outcome.result) return null;
            return {
              contents: [{ value: outcome.result.contents }],
              ...(outcome.result.range ? { range: spanToRange(outcome.result.range) } : {}),
            };
          },
        }),
      );

      this.providerDisposables.push(
        monaco.languages.registerDefinitionProvider(lang, {
          provideDefinition: async (model, position, token) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<readonly LspLocationResult[]>(
              {
                method: "definition",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok") return [];
            return mapLocations(outcome.result);
          },
        }),
      );

      this.providerDisposables.push(
        monaco.languages.registerTypeDefinitionProvider(lang, {
          provideTypeDefinition: async (model, position, token) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<readonly LspLocationResult[]>(
              {
                method: "typeDefinition",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok") return [];
            return mapLocations(outcome.result);
          },
        }),
      );

      this.providerDisposables.push(
        monaco.languages.registerReferenceProvider(lang, {
          provideReferences: async (model, position, _context, token) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<readonly LspLocationResult[]>(
              {
                method: "references",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok") return [];
            return outcome.result.map((loc) => ({
              uri: modelUriForFile(monaco, loc.file),
              range: spanToRange(loc.range),
            }));
          },
        }),
      );

      this.providerDisposables.push(
        monaco.languages.registerDocumentSymbolProvider(lang, {
          provideDocumentSymbols: async (model, token) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<readonly LspDocumentSymbol[]>(
              {
                method: "documentSymbol",
                file: ctx.file,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok") return [];
            return mapSymbols(outcome.result);
          },
        }),
      );

      this.providerDisposables.push(
        monaco.languages.registerRenameProvider(lang, {
          resolveRenameLocation: async (model, position, token) => {
            const ctx = currentContextFor(model);
            const tab = this.store.tabOf(ctx.file);
            if (!tab || tab.readOnly || tab.managed) {
              return {
                range: new monaco.Range(
                  position.lineNumber,
                  position.column,
                  position.lineNumber,
                  position.column,
                ),
                text: "",
                rejectReason: "Rename is not supported in this file",
              };
            }
            const outcome = await this.sendVersionedLspRequest<LspPrepareRenameResult | null>(
              {
                method: "prepareRename",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok" || !outcome.result) {
              return {
                range: new monaco.Range(
                  position.lineNumber,
                  position.column,
                  position.lineNumber,
                  position.column,
                ),
                text: "",
                rejectReason: "This symbol cannot be renamed",
              };
            }
            return {
              range: spanToRange(outcome.result.range),
              text:
                outcome.result.placeholder ||
                model.getValueInRange(spanToRange(outcome.result.range)),
            };
          },
          provideRenameEdits: async (model, position, newName, token) => {
            const ctx = currentContextFor(model);
            const outcome = await this.sendVersionedLspRequest<LspWorkspaceEdit | null>(
              {
                method: "rename",
                file: ctx.file,
                line: position.lineNumber,
                column: position.column,
                newName,
                docVersion: ctx.docVersion,
                lspGeneration: ctx.lspGeneration,
              },
              token,
            );
            if (!outcome || outcome.status !== "ok" || !outcome.result) {
              return { edits: [], rejectReason: "Could not compute rename edits" };
            }
            // First edition scope guard (§4.3): only apply edits targeting currently open,
            // writable normal code buffers; refuse cross-unopened / read-only / managed edits!
            for (const fileEdit of outcome.result.files) {
              const openTab = this.store.tabOf(fileEdit.file);
              if (fileEdit.externalOrProtected || !openTab || openTab.readOnly || openTab.managed) {
                const reason =
                  "Rename is currently supported only within open regular code files; unopened, read-only, or managed files are excluded";
                this.editor.notices.add({ title: "Unsupported rename scope", description: reason });
                return { edits: [], rejectReason: reason };
              }
            }
            const edits: MonacoApi.languages.IWorkspaceTextEdit[] = [];
            for (const fileEdit of outcome.result.files) {
              const resource = modelUriForFile(monaco, fileEdit.file);
              for (const edit of fileEdit.edits) {
                edits.push({
                  resource,
                  versionId: undefined,
                  textEdit: {
                    range: spanToRange(edit.range),
                    text: edit.newText,
                  },
                });
              }
            }
            return { edits };
          },
        }),
      );
    }

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      const syncAlt = (e: { readonly altKey?: boolean }) => {
        this.altKeyHeld = Boolean(e.altKey);
      };
      const resetAlt = () => {
        this.altKeyHeld = false;
      };
      window.addEventListener("keydown", syncAlt, true);
      window.addEventListener("keyup", syncAlt, true);
      window.addEventListener("pointerdown", syncAlt, true);
      window.addEventListener("mousedown", syncAlt, true);
      window.addEventListener("blur", resetAlt);
      this.providerDisposables.push({
        dispose: () => {
          window.removeEventListener("keydown", syncAlt, true);
          window.removeEventListener("keyup", syncAlt, true);
          window.removeEventListener("pointerdown", syncAlt, true);
          window.removeEventListener("mousedown", syncAlt, true);
          window.removeEventListener("blur", resetAlt);
          this.altKeyHeld = false;
        },
      });
    }

    // Intercept cross-file Go to Definition clicks inside Monaco!
    // Content extensions (.csv/.messages/.scene/.prefab) default to Visual view (Alt -> source line).
    this.providerDisposables.push(
      monaco.editor.registerEditorOpener({
        openCodeEditor: async (_source, resource, selectionOrPosition) => {
          const sourceModel = _source.getModel();
          const sourcePos = _source.getPosition();
          if (sourceModel && sourcePos) {
            const sourceFile = fileFromModelUri(sourceModel.uri);
            if (sourceFile) {
              this.navHooks?.captureCodeOrigin(sourceFile, sourcePos.lineNumber, sourcePos.column);
            }
          }
          const file = fileFromModelUri(resource);
          let line: number | undefined;
          let column: number | undefined;
          if (selectionOrPosition) {
            if ("startLineNumber" in selectionOrPosition) {
              line = selectionOrPosition.startLineNumber;
              column = selectionOrPosition.startColumn;
            } else if ("lineNumber" in selectionOrPosition) {
              line = selectionOrPosition.lineNumber;
              column = selectionOrPosition.column;
            }
          }
          await this.jumpToDefinitionTarget({
            file,
            ...(line !== undefined ? { line } : {}),
            ...(column !== undefined ? { column } : {}),
          });
          return true;
        },
      }),
    );
  }

  private syncMarkers(): void {
    const monaco = this.loadedMonaco;
    if (!monaco) return;
    const all = codeDiagnostics.state.diagnostics;
    const byFile = new Map<string, CodeDiagnostic[]>();
    for (const d of all) {
      const list = byFile.get(d.file);
      if (list) list.push(d);
      else byFile.set(d.file, [d]);
    }
    for (const model of monaco.editor.getModels()) {
      const file = fileFromModelUri(model.uri);
      const list = byFile.get(file) ?? [];
      const markers: MonacoApi.editor.IMarkerData[] = list.map((d) => ({
        startLineNumber: d.line,
        startColumn: d.column,
        endLineNumber: d.endLine,
        endColumn: d.endColumn,
        severity:
          d.severity === "warning" ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Error,
        message: d.message,
        ...(d.code ? { code: d.code } : {}),
        source: d.source ?? "ts",
      }));
      monaco.editor.setModelMarkers(model, "takten-ts", markers);
    }
  }
}
