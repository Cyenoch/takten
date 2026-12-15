import { CommandError, type DataObject } from "@takten/commands";
import { RequestError } from "@takten/session/client";
import { describe, expect, test } from "bun:test";

import {
  createPinnedRangeExtractor,
  extractConflictActual,
  type ContentTargetUsage,
  type TableColumnMeta,
  type TableMeta,
} from "../../client/contentState";
import {
  IDLE_ACTIVE_CELL,
  NONE_TABLE_SORT,
  allocateDuplicateRowId,
  buildConditionalSetInput,
  buildTsvPastePlan,
  cellExpectedValue,
  cycleColumnSort,
  defaultDraftsForNewRow,
  detectCellErrors,
  detectErrorRowIds,
  filterTableRows,
  formatTableError,
  hasActiveTableDraft,
  horizontalScrollForCell,
  isCellInRange,
  isRowUnused,
  nextGridCell,
  normalizeCellRange,
  orderedTableRowEntries,
  parseCellDraft,
  parseTsvGrid,
  reduceActiveCell,
  resolveTableFocusTarget,
  rowDeleteBlockReason,
  rowRenameBlockReason,
  serializeSelectionToTsv,
  sortTableRows,
  type ActiveCell,
  type TableRowEntry,
} from "./tableState";

const COLUMNS: readonly TableColumnMeta[] = [
  { name: "id", kind: "id", optional: false },
  { name: "damage", kind: "int", optional: false, min: 0, max: 999 },
  { name: "crit", kind: "ratio", optional: true },
  { name: "rarity", kind: "enum", optional: false, enumValues: ["common", "rare", "epic"] },
  { name: "tags", kind: "list", optional: false, item: { kind: "string" } },
  { name: "note", kind: "devNote", optional: true, isDevNote: true },
];

function makeUsage(overrides: Partial<ContentTargetUsage> = {}): ContentTargetUsage {
  return {
    target: { kind: "table", table: "weapons", key: "sword" },
    confirmedCode: 0,
    possibleCode: 0,
    dataRefs: [],
    sceneRefs: [],
    totalCount: 0,
    coverage: "complete",
    unknownReasons: [],
    codeSites: [],
    ...overrides,
  };
}

describe("tableState ActiveCell 4-state machine", () => {
  test("transitions cleanly through editing -> submitting -> conflict -> submitting(expected: actual) -> idle", () => {
    const started = reduceActiveCell(IDLE_ACTIVE_CELL, {
      type: "start",
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "damage",
      baseExpected: { kind: "value", value: 10 },
      draftText: "10",
    });
    expect(started.kind).toBe("editing");

    const edited = reduceActiveCell(started, { type: "changeDraft", draftText: "25" });
    const submitting1 = reduceActiveCell(edited, {
      type: "beginSubmit",
      requestId: 1,
      advance: "enter",
    });
    expect(submitting1).toEqual({
      kind: "submitting",
      requestId: 1,
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "damage",
      baseExpected: { kind: "value", value: 10 },
      draftText: "25",
      advance: "enter",
    });
    if (submitting1.kind !== "submitting") return;

    // Duplicate Enter/blur while submitting is ignored.
    expect(reduceActiveCell(submitting1, { type: "beginSubmit", requestId: 2 })).toBe(submitting1);
    // Switching target while submitting is blocked.
    expect(
      reduceActiveCell(submitting1, {
        type: "start",
        file: "tables/weapons.csv",
        rowId: "bow",
        column: "damage",
        baseExpected: { kind: "value", value: 5 },
        draftText: "5",
      }),
    ).toBe(submitting1);

    // Initial write carries baseExpected.
    expect(buildConditionalSetInput(submitting1, 25)).toEqual({
      file: "tables/weapons.csv",
      path: ["sword", "damage"],
      value: 25,
      expected: { kind: "value", value: 10 },
    });

    // External writer changed damage to 18 -> server returns CONFLICT with actual.
    const conflict = reduceActiveCell(submitting1, {
      type: "submitConflict",
      requestId: 1,
      actual: { kind: "value", value: 18 },
      message: "value changed since it was read",
    });
    expect(conflict).toEqual({
      kind: "conflict",
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "damage",
      draftText: "25",
      actual: { kind: "value", value: 18 },
      message: "value changed since it was read",
    });
    if (conflict.kind !== "conflict") return;

    // Overwrite-anyway transitions to submitting bound to expected: actual (NEVER blind overwrite).
    const submitting2 = reduceActiveCell(conflict, { type: "beginSubmit", requestId: 2 });
    if (submitting2.kind !== "submitting") throw new Error("expected submitting");
    expect(buildConditionalSetInput(submitting2, 25)).toEqual({
      file: "tables/weapons.csv",
      path: ["sword", "damage"],
      value: 25,
      expected: { kind: "value", value: 18 },
    });

    // Stale requestId=1 completion MUST NOT affect requestId=2!
    expect(reduceActiveCell(submitting2, { type: "submitSucceeded", requestId: 1 })).toBe(
      submitting2,
    );
    expect(
      reduceActiveCell(submitting2, {
        type: "submitFailed",
        requestId: 1,
        error: "stale failure",
      }),
    ).toBe(submitting2);

    // Matching requestId=2 resolves cleanly to idle.
    expect(reduceActiveCell(submitting2, { type: "submitSucceeded", requestId: 2 })).toEqual(
      IDLE_ACTIVE_CELL,
    );
    expect(reduceActiveCell(conflict, { type: "keepExternal" })).toEqual(IDLE_ACTIVE_CELL);
  });

  test("ignores late async responses after file switch or newer cell edit begins", () => {
    const sub1 = reduceActiveCell(IDLE_ACTIVE_CELL, {
      type: "startSubmitDirect",
      requestId: 10,
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "enabled",
      baseExpected: { kind: "value", value: false },
      draftText: "true",
    });
    // Row removed or file switched resets to idle.
    const cleared = reduceActiveCell(sub1, {
      type: "syncContext",
      file: "tables/enemies.csv",
      rowIds: new Set(["slime"]),
    });
    expect(cleared).toEqual(IDLE_ACTIVE_CELL);

    // User immediately starts editing a cell in the new file.
    const newEdit = reduceActiveCell(cleared, {
      type: "start",
      file: "tables/enemies.csv",
      rowId: "slime",
      column: "hp",
      baseExpected: { kind: "value", value: 50 },
      draftText: "80",
    });

    // Late response from requestId=10 MUST NOT clear or overwrite the new edit!
    expect(reduceActiveCell(newEdit, { type: "submitSucceeded", requestId: 10 })).toBe(newEdit);
    expect(
      reduceActiveCell(newEdit, {
        type: "submitConflict",
        requestId: 10,
        actual: { kind: "value", value: true },
        message: "late conflict",
      }),
    ).toBe(newEdit);
    expect(
      reduceActiveCell(newEdit, {
        type: "submitFailed",
        requestId: 10,
        error: "late error",
      }),
    ).toBe(newEdit);
  });

  test("preserves { kind: 'absent' } expectation and omits value when clearing optional cell", () => {
    const row: DataObject = { id: "sword", $row: 0, damage: 10 };
    const expected = cellExpectedValue(row, "crit");
    expect(expected).toEqual({ kind: "absent" });

    const editing = reduceActiveCell(IDLE_ACTIVE_CELL, {
      type: "start",
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "crit",
      baseExpected: expected,
      draftText: "",
    });
    if (editing.kind !== "editing") throw new Error("expected editing");

    const clearInput = buildConditionalSetInput(editing, undefined);
    expect("value" in clearInput).toBe(false);
    expect(clearInput).toEqual({
      file: "tables/weapons.csv",
      path: ["sword", "crit"],
      expected: { kind: "absent" },
    });
  });

  test("cleans up ActiveCell on file switch or row deletion / undo", () => {
    const editing = reduceActiveCell(IDLE_ACTIVE_CELL, {
      type: "start",
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "damage",
      baseExpected: { kind: "value", value: 10 },
      draftText: "99",
    });

    expect(
      reduceActiveCell(editing, {
        type: "syncContext",
        file: "tables/weapons.csv",
        rowIds: new Set(["sword", "bow"]),
      }),
    ).toBe(editing);

    expect(
      reduceActiveCell(editing, {
        type: "syncContext",
        file: "tables/enemies.csv",
        rowIds: new Set(["sword"]),
      }),
    ).toEqual(IDLE_ACTIVE_CELL);

    expect(
      reduceActiveCell(editing, {
        type: "syncContext",
        file: "tables/weapons.csv",
        rowIds: new Set(["bow"]),
      }),
    ).toEqual(IDLE_ACTIVE_CELL);
  });

  test("hasActiveTableDraft reports active drafts for both cell edits and open insert/rename dialogs", () => {
    expect(hasActiveTableDraft(IDLE_ACTIVE_CELL, { kind: "closed" })).toBe(false);
    expect(hasActiveTableDraft(IDLE_ACTIVE_CELL, { kind: "delete", rowId: "sword" })).toBe(false);
    expect(
      hasActiveTableDraft(IDLE_ACTIVE_CELL, {
        kind: "insert",
        id: "new_sword",
        drafts: { damage: "10" },
      }),
    ).toBe(true);
    expect(
      hasActiveTableDraft(IDLE_ACTIVE_CELL, {
        kind: "rename",
        from: "sword",
        to: "great_sword",
      }),
    ).toBe(true);
    const editing = reduceActiveCell(IDLE_ACTIVE_CELL, {
      type: "start",
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "damage",
      baseExpected: { kind: "value", value: 10 },
      draftText: "20",
    });
    expect(hasActiveTableDraft(editing, { kind: "closed" })).toBe(true);
  });
});

describe("tableState filtering, strict unused classification, & virtualization pinning", () => {
  const dataRoot: DataObject = {
    bow: { id: "bow", $row: 2, damage: 12, rarity: "common" },
    sword: { id: "sword", $row: 0, damage: 20, rarity: "rare" },
    axe: { id: "axe", $row: 1, damage: 30, rarity: "epic" },
  };

  test("orders rows by $row weight and keeps active edited row visible through search/status filters", () => {
    const rows = orderedTableRowEntries(dataRoot);
    expect(rows.map((r) => r.id)).toEqual(["sword", "axe", "bow"]);

    const activeCell: ActiveCell = {
      kind: "editing",
      file: "tables/weapons.csv",
      rowId: "sword",
      column: "damage",
      baseExpected: { kind: "value", value: 20 },
      draftText: "42",
    };

    const visible = filterTableRows({
      file: "tables/weapons.csv",
      rows,
      columns: COLUMNS,
      filter: { query: "bow", status: "errors" },
      activeCell,
      errorRowIds: new Set(["bow"]),
      getRowUsage: () => makeUsage({ totalCount: 2 }),
    });
    expect(visible.map((r) => r.id)).toEqual(["sword", "bow"]);
  });

  test("unused filter strictly requires coverage === 'complete' and totalCount === 0", () => {
    const rows = orderedTableRowEntries(dataRoot);
    expect(isRowUnused(makeUsage({ coverage: "complete", totalCount: 0 }))).toBe(true);
    expect(isRowUnused(makeUsage({ coverage: "unknown-code", totalCount: 0 }))).toBe(false);
    expect(isRowUnused(makeUsage({ coverage: "stale", totalCount: 0 }))).toBe(false);
    expect(isRowUnused(makeUsage({ coverage: "unavailable", totalCount: 0 }))).toBe(false);

    const visible = filterTableRows({
      file: "tables/weapons.csv",
      rows,
      columns: COLUMNS,
      filter: { query: "", status: "unused" },
      activeCell: IDLE_ACTIVE_CELL,
      errorRowIds: new Set(),
      getRowUsage: (id) =>
        id === "sword"
          ? makeUsage({ coverage: "complete", totalCount: 0 })
          : id === "axe"
            ? makeUsage({ coverage: "unknown-code", totalCount: 0 })
            : makeUsage({ coverage: "stale", totalCount: 0 }),
    });
    expect(visible.map((r) => r.id)).toEqual(["sword"]);
  });

  test("shared createPinnedRangeExtractor keeps an out-of-viewport active row index mounted", () => {
    const extractor = createPinnedRangeExtractor(150);
    const indices = extractor({
      startIndex: 0,
      endIndex: 10,
      overscan: 2,
      count: 200,
    });
    expect(indices).toContain(150);
    expect(indices[indices.length - 1]).toBe(150);

    const inRange = createPinnedRangeExtractor(5)({
      startIndex: 0,
      endIndex: 10,
      overscan: 2,
      count: 200,
    });
    expect(inRange.filter((i) => i === 5)).toHaveLength(1);
  });
});

describe("tableState parsing (including typed empty lists), conflict extraction, guards, and navigation", () => {
  test("parses typed column drafts and validates bounds", () => {
    expect(parseCellDraft(COLUMNS[1]!, "42")).toEqual({ ok: true, value: 42 });
    expect(parseCellDraft(COLUMNS[1]!, "3.5").ok).toBe(false);
    expect(parseCellDraft(COLUMNS[1]!, "1000").ok).toBe(false);
    expect(parseCellDraft(COLUMNS[2]!, "")).toEqual({ ok: true, value: undefined });
    expect(parseCellDraft(COLUMNS[2]!, "0.25")).toEqual({ ok: true, value: 0.25 });
    expect(parseCellDraft(COLUMNS[2]!, "1.5").ok).toBe(false);
    expect(parseCellDraft(COLUMNS[3]!, "legendary").ok).toBe(false);
    expect(parseCellDraft(COLUMNS[4]!, "fire|melee|a\\|b")).toEqual({
      ok: true,
      value: ["fire", "melee", "a|b"],
    });
    expect(parseCellDraft(COLUMNS[4]!, "fire||melee").ok).toBe(false);
    expect(parseCellDraft(COLUMNS[5]!, "")).toEqual({ ok: true, value: undefined });
  });

  test("parses first elements of empty col.list(col.int()) and col.list(col.bool()) via item metadata", () => {
    const intListCol: TableColumnMeta = {
      name: "levels",
      kind: "list",
      optional: false,
      item: { kind: "int", min: 1, max: 100 },
    };
    const boolListCol: TableColumnMeta = {
      name: "flags",
      kind: "list",
      optional: false,
      item: { kind: "bool" },
    };
    const enumListCol: TableColumnMeta = {
      name: "elements",
      kind: "list",
      optional: false,
      item: { kind: "enum", enumValues: ["fire", "ice"] },
    };

    expect(parseCellDraft(intListCol, "10")).toEqual({ ok: true, value: [10] });
    expect(parseCellDraft(intListCol, "1|50|100")).toEqual({ ok: true, value: [1, 50, 100] });
    expect(parseCellDraft(intListCol, "0").ok).toBe(false);
    expect(parseCellDraft(intListCol, "3.5").ok).toBe(false);

    expect(parseCellDraft(boolListCol, "true")).toEqual({ ok: true, value: [true] });
    expect(parseCellDraft(boolListCol, "true|false")).toEqual({ ok: true, value: [true, false] });
    expect(parseCellDraft(boolListCol, "yes").ok).toBe(false);

    expect(parseCellDraft(enumListCol, "fire|ice")).toEqual({ ok: true, value: ["fire", "ice"] });
    expect(parseCellDraft(enumListCol, "earth").ok).toBe(false);
  });

  test("shared extractConflictActual reads CONFLICT actual from RequestError and CommandError", () => {
    const reqErr = new RequestError({
      code: "CONFLICT",
      message: "changed",
      issues: [],
      actual: { kind: "absent" },
    });
    expect(extractConflictActual(reqErr)).toEqual({
      actual: { kind: "absent" },
      message: "changed",
    });

    const cmdErr = new CommandError({
      code: "CONFLICT",
      message: "changed",
      actual: { kind: "value", value: 7 },
    });
    expect(extractConflictActual(cmdErr)).toEqual({
      actual: { kind: "value", value: 7 },
      message: "changed",
    });
  });

  test("enforces rename and delete guards based on boundToNameList, coverage, and code refs", () => {
    const boundMeta: TableMeta = {
      name: "weapons",
      file: "tables/weapons.csv",
      subpackage: null,
      boundToNameList: true,
      columns: COLUMNS,
    };
    const freeMeta: TableMeta = { ...boundMeta, boundToNameList: false };

    expect(rowRenameBlockReason(boundMeta, makeUsage())).toContain("name list");
    expect(rowRenameBlockReason(freeMeta, makeUsage({ coverage: "unknown-code" }))).toContain(
      "coverage is incomplete",
    );
    expect(
      rowRenameBlockReason(freeMeta, makeUsage({ confirmedCode: 1, totalCount: 1 })),
    ).toContain("in code");
    expect(rowRenameBlockReason(freeMeta, makeUsage())).toBeNull();

    expect(rowDeleteBlockReason(makeUsage({ coverage: "stale" }))).toContain(
      "coverage is incomplete",
    );
    expect(rowDeleteBlockReason(makeUsage({ coverage: "stale" }), true)).toContain(
      "coverage is incomplete",
    );
    expect(rowDeleteBlockReason(makeUsage({ coverage: "unknown-code" }), true)).toBeNull();
    expect(
      rowRenameBlockReason(freeMeta, makeUsage({ coverage: "unknown-code" }), true),
    ).toBeNull();
    expect(rowDeleteBlockReason(makeUsage({ totalCount: 1 }))).toContain("1 reference remains");
    expect(rowDeleteBlockReason(makeUsage())).toBeNull();

    const formatted = formatTableError(
      new Error(
        'table.row.insert: [scene] data/weapons.csv#qa-test-weapon.icon: [table "weapons", row 60] (icon): Expected a value with a length of at least 1',
      ),
      [{ name: "icon", title: "Icon" }],
    );
    expect(formatted).toEqual({
      field: "icon",
      message: "Icon: Expected a value with a length of at least 1",
    });
    expect(
      formatTableError(new Error('Row ID "sword" already exists'), [{ name: "id" }]),
    ).toMatchObject({ field: "id" });
  });

  test("builds sensible initial drafts for required columns of a newly inserted row", () => {
    const drafts = defaultDraftsForNewRow(
      [
        ...COLUMNS,
        { name: "owner", kind: "ref", optional: false, refTable: "heroes" },
        { name: "title", kind: "message", optional: false },
      ],
      {
        refRowIdsByTable: new Map([["heroes", ["egg_knight", "egg_mage"]]]),
        messageKeys: ["weapon.sword.name"],
      },
    );
    expect(drafts).toEqual({
      damage: "0",
      rarity: "common",
      tags: "",
      owner: "egg_knight",
      title: "weapon.sword.name",
    });
  });

  test("detects row errors from external issues, dangling refs/messages/assets, and invalid enums", () => {
    const rows = orderedTableRowEntries({
      ok_row: {
        id: "ok_row",
        $row: 0,
        damage: 10,
        rarity: "rare",
        owner: "egg",
        title: "k.ok",
        icon: "a.png",
      },
      bad_ref: {
        id: "bad_ref",
        $row: 1,
        damage: 10,
        rarity: "rare",
        owner: "missing",
        title: "k.ok",
        icon: "a.png",
      },
      bad_msg: {
        id: "bad_msg",
        $row: 2,
        damage: 10,
        rarity: "rare",
        owner: "egg",
        title: "k.missing",
        icon: "a.png",
      },
      bad_asset: {
        id: "bad_asset",
        $row: 3,
        damage: 10,
        rarity: "rare",
        owner: "egg",
        title: "k.ok",
        icon: "gone.png",
      },
      ext_err: {
        id: "ext_err",
        $row: 4,
        damage: 10,
        rarity: "rare",
        owner: "egg",
        title: "k.ok",
        icon: "a.png",
      },
    });
    const cols: readonly TableColumnMeta[] = [
      ...COLUMNS,
      { name: "owner", kind: "ref", optional: false, refTable: "heroes" },
      { name: "title", kind: "message", optional: false },
      { name: "icon", kind: "asset", optional: false, assetKind: "texture" },
    ];
    const errors = detectErrorRowIds({
      file: "tables/weapons.csv",
      rows,
      columns: cols,
      refRowIdsByTable: new Map([["heroes", new Set(["egg"])]]),
      messageKeys: new Set(["k.ok"]),
      hasI18nCatalog: true,
      assetNames: new Set(["a.png"]),
      prefabNames: new Set(),
      externalIssues: [{ file: "tables/weapons.csv", path: "/ext_err/damage" }],
    });
    expect([...errors].sort()).toEqual(["bad_asset", "bad_msg", "bad_ref", "ext_err"]);
  });

  test("computes spreadsheet keyboard navigation and horizontal scroll clearing sticky columns", () => {
    expect(nextGridCell({ rowIndex: 0, colIndex: 2 }, 3, 3, "Tab")).toEqual({
      rowIndex: 1,
      colIndex: 0,
    });
    expect(nextGridCell({ rowIndex: 1, colIndex: 0 }, 3, 3, "Tab", true)).toEqual({
      rowIndex: 0,
      colIndex: 2,
    });
    expect(nextGridCell({ rowIndex: 0, colIndex: 0 }, 3, 3, "ArrowUp")).toEqual({
      rowIndex: 0,
      colIndex: 0,
    });

    // Cell hidden under sticky columns (sticky=300, scrollLeft=400 -> visible starts at 700, cell at 500)
    expect(
      horizontalScrollForCell({
        cellLeft: 500,
        cellWidth: 120,
        stickyLeftWidth: 300,
        scrollLeft: 400,
        clientWidth: 800,
      }),
    ).toBe(200);

    // Cell beyond right viewport edge (visible ends at 800, cell ends at 1100)
    expect(
      horizontalScrollForCell({
        cellLeft: 950,
        cellWidth: 150,
        stickyLeftWidth: 300,
        scrollLeft: 0,
        clientWidth: 800,
      }),
    ).toBe(300);

    // Already visible -> null
    expect(
      horizontalScrollForCell({
        cellLeft: 400,
        cellWidth: 120,
        stickyLeftWidth: 300,
        scrollLeft: 0,
        clientWidth: 800,
      }),
    ).toBeNull();
  });

  test("resolveTableFocusTarget supports optional column-only focus without spoofing empty rowId", () => {
    const allRowIds = new Set(["fork", "sword"]);
    const allIds = ["fork", "sword"];
    const visibleIds = ["sword"];
    const cols: readonly TableColumnMeta[] = [
      { name: "damage", kind: "int", optional: false },
      { name: "note", kind: "string", optional: true },
    ];

    // Column-only focus (rowId omitted) selects the target column on a valid visible row
    expect(
      resolveTableFocusTarget({ column: "damage" }, allRowIds, allIds, visibleIds, cols),
    ).toEqual({
      rowId: "sword",
      column: "damage",
      needsClearFilter: false,
    });

    // When filter hides all rows, column-only focus clears filter and falls back to first row
    expect(resolveTableFocusTarget({ column: "note" }, allRowIds, allIds, [], cols)).toEqual({
      rowId: "fork",
      column: "note",
      needsClearFilter: true,
    });

    // Empty table with valid column still resolves column focus cleanly without rowId
    expect(resolveTableFocusTarget({ column: "damage" }, new Set(), [], [], cols)).toEqual({
      column: "damage",
      needsClearFilter: false,
    });

    // Explicit bogus empty rowId or unknown column is still rejected
    expect(
      resolveTableFocusTarget({ rowId: "", column: "damage" }, allRowIds, allIds, visibleIds, cols),
    ).toBeNull();
    expect(
      resolveTableFocusTarget({ column: "missing" }, allRowIds, allIds, visibleIds, cols),
    ).toBeNull();
  });
});

describe("spreadsheet power helpers (selection, TSV paste, 3-state sort, duplicate ID, cell errors)", () => {
  const rows: readonly {
    readonly id: string;
    readonly order: number;
    readonly cells: DataObject;
  }[] = [
    { id: "sword", order: 0, cells: { id: "sword", damage: 20, rarity: "rare", tags: ["melee"] } },
    { id: "bow", order: 1, cells: { id: "bow", damage: 12, rarity: "common", tags: ["ranged"] } },
    { id: "axe", order: 2, cells: { id: "axe", damage: 30, rarity: "epic", tags: ["heavy"] } },
  ];
  const dataCols = COLUMNS.filter((c) => c.name !== "id");

  test("normalizes rectangular range and serializes/parses TSV cleanly", () => {
    const range = normalizeCellRange(
      {
        anchor: { rowId: "axe", column: "rarity" },
        focus: { rowId: "sword", column: "damage" },
      },
      rows,
      dataCols,
    );
    expect(range).toEqual({ startRow: 0, endRow: 2, startCol: 0, endCol: 2 });
    expect(isCellInRange(1, 1, range)).toBe(true);
    expect(isCellInRange(1, 3, range)).toBe(false);

    const tsv = serializeSelectionToTsv(range!, rows, dataCols);
    expect(tsv).toBe("20\t\trare\n12\t\tcommon\n30\t\tepic");
    expect(parseTsvGrid(`${tsv}\n`)).toEqual([
      ["20", "", "rare"],
      ["12", "", "common"],
      ["30", "", "epic"],
    ]);
  });

  test("buildTsvPastePlan validates all cells before returning atomic commands and rejects bad schemas", () => {
    const valid = buildTsvPastePlan({
      file: "tables/weapons.csv",
      tsvText: "25\t0.15\n18\t0.25",
      range: { startRow: 0, endRow: 0, startCol: 0, endCol: 0 },
      visibleRows: rows,
      dataColumns: dataCols,
    });
    expect(valid.ok).toBe(true);
    if (!valid.ok) throw new Error("expected valid paste plan");
    expect(valid.commands).toEqual([
      {
        name: "data.set",
        input: {
          file: "tables/weapons.csv",
          path: ["sword", "damage"],
          value: 25,
          expected: { kind: "value", value: 20 },
        },
      },
      {
        name: "data.set",
        input: {
          file: "tables/weapons.csv",
          path: ["sword", "crit"],
          value: 0.15,
          expected: { kind: "absent" },
        },
      },
      {
        name: "data.set",
        input: {
          file: "tables/weapons.csv",
          path: ["bow", "damage"],
          value: 18,
          expected: { kind: "value", value: 12 },
        },
      },
      {
        name: "data.set",
        input: {
          file: "tables/weapons.csv",
          path: ["bow", "crit"],
          value: 0.25,
          expected: { kind: "absent" },
        },
      },
    ]);

    // Second row has invalid integer "bad_int": entire paste fails with zero commands.
    const invalid = buildTsvPastePlan({
      file: "tables/weapons.csv",
      tsvText: "25\t0.15\nbad_int\t0.25",
      range: { startRow: 0, endRow: 0, startCol: 0, endCol: 0 },
      visibleRows: rows,
      dataColumns: dataCols,
    });
    expect(invalid.ok).toBe(false);
    if (invalid.ok) throw new Error("expected invalid paste plan");
    expect(invalid.error).toContain("bow");
    expect(invalid.error).toContain("damage");
  });

  test("prefab cells and pasted values use project documents", () => {
    const prefab = "prefabs/stand.prefab";
    const columns: TableColumnMeta[] = [
      { name: "view", kind: "asset", optional: false, assetKind: "prefab" },
    ];
    const visibleRows = orderedTableRowEntries({ prop: { view: prefab } });
    const lookup = {
      refRowIdsByTable: new Map(),
      messageKeys: new Set<string>(),
      hasI18nCatalog: false,
      assetNames: new Set(["missing.prefab"]),
      prefabNames: new Set([prefab]),
    };
    const file = "tables/props.csv";
    expect(
      detectCellErrors({ file, rows: visibleRows, columns, externalIssues: [], ...lookup }).size,
    ).toBe(0);
    const paste = (tsvText: string) =>
      buildTsvPastePlan({
        file,
        tsvText,
        visibleRows,
        dataColumns: columns,
        lookup,
        range: { startRow: 0, endRow: 0, startCol: 0, endCol: 0 },
      });
    expect(paste(prefab).ok).toBe(true);
    expect(paste("missing.prefab")).toMatchObject({
      ok: false,
      error: expect.stringContaining("missing.prefab"),
    });
  });

  test("cycles 3-state column sort and preserves row IDs", () => {
    const asc = cycleColumnSort(NONE_TABLE_SORT, "damage");
    expect(asc).toEqual({ kind: "sorted", column: "damage", direction: "asc" });
    expect(sortTableRows(rows, COLUMNS, asc).map((r) => r.id)).toEqual(["bow", "sword", "axe"]);

    const desc = cycleColumnSort(asc, "damage");
    expect(desc).toEqual({ kind: "sorted", column: "damage", direction: "desc" });
    expect(sortTableRows(rows, COLUMNS, desc).map((r) => r.id)).toEqual(["axe", "sword", "bow"]);

    const reset = cycleColumnSort(desc, "damage");
    expect(reset).toEqual(NONE_TABLE_SORT);
    expect(sortTableRows(rows, COLUMNS, reset).map((r) => r.id)).toEqual(["sword", "bow", "axe"]);
  });

  test("allocates clean schema-compliant duplicate row IDs and collects per-cell resting errors", () => {
    const existing = new Set(["potion", "potion_copy"]);
    expect(allocateDuplicateRowId("potion", existing)).toBe("potion_copy_2");
    expect(allocateDuplicateRowId("potion_copy", existing)).toBe("potion_copy_2");
    expect(allocateDuplicateRowId("elixir", existing)).toBe("elixir_copy");

    const cellErrors = detectCellErrors({
      file: "tables/weapons.csv",
      rows: [{ id: "bad", order: 0, cells: { id: "bad", damage: 10, rarity: "mythic", tags: [] } }],
      columns: COLUMNS,
      refRowIdsByTable: new Map(),
      messageKeys: new Set(),
      hasI18nCatalog: false,
      assetNames: new Set(),
      prefabNames: new Set(),
      externalIssues: [{ file: "tables/weapons.csv", path: "/bad/damage", message: "Too weak" }],
    });
    expect(cellErrors.get("bad")?.get("rarity")).toContain("mythic");
    expect(cellErrors.get("bad")?.get("damage")).toBe("Too weak");
  });

  test("preserves trailing empty cells when round-tripping single-column multi-row TSV", () => {
    const tsvCols: readonly TableColumnMeta[] = [{ name: "note", kind: "string", optional: true }];
    const tsvRows: readonly TableRowEntry[] = [
      { id: "r1", order: 0, cells: { id: "r1", note: "heal" } },
      { id: "r2", order: 1, cells: { id: "r2" } },
      { id: "r3", order: 2, cells: { id: "r3" } },
    ];

    // Two-row single-column selection ending in an empty cell round-trips cleanly.
    const twoRowTsv = serializeSelectionToTsv(
      { startRow: 0, endRow: 1, startCol: 0, endCol: 0 },
      tsvRows,
      tsvCols,
    );
    expect(parseTsvGrid(twoRowTsv)).toEqual([["heal"], [""]]);

    // Three-row single-column selection ending in consecutive empty cells also round-trips.
    const threeRowTsv = serializeSelectionToTsv(
      { startRow: 0, endRow: 2, startCol: 0, endCol: 0 },
      tsvRows,
      tsvCols,
    );
    expect(parseTsvGrid(threeRowTsv)).toEqual([["heal"], [""], [""]]);

    // 1x1 empty selection stays unpadded empty string.
    const singleEmptyTsv = serializeSelectionToTsv(
      { startRow: 1, endRow: 1, startCol: 0, endCol: 0 },
      tsvRows,
      tsvCols,
    );
    expect(singleEmptyTsv).toBe("");
  });
});
