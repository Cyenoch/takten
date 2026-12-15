import { problemOfConstraint, type Constraint } from "./rulesModel";

/** A requirement that is not finished. A file cannot have it, so the editor keeps it until it is. */
export interface OpenRow {
  /** Its place among the rows on the screen. */
  readonly at: number;
  readonly row: Constraint;
  /** False while the file has it, finished: undo can take that back. */
  readonly isOpen: boolean;
  /** The constraints of the file, as text, with which it becomes open, and with which it no longer is. */
  readonly opens: string | null;
  readonly closes: string | null;
}

/** What a requirement of the file is being changed to while its numbers don't fit. The file keeps it as it was. */
export interface Draft {
  /** The one of the file, as text. */
  readonly of: string;
  readonly row: Constraint;
}

export interface ShownRow {
  readonly row: Constraint;
  readonly open: OpenRow | null;
  /** As the file has it, if it does. */
  readonly inFile: Constraint | null;
}

const isComplete = (row: Constraint) => problemOfConstraint(row) === null;

/** The same for the same constraints, in whatever order their keys come back from the file. */
const textOf = (rows: readonly Constraint[]): string =>
  JSON.stringify(rows, (_, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).toSorted(([a], [b]) => (a < b ? -1 : 1)))
      : value,
  );

const draftOf = (row: Constraint, drafts: readonly Draft[]): Draft | undefined => {
  const text = textOf([row]);
  return drafts.find(({ of }) => of === text);
};

/** Those whose requirement the file still has. */
export const currentDrafts = (
  inFile: readonly Constraint[],
  drafts: readonly Draft[],
): readonly Draft[] => inFile.flatMap((row) => draftOf(row, drafts) ?? []);

/** What the file has, as it is being changed, with the open rows in their places. */
export function rowsWith(
  inFile: readonly Constraint[],
  openRows: readonly OpenRow[],
  drafts: readonly Draft[] = [],
): readonly ShownRow[] {
  const rows: ShownRow[] = inFile.map((row) => ({
    row: draftOf(row, drafts)?.row ?? row,
    open: null,
    inFile: row,
  }));
  for (const open of openRows.filter(({ isOpen }) => isOpen).toSorted((a, b) => a.at - b.at)) {
    rows.splice(open.at, 0, { row: open.row, open, inFile: null });
  }
  return rows;
}

/** Changes the row at a place on the screen, adds one after the last, or removes it with null. */
export function withRow(
  inFile: readonly Constraint[],
  openRows: readonly OpenRow[],
  at: number,
  next: Constraint | null,
  drafts: readonly Draft[] = [],
): {
  readonly inFile: readonly Constraint[];
  readonly openRows: readonly OpenRow[];
  readonly drafts: readonly Draft[];
} {
  const rows = rowsWith(inFile, openRows, drafts);
  const { open = null, inFile: before = null } = rows[at] ?? {};
  const of = before && textOf([before]);
  const otherDrafts = drafts.filter((draft) => draft.of !== of);
  if (next && of !== null && problemOfConstraint(next) === "limits") {
    return { inFile, openRows, drafts: [...otherDrafts, { of, row: next }] };
  }
  const changed = rows.flatMap((one, i) => (i === at ? (next ?? []) : (one.inFile ?? one.row)));
  if (next && at >= rows.length) changed.push(next);
  const complete = changed.filter(isComplete);
  const [old, after] = [textOf(inFile), textOf(complete)];
  // What is taken out of the file for good must not come back as an open row.
  const others = openRows.filter((row) => row !== open && (row.isOpen || row.opens !== after));
  const result = (row: OpenRow | null) => ({
    inFile: complete,
    openRows: row ? [...others, row] : others,
    drafts: otherDrafts,
  });
  if (!next) return result(null);
  if (open) {
    // It stays as it is until the file has the new one.
    return result(
      isComplete(next) ? { ...open, opens: old, closes: after } : { ...open, row: next },
    );
  }
  if (isComplete(next)) return result(null);
  const isNew = at >= rows.length;
  return result({
    at,
    row: next,
    isOpen: isNew,
    opens: isNew ? null : after,
    closes: isNew ? null : old,
  });
}

/** After the file has changed, also by undo. The same list if nothing is different. */
export function followed(
  inFile: readonly Constraint[],
  openRows: readonly OpenRow[],
): readonly OpenRow[] {
  const now = textOf(inFile);
  const next = openRows.map((row) => {
    const isOpen = now === row.closes ? false : now === row.opens ? true : row.isOpen;
    return isOpen === row.isOpen ? row : { ...row, isOpen };
  });
  return next.some((row, i) => row !== openRows[i]) ? next : openRows;
}
