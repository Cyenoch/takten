import { describe, expect, test } from "bun:test";
import { Schema } from "effect";

import { ProblemError, problemSchema, problemsOf, type Problem } from "./problems";

describe("problemSchema structured table diagnostics", () => {
  test("preserves table, row, rowId, and columnName losslessly across Schema decode/encode and problemsOf", () => {
    const rawProblem: Problem = {
      severity: "error",
      code: "tables",
      table: "floors",
      file: "balance/csv/floors.csv",
      line: 4,
      column: 6,
      row: 1,
      rowId: "2",
      entity: "2",
      columnName: "boss_hp",
      path: "2.boss_hp",
      message: '[table "floors", row 1, line 4:6] (boss_hp): invalid int',
    };

    const decoded = Schema.decodeUnknownSync(problemSchema)(JSON.parse(JSON.stringify(rawProblem)));
    expect(decoded).toEqual(rawProblem);

    const encoded = Schema.encodeSync(problemSchema)(decoded);
    expect(encoded).toEqual(rawProblem);

    const fromError = problemsOf(new ProblemError("tables failed", [rawProblem]));
    expect(Schema.decodeUnknownSync(Schema.Array(problemSchema))(fromError)).toEqual([rawProblem]);

    // Rejects non-integer `row` or `column` to guard schema integrity.
    expect(() =>
      Schema.decodeUnknownSync(problemSchema)({
        ...rawProblem,
        row: 1.5,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(problemSchema)({
        ...rawProblem,
        column: "boss_hp",
      }),
    ).toThrow();
  });
});
