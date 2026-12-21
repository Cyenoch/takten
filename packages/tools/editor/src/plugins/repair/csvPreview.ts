/** Lightweight RFC 4180 CSV grid preview & serializer backed by `@takten/tables/schema`. */

import { CsvParseError, escapeCsvCell, parseCsvRecords } from "@takten/tables/schema";

export interface CsvGrid {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
  /** 1-based line numbers of rows whose column count does not match the header. */
  readonly widthMismatchLines: readonly number[];
}

export type CsvPreviewResult =
  | { readonly ok: true; readonly grid: CsvGrid }
  | { readonly ok: false; readonly error: string; readonly line: number };

/** Parses RFC 4180 CSV text without requiring table schema so broken files remain editable. */
export function parseCsvPreview(text: string): CsvPreviewResult {
  let records;
  try {
    records = parseCsvRecords(text, "<preview>");
  } catch (error) {
    if (error instanceof CsvParseError) {
      const issue = error.issues[0];
      const line = issue?.line ?? 1;
      return { ok: false, error: issue?.message ?? error.message, line };
    }
    throw error;
  }

  const headerRecord = records[0];
  if (!headerRecord || headerRecord.values.every((cell) => cell === "")) {
    return { ok: false, error: "Missing header row on line 1", line: 1 };
  }

  const header = headerRecord.values;
  const rows: (readonly string[])[] = [];
  const widthMismatchLines: number[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.values.length !== header.length) widthMismatchLines.push(rec.line);
    rows.push(rec.values);
  }

  return { ok: true, grid: { header, rows, widthMismatchLines } };
}

/** Escapes one RFC 4180 CSV cell. */
export const escapeCsvPreviewCell: (value: string) => string = escapeCsvCell;

/** Serializes a {@link CsvGrid} back to LF-terminated RFC 4180 CSV text. */
export function serializeCsvPreview(grid: CsvGrid): string {
  const lines = [
    grid.header.map(escapeCsvCell).join(","),
    ...grid.rows.map((row) => row.map(escapeCsvCell).join(",")),
  ];
  return `${lines.join("\n")}\n`;
}

/** Returns a new {@link CsvGrid} with a single cell updated (padding short rows to `colIndex`). */
export function updateCsvPreviewCell(
  grid: CsvGrid,
  rowIndex: number,
  colIndex: number,
  value: string,
): CsvGrid {
  const rows = grid.rows.map((row, r) => {
    if (r !== rowIndex) return row;
    const width = Math.max(row.length, colIndex + 1, grid.header.length);
    const next = Array.from({ length: width }, (_, c) => row[c] ?? "");
    next[colIndex] = value;
    return next;
  });
  return { ...grid, rows };
}
