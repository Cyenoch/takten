/** Lightweight RFC 4180 CSV parser & serializer for standalone DataRepairView grid preview. */

export interface CsvGrid {
  readonly header: readonly string[];
  readonly rows: readonly (readonly string[])[];
  /** 1-based line numbers of rows whose column count does not match the header. */
  readonly widthMismatchLines: readonly number[];
}

export type CsvPreviewResult =
  | { readonly ok: true; readonly grid: CsvGrid }
  | { readonly ok: false; readonly error: string; readonly line: number };

interface RawRow {
  readonly line: number;
  readonly cells: readonly string[];
}

/** Parses RFC 4180 CSV text without requiring table schema so broken files remain editable. */
export function parseCsvPreview(text: string): CsvPreviewResult {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (input === "" || input === "\n" || input === "\r\n" || input === "\r") {
    return { ok: false, error: "CSV is empty; missing header row", line: 1 };
  }

  const records: RawRow[] = [];
  const len = input.length;
  let pos = 0;
  let line = 1;

  while (pos < len) {
    const recordLine = line;
    const cells: string[] = [];

    for (;;) {
      if (pos < len && input[pos] === '"') {
        pos++;
        let field = "";
        let closed = false;
        while (pos < len) {
          const ch = input[pos]!;
          if (ch === '"') {
            if (pos + 1 < len && input[pos + 1] === '"') {
              field += '"';
              pos += 2;
              continue;
            }
            pos++;
            closed = true;
            break;
          }
          if (ch === "\r") {
            if (pos + 1 < len && input[pos + 1] === "\n") {
              field += "\r\n";
              pos += 2;
            } else {
              field += "\r";
              pos++;
            }
            line++;
            continue;
          }
          if (ch === "\n") {
            field += "\n";
            pos++;
            line++;
            continue;
          }
          field += ch;
          pos++;
        }
        if (!closed) {
          return { ok: false, error: `Unclosed quote on line ${recordLine}`, line: recordLine };
        }
        if (pos < len && input[pos] !== "," && input[pos] !== "\n" && input[pos] !== "\r") {
          return {
            ok: false,
            error: `Unexpected character "${input[pos]}" after closing quote on line ${line}`,
            line,
          };
        }
        cells.push(field);
      } else {
        const start = pos;
        while (pos < len && input[pos] !== "," && input[pos] !== "\n" && input[pos] !== "\r") {
          if (input[pos] === '"') {
            return { ok: false, error: `Unescaped quote in unquoted cell on line ${line}`, line };
          }
          pos++;
        }
        cells.push(input.slice(start, pos));
      }

      if (pos < len && input[pos] === ",") {
        pos++;
        continue;
      }
      if (pos < len && input[pos] === "\r") {
        pos += pos + 1 < len && input[pos + 1] === "\n" ? 2 : 1;
        line++;
      } else if (pos < len && input[pos] === "\n") {
        pos++;
        line++;
      }
      break;
    }

    records.push({ line: recordLine, cells });
  }

  const headerRecord = records[0];
  if (!headerRecord || headerRecord.cells.every((cell) => cell === "")) {
    return { ok: false, error: "Missing header row on line 1", line: 1 };
  }

  const header = headerRecord.cells;
  const rows: (readonly string[])[] = [];
  const widthMismatchLines: number[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.cells.length !== header.length) widthMismatchLines.push(rec.line);
    rows.push(rec.cells);
  }

  return { ok: true, grid: { header, rows, widthMismatchLines } };
}

/** Escapes one RFC 4180 CSV cell. */
export function escapeCsvPreviewCell(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n") || value.includes("\r")) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

/** Serializes a {@link CsvGrid} back to LF-terminated RFC 4180 CSV text. */
export function serializeCsvPreview(grid: CsvGrid): string {
  const lines = [
    grid.header.map(escapeCsvPreviewCell).join(","),
    ...grid.rows.map((row) => row.map(escapeCsvPreviewCell).join(",")),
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
