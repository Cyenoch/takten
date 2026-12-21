import type { ManagedEditOwner } from "@takten/session";
import type { CodeSpan } from "@takten/tools-host/lsp";
import type * as MonacoApi from "monaco-editor";

import type { GitDiffMode } from "../../git";
import type { SaveReceipt } from "../../saveReceipts";
import type { LoadedMonaco } from "./monacoLoader";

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

export function applyClientRangeChanges(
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

export function spanToRange(span: CodeSpan): MonacoApi.IRange {
  return {
    startLineNumber: span.startLine,
    startColumn: span.startColumn,
    endLineNumber: span.endLine,
    endColumn: span.endColumn,
  };
}

export function mapLspCompletionKind(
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

export function mapLspSymbolKind(
  monaco: LoadedMonaco,
  lspKind: number,
): MonacoApi.languages.SymbolKind {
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

export interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error & { readonly details?: Record<string, unknown> }) => void;
}

export interface LspOpenDocumentPayload {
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

export interface LspManagedSavePayload {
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

export function isValidReceiptFor(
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

export interface SessionAuthCredentials {
  readonly sessionId: string;
  readonly secret: string;
}

export interface PendingTabCloseRelease {
  readonly phase: "pending_release";
  readonly retries: number;
}

export interface ActiveRenameForwardSession {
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
