import { readFileSync } from "node:fs";
import { join } from "node:path";

import type {
  TsApiModules,
  TsChecker,
  TsElementAccessExpression,
  TsExpression,
  TsNode,
  TsProject,
  TsPropertyAccessExpression,
  TsSnapshot,
  TsSourceFile,
  TsSymbol,
  TsType,
} from "../tsApi";
import type {
  CodeLocation,
  CodeRefScanActivity,
  CodeRefSite,
  ReferenceScanContext,
  TableCoverage,
  TsCodeRefSnapshot,
} from "../types";

export const TS_FILE_EXT = /\.(?:[cm]?tsx?)$/;
export const JS_FILE_EXT = /\.(?:[cm]?jsx?)$/;
export const DECL_FILE_EXT = /\.d\.[cm]?ts$/;
export const TSCONFIG_FILE_NAME = /^tsconfig(?:\.[^/]+)?\.json$/;
export const MAPPED_TABLES_FILE = ".takten/.lsp/tables.lsp.ts";
export const isTestSourceFile = (filePath: string): boolean =>
  /(?:^|\/)(?:__tests__|__mocks__)\/|\.(?:test|spec|test-helper)\.[cm]?[jt]sx?$/i.test(filePath);
export const IGNORED_DIRS = new Set(["node_modules", "dist", ".takten", ".git", "releases"]);
export const ALWAYS_SKIPPED_RUNTIME_DIRS = new Set([
  "node_modules",
  ".git",
  ".takten",
  ".agents",
  ".claude",
  ".codex",
  ".vscode",
  ".idea",
  ".cursor",
]);
export const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
export const MAX_EXPANSION = 256;
export const CONTEXTUAL_CONCURRENCY = 8;

/** Semantic diagnostic codes that break module, symbol, or type resolution. */
export const BLOCKING_SEMANTIC_CODES = new Set([
  2304, // Cannot find name
  2305, // Module has no exported member
  2307, // Cannot find module
  2503, // Cannot find namespace
  2552, // Cannot find name (did you mean)
  2614, // Module has no exported member (default)
  2724, // Module has no exported member (did you mean)
  2792, // Cannot find module (moduleResolution)
  6053, // File not found
  6054, // Unsupported file extension
]);

export const TABLES_KEYED_METHODS = new Set(["get", "tryGet", "has"]);
export const TABLES_COLLECTION_METHODS = new Set([
  "all",
  "ids",
  "keys",
  "byGroup",
  "groups",
  "groupKeys",
  "prefix",
  "constants",
  "values",
]);
export const TABLES_SAFE_METHODS = new Set(["load", "isLoaded", "invalidateSubpackage"]);
export const TABLES_METHODS = new Set([
  ...TABLES_KEYED_METHODS,
  "byId",
  ...TABLES_COLLECTION_METHODS,
  ...TABLES_SAFE_METHODS,
]);
export const LOADED_TABLE_SENSITIVE_PROPS = new Set([
  ...TABLES_KEYED_METHODS,
  "byId",
  ...TABLES_COLLECTION_METHODS,
]);
export const LOADED_TABLE_TYPE_NAMES = new Set([
  "LoadedTable",
  "LoadedCompositeTable",
  "LoadedGroupedTable",
  "LoadedConstantsTable",
]);
export const TABLES_SERVICE_TYPE_NAMES = new Set(["TablesApi", "TablesService", "Tables"]);
export const DECODED_TABLE_VIEW_TYPE_NAMES = new Set([
  "DecodedSingleTableView",
  "DecodedCompositeTableView",
  "DecodedGroupedTableView",
  "DecodedConstantsTableView",
]);
export const I18N_SERVICE_TYPE_NAMES = new Set(["I18n", "InternalI18n"]);
export const TEXT_API_TYPE_NAMES = new Set(["TextApi", "MessageSource", "TextService"]);
export const TABLE_REF_TYPE_NAMES = new Set([
  "MainTableRef",
  "SubpackageTableRef",
  "TableRef",
  "MainCompositeTableRef",
  "SubpackageCompositeTableRef",
  "CompositeTableRef",
  "MainGroupedTableRef",
  "SubpackageGroupedTableRef",
  "GroupedTableRef",
  "MainConstantsTableRef",
  "SubpackageConstantsTableRef",
  "ConstantsTableRef",
  "AnyMainTableRef",
  "AnySubpackageTableRef",
  "AnyTableRef",
]);
export const SINGLE_KEY_TABLE_REF_TYPE_NAMES = new Set([
  "MainTableRef",
  "SubpackageTableRef",
  "TableRef",
]);
export const CONSTANTS_TABLE_REF_TYPE_NAMES = new Set([
  "MainConstantsTableRef",
  "SubpackageConstantsTableRef",
  "ConstantsTableRef",
]);
export const I18N_SENSITIVE_PROPS = new Set(["t", "message"]);
export const WEAKMAP_KEY_METHODS = new Set(["get", "has", "set", "delete"]);

export interface ProjectDiskManifest {
  readonly tsFiles: readonly string[];
  readonly jsFiles: readonly string[];
  readonly managedFiles: readonly string[];
  /** All TS module-resolution config files (`tsconfig*.json`, `package.json`, and recursive `extends` targets). */
  readonly configFiles: readonly string[];
  readonly fileHashes: Readonly<Record<string, string>>;
  readonly unreadablePaths: readonly string[];
  readonly i18nDir: string;
  readonly tablesDir: string;
}

export interface CodeReferenceScanOptions {
  readonly projectRoot: string;
  readonly tsApi: TsApiModules;
  readonly snapshot: TsSnapshot;
  readonly revision: number;
  readonly epoch: number;
  readonly engineDirs: {
    readonly i18nDirs: readonly string[];
    readonly textDirs: readonly string[];
    readonly tablesDirs: readonly string[];
  };
  readonly toDisplayPath: (fsPath: string) => string | null;
  readonly context?: ReferenceScanContext;
  /** Config file hashes (`tsconfig*.json`, `package.json`, `.takten/tsconfig*.json`) actually synced to LSP. */
  readonly syncedConfigHashes?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
}

export type ProvenanceResult =
  | { readonly closed: true; readonly values: readonly string[] }
  | { readonly closed: false; readonly reason: string };

export interface MutableTableMeta {
  readonly rowIds: Set<string>;
  readonly columns: Set<string>;
}

export interface SnapshotMetadata {
  readonly knownMessageKeys: Set<string>;
  readonly knownTables: Map<string, MutableTableMeta>;
}

export interface LoadedFile {
  readonly project: TsProject;
  readonly fileName: string;
  readonly display: string;
  readonly sf: TsSourceFile;
}

export type ServiceScopeEntry =
  { readonly scope: "messages" } | { readonly scope: "table-rows"; readonly table?: string };

export interface ServiceHolderInfo {
  readonly entries: readonly ServiceScopeEntry[];
  readonly syms: readonly TsSymbol[];
}

export interface TableSource {
  readonly name: string;
  readonly dynamicKeys: "main" | "subpackage" | undefined;
}

/** A choice can include a local preview or another value with no managed table. */
export interface TableCandidates {
  readonly tables: readonly string[];
  /** True when every alternative resolves to a managed table. */
  readonly complete: boolean;
}

export interface CheckerState {
  readonly checker: TsChecker;
  readonly programUserFiles: Map<string, LoadedFile>;
  readonly programGeneratedFiles: Map<string, LoadedFile>;
  /** A null name denotes a descriptor whose identity escaped before it could be proven. */
  readonly tableRefSymbols: WeakMap<TsSymbol, TableSource | null>;
  readonly tableIdsSymbols: WeakMap<TsSymbol, string[]>;
  readonly declaredKeyLists: WeakMap<TsNode, string>;
  /** A concrete row type shared by multiple tables has no unique owner. */
  readonly rowTypeTables: WeakMap<TsType, string[]>;
  readonly rowIdAliasSymbols: WeakMap<TsSymbol, string[]>;
  readonly messageKeyAliasSymbols: WeakSet<TsSymbol>;
  readonly messageParamsMapSymbols: WeakSet<TsSymbol>;
  readonly aliasTargetCache: WeakMap<TsSymbol, Promise<TsSymbol | null>>;
  readonly tableRefTypeCache: Map<number, Promise<boolean>>;
  readonly i18nTypeCache: Map<number, Promise<boolean>>;
  readonly textApiTypeCache: Map<number, Promise<boolean>>;
  readonly tablesServiceTypeCache: Map<number, Promise<boolean>>;
  readonly loadedTableTypeCache: Map<number, Promise<TableCandidates | undefined>>;
  readonly rowTableNameCache: Map<number, Promise<readonly string[] | undefined>>;
  readonly setMessageSymCache: WeakMap<TsSymbol, Promise<boolean>>;
  readonly asConstBindingSafety: WeakMap<TsSymbol, Promise<boolean>>;
  readonly immutableBindingCache: WeakMap<TsSymbol, Promise<boolean>>;
  readonly implicitArgsBodyCache: WeakMap<TsSymbol, boolean>;
  readonly serviceFieldClasses: Map<TsSymbol, readonly ServiceScopeEntry[]>;
  readonly serviceHolderCtorTypeIds: Set<number>;
  readonly serviceHolderTypeCache: Map<number, Promise<ServiceHolderInfo | null>>;
}

export function createCheckerState(checker: TsChecker): CheckerState {
  return {
    checker,
    programUserFiles: new Map(),
    programGeneratedFiles: new Map(),
    tableRefSymbols: new WeakMap(),
    tableIdsSymbols: new WeakMap(),
    declaredKeyLists: new WeakMap(),
    rowTypeTables: new WeakMap(),
    rowIdAliasSymbols: new WeakMap(),
    messageKeyAliasSymbols: new WeakSet(),
    messageParamsMapSymbols: new WeakSet(),
    aliasTargetCache: new WeakMap(),
    tableRefTypeCache: new Map(),
    i18nTypeCache: new Map(),
    textApiTypeCache: new Map(),
    tablesServiceTypeCache: new Map(),
    loadedTableTypeCache: new Map(),
    rowTableNameCache: new Map(),
    setMessageSymCache: new WeakMap(),
    asConstBindingSafety: new WeakMap(),
    immutableBindingCache: new WeakMap(),
    implicitArgsBodyCache: new WeakMap(),
    serviceFieldClasses: new Map(),
    serviceHolderCtorTypeIds: new Set(),
    serviceHolderTypeCache: new Map(),
  };
}

export function makeLocator(text: string, ast: TsApiModules["ast"]) {
  const lineStarts = ast.computeLineStarts(text);
  const lines = text.split(/\r?\n/);
  return (offset: number): CodeLocation => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const start = lineStarts[mid] ?? 0;
      if (start <= offset) low = mid + 1;
      else high = mid - 1;
    }
    const lineIndex = Math.max(0, high);
    const line = lineIndex + 1;
    const column = offset - (lineStarts[lineIndex] ?? 0) + 1;
    const preview = lines[lineIndex]?.trim();
    return {
      file: "",
      line,
      column,
      ...(preview && preview.length > 0 ? { preview } : {}),
    };
  };
}

export function isConstTypeNode(node: TsNode, ast: TsApiModules["ast"]): boolean {
  return (
    ast.isTypeReferenceNode(node) &&
    ast.isIdentifier(node.typeName) &&
    node.typeName.text === "const"
  );
}

export function isInTypePosition(node: TsNode, ast: TsApiModules["ast"]): boolean {
  let current: TsNode | undefined = node.parent;
  while (current) {
    if (ast.isTypeNode(current)) return true;
    if (
      ast.isInterfaceDeclaration(current) ||
      ast.isTypeAliasDeclaration(current) ||
      ast.isTypeParameterDeclaration(current)
    ) {
      return true;
    }
    if (ast.isImportDeclaration(current) || ast.isExportDeclaration(current)) return true;
    if (ast.isExpression(current) && !ast.isIdentifier(current)) return false;
    current = current.parent;
  }
  return false;
}

export function isDeclarationName(node: TsNode, ast: TsApiModules["ast"]): boolean {
  const parent = node.parent;
  if (!parent) return false;
  if (ast.isVariableDeclaration(parent) && parent.name === node) return true;
  if (ast.isParameterDeclaration(parent) && parent.name === node) return true;
  if (ast.isFunctionDeclaration(parent) && parent.name === node) return true;
  if (ast.isClassDeclaration(parent) && parent.name === node) return true;
  if (
    ast.isImportSpecifier(parent) ||
    ast.isImportClause(parent) ||
    ast.isNamespaceImport(parent)
  ) {
    return true;
  }
  if (ast.isExportSpecifier(parent)) return true;
  if (ast.isBindingElement(parent) && (parent.name === node || parent.propertyName === node)) {
    return true;
  }
  if (ast.isPropertyAssignment(parent) && parent.name === node) return true;
  if (ast.isPropertyDeclaration(parent) && parent.name === node) return true;
  if (ast.isMethodDeclaration(parent) && parent.name === node) return true;
  if (ast.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ast.isEnumMember(parent) && parent.name === node) return true;
  return false;
}

export function staticMemberName(
  node: TsPropertyAccessExpression | TsElementAccessExpression,
  ast: TsApiModules["ast"],
): string | null {
  if (ast.isPropertyAccessExpression(node)) return node.name.text;
  return ast.isStringLiteralLikeNode(node.argumentExpression) ? node.argumentExpression.text : null;
}

export function valueBranches(
  node: TsNode,
  ast: TsApiModules["ast"],
): readonly TsNode[] | undefined {
  if (ast.isConditionalExpression(node)) return [node.whenTrue, node.whenFalse];
  if (!ast.isBinaryExpression(node)) return undefined;
  const op = node.operatorToken.kind;
  if (op === ast.SyntaxKind.BarBarToken || op === ast.SyntaxKind.QuestionQuestionToken)
    return [node.left, node.right];
  // A falsy left operand can never be a table object.
  if (op === ast.SyntaxKind.AmpersandAmpersandToken) return [node.right];
  return undefined;
}

export function enclosingChoice(node: TsNode, ast: TsApiModules["ast"]): TsNode {
  let current = unwrapOuterParensAndSatisfies(node, ast);
  while (valueBranches(current.parent, ast)?.includes(current)) {
    current = unwrapOuterParensAndSatisfies(current.parent, ast);
  }
  return current;
}

export function unwrapOuterParensAndSatisfies(node: TsNode, ast: TsApiModules["ast"]): TsNode {
  let current = node;
  while (
    current.parent &&
    (ast.isParenthesizedExpression(current.parent) || ast.isSatisfiesExpression(current.parent))
  ) {
    current = current.parent;
  }
  return current;
}

export function stripDisplayAssertions(expr: TsExpression, ast: TsApiModules["ast"]): TsExpression {
  let current: TsExpression = expr;
  while (true) {
    if (ast.isParenthesizedExpression(current)) {
      current = current.expression;
    } else if (ast.isAsExpression(current)) {
      current = current.expression;
    } else if (ast.isTypeAssertion(current)) {
      current = current.expression;
    } else if (ast.isNonNullExpression(current)) {
      current = current.expression;
    } else {
      return current;
    }
  }
}

export function ensureTableMeta(
  knownTables: Map<string, MutableTableMeta>,
  tableName: string,
): MutableTableMeta {
  let meta = knownTables.get(tableName);
  if (!meta) {
    meta = { rowIds: new Set(), columns: new Set() };
    knownTables.set(tableName, meta);
  }
  return meta;
}

export function seedDiskMetadata(
  projectRoot: string,
  manifest: ProjectDiskManifest,
  context: ReferenceScanContext | undefined,
  knownMessageKeys: Set<string>,
  knownTables: Map<string, MutableTableMeta>,
): void {
  if (context?.messageKeys) {
    for (const key of context.messageKeys) knownMessageKeys.add(key);
  }
  if (context?.tables) {
    for (const [tableName, info] of Object.entries(context.tables)) {
      const meta = ensureTableMeta(knownTables, tableName);
      if (info.rowIds) for (const id of info.rowIds) meta.rowIds.add(id);
      if (info.columns) for (const col of info.columns) meta.columns.add(col);
    }
  }

  for (const rel of manifest.managedFiles) {
    if (rel.startsWith(`${manifest.i18nDir}/`) && rel.endsWith(".messages")) {
      try {
        const parsed = JSON.parse(readFileSync(join(projectRoot, rel), "utf8")) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          for (const key of Object.keys(parsed as Record<string, unknown>)) {
            knownMessageKeys.add(key);
          }
        }
      } catch {
        // Ignore malformed JSON during metadata seeding.
      }
    } else if (rel.startsWith(`${manifest.tablesDir}/`) && rel.endsWith(".csv")) {
      // Only register table presence; row IDs and columns come strictly from generated `.takten/tables.ts`
      // or host-provided decoded metadata in `context.tables` (never ad-hoc CSV string splitting).
      const tableName = rel.slice(manifest.tablesDir.length + 1, -".csv".length);
      if (tableName && !tableName.includes("/")) {
        ensureTableMeta(knownTables, tableName);
      }
    }
  }
}

export async function collectFiniteStringsFromType(
  type: TsType | undefined,
  tsApi: TsApiModules,
  depth = 0,
): Promise<readonly string[] | null> {
  if (!type || depth > 8) return null;
  const { async: asyncApi } = tsApi;
  if (asyncApi.isErrorType(type)) return null;
  if (
    (type.flags &
      (asyncApi.TypeFlags.Any |
        asyncApi.TypeFlags.Unknown |
        asyncApi.TypeFlags.String |
        asyncApi.TypeFlags.Number |
        asyncApi.TypeFlags.BigInt |
        asyncApi.TypeFlags.Never)) !==
    0
  ) {
    return null;
  }
  if (asyncApi.isStringLiteralType(type)) {
    return [String(type.value)];
  }
  if (asyncApi.isNumberLiteralType(type)) {
    return [String(type.value)];
  }
  if (asyncApi.isBooleanLiteralType(type)) {
    return [String(type.value)];
  }
  if (asyncApi.isUnionType(type)) {
    const members = await type.getTypes();
    if (!members || members.length === 0) return null;
    const out = new Set<string>();
    for (const member of members) {
      const part = await collectFiniteStringsFromType(member, tsApi, depth + 1);
      if (!part) return null;
      for (const s of part) {
        out.add(s);
        if (out.size > MAX_EXPANSION) return null;
      }
    }
    return [...out];
  }
  if (asyncApi.isTemplateLiteralType(type)) {
    const texts = type.texts;
    const spans = await type.getTypes();
    if (!spans || texts.length !== spans.length + 1) return null;
    let acc: string[] = [texts[0] ?? ""];
    for (let i = 0; i < spans.length; i++) {
      const spanVals = await collectFiniteStringsFromType(spans[i], tsApi, depth + 1);
      if (!spanVals) return null;
      const tail = texts[i + 1] ?? "";
      const next: string[] = [];
      for (const prefix of acc) {
        for (const val of spanVals) {
          next.push(`${prefix}${val}${tail}`);
          if (next.length > MAX_EXPANSION) return null;
        }
      }
      acc = next;
    }
    return [...new Set(acc)];
  }
  return null;
}

export function makeUnavailableSnapshot(
  revision: number,
  epoch: number,
  reason: string,
  knownTables: ReadonlyMap<string, MutableTableMeta>,
): TsCodeRefSnapshot {
  const tablesCoverage: Record<string, TableCoverage> = {};
  for (const table of [...knownTables.keys()].sort()) {
    tablesCoverage[table] = { rows: "unavailable", columns: "unavailable" };
  }
  return {
    status: "unavailable",
    activity: "idle",
    revision,
    epoch,
    fileHashes: {},
    messagesCoverage: "unavailable",
    tablesCoverage,
    sites: [],
    unknownReasons: [],
    missingMessageKeys: [],
    reason,
  };
}

export function makeLifecycleSnapshot(
  status: "stale" | "unavailable",
  revision: number,
  epoch: number,
  knownTableNames: readonly string[],
  reason?: string,
  activity: CodeRefScanActivity = "idle",
): TsCodeRefSnapshot {
  const tablesCoverage: Record<string, TableCoverage> = {};
  for (const table of [...knownTableNames].sort()) {
    tablesCoverage[table] = { rows: status, columns: status };
  }
  return {
    status,
    activity,
    revision,
    epoch,
    fileHashes: {},
    messagesCoverage: status,
    tablesCoverage,
    sites: [],
    unknownReasons: [],
    missingMessageKeys: [],
    ...(reason !== undefined ? { reason } : {}),
  };
}

export function targetKeyOf(target: CodeRefSite["target"]): string {
  return target.kind === "message"
    ? `msg:${target.key}`
    : target.kind === "table-row"
      ? `row:${target.table}:${target.key}`
      : `col:${target.table}:${target.column}`;
}
