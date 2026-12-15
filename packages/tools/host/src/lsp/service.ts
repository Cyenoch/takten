import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { logger } from "@takten/log";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberHandle,
  FiberMap,
  Layer,
  Option,
  Predicate,
  PubSub,
  Ref,
  Result,
  Scope,
  ScopedCache,
  Semaphore,
  Stream,
  SubscriptionRef,
} from "effect";

import {
  CONTROLLED_TSCONFIG_NAME,
  ensureControlledLspConfig,
  readProjectContentLayout,
  warmupCustomConfigSnapshot,
  type ControlledConfigError,
} from "../contentMapper/controlledConfig";
import {
  acquireDiskSnapshotSession,
  type DiskSnapshotError,
  type DiskSnapshotSession,
} from "../contentMapper/diskScanner";
import { ENGINE_ROOT, enginePackages } from "../enginePackages";
import {
  checkProjectPath,
  decodeUtf8LogicalText,
  formatFileIdentity,
  isCaseInsensitiveRoot,
  MAX_CODE_FILE_BYTES,
  readRegularFileUtf8,
  readRegularFileWithMeta,
  resolveEngineReadPath,
  type FileIdentity,
} from "../pathPolicy";
import { findComponentInLsp, type ResolvedComponent } from "./components";
import {
  CLOSED_DOC_STATE,
  isContentMappedFile,
  isTsLspFile,
  LspDocumentTable,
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
} from "./documents";
import {
  canonicalizeFsPath,
  collectConfigFileHashes,
  createTsconfigMatcher,
  diffConfigHashes,
  discoverDiskSnapshotTsconfigs,
  isResolutionConfigFile,
  makeLifecycleSnapshot,
  scanCodeReferencesInSnapshot,
  verifySnapshotAgainstDisk,
} from "./references";
import { resolveTscExecutable } from "./resolveTsc";
import { startLspTransport, type LspTransport } from "./transport";
import {
  acquireApiPipeBridge,
  acquireTsApiSession,
  loadTsApi,
  type ManagedTsApiSession,
  type TsApiModules,
} from "./tsApi";
import {
  type CodeRefScanActivity,
  LspClosedError,
  LspFileError,
  LspProtocolError,
  LspTimeoutError,
  type CodeComponentInfo,
  type CodeDiagnostic,
  type CodeHover,
  type CodeLocation,
  type CodeSpan,
  type CodeSymbol,
  type CodeSymbolKind,
  type CodeTextEdit,
  type ContentMapperStatus,
  type DiskFreshnessResult,
  type LspChangeDocumentResult,
  type LspCompletionContext,
  type LspCompletionItem,
  type LspCompletionResult,
  type LspDocumentSymbol,
  type LspError,
  type LspExecutableError,
  type LspExternalDocEvent,
  type LspHoverResult,
  type LspLiveOverlayState,
  type LspLocationResult,
  type LspMarkSavedResult,
  type LspOpenDocumentResult,
  type LspPrepareRenameResult,
  type LspRenameFileEdit,
  type LspResolvedCompletion,
  type LspRevertDocumentResult,
  type LspSignatureHelp,
  type LspSignatureHelpContext,
  type LspState,
  type LspTakeOverDocumentResult,
  type LspVersionedOutcome,
  type LspWorkspaceEdit,
  type ReferenceScanContext,
  type SyncBatchTicket,
  type TsCodeRefSnapshot,
  type WatchedFileChange,
} from "./types";

const log = logger("lsp");

const TS_FILE_EXT = /\.(?:[cm]?tsx?)$/;
const IGNORED_DIRS = new Set(["node_modules", "dist", ".takten", ".git", "releases"]);
const WATCH_CHANGE_TYPE = { created: 1, changed: 2, deleted: 3 } as const;

/** LSP preferences tuned for a game project's generated `.takten/` solution. */
export const LSP_USER_PREFERENCES = {
  // Else tsc runs `npm install` in the background; that process outlives tsc and writes into its removed folder.
  disableAutomaticTypeAcquisition: true,
  workspaceSymbols: {
    scope: "allOpenProjects",
    excludeLibrarySymbols: true,
  },
  preferences: {
    includeCompletionsForModuleExports: true,
    includeCompletionsForImportStatements: true,
    preferTypeOnlyAutoImports: true,
    autoImportFileExcludePatterns: [".takten/**", "node_modules/.cache/**", "dist/**"],
  },
} as const;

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

interface RawLspRange {
  readonly start: { readonly line: number; readonly character: number };
  readonly end: { readonly line: number; readonly character: number };
}

interface RawLspLocation {
  readonly uri: string;
  readonly range: RawLspRange;
}

interface RawLspLocationLink {
  readonly targetUri: string;
  readonly targetSelectionRange?: RawLspRange;
  readonly targetRange: RawLspRange;
}

interface RawLspDiagnostic {
  readonly range: RawLspRange;
  readonly severity?: number;
  readonly code?: string | number;
  readonly source?: string;
  readonly message: string;
}

interface RawLspSymbol {
  readonly name: string;
  readonly kind: number;
  readonly containerName?: string;
  readonly location: RawLspLocation;
}

interface RawLspHover {
  readonly contents?:
    | string
    | { readonly kind?: string; readonly value: string }
    | readonly (string | { readonly language?: string; readonly value: string })[];
}

type DiagnosticsAnswer = Result.Result<void, LspProtocolError | LspClosedError>;

interface ActiveServer {
  readonly transport: LspTransport;
  /** Whether this `tsc --lsp` instance was launched with controlled Content Mapper (`runExternalCode: true` + `customConfigFileName`). */
  readonly mapperEnabled: boolean;
  /** By file, the request for its diagnostics that tsc has not answered yet: the one asked last. */
  readonly diagnosticRequests: FiberMap.FiberMap<string, DiagnosticsAnswer>;
  /** The TS 7 API sessions of this tsc, by number: the one that takes lookups, and the one before it while `retired`. */
  readonly apiSessions: ScopedCache.ScopedCache<number, ManagedTsApiSession, LspError>;
  /**
   * `session` numbers the API session that takes lookups. After a lookup timed out on the session before it, tsc has
   * two things to make up for: `suspect` holds until a lookup succeeds on this session, and `retired` until tsc has
   * finished what timed out, which is when the session before gives up its pipe.
   */
  readonly lookups: { session: number; suspect: boolean; retired: boolean };
}

const inside = (root: string, filePath: string): string | null => {
  const rel = relative(root, filePath);
  return rel.startsWith("..") || isAbsolute(rel) ? null : rel.replaceAll("\\", "/");
};

const languageIdOf = (filePath: string): string => {
  if (filePath.endsWith(".csv")) return "csv";
  if (
    filePath.endsWith(".messages") ||
    filePath.endsWith(".scene") ||
    filePath.endsWith(".prefab")
  ) {
    return "json";
  }
  if (filePath.endsWith(".tsx")) return "typescriptreact";
  if (filePath.endsWith(".jsx")) return "javascriptreact";
  if (filePath.endsWith(".js") || filePath.endsWith(".mjs") || filePath.endsWith(".cjs")) {
    return "javascript";
  }
  return "typescript";
};

function mapSymbolKind(kind: number): CodeSymbolKind {
  // LSP SymbolKind enum values
  switch (kind) {
    case 5:
      return "class";
    case 6:
      return "method";
    case 7:
    case 8:
      return "property";
    case 10:
      return "enum";
    case 11:
      return "interface";
    case 12:
      return "function";
    case 13:
    case 14:
      return "variable";
    case 26:
      return "type";
    default:
      return "other";
  }
}

function parseHover(raw: unknown): CodeHover | null {
  if (!raw || typeof raw !== "object") return null;
  const { contents } = raw as RawLspHover;
  if (!contents) return null;
  let text = "";
  if (typeof contents === "string") {
    text = contents;
  } else if (Array.isArray(contents)) {
    text = contents
      .map((part) => (typeof part === "string" ? part : part.value))
      .filter(Boolean)
      .join("\n\n");
  } else if (typeof contents === "object" && "value" in contents) {
    text = contents.value;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) return null;

  // Extract fenced TypeScript signature block and optional prose documentation.
  const fence = /```(?:ts|typescript|tsx|js|javascript)?\n([\s\S]*?)```/.exec(trimmed);
  if (!fence) return { type: trimmed };
  const type = (fence[1] ?? "").trim();
  const rest = trimmed.replace(fence[0], "").trim();
  return rest.length > 0 ? { type, documentation: rest } : { type };
}

function readPreviewLine(filePath: string, line1Based: number): string | undefined {
  const res = readRegularFileUtf8(filePath, MAX_CODE_FILE_BYTES);
  if (Result.isFailure(res)) return undefined;
  const lines = res.success.split(/\r?\n/);
  const line = lines[line1Based - 1]?.trim();
  return line && line.length > 0 ? line : undefined;
}

/** Discovers every non-generated TypeScript file belonging to the project's active tsconfig scope. */
function discoverProjectSourceFiles(projectRoot: string): string[] {
  const canonicalRoot = canonicalizeFsPath(projectRoot);
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM" || code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        // Skip build/tooling/hidden directories (e.g. .archived, .agents, .claude, .codex, .git, .takten).
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          walk(join(dir, entry.name), rel);
        }
      } else if (entry.isFile() && TS_FILE_EXT.test(entry.name)) {
        files.push(rel);
      }
    }
  };
  walk(canonicalRoot, "");
  const configs = discoverDiskSnapshotTsconfigs(canonicalRoot);
  if (configs.length === 0) return files.sort();
  const matcher = createTsconfigMatcher(canonicalRoot);
  return files
    .filter((file) => configs.some((configPath) => matcher.configIncludesFile(configPath, file)))
    .sort();
}

/**
 * Discovers one anchor file per tsconfig reachable from `.takten/tsconfig.solution.json` and root
 * `tsconfig*.json` (recursively traversing `references[]`) so TS 7's ProjectCollection loads every
 * referenced project deterministically before marking the server `ready`.
 */
function discoverProjectAnchors(projectRoot: string, sourceFiles: readonly string[]): string[] {
  const canonicalRoot = canonicalizeFsPath(projectRoot);
  const sourceSet = new Set(sourceFiles);
  const anchors: string[] = [];
  const seen = new Set<string>();
  const pick = (file: string | undefined): boolean => {
    if (!file) return false;
    if (!seen.has(file)) {
      seen.add(file);
      anchors.push(file);
    }
    return true;
  };

  // Prefer src/authoring.ts or src/main.ts first for the main src project.
  pick(sourceFiles.find((f) => f === "src/authoring.ts"));
  pick(sourceFiles.find((f) => f === "src/main.ts"));

  const matcher = createTsconfigMatcher(canonicalRoot);
  for (const configPath of discoverDiskSnapshotTsconfigs(canonicalRoot)) {
    matcher.pickAnchor(configPath, sourceFiles, sourceSet, pick);
  }

  // Always ensure plugins/ and scripts/ have an anchor if present.
  pick(sourceFiles.find((f) => f.startsWith("plugins/")));
  pick(sourceFiles.find((f) => f.startsWith("scripts/")));
  if (anchors.length === 0) pick(sourceFiles[0]);
  return anchors;
}

const DEFAULT_RESPONSE_DEADLINE_MS = 10_000;
const DEFAULT_LOOKUP_DEADLINE_MS = 60_000;
const DEFAULT_MAX_RESTARTS = 5;
const DEFAULT_RESTART_WINDOW_MS = 900_000;
const DEFAULT_RESTART_BASE_DELAY_MS = 250;
const MAX_RESTART_DELAY_MS = 5_000;
const DEFAULT_REFERENCE_SCAN_DEBOUNCE_MS = 120;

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

        const gamePackages = enginePackages("game");
        const packageDirsOf = (pkgName: string): string[] => {
          const entry = gamePackages.get(pkgName);
          const dirs: string[] = [];
          if (entry) {
            const dir = dirname(entry);
            dirs.push(dir);
            if (existsSync(dir)) {
              const realDir = realpathSync(dir);
              if (!dirs.includes(realDir)) dirs.push(realDir);
            }
          }
          return dirs;
        };
        const ecsDirs = packageDirsOf("@takten/ecs");
        const engineDirs = {
          i18nDirs: packageDirsOf("@takten/i18n"),
          textDirs: packageDirsOf("@takten/text"),
          tablesDirs: packageDirsOf("@takten/tables"),
        };

        const state = yield* SubscriptionRef.make<LspState>(
          Result.isSuccess(resolvedResult)
            ? { status: "starting" }
            : { status: "unavailable", reason: resolvedResult.failure.message },
        );
        const diagnostics = yield* SubscriptionRef.make<readonly CodeDiagnostic[]>([]);
        /** What tsc last answered for each source file. */
        const diagnosticsByFile = new Map<string, readonly CodeDiagnostic[]>();
        const lspGeneration = yield* SubscriptionRef.make<number>(0);
        const externalDocPubSub = yield* PubSub.unbounded<LspExternalDocEvent>();
        const docTable = new LspDocumentTable();
        const docLocks = new Map<string, Semaphore.Semaphore>();
        const getDocLock = (lockKey: string): Semaphore.Semaphore => {
          let lock = docLocks.get(lockKey);
          if (!lock) {
            lock = Semaphore.makeUnsafe(1);
            docLocks.set(lockKey, lock);
          }
          return lock;
        };
        const canonicalizeDocumentKey = (
          rawFile: string,
        ): {
          readonly lockKey: string;
          readonly docKey: string;
          readonly identity: FileIdentity | null;
        } => {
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
            if (
              resolvedKey !== checked.success.canonicalPath &&
              checked.success.identity !== null
            ) {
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
          Effect.suspend(() =>
            getDocLock(canonicalizeDocumentKey(file).lockKey).withPermit(effect),
          );

        // --- Built-in TsCodeReferenceScanner coordination state ---
        let refScanEnabled = Boolean(
          options.enableReferenceScanning ||
          options.referenceScanContext !== undefined ||
          options.referenceScanDebounceMs !== undefined,
        );
        let referenceContext: ReferenceScanContext | undefined = options.referenceScanContext;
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
        const activeRef = yield* Ref.make<ActiveServer | null>(null);
        const firstReady = yield* Deferred.make<ActiveServer, LspError>();
        if (Result.isFailure(resolvedResult)) {
          yield* Deferred.fail(firstReady, resolvedResult.failure);
        }
        const readyRef = yield* Ref.make<Deferred.Deferred<ActiveServer, LspError>>(firstReady);

        const resolved = Result.isSuccess(resolvedResult)
          ? resolvedResult.success
          : { executable: "", version: "unavailable", source: "none" as const };

        const hasProjectTsconfig =
          existsSync(join(projectRoot, "tsconfig.json")) ||
          existsSync(join(projectRoot, ".takten/tsconfig.json"));
        const contentMapperWanted =
          Boolean(options.enableContentMapper ?? resolved.source === "engine") &&
          hasProjectTsconfig;
        let controlledMapperActive = false;
        let controlledContentFiles: string[] = [];
        const contentMapperStatus = yield* SubscriptionRef.make<ContentMapperStatus>({
          mode: "disabled",
        });
        const contentDiagRefreshHandle = yield* FiberHandle.make<void, never>();
        let diskSnapshotSession: {
          readonly session: DiskSnapshotSession;
          readonly scope: Scope.Closeable;
        } | null = null;
        const isLspSyncedFile = (file: string): boolean =>
          isTsLspFile(file) || (controlledMapperActive && isContentMappedFile(file));

        const toDisplayFsPath = (fsPath: string): string | null => {
          const real = existsSync(fsPath) ? realpathSync(fsPath) : fsPath;
          const inProject = inside(projectRoot, real);
          if (inProject !== null) return inProject;
          const inEngine = inside(realEngineRoot, real);
          if (inEngine !== null) return `engine/${inEngine}`;
          return null;
        };

        const toDisplayPath = (uri: string): string | null => {
          let fsPath: string;
          try {
            fsPath = fileURLToPath(uri);
          } catch {
            return null;
          }
          return toDisplayFsPath(fsPath);
        };

        const toAbsolutePath = (file: string): string => {
          if (file.startsWith("engine/")) {
            return resolve(realEngineRoot, file.slice("engine/".length));
          }
          return resolve(projectRoot, file);
        };

        /**
         * Resolves a project-relative or `engine/...` path and verifies containment (including after
         * following symlinks when the file exists) before forwarding any URI to `tsc --lsp`.
         */
        const resolveContainedPath = (
          method: string,
          file: string,
        ): Effect.Effect<string, LspProtocolError> => {
          const inEngine = file.startsWith("engine/");
          const base = inEngine ? realEngineRoot : projectRoot;
          const rel = inEngine ? file.slice("engine/".length) : file;
          if (rel.length === 0 || isAbsolute(rel)) {
            return Effect.fail(
              new LspProtocolError({
                method,
                code: -32602,
                detail: `path is outside project: ${file}`,
              }),
            );
          }
          const candidate = resolve(base, rel);
          if (inside(base, candidate) === null) {
            return Effect.fail(
              new LspProtocolError({
                method,
                code: -32602,
                detail: `path is outside project: ${file}`,
              }),
            );
          }
          if (existsSync(candidate)) {
            let real: string;
            try {
              real = realpathSync(candidate);
            } catch {
              return Effect.fail(
                new LspProtocolError({
                  method,
                  code: -32602,
                  detail: `path cannot be resolved: ${file}`,
                }),
              );
            }
            if (inside(base, real) === null) {
              return Effect.fail(
                new LspProtocolError({
                  method,
                  code: -32602,
                  detail: `path escapes project root via symlink: ${file}`,
                }),
              );
            }
            return Effect.succeed(real);
          }
          return Effect.succeed(candidate);
        };

        const uriOfFile = (file: string): string => pathToFileURL(toAbsolutePath(file)).href;

        /**
         * The BOM-free logical UTF-16 `text`, `hasBom` metadata, raw-disk-byte SHA-256 `baseHash`
         * (including any leading `0xEF 0xBB 0xBF`), and `(dev, ino)` identity of a regular source file.
         */
        const readSourceWithMeta = (
          file: string,
          absPath: string,
          boundaryRoot?: string,
          expectedIdentity?: FileIdentity | null,
        ): Effect.Effect<
          {
            readonly text: string;
            readonly hasBom: boolean;
            readonly baseHash: string;
            readonly identity: FileIdentity;
          },
          LspFileError
        > => {
          const readRes = readRegularFileWithMeta(absPath, MAX_CODE_FILE_BYTES, file, {
            ...(boundaryRoot !== undefined ? { boundaryRoot } : {}),
            ...(expectedIdentity !== undefined ? { expectedIdentity } : {}),
          });
          if (Result.isFailure(readRes)) {
            return Effect.fail(new LspFileError({ file, reason: readRes.failure.message }));
          }
          const decoded = decodeUtf8LogicalText(readRes.success.bytes, { fatal: false });
          return Effect.succeed({
            text: decoded.text,
            hasBom: decoded.hasBom,
            baseHash: decoded.rawSha256,
            identity: readRes.success.identity,
          });
        };

        /** The text of a regular source file that tsc is to see as open (rejects FIFOs, symlinks, directories, and >2 MiB files). */
        const readSource = (file: string, absPath: string): Effect.Effect<string, LspFileError> =>
          Effect.map(readSourceWithMeta(file, absPath), (r) => r.text);

        const emitDocNotification = Effect.fnUntraced(function* (
          transport: LspTransport,
          file: string,
          notification: LspDocNotification | undefined,
        ) {
          if (!notification || !isLspSyncedFile(file)) return;
          yield* transport.notify(notification.method, notification.params);
        });

        const openAnchor = Effect.fnUntraced(function* (transport: LspTransport, relFile: string) {
          const absPath = resolve(projectRoot, relFile);
          if (!existsSync(absPath)) return;
          const uri = pathToFileURL(absPath).href;
          const prev = docTable.get(relFile);
          if (prev.kind === "anchor-only" || (prev.kind === "editor-open" && prev.isAnchor)) {
            return;
          }
          const loaded =
            prev.kind === "closed" ? yield* readSourceWithMeta(relFile, absPath) : null;
          const trans = transitionOpenAnchor(prev, {
            uri,
            languageId: languageIdOf(absPath),
            diskText: loaded?.text ?? "",
            ...(loaded !== null ? { hasBom: loaded.hasBom } : {}),
          });
          docTable.set(relFile, trans.state);
          yield* emitDocNotification(transport, relFile, trans.notification);
        });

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

        /**
         * Asks tsc for the diagnostics of one file and records its answer as what it is, however late that comes
         * and whoever still waits for it: the diagnostics, or none for a file that tsc refuses. A tsc that ended
         * gave no answer, so what it answered before stands until its successor is asked.
         */
        const askDiagnostics = (
          server: ActiveServer,
          file: string,
        ): Effect.Effect<DiagnosticsAnswer> =>
          server.transport
            .request("textDocument/diagnostic", { textDocument: { uri: uriOfFile(file) } })
            .pipe(
              Effect.map((raw) => {
                const items =
                  Predicate.isObject(raw) && "items" in raw && Array.isArray(raw.items)
                    ? (raw.items as readonly RawLspDiagnostic[])
                    : [];
                diagnosticsByFile.set(
                  file,
                  items
                    .filter((d) => (d.severity ?? 1) <= 2)
                    .map((d) => ({
                      file,
                      line: d.range.start.line + 1,
                      column: d.range.start.character + 1,
                      endLine: d.range.end.line + 1,
                      endColumn: d.range.end.character + 1,
                      severity: d.severity === 2 ? ("warning" as const) : ("error" as const),
                      ...(d.code !== undefined && {
                        code:
                          d.source !== undefined && d.source !== "ts"
                            ? String(d.code)
                            : `TS${d.code}`,
                      }),
                      ...(d.source !== undefined && { source: d.source }),
                      message: d.message,
                    })),
                );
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

        /**
         * Asks tsc for the diagnostics of every source file and publishes together what it answered within the
         * response deadline, however the pull ends, then fails if a file got no answer. tsc goes on with such a
         * file, and its request publishes the answer as it arrives.
         */
        const pullDiagnosticsWith = Effect.fn("ProjectLsp.pullDiagnostics")(function* (
          server: ActiveServer,
        ): Effect.fn.Return<readonly CodeDiagnostic[], LspError> {
          const tsFiles = discoverProjectSourceFiles(projectRoot);
          // Ensure any newly created project folder (e.g., plugins/ or scripts/) has an open anchor.
          for (const anchor of discoverProjectAnchors(projectRoot, tsFiles)) {
            const currentState = docTable.get(anchor);
            if (currentState.kind === "closed") {
              yield* withDocumentLock(anchor, openAnchor(server.transport, anchor));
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
                    ...controlledContentFiles.filter((f) => existsSync(resolve(projectRoot, f))),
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
              Predicate.isObject(raw) && "pipe" in raw && Predicate.isString(raw.pipe)
                ? raw.pipe
                : null;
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
                  Effect.tapError((error) =>
                    Effect.sync(() => transport.giveUp(failed(error).reason)),
                  ),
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
                  duration: Duration.millis(Math.min(responseDeadlineMs, lookupDeadlineMs)),
                  orElse: () => {
                    const handshakeDeadlineMs = Math.min(responseDeadlineMs, lookupDeadlineMs);
                    const error = new LspClosedError({
                      reason: `opening a TS 7 API session timed out after ${handshakeDeadlineMs}ms`,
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

          const server: ActiveServer = {
            transport,
            mapperEnabled,
            diagnosticRequests: yield* FiberMap.make<string, DiagnosticsAnswer>(),
            apiSessions,
            lookups,
          };
          // Replay all tracked `anchor-only` and `editor-open` documents onto the fresh `tsc --lsp`.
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
              const diskText = yield* readSource(entry.file, absPath);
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
          const files = discoverProjectSourceFiles(projectRoot);
          for (const anchor of discoverProjectAnchors(projectRoot, files)) {
            yield* withDocumentLock(anchor, openAnchor(transport, anchor));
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

        const isServerClosed = (server: ActiveServer): boolean =>
          Deferred.isDoneUnsafe(server.transport.exited) ||
          server.apiSessions.state._tag === "Closed";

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
            yield* ScopedCache.invalidateWhen(
              server.apiSessions,
              key,
              (cached) => cached === session,
            );
          }
        });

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

        const refScanSemaphore = Semaphore.makeUnsafe(1);

        const mapDiskError = (error: DiskSnapshotError | LspExecutableError) =>
          error._tag === "LspExecutableError"
            ? error
            : new LspProtocolError({
                method: "diskScanner",
                code: -32603,
                detail: error.message,
              });

        const withIsolatedDiskSnapshot = <A>(
          run: (
            snapshot: import("./tsApi").TsSnapshot,
            tsApi: TsApiModules,
            signal: AbortSignal,
          ) => Promise<A>,
        ): Effect.Effect<A, LspError> =>
          Effect.gen(function* () {
            let current = diskSnapshotSession;
            if (current === null) {
              const childScope = yield* Scope.fork(lspScope);
              const created = yield* acquireDiskSnapshotSession({
                projectRoot,
                executable: resolved.executable,
              }).pipe(
                Scope.provide(childScope),
                Effect.mapError(mapDiskError),
                Effect.onError((cause) =>
                  Scope.close(childScope, Exit.failCause(cause)).pipe(Effect.ignore),
                ),
              );
              current = { session: created, scope: childScope };
              diskSnapshotSession = current;
            }
            const diskTsconfigs = discoverDiskSnapshotTsconfigs(projectRoot);
            const controller = new AbortController();
            return yield* current.session
              .withSnapshot(diskTsconfigs, (snapshot, diskTsApi) =>
                Effect.tryPromise({
                  try: () => run(snapshot, diskTsApi, controller.signal),
                  catch: (error) =>
                    new LspProtocolError({
                      method: "diskScanner",
                      code: -32603,
                      detail: error instanceof Error ? error.message : String(error),
                    }),
                }),
              )
              .pipe(
                Effect.onInterrupt(() => Effect.sync(() => controller.abort())),
                Effect.mapError((error) =>
                  error._tag === "LspProtocolError" ? error : mapDiskError(error),
                ),
                Effect.onError((cause) =>
                  Effect.gen(function* () {
                    if (Cause.hasInterruptsOnly(cause)) return;
                    if (diskSnapshotSession === current) {
                      diskSnapshotSession = null;
                    }
                    yield* Scope.close(current.scope, Exit.failCause(cause)).pipe(Effect.ignore);
                  }),
                ),
              );
          });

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
            controlledContentFiles.length > 0 ||
            docTable.replayEntries().some((entry) => isContentMappedFile(entry.file));
          const useIsolatedDiskScanner =
            controlledMapperActive &&
            hasActiveContentMapping &&
            !options.loadTsApi &&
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
                  ? withIsolatedDiskSnapshot((snapshot, diskTsApi, signal) =>
                      scanCodeReferencesInSnapshot({
                        projectRoot,
                        tsApi: diskTsApi,
                        snapshot,
                        revision: targetRevision,
                        epoch: targetEpoch,
                        engineDirs,
                        toDisplayPath: toDisplayFsPath,
                        context: ctx,
                        syncedConfigHashes: baselineConfig,
                        signal,
                      }),
                    )
                  : withServer((server) =>
                      Effect.gen(function* () {
                        const [key, session] = yield* getApiSession(server);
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
                              toDisplayPath: toDisplayFsPath,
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
                            const diskRead = readRegularFileUtf8(
                              absPath,
                              MAX_CODE_FILE_BYTES,
                              relFile,
                            );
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
                              toDisplayPath: toDisplayFsPath,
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
                        yield* publishRefLifecycle(
                          "stale",
                          "Code reference scan cancelled",
                          "idle",
                        );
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
          if (
            !refScanEnabled ||
            activeTickets.size > 0 ||
            !refLspReady ||
            refNotifyFailure !== null
          ) {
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

        /** Puts a server into service: whoever waits for one gets it. */
        const publish = Effect.fnUntraced(function* (server: ActiveServer) {
          yield* Ref.set(activeRef, server);
          yield* SubscriptionRef.update(lspGeneration, (g) => g + 1);
          yield* SubscriptionRef.set(state, { status: "ready" });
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
          yield* Deferred.succeed(yield* Ref.get(readyRef), server);
        });

        /** Takes the server out of service: whoever asks from now on waits for the next one. */
        const withdraw = Effect.gen(function* () {
          yield* Ref.set(activeRef, null);
          yield* Ref.set(readyRef, yield* Deferred.make<ActiveServer, LspError>());
          refEpoch += 1;
          activeTickets.clear();
          refLspReady = false;
          bumpLiveOverlay();
          yield* FiberHandle.clear(refScanHandle);
          yield* publishRefLifecycle("unavailable", "LSP restarting or stopped");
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
        const applyControlledConfig = Effect.fnUntraced(function* () {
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
            options.allowedMapperDirs !== undefined
              ? { allowedMapperDirs: options.allowedMapperDirs }
              : undefined,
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
          const reason = setup.audit.violations
            .map((v) => `${v.configPath}: ${v.reason}`)
            .join("; ");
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

        const runServer = Effect.fnUntraced(function* (): Effect.fn.Return<
          LspClosedError,
          LspError,
          Scope.Scope
        > {
          const prevMode = controlledMapperActive;
          const configSetup = yield* applyControlledConfig();
          const mapperEnabled = configSetup.mode === "controlled-mapper";
          if (prevMode !== mapperEnabled) {
            bumpLiveOverlay();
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
        if (Result.isSuccess(resolvedResult)) {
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
                    yield* Deferred.fail(
                      gate,
                      new LspClosedError({ reason: "LSP service shut down" }),
                    );
                    return;
                  }
                  const error = Cause.squash(cause);
                  const reason = error instanceof Error ? error.message : String(error);
                  log.error("TypeScript LSP unavailable: {error}", { error: Cause.pretty(cause) });
                  refEpoch += 1;
                  activeTickets.clear();
                  refLspReady = false;
                  yield* FiberHandle.clear(refScanHandle);
                  yield* publishRefLifecycle("unavailable", reason);
                  yield* SubscriptionRef.set(state, { status: "unavailable", reason });
                  yield* Deferred.failCause(gate, cause);
                }),
              ),
            ),
          );
        }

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
              controlledMapperActive &&
              !options.loadTsApi &&
              discoverDiskSnapshotTsconfigs(projectRoot).length > 0;
            const scanned = yield* refScanSemaphore.withPermit(
              useIsolatedOverlay
                ? withIsolatedDiskSnapshot(async (baseSnapshot, diskTsApi, signal) => {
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
                        toDisplayPath: toDisplayFsPath,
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
                        toDisplayPath: toDisplayFsPath,
                        context: ctx,
                        syncedConfigHashes: baselineConfig,
                        signal,
                      });
                    } finally {
                      await overlaySnapshot.dispose().catch(() => undefined);
                    }
                  })
                : withServer((server) =>
                    Effect.gen(function* () {
                      const [key, session] = yield* getApiSession(server);
                      const result = yield* session.withSnapshot((snapshot, signal) =>
                        scanCodeReferencesInSnapshot({
                          projectRoot,
                          tsApi,
                          snapshot,
                          revision: targetRevision,
                          epoch: targetEpoch,
                          engineDirs,
                          toDisplayPath: toDisplayFsPath,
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

        const dirtyManagedBuffers = (): ReadonlyMap<string, string> => docTable.dirtyManagedFiles();
        const activeManagedBuffers = () => docTable.activeManagedFiles();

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
          yield* getServer();
          if (activeTickets.size > 0) {
            return yield* SubscriptionRef.get(codeReferences);
          }
          refNotifyFailure = null;
          yield* FiberHandle.clear(refScanHandle);
          const targetRevision = refSemanticRevision;
          const targetEpoch = refEpoch;
          return yield* runReferenceScanOnce(targetRevision, targetEpoch);
        });

        const verifyCodeReferencesFresh = Effect.fn("ProjectLsp.verifyCodeReferencesFresh")(
          function* (snapshotOverride?: TsCodeRefSnapshot): Effect.fn.Return<DiskFreshnessResult> {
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
                yield* publishRefLifecycle(
                  "stale",
                  "code reference snapshot is behind current sync state",
                );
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
                refScanEnabled &&
                activeTickets.size === 0 &&
                refLspReady &&
                refNotifyFailure === null;
              const activity: CodeRefScanActivity =
                refScanEnabled && refLspReady && refNotifyFailure === null ? "scanning" : "idle";
              yield* publishRefLifecycle("stale", diskCheck.reason, activity);
              if (canRescan) {
                yield* scheduleCodeRefScan;
              }
            }
            return diskCheck;
          },
        );

        const notifyFilesChanged = Effect.fn("ProjectLsp.notifyFilesChanged")(function* (
          changes: readonly WatchedFileChange[],
        ): Effect.fn.Return<void, LspError> {
          if (changes.length === 0) return;
          const runNotify = Effect.gen(function* () {
            const initialResolved = yield* Effect.forEach(changes, (change) =>
              resolveContainedPath("workspace/didChangeWatchedFiles", change.file).pipe(
                Effect.map((absPath) => ({ ...change, absPath, uri: pathToFileURL(absPath).href })),
              ),
            );
            // Capture pre-notification hashes of config files (including `extends` closure) BEFORE
            // evaluating mapper triggers or advancing `syncedConfigHashes`.
            const preNotifyConfigs = collectConfigFileHashes(projectRoot).fileHashes;
            const tablesSchemaRel = readProjectContentLayout(projectRoot)
              .tablesSchemaFile.replaceAll("\\", "/")
              .replace(/^\.\//, "");
            const mayAffectMapper =
              contentMapperWanted &&
              initialResolved.some(({ file }) => {
                const clean = file.replaceAll("\\", "/").replace(/^\.\//, "");
                return (
                  isContentMappedFile(clean) ||
                  isResolutionConfigFile(clean) ||
                  clean in syncedConfigHashes ||
                  clean in preNotifyConfigs ||
                  clean === tablesSchemaRel
                );
              });
            const mapperSetup = mayAffectMapper ? yield* applyControlledConfig() : null;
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
              const rel = file.replaceAll("\\", "/").replace(/^\.\//, "");
              if (
                isResolutionConfigFile(rel) ||
                rel in syncedConfigHashes ||
                rel in preNotifyConfigs
              ) {
                notifiedConfigFiles.add(rel);
                if (isResolutionConfigFile(rel) && rel !== "package.json") {
                  notifiedTsconfig = true;
                }
              }
            }
            yield* withServer((server) =>
              Effect.gen(function* () {
                if (mayAffectMapper && server.mapperEnabled !== controlledMapperActive) {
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
                  yield* withDocumentLock(
                    file,
                    Effect.gen(function* () {
                      const prev = docTable.get(file);
                      if (prev.kind === "closed") return;
                      const deleted = kind === "deleted" || !existsSync(absPath);
                      const loaded = deleted ? null : yield* readSourceWithMeta(file, absPath);
                      const diskText = loaded === null ? null : loaded.text;
                      const diskHash = loaded === null ? null : loaded.baseHash;
                      const trans = transitionDiskChanged(prev, {
                        diskText,
                        diskHash,
                        ...(loaded !== null ? { hasBom: loaded.hasBom } : {}),
                      });
                      docTable.set(file, trans.state);
                      yield* emitDocNotification(server.transport, file, trans.notification);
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
                yield* pullDiagnosticsWith(server);
              }),
            );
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
          });
          if (!refScanEnabled) {
            yield* runNotify;
            return;
          }
          yield* withSyncBatch(
            Effect.gen(function* () {
              refNotifyFailure = null;
              yield* runNotify.pipe(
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

        const refreshDiagnostics = Effect.fn("ProjectLsp.refreshDiagnostics")(function* () {
          const runRefresh = withServer((server) => pullDiagnosticsWith(server));
          if (!refScanEnabled) {
            return yield* runRefresh;
          }
          return yield* withSyncBatch(
            Effect.gen(function* () {
              refNotifyFailure = null;
              return yield* runRefresh.pipe(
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

        const workspaceSymbols = Effect.fn("ProjectLsp.workspaceSymbols")(function* (
          query: string,
        ): Effect.fn.Return<readonly CodeSymbol[], LspError> {
          return yield* withServer((server) =>
            request(server.transport, "workspace/symbol", { query }).pipe(
              Effect.map((raw): readonly CodeSymbol[] => {
                if (!Array.isArray(raw)) return [];
                const symbols: CodeSymbol[] = [];
                for (const entry of raw as readonly RawLspSymbol[]) {
                  const file = toDisplayPath(entry.location.uri);
                  if (
                    file === null ||
                    file.startsWith(".takten/") ||
                    file.includes("/node_modules/")
                  ) {
                    continue;
                  }
                  const line = entry.location.range.start.line + 1;
                  const column = entry.location.range.start.character + 1;
                  const preview = readPreviewLine(toAbsolutePath(file), line);
                  const isComponent =
                    preview !== undefined &&
                    /\bdefine(?:Component|Tag|Relation)\s*\(/.test(preview);
                  symbols.push({
                    name: entry.name,
                    kind: isComponent ? "component" : mapSymbolKind(entry.kind),
                    ...(entry.containerName ? { container: entry.containerName } : {}),
                    file,
                    line,
                    column,
                  });
                }
                return symbols;
              }),
            ),
          );
        });

        const previewLineFor = (file: string, line1Based: number): string | undefined => {
          const docKey = canonicalizeDocumentKey(file).docKey;
          const openState = docTable.get(docKey);
          if (openState.kind === "editor-open") {
            const line = openState.text.split(/\r?\n/)[line1Based - 1]?.trim();
            return line && line.length > 0 ? line : undefined;
          }
          return readPreviewLine(toAbsolutePath(file), line1Based);
        };

        const mapLocations = (raw: unknown): readonly CodeLocation[] => {
          const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
          const locations: CodeLocation[] = [];
          const seen = new Set<string>();
          for (const item of list as readonly (RawLspLocation | RawLspLocationLink)[]) {
            const uri = "uri" in item ? item.uri : item.targetUri;
            const range =
              "range" in item ? item.range : (item.targetSelectionRange ?? item.targetRange);
            const file = toDisplayPath(uri);
            if (file === null || file.startsWith(".takten/")) continue;
            const line = range.start.line + 1;
            const column = range.start.character + 1;
            const key = `${file}:${line}:${column}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const preview = previewLineFor(file, line);
            locations.push({
              file,
              line,
              column,
              ...(preview !== undefined && { preview }),
            });
          }
          return locations;
        };

        const definition = Effect.fn("ProjectLsp.definition")(function* (
          file: string,
          line: number,
          column: number,
        ): Effect.fn.Return<readonly CodeLocation[], LspError> {
          const absPath = yield* resolveContainedPath("textDocument/definition", file);
          return yield* withServer((server) =>
            request(server.transport, "textDocument/definition", {
              textDocument: { uri: pathToFileURL(absPath).href },
              position: { line: line - 1, character: column - 1 },
            }).pipe(Effect.map(mapLocations)),
          );
        });

        const references = Effect.fn("ProjectLsp.references")(function* (
          file: string,
          line: number,
          column: number,
        ): Effect.fn.Return<readonly CodeLocation[], LspError> {
          const absPath = yield* resolveContainedPath("textDocument/references", file);
          return yield* withServer((server) =>
            request(server.transport, "textDocument/references", {
              textDocument: { uri: pathToFileURL(absPath).href },
              position: { line: line - 1, character: column - 1 },
              context: { includeDeclaration: true },
            }).pipe(Effect.map(mapLocations)),
          );
        });

        const hover = Effect.fn("ProjectLsp.hover")(function* (
          file: string,
          line: number,
          column: number,
        ): Effect.fn.Return<CodeHover | null, LspError> {
          const absPath = yield* resolveContainedPath("textDocument/hover", file);
          return yield* withServer((server) =>
            request(server.transport, "textDocument/hover", {
              textDocument: { uri: pathToFileURL(absPath).href },
              position: { line: line - 1, character: column - 1 },
            }).pipe(Effect.map(parseHover)),
          );
        });

        const lookupComponent = Effect.fn("ProjectLsp.lookupComponent")(function* (
          componentName: string,
        ): Effect.fn.Return<ResolvedComponent | null, LspError> {
          if (!Result.isSuccess(tsApiResult)) return yield* tsApiResult.failure;
          const tsApi = tsApiResult.success;
          return yield* withServer((server) =>
            Effect.gen(function* () {
              const [key, session] = yield* getApiSession(server);
              const found = yield* session.withSnapshot((snapshot, signal) =>
                findComponentInLsp(
                  {
                    tsApi,
                    snapshot,
                    ecsDirs,
                    toDisplayPath: toDisplayFsPath,
                    signal,
                  },
                  componentName,
                ),
              );
              if (server.lookups.session === key) server.lookups.suspect = false;
              return found;
            }),
          );
        });

        const findComponent = Effect.fn("ProjectLsp.findComponent")(function* (
          componentName: string,
        ): Effect.fn.Return<CodeComponentInfo, LspError> {
          const found = yield* lookupComponent(componentName);
          if (!found) return { component: componentName, definition: null, fieldTypes: {} };
          return {
            component: componentName,
            definition: found.location,
            fieldTypes: found.fieldTypes,
          };
        });

        const componentReferences = Effect.fn("ProjectLsp.componentReferences")(function* (
          componentName: string,
        ): Effect.fn.Return<readonly CodeLocation[], LspError> {
          const found = yield* lookupComponent(componentName);
          if (!found) return [];
          return yield* references(found.location.file, found.location.line, found.location.column);
        });

        const currentPid = () =>
          Ref.get(activeRef).pipe(Effect.map((active) => active?.transport.pid ?? null));

        const killServerForTest = Effect.fn("ProjectLsp.killServerForTest")(function* () {
          const current = yield* Ref.get(activeRef);
          if (current) yield* current.transport.kill();
        });

        // --- Phase 2 Interactive Document Lifecycle & LSP Providers ---

        const isRawLspPos = (
          value: unknown,
        ): value is { readonly line: number; readonly character: number } =>
          Predicate.isObject(value) &&
          typeof value["line"] === "number" &&
          typeof value["character"] === "number";

        const isRawLspRange = (value: unknown): value is RawLspRange =>
          Predicate.isObject(value) && isRawLspPos(value["start"]) && isRawLspPos(value["end"]);

        const rawSpanToCodeSpan = (range: RawLspRange): CodeSpan => ({
          startLine: range.start.line + 1,
          startColumn: range.start.character + 1,
          endLine: range.end.line + 1,
          endColumn: range.end.character + 1,
        });

        const extractMarkup = (raw: unknown): string | undefined => {
          if (typeof raw === "string") {
            const trimmed = raw.trim();
            return trimmed.length > 0 ? trimmed : undefined;
          }
          if (Array.isArray(raw)) {
            const joined = raw
              .map((part) => {
                if (typeof part === "string") return part;
                if (Predicate.isObject(part) && "value" in part && typeof part.value === "string") {
                  const lang =
                    "language" in part && typeof part.language === "string" ? part.language : "";
                  return lang ? `\`\`\`${lang}\n${part.value}\n\`\`\`` : part.value;
                }
                return "";
              })
              .filter(Boolean)
              .join("\n\n")
              .trim();
            return joined.length > 0 ? joined : undefined;
          }
          if (Predicate.isObject(raw) && "value" in raw && typeof raw.value === "string") {
            const trimmed = raw.value.trim();
            return trimmed.length > 0 ? trimmed : undefined;
          }
          return undefined;
        };

        const mapTextEdits = (raw: unknown): readonly CodeTextEdit[] | undefined => {
          if (!Array.isArray(raw) || raw.length === 0) return undefined;
          const out: CodeTextEdit[] = [];
          for (const edit of raw) {
            if (
              Predicate.isObject(edit) &&
              isRawLspRange(edit["range"]) &&
              typeof edit["newText"] === "string"
            ) {
              out.push({
                range: rawSpanToCodeSpan(edit["range"]),
                newText: edit["newText"],
              });
            }
          }
          return out.length > 0 ? out : undefined;
        };

        const resolvePolicyPath = (
          method: string,
          file: string,
        ): Effect.Effect<
          {
            readonly canonicalFile: string;
            readonly absPath: string;
            readonly readOnly: boolean;
            readonly hasSymlink: boolean;
            readonly identity: FileIdentity | null;
            readonly boundaryRoot?: string;
          },
          LspProtocolError
        > => {
          if (file.startsWith("engine/")) {
            const engineCheck = resolveEngineReadPath(realEngineRoot, file);
            if (Result.isFailure(engineCheck)) {
              return Effect.fail(
                new LspProtocolError({
                  method,
                  code: -32602,
                  detail: engineCheck.failure.message,
                }),
              );
            }
            const st = lstatSync(engineCheck.success, { bigint: true, throwIfNoEntry: false });
            const identity =
              st && !st.isSymbolicLink() && (st.isFile() || st.isDirectory())
                ? { dev: st.dev, ino: st.ino }
                : null;
            const rel = inside(realEngineRoot, engineCheck.success);
            const canonicalFile =
              rel !== null ? `engine/${rel.normalize("NFC")}` : file.normalize("NFC");
            return Effect.succeed({
              canonicalFile,
              absPath: engineCheck.success,
              readOnly: true,
              hasSymlink: false,
              identity,
              boundaryRoot: realEngineRoot,
            });
          }
          const checked = checkProjectPath(projectRoot, file, "read");
          if (Result.isFailure(checked)) {
            return Effect.fail(
              new LspProtocolError({
                method,
                code: -32602,
                detail: checked.failure.message,
              }),
            );
          }
          return Effect.succeed({
            canonicalFile: checked.success.canonicalPath,
            absPath: checked.success.absPath,
            readOnly: checked.success.readOnly,
            hasSymlink: checked.success.hasSymlink,
            identity: checked.success.identity,
            boundaryRoot: checked.success.realRoot,
          });
        };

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
                      discoverProjectSourceFiles(projectRoot),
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

        const documentState = (file: string): Effect.Effect<LspDocState> =>
          Effect.sync(() => docTable.get(canonicalizeDocumentKey(file).docKey));

        const openDocument = Effect.fn("ProjectLsp.openDocument")(function* (
          file: string,
          sessionId: string,
          openOptions?: { readonly forceReadOnly?: boolean },
        ): Effect.fn.Return<LspOpenDocumentResult, LspError> {
          const { canonicalFile, absPath, readOnly, identity, boundaryRoot } =
            yield* resolvePolicyPath("textDocument/didOpen", file);
          const docKey = canonicalizeDocumentKey(canonicalFile).docKey;
          // Strictly await server readiness OUTSIDE `withDocumentLock` (`serverReady -> documentLock`),
          // preventing lock-order inversion against `initializeServer` opening project anchors.
          const needsLspServer =
            isTsLspFile(docKey) || (contentMapperWanted && isContentMappedFile(docKey));
          const readyServer = needsLspServer ? yield* getServer() : yield* Ref.get(activeRef);

          return yield* withDocumentLock(
            docKey,
            Effect.gen(function* () {
              const forceReadOnly = Boolean(openOptions?.forceReadOnly || readOnly);
              const uri = pathToFileURL(absPath).href;

              const server = (yield* Ref.get(activeRef)) ?? readyServer;
              const gen = yield* SubscriptionRef.get(lspGeneration);

              const prev = docTable.get(docKey);
              const readLoaded =
                prev.kind === "editor-open"
                  ? {
                      text: prev.text,
                      hasBom: prev.hasBom,
                      baseHash: prev.baseHash,
                      identity: prev.identity ?? identity,
                    }
                  : yield* readSourceWithMeta(docKey, absPath, boundaryRoot, identity);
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
                yield* emitDocNotification(server.transport, docKey, trans.notification).pipe(
                  Effect.catchTag("LspClosedError", () => Effect.void),
                );
              }
              if (server !== null && isLspSyncedFile(docKey)) {
                yield* scheduleSingleFileDiagnostics(server, docKey);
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
          return yield* withDocumentLock(
            file,
            Effect.gen(function* () {
              const gen = yield* SubscriptionRef.get(lspGeneration);
              if (!file.startsWith("engine/")) {
                const writeCheck = checkProjectPath(projectRoot, file, "write");
                if (Result.isFailure(writeCheck)) {
                  const cur = docTable.get(canonicalizeDocumentKey(file).docKey);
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
              const docKey = canonicalizeDocumentKey(file).docKey;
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
                  ...(res.currentVersion !== undefined
                    ? { currentVersion: res.currentVersion }
                    : {}),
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
              if (isLspSyncedFile(docKey)) {
                if (isTsLspFile(docKey)) bumpLiveOverlay();
                const server = yield* getServer();
                const activeGen = yield* SubscriptionRef.get(lspGeneration);
                yield* emitDocNotification(server.transport, docKey, res.notification).pipe(
                  Effect.catchTag("LspClosedError", () => Effect.void),
                );
                yield* scheduleSingleFileDiagnostics(server, docKey);
                if (isContentMappedFile(docKey)) {
                  yield* scheduleContentImpactDiagnostics(server, docKey);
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
          return yield* withDocumentLock(
            file,
            Effect.gen(function* () {
              const gen = yield* SubscriptionRef.get(lspGeneration);
              if (file.startsWith("engine/")) {
                return { ok: false as const, reason: "read-only" as const, lspGeneration: gen };
              }
              const writeCheck = checkProjectPath(projectRoot, file, "write");
              if (Result.isFailure(writeCheck)) {
                return { ok: false as const, reason: "read-only" as const, lspGeneration: gen };
              }
              const docKey = canonicalizeDocumentKey(writeCheck.success.canonicalPath).docKey;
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
          return yield* withDocumentLock(
            file,
            Effect.gen(function* () {
              const docKey = canonicalizeDocumentKey(file).docKey;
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
                bumpLiveOverlay();
              }
              const server = yield* Ref.get(activeRef);
              if (server !== null && res.notification && isLspSyncedFile(docKey)) {
                yield* emitDocNotification(server.transport, docKey, res.notification).pipe(
                  Effect.catchTag("LspClosedError", () => Effect.void),
                );
                yield* scheduleSingleFileDiagnostics(server, docKey);
                if (isContentMappedFile(docKey)) {
                  yield* scheduleContentImpactDiagnostics(server, docKey);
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
          return yield* withDocumentLock(
            file,
            Effect.gen(function* () {
              const gen = yield* SubscriptionRef.get(lspGeneration);
              const docKey = canonicalizeDocumentKey(file).docKey;
              const prev = docTable.get(docKey);
              if (prev.kind !== "editor-open") {
                return { ok: false as const, reason: "not-open" as const, lspGeneration: gen };
              }
              if (prev.ownerSessionId === "" || prev.ownerSessionId !== sessionId) {
                return { ok: false as const, reason: "read-only" as const, lspGeneration: gen };
              }
              const { absPath, boundaryRoot, identity } = yield* resolvePolicyPath(
                "textDocument/revert",
                docKey,
              );
              const loaded = yield* readSourceWithMeta(docKey, absPath, boundaryRoot, identity);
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
                bumpLiveOverlay();
              }
              const server = yield* Ref.get(activeRef);
              if (server !== null && res.notification && isLspSyncedFile(docKey)) {
                yield* emitDocNotification(server.transport, docKey, res.notification).pipe(
                  Effect.catchTag("LspClosedError", () => Effect.void),
                );
                yield* scheduleSingleFileDiagnostics(server, docKey);
                if (isContentMappedFile(docKey)) {
                  yield* scheduleContentImpactDiagnostics(server, docKey);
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
          return yield* withDocumentLock(
            file,
            Effect.gen(function* () {
              const docKey = canonicalizeDocumentKey(file).docKey;
              docTable.removeViewer(docKey, sessionId);
              const remainingViewers = docTable.viewersOf(docKey).size;
              const prev = docTable.get(docKey);
              let diskText: string | null = null;
              if (prev.kind === "editor-open" && prev.isAnchor) {
                const absPath = toAbsolutePath(docKey);
                if (existsSync(absPath)) {
                  diskText = yield* readSource(docKey, absPath).pipe(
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
                bumpLiveOverlay();
              }
              const server = yield* Ref.get(activeRef);
              if (server !== null && trans.notification && isLspSyncedFile(docKey)) {
                yield* emitDocNotification(server.transport, docKey, trans.notification).pipe(
                  Effect.catchTag("LspClosedError", () => Effect.void),
                );
                const keepDiagnostics =
                  existsSync(toAbsolutePath(docKey)) &&
                  (isTsLspFile(docKey)
                    ? discoverProjectSourceFiles(projectRoot).includes(docKey)
                    : diskText !== null ||
                      (controlledMapperActive && controlledContentFiles.includes(docKey)));
                if (keepDiagnostics) {
                  yield* scheduleSingleFileDiagnostics(server, docKey);
                } else {
                  diagnosticsByFile.delete(docKey);
                  yield* publishDiagnostics;
                }
                if (isContentMappedFile(docKey)) {
                  yield* scheduleContentImpactDiagnostics(server, docKey);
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

        const withVersionedRequest = <T>(
          file: string,
          docVersion: number,
          reqGen: number,
          run: (server: ActiveServer, uri: string) => Effect.Effect<T, LspError>,
        ): Effect.Effect<LspVersionedOutcome<T>, LspError> =>
          Effect.gen(function* () {
            const preCheck = yield* withDocumentLock(
              file,
              Effect.gen(function* () {
                const activeGen = yield* SubscriptionRef.get(lspGeneration);
                if (activeGen !== reqGen) {
                  return { stale: true as const, lspGeneration: activeGen };
                }
                const docKey = canonicalizeDocumentKey(file).docKey;
                const st = docTable.get(docKey);
                if (st.kind !== "editor-open" || st.version !== docVersion) {
                  return {
                    stale: true as const,
                    lspGeneration: activeGen,
                    ...(st.kind === "editor-open" ? { currentVersion: st.version } : {}),
                  };
                }
                const server = yield* Ref.get(activeRef);
                if (server === null) {
                  return {
                    stale: true as const,
                    lspGeneration: activeGen,
                    currentVersion: st.version,
                  };
                }
                return { stale: false as const, docKey, server, uri: st.uri };
              }),
            );
            if (preCheck.stale) {
              return {
                status: "stale" as const,
                ...(preCheck.currentVersion !== undefined
                  ? { currentVersion: preCheck.currentVersion }
                  : {}),
                lspGeneration: preCheck.lspGeneration,
              };
            }
            const result = yield* run(preCheck.server, preCheck.uri);
            return yield* withDocumentLock(
              file,
              Effect.gen(function* () {
                const postGen = yield* SubscriptionRef.get(lspGeneration);
                const after = docTable.get(preCheck.docKey);
                if (
                  postGen !== reqGen ||
                  after.kind !== "editor-open" ||
                  after.version !== docVersion
                ) {
                  return {
                    status: "stale" as const,
                    ...(after.kind === "editor-open" ? { currentVersion: after.version } : {}),
                    lspGeneration: postGen,
                  };
                }
                return {
                  status: "ok" as const,
                  docVersion,
                  lspGeneration: reqGen,
                  result,
                };
              }),
            );
          });

        const mapInteractiveLocations = (raw: unknown): readonly LspLocationResult[] => {
          const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
          const locations: LspLocationResult[] = [];
          const seen = new Set<string>();
          for (const item of list as readonly (RawLspLocation | RawLspLocationLink)[]) {
            const isLink = "targetUri" in item;
            const uri = isLink ? item.targetUri : item.uri;
            const range = rawSpanToCodeSpan(isLink ? item.targetRange : item.range);
            const selectionRange =
              isLink && item.targetSelectionRange
                ? rawSpanToCodeSpan(item.targetSelectionRange)
                : undefined;
            const originSelectionRange =
              isLink && "originSelectionRange" in item && isRawLspRange(item.originSelectionRange)
                ? rawSpanToCodeSpan(item.originSelectionRange)
                : undefined;
            const file = toDisplayPath(uri);
            if (file === null) continue;
            let readOnly = false;
            if (file.startsWith("engine/")) {
              readOnly = true;
            } else {
              const checked = checkProjectPath(projectRoot, file, "read");
              if (Result.isFailure(checked)) continue;
              readOnly = checked.success.readOnly;
            }
            const key = `${file}:${range.startLine}:${range.startColumn}:${range.endLine}:${range.endColumn}`;
            if (seen.has(key)) continue;
            seen.add(key);
            const preview = previewLineFor(file, range.startLine);
            locations.push({
              file,
              range,
              ...(selectionRange !== undefined ? { selectionRange } : {}),
              ...(originSelectionRange !== undefined ? { originSelectionRange } : {}),
              ...(preview !== undefined ? { preview } : {}),
              readOnly,
            });
          }
          return locations;
        };

        const completion = Effect.fn("ProjectLsp.completion")(function* (
          file: string,
          line: number,
          column: number,
          docVersion: number,
          reqGen: number,
          context?: LspCompletionContext,
        ): Effect.fn.Return<LspVersionedOutcome<LspCompletionResult>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/completion", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
              ...(context !== undefined
                ? {
                    context: {
                      triggerKind: context.triggerKind ?? 1,
                      ...(context.triggerCharacter !== undefined
                        ? { triggerCharacter: context.triggerCharacter }
                        : {}),
                    },
                  }
                : {}),
            }).pipe(
              Effect.map((raw): LspCompletionResult => {
                const isIncomplete =
                  Predicate.isObject(raw) && "isIncomplete" in raw
                    ? Boolean(raw.isIncomplete)
                    : false;
                const rawItems: readonly unknown[] = Array.isArray(raw)
                  ? raw
                  : Predicate.isObject(raw) && "items" in raw && Array.isArray(raw.items)
                    ? raw.items
                    : [];
                const items: LspCompletionItem[] = [];
                for (const entry of rawItems) {
                  if (!Predicate.isObject(entry) || typeof entry["label"] !== "string") continue;
                  const labelDetails = Predicate.isObject(entry["labelDetails"])
                    ? (entry["labelDetails"] as Record<string, unknown>)
                    : undefined;
                  const rawEdit = Predicate.isObject(entry["textEdit"])
                    ? (entry["textEdit"] as Record<string, unknown>)
                    : undefined;
                  let textEdit: LspCompletionItem["textEdit"];
                  if (rawEdit && typeof rawEdit["newText"] === "string") {
                    if (isRawLspRange(rawEdit["insert"]) && isRawLspRange(rawEdit["replace"])) {
                      textEdit = {
                        insert: rawSpanToCodeSpan(rawEdit["insert"]),
                        replace: rawSpanToCodeSpan(rawEdit["replace"]),
                        newText: rawEdit["newText"],
                      };
                    } else if (isRawLspRange(rawEdit["range"])) {
                      const span = rawSpanToCodeSpan(rawEdit["range"]);
                      textEdit = { insert: span, replace: span, newText: rawEdit["newText"] };
                    }
                  }
                  const tags = Array.isArray(entry["tags"]) ? entry["tags"] : [];
                  const deprecated = Boolean(entry["deprecated"]) || tags.includes(1);
                  const documentation = extractMarkup(entry["documentation"]);
                  const additionalTextEdits = mapTextEdits(entry["additionalTextEdits"]);
                  items.push({
                    label: entry["label"],
                    ...(typeof labelDetails?.["detail"] === "string"
                      ? { labelDetail: labelDetails["detail"] }
                      : {}),
                    ...(typeof labelDetails?.["description"] === "string"
                      ? { labelDescription: labelDetails["description"] }
                      : {}),
                    kind: typeof entry["kind"] === "number" ? entry["kind"] : 1,
                    ...(typeof entry["detail"] === "string" ? { detail: entry["detail"] } : {}),
                    ...(documentation !== undefined ? { documentation } : {}),
                    ...(typeof entry["sortText"] === "string"
                      ? { sortText: entry["sortText"] }
                      : {}),
                    ...(typeof entry["filterText"] === "string"
                      ? { filterText: entry["filterText"] }
                      : {}),
                    ...(typeof entry["insertText"] === "string"
                      ? { insertText: entry["insertText"] }
                      : {}),
                    ...(entry["insertTextFormat"] === 1 || entry["insertTextFormat"] === 2
                      ? { insertTextFormat: entry["insertTextFormat"] }
                      : {}),
                    ...(entry["preselect"] === true ? { preselect: true } : {}),
                    ...(deprecated ? { deprecated: true } : {}),
                    ...(Array.isArray(entry["commitCharacters"])
                      ? {
                          commitCharacters: entry["commitCharacters"].filter(
                            (c): c is string => typeof c === "string",
                          ),
                        }
                      : {}),
                    ...(textEdit !== undefined ? { textEdit } : {}),
                    ...(additionalTextEdits !== undefined ? { additionalTextEdits } : {}),
                    raw: entry,
                  });
                }
                return { isIncomplete, items };
              }),
            ),
          );
        });

        const completionResolve = Effect.fn("ProjectLsp.completionResolve")(function* (
          rawItem: unknown,
          docVersion: number,
          reqGen: number,
          file?: string,
        ): Effect.fn.Return<LspVersionedOutcome<LspResolvedCompletion>, LspError> {
          const checkStale = Effect.gen(function* () {
            const activeGen = yield* SubscriptionRef.get(lspGeneration);
            if (activeGen !== reqGen) return { stale: true as const, lspGeneration: activeGen };
            if (file !== undefined) {
              const st = docTable.get(file);
              if (st.kind !== "editor-open" || st.version !== docVersion) {
                return {
                  stale: true as const,
                  lspGeneration: activeGen,
                  ...(st.kind === "editor-open" ? { currentVersion: st.version } : {}),
                };
              }
            }
            return { stale: false as const, lspGeneration: activeGen };
          });
          const pre = yield* checkStale;
          if (pre.stale) {
            return {
              status: "stale" as const,
              ...(pre.currentVersion !== undefined ? { currentVersion: pre.currentVersion } : {}),
              lspGeneration: pre.lspGeneration,
            };
          }
          const server = yield* Ref.get(activeRef);
          if (server === null) {
            return { status: "stale" as const, lspGeneration: pre.lspGeneration };
          }
          const resolvedItem = yield* request(server.transport, "completionItem/resolve", rawItem);
          const post = yield* checkStale;
          if (post.stale) {
            return {
              status: "stale" as const,
              ...(post.currentVersion !== undefined ? { currentVersion: post.currentVersion } : {}),
              lspGeneration: post.lspGeneration,
            };
          }
          const obj = Predicate.isObject(resolvedItem)
            ? (resolvedItem as Record<string, unknown>)
            : {};
          const documentation = extractMarkup(obj["documentation"]);
          const additionalTextEdits = mapTextEdits(obj["additionalTextEdits"]);
          return {
            status: "ok" as const,
            docVersion,
            lspGeneration: reqGen,
            result: {
              ...(typeof obj["detail"] === "string" ? { detail: obj["detail"] } : {}),
              ...(documentation !== undefined ? { documentation } : {}),
              ...(additionalTextEdits !== undefined ? { additionalTextEdits } : {}),
            },
          };
        });

        const signatureHelp = Effect.fn("ProjectLsp.signatureHelp")(function* (
          file: string,
          line: number,
          column: number,
          docVersion: number,
          reqGen: number,
          context?: LspSignatureHelpContext,
        ): Effect.fn.Return<LspVersionedOutcome<LspSignatureHelp | null>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/signatureHelp", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
              ...(context !== undefined
                ? {
                    context: {
                      triggerKind: context.triggerKind ?? 1,
                      ...(context.triggerCharacter !== undefined
                        ? { triggerCharacter: context.triggerCharacter }
                        : {}),
                      isRetrigger: Boolean(context.isRetrigger),
                    },
                  }
                : {}),
            }).pipe(
              Effect.map((raw): LspSignatureHelp | null => {
                if (!Predicate.isObject(raw) || !Array.isArray(raw["signatures"])) return null;
                const signatures = (raw["signatures"] as readonly unknown[])
                  .filter(Predicate.isObject)
                  .map((sig) => {
                    const params = Array.isArray(sig["parameters"])
                      ? (sig["parameters"] as readonly unknown[])
                          .filter(Predicate.isObject)
                          .map((param) => {
                            const rawLabel = param["label"];
                            const label: string | readonly [number, number] =
                              Array.isArray(rawLabel) &&
                              rawLabel.length === 2 &&
                              typeof rawLabel[0] === "number" &&
                              typeof rawLabel[1] === "number"
                                ? [rawLabel[0], rawLabel[1]]
                                : typeof rawLabel === "string"
                                  ? rawLabel
                                  : "";
                            const doc = extractMarkup(param["documentation"]);
                            return { label, ...(doc !== undefined ? { documentation: doc } : {}) };
                          })
                      : [];
                    const doc = extractMarkup(sig["documentation"]);
                    return {
                      label: typeof sig["label"] === "string" ? sig["label"] : "",
                      ...(doc !== undefined ? { documentation: doc } : {}),
                      parameters: params,
                      ...(typeof sig["activeParameter"] === "number"
                        ? { activeParameter: sig["activeParameter"] }
                        : {}),
                    };
                  });
                if (signatures.length === 0) return null;
                return {
                  signatures,
                  activeSignature:
                    typeof raw["activeSignature"] === "number" ? raw["activeSignature"] : 0,
                  activeParameter:
                    typeof raw["activeParameter"] === "number" ? raw["activeParameter"] : 0,
                };
              }),
            ),
          );
        });

        const hoverInteractive = Effect.fn("ProjectLsp.hoverInteractive")(function* (
          file: string,
          line: number,
          column: number,
          docVersion: number,
          reqGen: number,
        ): Effect.fn.Return<LspVersionedOutcome<LspHoverResult | null>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/hover", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
            }).pipe(
              Effect.map((raw): LspHoverResult | null => {
                if (!Predicate.isObject(raw)) return null;
                const contents = extractMarkup(raw["contents"]);
                if (!contents) return null;
                const range = isRawLspRange(raw["range"])
                  ? rawSpanToCodeSpan(raw["range"])
                  : undefined;
                return { contents, ...(range !== undefined ? { range } : {}) };
              }),
            ),
          );
        });

        const definitionInteractive = Effect.fn("ProjectLsp.definitionInteractive")(function* (
          file: string,
          line: number,
          column: number,
          docVersion: number,
          reqGen: number,
        ): Effect.fn.Return<LspVersionedOutcome<readonly LspLocationResult[]>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/definition", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
            }).pipe(Effect.map(mapInteractiveLocations)),
          );
        });

        const typeDefinition = Effect.fn("ProjectLsp.typeDefinition")(function* (
          file: string,
          line: number,
          column: number,
          docVersion: number,
          reqGen: number,
        ): Effect.fn.Return<LspVersionedOutcome<readonly LspLocationResult[]>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/typeDefinition", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
            }).pipe(Effect.map(mapInteractiveLocations)),
          );
        });

        const referencesInteractive = Effect.fn("ProjectLsp.referencesInteractive")(function* (
          file: string,
          line: number,
          column: number,
          docVersion: number,
          reqGen: number,
        ): Effect.fn.Return<LspVersionedOutcome<readonly LspLocationResult[]>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/references", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
              context: { includeDeclaration: true },
            }).pipe(Effect.map(mapInteractiveLocations)),
          );
        });

        const mapDocumentSymbols = (raw: unknown): readonly LspDocumentSymbol[] => {
          if (!Array.isArray(raw)) return [];
          const out: LspDocumentSymbol[] = [];
          for (const item of raw) {
            if (!Predicate.isObject(item) || typeof item["name"] !== "string") continue;
            if (isRawLspRange(item["range"]) && isRawLspRange(item["selectionRange"])) {
              const children = Array.isArray(item["children"])
                ? mapDocumentSymbols(item["children"])
                : undefined;
              out.push({
                name: item["name"],
                ...(typeof item["detail"] === "string" && item["detail"].length > 0
                  ? { detail: item["detail"] }
                  : {}),
                kind: typeof item["kind"] === "number" ? item["kind"] : 13,
                range: rawSpanToCodeSpan(item["range"]),
                selectionRange: rawSpanToCodeSpan(item["selectionRange"]),
                ...(children && children.length > 0 ? { children } : {}),
              });
            } else if (
              Predicate.isObject(item["location"]) &&
              isRawLspRange((item["location"] as Record<string, unknown>)["range"])
            ) {
              const span = rawSpanToCodeSpan(
                (item["location"] as Record<string, unknown>)["range"] as RawLspRange,
              );
              out.push({
                name: item["name"],
                kind: typeof item["kind"] === "number" ? item["kind"] : 13,
                range: span,
                selectionRange: span,
              });
            }
          }
          return out;
        };

        const documentSymbols = Effect.fn("ProjectLsp.documentSymbols")(function* (
          file: string,
          docVersion: number,
          reqGen: number,
        ): Effect.fn.Return<LspVersionedOutcome<readonly LspDocumentSymbol[]>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/documentSymbol", {
              textDocument: { uri },
            }).pipe(Effect.map(mapDocumentSymbols)),
          );
        });

        const prepareRename = Effect.fn("ProjectLsp.prepareRename")(function* (
          file: string,
          line: number,
          column: number,
          docVersion: number,
          reqGen: number,
        ): Effect.fn.Return<LspVersionedOutcome<LspPrepareRenameResult | null>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/prepareRename", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
            }).pipe(
              Effect.catchTag("LspProtocolError", () => Effect.succeed(null)),
              Effect.map((raw): LspPrepareRenameResult | null => {
                if (!Predicate.isObject(raw)) return null;
                if (isRawLspRange(raw["range"])) {
                  const range = rawSpanToCodeSpan(raw["range"]);
                  const placeholder =
                    typeof raw["placeholder"] === "string" ? raw["placeholder"] : "";
                  return { range, placeholder };
                }
                if (isRawLspRange(raw)) {
                  const range = rawSpanToCodeSpan(raw);
                  return { range, placeholder: "" };
                }
                return null;
              }),
            ),
          );
        });

        const rename = Effect.fn("ProjectLsp.rename")(function* (
          file: string,
          line: number,
          column: number,
          newName: string,
          docVersion: number,
          reqGen: number,
        ): Effect.fn.Return<LspVersionedOutcome<LspWorkspaceEdit | null>, LspError> {
          return yield* withVersionedRequest(file, docVersion, reqGen, (server, uri) =>
            request(server.transport, "textDocument/rename", {
              textDocument: { uri },
              position: { line: line - 1, character: column - 1 },
              newName,
            }).pipe(
              Effect.map((raw): LspWorkspaceEdit | null => {
                if (!Predicate.isObject(raw)) return null;
                const byUri = new Map<string, CodeTextEdit[]>();
                const pushEdits = (
                  targetUri: string,
                  edits: readonly CodeTextEdit[] | undefined,
                ) => {
                  if (!edits || edits.length === 0) return;
                  const list = byUri.get(targetUri) ?? [];
                  list.push(...edits);
                  byUri.set(targetUri, list);
                };
                if (Predicate.isObject(raw["changes"])) {
                  for (const [targetUri, rawEdits] of Object.entries(
                    raw["changes"] as Record<string, unknown>,
                  )) {
                    pushEdits(targetUri, mapTextEdits(rawEdits));
                  }
                }
                if (Array.isArray(raw["documentChanges"])) {
                  for (const change of raw["documentChanges"]) {
                    if (
                      Predicate.isObject(change) &&
                      Predicate.isObject(change["textDocument"]) &&
                      typeof (change["textDocument"] as Record<string, unknown>)["uri"] === "string"
                    ) {
                      pushEdits(
                        (change["textDocument"] as Record<string, unknown>)["uri"] as string,
                        mapTextEdits(change["edits"]),
                      );
                    }
                  }
                }
                if (byUri.size === 0) return null;
                const files: LspRenameFileEdit[] = [];
                for (const [targetUri, edits] of byUri) {
                  const display = toDisplayPath(targetUri);
                  if (display === null) {
                    files.push({ file: targetUri, externalOrProtected: true, edits });
                    continue;
                  }
                  if (display.startsWith("engine/")) {
                    files.push({ file: display, externalOrProtected: true, edits });
                    continue;
                  }
                  const writeCheck = checkProjectPath(projectRoot, display, "write");
                  files.push({
                    file: display,
                    externalOrProtected: Result.isFailure(writeCheck),
                    edits,
                  });
                }
                return { files };
              }),
            ),
          );
        });

        return ProjectLsp.of({
          projectRoot,
          version: resolved.version,
          source: resolved.source,
          state,
          contentMapperStatus,
          stateStream: SubscriptionRef.changes(state),
          ready: getServer().pipe(Effect.asVoid),
          diagnostics,
          diagnosticStream: SubscriptionRef.changes(diagnostics),
          codeReferences,
          codeReferenceStream: SubscriptionRef.changes(codeReferences),
          acquireSyncBatch,
          withSyncBatch,
          setReferenceScanContext,
          scanCodeReferences,
          verifyCodeReferencesFresh,
          notifyFilesChanged,
          refreshDiagnostics,
          workspaceSymbols,
          definition,
          references,
          hover,
          findComponent,
          componentReferences,
          lspGeneration,
          lspGenerationStream: SubscriptionRef.changes(lspGeneration),
          externalDocStream: Stream.fromPubSub(externalDocPubSub),
          withDocumentLock,
          canonicalizeDocumentKey,
          documentState,
          openDocument,
          changeDocument,
          takeOverDocument,
          markDocumentSaved,
          revertDocument,
          migrateSession,
          ensureLiveOverlayReferences,
          getLiveOverlayState,
          dirtyManagedBuffers,
          activeManagedBuffers,
          closeDocument,
          closeSession,
          completion,
          completionResolve,
          signatureHelp,
          hoverInteractive,
          definitionInteractive,
          typeDefinition,
          referencesInteractive,
          documentSymbols,
          prepareRename,
          rename,
          currentPid,
          killServerForTest,
        });
      }),
    );
}
