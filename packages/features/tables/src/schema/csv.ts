export interface CsvIssue {
  readonly line: number;
  readonly column?: string;
  /** 1-based physical character column on `line`. */
  readonly columnOffset?: number;
  /** 0-based data row index when the issue occurs on a non-header data record. */
  readonly row?: number;
  readonly message: string;
}

export class CsvParseError extends Error {
  constructor(
    readonly file: string,
    readonly issues: readonly CsvIssue[],
  ) {
    const detail = issues
      .map(
        (i) =>
          `${file}:${i.line}${i.columnOffset !== undefined ? `:${i.columnOffset}` : ""}${i.column ? ` (${i.column})` : ""}: ${i.message}`,
      )
      .join("\n");
    super(detail);
    this.name = "CsvParseError";
  }
}

export interface CsvCellPosition {
  readonly line: number;
  readonly columnOffset: number;
}

export interface CsvRowRecord {
  readonly line: number;
  readonly cells: Readonly<Record<string, string>>;
}

const cellPositionsByRecord = new WeakMap<
  CsvRowRecord,
  Readonly<Record<string, CsvCellPosition>>
>();

export function getCsvRowCellPositions(
  record: CsvRowRecord,
): Readonly<Record<string, CsvCellPosition>> | undefined {
  return cellPositionsByRecord.get(record);
}

interface RawCsvRecord {
  readonly line: number;
  readonly values: readonly string[];
  readonly positions: readonly CsvCellPosition[];
}

function parseRawRecords(text: string, file: string): RawCsvRecord[] {
  const input = text.startsWith("\uFEFF") ? text.slice(1) : text;
  if (input === "" || input === "\n" || input === "\r\n" || input === "\r") {
    throw new CsvParseError(file, [{ line: 1, columnOffset: 1, message: "Missing header row" }]);
  }

  const records: RawCsvRecord[] = [];
  const len = input.length;
  let pos = 0;
  let line = 1;
  let col = 1;

  while (pos < len) {
    const recordLine = line;
    const values: string[] = [];
    const positions: CsvCellPosition[] = [];

    for (;;) {
      const cellStartLine = line;
      const cellStartCol = col;
      if (pos < len && input[pos] === '"') {
        pos++;
        col++;
        let field = "";
        let closed = false;
        while (pos < len) {
          const ch = input[pos]!;
          if (ch === '"') {
            if (pos + 1 < len && input[pos + 1] === '"') {
              field += '"';
              pos += 2;
              col += 2;
              continue;
            }
            pos++;
            col++;
            closed = true;
            break;
          }
          // Preserve exact CR / CRLF / LF bytes inside quoted fields while tracking line and column numbers.
          if (ch === "\r") {
            if (pos + 1 < len && input[pos + 1] === "\n") {
              field += "\r\n";
              pos += 2;
            } else {
              field += "\r";
              pos++;
            }
            line++;
            col = 1;
            continue;
          }
          if (ch === "\n") {
            field += "\n";
            pos++;
            line++;
            col = 1;
            continue;
          }
          field += ch;
          pos++;
          col++;
        }
        if (!closed) {
          throw new CsvParseError(file, [
            {
              line: cellStartLine,
              columnOffset: cellStartCol,
              ...(records.length > 0 && { row: records.length - 1 }),
              message: "Unclosed quote",
            },
          ]);
        }
        if (pos < len && input[pos] !== "," && input[pos] !== "\n" && input[pos] !== "\r") {
          throw new CsvParseError(file, [
            {
              line,
              columnOffset: col,
              ...(records.length > 0 && { row: records.length - 1 }),
              message: `Illegal character "${input[pos]}" after closing quote`,
            },
          ]);
        }
        values.push(field);
        positions.push({ line: cellStartLine, columnOffset: cellStartCol });
      } else {
        const start = pos;
        while (pos < len && input[pos] !== "," && input[pos] !== "\n" && input[pos] !== "\r") {
          if (input[pos] === '"') {
            throw new CsvParseError(file, [
              {
                line,
                columnOffset: col,
                ...(records.length > 0 && { row: records.length - 1 }),
                message: "Double quote inside unquoted cell",
              },
            ]);
          }
          pos++;
          col++;
        }
        values.push(input.slice(start, pos));
        positions.push({ line: cellStartLine, columnOffset: cellStartCol });
      }

      if (pos < len && input[pos] === ",") {
        pos++;
        col++;
        continue;
      }
      if (pos < len && input[pos] === "\r") {
        pos += pos + 1 < len && input[pos + 1] === "\n" ? 2 : 1;
        line++;
        col = 1;
      } else if (pos < len && input[pos] === "\n") {
        pos++;
        line++;
        col = 1;
      }
      break;
    }

    records.push({ line: recordLine, values, positions });
    if (pos === len) break;
  }

  return records;
}

/**
 * Parses an RFC 4180 CSV table and runs structural validation (header completeness,
 * duplicate/unknown columns, row width) before any cell-level Effect Schema decoding.
 */
export function parseCsvTable(
  text: string,
  file: string,
  expectedColumns: readonly string[],
): readonly CsvRowRecord[] {
  const records = parseRawRecords(text, file);
  const headerRecord = records[0];
  if (!headerRecord || headerRecord.values.every((v) => v === "")) {
    throw new CsvParseError(file, [{ line: 1, columnOffset: 1, message: "Missing header row" }]);
  }

  const header = headerRecord.values;
  const issues: CsvIssue[] = [];
  const expectedSet = new Set(expectedColumns);
  const seen = new Set<string>();

  for (let hIdx = 0; hIdx < header.length; hIdx++) {
    const name = header[hIdx]!;
    const hPos = headerRecord.positions[hIdx];
    const hLine = hPos?.line ?? headerRecord.line;
    const colOffset = hPos?.columnOffset ?? 1;
    if (name === "") {
      issues.push({ line: hLine, columnOffset: colOffset, message: "Empty column name in header" });
      continue;
    }
    if (seen.has(name)) {
      issues.push({
        line: hLine,
        column: name,
        columnOffset: colOffset,
        message: `Duplicate column name "${name}"`,
      });
    } else {
      seen.add(name);
    }
    if (!expectedSet.has(name)) {
      issues.push({
        line: hLine,
        column: name,
        columnOffset: colOffset,
        message: `Unknown column "${name}"`,
      });
    }
  }

  for (const required of expectedColumns) {
    if (!seen.has(required)) {
      issues.push({
        line: headerRecord.line,
        column: required,
        columnOffset: 1,
        message: `Missing required column "${required}"`,
      });
    }
  }

  for (let i = 1; i < records.length; i++) {
    const rec = records[i]!;
    if (rec.values.length !== header.length) {
      const overflowPos =
        rec.values.length > header.length
          ? rec.positions[header.length]
          : rec.positions[rec.positions.length - 1];
      issues.push({
        line: overflowPos?.line ?? rec.line,
        columnOffset: overflowPos?.columnOffset ?? 1,
        row: i - 1,
        message: `Row has ${rec.values.length} cells, header has ${header.length} columns`,
      });
    }
  }

  if (issues.length > 0) {
    throw new CsvParseError(file, issues);
  }

  const out: CsvRowRecord[] = [];
  for (let i = 1; i < records.length; i++) {
    const rec = records[i]!;
    const cells: Record<string, string> = Object.create(null);
    const cellPositions: Record<string, CsvCellPosition> = Object.create(null);
    for (let c = 0; c < header.length; c++) {
      const colName = header[c]!;
      cells[colName] = rec.values[c]!;
      cellPositions[colName] = rec.positions[c]!;
    }
    const record: CsvRowRecord = Object.freeze({ line: rec.line, cells: Object.freeze(cells) });
    cellPositionsByRecord.set(record, Object.freeze(cellPositions));
    out.push(record);
  }
  return out;
}

export function escapeCsvCell(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n") || value.includes("\r")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}

export function serializeCsvTable(
  columns: readonly string[],
  rows: readonly Readonly<Record<string, string>>[],
): string {
  const lines: string[] = [columns.map(escapeCsvCell).join(",")];
  for (const row of rows) {
    lines.push(
      columns.map((col) => escapeCsvCell(Object.hasOwn(row, col) ? row[col]! : "")).join(","),
    );
  }
  return `${lines.join("\n")}\n`;
}

export function serializeListCell(items: readonly string[]): string {
  if (items.length === 0) return "";
  const encoded: string[] = [];
  for (const item of items) {
    if (item === "") {
      throw new Error("Encoded list item cannot be empty string");
    }
    encoded.push(item.replace(/\\/g, "\\\\").replace(/\|/g, "\\|"));
  }
  return encoded.join("|");
}

export function parseListCell(text: string): readonly string[] {
  if (text === "") return [];
  const items: string[] = [];
  let current = "";
  let i = 0;

  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      if (i + 1 >= text.length) {
        throw new Error("Trailing unescaped backslash in list cell");
      }
      const next = text[i + 1]!;
      if (next !== "\\" && next !== "|") {
        throw new Error(`Invalid escape "\\${next}" in list cell; only \\\\ and \\| are supported`);
      }
      current += next;
      i += 2;
      continue;
    }
    if (ch === "|") {
      if (current === "") {
        throw new Error("List cell contains empty item");
      }
      items.push(current);
      current = "";
      i++;
      continue;
    }
    current += ch;
    i++;
  }

  if (current === "") {
    throw new Error("List cell contains empty item");
  }
  items.push(current);
  return items;
}
