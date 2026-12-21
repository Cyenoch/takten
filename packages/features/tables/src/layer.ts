import { Assets, DataReader, type DataFiles } from "@takten/assets";
import type { Plugin } from "@takten/core";
import { Platform } from "@takten/platform";
import { Cause, Context, Effect, Exit, Layer, Option, Schema } from "effect";

import {
  createLoadedCompositeTable,
  createLoadedConstantsTable,
  createLoadedGroupedTable,
  createLoadedTable,
  encodeTypedTuple,
  isRowsEnvelope,
  parseAnySubpackagePayload,
  restoreMainTableRows,
  type AnyLoadedSubpackageTable,
} from "./readers";
import {
  TABLE_ASSET_KIND,
  type AnySubpackageTableRef,
  type AnyTableRef,
  type CompositeKeyTuple,
  type CompositeTableRef,
  type ConstantsTableRef,
  type ConstantsValueMap,
  type GroupKeySpec,
  type GroupedTableRef,
  type LoadedCompositeTable,
  type LoadedConstantsTable,
  type LoadedGroupedTable,
  type LoadedTable,
  type MainCompositeTableRef,
  type MainConstantsTableRef,
  type MainGroupedTableRef,
  type MainTableRef,
  type MainTableSnapshot,
  type NonEmptyProperPrefix,
  type SubpackageCompositeTableRef,
  type SubpackageConstantsTableRef,
  type SubpackageGroupedTableRef,
  type SubpackageTableRef,
  type TableGroup,
  type TableKeyScalar,
  type TableRef,
  type WidenedKey,
  type WidenedTuple,
} from "./refs";

export class TableLoadError extends Schema.TaggedError<TableLoadError>()("TableLoadError", {
  table: Schema.String,
  path: Schema.String,
  reason: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `[tables] "${this.table}" (${this.path}): ${this.reason}`;
  }
}

/**
 * Per-App data tables service.
 * Hot-path reads (`get`, `tryGet`, `has`, `prefix`, `byGroup`, `groups`, `constants`, `values`, `byId`, `all`, `ids`, `keys`)
 * are synchronous lookups with zero Effect overhead; subpackage tables are loaded explicitly via `yield* tables.load(ref)`.
 */
export interface TablesApi {
  get<Id extends TableKeyScalar, Row>(ref: TableRef<Id, Row>, id: NoInfer<Id>): Row;
  get<Values extends ConstantsValueMap, Row, K extends keyof Values & string>(
    ref: ConstantsTableRef<Values, Row>,
    key: K,
  ): Values[K];
  get<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    key: NoInfer<KeyTuple>,
  ): Row;
  get<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    ...key: NoInfer<KeyTuple>
  ): Row;

  tryGet<Id extends TableKeyScalar, Row>(
    ref: TableRef<Id, Row>,
    id: Id | WidenedKey<Id>,
  ): Row | undefined;
  tryGet<Values extends ConstantsValueMap, Row, K extends keyof Values & string>(
    ref: ConstantsTableRef<Values, Row>,
    key: K,
  ): Values[K] | undefined;
  tryGet<Values extends ConstantsValueMap, Row>(
    ref: ConstantsTableRef<Values, Row>,
    key: string,
  ): Values[keyof Values & string] | undefined;
  tryGet<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    key: KeyTuple | NoInfer<SearchTuple> | WidenedTuple<SearchTuple>,
  ): Row | undefined;
  tryGet<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    ...key: KeyTuple | NoInfer<SearchTuple> | WidenedTuple<SearchTuple>
  ): Row | undefined;

  has<Id extends TableKeyScalar, Row>(ref: TableRef<Id, Row>, id: Id | WidenedKey<Id>): id is Id;
  has<Values extends ConstantsValueMap, Row>(
    ref: ConstantsTableRef<Values, Row>,
    key: string,
  ): key is keyof Values & string;
  has<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    key: KeyTuple | SearchTuple | WidenedTuple<SearchTuple>,
  ): key is KeyTuple;
  has<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    ...key: KeyTuple | SearchTuple | WidenedTuple<SearchTuple>
  ): boolean;

  prefix<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    prefix: NoInfer<NonEmptyProperPrefix<SearchTuple>>,
  ): readonly Row[];
  prefix<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
    ...prefix: NoInfer<NonEmptyProperPrefix<SearchTuple>>
  ): readonly Row[];
  prefix<GroupKey extends CompositeKeyTuple, Row>(
    ref: GroupedTableRef<GroupKey, Row>,
    prefix: NoInfer<NonEmptyProperPrefix<GroupKey>>,
  ): readonly Row[];
  prefix<GroupKey extends CompositeKeyTuple, Row>(
    ref: GroupedTableRef<GroupKey, Row>,
    ...prefix: NoInfer<NonEmptyProperPrefix<GroupKey>>
  ): readonly Row[];

  byGroup<GroupKey extends TableKeyScalar, Row>(
    ref: GroupedTableRef<GroupKey, Row>,
    group: NoInfer<GroupKey>,
  ): readonly Row[];
  byGroup<GroupKey extends CompositeKeyTuple, Row>(
    ref: GroupedTableRef<GroupKey, Row>,
    group: NoInfer<GroupKey>,
  ): readonly Row[];
  byGroup<GroupKey extends CompositeKeyTuple, Row>(
    ref: GroupedTableRef<GroupKey, Row>,
    ...group: NoInfer<GroupKey>
  ): readonly Row[];

  groups<GroupKey extends GroupKeySpec, Row>(
    ref: GroupedTableRef<GroupKey, Row>,
  ): readonly TableGroup<GroupKey, Row>[];

  groupKeys<GroupKey extends GroupKeySpec, Row>(
    ref: GroupedTableRef<GroupKey, Row>,
  ): readonly GroupKey[];

  constants<Values extends ConstantsValueMap, Row>(ref: ConstantsTableRef<Values, Row>): Values;
  values<Values extends ConstantsValueMap, Row>(ref: ConstantsTableRef<Values, Row>): Values;

  byId<Id extends TableKeyScalar, Row>(ref: TableRef<Id, Row>): Readonly<Record<Id, Row>>;
  byId<Values extends ConstantsValueMap, Row>(
    ref: ConstantsTableRef<Values, Row>,
  ): Readonly<Record<keyof Values & string, Row>>;

  all<Row>(ref: AnyTableRef<Row>): readonly Row[];

  ids<Id extends TableKeyScalar, Row>(ref: TableRef<Id, Row>): readonly Id[];
  ids<Values extends ConstantsValueMap, Row>(
    ref: ConstantsTableRef<Values, Row>,
  ): readonly (keyof Values & string)[];

  keys<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
  ): readonly KeyTuple[];

  isLoaded(ref: AnyTableRef<any>): boolean;

  load<Id extends TableKeyScalar, Row>(
    ref: SubpackageTableRef<Id, Row>,
  ): Effect.Effect<LoadedTable<Id, Row>, TableLoadError>;
  load<
    KeyTuple extends CompositeKeyTuple,
    Row,
    SearchTuple extends CompositeKeyTuple = WidenedTuple<KeyTuple>,
  >(
    ref: SubpackageCompositeTableRef<KeyTuple, Row, SearchTuple>,
  ): Effect.Effect<LoadedCompositeTable<KeyTuple, Row, SearchTuple>, TableLoadError>;
  load<GroupKey extends GroupKeySpec, Row>(
    ref: SubpackageGroupedTableRef<GroupKey, Row>,
  ): Effect.Effect<LoadedGroupedTable<GroupKey, Row>, TableLoadError>;
  load<Values extends ConstantsValueMap, Row>(
    ref: SubpackageConstantsTableRef<Values, Row>,
  ): Effect.Effect<LoadedConstantsTable<Values, Row>, TableLoadError>;

  /**
   * Invalidates or hot-replaces a cached subpackage table by path (`@table/<name>.json`).
   * - Without `nextPayload`: evicts the loaded state so `isLoaded(ref)` becomes `false` and the
   *   next `load(ref)` reloads from `files`/`Platform`.
   * - With `nextPayload`: if already loaded, validates and atomically replaces the cached table in place.
   */
  invalidateSubpackage(path: string, nextPayload?: string): void;
}

export class Tables extends Context.Service<Tables, TablesApi>()("@takten/tables/Tables") {}

export interface TablesOptions {
  /**
   * Main-package table row snapshot for this App.
   * Pass a static snapshot (e.g. `mainTableData` or a frozen `PlayRun` snapshot) for immutable runs,
   * or a per-App getter `() => snapshot` for `EditView` live preview refreshes without global mutable state.
   */
  readonly mainData: MainTableSnapshot | (() => MainTableSnapshot);
  /** Overrides file reading for subpackage tables; defaults to `Platform` from context. */
  readonly files?: DataFiles;
  /** Overrides subpackage loading; defaults to `Platform.loadSubpackage` from context. */
  readonly loadSubpackage?: (name: string) => Effect.Effect<void, unknown>;
  /**
   * Editor live-preview mode: builds main-table indexes from the snapshot's currently present row keys
   * (allowing live row deletions and additions without failing sibling lookups). Defaults to `false`.
   */
  readonly liveEdit?: boolean;
  /**
   * Explicit row ID ordering per main table for `liveEdit` mode (e.g. ordered by `$row`),
   * preventing JS integer-index property ordering (`Object.keys`) from reordering numeric primary keys like `"10"` before `"2"`.
   */
  readonly mainOrder?:
    | Readonly<Record<string, readonly string[]>>
    | (() => Readonly<Record<string, readonly string[]>>);
}

type AnyMainRef =
  | MainTableRef<any, any>
  | MainCompositeTableRef<any, any, any>
  | MainGroupedTableRef<any, any>
  | MainConstantsTableRef<any, any>;

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidConstantPrimitive(value: unknown): value is string | number | boolean {
  return (
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function buildMainLoadedTable<Id extends TableKeyScalar, Row>(
  ref: MainTableRef<Id, Row>,
  snapshot: MainTableSnapshot,
  liveEdit: boolean,
  explicitOrder?: readonly string[],
): LoadedTable<Id, Row> {
  const rawTable = Object.hasOwn(snapshot, ref.name) ? snapshot[ref.name] : undefined;
  if (!rawTable) {
    if (liveEdit) return createLoadedTable<Id, Row>(ref.name, [], []);
    throw new Error(
      `[tables] main table "${ref.name}" is not present in this App's Tables snapshot`,
    );
  }
  const order =
    liveEdit && explicitOrder === undefined && isPlainObject(rawTable) && !isRowsEnvelope(rawTable)
      ? Object.keys(rawTable)
      : explicitOrder;
  const rows = restoreMainTableRows<Row>(ref, rawTable, liveEdit ? order : undefined);
  const byExactId = new Map<Id, Row>();
  const liveIds: Id[] = [];
  for (const row of rows) {
    const id = Reflect.get(row as object, ref.keyColumn) as Id;
    liveIds.push(id);
    byExactId.set(id, row);
  }
  if (liveEdit) {
    return createLoadedTable(ref.name, liveIds, rows);
  }
  const all: Row[] = [];
  for (const id of ref.ids) {
    const row = byExactId.get(id);
    if (row === undefined) {
      throw new Error(
        `[tables] main table "${ref.name}" snapshot is missing expected row "${String(id)}"`,
      );
    }
    all.push(row);
  }
  if (byExactId.size !== ref.ids.length) {
    throw new Error(
      `[tables] main table "${ref.name}" snapshot expected ${ref.ids.length} rows, got ${byExactId.size}`,
    );
  }
  return createLoadedTable(ref.name, ref.ids, all);
}

function buildMainLoadedComposite<
  KeyTuple extends CompositeKeyTuple,
  Row,
  SearchTuple extends CompositeKeyTuple,
>(
  ref: MainCompositeTableRef<KeyTuple, Row, SearchTuple>,
  snapshot: MainTableSnapshot,
  liveEdit: boolean,
  explicitOrder?: readonly string[],
): LoadedCompositeTable<KeyTuple, Row, SearchTuple> {
  const rawTable = Object.hasOwn(snapshot, ref.name) ? snapshot[ref.name] : undefined;
  if (!rawTable) {
    if (liveEdit) return createLoadedCompositeTable(ref.name, ref.keyColumns, [], []);
    throw new Error(
      `[tables] main table "${ref.name}" is not present in this App's Tables snapshot`,
    );
  }
  const rows = restoreMainTableRows<Row>(ref, rawTable, liveEdit ? explicitOrder : undefined);
  const byEncoded = new Map<string, Row>();
  const liveKeys: KeyTuple[] = [];
  for (const row of rows) {
    const tuple = ref.keyColumns.map(
      (col) => Reflect.get(row as object, col) as TableKeyScalar,
    ) as unknown as KeyTuple;
    liveKeys.push(tuple);
    byEncoded.set(encodeTypedTuple(tuple), row);
  }
  if (liveEdit) {
    return createLoadedCompositeTable(ref.name, ref.keyColumns, liveKeys, rows);
  }
  const orderedRows: Row[] = [];
  for (const expectedKey of ref.keys) {
    const found = byEncoded.get(encodeTypedTuple(expectedKey));
    if (found === undefined) {
      throw new Error(
        `[tables] main table "${ref.name}" snapshot is missing expected composite key ${JSON.stringify(expectedKey)}`,
      );
    }
    orderedRows.push(found);
  }
  if (byEncoded.size !== ref.keys.length) {
    throw new Error(
      `[tables] main table "${ref.name}" snapshot expected ${ref.keys.length} rows, got ${byEncoded.size}`,
    );
  }
  return createLoadedCompositeTable(ref.name, ref.keyColumns, ref.keys, orderedRows);
}

function buildMainLoadedGrouped<GroupKey extends GroupKeySpec, Row>(
  ref: MainGroupedTableRef<GroupKey, Row>,
  snapshot: MainTableSnapshot,
  liveEdit: boolean,
  explicitOrder?: readonly string[],
): LoadedGroupedTable<GroupKey, Row> {
  const rawTable = Object.hasOwn(snapshot, ref.name) ? snapshot[ref.name] : undefined;
  if (!rawTable) {
    if (liveEdit) return createLoadedGroupedTable(ref.name, ref.groupColumns, [], ref.groupTypes);
    throw new Error(
      `[tables] main table "${ref.name}" is not present in this App's Tables snapshot`,
    );
  }
  const rows = restoreMainTableRows<Row>(ref, rawTable, liveEdit ? explicitOrder : undefined);
  if (!liveEdit && rows.length !== ref.rowCount) {
    throw new Error(
      `[tables] main grouped table "${ref.name}" snapshot expected ${ref.rowCount} rows, got ${rows.length}`,
    );
  }
  return createLoadedGroupedTable(ref.name, ref.groupColumns, rows, ref.groupTypes);
}

function buildMainLoadedConstants<Values extends ConstantsValueMap, Row>(
  ref: MainConstantsTableRef<Values, Row>,
  snapshot: MainTableSnapshot,
  liveEdit: boolean,
  explicitOrder?: readonly string[],
): LoadedConstantsTable<Values, Row> {
  if (typeof ref.readRow !== "function" || typeof ref.readValues !== "function") {
    throw new Error(
      `[tables] main constants table "${ref.name}" descriptor must provide both readRow and readValues validators`,
    );
  }
  const rawTable = Object.hasOwn(snapshot, ref.name) ? snapshot[ref.name] : undefined;
  if (!rawTable) {
    throw new Error(
      `[tables] main constants table "${ref.name}" is not present in this App's Tables snapshot`,
    );
  }
  const restoredRows = restoreMainTableRows<Row>(
    ref,
    rawTable,
    liveEdit ? explicitOrder : undefined,
  );
  const expectedSet = new Set<string>(ref.ids);
  const rowsById = new Map<string, Row>();
  const restoredIds: (keyof Values & string)[] = [];
  for (const row of restoredRows) {
    const id = Reflect.get(row as object, ref.keyColumn) as string;
    if (!expectedSet.has(id)) {
      throw new Error(
        `[tables] main constants table "${ref.name}" snapshot contains unexpected unknown constant "${id}"`,
      );
    }
    rowsById.set(id, row);
    restoredIds.push(id as keyof Values & string);
  }
  for (const id of ref.ids) {
    if (!rowsById.has(id)) {
      throw new Error(
        `[tables] main constants table "${ref.name}" snapshot is missing expected constant "${id}"`,
      );
    }
  }

  const orderedIds = liveEdit ? restoredIds : ref.ids;
  const orderedRows: Row[] = [];
  const valuesObj: Record<string, unknown> = Object.create(null);

  for (const id of orderedIds) {
    const row = rowsById.get(id)!;
    if (!Object.hasOwn(row as object, ref.valueColumn)) {
      throw new Error(
        `[tables] main constants table "${ref.name}" constant "${id}" is missing "${ref.valueColumn}"`,
      );
    }
    const val = Reflect.get(row as object, ref.valueColumn);
    if (!isValidConstantPrimitive(val)) {
      throw new Error(
        `[tables] main constants table "${ref.name}" constant "${id}" has invalid value ${JSON.stringify(val)}`,
      );
    }
    const validatedRow = ref.readRow(new DataReader(row, `snapshot.${ref.name}`, [id]));
    if (!isPlainObject(validatedRow) || !Object.hasOwn(validatedRow, ref.valueColumn)) {
      throw new Error(
        `[tables] main constants table "${ref.name}" readRow for "${id}" must return an object containing "${ref.valueColumn}"`,
      );
    }
    orderedRows.push(validatedRow);
    valuesObj[id] = Reflect.get(validatedRow, ref.valueColumn);
  }

  const vReader = new DataReader(valuesObj, `snapshot.${ref.name}`, ["values"]);
  vReader.only(...ref.ids);
  const finalValues = ref.readValues(vReader);
  const rawValues: unknown = finalValues;
  if (!isPlainObject(rawValues)) {
    throw new Error(
      `[tables] main constants table "${ref.name}" readValues must return a plain object`,
    );
  }
  for (const id of orderedIds) {
    if (!Object.hasOwn(rawValues, id) || !Object.is(Reflect.get(rawValues, id), valuesObj[id])) {
      throw new Error(
        `[tables] main constants table "${ref.name}" readValues output for "${id}" is missing or inconsistent with readRow`,
      );
    }
  }

  return createLoadedConstantsTable<Values, Row>(ref.name, orderedIds, orderedRows, finalValues);
}

export function tablesLayer(options: TablesOptions): Layer.Layer<Tables, never, Assets> {
  return Layer.effect(
    Tables,
    Effect.gen(function* () {
      const assets = yield* Assets;
      const platform = Option.getOrUndefined(yield* Effect.serviceOption(Platform));
      const files: DataFiles | undefined = options.files ?? platform;
      const loadSubpackage =
        options.loadSubpackage ??
        (platform ? (name: string) => platform.loadSubpackage(name) : undefined);

      type PendingSubpackageChange =
        { readonly kind: "payload"; readonly text: string } | { readonly kind: "evicted" };

      const liveEdit = options.liveEdit === true;
      const handlesByPath = new Map<string, AnySubpackageTableRef>();
      const loadedHandles = new Map<string, number>();
      const stalePaths = new Set<string>();
      const pathRevision = new Map<string, number>();
      const pendingChanges = new Map<string, PendingSubpackageChange>();

      const bumpPathRevision = (path: string, change: PendingSubpackageChange): void => {
        pathRevision.set(path, (pathRevision.get(path) ?? 0) + 1);
        pendingChanges.set(path, change);
      };

      // Per-App cache keyed by snapshot & order identity AND exact Main*TableRef descriptor identity.
      let cachedSnapshot: MainTableSnapshot | undefined;
      let cachedOrder: Readonly<Record<string, readonly string[]>> | undefined;
      let mainCache = new Map<AnyMainRef, unknown>();

      const resolveMainSnapshot = (): MainTableSnapshot =>
        typeof options.mainData === "function" ? options.mainData() : options.mainData;

      const resolveMainOrder = (): Readonly<Record<string, readonly string[]>> | undefined =>
        typeof options.mainOrder === "function" ? options.mainOrder() : options.mainOrder;

      const getMainCached = <T>(ref: AnyMainRef, build: (order?: readonly string[]) => T): T => {
        const snapshot = resolveMainSnapshot();
        const order = resolveMainOrder();
        if (snapshot !== cachedSnapshot || order !== cachedOrder) {
          cachedSnapshot = snapshot;
          cachedOrder = order;
          mainCache = new Map();
        }
        if (mainCache.has(ref)) {
          return mainCache.get(ref) as T;
        }
        const explicitOrder =
          order !== undefined && Object.hasOwn(order, ref.name) ? order[ref.name] : undefined;
        const built = build(explicitOrder);
        mainCache.set(ref, built);
        return built;
      };

      const fetchAndParseLatest = (
        ref: AnySubpackageTableRef,
      ): Effect.Effect<AnyLoadedSubpackageTable, Error> =>
        Effect.gen(function* () {
          if (!files) {
            return yield* Effect.fail(
              new Error(`[tables] no platform or files provider to load "${ref.path}"`),
            );
          }
          for (;;) {
            const startRev = pathRevision.get(ref.path) ?? 0;
            const pending = pendingChanges.get(ref.path);
            let text: string;
            if (pending?.kind === "payload") {
              text = pending.text;
            } else {
              const fetchExit = yield* Effect.exit(files.fetchText(ref.path));
              if ((pathRevision.get(ref.path) ?? 0) !== startRev) {
                continue;
              }
              if (Exit.isFailure(fetchExit)) {
                const cause = Cause.squash(fetchExit.cause);
                return yield* Effect.fail(
                  cause instanceof Error ? cause : new Error(String(cause)),
                );
              }
              text = fetchExit.value;
            }
            if ((pathRevision.get(ref.path) ?? 0) !== startRev) {
              continue;
            }
            const parsed = yield* Effect.try({
              try: () => parseAnySubpackagePayload(text, ref.path, ref),
              catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
            }).pipe(
              Effect.tapError(() =>
                Effect.sync(() => {
                  if ((pathRevision.get(ref.path) ?? 0) === startRev) {
                    pendingChanges.delete(ref.path);
                  }
                }),
              ),
            );
            if ((pathRevision.get(ref.path) ?? 0) !== startRev) {
              continue;
            }
            pendingChanges.delete(ref.path);
            stalePaths.delete(ref.path);
            return parsed;
          }
        });

      const binding = assets.setLoader<AnyLoadedSubpackageTable, Error>(TABLE_ASSET_KIND, {
        load: (path) =>
          Effect.gen(function* () {
            const handle = handlesByPath.get(path);
            if (!handle) {
              return yield* Effect.fail(new Error(`[tables] unregistered table path "${path}"`));
            }
            return yield* fetchAndParseLatest(handle);
          }),
        fileChanged() {},
        unload() {},
      });

      yield* Effect.addFinalizer(() => Effect.sync(() => binding.release()));

      const getBoundSubpackage = (
        ref: AnySubpackageTableRef,
      ): AnyLoadedSubpackageTable | undefined => {
        if (handlesByPath.get(ref.path) !== ref) {
          return undefined;
        }
        const handle = loadedHandles.get(ref.path);
        return handle !== undefined ? binding.get(handle) : undefined;
      };

      const requireSubpackageLoaded = <T extends AnyLoadedSubpackageTable>(
        ref: AnySubpackageTableRef,
      ): T => {
        const loaded = getBoundSubpackage(ref);
        if (!loaded) {
          throw new Error(
            `[tables] subpackage table "${ref.name}" is not loaded; call tables.load(${ref.name}) first`,
          );
        }
        return loaded as T;
      };

      const resolveSingleTable = <Id extends TableKeyScalar, Row>(
        ref: TableRef<Id, Row>,
      ): LoadedTable<Id, Row> =>
        ref.kind === "main"
          ? getMainCached(ref, (order) =>
              buildMainLoadedTable(ref, resolveMainSnapshot(), liveEdit, order),
            )
          : requireSubpackageLoaded<LoadedTable<Id, Row>>(ref);

      const resolveCompositeTable = <
        KeyTuple extends CompositeKeyTuple,
        Row,
        SearchTuple extends CompositeKeyTuple,
      >(
        ref: CompositeTableRef<KeyTuple, Row, SearchTuple>,
      ): LoadedCompositeTable<KeyTuple, Row, SearchTuple> =>
        ref.kind === "main-composite"
          ? getMainCached(ref, (order) =>
              buildMainLoadedComposite(ref, resolveMainSnapshot(), liveEdit, order),
            )
          : requireSubpackageLoaded<LoadedCompositeTable<KeyTuple, Row, SearchTuple>>(ref);

      const resolveGroupedTable = <GroupKey extends GroupKeySpec, Row>(
        ref: GroupedTableRef<GroupKey, Row>,
      ): LoadedGroupedTable<GroupKey, Row> =>
        ref.kind === "main-grouped"
          ? getMainCached(ref, (order) =>
              buildMainLoadedGrouped(ref, resolveMainSnapshot(), liveEdit, order),
            )
          : requireSubpackageLoaded<LoadedGroupedTable<GroupKey, Row>>(ref);

      const resolveConstantsTable = <Values extends ConstantsValueMap, Row>(
        ref: ConstantsTableRef<Values, Row>,
      ): LoadedConstantsTable<Values, Row> =>
        ref.kind === "main-constants"
          ? getMainCached(ref, (order) =>
              buildMainLoadedConstants(ref, resolveMainSnapshot(), liveEdit, order),
            )
          : requireSubpackageLoaded<LoadedConstantsTable<Values, Row>>(ref);

      const loadImpl = Effect.fn("Tables.load")(function* (
        ref: AnySubpackageTableRef,
      ): Effect.fn.Return<AnyLoadedSubpackageTable, TableLoadError> {
        const existing = handlesByPath.get(ref.path);
        if (existing !== undefined && existing !== ref) {
          return yield* new TableLoadError({
            table: ref.name,
            path: ref.path,
            reason: `path "${ref.path}" is already bound to a different table descriptor "${existing.name}"`,
          });
        }
        if (!loadSubpackage) {
          return yield* new TableLoadError({
            table: ref.name,
            path: ref.path,
            reason: `cannot load subpackage "${ref.subpackage}": no loadSubpackage provider`,
          });
        }
        handlesByPath.set(ref.path, ref);

        yield* loadSubpackage(ref.subpackage).pipe(
          Effect.mapError(
            (cause) =>
              new TableLoadError({
                table: ref.name,
                path: ref.path,
                reason: `failed to load subpackage "${ref.subpackage}": ${cause instanceof Error ? cause.message : String(cause)}`,
                cause,
              }),
          ),
        );

        const toTableLoadError = (cause: unknown) =>
          new TableLoadError({
            table: ref.name,
            path: ref.path,
            reason: cause instanceof Error ? cause.message : String(cause),
            cause,
          });

        if (stalePaths.has(ref.path)) {
          const parsed = yield* fetchAndParseLatest(ref).pipe(Effect.mapError(toTableLoadError));
          const nextHandle = binding.replace(ref.path, () => parsed);
          stalePaths.delete(ref.path);
          loadedHandles.set(ref.path, nextHandle);
          return parsed;
        }

        const assetHandle = assets.byPath(TABLE_ASSET_KIND, ref.path);

        yield* assets.whenLoaded([assetHandle]).pipe(Effect.mapError(toTableLoadError));

        if (pendingChanges.has(ref.path) || stalePaths.has(ref.path)) {
          const latest = yield* fetchAndParseLatest(ref).pipe(Effect.mapError(toTableLoadError));
          const nextHandle = binding.replace(ref.path, () => latest);
          stalePaths.delete(ref.path);
          loadedHandles.set(ref.path, nextHandle);
          return latest;
        }

        const loaded = binding.get(assetHandle);
        if (!loaded) {
          return yield* new TableLoadError({
            table: ref.name,
            path: ref.path,
            reason: "table loaded without cached value",
          });
        }
        loadedHandles.set(ref.path, assetHandle);
        return loaded;
      });

      const invalidateSubpackage = (path: string, nextPayload?: string): void => {
        const handle = handlesByPath.get(path);
        if (nextPayload !== undefined) {
          bumpPathRevision(path, { kind: "payload", text: nextPayload });
          if (!loadedHandles.has(path) || !handle) return;
          try {
            const nextHandle = binding.replace(path, () =>
              parseAnySubpackagePayload(nextPayload, path, handle),
            );
            loadedHandles.set(path, nextHandle);
            stalePaths.delete(path);
            pendingChanges.delete(path);
          } catch (error) {
            pendingChanges.delete(path);
            throw error;
          }
          return;
        }
        bumpPathRevision(path, { kind: "evicted" });
        loadedHandles.delete(path);
        stalePaths.add(path);
      };

      interface KeyedTableLookup {
        readonly get: (...args: readonly unknown[]) => unknown;
        readonly tryGet: (...args: readonly unknown[]) => unknown;
        readonly has: (...args: readonly unknown[]) => boolean;
      }

      const resolveAnyTable = (ref: AnyTableRef): { readonly all: readonly unknown[] } => {
        switch (ref.kind) {
          case "main":
          case "subpackage":
            return resolveSingleTable(ref);
          case "main-constants":
          case "subpackage-constants":
            return resolveConstantsTable(ref);
          case "main-composite":
          case "subpackage-composite":
            return resolveCompositeTable(ref);
          case "main-grouped":
          case "subpackage-grouped":
            return resolveGroupedTable(ref);
        }
      };

      const resolveKeyedTable = (ref: AnyTableRef): KeyedTableLookup => {
        if (ref.kind === "main-grouped" || ref.kind === "subpackage-grouped") {
          throw new Error(
            `[tables] grouped table "${ref.name}" has no primary key; use tables.byGroup(${ref.name}, ...) instead`,
          );
        }
        return resolveAnyTable(ref) as unknown as KeyedTableLookup;
      };

      const prefixMethod = (
        ref: CompositeTableRef<any, any, any> | GroupedTableRef<any, any>,
        ...args: readonly unknown[]
      ): readonly unknown[] => {
        if (ref.kind === "main-composite" || ref.kind === "subpackage-composite") {
          return (
            resolveCompositeTable(ref).prefix as (...a: readonly unknown[]) => readonly unknown[]
          )(...args);
        }
        return (
          resolveGroupedTable(ref).prefix as (...a: readonly unknown[]) => readonly unknown[]
        )(...args);
      };

      return Tables.of({
        get: ((ref: AnyTableRef, ...args: readonly unknown[]) =>
          resolveKeyedTable(ref).get(...args)) as TablesApi["get"],
        tryGet: ((ref: AnyTableRef, ...args: readonly unknown[]) =>
          resolveKeyedTable(ref).tryGet(...args)) as TablesApi["tryGet"],
        has: ((ref: AnyTableRef, ...args: readonly unknown[]) =>
          resolveKeyedTable(ref).has(...args)) as TablesApi["has"],
        prefix: prefixMethod as TablesApi["prefix"],
        byGroup: ((ref: GroupedTableRef<any, any>, ...args: readonly unknown[]) =>
          (resolveGroupedTable(ref).byGroup as (...a: readonly unknown[]) => readonly unknown[])(
            ...args,
          )) as TablesApi["byGroup"],
        groups: (ref) => resolveGroupedTable(ref).groups(),
        groupKeys: (ref) => resolveGroupedTable(ref).groupKeys(),
        constants: (ref) => resolveConstantsTable(ref).values,
        values: (ref) => resolveConstantsTable(ref).values,
        byId: ((ref: TableRef<any, any> | ConstantsTableRef<any, any>) =>
          ref.kind === "main" || ref.kind === "subpackage"
            ? resolveSingleTable(ref).byId
            : resolveConstantsTable(ref).byId) as TablesApi["byId"],
        all: ((ref: AnyTableRef<any>) => resolveAnyTable(ref).all) as TablesApi["all"],
        ids: ((ref: TableRef<any, any> | ConstantsTableRef<any, any>) =>
          ref.kind === "main" || ref.kind === "subpackage"
            ? resolveSingleTable(ref).ids
            : resolveConstantsTable(ref).ids) as TablesApi["ids"],
        keys: (ref) => resolveCompositeTable(ref).keys,
        isLoaded(ref) {
          switch (ref.kind) {
            case "main":
            case "main-constants":
            case "main-composite":
            case "main-grouped": {
              const snapshot = resolveMainSnapshot();
              if (!Object.hasOwn(snapshot, ref.name) || snapshot[ref.name] === undefined) {
                return false;
              }
              try {
                resolveAnyTable(ref);
                return true;
              } catch {
                return false;
              }
            }
            case "subpackage":
            case "subpackage-composite":
            case "subpackage-grouped":
            case "subpackage-constants":
              return getBoundSubpackage(ref) !== undefined;
          }
        },
        load: loadImpl as TablesApi["load"],
        invalidateSubpackage,
      });
    }),
  );
}

export function tablesPlugin(options: TablesOptions): Plugin<never, never, Tables> {
  return {
    name: "tables",
    requires: ["assets"],
    build(b) {
      b.provide(Tables, {
        backend: "builtin",
        capabilities: { deterministic: true, rollback: true },
        layer: tablesLayer(options),
      });
    },
  };
}
