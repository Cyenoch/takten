import type { CompactCatalog } from "@takten/i18n";
import type { MainTableAddressingSpec, MainTableSnapshot } from "@takten/tables";
import type { ColumnOnlyForRule } from "@takten/tables/schema";

export interface TableListItemMeta {
  readonly kind: string;
  readonly min?: number;
  readonly max?: number;
  readonly enumValues?: readonly string[];
  readonly refTable?: string;
  readonly assetKind?: string;
}

export interface TableColumnMeta {
  readonly name: string;
  readonly kind: string;
  readonly optional: boolean;
  readonly title?: string;
  readonly description?: string;
  readonly enumValues?: readonly string[];
  readonly refTable?: string;
  readonly assetKind?: string;
  readonly messageParams?: Readonly<Record<string, string>>;
  readonly min?: number;
  readonly max?: number;
  readonly isDevNote?: boolean;
  readonly onlyFor?: ColumnOnlyForRule;
  readonly item?: TableListItemMeta;
}

export interface TableMeta {
  readonly name: string;
  readonly file: string;
  readonly subpackage: string | null;
  readonly boundToNameList: boolean;
  readonly mode?: MainTableAddressingSpec;
  readonly columns: readonly TableColumnMeta[];
}

export interface I18nMeta {
  readonly dir: string;
  readonly source: string;
  readonly sourceFile: string;
  readonly locales: readonly string[];
  readonly files: Readonly<Record<string, string>>;
  readonly targetOverlays: Readonly<Record<string, Readonly<Record<string, string>>>>;
}

export interface ContentMeta {
  readonly tables: readonly TableMeta[];
  readonly i18n: I18nMeta | null;
}

export interface DataRepairFile {
  readonly path: string;
  readonly kind: "table" | "i18n";
  /** Current on-disk UTF-8 text, or `null` when the file does not exist on disk (`""` means an existing empty file). */
  readonly text: string | null;
  /** Content version (SHA-256 of on-disk text, or `""` when missing) for conflict checks. */
  readonly version: string;
  readonly error?: string;
}

export interface DataRepairState {
  readonly active: boolean;
  readonly reason: string;
  readonly files: readonly DataRepairFile[];
  /** True when another tab or live session already recovered this project (GET `/api/repair/state`). */
  readonly alreadyRecovered?: boolean;
  /** Live workbench URL to redirect to when `alreadyRecovered` is true. */
  readonly redirectUrl?: string;
}

export interface DataRepairSaveFile {
  readonly path: string;
  readonly text: string;
  /** Disk baseline text seen by the editor before this edit (`null` when missing on disk, `""` when existing empty file). */
  readonly expectedText: string | null;
}

export interface DataRepairSaveResponse {
  readonly recovered: boolean;
  readonly redirectUrl?: string;
  readonly state: DataRepairState;
  readonly error?: string;
  readonly conflict?: boolean;
  /** True when another save/recovery is already in flight on the repair server (HTTP 409). */
  readonly busy?: boolean;
  /** True when another tab or live session already recovered this project (HTTP 409; caller's edits were NOT written). */
  readonly alreadyRecovered?: boolean;
  /** True when repair edits were written to disk before workbench startup failed (HTTP 500; refresh baselines from `state`). */
  readonly saved?: boolean;
  readonly files?: readonly string[];
}

export interface EditorContentStateResponse {
  /** Unique identifier of the server build that published this page; mismatch triggers `ReloadGate`. */
  readonly buildId: string;
  readonly version: number;
  readonly meta: ContentMeta;
  readonly snapshot: EditorContentSnapshot;
}

/**
 * Saved project table & i18n runtime snapshot served by `GET /api/content/snapshot`.
 * Used by `EditView` as its baseline (overlaid with unsaved session edits) and frozen into
 * an immutable `RunDataSnapshot` at `PlayRun.open`.
 */
export interface EditorContentSnapshot {
  readonly bridgeContractHash: string;
  /** Main-package table rows keyed by tableName -> rowId -> runtimeRow (without `$row`/`devNote`). */
  readonly mainTables: MainTableSnapshot;
  /** Precompiled JSON payloads for subpackage tables keyed by `@table/<name>.json`. */
  readonly subpackageTables: Readonly<Record<string, string>>;
  /** Canonical runtime row arrays for ALL tables (main + subpackage), for `runContentHash`. */
  readonly runtimeTables: Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;
  /** Source locale tag (e.g. `"zh-CN"`), or null when `takten.json` has no `i18n` config. */
  readonly sourceLocale: string | null;
  /** Precompiled compact catalog for `sourceLocale`. */
  readonly sourceCatalog: CompactCatalog | null;
  /** Precompiled compact catalogs for translation locales keyed by locale tag. */
  readonly localeCatalogs: Readonly<Record<string, CompactCatalog>>;
  /** Serialized JSON strings for translation locales keyed by `@locale/<locale>.json`. */
  readonly localePayloads: Readonly<Record<string, string>>;
  /** Effective raw messages per locale (source + translations), for `runContentHash`. */
  readonly runtimeMessages: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Subpackage assignments for `@table/<name>.json` and `@locale/<locale>.json`. */
  readonly subpackages: Readonly<Record<string, string>>;
  /** Subpackage assignments for loose assets, enforced only in `PlayRun`. */
  readonly assetSubpackages?: Readonly<Record<string, string>>;
  /** Subpackage assignments for deferred scenes keyed by scene file, enforced only in `PlayRun`. */
  readonly sceneSubpackages?: Readonly<Record<string, string>>;
}

export const EMPTY_CONTENT_META: ContentMeta = {
  tables: [],
  i18n: null,
};

/** HTTP header carrying `<sessionId>:<resumeSecret>` proving active `/_editor/lsp` WS ownership on HTTP saves. */
export const LSP_SESSION_HEADER = "x-takten-lsp-session";

export const EMPTY_CONTENT_SNAPSHOT: EditorContentSnapshot = {
  bridgeContractHash: "",
  mainTables: {},
  subpackageTables: {},
  runtimeTables: {},
  sourceLocale: null,
  sourceCatalog: null,
  localeCatalogs: {},
  localePayloads: {},
  runtimeMessages: {},
  subpackages: {},
};
