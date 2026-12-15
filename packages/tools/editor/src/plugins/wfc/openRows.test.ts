import { expect, test } from "bun:test";

import { followed, rowsWith, withRow, type Draft, type OpenRow } from "./openRows";
import type { Constraint } from "./rulesModel";

/** A file and its open rows, with undo as the session has it. */
function editing(
  start: readonly Constraint[],
  /** What the file has after a write. */
  written: (rows: readonly Constraint[]) => readonly Constraint[] = (rows) => rows,
) {
  let inFile = start;
  let openRows: readonly OpenRow[] = [];
  let drafts: readonly Draft[] = [];
  const undone: (readonly Constraint[])[] = [];
  const goTo = (next: readonly Constraint[]) => {
    inFile = next;
    openRows = followed(inFile, openRows);
  };
  return {
    set(at: number, next: Constraint | null) {
      const changed = withRow(inFile, openRows, at, next, drafts);
      ({ openRows, drafts } = changed);
      if (JSON.stringify(changed.inFile) === JSON.stringify(inFile)) return;
      undone.push(inFile);
      goTo(written(changed.inFile));
    },
    undo: () => goTo(undone.pop() ?? inFile),
    goTo,
    file: () => inFile,
    shown: () => rowsWith(inFile, openRows, drafts).map(({ row }) => row),
  };
}

const ways: Constraint = { name: "ways", path: ["floor"] };

test("a requirement without tiles stays on the screen, whatever else changes, and never gets into the file", () => {
  const edit = editing([ways]);
  edit.set(1, { count: [] });
  edit.set(1, { count: [], max: 2 });
  expect(edit.file()).toEqual([ways]);
  expect(edit.shown()).toEqual([ways, { count: [], max: 2 }]);

  const renamed: Constraint = { name: "ways", path: ["ground"] };
  edit.goTo([renamed]);
  expect(edit.shown()).toEqual([renamed, { count: [], max: 2 }]);

  edit.set(1, { count: ["door"], max: 2 });
  expect(edit.file()).toEqual([renamed, { count: ["door"], max: 2 }]);
  expect(edit.shown()).toEqual([...edit.file()]);
  edit.undo();
  expect(edit.file()).toEqual([renamed]);
  expect(edit.shown()).toEqual([renamed, { count: [], max: 2 }]);
});

test("while the least is above the most, the file keeps the requirement as it was", () => {
  const doors: Constraint = { count: ["door"], max: 2 };
  const wrong: Constraint = { count: ["door"], min: 5, max: 2 };
  const edit = editing([doors, ways]);
  edit.set(0, wrong);
  expect(edit.file()).toEqual([doors, ways]);
  expect(edit.shown()).toEqual([wrong, ways]);
  // Nor does it get into the file with a change to another one.
  edit.set(1, { ...ways, name: "all ways" });
  expect(edit.file()).toEqual([doors, { ...ways, name: "all ways" }]);
  expect(edit.shown()[0]).toEqual(wrong);
  edit.set(1, ways);
  edit.set(0, { count: ["door"], min: 5, max: 8 });
  expect(edit.file()).toEqual([{ count: ["door"], min: 5, max: 8 }, ways]);
  expect(edit.shown()).toEqual([...edit.file()]);
});

test("a requirement that loses its last tile is there once, also after undo, and can be removed", () => {
  const doors: Constraint = { count: ["door"], max: 2 };
  const edit = editing([doors, ways]);
  edit.set(0, { count: [], max: 2 });
  expect(edit.file()).toEqual([ways]);
  expect(edit.shown()).toEqual([{ count: [], max: 2 }, ways]);
  edit.undo();
  expect(edit.shown()).toEqual([doors, ways]);

  edit.set(0, { count: [], max: 2 });
  edit.set(0, { count: ["wall"], max: 2 });
  edit.set(0, null);
  expect(edit.shown()).toEqual([ways]);
});

test("a requirement that gets its tiles leaves no row behind, also when the file has its keys in another order", () => {
  const reversed = (rows: readonly Constraint[]) =>
    rows.map((row) => Object.fromEntries(Object.entries(row).toReversed()) as Constraint);
  const edit = editing([ways], reversed);
  edit.set(1, { count: [] });
  edit.set(1, { count: [], min: 1, max: 1 });
  edit.set(1, { count: ["pillar"], min: 1, max: 1 });
  expect(edit.shown()).toEqual([...edit.file()]);
  edit.set(2, { count: [] });
  edit.set(2, { count: ["water"] });
  expect(edit.shown()).toEqual([...edit.file()]);
  expect(edit.file()).toHaveLength(3);
});
