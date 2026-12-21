import { describe, expect, test } from "bun:test";

import {
  CsvParseError,
  getCsvRowCellPositions,
  parseCsvTable,
  parseListCell,
  serializeCsvTable,
  serializeListCell,
} from "./csv";

describe("RFC 4180 CSV parser and serializer", () => {
  test("parses BOM, CRLF, quoted fields with commas/quotes/newlines, and round-trips losslessly", () => {
    const csv =
      '\uFEFFid,name,note\r\n"pepper-mill","Pepper, ""Hot""","line1\nline2"\r\nfork,Fork,\r\n';
    const rows = parseCsvTable(csv, "tables/weapons.csv", ["id", "name", "note"]);
    expect(rows).toEqual([
      { line: 2, cells: { id: "pepper-mill", name: 'Pepper, "Hot"', note: "line1\nline2" } },
      { line: 4, cells: { id: "fork", name: "Fork", note: "" } },
    ]);

    const serialized = serializeCsvTable(
      ["id", "name", "note"],
      rows.map((r) => r.cells),
    );
    expect(serialized).toBe(
      'id,name,note\npepper-mill,"Pepper, ""Hot""","line1\nline2"\nfork,Fork,\n',
    );
    // Second round-trip is byte-for-byte identical.
    const reparsed = parseCsvTable(serialized, "tables/weapons.csv", ["id", "name", "note"]);
    expect(
      serializeCsvTable(
        ["id", "name", "note"],
        reparsed.map((r) => r.cells),
      ),
    ).toBe(serialized);
  });

  test("preserves CR and CRLF byte-for-byte inside quoted fields while tracking line numbers", () => {
    const csv = 'id,text\r\nrow1,"line\\r\\nbreak"\r\nrow2,"a\r\nb\rc\nd"\r\nrow3,plain\r\n';
    const rows = parseCsvTable(csv, "tables/notes.csv", ["id", "text"]);
    expect(rows).toEqual([
      { line: 2, cells: { id: "row1", text: "line\\r\\nbreak" } },
      { line: 3, cells: { id: "row2", text: "a\r\nb\rc\nd" } },
      { line: 7, cells: { id: "row3", text: "plain" } },
    ]);

    const serialized = serializeCsvTable(
      ["id", "text"],
      rows.map((r) => r.cells),
    );
    expect(serialized).toBe('id,text\nrow1,line\\r\\nbreak\nrow2,"a\r\nb\rc\nd"\nrow3,plain\n');
    const reparsed = parseCsvTable(serialized, "tables/notes.csv", ["id", "text"]);
    expect(reparsed[1]?.cells.text).toBe("a\r\nb\rc\nd");
    expect(reparsed[2]?.line).toBe(7);
  });

  test("accepts header-only empty table and serializes header with single trailing newline", () => {
    const rows = parseCsvTable("id,damage,note\n", "tables/weapons.csv", ["id", "damage", "note"]);
    expect(rows).toEqual([]);
    expect(serializeCsvTable(["id", "damage", "note"], [])).toBe("id,damage,note\n");
  });

  test("rejects empty file without header at line 1", () => {
    expect(() => parseCsvTable("", "tables/empty.csv", ["id"])).toThrow(CsvParseError);
    try {
      parseCsvTable("\uFEFF\r\n", "tables/empty.csv", ["id"]);
    } catch (error) {
      expect(error).toBeInstanceOf(CsvParseError);
      expect((error as CsvParseError).issues[0]?.line).toBe(1);
    }
  });

  test("rejects duplicate, unknown, and missing header columns before cell decoding", () => {
    try {
      parseCsvTable("id,id,extra\na,b,c\n", "tables/weapons.csv", ["id", "damage"]);
      throw new Error("expected CsvParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(CsvParseError);
      const messages = (error as CsvParseError).issues.map((i) => i.message).join(" | ");
      expect(messages).toContain("id");
      expect(messages).toContain("extra");
      expect(messages).toContain("damage");
    }
  });

  test("rejects row width mismatch with exact line number", () => {
    try {
      parseCsvTable("id,damage\nfork,10\nspoon,20,extra\n", "tables/weapons.csv", ["id", "damage"]);
      throw new Error("expected CsvParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(CsvParseError);
      const issue = (error as CsvParseError).issues[0];
      expect(issue?.line).toBe(3);
      expect(issue?.message).toContain("3");
      expect(issue?.message).toContain("2");
    }
  });

  test("rejects unclosed quote or trailing garbage after closing quote", () => {
    expect(() => parseCsvTable('id,name\nfork,"unclosed\n', "t.csv", ["id", "name"])).toThrow(
      CsvParseError,
    );
    expect(() => parseCsvTable('id,name\nfork,"a"b\n', "t.csv", ["id", "name"])).toThrow(
      CsvParseError,
    );
  });

  test("tracks exact 1-based physical line and columnOffset across CRLF multi-line quoted cells with escaped quotes", () => {
    const csv = [
      "id,note,hp",
      'slime,"he said ""hi""\r\nand ""bye""\r\nnow",40',
      "bat,fast,15",
    ].join("\r\n");

    const rows = parseCsvTable(`${csv}\r\n`, "custom_dir/enemies.csv", ["id", "note", "hp"]);
    expect(rows).toEqual([
      { line: 2, cells: { id: "slime", note: 'he said "hi"\r\nand "bye"\r\nnow', hp: "40" } },
      { line: 5, cells: { id: "bat", note: "fast", hp: "15" } },
    ]);

    // On row 0 ("slime"), `id` starts at 2:1, `note` starts at 2:7, and `hp` ("40") sits on physical line 4 col 6 (after `now",`).
    expect(getCsvRowCellPositions(rows[0]!)).toEqual({
      id: { line: 2, columnOffset: 1 },
      note: { line: 2, columnOffset: 7 },
      hp: { line: 4, columnOffset: 6 },
    });

    // On row 1 ("bat"), physical line is 5 (`id` at col 1, `note` at col 5, `hp` at col 10).
    expect(getCsvRowCellPositions(rows[1]!)).toEqual({
      id: { line: 5, columnOffset: 1 },
      note: { line: 5, columnOffset: 5 },
      hp: { line: 5, columnOffset: 10 },
    });

    // Syntax error after a CRLF multi-line cell with `""` reports exact physical line and 1-based character column.
    const badAfterMultiline =
      'id,note,hp\r\nslime,"quote ""1""\r\nquote ""2""",40\r\nbat,"broken"tail,15\r\n';
    try {
      parseCsvTable(badAfterMultiline, "custom_dir/enemies.csv", ["id", "note", "hp"]);
      throw new Error("expected CsvParseError");
    } catch (error) {
      expect(error).toBeInstanceOf(CsvParseError);
      const err = error as CsvParseError;
      expect(err.file).toBe("custom_dir/enemies.csv");
      expect(err.issues).toEqual([
        {
          line: 4,
          columnOffset: 13,
          start: 61,
          length: 1,
          row: 1,
          message: 'Illegal character "t" after closing quote',
        },
      ]);
    }

    // R2 #4: Multiline invalid header preserves exact physical line (>1) and columnOffset for subsequent columns,
    // and header syntax errors omit `row` while data-row width/syntax errors carry 0-based `row`.
    const multilineHeader = '"multi\r\nheader",id,id,extra_col\r\nx,1,2,3\r\n';
    try {
      parseCsvTable(multilineHeader, "custom_dir/header.csv", ["id"]);
      throw new Error("expected CsvParseError on multiline header");
    } catch (error) {
      expect(error).toBeInstanceOf(CsvParseError);
      const issues = (error as CsvParseError).issues;
      expect(issues).toEqual([
        {
          line: 1,
          column: "multi\r\nheader",
          columnOffset: 1,
          message: 'Unknown column "multi\r\nheader"',
        },
        {
          line: 2,
          column: "id",
          columnOffset: 12,
          message: 'Duplicate column name "id"',
        },
        {
          line: 2,
          column: "extra_col",
          columnOffset: 15,
          message: 'Unknown column "extra_col"',
        },
      ]);
      for (const issue of issues) {
        expect("row" in issue).toBe(false);
      }
    }

    // Data-row width mismatch on second data row (`row: 1`) carries exact `row: 1`, `line: 3`, and `columnOffset: 8`.
    try {
      parseCsvTable("id,hp\r\na,10\r\nb,20,99\r\n", "custom_dir/enemies.csv", ["id", "hp"]);
      throw new Error("expected CsvParseError on width mismatch");
    } catch (error) {
      expect((error as CsvParseError).issues).toEqual([
        {
          line: 3,
          columnOffset: 6,
          row: 1,
          message: "Row has 3 cells, header has 2 columns",
        },
      ]);
    }
  });
});

describe("pipe-delimited list cell codec", () => {
  test("round-trips empty list and items containing | and \\ losslessly", () => {
    expect(parseListCell("")).toEqual([]);
    expect(serializeListCell([])).toBe("");

    const items = ["plain", "a|b", "c\\d", "both\\|here", "\\\\||\\"];
    const encoded = serializeListCell(items);
    expect(encoded).toBe("plain|a\\|b|c\\\\d|both\\\\\\|here|\\\\\\\\\\|\\|\\\\");
    expect(parseListCell(encoded)).toEqual(items);
  });

  test("rejects dangling backslash, unknown escape, and empty segments", () => {
    expect(() => parseListCell("a\\")).toThrow();
    expect(() => parseListCell("a\\x")).toThrow();
    expect(() => parseListCell("a||b")).toThrow();
    expect(() => parseListCell("|a")).toThrow();
    expect(() => parseListCell("a|")).toThrow();
    expect(() => serializeListCell(["ok", ""])).toThrow();
  });
});
