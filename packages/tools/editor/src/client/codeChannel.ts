import type { CompactBranch, CompactMessage, CompactPart, CompactParts } from "@takten/i18n";
import { restoreMainTableRows } from "@takten/tables";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { Result, Schema } from "effect";

import type { CodeMessage } from "../page";
import {
  EMPTY_CONTENT_META,
  EMPTY_CONTENT_SNAPSHOT,
  type ContentMeta,
  type EditorContentSnapshot,
  type EditorContentStateResponse,
} from "../contentTypes";
import { imports } from "./imports";
import { Store, type Observable } from "./store";
import { UserError } from "./userError";

const CODE_WS_PROTOCOL = "engine-code";

/** Atomic verified content payload (`meta` + `snapshot`) for one generation of `/api/content/state`. */
export interface VerifiedContent {
  readonly buildId: string;
  readonly version: number;
  readonly meta: ContentMeta;
  readonly snapshot: EditorContentSnapshot;
}

/** Discriminated lifecycle of `/api/content/state` so callers never mistake an unverified initial failure for an empty project. */
export type ContentLoadState =
  | { readonly status: "pending" }
  | ({ readonly status: "ready" } & VerifiedContent)
  | {
      readonly status: "error";
      readonly error: string;
      readonly lastValid?: VerifiedContent;
    };

/**
 * Coordinates server-initiated `"reload"` messages with active local view drafts (`TableView`,
 * `CatalogView`, etc.) so uncommitted/submitting/conflicted edits are never lost to a hard reload.
 */
export class ReloadGate {
  readonly pendingReload = new Store<{ readonly pending: boolean }>({ pending: false });
  private readonly guards = new Set<() => boolean>();
  private handler: () => void = () => location.reload();

  registerGuard(guard: () => boolean): () => void {
    this.guards.add(guard);
    return () => {
      this.guards.delete(guard);
      this.notifyChanged();
    };
  }

  hasActiveDraft(): boolean {
    for (const guard of this.guards) {
      if (guard()) return true;
    }
    return false;
  }

  notifyChanged(): void {
    if (this.pendingReload.state.pending && !this.hasActiveDraft()) {
      this.reloadNow();
    }
  }

  setHandler(handler: () => void): void {
    this.handler = handler;
  }

  requestReload(): void {
    if (this.hasActiveDraft()) {
      this.pendingReload.set({ pending: true });
      return;
    }
    this.reloadNow();
  }

  reloadNow(): void {
    if (this.pendingReload.state.pending) {
      this.pendingReload.set({ pending: false });
    }
    this.handler();
  }
}

const NonEmptyColNameSchema = Schema.String.check(Schema.isMinLength(1));
const KeyScalarKindSchema = Schema.Literals(["int", "string"]);

const ColumnOnlyForRuleSchema = Schema.Struct({
  column: NonEmptyColNameSchema,
  values: Schema.Array(Schema.Union([Schema.String, Schema.Finite, Schema.Boolean])).check(
    Schema.isMinLength(1),
  ),
  required: Schema.optionalKey(Schema.Boolean),
});

const MainTableAddressingSpecSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("key"),
    column: NonEmptyColNameSchema,
    keyType: KeyScalarKindSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("constants"),
    keyColumn: NonEmptyColNameSchema,
    valueColumn: Schema.optionalKey(NonEmptyColNameSchema),
  }),
  Schema.Struct({
    kind: Schema.Literal("compositeKey"),
    columns: Schema.TupleWithRest(Schema.Tuple([NonEmptyColNameSchema, NonEmptyColNameSchema]), [
      NonEmptyColNameSchema,
    ]),
    keyTypes: Schema.Array(KeyScalarKindSchema),
  }).check(Schema.makeFilter((v) => v.keyTypes.length === v.columns.length)),
  Schema.Struct({
    kind: Schema.Literal("groupBy"),
    columns: Schema.TupleWithRest(Schema.Tuple([NonEmptyColNameSchema]), [NonEmptyColNameSchema]),
    groupTypes: Schema.Array(KeyScalarKindSchema),
  }).check(Schema.makeFilter((v) => v.groupTypes.length === v.columns.length)),
]);

const TableListItemMetaSchema = Schema.Struct({
  kind: Schema.String,
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  enumValues: Schema.optionalKey(Schema.Array(Schema.String)),
  refTable: Schema.optionalKey(Schema.String),
  assetKind: Schema.optionalKey(Schema.String),
});

const TableColumnMetaSchema = Schema.Struct({
  name: Schema.String,
  kind: Schema.String,
  optional: Schema.Boolean,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  enumValues: Schema.optionalKey(Schema.Array(Schema.String)),
  refTable: Schema.optionalKey(Schema.String),
  assetKind: Schema.optionalKey(Schema.String),
  messageParams: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  min: Schema.optionalKey(Schema.Finite),
  max: Schema.optionalKey(Schema.Finite),
  isDevNote: Schema.optionalKey(Schema.Boolean),
  onlyFor: Schema.optionalKey(ColumnOnlyForRuleSchema),
  item: Schema.optionalKey(TableListItemMetaSchema),
});

const TableMetaSchema = Schema.Struct({
  name: Schema.String,
  file: Schema.String,
  subpackage: Schema.NullOr(Schema.String),
  boundToNameList: Schema.Boolean,
  mode: Schema.optionalKey(MainTableAddressingSpecSchema),
  columns: Schema.Array(TableColumnMetaSchema),
});

const I18nMetaSchema = Schema.Struct({
  dir: Schema.String,
  source: Schema.String,
  sourceFile: Schema.String,
  locales: Schema.Array(Schema.String),
  files: Schema.Record(Schema.String, Schema.String),
  targetOverlays: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
});

const ContentMetaSchema = Schema.Struct({
  tables: Schema.Array(TableMetaSchema),
  i18n: Schema.NullOr(I18nMetaSchema),
});

const NumberStyleSchema = Schema.Struct({
  minDecimals: Schema.optionalKey(Schema.Int),
  maxDecimals: Schema.optionalKey(Schema.Int),
  percent: Schema.optionalKey(Schema.Boolean),
  grouping: Schema.optionalKey(Schema.Boolean),
});

const DateStyleSchema = Schema.Struct({
  date: Schema.optionalKey(Schema.Literals(["short", "medium", "long"])),
  time: Schema.optionalKey(Schema.Literals(["short", "medium"])),
  utc: Schema.optionalKey(Schema.Boolean),
});

const CompactPartsSchema: Schema.Codec<CompactParts> = Schema.Array(
  Schema.suspend((): Schema.Codec<CompactPart> => CompactPartSchema),
);

const CompactBranchSchema: Schema.Codec<CompactBranch> = Schema.Tuple([
  Schema.String,
  CompactPartsSchema,
]);

const CompactPartSchema: Schema.Codec<CompactPart> = Schema.Union([
  Schema.String,
  Schema.Tuple([Schema.Literal(1), Schema.String]),
  Schema.Tuple([Schema.Literal(2), Schema.String]),
  Schema.Tuple([Schema.Literal(2), Schema.String, NumberStyleSchema]),
  Schema.Tuple([Schema.Literal(3), Schema.String, DateStyleSchema]),
  Schema.Tuple([Schema.Literal(4), Schema.String, Schema.Array(CompactBranchSchema)]),
  Schema.Tuple([Schema.Literal(5), Schema.String, Schema.Array(CompactBranchSchema)]),
]);

const CompactMessageSchema: Schema.Codec<CompactMessage> = Schema.Union([
  Schema.String,
  CompactPartsSchema,
]);

const CompactCatalogSchema = Schema.Record(Schema.String, CompactMessageSchema);
const RowRecordSchema = Schema.Record(Schema.String, Schema.Unknown);
const MainTableRowsEnvelopeSchema = Schema.Struct({
  rows: Schema.Array(RowRecordSchema),
});
const MainTableEntrySchema = Schema.Union([
  MainTableRowsEnvelopeSchema,
  Schema.Record(Schema.String, RowRecordSchema),
]);

export const EditorContentSnapshotSchema = Schema.Struct({
  bridgeContractHash: Schema.String,
  mainTables: Schema.Record(Schema.String, MainTableEntrySchema),
  subpackageTables: Schema.Record(Schema.String, Schema.String),
  runtimeTables: Schema.Record(Schema.String, Schema.Array(RowRecordSchema)),
  sourceLocale: Schema.NullOr(Schema.String),
  sourceCatalog: Schema.NullOr(CompactCatalogSchema),
  localeCatalogs: Schema.Record(Schema.String, CompactCatalogSchema),
  localePayloads: Schema.Record(Schema.String, Schema.String),
  runtimeMessages: Schema.Record(Schema.String, Schema.Record(Schema.String, Schema.String)),
  subpackages: Schema.Record(Schema.String, Schema.String),
  assetSubpackages: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  sceneSubpackages: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
});

const EditorContentStateResponseSchema = Schema.Struct({
  buildId: Schema.String.check(Schema.isMinLength(1)),
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  meta: ContentMetaSchema,
  snapshot: EditorContentSnapshotSchema,
});

const decodeContentStateResponse = Schema.decodeUnknownResult(EditorContentStateResponseSchema, {
  onExcessProperty: "error",
});

/**
 * Owns a SINGLE atomic `Store<ContentLoadState>` for `/api/content/state` (`meta` + `snapshot`).
 * `meta` and `snapshot` are lightweight derived read-only `Observable` views over that single store,
 * guaranteeing zero cross-store tearing, rejecting build-mismatched payloads via `onBuildMismatch`,
 * and blocking data-dependent entrypoints (`PlayRun`) when no verified snapshot exists yet.
 */
export class ContentStateSync {
  readonly state = new Store<ContentLoadState>({ status: "pending" });
  readonly meta: Observable<ContentMeta>;
  readonly snapshot: Observable<EditorContentSnapshot>;
  private requestSeq = 0;
  private version = -1;
  private expectedBuildId: string | null;

  constructor(
    private readonly fetchState: () => Promise<unknown>,
    private readonly onError: (error: unknown) => void,
    options: {
      readonly buildId?: string | null;
      readonly onBuildMismatch?: () => void;
    } = {},
  ) {
    this.expectedBuildId = options.buildId && options.buildId.length > 0 ? options.buildId : null;
    this.onBuildMismatch = options.onBuildMismatch;
    this.meta = {
      get state() {
        return currentMeta();
      },
      subscribe: (listener) => this.state.subscribe(listener),
    };
    this.snapshot = {
      get state() {
        return currentSnapshot();
      },
      subscribe: (listener) => this.state.subscribe(listener),
    };
    const currentMeta = (): ContentMeta => {
      const s = this.state.state;
      if (s.status === "ready") return s.meta;
      if (s.status === "error" && s.lastValid) return s.lastValid.meta;
      return EMPTY_CONTENT_META;
    };
    const currentSnapshot = (): EditorContentSnapshot => {
      const s = this.state.state;
      if (s.status === "ready") return s.snapshot;
      if (s.status === "error" && s.lastValid) return s.lastValid.snapshot;
      return EMPTY_CONTENT_SNAPSHOT;
    };
  }

  private readonly onBuildMismatch: (() => void) | undefined;

  /** Returns verified `{ buildId, version, meta, snapshot }` from a single generation, or throws `UserError`. */
  requireContent(): VerifiedContent {
    const current = this.state.state;
    if (current.status === "ready") return current;
    if (current.status === "error" && current.lastValid) return current.lastValid;
    if (current.status === "error") {
      throw new UserError("Failed to load project content snapshot", current.error);
    }
    throw new UserError("Project content snapshot is still loading", "Please retry shortly");
  }

  requireSnapshot(): EditorContentSnapshot {
    return this.requireContent().snapshot;
  }

  async refresh(): Promise<void> {
    const seq = ++this.requestSeq;
    try {
      const raw = await this.fetchState();
      if (seq !== this.requestSeq) return;
      const decoded = decodeContentStateResponse(raw);
      if (Result.isFailure(decoded)) {
        throw new Error(`invalid /api/content/state payload: ${String(decoded.failure)}`);
      }
      const parsed: EditorContentStateResponse = decoded.success;
      // If the server published a newer page build while this tab was alive/disconnected,
      // defer/trigger reload and NEVER feed incompatible newer data into the old page App!
      if (this.expectedBuildId !== null && parsed.buildId !== this.expectedBuildId) {
        this.onBuildMismatch?.();
        return;
      }
      if (parsed.version < this.version) {
        return;
      }
      for (const table of parsed.meta.tables) {
        if (table.subpackage !== null || table.mode === undefined) continue;
        if (!Object.hasOwn(parsed.snapshot.mainTables, table.name)) {
          throw new Error(
            `invalid /api/content/state payload: missing main table "${table.name}" in snapshot`,
          );
        }
        restoreMainTableRows(table.mode, parsed.snapshot.mainTables[table.name]!);
      }
      if (this.expectedBuildId === null) {
        this.expectedBuildId = parsed.buildId;
      }
      this.version = parsed.version;
      this.state.set({
        status: "ready",
        buildId: parsed.buildId,
        version: parsed.version,
        meta: parsed.meta,
        snapshot: parsed.snapshot,
      });
    } catch (error) {
      if (seq !== this.requestSeq) return;
      const prev = this.state.state;
      const lastValid: VerifiedContent | undefined =
        prev.status === "ready"
          ? {
              buildId: prev.buildId,
              version: prev.version,
              meta: prev.meta,
              snapshot: prev.snapshot,
            }
          : prev.status === "error"
            ? prev.lastValid
            : undefined;
      this.state.set({
        status: "error",
        error: error instanceof Error ? error.message : String(error),
        ...(lastValid ? { lastValid } : {}),
      });
      this.onError(error);
    }
  }
}

export interface CodeTreeChanges {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export interface CodeChannelHandlers {
  /** Bearer token authenticating `/_editor/code` via `Sec-WebSocket-Protocol` (never URL query). */
  readonly token?: string;
  /** Unique build ID embedded into the current page; any mismatch from WS handshake triggers `onReload`. */
  readonly buildId?: string | null;
  readonly onContentUpdated: () => void;
  readonly onReload: () => void;
  readonly onTreeChanges?: (changes: CodeTreeChanges) => void;
  readonly onDesktopChange?: (isDesktop: boolean) => void;
  readonly onDesktopMenu?: (command: string) => void;
  readonly createSocket?: (url: URL, protocols?: string | string[]) => WebSocket;
  readonly baseRetryMs?: number;
  readonly maxRetryMs?: number;
}

/** Reactive desktop-mode status pushed by `/_editor/code` (`false` in Web mode). */
export const desktopChannel = new Store<{ readonly isDesktop: boolean }>({ isDesktop: false });

const desktopMenuListeners = new Set<(command: string) => void>();
const codeTreeListeners = new Set<(changes: CodeTreeChanges) => void>();
const codeContentListeners = new Set<() => void>();

/** Subscribes to workspace code tree deltas pushed over `/_editor/code`. */
export function subscribeCodeTreeChanges(listener: (changes: CodeTreeChanges) => void): () => void {
  codeTreeListeners.add(listener);
  return () => {
    codeTreeListeners.delete(listener);
  };
}

/** Subscribes to workspace code/content rebuild notifications pushed over `/_editor/code`. */
export function subscribeCodeContentUpdated(listener: () => void): () => void {
  codeContentListeners.add(listener);
  return () => {
    codeContentListeners.delete(listener);
  };
}

/** Returns whether `/_editor/code` authenticated this page as running inside the desktop shell. */
export function isDesktopCodeChannel(): boolean {
  return desktopChannel.state.isDesktop;
}

/** Subscribes to native shell menu commands arriving over `/_editor/code` (never fires in Web mode). */
export function subscribeDesktopMenu(listener: (command: string) => void): () => void {
  desktopMenuListeners.add(listener);
  return () => {
    desktopMenuListeners.delete(listener);
  };
}

/**
 * Subscribes to `/_editor/code` for build handshake, reload, hot-refresh, refused-import, tree delta, and build error signals.
 * Reconnects with capped backoff on disconnect, detects missed reloads via `buildId` handshake mismatch
 * (routing through `onReload` / `ReloadGate`), and re-fetches `/api/content/state` only when the build still matches.
 */
export function followCode(
  shell: { set(patch: { readonly code: { readonly error: string | null } | null }): void },
  handlers: CodeChannelHandlers,
): () => void {
  const protocols = handlers.token ? wsAuthProtocols(CODE_WS_PROTOCOL, handlers.token) : undefined;
  const createSocket =
    handlers.createSocket ??
    ((url: URL, proto?: string | string[]) =>
      proto ? new WebSocket(url, proto) : new WebSocket(url));
  const baseRetryMs = handlers.baseRetryMs ?? 500;
  const maxRetryMs = handlers.maxRetryMs ?? 5000;
  let knownBuildId = handlers.buildId && handlers.buildId.length > 0 ? handlers.buildId : null;
  let closed = false;
  let connectedOnce = false;
  let pendingReconnectResync = false;
  let delayMs = baseRetryMs;
  let channelIsDesktop = false;
  let socket: WebSocket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    if (closed) return;
    const ws = createSocket(
      new URL("/_editor/code", location.href.replace("http", "ws")),
      protocols ? [...protocols] : undefined,
    );
    socket = ws;
    ws.onopen = () => {
      if (closed || socket !== ws) return;
      delayMs = baseRetryMs;
      if (connectedOnce) {
        // Wait for the server's `{ buildId }` handshake before resyncing content so a missed
        // reload triggers `onReload` instead of feeding incompatible data to the old App.
        pendingReconnectResync = true;
      }
      connectedOnce = true;
    };
    ws.onmessage = ({ data }) => {
      if (closed || socket !== ws) return;
      const message = JSON.parse(data as string) as CodeMessage;
      if (message === "reload") {
        pendingReconnectResync = false;
        handlers.onReload();
        return;
      }
      if ("contentUpdated" in message) {
        if (knownBuildId !== null && message.buildId !== "" && message.buildId !== knownBuildId) {
          pendingReconnectResync = false;
          handlers.onReload();
          return;
        }
        if (message.clearError) shell.set({ code: null });
        handlers.onContentUpdated();
        for (const listener of codeContentListeners) {
          listener();
        }
        return;
      }
      if ("buildId" in message) {
        if (knownBuildId !== null && message.buildId !== "" && message.buildId !== knownBuildId) {
          pendingReconnectResync = false;
          handlers.onReload();
          return;
        }
        if (knownBuildId === null && message.buildId !== "") {
          knownBuildId = message.buildId;
        }
        const nextDesktop = message.desktop === true;
        if (nextDesktop !== channelIsDesktop) {
          channelIsDesktop = nextDesktop;
          desktopChannel.set({ isDesktop: nextDesktop });
          handlers.onDesktopChange?.(nextDesktop);
        }
        if (message.clearError === true) {
          shell.set({ code: null });
        }
        if (pendingReconnectResync) {
          pendingReconnectResync = false;
          handlers.onContentUpdated();
        }
        return;
      }
      if ("type" in message) {
        if (message.type === "desktopMenu" && channelIsDesktop) {
          handlers.onDesktopMenu?.(message.command);
          for (const listener of desktopMenuListeners) {
            listener(message.command);
          }
        }
        return;
      }
      if ("treeChanges" in message) {
        handlers.onTreeChanges?.(message.treeChanges);
        for (const listener of codeTreeListeners) {
          listener(message.treeChanges);
        }
        return;
      }
      if ("refused" in message) {
        imports.set(message);
        return;
      }
      shell.set({ code: message });
    };
    ws.onclose = () => {
      if (closed || socket !== ws) return;
      socket = null;
      const wait = delayMs;
      delayMs = Math.min(maxRetryMs, delayMs * 2);
      timer = setTimeout(connect, wait);
    };
  };

  connect();
  return () => {
    closed = true;
    if (channelIsDesktop) {
      channelIsDesktop = false;
      desktopChannel.set({ isDesktop: false });
      handlers.onDesktopChange?.(false);
    }
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    socket?.close();
    socket = null;
  };
}
