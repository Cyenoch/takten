import { type Effect, Schema } from "effect";

/** Cannot locate a compatible TypeScript 7 native compiler executable. */
export class LspExecutableError extends Schema.TaggedError<LspExecutableError>()(
  "LspExecutableError",
  {
    projectRoot: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `[lsp] ${this.reason} (${this.projectRoot})`;
  }
}

/** Failed to spawn or initialize the `tsc --lsp --stdio` child process. */
export class LspSpawnError extends Schema.TaggedError<LspSpawnError>()("LspSpawnError", {
  executable: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `[lsp] could not start ${this.executable}: ${this.reason}`;
  }
}

/** The language server returned an LSP error response or a malformed frame. */
export class LspProtocolError extends Schema.TaggedError<LspProtocolError>()("LspProtocolError", {
  method: Schema.String,
  code: Schema.Int,
  detail: Schema.String,
}) {
  override get message(): string {
    return `[lsp] ${this.method} failed (${this.code}): ${this.detail}`;
  }
}

/** The language server process exited or closed before answering. */
export class LspClosedError extends Schema.TaggedError<LspClosedError>()("LspClosedError", {
  reason: Schema.String,
}) {
  override get message(): string {
    return `[lsp] language server closed: ${this.reason}`;
  }
}

/** tsc did not answer one request, or finish one lookup, within its deadline. It may be busy or stopped. */
export class LspTimeoutError extends Schema.TaggedError<LspTimeoutError>()("LspTimeoutError", {
  /** The request that got no answer. */
  what: Schema.String,
  timeoutMs: Schema.Number,
}) {
  override get message(): string {
    return `[lsp] ${this.what} timed out after ${this.timeoutMs}ms`;
  }
}

/** A source file of the project that the language server is to see cannot be read. */
export class LspFileError extends Schema.TaggedError<LspFileError>()("LspFileError", {
  /** Project-relative path using forward slashes. */
  file: Schema.String,
  reason: Schema.String,
}) {
  override get message(): string {
    return `[lsp] cannot read ${this.file}: ${this.reason}`;
  }
}

export type LspError =
  | LspExecutableError
  | LspSpawnError
  | LspProtocolError
  | LspClosedError
  | LspTimeoutError
  | LspFileError;

export const LspStatus = Schema.Literals(["starting", "ready", "restarting", "unavailable"]);
export type LspStatus = Schema.Schema.Type<typeof LspStatus>;

export const LspState = Schema.Struct({
  status: LspStatus,
  reason: Schema.optional(Schema.String),
});
export type LspState = Schema.Schema.Type<typeof LspState>;

export const CodeDiagnostic = Schema.Struct({
  /** Project-relative path using forward slashes. */
  file: Schema.String,
  /** 1-based line number. */
  line: Schema.Int,
  /** 1-based column number. */
  column: Schema.Int,
  endLine: Schema.Int,
  endColumn: Schema.Int,
  severity: Schema.Literals(["error", "warning"]),
  code: Schema.optional(Schema.String),
  source: Schema.optional(Schema.String),
  message: Schema.String,
});

export type ContentMapperMode = "disabled" | "controlled-mapper" | "fallback-disk";

export interface ContentMapperStatus {
  readonly mode: ContentMapperMode;
  readonly reason?: string;
}
export type CodeDiagnostic = Schema.Schema.Type<typeof CodeDiagnostic>;

export const CodeLocation = Schema.Struct({
  /** Project-relative path, or `engine/...` for a file inside the engine checkout. */
  file: Schema.String,
  /** 1-based line number. */
  line: Schema.Int,
  /** 1-based column number. */
  column: Schema.Int,
  /** Trimmed source line around the location, when available. */
  preview: Schema.optional(Schema.String),
});
export type CodeLocation = Schema.Schema.Type<typeof CodeLocation>;

export const CodeSymbolKind = Schema.Literals([
  "component",
  "function",
  "class",
  "interface",
  "type",
  "variable",
  "enum",
  "method",
  "property",
  "other",
]);
export type CodeSymbolKind = Schema.Schema.Type<typeof CodeSymbolKind>;

export const CodeSymbol = Schema.Struct({
  name: Schema.String,
  kind: CodeSymbolKind,
  container: Schema.optional(Schema.String),
  file: Schema.String,
  line: Schema.Int,
  column: Schema.Int,
});
export type CodeSymbol = Schema.Schema.Type<typeof CodeSymbol>;

export const CodeHover = Schema.Struct({
  /** Formatted TypeScript type signature (code block text without fences). */
  type: Schema.String,
  /** Optional JSDoc prose accompanying the type. */
  documentation: Schema.optional(Schema.String),
});
export type CodeHover = Schema.Schema.Type<typeof CodeHover>;

export const CodeComponentInfo = Schema.Struct({
  component: Schema.String,
  definition: Schema.NullOr(CodeLocation),
  /** Hover type info keyed by field name. */
  fieldTypes: Schema.Record(Schema.String, CodeHover),
});
export type CodeComponentInfo = Schema.Schema.Type<typeof CodeComponentInfo>;

export interface WatchedFileChange {
  /** Project-relative path using forward slashes. */
  readonly file: string;
  readonly kind: "created" | "changed" | "deleted";
}

export const CoverageStatus = Schema.Literals(["complete", "stale", "unknown-code", "unavailable"]);
export type CoverageStatus = Schema.Schema.Type<typeof CoverageStatus>;

export const CodeRefConfidence = Schema.Literals(["confirmed", "possible"]);
export type CodeRefConfidence = Schema.Schema.Type<typeof CodeRefConfidence>;

export type CodeRefTarget =
  | { readonly kind: "message"; readonly key: string }
  | { readonly kind: "table-row"; readonly table: string; readonly key: string }
  | { readonly kind: "table-column"; readonly table: string; readonly column: string };

export interface CodeRefSite {
  readonly target: CodeRefTarget;
  readonly confidence: CodeRefConfidence;
  readonly location: CodeLocation;
  readonly startOffset: number;
  readonly endOffset: number;
}

export type UnknownCodeReasonKind =
  | "js-file"
  | "unreadable-file"
  | "untracked-source"
  | "unclosed-expression"
  | "method-escape"
  | "table-escape"
  | "collection-access"
  | "type-assertion"
  | "dynamic-property"
  | "compiler-error";

export interface UnknownCodeReason {
  readonly scope: "all" | "messages" | "table-rows" | "table-columns";
  readonly table?: string;
  readonly kind: UnknownCodeReasonKind;
  readonly message: string;
  readonly file: string;
  readonly location?: CodeLocation;
}

export interface MissingMessageTemplateRef {
  readonly key: string;
  readonly location: CodeLocation;
}

export interface TableCoverage {
  readonly rows: CoverageStatus;
  readonly columns: CoverageStatus;
}

export type CodeRefScanActivity = "idle" | "queued" | "scanning";

export interface TsCodeRefSnapshot {
  readonly status: CoverageStatus;
  readonly activity?: CodeRefScanActivity;
  readonly revision: number;
  readonly epoch: number;
  /** Monotonic counter incremented on every published snapshot within a `ProjectLsp` lifecycle. */
  readonly publicationSeq?: number;
  /** Content SHA-256 hex hashes of every scanned source file (from LSP Snapshot) and managed data file. */
  readonly fileHashes: Readonly<Record<string, string>>;
  readonly messagesCoverage: CoverageStatus;
  readonly tablesCoverage: Readonly<Record<string, TableCoverage>>;
  readonly sites: readonly CodeRefSite[];
  readonly unknownReasons: readonly UnknownCodeReason[];
  readonly missingMessageKeys: readonly MissingMessageTemplateRef[];
  readonly reason?: string;
}

export interface SyncBatchTicket {
  readonly revision: number;
  readonly epoch: number;
  /** Idempotent release; ignored if LSP has restarted into a newer epoch. */
  readonly release: () => Effect.Effect<void>;
}

export type DiskFreshnessResult =
  | {
      readonly fresh: true;
      readonly revision: number;
      readonly epoch: number;
      readonly fileHashes: Readonly<Record<string, string>>;
    }
  | {
      readonly fresh: false;
      readonly status: "stale" | "unavailable";
      readonly reason: string;
      readonly changedFiles: readonly string[];
      readonly addedFiles: readonly string[];
      readonly removedFiles: readonly string[];
      readonly unreadablePaths: readonly string[];
    };

export interface ReferenceScanContext {
  /** Known message keys augmenting keys discovered from `.takten/messages.ts` or locales. */
  readonly messageKeys?: ReadonlySet<string> | readonly string[];
  /** Known tables augmenting tables discovered from `.takten/tables.ts` or `tables/*.csv`. */
  readonly tables?: Readonly<
    Record<
      string,
      {
        readonly rowIds?: ReadonlySet<string> | readonly string[];
        readonly columns?: ReadonlySet<string> | readonly string[];
      }
    >
  >;
  /** Extra project-relative managed data file paths to include in `fileHashes`. */
  readonly managedFiles?: readonly string[];
  /** Glob patterns marking message keys conservatively used (e.g. from `takten.json`). */
  readonly usedMessageGlobs?: readonly string[];
  /** Glob patterns marking table rows conservatively used, keyed by table name. */
  readonly usedTableRowGlobs?: Readonly<Record<string, readonly string[]>>;
}

// --- Phase 2 Interactive Code Workspace LSP Contracts ---

/** 1-based inclusive-start, exclusive-end span matching Monaco `IRange` coordinates. */
export const CodeSpan = Schema.Struct({
  startLine: Schema.Int,
  startColumn: Schema.Int,
  endLine: Schema.Int,
  endColumn: Schema.Int,
});
export type CodeSpan = Schema.Schema.Type<typeof CodeSpan>;

export const CodeTextEdit = Schema.Struct({
  range: CodeSpan,
  newText: Schema.String,
});
export type CodeTextEdit = Schema.Schema.Type<typeof CodeTextEdit>;

export type LspVersionedOutcome<T> =
  | {
      readonly status: "stale";
      readonly currentVersion?: number;
      readonly lspGeneration: number;
    }
  | {
      readonly status: "ok";
      readonly docVersion: number;
      readonly lspGeneration: number;
      readonly result: T;
    };

export interface LspCompletionContext {
  /** 1 = Invoked, 2 = TriggerCharacter, 3 = TriggerForIncompleteCompletions. */
  readonly triggerKind?: 1 | 2 | 3;
  readonly triggerCharacter?: string;
}

export interface LspCompletionTextEdit {
  readonly insert: CodeSpan;
  readonly replace: CodeSpan;
  readonly newText: string;
}

export interface LspCompletionItem {
  readonly label: string;
  readonly labelDetail?: string;
  readonly labelDescription?: string;
  readonly kind: number;
  readonly detail?: string;
  readonly documentation?: string;
  readonly sortText?: string;
  readonly filterText?: string;
  readonly insertText?: string;
  /** 1 = PlainText, 2 = Snippet. */
  readonly insertTextFormat?: 1 | 2;
  readonly preselect?: boolean;
  readonly deprecated?: boolean;
  readonly commitCharacters?: readonly string[];
  readonly textEdit?: LspCompletionTextEdit;
  readonly additionalTextEdits?: readonly CodeTextEdit[];
  /** Opaque raw LSP CompletionItem preserved for `completionItem/resolve` (auto-imports). */
  readonly raw: unknown;
}

export interface LspCompletionResult {
  readonly isIncomplete: boolean;
  readonly items: readonly LspCompletionItem[];
}

export interface LspResolvedCompletion {
  readonly detail?: string;
  readonly documentation?: string;
  readonly additionalTextEdits?: readonly CodeTextEdit[];
}

export interface LspSignatureHelpContext {
  /** 1 = Invoked, 2 = TriggerCharacter, 3 = ContentChange. */
  readonly triggerKind?: 1 | 2 | 3;
  readonly triggerCharacter?: string;
  readonly isRetrigger?: boolean;
}

export interface LspSignatureParameter {
  readonly label: string | readonly [number, number];
  readonly documentation?: string;
}

export interface LspSignatureInfo {
  readonly label: string;
  readonly documentation?: string;
  readonly parameters: readonly LspSignatureParameter[];
  readonly activeParameter?: number;
}

export interface LspSignatureHelp {
  readonly signatures: readonly LspSignatureInfo[];
  readonly activeSignature: number;
  readonly activeParameter: number;
}

export interface LspHoverResult {
  readonly contents: string;
  readonly range?: CodeSpan;
}

export interface LspLocationResult {
  readonly file: string;
  readonly range: CodeSpan;
  readonly selectionRange?: CodeSpan;
  readonly originSelectionRange?: CodeSpan;
  readonly preview?: string;
  readonly readOnly: boolean;
}

export interface LspDocumentSymbol {
  readonly name: string;
  readonly detail?: string;
  readonly kind: number;
  readonly range: CodeSpan;
  readonly selectionRange: CodeSpan;
  readonly children?: readonly LspDocumentSymbol[];
}

export interface LspPrepareRenameResult {
  readonly range: CodeSpan;
  readonly placeholder: string;
}

export interface LspRenameFileEdit {
  readonly file: string;
  /** True when the target is outside writable project source (`.takten/*`, `engine/*`, `node_modules/*`, etc.). */
  readonly externalOrProtected: boolean;
  readonly edits: readonly CodeTextEdit[];
}

export interface LspWorkspaceEdit {
  readonly files: readonly LspRenameFileEdit[];
}

export interface LspOpenDocumentResult {
  readonly file: string;
  readonly docId: string;
  readonly serverVersion: number;
  readonly lspGeneration: number;
  readonly text: string;
  readonly baseHash: string;
  readonly hasBom: boolean;
  readonly dirty: boolean;
  readonly access: "rw" | "ro";
  readonly ownerSessionId: string;
}

export type LspChangeDocumentResult =
  | {
      readonly ok: true;
      readonly file: string;
      readonly serverVersion: number;
      readonly lspGeneration: number;
      readonly text: string;
      readonly dirty: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "not-open" | "read-only" | "non-monotonic-version" | "too-large";
      readonly currentVersion?: number;
      readonly lspGeneration: number;
    };

export type LspTakeOverDocumentResult =
  | {
      readonly ok: true;
      readonly file: string;
      readonly serverVersion: number;
      readonly lspGeneration: number;
      readonly text: string;
      readonly baseHash: string;
      readonly hasBom: boolean;
      readonly dirty: boolean;
      readonly previousOwnerSessionId: string;
    }
  | {
      readonly ok: false;
      readonly reason: "not-open" | "read-only";
      readonly lspGeneration: number;
    };

export type LspMarkSavedResult =
  | {
      readonly ok: true;
      readonly file: string;
      readonly superseded: boolean;
      readonly serverVersion: number;
      readonly savedVersion: number;
      readonly saveRevision: number;
      readonly baseHash: string;
      readonly text: string;
      readonly dirty: boolean;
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

export type LspRevertDocumentResult =
  | {
      readonly ok: true;
      readonly file: string;
      readonly serverVersion: number;
      readonly lspGeneration: number;
      readonly text: string;
      readonly baseHash: string;
      readonly hasBom: boolean;
      readonly dirty: false;
    }
  | {
      readonly ok: false;
      readonly reason: "not-open" | "read-only";
      readonly lspGeneration: number;
    };

export interface LspLiveOverlayState {
  readonly hasDirtyTs: boolean;
  readonly fresh: boolean;
  readonly snapshot: TsCodeRefSnapshot | null;
}

export interface LspExternalDocEvent {
  readonly file: string;
  readonly kind: "refreshed" | "conflict";
  readonly diskHash: string | null;
  readonly diskText: string | null;
  readonly hasBom?: boolean;
  readonly serverVersion?: number;
}
