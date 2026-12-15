import { Predicate, Result, Schema, SchemaIssue } from "effect";

import {
  buildMainTableSnapshot,
  cloneAndFreezeRow,
  createLoadedCompositeTable,
  createLoadedConstantsTable,
  createLoadedGroupedTable,
  createLoadedTable,
  encodeTupleKey,
  freezeRow,
  resolveSchemaColumnScalarKind,
  resolveSchemaTableKeyScalarKind,
  setOwnProp,
} from "../readers";
import type {
  CompositeKeyTuple,
  GroupKeySpec,
  MainTableSnapshot,
  NonEmptyProperPrefix,
  TableGroup,
  TableKeyScalar,
  WidenedTuple,
} from "../refs";
import {
  BUILTIN_CONSTANT_TYPES,
  col,
  type AnyColumnDef,
  type AnyTableDefRef,
  type ConstantValueColumnDef,
  type DevNoteColumnDef,
  type ListColumnDef,
  type MessageParamKind,
  type MessageParamSpec,
  type RefColumnDef,
} from "./columns";
import {
  CsvParseError,
  getCsvRowCellPositions,
  parseCsvTable,
  serializeCsvTable,
  serializeListCell,
  type CsvCellPosition,
} from "./csv";

export type TableColumns = Readonly<Record<string, AnyColumnDef>>;

export type TableMode =
  | { readonly kind: "key"; readonly column: string }
  | { readonly kind: "compositeKey"; readonly columns: readonly [string, string, ...string[]] }
  | { readonly kind: "groupBy"; readonly columns: readonly [string, ...string[]] }
  | {
      readonly kind: "constants";
      readonly keyColumn: string;
      readonly valueColumn: string;
      readonly typeColumn?: string;
      readonly units?: Readonly<Record<string, ConstantValueColumnDef>>;
      readonly valueDef?: ConstantValueColumnDef;
      readonly entries?: Readonly<Record<string, string | ConstantValueColumnDef>>;
    };

type PrevDepth = readonly [never, 0, 1, 2, 3, 4, 5, 6, 7];

type DecodedTableKeyValue<T, Depth extends number = 6> = [Depth] extends [never]
  ? TableKeyScalar
  : T extends { readonly mode: { readonly kind: "constants" } }
    ? string
    : T extends {
          readonly mode: { readonly kind: "key"; readonly column: infer K extends string };
          readonly columns: infer TCols extends TableColumns;
        }
      ? K extends keyof TCols
        ? DecodedColumnValue<TCols[K], PrevDepth[Depth]> extends infer V extends TableKeyScalar
          ? V
          : string
        : string
      : string;

type DecodedColumnValue<C extends AnyColumnDef, Depth extends number = 6> = [Depth] extends [never]
  ? unknown
  : C extends RefColumnDef<infer Target, any>
    ? DecodedTableKeyValue<Target, Depth>
    : C extends ListColumnDef<infer Item>
      ? readonly DecodedColumnValue<Item, PrevDepth[Depth]>[]
      : C["valueSchema"]["Type"];

type RequiredColKeys<Cols extends TableColumns> = {
  [K in keyof Cols & string]: Cols[K] extends DevNoteColumnDef
    ? never
    : Cols[K]["optional"] extends true
      ? never
      : K;
}[keyof Cols & string];

type OptionalColKeys<Cols extends TableColumns> = {
  [K in keyof Cols & string]: Cols[K] extends DevNoteColumnDef
    ? never
    : Cols[K]["optional"] extends true
      ? K
      : never;
}[keyof Cols & string];

export type DecodedTableRow<Cols extends TableColumns> = {
  readonly [K in RequiredColKeys<Cols>]: DecodedColumnValue<Cols[K]>;
} & {
  readonly [K in OptionalColKeys<Cols>]?: DecodedColumnValue<Cols[K]>;
};

export interface RowCheckIssueInput<ColName extends string = string> {
  readonly column?: ColName;
  readonly message: string;
}

export interface RowCheckContext<ColName extends string = string> {
  readonly table: string;
  readonly file: string;
  /** 0-based row index in the table. */
  readonly rowIndex: number;
  /** 1-based physical line number in CSV when available. */
  readonly line?: number;
  /** Reports a validation issue on `column` of the current row. */
  error(column: ColName, message: string): void;
  /** Reports a row-level validation issue. */
  report(issue: RowCheckIssueInput<ColName> | string): void;
}

export type RowCheckFn<Row, ColName extends string = string> = (
  row: Row,
  ctx: RowCheckContext<ColName>,
) => void | RowCheckIssueInput<ColName> | readonly RowCheckIssueInput<ColName>[];

declare const ConstantsValuesBrand: unique symbol;

export interface TableDef<
  Name extends string = string,
  Cols extends TableColumns = TableColumns,
  Mode extends TableMode = TableMode,
  ConstValues extends Readonly<Record<string, unknown>> | undefined = undefined,
> extends AnyTableDefRef {
  readonly name: Name;
  readonly columns: Cols;
  readonly columnNames: readonly string[];
  readonly mode: Mode;
  readonly typeName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly checkRow?: RowCheckFn<any, string>;
  readonly [ConstantsValuesBrand]?: ConstValues;
}

export type AnyTableDef = TableDef<string, TableColumns, TableMode, any>;

// ---------------------------------------------------------------------------
// Database Views & Cross-Table Check Types
// ---------------------------------------------------------------------------

type ScalarOfCol<C extends AnyColumnDef> =
  DecodedColumnValue<C> extends infer V extends TableKeyScalar ? V : string;

type TupleOfCols<
  Cols extends TableColumns,
  Names extends readonly string[],
> = Names extends readonly [infer Head extends string, ...infer Tail extends string[]]
  ? readonly [
      Head extends keyof Cols ? ScalarOfCol<Cols[Head]> : TableKeyScalar,
      ...TupleOfCols<Cols, Tail>,
    ]
  : readonly [];

export interface DecodedSingleTableView<Key extends TableKeyScalar, Row> {
  readonly table: string;
  readonly file: string;
  readonly rows: readonly Row[];
  readonly ids: readonly Key[];
  readonly byId: Readonly<Record<string, Row>>;
  has(key: Key | (Key extends number ? number : string)): boolean;
  get(key: Key): Row;
  tryGet(key: Key | (Key extends number ? number : string)): Row | undefined;
}

export interface DecodedCompositeTableView<KeyTuple extends CompositeKeyTuple, Row> {
  readonly table: string;
  readonly file: string;
  readonly rows: readonly Row[];
  readonly keys: readonly KeyTuple[];
  has(key: KeyTuple | WidenedTuple<KeyTuple>): boolean;
  has(...key: KeyTuple | WidenedTuple<KeyTuple>): boolean;
  get(key: KeyTuple): Row;
  get(...key: KeyTuple): Row;
  tryGet(key: KeyTuple | WidenedTuple<KeyTuple>): Row | undefined;
  tryGet(...key: KeyTuple | WidenedTuple<KeyTuple>): Row | undefined;
  prefix(
    prefix: NonEmptyProperPrefix<KeyTuple> | NonEmptyProperPrefix<WidenedTuple<KeyTuple>>,
  ): readonly Row[];
  prefix(
    ...prefix: NonEmptyProperPrefix<KeyTuple> | NonEmptyProperPrefix<WidenedTuple<KeyTuple>>
  ): readonly Row[];
}

export interface DecodedGroupedTableView<GroupKey extends GroupKeySpec, Row> {
  readonly table: string;
  readonly file: string;
  readonly rows: readonly Row[];
  byGroup(
    ...args: GroupKey extends CompositeKeyTuple
      ? [group: GroupKey | WidenedTuple<GroupKey>] | (GroupKey | WidenedTuple<GroupKey>)
      : [group: GroupKey | (GroupKey extends number ? number : string)]
  ): readonly Row[];
  groups(): readonly TableGroup<GroupKey, Row>[];
  groupKeys(): readonly GroupKey[];
  prefix(
    ...args: GroupKey extends CompositeKeyTuple
      ? | [prefix: NonEmptyProperPrefix<GroupKey> | NonEmptyProperPrefix<WidenedTuple<GroupKey>>]
        | NonEmptyProperPrefix<GroupKey>
        | NonEmptyProperPrefix<WidenedTuple<GroupKey>>
      : [never]
  ): readonly Row[];
}

export interface DecodedConstantsTableView<Values extends Readonly<Record<string, unknown>>, Row> {
  readonly table: string;
  readonly file: string;
  readonly values: Values;
  readonly rows: readonly Row[];
  readonly ids: readonly (keyof Values & string)[];
  has(key: string): key is keyof Values & string;
  get<K extends keyof Values & string>(key: K): Values[K];
  tryGet(key: string): Values[keyof Values & string] | undefined;
}

export type DecodedViewForTable<T extends AnyTableDef> =
  T extends TableDef<any, infer Cols, infer Mode, infer ConstValues>
    ? Mode extends { readonly kind: "constants" }
      ? DecodedConstantsTableView<
          ConstValues extends Readonly<Record<string, unknown>>
            ? ConstValues
            : Readonly<Record<string, unknown>>,
          DecodedTableRow<Cols>
        >
      : Mode extends {
            readonly kind: "groupBy";
            readonly columns: infer GCols extends readonly [string, ...string[]];
          }
        ? DecodedGroupedTableView<
            GCols extends readonly [infer Only extends string]
              ? Only extends keyof Cols
                ? DecodedColumnValue<Cols[Only]> & TableKeyScalar
                : TableKeyScalar
              : TupleOfCols<Cols, GCols> extends CompositeKeyTuple
                ? TupleOfCols<Cols, GCols>
                : CompositeKeyTuple,
            DecodedTableRow<Cols>
          >
        : Mode extends {
              readonly kind: "compositeKey";
              readonly columns: infer KCols extends readonly [string, string, ...string[]];
            }
          ? DecodedCompositeTableView<
              TupleOfCols<Cols, KCols> extends CompositeKeyTuple
                ? TupleOfCols<Cols, KCols>
                : CompositeKeyTuple,
              DecodedTableRow<Cols>
            >
          : Mode extends { readonly kind: "key"; readonly column: infer KCol extends string }
            ? DecodedSingleTableView<
                KCol extends keyof Cols ? ScalarOfCol<Cols[KCol]> : string,
                DecodedTableRow<Cols>
              >
            : DecodedSingleTableView<string, DecodedTableRow<Cols>>
    : never;

export type DecodedDatabaseViews<Tables extends Readonly<Record<string, AnyTableDef>>> = {
  readonly [K in keyof Tables]: DecodedViewForTable<Tables[K]>;
};

export type DatabaseRowTarget =
  | Readonly<Record<string, unknown>>
  | TableKeyScalar
  | readonly TableKeyScalar[]
  | { readonly index: number }
  | undefined
  | null;

export interface DatabaseCheckIssueInput {
  readonly table: AnyTableDef | string;
  readonly row?: DatabaseRowTarget;
  readonly line?: number;
  readonly column?: string;
  readonly message: string;
}

export interface TableCheckContext<
  Tables extends Readonly<Record<string, AnyTableDef>> = Readonly<Record<string, AnyTableDef>>,
> {
  error<T extends Tables[keyof Tables]>(
    table: T,
    row: DatabaseRowTarget,
    column: (keyof T["columns"] & string) | undefined,
    message: string,
  ): void;
  error(table: string, row: DatabaseRowTarget, column: string | undefined, message: string): void;
  report(issue: DatabaseCheckIssueInput): void;
}

export type DatabaseCheckFn<
  Tables extends Readonly<Record<string, AnyTableDef>> = Readonly<Record<string, AnyTableDef>>,
> = {
  bivarianceHack(
    db: DecodedDatabaseViews<Tables>,
    ctx: TableCheckContext<Tables>,
  ): void | readonly DatabaseCheckIssueInput[];
}["bivarianceHack"];

export interface DatabaseDef<
  Tables extends Readonly<Record<string, AnyTableDef>> = Readonly<Record<string, AnyTableDef>>,
> {
  readonly dir: string;
  readonly tables: Tables;
  readonly tableList: readonly AnyTableDef[];
  readonly check?: DatabaseCheckFn<Tables>;
}

export interface TableIssue {
  readonly table: string;
  readonly file: string;
  readonly path: string;
  /** 1-based physical line number in the CSV file when available. */
  readonly line?: number;
  /** 1-based physical character column on `line` in the CSV file when available. */
  readonly columnOffset?: number;
  /** 0-based row index in the table when the issue applies to a specific row. */
  readonly row?: number;
  readonly rowId?: string;
  /** Logical table column name when the issue applies to a specific column. */
  readonly column?: string;
  readonly message: string;
}

export class TableValidationError extends Error {
  constructor(readonly issues: readonly TableIssue[]) {
    const detail = issues
      .map(
        (i) =>
          `${i.file}${i.line !== undefined ? `:${i.line}${i.columnOffset !== undefined ? `:${i.columnOffset}` : ""}` : ""}${i.path ? ` (${i.path})` : ""}: ${i.message}`,
      )
      .join("\n");
    super(detail);
    this.name = "TableValidationError";
  }
}

export interface TableRowEntry {
  readonly $row: number;
  readonly [column: string]: unknown;
}

export type TableDataRoot = Readonly<Record<string, TableRowEntry>>;

export interface OrderedTableEntry {
  readonly key: string;
  readonly row: TableRowEntry;
  readonly rowIndex: number;
  readonly line?: number;
}

const IDENTIFIER_RE = /^[a-zA-Z][a-zA-Z0-9_]*$/;
const CONSTANT_KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_-]*$/;

/** Tracks 1-based physical CSV line numbers and per-cell character columns for parsed `TableRowEntry` objects. */
const csvLineByRowEntry = new WeakMap<object, number>();
const csvCellPosByRowEntry = new WeakMap<object, Readonly<Record<string, CsvCellPosition>>>();

interface ValidatedTableRootMeta {
  readonly table: AnyTableDef;
  readonly file: string;
  readonly orderedEntries: readonly OrderedTableEntry[];
}
const tableRootMetaByData = new WeakMap<object, ValidatedTableRootMeta>();

const RESERVED_IDENTIFIERS = new Set([
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const formatIssue = SchemaIssue.makeFormatterDefault();

/** Defines an enumerable own property safely even when `key === "__proto__"`. */
export const setOwn = setOwnProp;

export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function toPascalCase(name: string): string {
  return name
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part[0]!.toUpperCase() + part.slice(1))
    .join("");
}

export function toUpperSnake(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^a-zA-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

export interface TableExportNames {
  readonly baseName: string;
  readonly idTypeName: string;
  readonly keyTypeName: string;
  readonly keyInputTypeName: string;
  readonly groupKeyTypeName: string;
  readonly valuesTypeName: string;
  readonly rowTypeName: string;
  readonly idsConstName: string;
  readonly keysConstName: string;
  readonly exportName: string;
}

export function resolveTableExportNames(table: AnyTableDef): TableExportNames {
  const baseName = table.typeName ?? toPascalCase(table.name);
  const upper = toUpperSnake(baseName);
  return {
    baseName,
    idTypeName: `${baseName}Id`,
    keyTypeName: `${baseName}Key`,
    keyInputTypeName: `${baseName}KeyInput`,
    groupKeyTypeName: `${baseName}GroupKey`,
    valuesTypeName: `${baseName}Values`,
    rowTypeName: `${baseName}Row`,
    idsConstName: `${upper}_IDS`,
    keysConstName: `${upper}_KEYS`,
    exportName: table.name,
  };
}

const VALID_KEY_COLUMN_KINDS = new Set(["id", "string", "int", "enum", "ref"]);

function validateTableAndTypeNames(name: string, typeName: string | undefined): void {
  if (!IDENTIFIER_RE.test(name)) {
    throw new Error(`[tables] invalid table name "${name}"; must match ${IDENTIFIER_RE}`);
  }
  if (RESERVED_IDENTIFIERS.has(name)) {
    throw new Error(`[tables] table name "${name}" is a reserved JS/TS keyword; pick another name`);
  }
  if (typeName !== undefined) {
    if (!IDENTIFIER_RE.test(typeName)) {
      throw new Error(`[tables] table "${name}": invalid typeName "${typeName}"`);
    }
    if (RESERVED_IDENTIFIERS.has(typeName)) {
      throw new Error(
        `[tables] table "${name}": typeName "${typeName}" is a reserved JS/TS keyword`,
      );
    }
  }
}

function validateKeyOrGroupColumns(
  tableName: string,
  cols: TableColumns,
  names: readonly string[],
  label: "key" | "groupBy",
): void {
  if (names.length === 0) {
    throw new Error(`[tables] table "${tableName}": ${label} must contain at least one column`);
  }
  const seen = new Set<string>();
  for (const colName of names) {
    if (!Object.hasOwn(cols, colName)) {
      throw new Error(
        `[tables] table "${tableName}": ${label} column "${colName}" does not exist in columns`,
      );
    }
    if (seen.has(colName)) {
      throw new Error(`[tables] table "${tableName}": duplicate column "${colName}" in ${label}`);
    }
    seen.add(colName);
    const def = cols[colName]!;
    if (def.optional) {
      throw new Error(
        `[tables] table "${tableName}": ${label} column "${colName}" cannot be optional`,
      );
    }
    if (!VALID_KEY_COLUMN_KINDS.has(def.kind)) {
      throw new Error(
        `[tables] table "${tableName}": ${label} column "${colName}" has unsupported kind "${def.kind}" (expected id, string, int, enum, or ref)`,
      );
    }
  }
}

function validateOnlyForRules(
  tableName: string,
  cols: TableColumns,
  columnNames: readonly string[],
): void {
  for (const colName of columnNames) {
    const rule = cols[colName]!.onlyFor;
    if (!rule) continue;
    if (!Object.hasOwn(cols, rule.column)) {
      throw new Error(
        `[tables] table "${tableName}" column "${colName}": onlyFor references unknown column "${rule.column}"`,
      );
    }
    if (rule.column === colName) {
      throw new Error(
        `[tables] table "${tableName}" column "${colName}": onlyFor cannot reference itself`,
      );
    }
    const ctrlKind = cols[rule.column]!.kind;
    if (ctrlKind === "devNote" || ctrlKind === "list") {
      throw new Error(
        `[tables] table "${tableName}" column "${colName}": onlyFor cannot reference ${ctrlKind} column "${rule.column}"`,
      );
    }
    // Reject cyclic `onlyFor` chains (`a -> b -> a`).
    const visited = new Set<string>([colName]);
    let cursor: string | undefined = rule.column;
    while (cursor !== undefined) {
      if (visited.has(cursor)) {
        throw new Error(
          `[tables] table "${tableName}" column "${colName}": circular onlyFor dependency involving "${cursor}"`,
        );
      }
      visited.add(cursor);
      cursor = cols[cursor]?.onlyFor?.column;
    }
  }
}

type KeyModeOf<KeySpec extends string | readonly [string, ...string[]]> = KeySpec extends string
  ? { readonly kind: "key"; readonly column: KeySpec }
  : KeySpec extends readonly [infer Only extends string]
    ? { readonly kind: "key"; readonly column: Only }
    : KeySpec extends readonly [string, string, ...string[]]
      ? { readonly kind: "compositeKey"; readonly columns: KeySpec }
      : TableMode;

type GroupModeOf<GroupSpec extends string | readonly [string, ...string[]]> =
  GroupSpec extends string
    ? { readonly kind: "groupBy"; readonly columns: readonly [GroupSpec] }
    : GroupSpec extends readonly [string, ...string[]]
      ? { readonly kind: "groupBy"; readonly columns: GroupSpec }
      : TableMode;

export function defineTable<
  const Name extends string,
  const Cols extends TableColumns & { readonly id: AnyColumnDef },
>(
  name: Name,
  spec: {
    readonly columns: Cols;
    readonly key?: undefined;
    readonly groupBy?: undefined;
    readonly typeName?: string;
    readonly title?: string;
    readonly description?: string;
    readonly checkRow?: RowCheckFn<DecodedTableRow<Cols>, keyof Cols & string>;
  },
): TableDef<Name, Cols, { readonly kind: "key"; readonly column: "id" }>;

export function defineTable<
  const Name extends string,
  const Cols extends TableColumns,
  const KeySpec extends
    (keyof Cols & string) | readonly [keyof Cols & string, ...(keyof Cols & string)[]],
>(
  name: Name,
  spec: {
    readonly key: KeySpec;
    readonly groupBy?: never;
    readonly columns: Cols;
    readonly typeName?: string;
    readonly title?: string;
    readonly description?: string;
    readonly checkRow?: RowCheckFn<DecodedTableRow<Cols>, keyof Cols & string>;
  },
): TableDef<Name, Cols, KeyModeOf<KeySpec>>;

export function defineTable<
  const Name extends string,
  const Cols extends TableColumns,
  const GroupSpec extends
    (keyof Cols & string) | readonly [keyof Cols & string, ...(keyof Cols & string)[]],
>(
  name: Name,
  spec: {
    readonly groupBy: GroupSpec;
    readonly key?: never;
    readonly columns: Cols;
    readonly typeName?: string;
    readonly title?: string;
    readonly description?: string;
    readonly checkRow?: RowCheckFn<DecodedTableRow<Cols>, keyof Cols & string>;
  },
): TableDef<Name, Cols, GroupModeOf<GroupSpec>>;

export function defineTable(
  name: string,
  spec: {
    readonly columns: TableColumns;
    readonly key?: string | readonly string[];
    readonly groupBy?: string | readonly string[];
    readonly typeName?: string;
    readonly title?: string;
    readonly description?: string;
    readonly checkRow?: RowCheckFn<any, string>;
  },
): AnyTableDef {
  validateTableAndTypeNames(name, spec.typeName);

  if (spec.key !== undefined && spec.groupBy !== undefined) {
    throw new Error(
      `[tables] table "${name}" cannot specify both "key" and "groupBy"; pick one addressing mode`,
    );
  }

  const columnNames = Object.keys(spec.columns);
  if (columnNames.length === 0) {
    throw new Error(`[tables] table "${name}" must declare at least one column`);
  }
  for (const colName of columnNames) {
    if (!IDENTIFIER_RE.test(colName)) {
      throw new Error(
        `[tables] table "${name}": invalid column name "${colName}"; must match ${IDENTIFIER_RE}`,
      );
    }
  }
  validateOnlyForRules(name, spec.columns, columnNames);

  let mode: TableMode;
  if (spec.groupBy !== undefined) {
    const groupCols = typeof spec.groupBy === "string" ? [spec.groupBy] : [...spec.groupBy];
    validateKeyOrGroupColumns(name, spec.columns, groupCols, "groupBy");
    mode = Object.freeze({
      kind: "groupBy" as const,
      columns: Object.freeze(groupCols) as readonly [string, ...string[]],
    });
  } else if (spec.key !== undefined) {
    const keyCols = typeof spec.key === "string" ? [spec.key] : [...spec.key];
    validateKeyOrGroupColumns(name, spec.columns, keyCols, "key");
    if (keyCols.length === 1) {
      mode = Object.freeze({ kind: "key" as const, column: keyCols[0]! });
    } else {
      mode = Object.freeze({
        kind: "compositeKey" as const,
        columns: Object.freeze(keyCols) as readonly [string, string, ...string[]],
      });
    }
  } else {
    // Default mode: single primary key on column `"id"`.
    if (!Object.hasOwn(spec.columns, "id")) {
      throw new Error(
        `[tables] table "${name}" must declare an "id" column, or specify explicit "key" / "groupBy"`,
      );
    }
    validateKeyOrGroupColumns(name, spec.columns, ["id"], "key");
    for (const colName of columnNames) {
      if (colName !== "id" && spec.columns[colName]!.kind === "id") {
        throw new Error(
          `[tables] table "${name}": col.id() on "${colName}" requires explicit key: "${colName}" or composite key`,
        );
      }
    }
    mode = Object.freeze({ kind: "key" as const, column: "id" });
  }

  return Object.freeze({
    name,
    columns: Object.freeze({ ...spec.columns }),
    columnNames: Object.freeze(columnNames),
    mode,
    ...(spec.typeName !== undefined && { typeName: spec.typeName }),
    ...(spec.title !== undefined && { title: spec.title }),
    ...(spec.description !== undefined && { description: spec.description }),
    ...(spec.checkRow !== undefined && { checkRow: spec.checkRow }),
  });
}

// ---------------------------------------------------------------------------
// Typed Key-Value Constants Table (`defineConstantsTable`)
// ---------------------------------------------------------------------------

type EffectiveConstantTypeCol<
  TypeCol extends string | undefined,
  Units extends Readonly<Record<string, ConstantValueColumnDef>> | undefined,
> = [TypeCol] extends [never]
  ? Units extends Readonly<Record<string, ConstantValueColumnDef>>
    ? "unit"
    : undefined
  : TypeCol;

type BuiltinConstantTypesMap = typeof BUILTIN_CONSTANT_TYPES;

type InferConstantEntryValue<
  Rule,
  Units extends Readonly<Record<string, ConstantValueColumnDef>> | undefined,
> = Rule extends ConstantValueColumnDef
  ? Rule["valueSchema"]["Type"]
  : Rule extends string
    ? Units extends Readonly<Record<string, ConstantValueColumnDef>>
      ? Rule extends keyof Units
        ? Units[Rule]["valueSchema"]["Type"]
        : unknown
      : Rule extends keyof BuiltinConstantTypesMap
        ? BuiltinConstantTypesMap[Rule]["valueSchema"]["Type"]
        : unknown
    : unknown;

type InferConstantsValues<
  TypeCol extends string | undefined,
  Units extends Readonly<Record<string, ConstantValueColumnDef>> | undefined,
  ValueDef extends ConstantValueColumnDef | undefined,
  Entries extends Readonly<Record<string, string | ConstantValueColumnDef>> | undefined,
> =
  Entries extends Readonly<Record<string, any>>
    ? {
        readonly [K in keyof Entries & string]: InferConstantEntryValue<Entries[K], Units>;
      }
    : EffectiveConstantTypeCol<TypeCol, Units> extends string
      ? Units extends Readonly<Record<string, ConstantValueColumnDef>>
        ? Readonly<Record<string, Units[keyof Units]["valueSchema"]["Type"]>>
        : Readonly<Record<string, number | boolean | string>>
      : ValueDef extends ConstantValueColumnDef
        ? Readonly<Record<string, ValueDef["valueSchema"]["Type"]>>
        : Readonly<Record<string, number>>;

type InferConstantsCheckRow<
  KeyCol extends string,
  ValueCol extends string,
  TypeCol extends string | undefined,
  Units extends Readonly<Record<string, ConstantValueColumnDef>> | undefined,
  ValueDef extends ConstantValueColumnDef | undefined,
  Entries extends Readonly<Record<string, string | ConstantValueColumnDef>> | undefined,
> =
  Entries extends Readonly<Record<string, any>>
    ? {
        [EntryKey in keyof Entries & string]: {
          readonly [K in KeyCol]: EntryKey;
        } & {
          readonly [K in ValueCol]: InferConstantEntryValue<Entries[EntryKey], Units>;
        } & (EffectiveConstantTypeCol<TypeCol, Units> extends infer TC extends string
            ? {
                readonly [K in TC]: Entries[EntryKey] extends string
                  ? Entries[EntryKey]
                  : Units extends Readonly<Record<string, ConstantValueColumnDef>>
                    ? keyof Units & string
                    : keyof BuiltinConstantTypesMap & string;
              }
            : unknown);
      }[keyof Entries & string]
    : EffectiveConstantTypeCol<TypeCol, Units> extends infer TC extends string
      ? Units extends Readonly<Record<string, ConstantValueColumnDef>>
        ? {
            [U in keyof Units & string]: {
              readonly [K in KeyCol]: string;
            } & {
              readonly [K in ValueCol]: Units[U]["valueSchema"]["Type"];
            } & {
              readonly [K in TC]: U;
            };
          }[keyof Units & string]
        : {
            [U in keyof BuiltinConstantTypesMap & string]: {
              readonly [K in KeyCol]: string;
            } & {
              readonly [K in ValueCol]: BuiltinConstantTypesMap[U]["valueSchema"]["Type"];
            } & {
              readonly [K in TC]: U;
            };
          }[keyof BuiltinConstantTypesMap & string]
      : {
          readonly [K in KeyCol]: string;
        } & {
          readonly [K in ValueCol]: ValueDef extends ConstantValueColumnDef
            ? ValueDef["valueSchema"]["Type"]
            : number;
        };

export interface DefineConstantsTableOptions<
  KeyCol extends string = "id",
  ValueCol extends string = "value",
  TypeCol extends string | undefined = never,
  Units extends Readonly<Record<string, ConstantValueColumnDef>> | undefined = undefined,
  ValueDef extends ConstantValueColumnDef | undefined = undefined,
  Entries extends Readonly<Record<string, string | ConstantValueColumnDef>> | undefined = undefined,
> {
  readonly keyColumn?: KeyCol;
  readonly valueColumn?: ValueCol;
  readonly typeColumn?: TypeCol;
  readonly keyPattern?: RegExp;
  readonly units?: Units;
  readonly value?: ValueDef;
  readonly entries?: Entries;
  readonly devNoteColumn?: string;
  readonly columnOrder?: readonly string[];
  readonly typeName?: string;
  readonly title?: string;
  readonly description?: string;
  readonly checkRow?: RowCheckFn<
    InferConstantsCheckRow<KeyCol, ValueCol, TypeCol, Units, ValueDef, Entries>,
    | KeyCol
    | ValueCol
    | (EffectiveConstantTypeCol<TypeCol, Units> extends infer TC extends string ? TC : never)
  >;
}

export function defineConstantsTable<
  const Name extends string,
  const KeyCol extends string = "id",
  const ValueCol extends string = "value",
  const TypeCol extends string | undefined = never,
  const Units extends Readonly<Record<string, ConstantValueColumnDef>> | undefined = undefined,
  const ValueDef extends ConstantValueColumnDef | undefined = undefined,
  const Entries extends
    | Readonly<
        Record<
          string,
          | (Units extends Readonly<Record<string, ConstantValueColumnDef>>
              ? keyof Units & string
              : keyof BuiltinConstantTypesMap & string)
          | ConstantValueColumnDef
        >
      >
    | undefined = undefined,
>(
  name: Name,
  spec: DefineConstantsTableOptions<KeyCol, ValueCol, TypeCol, Units, ValueDef, Entries> = {},
): TableDef<
  Name,
  TableColumns,
  Extract<TableMode, { readonly kind: "constants" }>,
  InferConstantsValues<TypeCol, Units, ValueDef, Entries>
> {
  validateTableAndTypeNames(name, spec.typeName);

  const keyColumn = spec.keyColumn ?? "id";
  const valueColumn = spec.valueColumn ?? "value";
  const hasUnitsMap = spec.units !== undefined;
  const typeColumn = "typeColumn" in spec ? spec.typeColumn : hasUnitsMap ? "unit" : undefined;

  if (!IDENTIFIER_RE.test(keyColumn)) {
    throw new Error(`[tables] constants table "${name}": invalid keyColumn "${keyColumn}"`);
  }
  if (!IDENTIFIER_RE.test(valueColumn)) {
    throw new Error(`[tables] constants table "${name}": invalid valueColumn "${valueColumn}"`);
  }
  if (keyColumn === valueColumn) {
    throw new Error(
      `[tables] constants table "${name}": keyColumn and valueColumn must be distinct`,
    );
  }
  if (typeColumn !== undefined) {
    if (!IDENTIFIER_RE.test(typeColumn)) {
      throw new Error(`[tables] constants table "${name}": invalid typeColumn "${typeColumn}"`);
    }
    if (typeColumn === keyColumn || typeColumn === valueColumn) {
      throw new Error(
        `[tables] constants table "${name}": typeColumn "${typeColumn}" collides with keyColumn/valueColumn`,
      );
    }
  }
  if (spec.devNoteColumn !== undefined) {
    if (!IDENTIFIER_RE.test(spec.devNoteColumn)) {
      throw new Error(
        `[tables] constants table "${name}": invalid devNoteColumn "${spec.devNoteColumn}"`,
      );
    }
    if (
      spec.devNoteColumn === keyColumn ||
      spec.devNoteColumn === valueColumn ||
      spec.devNoteColumn === typeColumn
    ) {
      throw new Error(
        `[tables] constants table "${name}": devNoteColumn "${spec.devNoteColumn}" collides with another column`,
      );
    }
  }

  const entriesUsesStringUnit =
    spec.entries !== undefined && Object.values(spec.entries).some((r) => typeof r === "string");
  let effectiveUnits: Readonly<Record<string, ConstantValueColumnDef>> | undefined;
  if (spec.units !== undefined || typeColumn !== undefined || entriesUsesStringUnit) {
    const rawUnits = spec.units ?? BUILTIN_CONSTANT_TYPES;
    const unitKeys = Object.keys(rawUnits);
    if (unitKeys.length === 0) {
      throw new Error(`[tables] constants table "${name}": units map cannot be empty`);
    }
    effectiveUnits = Object.freeze({ ...rawUnits });
  }

  const effectiveValueDef: ConstantValueColumnDef | undefined =
    spec.value ?? (typeColumn === undefined && spec.entries === undefined ? col.num() : undefined);

  const keyPattern = spec.keyPattern ?? CONSTANT_KEY_RE;
  if (spec.entries !== undefined) {
    for (const [entryKey, rule] of Object.entries(spec.entries)) {
      keyPattern.lastIndex = 0;
      if (!keyPattern.test(entryKey)) {
        throw new Error(
          `[tables] constants table "${name}": entry key "${entryKey}" does not match ${keyPattern}`,
        );
      }
      if (typeof rule === "string") {
        if (!effectiveUnits || !Object.hasOwn(effectiveUnits, rule)) {
          throw new Error(
            `[tables] constants table "${name}": entry "${entryKey}" references unknown unit/type "${rule}"`,
          );
        }
      }
    }
  }

  // Determine canonical column order: explicit `columnOrder`, or property declaration order in `spec`,
  // defaulting to `[keyColumn, valueColumn, typeColumn?, devNoteColumn?]` (matches `id,value,unit`).
  let orderedCols: string[];
  if (spec.columnOrder !== undefined) {
    orderedCols = [...spec.columnOrder];
  } else {
    const specKeys = Object.keys(spec);
    const typeIdx = specKeys.indexOf("typeColumn");
    const valIdx = specKeys.indexOf("valueColumn");
    const typeBeforeValue =
      typeColumn !== undefined && typeIdx !== -1 && (valIdx === -1 || typeIdx < valIdx);
    orderedCols = typeBeforeValue
      ? [keyColumn, typeColumn, valueColumn]
      : [keyColumn, valueColumn, ...(typeColumn !== undefined ? [typeColumn] : [])];
    if (spec.devNoteColumn !== undefined) orderedCols.push(spec.devNoteColumn);
  }

  const expectedColSet = new Set([
    keyColumn,
    valueColumn,
    ...(typeColumn !== undefined ? [typeColumn] : []),
    ...(spec.devNoteColumn !== undefined ? [spec.devNoteColumn] : []),
  ]);
  if (
    orderedCols.length !== expectedColSet.size ||
    orderedCols.some((c) => !expectedColSet.has(c)) ||
    new Set(orderedCols).size !== orderedCols.length
  ) {
    throw new Error(
      `[tables] constants table "${name}": columnOrder [${orderedCols.join(", ")}] must list every declared column exactly once`,
    );
  }

  const colsRecord: Record<string, AnyColumnDef> = {};
  colsRecord[keyColumn] = col.id({ pattern: keyPattern });
  colsRecord[valueColumn] = effectiveValueDef ?? col.string();
  if (typeColumn !== undefined && effectiveUnits !== undefined) {
    const unitNames = Object.keys(effectiveUnits) as [string, ...string[]];
    colsRecord[typeColumn] = col.enum(unitNames);
  }
  if (spec.devNoteColumn !== undefined) {
    colsRecord[spec.devNoteColumn] = col.devNote();
  }

  const orderedColumnsObj: Record<string, AnyColumnDef> = {};
  for (const c of orderedCols) {
    orderedColumnsObj[c] = colsRecord[c]!;
  }

  const mode: Extract<TableMode, { readonly kind: "constants" }> = Object.freeze({
    kind: "constants" as const,
    keyColumn,
    valueColumn,
    ...(typeColumn !== undefined && { typeColumn }),
    ...(effectiveUnits !== undefined && { units: effectiveUnits }),
    ...(effectiveValueDef !== undefined && { valueDef: effectiveValueDef }),
    ...(spec.entries !== undefined && { entries: Object.freeze({ ...spec.entries }) }),
  });

  return Object.freeze({
    name,
    columns: Object.freeze(orderedColumnsObj),
    columnNames: Object.freeze(orderedCols),
    mode,
    ...(spec.typeName !== undefined && { typeName: spec.typeName }),
    ...(spec.title !== undefined && { title: spec.title }),
    ...(spec.description !== undefined && { description: spec.description }),
    ...(spec.checkRow !== undefined && { checkRow: spec.checkRow as RowCheckFn<any, string> }),
  });
}

// ---------------------------------------------------------------------------
// Database Definition
// ---------------------------------------------------------------------------

export function defineDatabase<const Tables extends Readonly<Record<string, AnyTableDef>>>(spec: {
  readonly dir?: string;
  readonly tables: Tables;
  readonly check?: DatabaseCheckFn<Tables>;
}): DatabaseDef<Tables> {
  const dir = (spec.dir ?? "tables").replace(/^\/+|\/+$/g, "");
  if (dir === "") {
    throw new Error("[tables] database dir cannot be empty");
  }
  const tableList: AnyTableDef[] = [];
  const seenNames = new Set<string>();
  const claimedExports = new Map<string, string>();

  const claimExport = (symbol: string, tableName: string) => {
    const prev = claimedExports.get(symbol);
    if (prev !== undefined) {
      throw new Error(
        `[tables] tables "${prev}" and "${tableName}" collide on generated export "${symbol}"; set an explicit typeName`,
      );
    }
    claimedExports.set(symbol, tableName);
  };

  for (const table of Object.values(spec.tables)) {
    if (seenNames.has(table.name)) {
      throw new Error(`[tables] duplicate table name "${table.name}" in database`);
    }
    seenNames.add(table.name);
    const names = resolveTableExportNames(table);
    claimExport(names.exportName, table.name);
    claimExport(names.rowTypeName, table.name);
    switch (table.mode.kind) {
      case "key":
        claimExport(names.idTypeName, table.name);
        claimExport(names.idsConstName, table.name);
        break;
      case "compositeKey":
        claimExport(names.keyTypeName, table.name);
        claimExport(names.keyInputTypeName, table.name);
        claimExport(names.keysConstName, table.name);
        break;
      case "groupBy":
        claimExport(names.groupKeyTypeName, table.name);
        break;
      case "constants":
        claimExport(names.valuesTypeName, table.name);
        claimExport(names.idTypeName, table.name);
        claimExport(names.idsConstName, table.name);
        break;
    }
    tableList.push(table);
  }
  return Object.freeze({
    dir,
    tables: Object.freeze({ ...spec.tables }),
    tableList: Object.freeze(tableList),
    ...(spec.check !== undefined && { check: spec.check }),
  });
}

// ---------------------------------------------------------------------------
// Ordering, Parsing, Normalization & Serialization
// ---------------------------------------------------------------------------

export function orderedTableEntries(data: TableDataRoot): readonly OrderedTableEntry[] {
  const meta = tableRootMetaByData.get(data);
  if (meta) {
    return meta.orderedEntries;
  }
  const sorted = Object.entries(data).sort(
    ([keyA, a], [keyB, b]) => a.$row - b.$row || compareKeys(keyA, keyB),
  );
  return sorted.map(([key, row], rowIndex) => {
    const csvLine = csvLineByRowEntry.get(row);
    const line =
      csvLine !== undefined
        ? csvLine
        : Number.isInteger(row.$row) && row.$row >= 0
          ? row.$row + 2
          : undefined;
    return {
      key,
      row,
      rowIndex,
      ...(line !== undefined && { line }),
    };
  });
}

export function orderedTableRows(data: TableDataRoot): readonly TableRowEntry[] {
  return orderedTableEntries(data).map((e) => e.row);
}

const INT_REF_COL = col.int();
const STR_REF_COL = col.string();

export function resolveTableKeyScalarKind(
  table: AnyTableDef,
  visited = new Set<object>(),
): "int" | "string" {
  return resolveSchemaTableKeyScalarKind(table, visited);
}

export function resolveColumnScalarKind(
  colDef: AnyColumnDef,
  visited = new Set<object>(),
): "int" | "string" {
  return resolveSchemaColumnScalarKind(colDef, visited);
}

export function isIntRefColumn(colDef: RefColumnDef): boolean {
  return resolveColumnScalarKind(colDef) === "int";
}

function effectiveScalarColForDecode(colDef: AnyColumnDef): AnyColumnDef {
  if (colDef.kind === "ref") {
    return isIntRefColumn(colDef) ? INT_REF_COL : STR_REF_COL;
  }
  return colDef;
}

export interface ResolvedConstantEntrySpec {
  readonly keyAllowed: boolean;
  readonly expectedUnit?: string;
  readonly valueDef?: ConstantValueColumnDef;
}

/**
 * Single source of truth for resolving a constant row's allowed status, expected `unit`,
 * and value `ConstantValueColumnDef` across CSV parse, normalization, codegen, and runtime.
 */
export function resolveConstantEntrySpec(
  mode: Extract<TableMode, { readonly kind: "constants" }>,
  rowKey: string | undefined,
  rowUnit: string | undefined,
): ResolvedConstantEntrySpec {
  if (mode.entries !== undefined) {
    if (rowKey === undefined) {
      return { keyAllowed: true };
    }
    if (!Object.hasOwn(mode.entries, rowKey)) {
      return { keyAllowed: false };
    }
    const entryRule = mode.entries[rowKey]!;
    if (typeof entryRule !== "string") {
      return {
        keyAllowed: true,
        ...(mode.typeColumn !== undefined && rowUnit !== undefined
          ? { expectedUnit: rowUnit }
          : {}),
        valueDef: entryRule,
      };
    }
    const unitDef =
      mode.units !== undefined && Object.hasOwn(mode.units, entryRule)
        ? mode.units[entryRule]
        : undefined;
    return {
      keyAllowed: true,
      expectedUnit: entryRule,
      ...(unitDef !== undefined && { valueDef: unitDef }),
    };
  }
  if (mode.typeColumn !== undefined && mode.units !== undefined) {
    if (rowUnit !== undefined && Object.hasOwn(mode.units, rowUnit)) {
      return {
        keyAllowed: true,
        expectedUnit: rowUnit,
        valueDef: mode.units[rowUnit]!,
      };
    }
    return { keyAllowed: true };
  }
  return {
    keyAllowed: true,
    ...(mode.valueDef !== undefined && { valueDef: mode.valueDef }),
  };
}

export function resolveConstantRowValueDef(
  mode: Extract<TableMode, { readonly kind: "constants" }>,
  rowKey: string | undefined,
  rowUnit: string | undefined,
): ConstantValueColumnDef | undefined {
  return resolveConstantEntrySpec(mode, rowKey, rowUnit).valueDef;
}

function resolveCellIssueLocation(
  cellPositions: Readonly<Record<string, CsvCellPosition>> | undefined,
  fallbackLine: number | undefined,
  colName?: string,
): { readonly line?: number; readonly columnOffset?: number } {
  if (colName !== undefined && cellPositions && Object.hasOwn(cellPositions, colName)) {
    const pos = cellPositions[colName]!;
    return { line: pos.line, columnOffset: pos.columnOffset };
  }
  if (fallbackLine !== undefined) {
    return { line: fallbackLine, columnOffset: 1 };
  }
  return {};
}

function decodeCellFromCsv(
  colDef: AnyColumnDef,
  rawText: string,
):
  | { readonly ok: true; readonly value: unknown; readonly omit: boolean }
  | { readonly ok: false; readonly message: string } {
  if (rawText === "") {
    if (colDef.kind === "list") {
      return { ok: true, value: Object.freeze([]), omit: false };
    }
    if (colDef.optional) {
      return { ok: true, value: undefined, omit: true };
    }
    return { ok: false, message: "Required column cannot be empty" };
  }
  if (colDef.kind === "list" && colDef.item.kind === "ref" && isIntRefColumn(colDef.item)) {
    const intListCol = col.list(INT_REF_COL, { unique: colDef.unique });
    const result = Schema.decodeUnknownResult(intListCol.csvSchema)(rawText);
    if (Result.isFailure(result)) {
      return { ok: false, message: formatIssue(result.failure.issue) };
    }
    return { ok: true, value: cloneAndFreezeRow(result.success), omit: false };
  }
  const effective = effectiveScalarColForDecode(colDef);
  const result = Schema.decodeUnknownResult(effective.csvSchema)(rawText);
  if (Result.isFailure(result)) {
    return { ok: false, message: formatIssue(result.failure.issue) };
  }
  return { ok: true, value: cloneAndFreezeRow(result.success), omit: false };
}

function validateCellValue(
  colDef: AnyColumnDef,
  cellVal: unknown,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string } {
  if (colDef.kind === "list" && colDef.item.kind === "ref" && isIntRefColumn(colDef.item)) {
    const intListCol = col.list(INT_REF_COL, { unique: colDef.unique });
    const result = Schema.decodeUnknownResult(intListCol.valueSchema)(cellVal);
    if (Result.isFailure(result)) {
      return { ok: false, message: formatIssue(result.failure.issue) };
    }
    return { ok: true, value: cloneAndFreezeRow(result.success) };
  }
  const effective = effectiveScalarColForDecode(colDef);
  const result = Schema.decodeUnknownResult(effective.valueSchema)(cellVal);
  if (Result.isFailure(result)) {
    return { ok: false, message: formatIssue(result.failure.issue) };
  }
  return { ok: true, value: cloneAndFreezeRow(result.success) };
}

function encodeCellToCsv(
  colDef: AnyColumnDef,
  value: unknown,
): Result.Result<string, Schema.SchemaError> {
  if (colDef.kind === "list" && colDef.item.kind === "ref" && isIntRefColumn(colDef.item)) {
    const items = (value as readonly unknown[]).map((v) => String(v));
    return Result.succeed(serializeListCell(items));
  }
  const effective = effectiveScalarColForDecode(colDef);
  return Schema.encodeUnknownResult(effective.csvSchema)(value);
}

function makeCleanRowView(
  table: AnyTableDef,
  rowObj: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const clean: Record<string, unknown> = {};
  for (const colName of table.columnNames) {
    if (table.columns[colName]!.kind === "devNote") continue;
    if (Object.hasOwn(rowObj, colName) && rowObj[colName] !== undefined) {
      setOwn(clean, colName, rowObj[colName]);
    }
  }
  return cloneAndFreezeRow(clean);
}

function runRowRulesAndHook(
  table: AnyTableDef,
  rowObj: Readonly<Record<string, unknown>>,
  meta: {
    readonly file: string;
    readonly rowIndex: number;
    readonly line?: number;
    readonly cellPositions?: Readonly<Record<string, CsvCellPosition>>;
    readonly rowId?: string;
    readonly pathPrefix: string;
  },
  issues: TableIssue[],
): void {
  let onlyForFailed = false;
  for (const colName of table.columnNames) {
    const rule = table.columns[colName]!.onlyFor;
    if (!rule) continue;
    const controlVal = Object.hasOwn(rowObj, rule.column) ? rowObj[rule.column] : undefined;
    const cellPresent = Object.hasOwn(rowObj, colName) && rowObj[colName] !== undefined;
    const matches =
      controlVal !== undefined && rule.values.some((allowed) => allowed === controlVal);

    if (!matches && cellPresent) {
      onlyForFailed = true;
      const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, colName);
      issues.push({
        table: table.name,
        file: meta.file,
        path: `${meta.pathPrefix}.${colName}`,
        ...loc,
        row: meta.rowIndex,
        ...(meta.rowId !== undefined && { rowId: meta.rowId }),
        column: colName,
        message: `Column "${colName}" is only allowed when ${rule.column} is ${rule.values.map((v) => JSON.stringify(v)).join(" | ")} (got ${rule.column}=${JSON.stringify(controlVal)})`,
      });
    } else if (matches && rule.required === true && !cellPresent) {
      onlyForFailed = true;
      const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, colName);
      issues.push({
        table: table.name,
        file: meta.file,
        path: `${meta.pathPrefix}.${colName}`,
        ...loc,
        row: meta.rowIndex,
        ...(meta.rowId !== undefined && { rowId: meta.rowId }),
        column: colName,
        message: `Column "${colName}" is required when ${rule.column}=${JSON.stringify(controlVal)}`,
      });
    }
  }

  if (onlyForFailed || !table.checkRow) return;

  const cleanRow = makeCleanRowView(table, rowObj);
  const pushRowIssue = (column: string | undefined, message: string) => {
    const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, column);
    issues.push({
      table: table.name,
      file: meta.file,
      path: column ? `${meta.pathPrefix}.${column}` : meta.pathPrefix,
      ...loc,
      row: meta.rowIndex,
      ...(meta.rowId !== undefined && { rowId: meta.rowId }),
      ...(column !== undefined && { column }),
      message,
    });
  };

  const ctx: RowCheckContext<string> = {
    table: table.name,
    file: meta.file,
    rowIndex: meta.rowIndex,
    ...(meta.line !== undefined && { line: meta.line }),
    error(column, message) {
      pushRowIssue(column, message);
    },
    report(issue) {
      if (typeof issue === "string") {
        pushRowIssue(undefined, issue);
      } else {
        pushRowIssue(issue.column, issue.message);
      }
    },
  };

  const returned = table.checkRow(cleanRow, ctx);
  if (returned !== undefined) {
    const list = Array.isArray(returned) ? returned : [returned];
    for (const item of list) {
      pushRowIssue(item.column, item.message);
    }
  }
}

function validateConstantsRowSemantics(
  tableName: string,
  mode: Extract<TableMode, { readonly kind: "constants" }>,
  rowKey: string | undefined,
  rowUnit: string | undefined,
  meta: {
    readonly file: string;
    readonly rowIndex: number;
    readonly line?: number;
    readonly cellPositions?: Readonly<Record<string, CsvCellPosition>>;
    readonly pathPrefix: string;
  },
  issues: TableIssue[],
): boolean {
  if (rowKey === undefined) return true;
  const spec = resolveConstantEntrySpec(mode, rowKey, rowUnit);
  if (!spec.keyAllowed) {
    const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, mode.keyColumn);
    issues.push({
      table: tableName,
      file: meta.file,
      path: `${meta.pathPrefix}.${mode.keyColumn}`,
      ...loc,
      row: meta.rowIndex,
      rowId: rowKey,
      column: mode.keyColumn,
      message: `Unregistered constant "${rowKey}"`,
    });
    return false;
  }
  if (
    spec.expectedUnit !== undefined &&
    mode.typeColumn !== undefined &&
    rowUnit !== undefined &&
    rowUnit !== spec.expectedUnit
  ) {
    const loc = resolveCellIssueLocation(meta.cellPositions, meta.line, mode.typeColumn);
    issues.push({
      table: tableName,
      file: meta.file,
      path: `${meta.pathPrefix}.${mode.typeColumn}`,
      ...loc,
      row: meta.rowIndex,
      rowId: rowKey,
      column: mode.typeColumn,
      message: `Constant "${rowKey}" unit must be "${spec.expectedUnit}", got "${rowUnit}"`,
    });
    return false;
  }
  return true;
}

function validateConstantsCompleteness(
  tableName: string,
  mode: Extract<TableMode, { readonly kind: "constants" }>,
  seenKeys: ReadonlySet<string>,
  file: string,
  issues: TableIssue[],
): void {
  if (!mode.entries) return;
  for (const expectedKey of Object.keys(mode.entries)) {
    if (!seenKeys.has(expectedKey)) {
      issues.push({
        table: tableName,
        file,
        path: expectedKey,
        line: 1,
        columnOffset: 1,
        rowId: expectedKey,
        column: mode.keyColumn,
        message: `Missing required constant "${expectedKey}"`,
      });
    }
  }
}

function computeCanonicalRowKey(
  table: AnyTableDef,
  rowObj: Readonly<Record<string, unknown>>,
  fallbackIndex: number,
):
  | { readonly ok: true; readonly key: string; readonly keyColumn?: string }
  | { readonly ok: false } {
  switch (table.mode.kind) {
    case "key": {
      const val = Object.hasOwn(rowObj, table.mode.column) ? rowObj[table.mode.column] : undefined;
      if (typeof val !== "string" && typeof val !== "number") return { ok: false };
      return { ok: true, key: String(val), keyColumn: table.mode.column };
    }
    case "constants": {
      const val = Object.hasOwn(rowObj, table.mode.keyColumn)
        ? rowObj[table.mode.keyColumn]
        : undefined;
      if (typeof val !== "string") return { ok: false };
      return { ok: true, key: val, keyColumn: table.mode.keyColumn };
    }
    case "compositeKey": {
      const parts: TableKeyScalar[] = [];
      for (const colName of table.mode.columns) {
        const val = Object.hasOwn(rowObj, colName) ? rowObj[colName] : undefined;
        if (typeof val !== "string" && typeof val !== "number") return { ok: false };
        parts.push(val);
      }
      return {
        ok: true,
        key: encodeTupleKey(parts),
        keyColumn: table.mode.columns[table.mode.columns.length - 1]!,
      };
    }
    case "groupBy":
      return { ok: true, key: String(fallbackIndex) };
  }
}

type DecodedCellResult =
  | { readonly ok: true; readonly value: unknown; readonly omit: boolean }
  | { readonly ok: false; readonly message: string };

function decodeTableRow(
  table: AnyTableDef,
  file: string,
  rowIndex: number,
  effectiveRow: number,
  rowKeyHint: string | undefined,
  line: number | undefined,
  cellPositions: Readonly<Record<string, CsvCellPosition>> | undefined,
  decodeCell: (colDef: AnyColumnDef | undefined, colName: string) => DecodedCellResult,
  issues: TableIssue[],
): {
  readonly entry: TableRowEntry;
  readonly keyInfo: ReturnType<typeof computeCanonicalRowKey>;
} {
  const out: Record<string, unknown> = { $row: effectiveRow };
  let rowCellFailed = false;

  const pushCellIssue = (
    pathPrefix: string,
    column: string,
    message: string,
    rowId?: string,
  ): void => {
    issues.push({
      table: table.name,
      file,
      path: `${pathPrefix}.${column}`,
      ...resolveCellIssueLocation(cellPositions, line, column),
      row: rowIndex,
      ...(rowId !== undefined && { rowId }),
      column,
      message,
    });
  };

  if (table.mode.kind === "constants") {
    const { keyColumn, valueColumn, typeColumn } = table.mode;
    const keyDec = decodeCell(table.columns[keyColumn]!, keyColumn);
    let rowKey: string | undefined;
    if (!keyDec.ok) {
      rowCellFailed = true;
      pushCellIssue(rowKeyHint ?? `row[${rowIndex}]`, keyColumn, keyDec.message, rowKeyHint);
    } else {
      rowKey = keyDec.value as string;
      setOwn(out, keyColumn, rowKey);
    }

    const pathPrefix = rowKeyHint ?? rowKey ?? `row[${rowIndex}]`;
    const rowId = rowKeyHint ?? rowKey;

    let rowUnit: string | undefined;
    if (typeColumn !== undefined) {
      const typeDec = decodeCell(table.columns[typeColumn]!, typeColumn);
      if (!typeDec.ok) {
        rowCellFailed = true;
        pushCellIssue(pathPrefix, typeColumn, typeDec.message, rowId);
      } else {
        rowUnit = typeDec.value as string;
        setOwn(out, typeColumn, rowUnit);
      }
    }

    const semOk = validateConstantsRowSemantics(
      table.name,
      table.mode,
      rowKey,
      rowUnit,
      { file, rowIndex, line, cellPositions, pathPrefix },
      issues,
    );
    if (!semOk) rowCellFailed = true;

    const entrySpec = resolveConstantEntrySpec(table.mode, rowKey, rowUnit);
    if (entrySpec.keyAllowed) {
      const valDec = decodeCell(entrySpec.valueDef, valueColumn);
      if (!valDec.ok) {
        rowCellFailed = true;
        pushCellIssue(pathPrefix, valueColumn, valDec.message, rowId);
      } else if (!valDec.omit) {
        setOwn(out, valueColumn, valDec.value);
      }
    }

    for (const colName of table.columnNames) {
      if (colName === keyColumn || colName === valueColumn || colName === typeColumn) continue;
      const dec = decodeCell(table.columns[colName]!, colName);
      if (!dec.ok) {
        rowCellFailed = true;
        pushCellIssue(pathPrefix, colName, dec.message, rowId);
      } else if (!dec.omit) {
        setOwn(out, colName, dec.value);
      }
    }
  } else {
    let tentativeRowId = rowKeyHint;
    for (const colName of table.columnNames) {
      const decoded = decodeCell(table.columns[colName]!, colName);
      if (!decoded.ok) {
        rowCellFailed = true;
        pushCellIssue(
          tentativeRowId ?? `row[${rowIndex}]`,
          colName,
          decoded.message,
          tentativeRowId,
        );
        continue;
      }
      if (!decoded.omit) {
        setOwn(out, colName, decoded.value);
        if (
          rowKeyHint === undefined &&
          table.mode.kind === "key" &&
          colName === table.mode.column
        ) {
          tentativeRowId = String(decoded.value);
        }
      }
    }
  }

  const entry = cloneAndFreezeRow(out) as TableRowEntry;
  const keyInfo = computeCanonicalRowKey(table, entry, rowIndex);

  if (
    rowKeyHint !== undefined &&
    table.mode.kind !== "groupBy" &&
    keyInfo.ok &&
    keyInfo.key !== rowKeyHint
  ) {
    rowCellFailed = true;
    pushCellIssue(
      rowKeyHint,
      keyInfo.keyColumn!,
      `Row primary key "${keyInfo.key}" does not match map key "${rowKeyHint}"`,
      rowKeyHint,
    );
  }

  const resolvedKey =
    rowKeyHint !== undefined
      ? table.mode.kind === "groupBy"
        ? String(rowIndex)
        : rowKeyHint
      : keyInfo.ok
        ? keyInfo.key
        : undefined;

  if (!rowCellFailed) {
    runRowRulesAndHook(
      table,
      entry,
      {
        file,
        rowIndex,
        line,
        cellPositions,
        rowId: table.mode.kind === "groupBy" ? undefined : resolvedKey,
        pathPrefix: resolvedKey ?? `row[${rowIndex}]`,
      },
      issues,
    );
  }

  return { entry, keyInfo };
}

/**
 * Parses a CSV file against a `TableDef` into the canonical single-map `TableDataRoot`
 * with physical row indices stored in `$row`.
 */
export function parseTableCsvToData(
  table: AnyTableDef,
  csvText: string,
  file: string,
): TableDataRoot {
  let csvRows;
  try {
    csvRows = parseCsvTable(csvText, file, table.columnNames);
  } catch (error) {
    if (error instanceof CsvParseError) {
      throw new TableValidationError(
        error.issues.map((i) => ({
          table: table.name,
          file,
          path: i.column ?? (i.row !== undefined ? `row[${i.row}]` : ""),
          line: i.line,
          ...(i.columnOffset !== undefined && { columnOffset: i.columnOffset }),
          ...(i.row !== undefined && { row: i.row }),
          ...(i.column !== undefined && { column: i.column }),
          message: i.message,
        })),
      );
    }
    throw error;
  }

  const issues: TableIssue[] = [];
  const rows: Record<string, TableRowEntry> = {};
  const orderedEntries: OrderedTableEntry[] = [];
  const seenKeys = new Map<string, number>();

  for (let idx = 0; idx < csvRows.length; idx++) {
    const csvRow = csvRows[idx]!;
    const cellPositions = getCsvRowCellPositions(csvRow);
    const { entry, keyInfo } = decodeTableRow(
      table,
      file,
      idx,
      idx,
      undefined,
      csvRow.line,
      cellPositions,
      (colDef, colName) => {
        const rawText = Object.hasOwn(csvRow.cells, colName) ? csvRow.cells[colName]! : "";
        if (colDef === undefined) {
          return rawText === ""
            ? { ok: false, message: "Required column cannot be empty" }
            : { ok: true, value: undefined, omit: true };
        }
        return decodeCellFromCsv(colDef, rawText);
      },
      issues,
    );

    if (keyInfo.ok) {
      if (table.mode.kind !== "groupBy") {
        const prevLine = seenKeys.get(keyInfo.key);
        if (prevLine !== undefined) {
          const dupCol = keyInfo.keyColumn!;
          const label =
            table.mode.kind === "compositeKey"
              ? `Duplicate composite primary key (${table.mode.columns.map((c) => `${c}=${JSON.stringify(entry[c])}`).join(", ")}) (first seen at line ${prevLine})`
              : `Duplicate primary key "${keyInfo.key}" (first seen at line ${prevLine})`;
          issues.push({
            table: table.name,
            file,
            path: `${keyInfo.key}.${dupCol}`,
            ...resolveCellIssueLocation(cellPositions, csvRow.line, dupCol),
            row: idx,
            rowId: keyInfo.key,
            column: dupCol,
            message: label,
          });
          continue;
        }
        seenKeys.set(keyInfo.key, csvRow.line);
      }
      csvLineByRowEntry.set(entry, csvRow.line);
      if (cellPositions !== undefined) csvCellPosByRowEntry.set(entry, cellPositions);
      setOwn(rows, keyInfo.key, entry);
      orderedEntries.push(
        Object.freeze({ key: keyInfo.key, row: entry, rowIndex: idx, line: csvRow.line }),
      );
    }
  }

  if (table.mode.kind === "constants") {
    validateConstantsCompleteness(table.name, table.mode, new Set(seenKeys.keys()), file, issues);
  }

  if (issues.length > 0) {
    throw new TableValidationError(issues);
  }
  const frozenRoot = freezeRow(rows);
  tableRootMetaByData.set(frozenRoot, {
    table,
    file,
    orderedEntries: Object.freeze(orderedEntries),
  });
  return frozenRoot;
}

/**
 * Validates and normalizes an in-memory `DataRoot` object (`{ [rowKey]: { $row?, ... } }`,
 * or an array of row objects for `groupBy` tables).
 * Rows omitting `$row` are appended after `maxRow` (`compareKeys` order for keyed tables,
 * exact entry order for `groupBy` tables).
 * Validation (`onlyFor` & `checkRow`) always runs in canonical `$row` CSV order—never JS `Object.entries` order.
 */
export function normalizeTableData(table: AnyTableDef, raw: unknown, file: string): TableDataRoot {
  if (Predicate.isObject(raw) && !Array.isArray(raw)) {
    const existingMeta = tableRootMetaByData.get(raw);
    if (existingMeta && existingMeta.table === table) {
      if (existingMeta.file === file) {
        return raw as TableDataRoot;
      }
      const rebound: Record<string, TableRowEntry> = {};
      for (const e of existingMeta.orderedEntries) {
        setOwn(rebound, e.key, e.row);
      }
      const frozenRebound = Object.freeze(rebound);
      tableRootMetaByData.set(frozenRebound, {
        table,
        file,
        orderedEntries: existingMeta.orderedEntries,
      });
      return frozenRebound;
    }
  }

  let rawEntries: [string, unknown][];
  if (Array.isArray(raw) && table.mode.kind === "groupBy") {
    rawEntries = raw.map((item, idx) => [String(idx), item]);
  } else if (Predicate.isObject(raw) && !Array.isArray(raw)) {
    rawEntries = Object.entries(raw as Record<string, unknown>);
  } else {
    throw new TableValidationError([
      {
        table: table.name,
        file,
        path: "",
        message: "Table data must be an object map keyed by primary key",
      },
    ]);
  }

  const issues: TableIssue[] = [];
  const declaredCols = new Set(table.columnNames);
  let maxRow = -1;

  interface StagedEntry {
    readonly key: string;
    readonly rowObj: Record<string, unknown>;
    readonly hasValidRow: boolean;
    readonly explicitRow?: number;
    readonly preservedLine?: number;
    readonly preservedPositions?: Readonly<Record<string, CsvCellPosition>>;
  }

  const staged: StagedEntry[] = [];
  const missingRowOrderKeys: string[] = [];

  for (let i = 0; i < rawEntries.length; i++) {
    const [key, val] = rawEntries[i]!;
    if (!Predicate.isObject(val) || Array.isArray(val)) {
      issues.push({
        table: table.name,
        file,
        path: key,
        row: i,
        rowId: key,
        message: "Row data must be an object",
      });
      continue;
    }
    const rowObj = val as Record<string, unknown>;
    const preservedLine = csvLineByRowEntry.get(rowObj);
    const preservedPositions = csvCellPosByRowEntry.get(rowObj);
    const rowIndexVal = Object.hasOwn(rowObj, "$row") ? rowObj.$row : undefined;
    let hasValidRow = false;
    let explicitRow: number | undefined;

    if (rowIndexVal !== undefined) {
      if (typeof rowIndexVal !== "number" || !Number.isFinite(rowIndexVal)) {
        issues.push({
          table: table.name,
          file,
          path: `${key}.$row`,
          ...(preservedLine !== undefined && { line: preservedLine }),
          rowId: key,
          column: "$row",
          message: "$row must be a finite number",
        });
        missingRowOrderKeys.push(key);
      } else {
        hasValidRow = true;
        explicitRow = rowIndexVal;
        if (rowIndexVal > maxRow) maxRow = rowIndexVal;
      }
    } else {
      missingRowOrderKeys.push(key);
    }

    staged.push({
      key,
      rowObj,
      hasValidRow,
      ...(explicitRow !== undefined && { explicitRow }),
      ...(preservedLine !== undefined && { preservedLine }),
      ...(preservedPositions !== undefined && { preservedPositions }),
    });
  }

  // Assign missing `$row` weights BEFORE sorting so we validate in true canonical CSV order (`10 -> 2`),
  // never in V8 `Object.entries` integer-index order (`2 -> 10`).
  if (table.mode.kind !== "groupBy") {
    missingRowOrderKeys.sort(compareKeys);
  }
  const assignedRow = new Map<string, number>();
  let nextRow = Math.floor(maxRow) + 1;
  for (const key of missingRowOrderKeys) {
    assignedRow.set(key, nextRow++);
  }

  const orderedStaged = staged
    .map((item) => ({
      ...item,
      effectiveRow: item.hasValidRow ? item.explicitRow! : assignedRow.get(item.key)!,
    }))
    .sort((a, b) => a.effectiveRow - b.effectiveRow || compareKeys(a.key, b.key));

  const normalizedEntries: {
    readonly key: string;
    readonly entry: TableRowEntry;
    readonly rowIndex: number;
    readonly line?: number;
  }[] = [];

  for (let canonicalIdx = 0; canonicalIdx < orderedStaged.length; canonicalIdx++) {
    const { key, rowObj, effectiveRow, preservedLine, preservedPositions } =
      orderedStaged[canonicalIdx]!;

    for (const field of Object.keys(rowObj)) {
      if (field !== "$row" && !declaredCols.has(field)) {
        issues.push({
          table: table.name,
          file,
          path: `${key}.${field}`,
          ...resolveCellIssueLocation(preservedPositions, preservedLine, field),
          row: canonicalIdx,
          rowId: key,
          column: field,
          message: `Unknown column "${field}"`,
        });
      }
    }

    const { entry: typedEntry } = decodeTableRow(
      table,
      file,
      canonicalIdx,
      effectiveRow,
      key,
      preservedLine,
      preservedPositions,
      (colDef, colName) => {
        const cellVal = Object.hasOwn(rowObj, colName) ? rowObj[colName] : undefined;
        if (cellVal === undefined) {
          if (colDef !== undefined && colDef.optional) {
            return { ok: true, value: undefined, omit: true };
          }
          return { ok: false, message: "Missing required column" };
        }
        if (colDef === undefined || (colDef.kind === "devNote" && cellVal === "")) {
          return { ok: true, value: undefined, omit: true };
        }
        const res = validateCellValue(colDef, cellVal);
        return res.ok ? { ok: true, value: res.value, omit: false } : res;
      },
      issues,
    );

    const outKeyKey = table.mode.kind === "groupBy" ? String(canonicalIdx) : key;
    if (preservedLine !== undefined) {
      csvLineByRowEntry.set(typedEntry, preservedLine);
    }
    if (preservedPositions !== undefined) {
      csvCellPosByRowEntry.set(typedEntry, preservedPositions);
    }
    const inferredLine =
      preservedLine !== undefined
        ? preservedLine
        : Number.isInteger(effectiveRow) && effectiveRow >= 0
          ? effectiveRow + 2
          : undefined;
    normalizedEntries.push({
      key: outKeyKey,
      entry: typedEntry,
      rowIndex: canonicalIdx,
      ...(inferredLine !== undefined && { line: inferredLine }),
    });
  }

  if (table.mode.kind === "constants") {
    validateConstantsCompleteness(
      table.name,
      table.mode,
      new Set(normalizedEntries.map((e) => e.key)),
      file,
      issues,
    );
  }

  if (issues.length > 0) {
    throw new TableValidationError(issues);
  }

  const result: Record<string, TableRowEntry> = {};
  const orderedMeta: OrderedTableEntry[] = [];
  for (const item of normalizedEntries) {
    setOwn(result, item.key, item.entry);
    orderedMeta.push(
      Object.freeze({
        key: item.key,
        row: item.entry,
        rowIndex: item.rowIndex,
        ...(item.line !== undefined && { line: item.line }),
      }),
    );
  }
  const frozenResult = freezeRow(result);
  tableRootMetaByData.set(frozenResult, {
    table,
    file,
    orderedEntries: Object.freeze(orderedMeta),
  });
  return frozenResult;
}

/**
 * Serializes a normalized `TableDataRoot` to canonical RFC 4180 CSV ordered by
 * `($row, compareKeys(key))`, stripping `$row` and preserving exact row sequence.
 */
export function serializeTableDataToCsv(table: AnyTableDef, data: TableDataRoot): string {
  const ordered = orderedTableEntries(data);
  const csvRows: Record<string, string>[] = [];

  for (const { key, row } of ordered) {
    const encodedRow: Record<string, string> = Object.create(null);
    const constMode = table.mode.kind === "constants" ? table.mode : undefined;
    const rowUnit =
      constMode?.typeColumn !== undefined && Object.hasOwn(row, constMode.typeColumn)
        ? (row[constMode.typeColumn] as string)
        : undefined;

    for (const colName of table.columnNames) {
      const colDef =
        constMode !== undefined && colName === constMode.valueColumn
          ? (resolveConstantRowValueDef(constMode, key, rowUnit) ?? table.columns[colName]!)
          : table.columns[colName]!;
      const value = Object.hasOwn(row, colName) ? row[colName] : undefined;
      if (value === undefined) {
        encodedRow[colName] = "";
        continue;
      }
      const encoded = encodeCellToCsv(colDef, value);
      if (Result.isFailure(encoded)) {
        throw new Error(
          `[tables] cannot serialize ${table.name}.${key}.${colName}: ${formatIssue(encoded.failure.issue)}`,
        );
      }
      encodedRow[colName] = encoded.success;
    }
    csvRows.push(encodedRow);
  }

  return serializeCsvTable(table.columnNames, csvRows);
}

/**
 * Produces the canonical runtime row array for a table: sorted by `($row, compareKeys(key))`,
 * stripping `$row` and every `col.devNote()` column. Used by `runContentHash` and subpackage payloads.
 */
export function runtimeTableContent(
  table: AnyTableDef,
  data: TableDataRoot,
): readonly Readonly<Record<string, unknown>>[] {
  const ordered = orderedTableRows(data);
  const runtimeCols = table.columnNames.filter((name) => table.columns[name]!.kind !== "devNote");

  return ordered.map((row) => {
    const out: Record<string, unknown> = {};
    for (const colName of runtimeCols) {
      const value = Object.hasOwn(row, colName) ? row[colName] : undefined;
      if (value !== undefined) {
        setOwn(out, colName, Array.isArray(value) ? [...value] : value);
      }
    }
    return out;
  });
}

export function isMessageParamAssignable(
  colKind: MessageParamKind,
  msgKind: MessageParamKind,
): boolean {
  if (colKind === msgKind) return true;
  if (msgKind === "text") return colKind === "number" || colKind === "select";
  if (msgKind === "date") return colKind === "number";
  return false;
}

export function matchesMessageContract(
  colParams: MessageParamSpec | undefined,
  msgContract: Readonly<Record<string, MessageParamKind>>,
): boolean {
  const colKeys = colParams ? Object.keys(colParams) : [];
  const msgKeys = Object.keys(msgContract);
  if (colKeys.length !== msgKeys.length) return false;
  for (const key of colKeys) {
    if (!Object.hasOwn(msgContract, key)) return false;
    const msgKind = msgContract[key]!;
    if (!isMessageParamAssignable(colParams![key]!, msgKind)) return false;
  }
  return true;
}

/**
 * Builds a canonical `MainTableSnapshot` from `DatabaseDef` and runtime row arrays
 * (or `TableDataRoot` map via `runtimeTableContent`), shared across build, runtime, and editor PlayRun.
 */
export function buildDatabaseMainSnapshot(
  db: DatabaseDef,
  tablesOrData: Readonly<
    Record<string, readonly Readonly<Record<string, unknown>>[] | TableDataRoot>
  >,
  options?: { readonly subpackages?: Readonly<Record<string, string>> },
): MainTableSnapshot {
  const runtimeTables: Record<string, readonly Readonly<Record<string, unknown>>[]> = {};
  for (const table of db.tableList) {
    if (options?.subpackages && Object.hasOwn(options.subpackages, table.name)) continue;
    const src = Object.hasOwn(tablesOrData, table.name) ? tablesOrData[table.name] : undefined;
    if (src === undefined) {
      setOwn(runtimeTables, table.name, []);
    } else if (Array.isArray(src)) {
      setOwn(runtimeTables, table.name, src as readonly Readonly<Record<string, unknown>>[]);
    } else {
      setOwn(runtimeTables, table.name, runtimeTableContent(table, src as TableDataRoot));
    }
  }
  return buildMainTableSnapshot(db.tableList, runtimeTables, options);
}

export interface DatabaseValidationContext {
  /** Overrides `db.dir` when resolving relative CSV paths (e.g. `project.config.tables.dir`). */
  readonly dir?: string;
  /** Optional explicit per-table file path map `{ [tableName]: file }`. */
  readonly filesByTable?: Readonly<Record<string, string>>;
  /** Base source message catalog param contracts: `{ [messageKey]: { [paramName]: ParamKind } }`. */
  readonly messageContracts?: Readonly<Record<string, Readonly<Record<string, MessageParamKind>>>>;
  /** Valid project asset paths grouped by asset kind (e.g. `{ texture: new Set(["icons/fork.png"]) }`). */
  readonly assets?: Readonly<Record<string, ReadonlySet<string>>>;
}

interface RowMeta {
  readonly rowIndex: number;
  readonly rowKey: string;
  readonly line?: number;
  readonly cellPositions?: Readonly<Record<string, CsvCellPosition>>;
}

function buildDecodedViewsForCheck(
  db: DatabaseDef,
  normalizedByName: ReadonlyMap<string, TableDataRoot>,
  resolvedFileByTable: ReadonlyMap<string, string>,
): {
  readonly views: Record<string, unknown>;
  readonly rowMetaByObject: WeakMap<object, { readonly tableName: string; readonly meta: RowMeta }>;
  readonly tableMetaByName: ReadonlyMap<
    string,
    {
      readonly table: AnyTableDef;
      readonly file: string;
      readonly byIndex: readonly RowMeta[];
      readonly byKey: ReadonlyMap<string, RowMeta>;
    }
  >;
} {
  const views: Record<string, unknown> = {};
  const rowMetaByObject = new WeakMap<
    object,
    { readonly tableName: string; readonly meta: RowMeta }
  >();
  const tableMetaByName = new Map<
    string,
    {
      readonly table: AnyTableDef;
      readonly file: string;
      readonly byIndex: readonly RowMeta[];
      readonly byKey: ReadonlyMap<string, RowMeta>;
    }
  >();

  for (const [propKey, table] of Object.entries(db.tables)) {
    const file = resolvedFileByTable.get(table.name) ?? `${db.dir}/${table.name}.csv`;
    const data = normalizedByName.get(table.name)!;
    const ordered = orderedTableEntries(data);
    const runtimeCols = table.columnNames.filter((c) => table.columns[c]!.kind !== "devNote");

    const cleanRows: Readonly<Record<string, unknown>>[] = [];
    const byIndex: RowMeta[] = [];
    const byKey = new Map<string, RowMeta>();

    for (const entry of ordered) {
      const clean: Record<string, unknown> = {};
      for (const colName of runtimeCols) {
        const val = Object.hasOwn(entry.row, colName) ? entry.row[colName] : undefined;
        if (val !== undefined) {
          setOwn(clean, colName, val);
        }
      }
      const frozenRow = cloneAndFreezeRow(clean);
      const cellPositions = csvCellPosByRowEntry.get(entry.row);
      const meta: RowMeta = {
        rowIndex: entry.rowIndex,
        rowKey: entry.key,
        ...(entry.line !== undefined && { line: entry.line }),
        ...(cellPositions !== undefined && { cellPositions }),
      };
      cleanRows.push(frozenRow);
      byIndex.push(meta);
      if (table.mode.kind !== "groupBy") {
        byKey.set(entry.key, meta);
      }
      rowMetaByObject.set(frozenRow, { tableName: table.name, meta });
    }

    tableMetaByName.set(table.name, { table, file, byIndex, byKey });

    let view: unknown;
    switch (table.mode.kind) {
      case "key": {
        const keyCol = table.mode.column;
        const {
          name: _n,
          all: rows,
          ...rest
        } = createLoadedTable(
          table.name,
          cleanRows.map((r) => r[keyCol] as TableKeyScalar),
          cleanRows,
        );
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
      case "compositeKey": {
        const keyCols = table.mode.columns;
        const keys = cleanRows.map(
          (r) => keyCols.map((c) => r[c] as TableKeyScalar) as unknown as CompositeKeyTuple,
        );
        const {
          name: _n,
          all: rows,
          ...rest
        } = createLoadedCompositeTable(table.name, keyCols, keys, cleanRows);
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
      case "groupBy": {
        const groupCols = table.mode.columns;
        const groupTypes = groupCols.map((c) => resolveSchemaColumnScalarKind(table.columns[c]!));
        const {
          name: _n,
          all: rows,
          ...rest
        } = createLoadedGroupedTable(table.name, groupCols, cleanRows, groupTypes);
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
      case "constants": {
        const { keyColumn, valueColumn } = table.mode;
        const ids: string[] = [];
        const valsObj: Record<string, unknown> = {};
        for (const r of cleanRows) {
          const k = r[keyColumn] as string;
          ids.push(k);
          setOwn(valsObj, k, r[valueColumn]);
        }
        const {
          name: _n,
          all: rows,
          byId: _byId,
          ...rest
        } = createLoadedConstantsTable(table.name, ids, cleanRows, valsObj);
        view = Object.freeze({ table: table.name, file, rows, ...rest });
        break;
      }
    }

    setOwn(views, propKey, view);
  }

  return { views: Object.freeze(views), rowMetaByObject, tableMetaByName };
}

/**
 * Validates every table in `db` along with cross-table `col.ref` foreign keys,
 * `col.message` source catalog parameter contracts, `col.asset` path existence,
 * and optional whole-database `db.check(views, ctx)` business invariants.
 */
export function validateDatabase<Tables extends Readonly<Record<string, AnyTableDef>>>(
  db: DatabaseDef<Tables>,
  dataByTable: Readonly<Record<string, TableDataRoot>>,
  context: DatabaseValidationContext = {},
): readonly TableIssue[] {
  const issues: TableIssue[] = [];
  const normalizedByName = new Map<string, TableDataRoot>();
  const resolvedFileByTable = new Map<string, string>();
  const tableSet = new Set(db.tableList);
  const effectiveDir = (context.dir ?? db.dir).replace(/^\/+|\/+$/g, "") || db.dir;
  let hasBrokenForeignKeys = false;

  const resolveTableFile = (tableName: string, raw?: unknown): string => {
    if (context.filesByTable && Object.hasOwn(context.filesByTable, tableName)) {
      return context.filesByTable[tableName]!;
    }
    if (Predicate.isObject(raw) && !Array.isArray(raw)) {
      const meta = tableRootMetaByData.get(raw);
      if (meta !== undefined) return meta.file;
    }
    return `${effectiveDir}/${tableName}.csv`;
  };

  for (const table of db.tableList) {
    const raw = Object.hasOwn(dataByTable, table.name) ? dataByTable[table.name] : undefined;
    const file = resolveTableFile(table.name, raw);
    resolvedFileByTable.set(table.name, file);
    if (raw === undefined) {
      issues.push({
        table: table.name,
        file,
        path: "",
        message: `Missing data for table "${table.name}"`,
      });
      continue;
    }
    try {
      normalizedByName.set(table.name, normalizeTableData(table, raw, file));
    } catch (error) {
      if (error instanceof TableValidationError) {
        issues.push(...error.issues);
      } else {
        throw error;
      }
    }
  }

  for (const table of db.tableList) {
    const file = resolvedFileByTable.get(table.name)!;
    const data = normalizedByName.get(table.name);
    if (!data) continue;

    for (const entry of orderedTableEntries(data)) {
      const { key: rowKey, row, rowIndex, line } = entry;
      const cellPositions = csvCellPosByRowEntry.get(row);
      const rowId = table.mode.kind === "groupBy" ? undefined : rowKey;
      const pathPrefix = rowId ?? `row[${rowIndex}]`;

      for (const colName of table.columnNames) {
        const colDef = table.columns[colName]!;
        const value = Object.hasOwn(row, colName) ? row[colName] : undefined;
        if (value === undefined) continue;
        const loc = resolveCellIssueLocation(cellPositions, line, colName);

        const checkScalar = (scalarDef: AnyColumnDef, scalarVal: unknown, subPath: string) => {
          if (scalarDef.kind === "ref") {
            const target = scalarDef.target() as AnyTableDef;
            if (!tableSet.has(target)) {
              hasBrokenForeignKeys = true;
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Foreign key target table "${target.name}" is not registered in defineDatabase`,
              });
              return;
            }
            if (target.mode.kind !== "key" && target.mode.kind !== "constants") {
              hasBrokenForeignKeys = true;
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Foreign key target table "${target.name}" must be a single-column key table (got ${target.mode.kind})`,
              });
              return;
            }
            let expectedScalarKind: "int" | "string";
            try {
              expectedScalarKind = resolveTableKeyScalarKind(target);
            } catch (cycleErr) {
              hasBrokenForeignKeys = true;
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: cycleErr instanceof Error ? cycleErr.message : String(cycleErr),
              });
              return;
            }
            const targetData = normalizedByName.get(target.name);
            const lookupKey = String(scalarVal);
            if (targetData) {
              const typeMatches =
                expectedScalarKind === "int"
                  ? typeof scalarVal === "number" && Number.isSafeInteger(scalarVal)
                  : typeof scalarVal === "string";
              if (!typeMatches || !Object.hasOwn(targetData, lookupKey)) {
                hasBrokenForeignKeys = true;
                issues.push({
                  table: table.name,
                  file,
                  path: subPath,
                  ...loc,
                  row: rowIndex,
                  ...(rowId !== undefined && { rowId }),
                  column: colName,
                  message: `Foreign key "${lookupKey}" does not exist in target table "${target.name}"`,
                });
              }
            }
          } else if (scalarDef.kind === "message" && context.messageContracts !== undefined) {
            const key = String(scalarVal);
            if (!Object.hasOwn(context.messageContracts, key)) {
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Message key "${key}" does not exist in source catalog`,
              });
              return;
            }
            const msgContract = context.messageContracts[key]!;
            if (!matchesMessageContract(scalarDef.messageParams, msgContract)) {
              const expected = scalarDef.messageParams
                ? JSON.stringify(scalarDef.messageParams)
                : "no params";
              const actual =
                Object.keys(msgContract).length > 0 ? JSON.stringify(msgContract) : "no params";
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Message "${key}" param contract mismatch: column declares ${expected}, source message has ${actual}`,
              });
            }
          } else if (scalarDef.kind === "asset" && context.assets !== undefined) {
            const known = Object.hasOwn(context.assets, scalarDef.assetKind)
              ? context.assets[scalarDef.assetKind]
              : undefined;
            const pathStr = String(scalarVal);
            if (!known || !known.has(pathStr)) {
              issues.push({
                table: table.name,
                file,
                path: subPath,
                ...loc,
                row: rowIndex,
                ...(rowId !== undefined && { rowId }),
                column: colName,
                message: `Asset (${scalarDef.assetKind}) "${pathStr}" does not exist`,
              });
            }
          }
        };

        if (colDef.kind === "list") {
          const items = value as readonly unknown[];
          for (let i = 0; i < items.length; i++) {
            checkScalar(colDef.item, items[i], `${pathPrefix}.${colName}[${i}]`);
          }
        } else {
          checkScalar(colDef, value, `${pathPrefix}.${colName}`);
        }
      }
    }
  }

  if (
    db.check !== undefined &&
    normalizedByName.size === db.tableList.length &&
    !hasBrokenForeignKeys
  ) {
    const { views, rowMetaByObject, tableMetaByName } = buildDecodedViewsForCheck(
      db,
      normalizedByName,
      resolvedFileByTable,
    );

    const recordDbIssue = (input: DatabaseCheckIssueInput) => {
      const tableName = typeof input.table === "string" ? input.table : input.table.name;
      const tMeta = tableMetaByName.get(tableName);
      const file = tMeta ? tMeta.file : resolveTableFile(tableName);
      const isGroupBy = tMeta?.table.mode.kind === "groupBy";

      let resolvedMeta: RowMeta | undefined;
      const target = input.row;
      if (target !== undefined && target !== null && tMeta) {
        if (Array.isArray(target)) {
          resolvedMeta = tMeta.byKey.get(encodeTupleKey(target as readonly TableKeyScalar[]));
        } else if (typeof target === "object") {
          if (
            "index" in target &&
            typeof (target as { readonly index: unknown }).index === "number"
          ) {
            const idx = (target as { readonly index: number }).index;
            if (!rowMetaByObject.has(target)) {
              resolvedMeta = tMeta.byIndex[idx];
            }
          }
          if (!resolvedMeta) {
            const hit = rowMetaByObject.get(target);
            if (hit && hit.tableName === tableName) {
              resolvedMeta = hit.meta;
            }
          }
        } else if (typeof target === "string") {
          resolvedMeta = tMeta.byKey.get(target);
        } else if (typeof target === "number") {
          // Never fall back a missing numeric primary key to `byIndex`!
          // Row-index addressing is strictly limited to `groupBy` tables or explicit `{ index: n }`.
          if (isGroupBy) {
            resolvedMeta = tMeta.byIndex[target];
          } else {
            resolvedMeta = tMeta.byKey.get(String(target));
          }
        }
      }

      const cellLoc =
        resolvedMeta !== undefined
          ? resolveCellIssueLocation(resolvedMeta.cellPositions, resolvedMeta.line, input.column)
          : undefined;
      const line =
        input.line ??
        cellLoc?.line ??
        resolvedMeta?.line ??
        (target === undefined || target === null ? 1 : undefined);
      const columnOffset =
        cellLoc?.columnOffset ?? (target === undefined || target === null ? 1 : undefined);
      const rowIdx = resolvedMeta?.rowIndex;
      const rowId =
        !isGroupBy && resolvedMeta
          ? resolvedMeta.rowKey
          : typeof target === "string"
            ? target
            : typeof target === "number" && !isGroupBy
              ? String(target)
              : Array.isArray(target)
                ? encodeTupleKey(target as readonly TableKeyScalar[])
                : undefined;
      const pathBase = rowId !== undefined ? rowId : rowIdx !== undefined ? `row[${rowIdx}]` : "";
      const path =
        input.column !== undefined
          ? pathBase
            ? `${pathBase}.${input.column}`
            : input.column
          : pathBase;

      issues.push({
        table: tableName,
        file,
        path,
        ...(line !== undefined && { line }),
        ...(columnOffset !== undefined && { columnOffset }),
        ...(rowIdx !== undefined && { row: rowIdx }),
        ...(rowId !== undefined && { rowId }),
        ...(input.column !== undefined && { column: input.column }),
        message: input.message,
      });
    };

    const ctx: TableCheckContext<Tables> = {
      error(
        table: AnyTableDef | string,
        row: DatabaseRowTarget,
        column: string | undefined,
        message: string,
      ) {
        recordDbIssue({
          table,
          row,
          ...(column !== undefined && { column }),
          message,
        });
      },
      report: recordDbIssue,
    };

    const returned = db.check(views as DecodedDatabaseViews<Tables>, ctx);
    if (returned !== undefined) {
      for (const item of returned) {
        recordDbIssue(item);
      }
    }
  }

  return issues;
}
