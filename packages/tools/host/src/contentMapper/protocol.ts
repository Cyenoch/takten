import { Predicate, Schema } from "effect";

import {
  BUILTIN_CONSTANT_UNIT_TYPES,
  compareKeys,
  TS_IDENTIFIER,
  tsTypeOfParamKind,
  type IcuParamKind,
  type StaticConstantsSchema,
  type StaticTableMode,
  type StaticTableSchema,
  type TableColumnSchema,
} from "./staticTableSchema";

export {
  MAX_STATIC_MODULES,
  MAX_STATIC_RESOLUTION_DEPTH,
  MAX_STATIC_RESOLUTION_STEPS,
  parseStaticTableSchemas,
  type IcuParamKind,
  type ParseStaticTableSchemasOptions,
  type StaticConstantEntryRule,
  type StaticConstantsSchema,
  type StaticModuleResolution,
  type StaticTableMode,
  type StaticTableSchema,
  type TableColumnSchema,
} from "./staticTableSchema";

/** Content extensions handled by the single-process engine Content Mapper. */
export const CONTENT_MAPPER_EXTENSIONS = [".csv", ".messages", ".scene", ".prefab"] as const;

export type ContentMapperExtension = (typeof CONTENT_MAPPER_EXTENSIONS)[number];

/** Diagnostic source tag reported to TS 7.1.1-rc (`initialize.diagnosticSource`). */
export const CONTENT_MAPPER_DIAGNOSTIC_SOURCE = "engine-content";

/** SpanMapKind values defined by `typescript/schemas/contentmapper.schema.json`. */
export const SPAN_MAP_KIND = {
  verbatim: 0,
  atom: 1,
  alias: 2,
} as const;

/** `[virtualStart, virtualLength, originalStart, originalLength, kind]` in UTF-16 code units. */
export type SpanMapSegment = readonly [number, number, number, number, number];

export interface MapperDiagnostic {
  readonly start: number;
  readonly length: number;
  readonly code: number;
  readonly messageText: string;
}

export interface InitializeParams {
  readonly locale?: string | undefined;
  readonly positionEncodings: readonly ("utf-8" | "utf-16")[];
}

export interface InitializeResult {
  readonly positionEncoding: "utf-16";
  readonly diagnosticSource: string;
}

export interface OpenProjectParams {
  readonly configFileName: string;
  readonly projectHandle: string;
  readonly options?: unknown;
  readonly compilerOptions?: unknown;
}

export interface OpenProjectResult {
  readonly configIdentity: string;
  readonly watchedFiles: readonly string[];
}

export interface CloseProjectParams {
  readonly projectHandle: string;
}

export interface TransformParams {
  readonly fileName: string;
  readonly content: string;
  readonly projectHandle: string;
}

export interface TransformResult {
  readonly text: string;
  readonly extension: ".ts";
  readonly mappings?: readonly SpanMapSegment[] | undefined;
  readonly diagnostics?: readonly MapperDiagnostic[] | undefined;
}

export interface TransformContentOptions {
  readonly tableSchema?: StaticTableSchema | undefined;
}

export const InitializeParamsSchema = Schema.Struct({
  locale: Schema.optionalKey(Schema.String),
  positionEncodings: Schema.Array(Schema.Literals(["utf-8", "utf-16"])),
});

export const OpenProjectParamsSchema = Schema.Struct({
  configFileName: Schema.String,
  projectHandle: Schema.String,
  options: Schema.optionalKey(Schema.Unknown),
  compilerOptions: Schema.optionalKey(Schema.Unknown),
});

export const CloseProjectParamsSchema = Schema.Struct({
  projectHandle: Schema.String,
});

export const TransformParamsSchema = Schema.Struct({
  fileName: Schema.String,
  content: Schema.String,
  projectHandle: Schema.String,
});

export const JsonRpcRequestSchema = Schema.Struct({
  jsonrpc: Schema.optionalKey(Schema.String),
  id: Schema.optionalKey(Schema.Union([Schema.Int, Schema.String])),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});

export const MAPPER_DIAGNOSTIC_CODES = {
  parseError: 1001,
  missingIdColumn: 1002,
  duplicateKey: 1003,
  invalidShape: 1004,
  unsupportedExtension: 1005,
} as const;

function formatPropertyKey(key: string): { readonly text: string; readonly quoted: boolean } {
  if (TS_IDENTIFIER.test(key)) {
    return { text: key, quoted: false };
  }
  return { text: JSON.stringify(key), quoted: true };
}

/**
 * Only marks a mapping `verbatim` when the original source slice and virtual TS slice match
 * character-for-character; any escaping, quoting, or spelling difference maps as `atom`.
 */
function spanKindFor(sourceSlice: string, virtualSlice: string): number {
  return sourceSlice === virtualSlice ? SPAN_MAP_KIND.verbatim : SPAN_MAP_KIND.atom;
}

interface CsvCell {
  readonly value: string;
  readonly start: number;
  readonly length: number;
  readonly quoted: boolean;
}

interface CsvParseOutput {
  readonly rows: readonly (readonly CsvCell[])[];
  readonly error?: MapperDiagnostic | undefined;
}

/**
 * RFC-4180 CSV parser preserving exact UTF-16 code unit spans and significant whitespace in
 * unquoted fields so `SpanMapSegment` jumps accurately to row `id` cells even when rows contain
 * quoted commas, escaped `""`, leading/trailing spaces, or CRLF.
 */
export function parseCsvWithSpans(content: string): CsvParseOutput {
  const rows: CsvCell[][] = [];
  let row: CsvCell[] = [];
  let i = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = content.length;

  while (i < len) {
    const ch = content[i]!;
    if (ch === "\r" || ch === "\n") {
      if (row.length > 0) {
        rows.push(row);
        row = [];
      }
      if (ch === "\r" && content[i + 1] === "\n") i += 2;
      else i += 1;
      continue;
    }

    if (ch === '"') {
      const start = i;
      i += 1;
      let value = "";
      let closed = false;
      while (i < len) {
        const cur = content[i]!;
        if (cur === '"') {
          if (content[i + 1] === '"') {
            value += '"';
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += cur;
        i += 1;
      }
      if (!closed) {
        return {
          rows,
          error: {
            start,
            length: Math.max(1, len - start),
            code: MAPPER_DIAGNOSTIC_CODES.parseError,
            messageText: "Unterminated quoted CSV field",
          },
        };
      }
      const end = i;
      row.push({ value, start, length: end - start, quoted: true });
      while (i < len && (content[i] === " " || content[i] === "\t")) i += 1;
      if (i < len) {
        if (content[i] === ",") {
          i += 1;
          if (i === len || content[i] === "\r" || content[i] === "\n") {
            row.push({ value: "", start: i, length: 0, quoted: false });
          }
        } else if (content[i] !== "\r" && content[i] !== "\n") {
          return {
            rows,
            error: {
              start: i,
              length: 1,
              code: MAPPER_DIAGNOSTIC_CODES.parseError,
              messageText: `Unexpected character "${content[i]}" after quoted CSV field`,
            },
          };
        }
      }
      continue;
    }

    // RFC-4180 §2 rule 4: spaces in unquoted fields are significant and MUST NOT be trimmed.
    const start = i;
    while (i < len && content[i] !== "," && content[i] !== "\r" && content[i] !== "\n") {
      i += 1;
    }
    const raw = content.slice(start, i);
    row.push({
      value: raw,
      start,
      length: raw.length,
      quoted: false,
    });
    if (i < len && content[i] === ",") {
      i += 1;
      if (i === len || content[i] === "\r" || content[i] === "\n") {
        row.push({ value: "", start: i, length: 0, quoted: false });
      }
    }
  }
  if (row.length > 0) {
    rows.push(row);
  }
  return { rows };
}

export interface JsonKeySpan {
  readonly start: number;
  readonly length: number;
  readonly valueStart?: number | undefined;
  readonly valueLength?: number | undefined;
}

export interface DuplicateJsonKey {
  readonly key: string;
  readonly start: number;
  readonly length: number;
}

export interface JsonObjectKeyScanResult {
  readonly spans: ReadonlyMap<string, JsonKeySpan>;
  readonly duplicates: readonly DuplicateJsonKey[];
}

/**
 * Lightweight JSON scanner locating exact UTF-16 spans of object keys at depth 1 (e.g. `.messages`)
 * or inside a named top-level object property (e.g. `"entities"` in `.scene` / `.prefab`).
 *
 * Follows `JSON.parse` last-write-wins semantics so spans always point to the effective definition,
 * while collecting every duplicate key occurrence for diagnostics.
 */
export function scanJsonObjectKeysDetailed(
  content: string,
  nestedObjectKey?: string,
): JsonObjectKeyScanResult {
  let spans = new Map<string, JsonKeySpan>();
  const duplicates: DuplicateJsonKey[] = [];
  const len = content.length;
  let i = content.charCodeAt(0) === 0xfeff ? 1 : 0;

  const skipWs = () => {
    while (
      i < len &&
      (content[i] === " " || content[i] === "\t" || content[i] === "\r" || content[i] === "\n")
    ) {
      i += 1;
    }
  };

  const readStringToken = (): {
    readonly value: string;
    readonly start: number;
    readonly length: number;
  } | null => {
    skipWs();
    if (i >= len || content[i] !== '"') return null;
    const start = i;
    i += 1;
    while (i < len) {
      const ch = content[i]!;
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === '"') {
        i += 1;
        const raw = content.slice(start, i);
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (typeof parsed === "string") {
            return { value: parsed, start, length: i - start };
          }
        } catch {
          return null;
        }
        return null;
      }
      i += 1;
    }
    return null;
  };

  const skipValue = (): { readonly start: number; readonly length: number } | null => {
    skipWs();
    if (i >= len) return null;
    const start = i;
    const ch = content[i]!;
    if (ch === '"') {
      const tok = readStringToken();
      return tok === null ? null : { start: tok.start, length: tok.length };
    }
    if (ch === "{" || ch === "[") {
      const open = ch;
      const close = open === "{" ? "}" : "]";
      let depth = 1;
      i += 1;
      while (i < len && depth > 0) {
        const cur = content[i]!;
        if (cur === '"') {
          if (readStringToken() === null) return null;
          continue;
        }
        if (cur === open) depth += 1;
        else if (cur === close) depth -= 1;
        i += 1;
      }
      return depth === 0 ? { start, length: i - start } : null;
    }
    while (i < len && !",}] \t\r\n".includes(content[i]!)) i += 1;
    return { start, length: i - start };
  };

  const scanObject = (collect: boolean) => {
    skipWs();
    if (content[i] !== "{") return;
    i += 1;
    const seenAtThisDepth = new Set<string>();
    while (i < len) {
      skipWs();
      if (content[i] === "}") {
        i += 1;
        return;
      }
      const key = readStringToken();
      if (key === null) return;
      skipWs();
      if (content[i] !== ":") return;
      i += 1;

      const isDup = seenAtThisDepth.has(key.value);
      seenAtThisDepth.add(key.value);

      if (collect) {
        if (isDup) {
          duplicates.push({ key: key.value, start: key.start, length: key.length });
        }
        const valSpan = skipValue();
        if (valSpan === null) return;
        // Last-write-wins, matching `JSON.parse`.
        spans.set(key.value, {
          start: key.start,
          length: key.length,
          valueStart: valSpan.start,
          valueLength: valSpan.length,
        });
      } else if (nestedObjectKey !== undefined && key.value === nestedObjectKey) {
        if (isDup) {
          duplicates.push({ key: key.value, start: key.start, length: key.length });
        }
        // Reset previous nested spans because `JSON.parse` keeps the last `"entities"` property.
        spans = new Map<string, JsonKeySpan>();
        skipWs();
        if (content[i] === "{") {
          scanObject(true);
        } else if (skipValue() === null) {
          return;
        }
      } else {
        if (isDup) {
          duplicates.push({ key: key.value, start: key.start, length: key.length });
        }
        if (skipValue() === null) return;
      }

      skipWs();
      if (content[i] === ",") {
        i += 1;
        continue;
      }
      if (content[i] === "}") {
        i += 1;
        return;
      }
      return;
    }
  };

  scanObject(nestedObjectKey === undefined);
  return { spans, duplicates };
}

/** Convenience wrapper returning the last-write-wins key span map. */
export function scanJsonObjectKeySpans(
  content: string,
  nestedObjectKey?: string,
): ReadonlyMap<string, JsonKeySpan> {
  return scanJsonObjectKeysDetailed(content, nestedObjectKey).spans;
}

// ---------------------------------------------------------------------------
// ICU MessageFormat parser aligned with `packages/features/i18n/src/message.ts`
// ---------------------------------------------------------------------------

const PLURAL_CATEGORIES = new Set(["zero", "one", "two", "few", "many", "other"]);

const ICU_STYLES = {
  number: new Set(["", "integer", "percent"]),
  date: new Set(["", "short", "medium", "long"]),
  time: new Set(["", "short", "medium"]),
} as const;

export type IcuMessageParamContract = Readonly<Record<string, IcuParamKind>>;

type IcuPart =
  | string
  | { readonly kind: "text"; readonly name: string }
  | { readonly kind: "number" | "date" | "time"; readonly name: string; readonly style: string }
  | {
      readonly kind: "plural" | "select";
      readonly name: string;
      readonly branches: ReadonlyMap<string, readonly IcuPart[]>;
    }
  | { readonly kind: "count"; readonly name: string };

function mergeParamKind(a: IcuParamKind, b: IcuParamKind): IcuParamKind | undefined {
  if (a === b) return a;
  if (a === "text" && (b === "number" || b === "select")) return b;
  if (b === "text" && (a === "number" || a === "select")) return a;
  return undefined;
}

function parseIcuMessageAst(text: string): readonly IcuPart[] {
  let at = 0;

  const fail = (message: string): never => {
    throw new Error(`${message} at character ${at + 1} of "${text}"`);
  };
  const skipSpace = () => {
    while (at < text.length && /\s/.test(text.charAt(at))) at += 1;
  };
  const word = (what: string): string => {
    skipSpace();
    const found = /^[\w.=-]+/.exec(text.slice(at))?.[0] ?? fail(`expected ${what}`);
    at += found.length;
    skipSpace();
    return found;
  };
  const expect = (char: string) => {
    if (text.charAt(at) !== char) fail(`expected "${char}"`);
    at += 1;
  };

  const body = (nested: boolean, count: string | undefined): readonly IcuPart[] => {
    const parts: IcuPart[] = [];
    let plain = "";
    const flush = () => {
      if (plain !== "") parts.push(plain);
      plain = "";
    };
    while (at < text.length) {
      const char = text.charAt(at);
      const quoted = /^'([{}#])'/.exec(text.slice(at, at + 3))?.[1];
      if (quoted !== undefined) {
        plain += quoted;
        at += 3;
      } else if (char === "{") {
        flush();
        at += 1;
        parts.push(argument(count));
      } else if (char === "}") {
        if (!nested) fail(`"}" without "{"; write '}' for the character`);
        break;
      } else if (char === "#" && count !== undefined) {
        flush();
        at += 1;
        parts.push({ kind: "count", name: count });
      } else {
        plain += char;
        at += 1;
      }
    }
    flush();
    return parts;
  };

  const argument = (count: string | undefined): IcuPart => {
    const name = word("a parameter name");
    if (text.charAt(at) === "}") {
      at += 1;
      return { kind: "text", name };
    }
    expect(",");
    const kind = word("a kind");
    if (kind === "number" || kind === "date" || kind === "time") {
      let style = "";
      if (text.charAt(at) === ",") {
        at += 1;
        style = word("a style");
        if (!ICU_STYLES[kind].has(style)) {
          const known = [...ICU_STYLES[kind]].filter((s) => s !== "").join(", ");
          fail(`unknown ${kind} style "${style}"; known: ${known}`);
        }
      }
      expect("}");
      return { kind, name, style };
    }
    if (kind !== "plural" && kind !== "select") {
      return fail(`unknown kind "${kind}"; known: number, date, time, plural, select`);
    }
    expect(",");
    const branches = new Map<string, readonly IcuPart[]>();
    skipSpace();
    while (text.charAt(at) !== "}") {
      const selector = word("a branch name");
      if (kind === "plural" && !PLURAL_CATEGORIES.has(selector) && !/^=\d+$/.test(selector)) {
        fail(
          `"${selector}" is not a plural branch; known: =<number>, ${[...PLURAL_CATEGORIES].join(", ")}`,
        );
      }
      if (branches.has(selector)) fail(`second branch "${selector}"`);
      expect("{");
      branches.set(selector, body(true, kind === "plural" ? name : count));
      expect("}");
      skipSpace();
    }
    at += 1;
    if (!branches.has("other")) fail(`{${name}, ${kind}} needs a branch "other"`);
    return { kind, name, branches };
  };

  return body(false, undefined);
}

/**
 * Extracts the exact parameter contract of a message template using the same ICU MessageFormat
 * grammar and narrowing rules as `@takten/i18n` (`packages/features/i18n/src/message.ts`).
 */
export function extractMessageParamContract(template: string): IcuMessageParamContract {
  const ast = parseIcuMessageAst(template);
  const found = new Map<string, IcuParamKind>();
  const visit = (parts: readonly IcuPart[]): void => {
    for (const part of parts) {
      if (typeof part === "string") continue;
      let kind: IcuParamKind = "text";
      if (part.kind === "number" || part.kind === "plural" || part.kind === "count") {
        kind = "number";
      } else if (part.kind === "date" || part.kind === "time") {
        kind = "date";
      } else if (part.kind === "select") {
        kind = "select";
      }
      const prev = found.get(part.name);
      if (prev === undefined) {
        found.set(part.name, kind);
      } else {
        const merged = mergeParamKind(prev, kind);
        if (merged === undefined) {
          throw new Error(`parameter "${part.name}" cannot be used as both ${prev} and ${kind}`);
        }
        found.set(part.name, merged);
      }
      if (part.kind === "plural" || part.kind === "select") {
        for (const branch of part.branches.values()) {
          visit(branch);
        }
      }
    }
  };
  visit(ast);
  const sorted = Object.create(null) as Record<string, IcuParamKind>;
  for (const name of [...found.keys()].sort(compareKeys)) {
    sorted[name] = found.get(name)!;
  }
  return sorted;
}

/** Extracts sorted ICU parameter names from a message template using the real ICU parser. */
export function extractMessagePlaceholders(template: string): readonly string[] {
  return Object.keys(extractMessageParamContract(template));
}

function tsTypeOfMessageContract(contract: IcuMessageParamContract): string {
  const keys = Object.keys(contract);
  if (keys.length === 0) return "never";
  return `{ ${keys.map((k) => `readonly ${JSON.stringify(k)}: ${tsTypeOfParamKind(contract[k]!)}`).join("; ")} }`;
}

// ---------------------------------------------------------------------------
// Content transforms (`.csv`, `.messages`, `.scene`, `.prefab`)
// ---------------------------------------------------------------------------

function inferColumnTsType(values: readonly string[]): string {
  const nonEmpty = values.filter((v) => v !== "");
  if (nonEmpty.length === 0) return "string";
  if (nonEmpty.every((v) => v === "true" || v === "false")) return "boolean";
  if (
    nonEmpty.every((v) => {
      const n = Number(v);
      return Number.isFinite(n) && String(n) === v;
    })
  ) {
    return "number";
  }
  return "string";
}

function isIntegerKeyValue(raw: string): boolean {
  if (!/^-?\d+$/.test(raw)) return false;
  const n = Number(raw);
  return Number.isSafeInteger(n) && String(n) === raw;
}

function formatCsvValueLiteral(
  rawVal: string,
  schemaCol: TableColumnSchema | undefined,
  numericKey: boolean,
): string {
  if (numericKey && isIntegerKeyValue(rawVal)) {
    return rawVal;
  }
  if (schemaCol !== undefined) {
    return schemaCol.tsType === "number" &&
      rawVal !== "" &&
      Number.isFinite(Number(rawVal)) &&
      String(Number(rawVal)) === rawVal
      ? rawVal
      : schemaCol.tsType === "boolean" && (rawVal === "true" || rawVal === "false")
        ? rawVal
        : JSON.stringify(rawVal);
  }
  const asNum = Number(rawVal);
  if (rawVal !== "" && Number.isFinite(asNum) && String(asNum) === rawVal) {
    return rawVal;
  }
  if (rawVal === "true" || rawVal === "false") {
    return rawVal;
  }
  return JSON.stringify(rawVal);
}

function resolveConstantEntryTsType(
  mode: Extract<StaticTableMode, { readonly kind: "constants" }>,
  constMeta: StaticConstantsSchema | undefined,
  effectiveUnits: ReadonlyMap<string, TableColumnSchema> | undefined,
  rowKey: string,
  rowUnit: string,
  rawVal: string,
): string {
  const entryRule = constMeta?.entries?.get(rowKey);
  if (entryRule !== undefined) {
    if (entryRule.kind === "column") return entryRule.column.tsType;
    const unitDef = effectiveUnits?.get(entryRule.unit);
    if (unitDef !== undefined) return unitDef.tsType;
  }
  if (mode.typeColumn !== undefined && rowUnit !== "") {
    const unitDef = effectiveUnits?.get(rowUnit);
    if (unitDef !== undefined) return unitDef.tsType;
  }
  if (constMeta?.valueDef !== undefined) {
    return constMeta.valueDef.tsType;
  }
  if (mode.typeColumn === undefined && constMeta?.entries === undefined) {
    return "number";
  }
  if (constMeta?.units !== undefined && constMeta.units.size > 0) {
    const types = [...new Set([...constMeta.units.values()].map((u) => u.tsType))];
    if (types.length === 1) return types[0]!;
  }
  if (rawVal !== "") {
    return inferColumnTsType([rawVal]);
  }
  return "number | boolean | string";
}

function isNonKeyIdColumn(
  colName: string,
  schemaCol: TableColumnSchema | undefined,
  singleKeyCol: string | undefined,
): boolean {
  if (schemaCol === undefined || colName === singleKeyCol) return false;
  if (schemaCol.isIdColumn === true) return true;
  return singleKeyCol === undefined && schemaCol.tsType === "RowId";
}

function distinctIdUnion(values: readonly string[] | undefined): string {
  const distinct = [...new Set((values ?? []).filter((v) => v !== ""))];
  return distinct.length > 0 ? distinct.map((v) => JSON.stringify(v)).join(" | ") : "never";
}

function transformCsv(content: string, tableSchema?: StaticTableSchema): TransformResult {
  const emptyFallback =
    "export interface RowMap {}\nexport type RowId = keyof RowMap;\nexport type RowIdTuple = readonly [];\nexport type RowKey = never;\nexport type RowKeyTuple = readonly [];\nexport type RowKeyInput = never;\nexport type RowGroupKey = never;\nexport type Values = Record<never, never>;\nexport interface Row { readonly id: RowId; }\n";
  const parsed = parseCsvWithSpans(content);
  if (parsed.error !== undefined) {
    return {
      text: emptyFallback,
      extension: ".ts",
      diagnostics: [parsed.error],
    };
  }
  const [headerRow, ...dataRows] = parsed.rows;
  if (headerRow === undefined || headerRow.length === 0) {
    return {
      text: emptyFallback,
      extension: ".ts",
    };
  }

  const diagnostics: MapperDiagnostic[] = [];
  const headerByName = new Map<string, number>();
  const uniqueCols: { readonly index: number; readonly name: string }[] = [];

  for (let col = 0; col < headerRow.length; col += 1) {
    const cell = headerRow[col]!;
    const colName = cell.value;
    if (colName === "") continue;
    if (headerByName.has(colName)) {
      diagnostics.push({
        start: cell.start,
        length: Math.max(1, cell.length),
        code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
        messageText: `Duplicate CSV column header "${colName}"`,
      });
      continue;
    }
    headerByName.set(colName, col);
    uniqueCols.push({ index: col, name: colName });
  }

  if (headerByName.size === 0) {
    return {
      text: emptyFallback,
      extension: ".ts",
      diagnostics: [
        ...diagnostics,
        {
          start: headerRow[0]?.start ?? 0,
          length: Math.max(1, headerRow[0]?.length ?? 1),
          code: MAPPER_DIAGNOSTIC_CODES.missingIdColumn,
          messageText: "CSV table header must include at least one column",
        },
      ],
    };
  }

  const mode: StaticTableMode = tableSchema?.mode ?? { kind: "key", column: "id" };
  const requiredCols: readonly string[] =
    mode.kind === "key"
      ? [mode.column]
      : mode.kind === "constants"
        ? [mode.keyColumn]
        : mode.columns;

  const missingCols = requiredCols.filter((colName) => !headerByName.has(colName));
  if (missingCols.length > 0) {
    const headerStart = headerRow[0]?.start ?? 0;
    const headerLen = Math.max(1, headerRow[0]?.length ?? 1);
    for (const missing of missingCols) {
      diagnostics.push({
        start: headerStart,
        length: headerLen,
        code: MAPPER_DIAGNOSTIC_CODES.missingIdColumn,
        messageText:
          missing === "id" && mode.kind === "key"
            ? 'CSV table header must include an "id" column'
            : mode.kind === "groupBy"
              ? `CSV table header must include groupBy column "${missing}"`
              : `CSV table header must include key column "${missing}"`,
      });
    }
    return {
      text: emptyFallback,
      extension: ".ts",
      diagnostics,
    };
  }

  // Exclude schema-declared `devNote` columns from emitted runtime row types.
  const runtimeCols = uniqueCols.filter((c) => !tableSchema?.columns.get(c.name)?.devNote);

  const mappings: SpanMapSegment[] = [];
  const seenKeys = new Set<string>();
  const colValues = new Map<string, string[]>(runtimeCols.map((c) => [c.name, []]));
  const idLiterals: string[] = [];
  const tupleLiterals: string[] = [];
  const constantKeyEntries: {
    readonly key: string;
    readonly prop: string;
    readonly valueType: string;
  }[] = [];
  const observedConstantValueTypes = new Set<string>();
  const observedConstantUnitTypes = new Set<string>();
  let out = "export interface RowMap {\n";

  const constMeta = mode.kind === "constants" ? tableSchema?.constants : undefined;
  const hasStringUnitEntry =
    constMeta?.entries !== undefined &&
    [...constMeta.entries.values()].some((r) => r.kind === "unit");
  const effectiveUnits =
    mode.kind === "constants"
      ? (constMeta?.units ??
        (!constMeta?.hasExplicitUnits && (mode.typeColumn !== undefined || hasStringUnitEntry)
          ? BUILTIN_CONSTANT_UNIT_TYPES
          : undefined))
      : undefined;

  const singleKeyCol =
    mode.kind === "key" ? mode.column : mode.kind === "constants" ? mode.keyColumn : undefined;
  const singleKeyIndex = singleKeyCol !== undefined ? headerByName.get(singleKeyCol)! : -1;
  const singleKeySchemaCol =
    singleKeyCol !== undefined ? tableSchema?.columns.get(singleKeyCol) : undefined;
  const singleKeyIsInt =
    singleKeySchemaCol?.tsType === "number" || singleKeySchemaCol?.isIntScalar === true;

  const multiKeyCols = mode.kind === "compositeKey" || mode.kind === "groupBy" ? mode.columns : [];
  const multiKeyIndices = multiKeyCols.map((c) => headerByName.get(c)!);

  for (let rowIdx = 0; rowIdx < dataRows.length; rowIdx += 1) {
    const row = dataRows[rowIdx]!;
    if (row.every((cell) => cell.value === "")) continue;

    let mapKeyText: string;
    let mapKeyCell: CsvCell | undefined;
    let currentConstantValueType: string | undefined;
    let currentConstantUnit = "";

    if (singleKeyCol !== undefined) {
      mapKeyCell = row[singleKeyIndex];
      const rowKey = mapKeyCell?.value ?? "";
      if (rowKey === "") continue;
      if (seenKeys.has(rowKey)) {
        diagnostics.push({
          start: mapKeyCell?.start ?? 0,
          length: Math.max(1, mapKeyCell?.length ?? 1),
          code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
          messageText:
            singleKeyCol === "id"
              ? `Duplicate CSV row id "${rowKey}"`
              : `Duplicate CSV row key "${rowKey}"`,
        });
        continue;
      }
      seenKeys.add(rowKey);
      const idLiteral =
        singleKeyIsInt && isIntegerKeyValue(rowKey) ? rowKey : JSON.stringify(rowKey);
      idLiterals.push(idLiteral);
      const formattedKey =
        singleKeyIsInt && isIntegerKeyValue(rowKey)
          ? { text: rowKey.startsWith("-") ? `[${rowKey}]` : rowKey, quoted: false }
          : formatPropertyKey(rowKey);
      mapKeyText = formattedKey.text;
      if (mode.kind === "constants") {
        const typeIdx =
          mode.typeColumn !== undefined ? headerByName.get(mode.typeColumn) : undefined;
        currentConstantUnit = typeIdx !== undefined ? (row[typeIdx]?.value ?? "") : "";
        const valIdx = headerByName.get(mode.valueColumn);
        const rawVal = valIdx !== undefined ? (row[valIdx]?.value ?? "") : "";
        currentConstantValueType = resolveConstantEntryTsType(
          mode,
          constMeta,
          effectiveUnits,
          rowKey,
          currentConstantUnit,
          rawVal,
        );
        observedConstantValueTypes.add(currentConstantValueType);
        if (currentConstantUnit !== "") {
          observedConstantUnitTypes.add(JSON.stringify(currentConstantUnit));
        }
        constantKeyEntries.push({
          key: rowKey,
          prop: formattedKey.text,
          valueType: currentConstantValueType,
        });
      }
    } else {
      const keyValues = multiKeyIndices.map((idx) => row[idx]?.value ?? "");
      if (keyValues.some((v) => v === "")) continue;
      mapKeyCell = row[multiKeyIndices[0]!];
      if (mode.kind === "compositeKey") {
        const compositeId = JSON.stringify(keyValues);
        if (seenKeys.has(compositeId)) {
          diagnostics.push({
            start: mapKeyCell?.start ?? 0,
            length: Math.max(1, mapKeyCell?.length ?? 1),
            code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
            messageText: `Duplicate CSV row key (${keyValues.join(", ")})`,
          });
          continue;
        }
        seenKeys.add(compositeId);
        const tupleParts = keyValues.map((v, i) => {
          const schemaCol = tableSchema?.columns.get(multiKeyCols[i]!);
          return formatCsvValueLiteral(
            v,
            schemaCol,
            schemaCol?.tsType === "number" || schemaCol?.isIntScalar === true,
          );
        });
        tupleLiterals.push(`readonly [${tupleParts.join(", ")}]`);
        mapKeyText = formatPropertyKey(compositeId).text;
      } else {
        mapKeyText = formatPropertyKey(`${JSON.stringify(keyValues)}#${rowIdx + 2}`).text;
      }
    }

    out += "  readonly ";
    const vStart = out.length;
    out += mapKeyText;
    if (mapKeyCell !== undefined && mapKeyCell.length > 0) {
      const sourceSlice = content.slice(mapKeyCell.start, mapKeyCell.start + mapKeyCell.length);
      const kind = spanKindFor(sourceSlice, mapKeyText);
      mappings.push([vStart, mapKeyText.length, mapKeyCell.start, mapKeyCell.length, kind]);
    }

    out += ": { ";
    let firstProp = true;
    const appendProp = (propText: string, typeText: string) => {
      if (!firstProp) out += "; ";
      firstProp = false;
      out += `readonly ${propText}: ${typeText}`;
    };

    if (singleKeyCol !== undefined) {
      const keyProp = formatPropertyKey(singleKeyCol).text;
      const keyVal = mapKeyCell?.value ?? "";
      appendProp(
        keyProp,
        singleKeyIsInt && isIntegerKeyValue(keyVal) ? keyVal : JSON.stringify(keyVal),
      );
    }

    for (const col of runtimeCols) {
      if (col.name === singleKeyCol) continue;
      const colProp = formatPropertyKey(col.name).text;
      const rawVal = row[col.index]?.value ?? "";
      colValues.get(col.name)!.push(rawVal);
      if (mode.kind === "constants") {
        if (col.name === mode.valueColumn && currentConstantValueType !== undefined) {
          appendProp(colProp, currentConstantValueType);
          continue;
        }
        if (col.name === mode.typeColumn) {
          appendProp(
            colProp,
            currentConstantUnit !== "" ? JSON.stringify(currentConstantUnit) : "string",
          );
          continue;
        }
      }
      const schemaCol = tableSchema?.columns.get(col.name);
      if (schemaCol !== undefined && !isNonKeyIdColumn(col.name, schemaCol, singleKeyCol)) {
        const optMark = schemaCol.optional ? "?" : "";
        appendProp(`${colProp}${optMark}`, schemaCol.tsType);
      } else if (schemaCol?.isIdColumn === true || schemaCol?.tsType === "RowId") {
        appendProp(colProp, JSON.stringify(rawVal));
      } else {
        appendProp(colProp, formatCsvValueLiteral(rawVal, undefined, false));
      }
    }
    out += " };\n";
  }

  out += "}\nexport type RowId = keyof RowMap;\n";
  out += `export type RowIdTuple = readonly [${idLiterals.join(", ")}];\n`;

  if (mode.kind === "compositeKey") {
    const keyUnion = tupleLiterals.length > 0 ? tupleLiterals.join(" | ") : "never";
    const inputItems = multiKeyCols.map((colName) => {
      const colDef = tableSchema?.columns.get(colName);
      if (colDef?.isIdColumn === true || colDef?.tsType === "RowId") {
        return distinctIdUnion(colValues.get(colName));
      }
      return colDef?.tsType ?? "string";
    });
    out += `export type RowKey = ${keyUnion};\n`;
    out += `export type RowKeyTuple = readonly [${tupleLiterals.join(", ")}];\n`;
    out += `export type RowKeyInput = readonly [${inputItems.join(", ")}];\n`;
    out += "export type RowGroupKey = never;\n";
  } else if (mode.kind === "groupBy") {
    const groupParts = multiKeyCols.map((colName) => {
      const schemaCol = tableSchema?.columns.get(colName);
      if (
        schemaCol !== undefined &&
        schemaCol.isIdColumn !== true &&
        schemaCol.tsType !== "RowId"
      ) {
        return schemaCol.tsType;
      }
      if (schemaCol?.isIdColumn === true || schemaCol?.tsType === "RowId") {
        return distinctIdUnion(colValues.get(colName));
      }
      return inferColumnTsType(colValues.get(colName) ?? []);
    });
    const groupType =
      groupParts.length === 1 ? groupParts[0]! : `readonly [${groupParts.join(", ")}]`;
    out += "export type RowKey = never;\n";
    out += "export type RowKeyTuple = readonly [];\n";
    out += "export type RowKeyInput = never;\n";
    out += `export type RowGroupKey = ${groupType};\n`;
  } else {
    out += "export type RowKey = never;\n";
    out += "export type RowKeyTuple = readonly [];\n";
    out += "export type RowKeyInput = never;\n";
    out += "export type RowGroupKey = never;\n";
  }

  if (mode.kind === "constants") {
    if (constantKeyEntries.length === 0) {
      out += "export type Values = Record<never, never>;\n";
    } else {
      out += "export interface Values {\n";
      for (const entry of constantKeyEntries) {
        out += `  readonly ${entry.prop}: ${entry.valueType};\n`;
      }
      out += "}\n";
    }
  } else {
    out += "export type Values = Record<never, never>;\n";
  }

  // Emit production-compatible `Row` interface (respecting `tableSchema` or inferred column types).
  out += "export interface Row {\n";
  const emittedRowCols = new Set<string>();
  if (singleKeyCol !== undefined) {
    emittedRowCols.add(singleKeyCol);
    const keyProp = formatPropertyKey(singleKeyCol).text;
    out += `  readonly ${keyProp}: RowId;\n`;
  }
  if (tableSchema !== undefined) {
    for (const [colName, colDef] of tableSchema.columns) {
      if (emittedRowCols.has(colName) || colDef.devNote) continue;
      emittedRowCols.add(colName);
      const prop = formatPropertyKey(colName).text;
      const optMark = colDef.optional ? "?" : "";
      let tsType = colDef.tsType;
      if (mode.kind === "constants") {
        if (colName === mode.valueColumn && observedConstantValueTypes.size > 0) {
          tsType = [...observedConstantValueTypes].join(" | ");
        } else if (colName === mode.typeColumn && observedConstantUnitTypes.size > 0) {
          tsType = [...observedConstantUnitTypes].join(" | ");
        }
      } else if (isNonKeyIdColumn(colName, colDef, singleKeyCol)) {
        tsType = distinctIdUnion(colValues.get(colName));
      }
      out += `  readonly ${prop}${optMark}: ${tsType};\n`;
    }
  }
  for (const col of runtimeCols) {
    if (emittedRowCols.has(col.name)) continue;
    const prop = formatPropertyKey(col.name).text;
    const inferred = inferColumnTsType(colValues.get(col.name) ?? []);
    out += `  readonly ${prop}: ${inferred};\n`;
  }
  out += "}\n";

  return {
    text: out,
    extension: ".ts",
    mappings,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

function transformMessages(content: string): TransformResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return {
      text: "export interface MessageParamsMap {}\nexport type MessageKey = keyof MessageParamsMap;\n",
      extension: ".ts",
      diagnostics: [
        {
          start: 0,
          length: Math.min(content.length, 1),
          code: MAPPER_DIAGNOSTIC_CODES.parseError,
          messageText: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }

  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
    return {
      text: "export interface MessageParamsMap {}\nexport type MessageKey = keyof MessageParamsMap;\n",
      extension: ".ts",
      diagnostics: [
        {
          start: 0,
          length: Math.min(content.length, 1),
          code: MAPPER_DIAGNOSTIC_CODES.invalidShape,
          messageText: "Messages catalog must be a JSON object mapping keys to template strings",
        },
      ],
    };
  }

  const { spans: keySpans, duplicates } = scanJsonObjectKeysDetailed(content);
  const mappings: SpanMapSegment[] = [];
  const diagnostics: MapperDiagnostic[] = duplicates.map((dup) => ({
    start: dup.start,
    length: Math.max(1, dup.length),
    code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
    messageText: `Duplicate message key "${dup.key}"`,
  }));
  let out = "export interface MessageParamsMap {\n";

  for (const [key, value] of Object.entries(parsed)) {
    const literal = JSON.stringify(key);
    const span = keySpans.get(key);
    if (typeof value !== "string") {
      diagnostics.push({
        start: span?.start ?? 0,
        length: Math.max(1, span?.length ?? 1),
        code: MAPPER_DIAGNOSTIC_CODES.invalidShape,
        messageText: `Message entry "${key}" must be a string`,
      });
      continue;
    }
    out += "  readonly ";
    const vStart = out.length;
    out += literal;
    if (span !== undefined) {
      const sourceSlice = content.slice(span.start, span.start + span.length);
      const kind = spanKindFor(sourceSlice, literal);
      mappings.push([vStart, literal.length, span.start, span.length, kind]);
    }
    try {
      const contract = extractMessageParamContract(value);
      out += `: ${tsTypeOfMessageContract(contract)};\n`;
    } catch (error) {
      diagnostics.push({
        start: span?.valueStart ?? span?.start ?? 0,
        length: Math.max(1, span?.valueLength ?? span?.length ?? 1),
        code: MAPPER_DIAGNOSTIC_CODES.parseError,
        messageText: error instanceof Error ? error.message : String(error),
      });
      out += ": never;\n";
    }
  }

  out += "}\nexport type MessageKey = keyof MessageParamsMap;\n";
  return {
    text: out,
    extension: ".ts",
    mappings,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

const RESERVED_ENTITY_KEYS = new Set(["parent", "prefab", "overrides", "added", "removed"]);

function formatComponentMapTs(raw: unknown): string {
  const compNames =
    Predicate.isObject(raw) && !Array.isArray(raw)
      ? Object.keys(raw)
          .filter((name) => !RESERVED_ENTITY_KEYS.has(name))
          .sort()
      : [];
  if (compNames.length === 0) return "Record<string, never>";
  const compEntries = compNames.map(
    (name) => `readonly ${formatPropertyKey(name).text}: Readonly<Record<string, unknown>>`,
  );
  return `{ ${compEntries.join("; ")} }`;
}

function formatPrefabLayerSpecTs(target: string, source: Record<string, unknown>): string {
  const addedRaw =
    Predicate.isObject(source["added"]) && !Array.isArray(source["added"])
      ? (source["added"] as Record<string, unknown>)
      : {};
  const addedEntities: string[] = [];
  const addedComps: string[] = [];
  for (const [k, v] of Object.entries(addedRaw)) {
    if (!Predicate.isObject(v) || Array.isArray(v)) continue;
    const obj = v as Record<string, unknown>;
    if (typeof obj["parent"] === "string") {
      addedEntities.push(`readonly ${JSON.stringify(k)}: ${formatComponentMapTs(obj)}`);
    } else {
      const compsType = formatComponentMapTs(obj);
      if (compsType !== "Record<string, never>") {
        addedComps.push(`readonly ${JSON.stringify(k)}: ${compsType}`);
      }
    }
  }
  const removedRaw = source["removed"];
  const removedIds: string[] = [];
  if (Array.isArray(removedRaw)) {
    for (const item of removedRaw) {
      if (typeof item === "string") removedIds.push(JSON.stringify(item));
    }
  } else if (Predicate.isObject(removedRaw)) {
    for (const [k, v] of Object.entries(removedRaw)) {
      if (v === true) removedIds.push(JSON.stringify(k));
    }
  }
  const addedEntType =
    addedEntities.length > 0 ? `{ ${addedEntities.join("; ")} }` : "Record<never, never>";
  const addedCompType =
    addedComps.length > 0 ? `{ ${addedComps.join("; ")} }` : "Record<never, never>";
  const removedType = removedIds.length > 0 ? removedIds.join(" | ") : "never";
  return `{ readonly target: ${JSON.stringify(target)}; readonly addedEntities: ${addedEntType}; readonly addedComps: ${addedCompType}; readonly removedEntities: ${removedType} }`;
}

function transformEntityDocument(content: string, isPrefab: boolean): TransformResult {
  const emptyDoc = isPrefab
    ? [
        "export interface Entities {}",
        "export type EntityId = keyof Entities;",
        "export type PrefabShape = Record<string, never>;",
        "export type __OwnEntities = Record<never, never>;",
        "export type __PrefabInstances = Record<never, never>;",
        "export type __BaseSpec = never;",
        "",
      ].join("\n")
    : "export interface Entities {}\nexport type EntityId = keyof Entities;\n";

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    return {
      text: emptyDoc,
      extension: ".ts",
      diagnostics: [
        {
          start: 0,
          length: Math.min(content.length, 1),
          code: MAPPER_DIAGNOSTIC_CODES.parseError,
          messageText: error instanceof Error ? error.message : String(error),
        },
      ],
    };
  }

  if (!Predicate.isObject(parsed) || Array.isArray(parsed)) {
    return {
      text: emptyDoc,
      extension: ".ts",
      diagnostics: [
        {
          start: 0,
          length: Math.min(content.length, 1),
          code: MAPPER_DIAGNOSTIC_CODES.invalidShape,
          messageText: `${isPrefab ? "Prefab" : "Scene"} document must be a JSON object`,
        },
      ],
    };
  }

  const record = parsed as Record<string, unknown> & {
    readonly entities?: unknown;
    readonly root?: unknown;
    readonly base?: unknown;
  };
  const entities =
    Predicate.isObject(record.entities) && !Array.isArray(record.entities)
      ? (record.entities as Record<string, unknown>)
      : {};
  const { spans: entitySpans, duplicates } = scanJsonObjectKeysDetailed(content, "entities");
  const diagnostics: MapperDiagnostic[] = duplicates.map((dup) => ({
    start: dup.start,
    length: Math.max(1, dup.length),
    code: MAPPER_DIAGNOSTIC_CODES.duplicateKey,
    messageText: `Duplicate ${isPrefab ? "prefab" : "scene"} key "${dup.key}"`,
  }));
  const mappings: SpanMapSegment[] = [];
  let out = "export interface Entities {\n";
  const ownEntityEntries: string[] = [];
  const prefabInstanceEntries: string[] = [];

  for (const [id, rawComponents] of Object.entries(entities)) {
    const literal = JSON.stringify(id);
    const span = entitySpans.get(id);
    out += "  readonly ";
    const vStart = out.length;
    out += literal;
    if (span !== undefined) {
      const sourceSlice = content.slice(span.start, span.start + span.length);
      const kind = spanKindFor(sourceSlice, literal);
      mappings.push([vStart, literal.length, span.start, span.length, kind]);
    }
    const compType = formatComponentMapTs(rawComponents);
    out += `: ${compType};\n`;
    if (isPrefab) {
      const entityObj =
        Predicate.isObject(rawComponents) && !Array.isArray(rawComponents)
          ? (rawComponents as Record<string, unknown>)
          : undefined;
      const prefabRef =
        entityObj !== undefined && typeof entityObj["prefab"] === "string"
          ? entityObj["prefab"]
          : undefined;
      if (prefabRef !== undefined) {
        prefabInstanceEntries.push(
          `readonly ${literal}: ${formatPrefabLayerSpecTs(prefabRef, entityObj!)}`,
        );
      } else {
        ownEntityEntries.push(`readonly ${literal}: ${compType}`);
      }
    }
  }

  out += "}\nexport type EntityId = keyof Entities;\n";
  if (isPrefab) {
    out +=
      "export type PrefabShape = keyof Entities extends never ? Record<string, never> : Entities;\n";
    out +=
      ownEntityEntries.length > 0
        ? `export type __OwnEntities = { ${ownEntityEntries.join("; ")} };\n`
        : "export type __OwnEntities = Record<never, never>;\n";
    out +=
      prefabInstanceEntries.length > 0
        ? `export type __PrefabInstances = { ${prefabInstanceEntries.join("; ")} };\n`
        : "export type __PrefabInstances = Record<never, never>;\n";
    out +=
      typeof record.base === "string"
        ? `export type __BaseSpec = ${formatPrefabLayerSpecTs(record.base, record)};\n`
        : "export type __BaseSpec = never;\n";
    if (typeof record.root === "string") {
      out += `export type RootEntityId = ${JSON.stringify(record.root)};\n`;
    }
  }
  return {
    text: out,
    extension: ".ts",
    mappings,
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  };
}

/** Transforms one content-mapped source file into a virtual `.ts` module with UTF-16 `SpanMapSegment`s. */
export function transformContentFile(
  fileName: string,
  content: string,
  options?: TransformContentOptions,
): TransformResult {
  if (fileName.endsWith(".csv")) {
    return transformCsv(content, options?.tableSchema);
  }
  if (fileName.endsWith(".messages")) {
    return transformMessages(content);
  }
  if (fileName.endsWith(".scene")) {
    return transformEntityDocument(content, false);
  }
  if (fileName.endsWith(".prefab")) {
    return transformEntityDocument(content, true);
  }
  return {
    text: "export {};\n",
    extension: ".ts",
    diagnostics: [
      {
        start: 0,
        length: Math.min(content.length, 1),
        code: MAPPER_DIAGNOSTIC_CODES.unsupportedExtension,
        messageText: `Unsupported content mapper file: ${fileName}`,
      },
    ],
  };
}
