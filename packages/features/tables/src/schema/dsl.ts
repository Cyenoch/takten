import { resolveSchemaColumnScalarKind } from "../readers";
import type {
  CompositeKeyTuple,
  GroupKeySpec,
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
// Database Definition & Shared Helpers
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

export function isIntRefColumn(colDef: RefColumnDef): boolean {
  return resolveSchemaColumnScalarKind(colDef) === "int";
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
