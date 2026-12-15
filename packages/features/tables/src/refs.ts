import type { DataReader } from "@takten/assets";

export const TABLE_ASSET_KIND = "table";
export const TABLE_DATA_PREFIX = "@table/";

declare const RowBrand: unique symbol;
declare const SearchTupleBrand: unique symbol;
declare const ValuesBrand: unique symbol;

export type TableKeyScalar = string | number;

export type TableKeyScalarKind = "int" | "string";

export type CompositeKeyTuple = readonly [TableKeyScalar, TableKeyScalar, ...TableKeyScalar[]];

export type GroupKeySpec = TableKeyScalar | CompositeKeyTuple;

export type ConstantsValueMap = object;

/** Widens literal key types (`"fork"` -> `string`, `1` -> `number`) for `has` / `tryGet` queries. */
export type WidenedKey<K extends TableKeyScalar> = K extends number ? number : string;

/** Widens each element of a tuple key to its base scalar (`string` or `number`). */
export type WidenedTuple<T extends readonly TableKeyScalar[]> = T extends readonly [
  infer Head extends TableKeyScalar,
  ...infer Rest extends TableKeyScalar[],
]
  ? readonly [WidenedKey<Head>, ...WidenedTuple<Rest>]
  : number extends T["length"]
    ? readonly TableKeyScalar[]
    : readonly [];

/** Non-empty proper prefix tuples of `T` (e.g. `[K0, K1, K2]` -> `readonly [K0] | readonly [K0, K1]`). */
export type NonEmptyProperPrefix<T extends readonly unknown[]> = number extends T["length"]
  ? readonly [TableKeyScalar, ...TableKeyScalar[]]
  : T extends readonly [...infer Init, unknown]
    ? Init extends readonly [unknown, ...unknown[]]
      ? Readonly<Init> | NonEmptyProperPrefix<Readonly<Init>>
      : never
    : never;

// ---------------------------------------------------------------------------
// 1. Single-Column Key Tables (default `"id"` or custom string/int `keyColumn`)
// ---------------------------------------------------------------------------

/**
 * Pure contract descriptor for a main-package single-key table.
 * Intentionally carries no row data (`defaultRows` does not exist at compile time or runtime):
 * rows are only readable through a per-App `Tables` service snapshot.
 */
export interface MainTableRef<Id extends TableKeyScalar = string, Row = unknown> {
  readonly kind: "main";
  readonly name: string;
  readonly keyColumn: string;
  readonly keyType: TableKeyScalarKind;
  readonly schemaHash: string;
  readonly ids: readonly Id[];
  readonly [RowBrand]?: Row;
}

/**
 * Pure contract descriptor for a subpackage single-key table loaded on demand via `@table/<name>.json`.
 */
export interface SubpackageTableRef<Id extends TableKeyScalar = string, Row = unknown> {
  readonly kind: "subpackage";
  readonly name: string;
  readonly keyColumn: string;
  readonly keyType: TableKeyScalarKind;
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedIds: readonly Id[];
  readonly readRow: (r: DataReader) => Row;
}

export type TableRef<Id extends TableKeyScalar = string, Row = unknown> =
  MainTableRef<Id, Row> | SubpackageTableRef<Id, Row>;

export interface LoadedTable<Id extends TableKeyScalar = string, Row = unknown> {
  readonly name: string;
  readonly ids: readonly Id[];
  readonly byId: Readonly<Record<Id, Row>>;
  readonly all: readonly Row[];
  has(id: Id | WidenedKey<Id>): id is Id;
  get(id: Id): Row;
  tryGet(id: Id | WidenedKey<Id>): Row | undefined;
}

// ---------------------------------------------------------------------------
// 2. Composite Primary Key Tables (`key: readonly [Col0, Col1, ...]`)
// ---------------------------------------------------------------------------

export interface MainCompositeTableRef<
  KeyTuple extends CompositeKeyTuple = CompositeKeyTuple,
  Row = unknown,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
> {
  readonly kind: "main-composite";
  readonly name: string;
  readonly keyColumns: readonly [string, string, ...string[]];
  readonly keyTypes: readonly TableKeyScalarKind[];
  readonly schemaHash: string;
  readonly keys: readonly KeyTuple[];
  readonly [RowBrand]?: Row;
  readonly [SearchTupleBrand]?: SearchTuple;
}

export interface SubpackageCompositeTableRef<
  KeyTuple extends CompositeKeyTuple = CompositeKeyTuple,
  Row = unknown,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
> {
  readonly kind: "subpackage-composite";
  readonly name: string;
  readonly keyColumns: readonly [string, string, ...string[]];
  readonly keyTypes: readonly TableKeyScalarKind[];
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedKeys: readonly KeyTuple[];
  readonly readRow: (r: DataReader) => Row;
  readonly [SearchTupleBrand]?: SearchTuple;
}

export type CompositeTableRef<
  KeyTuple extends CompositeKeyTuple = CompositeKeyTuple,
  Row = unknown,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
> =
  | MainCompositeTableRef<KeyTuple, Row, SearchTuple>
  | SubpackageCompositeTableRef<KeyTuple, Row, SearchTuple>;

export interface LoadedCompositeTable<
  KeyTuple extends CompositeKeyTuple = CompositeKeyTuple,
  Row = unknown,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
> {
  readonly name: string;
  readonly keys: readonly KeyTuple[];
  readonly all: readonly Row[];
  has(key: KeyTuple | SearchTuple | WidenedTuple<SearchTuple>): key is KeyTuple;
  has(...key: KeyTuple | SearchTuple | WidenedTuple<SearchTuple>): boolean;
  get(key: KeyTuple): Row;
  get(...key: KeyTuple): Row;
  tryGet(key: KeyTuple | SearchTuple | WidenedTuple<SearchTuple>): Row | undefined;
  tryGet(...key: KeyTuple | SearchTuple | WidenedTuple<SearchTuple>): Row | undefined;
  prefix(prefix: NonEmptyProperPrefix<SearchTuple>): readonly Row[];
  prefix(...prefix: NonEmptyProperPrefix<SearchTuple>): readonly Row[];
}

// ---------------------------------------------------------------------------
// 3. Ordered Grouped Child Tables (`groupBy: Col | readonly [Col0, ...]`)
// ---------------------------------------------------------------------------

export interface TableGroup<GroupKey extends GroupKeySpec = GroupKeySpec, Row = unknown> {
  readonly key: GroupKey;
  readonly rows: readonly Row[];
}

export interface MainGroupedTableRef<GroupKey extends GroupKeySpec = GroupKeySpec, Row = unknown> {
  readonly kind: "main-grouped";
  readonly name: string;
  readonly groupColumns: readonly [string, ...string[]];
  readonly groupTypes: readonly TableKeyScalarKind[];
  readonly schemaHash: string;
  readonly rowCount: number;
  readonly [RowBrand]?: Row;
  readonly [SearchTupleBrand]?: GroupKey;
}

export interface SubpackageGroupedTableRef<
  GroupKey extends GroupKeySpec = GroupKeySpec,
  Row = unknown,
> {
  readonly kind: "subpackage-grouped";
  readonly name: string;
  readonly groupColumns: readonly [string, ...string[]];
  readonly groupTypes: readonly TableKeyScalarKind[];
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly rowCount: number;
  readonly readRow: (r: DataReader) => Row;
  readonly [SearchTupleBrand]?: GroupKey;
}

export type GroupedTableRef<GroupKey extends GroupKeySpec = GroupKeySpec, Row = unknown> =
  MainGroupedTableRef<GroupKey, Row> | SubpackageGroupedTableRef<GroupKey, Row>;

export type GroupedPrefixArgs<GroupKey extends GroupKeySpec> = GroupKey extends CompositeKeyTuple
  ? NonEmptyProperPrefix<GroupKey>
  : never;

export interface LoadedGroupedTable<GroupKey extends GroupKeySpec = GroupKeySpec, Row = unknown> {
  readonly name: string;
  readonly all: readonly Row[];
  byGroup(
    ...args: GroupKey extends CompositeKeyTuple ? [group: GroupKey] | GroupKey : [group: GroupKey]
  ): readonly Row[];
  groups(): readonly TableGroup<GroupKey, Row>[];
  groupKeys(): readonly GroupKey[];
  prefix(
    ...args: GroupKey extends CompositeKeyTuple
      ? [prefix: NonEmptyProperPrefix<GroupKey>] | NonEmptyProperPrefix<GroupKey>
      : [never]
  ): readonly Row[];
}

// ---------------------------------------------------------------------------
// 4. Typed Key-Value Constants Tables (`defineConstantsTable`)
// ---------------------------------------------------------------------------

export interface MainConstantsTableRef<
  Values extends ConstantsValueMap = ConstantsValueMap,
  Row = unknown,
> {
  readonly kind: "main-constants";
  readonly name: string;
  readonly keyColumn: string;
  readonly valueColumn: string;
  readonly schemaHash: string;
  readonly ids: readonly (keyof Values & string)[];
  readonly readRow: (r: DataReader) => Row;
  readonly readValues: (r: DataReader) => Values;
  readonly [ValuesBrand]?: Values;
  readonly [RowBrand]?: Row;
}

export interface SubpackageConstantsTableRef<
  Values extends ConstantsValueMap = ConstantsValueMap,
  Row = unknown,
> {
  readonly kind: "subpackage-constants";
  readonly name: string;
  readonly keyColumn: string;
  readonly valueColumn: string;
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedIds: readonly (keyof Values & string)[];
  readonly readRow: (r: DataReader) => Row;
  readonly readValues: (r: DataReader) => Values;
}

export type ConstantsTableRef<Values extends ConstantsValueMap = ConstantsValueMap, Row = unknown> =
  MainConstantsTableRef<Values, Row> | SubpackageConstantsTableRef<Values, Row>;

export interface LoadedConstantsTable<
  Values extends ConstantsValueMap = ConstantsValueMap,
  Row = unknown,
> {
  readonly name: string;
  readonly ids: readonly (keyof Values & string)[];
  readonly values: Values;
  readonly byId: Readonly<Record<keyof Values & string, Row>>;
  readonly all: readonly Row[];
  has(key: string): key is keyof Values & string;
  get<K extends keyof Values & string>(key: K): Values[K];
  tryGet<K extends keyof Values & string>(key: K): Values[K] | undefined;
  tryGet(key: string): Values[keyof Values & string] | undefined;
}

// ---------------------------------------------------------------------------
// Unions & Payloads
// ---------------------------------------------------------------------------

export type AnyMainTableRef<Row = unknown> =
  | MainTableRef<any, Row>
  | MainCompositeTableRef<any, Row, any>
  | MainGroupedTableRef<any, Row>
  | MainConstantsTableRef<any, Row>;

export type AnySubpackageTableRef<Row = unknown> =
  | SubpackageTableRef<any, Row>
  | SubpackageCompositeTableRef<any, Row, any>
  | SubpackageGroupedTableRef<any, Row>
  | SubpackageConstantsTableRef<any, Row>;

export type AnyTableRef<Row = unknown> =
  | TableRef<any, Row>
  | CompositeTableRef<any, Row, any>
  | GroupedTableRef<any, Row>
  | ConstantsTableRef<any, Row>;

export type MainTableAddressingSpec =
  | { readonly kind: "key"; readonly column: string; readonly keyType: TableKeyScalarKind }
  | { readonly kind: "constants"; readonly keyColumn: string; readonly valueColumn?: string }
  | {
      readonly kind: "compositeKey";
      readonly columns: readonly [string, string, ...string[]];
      readonly keyTypes: readonly TableKeyScalarKind[];
    }
  | {
      readonly kind: "groupBy";
      readonly columns: readonly [string, ...string[]];
      readonly groupTypes: readonly TableKeyScalarKind[];
    };

export interface SchemaColumnLike {
  readonly kind: string;
  readonly target?: () => unknown;
}

export type RawTableAddressingMode =
  | { readonly kind: "key"; readonly column: string; readonly keyType?: TableKeyScalarKind }
  | { readonly kind: "constants"; readonly keyColumn: string; readonly valueColumn?: string }
  | {
      readonly kind: "compositeKey";
      readonly columns: readonly [string, string, ...string[]];
      readonly keyTypes?: readonly TableKeyScalarKind[];
    }
  | {
      readonly kind: "groupBy";
      readonly columns: readonly [string, ...string[]];
      readonly groupTypes?: readonly TableKeyScalarKind[];
    };

export interface SchemaTableLike {
  readonly name: string;
  readonly mode: RawTableAddressingMode;
  readonly columns: Readonly<Record<string, SchemaColumnLike>>;
}

export type MainTableEntrySnapshot<Row = Readonly<Record<string, unknown>>> =
  Readonly<Record<string, Row>> | { readonly rows: readonly Row[] };

export type MainTableSnapshot = Readonly<Record<string, Readonly<Record<string, unknown>>>>;

export interface SubpackageTablePayload<Row = unknown> {
  readonly v: 1;
  readonly table: string;
  readonly schemaHash: string;
  readonly rows: readonly Row[];
}

// ---------------------------------------------------------------------------
// Descriptor Constructors
// ---------------------------------------------------------------------------

function resolveSingleKeyType(
  tableName: string,
  ids: readonly TableKeyScalar[],
  explicitKeyType?: TableKeyScalarKind,
): TableKeyScalarKind {
  if (explicitKeyType !== undefined && explicitKeyType !== "int" && explicitKeyType !== "string") {
    throw new Error(
      `[tables] table "${tableName}" has invalid keyType ${JSON.stringify(explicitKeyType)}`,
    );
  }
  let inferred: TableKeyScalarKind | undefined;
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    let itemKind: TableKeyScalarKind;
    if (typeof id === "number") {
      if (!Number.isSafeInteger(id)) {
        throw new Error(
          `[tables] table "${tableName}" key[${i}] must be a safe integer, got ${String(id)}`,
        );
      }
      itemKind = "int";
    } else if (typeof id === "string") {
      itemKind = "string";
    } else {
      throw new Error(
        `[tables] table "${tableName}" key[${i}] must be a string or safe integer, got ${JSON.stringify(id)}`,
      );
    }
    if (inferred !== undefined && inferred !== itemKind) {
      throw new Error(
        `[tables] table "${tableName}" cannot mix "${inferred}" and "${itemKind}" primary keys`,
      );
    }
    inferred = itemKind;
  }
  if (explicitKeyType !== undefined && inferred !== undefined && explicitKeyType !== inferred) {
    throw new Error(
      `[tables] table "${tableName}" keyType "${explicitKeyType}" conflicts with ids of type "${inferred}"`,
    );
  }
  return explicitKeyType ?? inferred ?? "string";
}

function resolveTupleColumnTypes(
  tableName: string,
  columns: readonly string[],
  tuples: readonly (readonly TableKeyScalar[])[],
  explicitTypes: readonly TableKeyScalarKind[],
  fieldName: "keyTypes" | "groupTypes",
): readonly TableKeyScalarKind[] {
  if (columns.length === 0) {
    throw new Error(`[tables] table "${tableName}" must declare at least one key/group column`);
  }
  if (!Array.isArray(explicitTypes)) {
    throw new Error(`[tables] table "${tableName}" requires explicit ${fieldName}`);
  }
  if (explicitTypes.length !== columns.length) {
    throw new Error(
      `[tables] table "${tableName}" ${fieldName} length (${explicitTypes.length}) must match columns length (${columns.length})`,
    );
  }
  const validated: TableKeyScalarKind[] = [];
  for (let c = 0; c < explicitTypes.length; c++) {
    const kind = explicitTypes[c];
    if (kind !== "int" && kind !== "string") {
      throw new Error(
        `[tables] table "${tableName}" column "${columns[c]}" has invalid ${fieldName}[${c}]=${JSON.stringify(kind)}`,
      );
    }
    validated.push(kind);
  }
  for (let r = 0; r < tuples.length; r++) {
    const tuple = tuples[r]!;
    if (tuple.length !== columns.length) {
      throw new Error(
        `[tables] table "${tableName}" key[${r}] length (${tuple.length}) must match keyColumns length (${columns.length})`,
      );
    }
    for (let c = 0; c < columns.length; c++) {
      const part = tuple[c];
      let partKind: TableKeyScalarKind;
      if (typeof part === "number") {
        if (!Number.isSafeInteger(part)) {
          throw new Error(
            `[tables] table "${tableName}" key[${r}] column "${columns[c]}" must be a safe integer, got ${String(part)}`,
          );
        }
        partKind = "int";
      } else if (typeof part === "string") {
        partKind = "string";
      } else {
        throw new Error(
          `[tables] table "${tableName}" key[${r}] column "${columns[c]}" must be a string or safe integer`,
        );
      }
      if (validated[c] !== partKind) {
        throw new Error(
          `[tables] table "${tableName}" column "${columns[c]}" declared ${fieldName}[${c}]="${validated[c]}" conflicts with key[${r}] of type "${partKind}"`,
        );
      }
    }
  }
  return Object.freeze(validated);
}

export function defineMainTable<const Id extends TableKeyScalar, Row>(spec: {
  readonly name: string;
  readonly keyColumn?: string;
  readonly keyType?: TableKeyScalarKind;
  readonly schemaHash: string;
  readonly ids: readonly Id[];
}): MainTableRef<Id, Row> {
  const keyType = resolveSingleKeyType(spec.name, spec.ids, spec.keyType);
  return Object.freeze({
    kind: "main" as const,
    name: spec.name,
    keyColumn: spec.keyColumn ?? "id",
    keyType,
    schemaHash: spec.schemaHash,
    ids: Object.freeze([...spec.ids]),
  });
}

export function defineSubpackageTable<const Id extends TableKeyScalar, Row>(spec: {
  readonly name: string;
  readonly keyColumn?: string;
  readonly keyType?: TableKeyScalarKind;
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedIds: readonly Id[];
  readonly readRow: (r: DataReader) => Row;
}): SubpackageTableRef<Id, Row> {
  const keyType = resolveSingleKeyType(spec.name, spec.expectedIds, spec.keyType);
  return Object.freeze({
    kind: "subpackage" as const,
    name: spec.name,
    keyColumn: spec.keyColumn ?? "id",
    keyType,
    path: spec.path,
    subpackage: spec.subpackage,
    schemaHash: spec.schemaHash,
    expectedIds: Object.freeze([...spec.expectedIds]),
    readRow: spec.readRow,
  });
}

export function defineMainCompositeTable<
  const KeyTuple extends CompositeKeyTuple,
  Row,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
>(spec: {
  readonly name: string;
  readonly keyColumns: readonly [string, string, ...string[]];
  readonly keyTypes: readonly TableKeyScalarKind[];
  readonly schemaHash: string;
  readonly keys: readonly KeyTuple[];
}): MainCompositeTableRef<KeyTuple, Row, SearchTuple> {
  const keyTypes = resolveTupleColumnTypes(
    spec.name,
    spec.keyColumns,
    spec.keys,
    spec.keyTypes,
    "keyTypes",
  );
  return Object.freeze({
    kind: "main-composite" as const,
    name: spec.name,
    keyColumns: Object.freeze([...spec.keyColumns]) as readonly [string, string, ...string[]],
    keyTypes,
    schemaHash: spec.schemaHash,
    keys: Object.freeze(spec.keys.map((k) => Object.freeze([...k]) as unknown as KeyTuple)),
  });
}

export function defineSubpackageCompositeTable<
  const KeyTuple extends CompositeKeyTuple,
  Row,
  SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
>(spec: {
  readonly name: string;
  readonly keyColumns: readonly [string, string, ...string[]];
  readonly keyTypes: readonly TableKeyScalarKind[];
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedKeys: readonly KeyTuple[];
  readonly readRow: (r: DataReader) => Row;
}): SubpackageCompositeTableRef<KeyTuple, Row, SearchTuple> {
  const keyTypes = resolveTupleColumnTypes(
    spec.name,
    spec.keyColumns,
    spec.expectedKeys,
    spec.keyTypes,
    "keyTypes",
  );
  return Object.freeze({
    kind: "subpackage-composite" as const,
    name: spec.name,
    keyColumns: Object.freeze([...spec.keyColumns]) as readonly [string, string, ...string[]],
    keyTypes,
    path: spec.path,
    subpackage: spec.subpackage,
    schemaHash: spec.schemaHash,
    expectedKeys: Object.freeze(
      spec.expectedKeys.map((k) => Object.freeze([...k]) as unknown as KeyTuple),
    ),
    readRow: spec.readRow,
  });
}

export function defineMainGroupedTable<GroupKey extends GroupKeySpec, Row>(spec: {
  readonly name: string;
  readonly groupColumns: readonly [string, ...string[]];
  readonly groupTypes: readonly TableKeyScalarKind[];
  readonly schemaHash: string;
  readonly rowCount: number;
}): MainGroupedTableRef<GroupKey, Row> {
  const groupTypes = resolveTupleColumnTypes(
    spec.name,
    spec.groupColumns,
    [],
    spec.groupTypes,
    "groupTypes",
  );
  return Object.freeze({
    kind: "main-grouped" as const,
    name: spec.name,
    groupColumns: Object.freeze([...spec.groupColumns]) as readonly [string, ...string[]],
    groupTypes,
    schemaHash: spec.schemaHash,
    rowCount: spec.rowCount,
  });
}

export function defineSubpackageGroupedTable<GroupKey extends GroupKeySpec, Row>(spec: {
  readonly name: string;
  readonly groupColumns: readonly [string, ...string[]];
  readonly groupTypes: readonly TableKeyScalarKind[];
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly rowCount: number;
  readonly readRow: (r: DataReader) => Row;
}): SubpackageGroupedTableRef<GroupKey, Row> {
  const groupTypes = resolveTupleColumnTypes(
    spec.name,
    spec.groupColumns,
    [],
    spec.groupTypes,
    "groupTypes",
  );
  return Object.freeze({
    kind: "subpackage-grouped" as const,
    name: spec.name,
    groupColumns: Object.freeze([...spec.groupColumns]) as readonly [string, ...string[]],
    groupTypes,
    path: spec.path,
    subpackage: spec.subpackage,
    schemaHash: spec.schemaHash,
    rowCount: spec.rowCount,
    readRow: spec.readRow,
  });
}

export function defineMainConstantsTable<Values extends ConstantsValueMap, Row>(spec: {
  readonly name: string;
  readonly keyColumn?: string;
  readonly valueColumn?: string;
  readonly schemaHash: string;
  readonly ids: readonly (keyof Values & string)[];
  readonly readRow: (r: DataReader) => Row;
  readonly readValues: (r: DataReader) => Values;
}): MainConstantsTableRef<Values, Row> {
  if (typeof spec.readRow !== "function" || typeof spec.readValues !== "function") {
    throw new Error(
      `[tables] MainConstantsTableRef "${spec.name}" requires both readRow and readValues validator functions`,
    );
  }
  return Object.freeze({
    kind: "main-constants" as const,
    name: spec.name,
    keyColumn: spec.keyColumn ?? "id",
    valueColumn: spec.valueColumn ?? "value",
    schemaHash: spec.schemaHash,
    ids: Object.freeze([...spec.ids]),
    readRow: spec.readRow,
    readValues: spec.readValues,
  });
}

export function defineSubpackageConstantsTable<Values extends ConstantsValueMap, Row>(spec: {
  readonly name: string;
  readonly keyColumn?: string;
  readonly valueColumn?: string;
  readonly path: string;
  readonly subpackage: string;
  readonly schemaHash: string;
  readonly expectedIds: readonly (keyof Values & string)[];
  readonly readRow: (r: DataReader) => Row;
  readonly readValues: (r: DataReader) => Values;
}): SubpackageConstantsTableRef<Values, Row> {
  if (typeof spec.readRow !== "function" || typeof spec.readValues !== "function") {
    throw new Error(
      `[tables] SubpackageConstantsTableRef "${spec.name}" requires both readRow and readValues validator functions`,
    );
  }
  return Object.freeze({
    kind: "subpackage-constants" as const,
    name: spec.name,
    keyColumn: spec.keyColumn ?? "id",
    valueColumn: spec.valueColumn ?? "value",
    path: spec.path,
    subpackage: spec.subpackage,
    schemaHash: spec.schemaHash,
    expectedIds: Object.freeze([...spec.expectedIds]),
    readRow: spec.readRow,
    readValues: spec.readValues,
  });
}
