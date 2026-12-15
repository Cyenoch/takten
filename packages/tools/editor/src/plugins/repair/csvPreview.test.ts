import { describe, expect, test } from "bun:test";

import { parseCsvPreview, serializeCsvPreview, updateCsvPreviewCell } from "./csvPreview";

describe("repair csvPreview", () => {
  test("parses quoted cells, commas, and embedded newlines and round-trips edits", () => {
    const csv = 'id,name,note\nsword,"Iron, ""Fine"" Blade","line 1\nline 2"\n';
    const parsed = parseCsvPreview(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.grid.header).toEqual(["id", "name", "note"]);
    expect(parsed.grid.rows).toEqual([["sword", 'Iron, "Fine" Blade', "line 1\nline 2"]]);
    expect(parsed.grid.widthMismatchLines).toEqual([]);

    const edited = updateCsvPreviewCell(parsed.grid, 0, 1, "Steel, Blade");
    const serialized = serializeCsvPreview(edited);
    expect(serialized).toBe('id,name,note\nsword,"Steel, Blade","line 1\nline 2"\n');
  });

  test("records row width mismatch lines while keeping the grid editable", () => {
    const csv = "id,hp,speed\nslime,10\nboss,200,3.5,extra\n";
    const parsed = parseCsvPreview(csv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.grid.widthMismatchLines).toEqual([2, 3]);
    const padded = updateCsvPreviewCell(parsed.grid, 0, 2, "1.2");
    expect(padded.rows[0]).toEqual(["slime", "10", "1.2"]);
  });

  test("returns line-accurate error on unclosed quote so UI can fall back to raw text", () => {
    const parsed = parseCsvPreview('id,name\nsword,"unclosed\n');
    expect(parsed.ok).toBe(false);
    if (parsed.ok) return;
    expect(parsed.line).toBe(2);
    expect(parsed.error).toContain("Unclosed quote");
  });
});
