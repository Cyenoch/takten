import { compareKeys, jsonPointer, own } from "@takten/scene";
import { Schema } from "effect";

import { defineCommand, type Command } from "./command";
import { knownTableNames, sceneContentRefsInDocument } from "./contentRefs";
import {
  isDataObject,
  setData,
  type DataKind,
  type DataObject,
  type DataRoot,
  type DataValue,
} from "./data";
import type { Draft } from "./draft";
import { CommandError } from "./errors";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));

function requireDataObject(draft: Draft, file: string): DataObject {
  const data = draft.dataFile(file);
  if (!isDataObject(data)) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${file} is not a keyed record data file`,
    });
  }
  return data;
}

function requireTableObject(draft: Draft, file: string): DataObject {
  const data = requireDataObject(draft, file);
  const kind = draft.kindOf(file);
  if (kind?.rowOrdered !== true) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${file} is not a managed table data file`,
    });
  }
  return data;
}

function requireMessageCatalogObject(draft: Draft, file: string): DataObject {
  const data = requireDataObject(draft, file);
  const kind = draft.kindOf(file);
  if (!kind || kind.rowOrdered === true || !kind.suffix.endsWith(".messages")) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${file} is not a managed message catalog file`,
    });
  }
  return data;
}

/** Extracts row `$row` order weight, defaulting to `Number.POSITIVE_INFINITY` when absent. */
export function rowWeightOf(row: DataValue | undefined): number {
  if (!isDataObject(row)) return Number.POSITIVE_INFINITY;
  const weight = own(row, "$row");
  return typeof weight === "number" && Number.isFinite(weight) ? weight : Number.POSITIVE_INFINITY;
}

/** Returns row IDs of a table `DataObject` ordered by `($row, compareKeys(id))`. */
export function orderedRowIds(table: DataObject): string[] {
  return Object.keys(table).sort((a, b) => {
    const diff = rowWeightOf(own(table, a)) - rowWeightOf(own(table, b));
    return diff !== 0 ? diff : compareKeys(a, b);
  });
}

function maxRowWeight(table: DataObject): number {
  let max = -1;
  for (const row of Object.values(table)) {
    const w = rowWeightOf(row);
    if (Number.isFinite(w) && w > max) max = w;
  }
  return max;
}

function withRowWeight(row: DataObject, weight: number): DataObject {
  return { ...row, $row: weight };
}

/**
 * Places `targetId` (with `targetRow`) at `index` inside `otherIds`, using a midpoint `$row`
 * to minimize diffs and falling back to dense `0..N-1` integer weights if neighbors collide.
 */
function placeRowAtIndex(
  table: DataObject,
  otherIds: readonly string[],
  index: number,
  targetId: string,
  targetRow: DataObject,
): DataObject {
  const prevId = index > 0 ? otherIds[index - 1] : undefined;
  const nextId = index < otherIds.length ? otherIds[index] : undefined;
  const prevW = prevId !== undefined ? rowWeightOf(own(table, prevId)) : undefined;
  const nextW = nextId !== undefined ? rowWeightOf(own(table, nextId)) : undefined;

  let chosen: number | null = null;
  if (prevW === undefined && nextW === undefined) {
    chosen = 0;
  } else if (prevW === undefined && nextW !== undefined && Number.isFinite(nextW)) {
    chosen = nextW - 1;
  } else if (nextW === undefined && prevW !== undefined && Number.isFinite(prevW)) {
    chosen = prevW + 1;
  } else if (
    prevW !== undefined &&
    nextW !== undefined &&
    Number.isFinite(prevW) &&
    Number.isFinite(nextW) &&
    prevW < nextW
  ) {
    const mid = (prevW + nextW) / 2;
    if (mid > prevW && mid < nextW) chosen = mid;
  }

  if (chosen !== null) {
    return { ...table, [targetId]: withRowWeight(targetRow, chosen) };
  }

  // Fallback: assign clean integer weights `0..N-1` in exact desired order.
  const finalOrder = [...otherIds.slice(0, index), targetId, ...otherIds.slice(index)];
  const next: Record<string, DataValue> = {};
  for (let i = 0; i < finalOrder.length; i++) {
    const id = finalOrder[i]!;
    const row = id === targetId ? targetRow : own(table, id);
    next[id] = isDataObject(row) ? withRowWeight(row, i) : (row as DataValue);
  }
  return next;
}

function tableNameOf(draft: Draft, file: string, data: DataRoot, rowId: string): string {
  const targets = draft.kindOf(file)?.definedTargets?.(data, file) ?? [];
  const match = targets.find((t) => t.kind === "table" && t.key === rowId);
  if (match && match.kind === "table") return match.table;
  const anyTable = targets.find((t) => t.kind === "table");
  if (anyTable && anyTable.kind === "table") return anyTable.table;
  const base = file.slice(file.lastIndexOf("/") + 1);
  const dot = base.indexOf(".");
  return dot > 0 ? base.slice(0, dot) : base;
}

const tablePatch = defineCommand(
  "table.patch",
  "Batch-inserts, updates, or deletes rows and columns in a table file in one atomic step.",
  Schema.Struct({
    file: nonEmpty.annotate({ description: "Table file, e.g. tables/weapons.csv" }),
    upsert: Schema.optionalKey(
      Schema.Record(
        Schema.String,
        Schema.Record(Schema.String, Schema.NullOr(Schema.Json)),
      ).annotate({
        description:
          "Row id to column patches (`null` removes an optional column; missing row is inserted)",
      }),
    ),
    remove: Schema.optionalKey(
      Schema.Array(nonEmpty).annotate({ description: "Row ids to delete" }),
    ),
  }),
  (draft, input) => {
    const table = requireTableObject(draft, input.file);
    const removeSet = new Set(input.remove ?? []);
    const upsertEntries = Object.entries(input.upsert ?? {});
    for (const [rowId] of upsertEntries) {
      if (removeSet.has(rowId)) {
        throw new CommandError({
          code: "INVALID_INPUT",
          message: `table.patch: row "${rowId}" cannot be in both upsert and remove`,
        });
      }
    }
    const next: Record<string, DataValue> = { ...table };
    for (const id of removeSet) {
      if (!Object.hasOwn(next, id)) {
        throw new CommandError({ code: "NOT_FOUND", message: `${input.file} has no row "${id}"` });
      }
      delete next[id];
    }
    let nextRow = maxRowWeight(next) + 1;
    for (const [rowId, patch] of upsertEntries) {
      if (patch.id !== undefined && patch.id !== rowId) {
        throw new CommandError({
          code: "INVALID_INPUT",
          message: `table.patch: row "${rowId}" id field must match key "${rowId}" (use table.row.rename to rename)`,
        });
      }
      const existing = own(next, rowId);
      const baseRow: Record<string, DataValue> = isDataObject(existing)
        ? { ...existing }
        : { $row: nextRow++, id: rowId };
      for (const [col, val] of Object.entries(patch)) {
        if (val === null) delete baseRow[col];
        else baseRow[col] = val;
      }
      baseRow.id = rowId;
      next[rowId] = baseRow;
    }
    draft.replaceData(input.file, next);
  },
);

const tableRowInsert = defineCommand(
  "table.row.insert",
  "Inserts a new table row before/after an anchor row (or at the end) with initial column values.",
  Schema.Struct({
    file: nonEmpty,
    id: nonEmpty,
    values: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
    before: Schema.optionalKey(nonEmpty),
    after: Schema.optionalKey(nonEmpty),
  }),
  (draft, input) => {
    if (input.before !== undefined && input.after !== undefined) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `table.row.insert: pass only one of "before" or "after"`,
      });
    }
    const table = requireTableObject(draft, input.file);
    if (Object.hasOwn(table, input.id)) {
      throw new CommandError({
        code: "ID_TAKEN",
        message: `${input.file} already has a row "${input.id}"`,
      });
    }
    const values = input.values ?? {};
    if (values.id !== undefined && values.id !== input.id) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `table.row.insert: values.id must match "${input.id}"`,
      });
    }
    const ids = orderedRowIds(table);
    let insertAt = ids.length;
    if (input.before !== undefined) {
      const idx = ids.indexOf(input.before);
      if (idx < 0)
        throw new CommandError({
          code: "NOT_FOUND",
          message: `${input.file} has no row "${input.before}"`,
        });
      insertAt = idx;
    } else if (input.after !== undefined) {
      const idx = ids.indexOf(input.after);
      if (idx < 0)
        throw new CommandError({
          code: "NOT_FOUND",
          message: `${input.file} has no row "${input.after}"`,
        });
      insertAt = idx + 1;
    }
    const row: DataObject = { ...values, id: input.id };
    draft.replaceData(input.file, placeRowAtIndex(table, ids, insertAt, input.id, row));
  },
);

const tableRowMove = defineCommand(
  "table.row.move",
  "Moves a table row before or after another row by updating row order weights.",
  Schema.Struct({
    file: nonEmpty,
    id: nonEmpty,
    before: Schema.optionalKey(nonEmpty),
    after: Schema.optionalKey(nonEmpty),
  }),
  (draft, input) => {
    if ((input.before === undefined) === (input.after === undefined)) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `table.row.move: pass exactly one of "before" or "after"`,
      });
    }
    const table = requireTableObject(draft, input.file);
    const row = own(table, input.id);
    if (!isDataObject(row)) {
      throw new CommandError({
        code: "NOT_FOUND",
        message: `${input.file} has no row "${input.id}"`,
      });
    }
    const anchor = (input.before ?? input.after)!;
    if (!Object.hasOwn(table, anchor)) {
      throw new CommandError({
        code: "NOT_FOUND",
        message: `${input.file} has no row "${anchor}"`,
      });
    }
    if (anchor === input.id) return;
    const ids = orderedRowIds(table);
    const others = ids.filter((id) => id !== input.id);
    const anchorIdx = others.indexOf(anchor);
    const insertAt = input.before !== undefined ? anchorIdx : anchorIdx + 1;
    const desired = [...others.slice(0, insertAt), input.id, ...others.slice(insertAt)];
    if (desired.every((id, i) => id === ids[i])) return;
    draft.replaceData(input.file, placeRowAtIndex(table, others, insertAt, input.id, row));
  },
);

const tableRowDelete = defineCommand(
  "table.row.delete",
  "Deletes a table row; guarded by EditSession reference and coverage checks.",
  Schema.Struct({
    file: nonEmpty,
    id: nonEmpty,
    allowIncompleteCoverage: Schema.optionalKey(Schema.Boolean),
  }),
  (draft, input) => {
    const table = requireTableObject(draft, input.file);
    if (!Object.hasOwn(table, input.id)) {
      throw new CommandError({
        code: "NOT_FOUND",
        message: `${input.file} has no row "${input.id}"`,
      });
    }
    if (input.allowIncompleteCoverage) draft.allowIncompleteCoverage();
    draft.setData(input.file, [input.id], undefined);
  },
);

const tableRowRename = defineCommand(
  "table.row.rename",
  "Renames a table row primary key and atomically updates all cross-table col.ref references in the session.",
  Schema.Struct({
    file: nonEmpty,
    from: nonEmpty,
    to: nonEmpty,
    allowIncompleteCoverage: Schema.optionalKey(Schema.Boolean),
  }),
  (draft, input) => {
    const table = requireTableObject(draft, input.file);
    const row = own(table, input.from);
    if (!isDataObject(row)) {
      throw new CommandError({
        code: "NOT_FOUND",
        message: `${input.file} has no row "${input.from}"`,
      });
    }
    if (input.from === input.to) return;
    if (Object.hasOwn(table, input.to)) {
      throw new CommandError({
        code: "ID_TAKEN",
        message: `${input.file} already has a row "${input.to}"`,
      });
    }
    if (input.allowIncompleteCoverage) draft.allowIncompleteCoverage();
    const tableName = tableNameOf(draft, input.file, table, input.from);
    if (Object.hasOwn(draft.registry.nameLists, tableName)) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `cannot rename row in table "${tableName}": it is bound to ComponentRegistry names; edit the CSV and run takten check`,
        issues: [
          {
            file: input.file,
            path: jsonPointer([input.from]),
            message: "bound to ComponentRegistry names",
          },
        ],
      });
    }

    // 1. Rename the row key and `id` field in the defining table.
    const { [input.from]: _removed, ...rest } = table;
    const renamedTable: DataObject = { ...rest, [input.to]: { ...row, id: input.to } };
    draft.replaceData(input.file, renamedTable);

    // 2. Rewrite all data-file references (including self-references in the same table).
    const dataSnapshot = draft.data;
    for (const [otherFile, otherData] of dataSnapshot) {
      const otherKind = draft.kindOf(otherFile);
      const refs = otherKind?.references?.(otherData, otherFile) ?? [];
      let updated: DataRoot = otherData;
      let changed = false;
      for (const ref of refs) {
        if (ref.target.kind !== "table") continue;
        if (ref.target.table !== tableName || ref.target.key !== input.from) continue;
        const written = setData(updated, ref.path, input.to);
        if (!written?.data) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot update reference in ${otherFile} at ${jsonPointer(ref.path)}`,
          });
        }
        updated = written.data;
        changed = true;
      }
      if (changed) draft.replaceData(otherFile, updated);
    }
  },
);

const i18nPatch = defineCommand(
  "i18n.patch",
  "Batch-sets or clears message entries across one or more locale catalog files.",
  Schema.Struct({
    entries: Schema.Array(
      Schema.Struct({
        file: nonEmpty,
        key: nonEmpty,
        value: Schema.NullOr(Schema.String),
      }),
    ).check(Schema.isMinLength(1)),
  }),
  (draft, input) => {
    for (const { file, key, value } of input.entries) {
      requireMessageCatalogObject(draft, file);
      draft.setData(file, [key], value === null ? undefined : value);
    }
  },
);

function findMessageCatalogFiles(
  draft: Draft,
  key: string,
): { readonly definingFiles: readonly string[]; readonly targetFiles: readonly string[] } {
  const definingFiles: string[] = [];
  const definingKinds = new Set<DataKind>();
  for (const [file, data] of draft.data) {
    const kind = draft.kindOf(file);
    if (!kind || kind.rowOrdered === true || !kind.suffix.endsWith(".messages")) continue;
    const targets = kind.definedTargets?.(data, file);
    if (targets?.some((t) => t.kind === "message" && t.key === key)) {
      definingFiles.push(file);
      definingKinds.add(kind);
    }
  }
  const targetFiles = [...draft.data.keys()].filter((file) => {
    const kind = draft.kindOf(file);
    return kind !== undefined && definingKinds.has(kind);
  });
  return { definingFiles, targetFiles };
}

const i18nKeyDelete = defineCommand(
  "i18n.key.delete",
  "Deletes a message key across all locale catalog files; guarded by EditSession reference and coverage checks.",
  Schema.Struct({
    key: nonEmpty,
    allowIncompleteCoverage: Schema.optionalKey(Schema.Boolean),
  }),
  (draft, input) => {
    const { definingFiles, targetFiles } = findMessageCatalogFiles(draft, input.key);
    if (definingFiles.length === 0) {
      throw new CommandError({
        code: "NOT_FOUND",
        message: `message key "${input.key}" does not exist`,
      });
    }
    if (input.allowIncompleteCoverage) draft.allowIncompleteCoverage();
    for (const file of targetFiles) {
      const obj = requireMessageCatalogObject(draft, file);
      if (Object.hasOwn(obj, input.key)) {
        draft.setData(file, [input.key], undefined);
      }
    }
  },
);

function replaceObjectKeyInPlace(
  obj: DataObject,
  from: string,
  to: string,
  value: DataValue,
): DataObject {
  const out: Record<string, DataValue> = {};
  for (const key of Object.keys(obj)) {
    const nextKey = key === from ? to : key;
    const nextVal = key === from ? value : obj[key]!;
    if (nextKey === "__proto__") {
      Object.defineProperty(out, nextKey, {
        value: nextVal,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    } else {
      out[nextKey] = nextVal;
    }
  }
  return out;
}

const i18nKeyRename = defineCommand(
  "i18n.key.rename",
  "Renames a message key across all locale files, tables (col.message), and scene/prefab Text2D components in one atomic step.",
  Schema.Struct({
    from: nonEmpty,
    to: nonEmpty,
    allowIncompleteCoverage: Schema.optionalKey(Schema.Boolean),
  }),
  (draft, input) => {
    if (input.from === input.to) return;
    const { definingFiles, targetFiles } = findMessageCatalogFiles(draft, input.from);
    if (definingFiles.length === 0) {
      throw new CommandError({
        code: "NOT_FOUND",
        message: `message key "${input.from}" does not exist`,
      });
    }
    for (const file of targetFiles) {
      const obj = requireMessageCatalogObject(draft, file);
      if (Object.hasOwn(obj, input.to)) {
        throw new CommandError({
          code: "ID_TAKEN",
          message: `${file} already has message key "${input.to}"`,
        });
      }
    }
    if (input.allowIncompleteCoverage) draft.allowIncompleteCoverage();

    // 1. Rename key in all locale catalog files (preserving existing key order).
    for (const file of targetFiles) {
      const obj = requireMessageCatalogObject(draft, file);
      if (!Object.hasOwn(obj, input.from)) continue;
      const value = own(obj, input.from)!;
      draft.replaceData(file, replaceObjectKeyInPlace(obj, input.from, input.to, value));
    }

    // 2. Rewrite all data-file message references (e.g. `col.message` in tables).
    const dataSnapshot = draft.data;
    for (const [dataFile, dataContent] of dataSnapshot) {
      const kind = draft.kindOf(dataFile);
      const refs = kind?.references?.(dataContent, dataFile) ?? [];
      let updated: DataRoot = dataContent;
      let changed = false;
      for (const ref of refs) {
        if (ref.target.kind !== "message" || ref.target.key !== input.from) continue;
        const written = setData(updated, ref.path, input.to);
        if (!written?.data) {
          throw new CommandError({
            code: "NOT_ALLOWED",
            message: `cannot update message reference in ${dataFile} at ${jsonPointer(ref.path)}`,
          });
        }
        updated = written.data;
        changed = true;
      }
      if (changed) draft.replaceData(dataFile, updated);
    }

    // 3. Rewrite all scene/prefab `message === true` text component references.
    const tableNames = knownTableNames(draft.data, draft.kindOf);
    const docsSnapshot = draft.documents;
    for (const [docFile, doc] of docsSnapshot) {
      const refs = sceneContentRefsInDocument(
        docFile,
        doc,
        draft.documents,
        draft.registry,
        tableNames,
      );
      for (const ref of refs) {
        if (ref.target.kind !== "message" || ref.target.key !== input.from) continue;
        const targetPath =
          ref.path.at(-1) === "text" ? ref.path : [...ref.path.slice(0, -1), "text"];
        draft.set(docFile, targetPath, input.to);
      }
    }
  },
);

export const contentCommands: readonly Command[] = [
  tablePatch,
  tableRowInsert,
  tableRowMove,
  tableRowDelete,
  tableRowRename,
  i18nPatch,
  i18nKeyDelete,
  i18nKeyRename,
];
