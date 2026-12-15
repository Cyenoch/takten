import { compareCodeUnit } from "../pure";

export const MAX_STATIC_MODULES = 128;
export const MAX_STATIC_RESOLUTION_DEPTH = 32;
export const MAX_STATIC_RESOLUTION_STEPS = 2048;

export const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const RESERVED_IDENTIFIERS = new Set([
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

export type IcuParamKind = "number" | "date" | "select" | "text";

export const compareKeys = compareCodeUnit;

export function tsTypeOfParamKind(kind: IcuParamKind): string {
  switch (kind) {
    case "number":
      return "number";
    case "date":
      return "Date | number";
    case "select":
      return "string";
    case "text":
      return "string | number";
  }
}

export interface TableColumnSchema {
  readonly tsType: string;
  readonly optional?: boolean | undefined;
  readonly devNote?: boolean | undefined;
  readonly isIdColumn?: boolean | undefined;
  readonly isIntScalar?: boolean | undefined;
}

export type StaticConstantEntryRule =
  | { readonly kind: "unit"; readonly unit: string }
  | { readonly kind: "column"; readonly column: TableColumnSchema };

export interface StaticConstantsSchema {
  readonly hasExplicitUnits: boolean;
  readonly units?: ReadonlyMap<string, TableColumnSchema> | undefined;
  readonly valueDef?: TableColumnSchema | undefined;
  readonly entries?: ReadonlyMap<string, StaticConstantEntryRule> | undefined;
}

export type StaticTableMode =
  | { readonly kind: "key"; readonly column: string }
  | { readonly kind: "compositeKey"; readonly columns: readonly [string, string, ...string[]] }
  | { readonly kind: "groupBy"; readonly columns: readonly [string, ...string[]] }
  | {
      readonly kind: "constants";
      readonly keyColumn: string;
      readonly valueColumn: string;
      readonly typeColumn?: string | undefined;
    };

export interface StaticTableSchema {
  readonly name: string;
  readonly typeName?: string | undefined;
  readonly idTypeName: string;
  readonly keyTypeName: string;
  readonly keyInputTypeName: string;
  readonly groupKeyTypeName: string;
  readonly valuesTypeName: string;
  readonly rowTypeName: string;
  readonly idsConstName: string;
  readonly keysConstName: string;
  readonly mode: StaticTableMode;
  readonly columns: ReadonlyMap<string, TableColumnSchema>;
  readonly constants?: StaticConstantsSchema | undefined;
}

export interface StaticModuleResolution {
  readonly resolvedPath: string;
  readonly content: string;
}

export interface ParseStaticTableSchemasOptions {
  /** Filesystem path of the entry schema module (used as base for relative imports). */
  readonly filePath?: string | undefined;
  /** Safe module resolver for relative imports referenced by the schema module. */
  readonly resolveModule?:
    ((specifier: string, fromFilePath: string) => StaticModuleResolution | undefined) | undefined;
}

export const BUILTIN_CONSTANT_UNIT_TYPES: ReadonlyMap<string, TableColumnSchema> = new Map([
  ["int", { tsType: "number" }],
  ["float", { tsType: "number" }],
  ["num", { tsType: "number" }],
  ["ratio", { tsType: "number" }],
  ["bool", { tsType: "boolean" }],
  ["string", { tsType: "string" }],
]);

const REGEX_PREFIX_CHARS = new Set([
  "=",
  "(",
  ",",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  ";",
  "{",
  "}",
  "~",
  "^",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
]);

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "else",
  "do",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "of",
  "await",
  "yield",
]);

const STATEMENT_START_KEYWORDS = new Set([
  "import",
  "export",
  "const",
  "let",
  "var",
  "function",
  "type",
  "interface",
  "enum",
  "class",
  "declare",
  "abstract",
  "if",
  "for",
  "while",
  "switch",
  "try",
  "return",
  "throw",
]);

function isRegexStart(precedingText: string): boolean {
  let k = precedingText.length - 1;
  while (k >= 0 && /\s/.test(precedingText[k]!)) k -= 1;
  if (k < 0) return true;
  const last = precedingText[k]!;
  if (REGEX_PREFIX_CHARS.has(last)) return true;
  if (/[A-Za-z0-9_$]/.test(last)) {
    let start = k;
    while (start > 0 && /[A-Za-z0-9_$]/.test(precedingText[start - 1]!)) start -= 1;
    return REGEX_PREFIX_KEYWORDS.has(precedingText.slice(start, k + 1));
  }
  return false;
}

function tryScanRegexLiteral(text: string, slashIdx: number): number {
  const next = text[slashIdx + 1];
  if (next === "/" || next === "*" || next === undefined) return -1;
  let i = slashIdx + 1;
  let inClass = false;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      i += 1;
      continue;
    }
    if (ch === "]" && inClass) {
      inClass = false;
      i += 1;
      continue;
    }
    if (ch === "/" && !inClass) {
      i += 1;
      while (i < text.length && /[A-Za-z]/.test(text[i]!)) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
}

function skipStringLiteral(text: string, quoteIdx: number): number {
  const quote = text[quoteIdx]!;
  let i = quoteIdx + 1;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === quote) return i + 1;
    i += 1;
  }
  return text.length;
}

function stripTsComments(source: string): string {
  let out = "";
  let i = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      const end = skipStringLiteral(source, i);
      out += source.slice(i, end);
      i = end;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < len && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) i += 1;
      i += 2;
      out += " ";
      continue;
    }
    if (ch === "/" && isRegexStart(out)) {
      const reEnd = tryScanRegexLiteral(source, i);
      if (reEnd !== -1) {
        out += source.slice(i, reEnd);
        i = reEnd;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

function findMatchingDelimiter(text: string, openIdx: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIdx; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(text, i) - 1;
      continue;
    }
    if (ch === "/" && isRegexStart(text.slice(openIdx, i))) {
      const reEnd = tryScanRegexLiteral(text, i);
      if (reEnd !== -1) {
        i = reEnd - 1;
        continue;
      }
    }
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(text, i) - 1;
      continue;
    }
    if (ch === "/" && isRegexStart(text.slice(start, i))) {
      const reEnd = tryScanRegexLiteral(text, i);
      if (reEnd !== -1) {
        i = reEnd - 1;
        continue;
      }
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (ch === "," && paren === 0 && brace === 0 && bracket === 0) {
      parts.push(text.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(text.slice(start));
  return parts;
}

/**
 * Finds the top-level `:` separating a key from its value inside an object entry,
 * skipping colons inside quoted keys, string values, or nested delimiters.
 */
function findTopLevelColon(entry: string): number {
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < entry.length; i += 1) {
    const ch = entry[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(entry, i) - 1;
      continue;
    }
    if (ch === "/" && isRegexStart(entry.slice(0, i))) {
      const reEnd = tryScanRegexLiteral(entry, i);
      if (reEnd !== -1) {
        i = reEnd - 1;
        continue;
      }
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (ch === ":" && paren === 0 && brace === 0 && bracket === 0) {
      return i;
    }
  }
  return -1;
}

function toPascalCaseTable(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((p) => p.length > 0)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join("");
}

function toUpperSnakeTable(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

export function toSafeTableTypeBase(raw: string): string {
  const pascal = toPascalCaseTable(raw);
  if (pascal === "") return "_Table";
  return TS_IDENTIFIER.test(pascal) && !RESERVED_IDENTIFIERS.has(pascal) ? pascal : `_${pascal}`;
}

export function toSafeUpperSnakeTable(baseName: string): string {
  const upper = toUpperSnakeTable(baseName);
  if (upper === "") return "_TABLE";
  const candidate = /^[A-Za-z_$]/.test(upper) ? upper : `_${upper}`;
  return TS_IDENTIFIER.test(candidate) && !RESERVED_IDENTIFIERS.has(candidate)
    ? candidate
    : `_${candidate}`;
}

function unquoteJsStringLiteral(raw: string): string | null {
  const s = raw.trim();
  if (s.length < 2) return null;
  if (s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s) as unknown;
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  if (s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/\\(['\\])/g, "$1");
  }
  return null;
}

function stripTrailingAnnotateChains(expr: string): string {
  let text = expr.trim();
  for (;;) {
    const match = /\.annotate\s*\(/.exec(text);
    if (match === null) break;
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingDelimiter(text, openIdx, "(", ")");
    if (closeIdx === -1) break;
    const before = text.slice(0, match.index).trimEnd();
    const after = text.slice(closeIdx + 1).trimStart();
    text = `${before}${after}`;
  }
  return text.trim();
}

function parseMessageParamsArg(argsText: string): string {
  const paramsMatch = /\bparams\s*:\s*\{/.exec(argsText);
  if (paramsMatch === null) return "never";
  const openIdx = paramsMatch.index + paramsMatch[0].length - 1;
  const closeIdx = findMatchingDelimiter(argsText, openIdx, "{", "}");
  if (closeIdx === -1) return "never";
  const body = argsText.slice(openIdx + 1, closeIdx);
  const parsed: Record<string, IcuParamKind> = {};
  for (const entry of splitTopLevelCommas(body)) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    const colonIdx = findTopLevelColon(trimmed);
    if (colonIdx === -1) continue;
    const rawKey = trimmed.slice(0, colonIdx).trim();
    const key = unquoteJsStringLiteral(rawKey) ?? rawKey;
    const val = unquoteJsStringLiteral(trimmed.slice(colonIdx + 1));
    if (val === "number" || val === "date" || val === "select" || val === "text") {
      parsed[key] = val;
    }
  }
  const keys = Object.keys(parsed).sort(compareKeys);
  if (keys.length === 0) return "never";
  return `{ ${keys.map((k) => `readonly ${JSON.stringify(k)}: ${tsTypeOfParamKind(parsed[k]!)}`).join("; ")} }`;
}

interface TableIdLookupEntry {
  readonly tableName: string;
  readonly idTypeName: string;
}

type TsImportBinding =
  | { readonly kind: "named"; readonly specifier: string; readonly exportedName: string }
  | { readonly kind: "namespace"; readonly specifier: string };

interface TsReexportBinding {
  readonly specifier: string;
  readonly originalName: string;
}

interface ParsedTsModule {
  readonly filePath: string;
  readonly clean: string;
  readonly locals: ReadonlyMap<string, string>;
  readonly localExports: ReadonlyMap<string, string>;
  readonly imports: ReadonlyMap<string, TsImportBinding>;
  readonly reexports: ReadonlyMap<string, TsReexportBinding>;
  readonly namespaceReexports: ReadonlyMap<string, string>;
  readonly starReexports: readonly string[];
}

interface StaticModuleGraph {
  readonly entryMod: ParsedTsModule;
  readonly resolveModule: (specifier: string, fromFilePath: string) => ParsedTsModule | null;
}

interface ResolutionBudget {
  remaining: number;
}

interface ResolutionContext {
  readonly graph: StaticModuleGraph;
  readonly objectMemo: Map<string, ResolvedObjectProps>;
  readonly arrayMemo: Map<string, readonly string[]>;
  readonly scalarMemo: Map<string, string>;
}

interface ResolvedExpr {
  readonly expr: string;
  readonly mod: ParsedTsModule;
  readonly activeKeys: readonly string[];
}

interface ResolvedObjectProp {
  readonly valueExpr: string;
  readonly mod: ParsedTsModule;
}

interface ResolvedObjectProps {
  readonly props: ReadonlyMap<string, ResolvedObjectProp>;
  readonly complete: boolean;
}

function skipWs(text: string, idx: number): number {
  let i = idx;
  while (i < text.length && /\s/.test(text[i]!)) i += 1;
  return i;
}

function readIdentAt(
  text: string,
  idx: number,
): { readonly ident: string; readonly end: number } | null {
  if (idx >= text.length || !/[A-Za-z_$]/.test(text[idx]!)) return null;
  let end = idx + 1;
  while (end < text.length && /[A-Za-z0-9_$]/.test(text[end]!)) end += 1;
  return { ident: text.slice(idx, end), end };
}

function isContinuationBeforeNewline(text: string, newlineIdx: number): boolean {
  let k = newlineIdx - 1;
  while (k >= 0 && (text[k] === " " || text[k] === "\t" || text[k] === "\r")) k -= 1;
  if (k < 0) return false;
  return ".,(+-[{=?:&|!~^*/%<>".includes(text[k]!);
}

function scanStatementOrInitEnd(
  text: string,
  startIdx: number,
  mode: "statement" | "initializer",
): number {
  let i = startIdx;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(text, i);
      continue;
    }
    if (ch === "/" && isRegexStart(text.slice(startIdx, i))) {
      const reEnd = tryScanRegexLiteral(text, i);
      if (reEnd !== -1) {
        i = reEnd;
        continue;
      }
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") {
      if (paren === 0 && brace === 0 && bracket === 0) return i;
      brace -= 1;
    } else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (paren === 0 && brace === 0 && bracket === 0) {
      if (ch === ";") return mode === "statement" ? i + 1 : i;
      if (mode === "initializer" && ch === ",") return i;
      if (ch === "\n" && !isContinuationBeforeNewline(text, i)) {
        const nextIdx = skipWs(text, i + 1);
        const nextWord = readIdentAt(text, nextIdx);
        if (nextWord !== null && STATEMENT_START_KEYWORDS.has(nextWord.ident)) {
          return i;
        }
      }
    }
    i += 1;
  }
  return text.length;
}

function scanTypeAnnotationEnd(text: string, colonIdx: number): number {
  let i = colonIdx + 1;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let angle = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(text, i);
      continue;
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (ch === "<") angle += 1;
    else if (ch === ">" && text[i - 1] !== "=") {
      if (angle > 0) angle -= 1;
    } else if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
      if (ch === "=" && text[i + 1] !== ">" && text[i + 1] !== "=") {
        return i;
      }
      if (ch === ";" || ch === ",") {
        return i;
      }
    }
    i += 1;
  }
  return i;
}

function parseNamedSpecifierList(
  braceBody: string,
): { readonly orig: string; readonly alias: string }[] {
  const out: { readonly orig: string; readonly alias: string }[] = [];
  for (const rawItem of braceBody.split(",")) {
    const trimmed = rawItem.trim();
    if (trimmed === "" || /^type\s+[A-Za-z_$]/.test(trimmed)) continue;
    const match = /^([A-Za-z_$][A-Za-z0-9_$]*)(?:\s+as\s+([A-Za-z_$][A-Za-z0-9_$]*))?$/.exec(
      trimmed,
    );
    if (match !== null) {
      out.push({ orig: match[1]!, alias: match[2] ?? match[1]! });
    }
  }
  return out;
}

function parseTsModule(filePath: string, source: string): ParsedTsModule {
  const clean = stripTsComments(source);
  const locals = new Map<string, string>();
  const localExports = new Map<string, string>();
  const imports = new Map<string, TsImportBinding>();
  const reexports = new Map<string, TsReexportBinding>();
  const namespaceReexports = new Map<string, string>();
  const starReexports: string[] = [];

  const parseVarDecls = (startIdx: number, exported: boolean): number => {
    let i = startIdx;
    while (i < clean.length) {
      i = skipWs(clean, i);
      const ch = clean[i];
      if (ch === ";" || ch === undefined) {
        return ch === ";" ? i + 1 : i;
      }
      if (ch === "{" || ch === "[") {
        const close = ch === "{" ? "}" : "]";
        const matchEnd = findMatchingDelimiter(clean, i, ch, close);
        if (matchEnd === -1) return scanStatementOrInitEnd(clean, i, "statement");
        i = skipWs(clean, matchEnd + 1);
        if (clean[i] === ":") i = scanTypeAnnotationEnd(clean, i);
        if (clean[i] === "=") i = scanStatementOrInitEnd(clean, i + 1, "initializer");
        i = skipWs(clean, i);
        if (clean[i] === ",") {
          i += 1;
          continue;
        }
        return clean[i] === ";" ? i + 1 : i;
      }
      const identTok = readIdentAt(clean, i);
      if (identTok === null) {
        return Math.max(i + 1, scanStatementOrInitEnd(clean, i, "statement"));
      }
      i = skipWs(clean, identTok.end);
      if (clean[i] === ":") {
        i = scanTypeAnnotationEnd(clean, i);
      }
      if (clean[i] === "=" && clean[i + 1] !== ">" && clean[i + 1] !== "=") {
        const initStart = skipWs(clean, i + 1);
        const initEnd = scanStatementOrInitEnd(clean, initStart, "initializer");
        const initExpr = clean.slice(initStart, initEnd).trim();
        if (initExpr !== "") {
          locals.set(identTok.ident, initExpr);
          if (exported) {
            localExports.set(identTok.ident, identTok.ident);
          }
        }
        i = initEnd;
      } else if (exported) {
        localExports.set(identTok.ident, identTok.ident);
      }
      i = skipWs(clean, i);
      if (clean[i] === ",") {
        i += 1;
        continue;
      }
      return clean[i] === ";" ? i + 1 : i;
    }
    return i;
  };

  let i = 0;
  while (i < clean.length) {
    i = skipWs(clean, i);
    while (i < clean.length && clean[i] === ";") {
      i = skipWs(clean, i + 1);
    }
    if (i >= clean.length) break;

    const kw = readIdentAt(clean, i);
    if (kw === null) {
      i = Math.max(i + 1, scanStatementOrInitEnd(clean, i, "statement"));
      continue;
    }

    if (kw.ident === "import") {
      const afterKw = skipWs(clean, kw.end);
      if (clean[afterKw] === "(" || clean[afterKw] === ".") {
        i = Math.max(i + 1, scanStatementOrInitEnd(clean, i, "statement"));
        continue;
      }
      const stmtEnd = scanStatementOrInitEnd(clean, i, "statement");
      const stmt = clean.slice(kw.end, stmtEnd).replace(/;\s*$/, "").trim();
      i = stmtEnd;
      if (/^type\s+(?:\{|[*A-Za-z_$])/.test(stmt) && !/^type\s*(?:,|from\b)/.test(stmt)) {
        continue;
      }
      const fromMatch = /\bfrom\s*(["'][^"']+["'])\s*$/.exec(stmt);
      if (fromMatch === null) continue;
      const specifier = unquoteJsStringLiteral(fromMatch[1]!);
      if (specifier === null) continue;
      const clause = stmt.slice(0, fromMatch.index).trim();
      const nsMatch = /^\*\s*as\s+([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(clause);
      if (nsMatch !== null) {
        imports.set(nsMatch[1]!, { kind: "namespace", specifier });
        continue;
      }
      const braceStart = clause.indexOf("{");
      if (braceStart !== -1) {
        const braceEnd = findMatchingDelimiter(clause, braceStart, "{", "}");
        if (braceEnd !== -1) {
          const defaultPart = clause.slice(0, braceStart).replace(/,\s*$/, "").trim();
          if (TS_IDENTIFIER.test(defaultPart)) {
            imports.set(defaultPart, { kind: "named", specifier, exportedName: "default" });
          }
          for (const spec of parseNamedSpecifierList(clause.slice(braceStart + 1, braceEnd))) {
            imports.set(spec.alias, { kind: "named", specifier, exportedName: spec.orig });
          }
        }
      } else if (TS_IDENTIFIER.test(clause)) {
        imports.set(clause, { kind: "named", specifier, exportedName: "default" });
      }
      continue;
    }

    if (kw.ident === "export") {
      const nextIdx = skipWs(clean, kw.end);
      const nextWord = readIdentAt(clean, nextIdx);
      if (nextWord !== null) {
        if (nextWord.ident === "const" || nextWord.ident === "let" || nextWord.ident === "var") {
          i = parseVarDecls(nextWord.end, true);
          continue;
        }
        if (nextWord.ident === "type") {
          i = Math.max(i + 1, scanStatementOrInitEnd(clean, i, "statement"));
          continue;
        }
        if (nextWord.ident === "default") {
          const exprStart = skipWs(clean, nextWord.end);
          const stmtEnd = scanStatementOrInitEnd(clean, i, "statement");
          const exprText = clean.slice(exprStart, stmtEnd).replace(/;\s*$/, "").trim();
          if (exprText !== "") {
            locals.set("default", exprText);
            localExports.set("default", "default");
          }
          i = stmtEnd;
          continue;
        }
      }
      const stmtEnd = scanStatementOrInitEnd(clean, i, "statement");
      const stmt = clean.slice(kw.end, stmtEnd).replace(/;\s*$/, "").trim();
      i = stmtEnd;
      const starNs = /^\*\s*as\s+([A-Za-z_$][A-Za-z0-9_$]*)\s+from\s*(["'][^"']+["'])$/.exec(stmt);
      if (starNs !== null) {
        const spec = unquoteJsStringLiteral(starNs[2]!);
        if (spec !== null) namespaceReexports.set(starNs[1]!, spec);
        continue;
      }
      const starOnly = /^\*\s+from\s*(["'][^"']+["'])$/.exec(stmt);
      if (starOnly !== null) {
        const spec = unquoteJsStringLiteral(starOnly[1]!);
        if (spec !== null) starReexports.push(spec);
        continue;
      }
      if (stmt.startsWith("{")) {
        const braceEnd = findMatchingDelimiter(stmt, 0, "{", "}");
        if (braceEnd !== -1) {
          const specs = parseNamedSpecifierList(stmt.slice(1, braceEnd));
          const rest = stmt.slice(braceEnd + 1).trim();
          const fromMatch = /^from\s*(["'][^"']+["'])$/.exec(rest);
          if (fromMatch !== null) {
            const spec = unquoteJsStringLiteral(fromMatch[1]!);
            if (spec !== null) {
              for (const s of specs) {
                reexports.set(s.alias, { specifier: spec, originalName: s.orig });
              }
            }
          } else {
            for (const s of specs) localExports.set(s.alias, s.orig);
          }
        }
      }
      continue;
    }

    if (kw.ident === "const" || kw.ident === "let" || kw.ident === "var") {
      i = parseVarDecls(kw.end, false);
      continue;
    }

    i = Math.max(i + 1, scanStatementOrInitEnd(clean, i, "statement"));
  }

  return {
    filePath,
    clean,
    locals,
    localExports,
    imports,
    reexports,
    namespaceReexports,
    starReexports,
  };
}

function createStaticModuleGraph(
  source: string,
  options?: ParseStaticTableSchemasOptions,
): StaticModuleGraph {
  const entryPath = options?.filePath ?? "<memory>";
  const entryMod = parseTsModule(entryPath, source);
  const byPath = new Map<string, ParsedTsModule>([[entryPath, entryMod]]);
  const byEdge = new Map<string, ParsedTsModule | null>();

  const resolveModule = (specifier: string, fromFilePath: string): ParsedTsModule | null => {
    if (options?.resolveModule === undefined || fromFilePath === "<memory>") {
      return null;
    }
    const edgeKey = `${fromFilePath}\0${specifier}`;
    if (byEdge.has(edgeKey)) {
      return byEdge.get(edgeKey) ?? null;
    }
    if (byPath.size >= MAX_STATIC_MODULES) {
      byEdge.set(edgeKey, null);
      return null;
    }
    const resolved = options.resolveModule(specifier, fromFilePath);
    if (resolved === undefined) {
      byEdge.set(edgeKey, null);
      return null;
    }
    const existing = byPath.get(resolved.resolvedPath);
    if (existing !== undefined) {
      byEdge.set(edgeKey, existing);
      return existing;
    }
    if (byPath.size >= MAX_STATIC_MODULES) {
      byEdge.set(edgeKey, null);
      return null;
    }
    const parsed = parseTsModule(resolved.resolvedPath, resolved.content);
    byPath.set(resolved.resolvedPath, parsed);
    byEdge.set(edgeKey, parsed);
    return parsed;
  };

  return { entryMod, resolveModule };
}

function unwrapStaticExpr(rawExpr: string): string {
  let expr = rawExpr.trim();
  for (;;) {
    let changed = false;
    if (expr.startsWith("(")) {
      const close = findMatchingDelimiter(expr, 0, "(", ")");
      if (close === expr.length - 1) {
        expr = expr.slice(1, close).trim();
        changed = true;
      }
    }
    const freezeMatch = /^Object\.freeze\s*\(([\s\S]*)\)$/.exec(expr);
    if (freezeMatch !== null) {
      const openIdx = expr.indexOf("(");
      const closeIdx = findMatchingDelimiter(expr, openIdx, "(", ")");
      if (closeIdx === expr.length - 1) {
        expr = expr.slice(openIdx + 1, closeIdx).trim();
        changed = true;
      }
    }
    // Strip top-level trailing `as ...` / `satisfies ...` type assertions.
    let paren = 0;
    let brace = 0;
    let bracket = 0;
    let angle = 0;
    for (let i = 0; i < expr.length; i += 1) {
      const ch = expr[i]!;
      if (ch === '"' || ch === "'" || ch === "`") {
        i = skipStringLiteral(expr, i) - 1;
        continue;
      }
      if (ch === "/" && isRegexStart(expr.slice(0, i))) {
        const reEnd = tryScanRegexLiteral(expr, i);
        if (reEnd !== -1) {
          i = reEnd - 1;
          continue;
        }
      }
      if (ch === "(") paren += 1;
      else if (ch === ")") paren -= 1;
      else if (ch === "{") brace += 1;
      else if (ch === "}") brace -= 1;
      else if (ch === "[") bracket += 1;
      else if (ch === "]") bracket -= 1;
      else if (ch === "<") angle += 1;
      else if (ch === ">" && expr[i - 1] !== "=" && angle > 0) angle -= 1;
      else if (paren === 0 && brace === 0 && bracket === 0 && angle === 0) {
        const prev = i > 0 ? expr[i - 1]! : "";
        if (prev === ")" || prev === "]" || prev === "}" || /\s/.test(prev)) {
          if (expr.startsWith("as", i) && i + 2 < expr.length && /\s/.test(expr[i + 2]!)) {
            expr = expr.slice(0, i).trim();
            changed = true;
            break;
          }
          if (expr.startsWith("satisfies", i) && i + 9 < expr.length && /\s/.test(expr[i + 9]!)) {
            expr = expr.slice(0, i).trim();
            changed = true;
            break;
          }
        }
      }
    }
    if (!changed) break;
  }
  return expr;
}

function consumeStep(depth: number, budget: ResolutionBudget): boolean {
  if (depth > MAX_STATIC_RESOLUTION_DEPTH || budget.remaining <= 0) {
    return false;
  }
  budget.remaining -= 1;
  return true;
}

function releaseActiveKeys(visited: Set<string>, keys: readonly string[]): void {
  for (const k of keys) visited.delete(k);
}

function resolveExportedNamespace(
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  exportName: string,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): { readonly mod: ParsedTsModule; readonly activeKeys: readonly string[] } | null {
  if (!consumeStep(depth, budget)) return null;
  const key = `${mod.filePath}::nsexport::${exportName}`;
  if (visited.has(key)) return null;
  visited.add(key);

  const nsSpec = mod.namespaceReexports.get(exportName);
  if (nsSpec !== undefined) {
    const targetMod = ctx.graph.resolveModule(nsSpec, mod.filePath);
    if (targetMod !== null) {
      return { mod: targetMod, activeKeys: [key] };
    }
    visited.delete(key);
    return null;
  }

  const reexport = mod.reexports.get(exportName);
  if (reexport !== undefined) {
    const targetMod = ctx.graph.resolveModule(reexport.specifier, mod.filePath);
    if (targetMod === null) {
      visited.delete(key);
      return null;
    }
    const found = resolveExportedNamespace(
      ctx,
      targetMod,
      reexport.originalName,
      visited,
      depth + 1,
      budget,
    );
    if (found !== null) {
      return { mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
    visited.delete(key);
    return null;
  }

  for (const spec of mod.starReexports) {
    const targetMod = ctx.graph.resolveModule(spec, mod.filePath);
    if (targetMod === null) continue;
    const found = resolveExportedNamespace(ctx, targetMod, exportName, visited, depth + 1, budget);
    if (found !== null) {
      return { mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
  }

  visited.delete(key);
  return null;
}

function resolveExportedBinding(
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  exportName: string,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedExpr | null {
  if (!consumeStep(depth, budget)) return null;
  const key = `${mod.filePath}::export::${exportName}`;
  if (visited.has(key)) return null;
  visited.add(key);

  const localName = mod.localExports.get(exportName);
  if (localName !== undefined) {
    const found = resolveLocalOrImportedIdent(ctx, mod, localName, visited, depth + 1, budget);
    if (found !== null) {
      return { expr: found.expr, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
    visited.delete(key);
    return null;
  }

  const reexport = mod.reexports.get(exportName);
  if (reexport !== undefined) {
    const targetMod = ctx.graph.resolveModule(reexport.specifier, mod.filePath);
    if (targetMod === null) {
      visited.delete(key);
      return null;
    }
    const found = resolveExportedBinding(
      ctx,
      targetMod,
      reexport.originalName,
      visited,
      depth + 1,
      budget,
    );
    if (found !== null) {
      return { expr: found.expr, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
    visited.delete(key);
    return null;
  }

  for (const spec of mod.starReexports) {
    const targetMod = ctx.graph.resolveModule(spec, mod.filePath);
    if (targetMod === null) continue;
    const found = resolveExportedBinding(ctx, targetMod, exportName, visited, depth + 1, budget);
    if (found !== null) {
      return { expr: found.expr, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
  }

  visited.delete(key);
  return null;
}

function resolveLocalOrImportedIdent(
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  ident: string,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedExpr | null {
  if (!consumeStep(depth, budget)) return null;
  const key = `${mod.filePath}::ident::${ident}`;
  if (visited.has(key)) return null;
  visited.add(key);

  const localExpr = mod.locals.get(ident);
  if (localExpr !== undefined) {
    return { expr: localExpr, mod, activeKeys: [key] };
  }

  const imp = mod.imports.get(ident);
  if (imp !== undefined && imp.kind === "named") {
    const targetMod = ctx.graph.resolveModule(imp.specifier, mod.filePath);
    if (targetMod === null) {
      visited.delete(key);
      return null;
    }
    const found = resolveExportedBinding(
      ctx,
      targetMod,
      imp.exportedName,
      visited,
      depth + 1,
      budget,
    );
    if (found !== null) {
      return { expr: found.expr, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
  }

  visited.delete(key);
  return null;
}

function resolveStaticReferenceExpr(
  rawExpr: string,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedExpr | null {
  if (!consumeStep(depth, budget)) return null;
  const expr = unwrapStaticExpr(rawExpr);
  if (TS_IDENTIFIER.test(expr)) {
    return resolveLocalOrImportedIdent(ctx, mod, expr, visited, depth + 1, budget);
  }
  if (!/^[A-Za-z_$][A-Za-z0-9_$]*(?:\.[A-Za-z_$][A-Za-z0-9_$]*)+$/.test(expr)) {
    return null;
  }

  const parts = expr.split(".");
  const acquiredKeys: string[] = [];
  let curState:
    | { readonly kind: "namespace"; readonly mod: ParsedTsModule }
    | { readonly kind: "expr"; readonly expr: string; readonly mod: ParsedTsModule }
    | null = null;

  const baseName = parts[0]!;
  const imp = mod.imports.get(baseName);
  if (imp?.kind === "namespace") {
    const targetMod = ctx.graph.resolveModule(imp.specifier, mod.filePath);
    if (targetMod === null) return null;
    curState = { kind: "namespace", mod: targetMod };
  } else {
    if (imp?.kind === "named") {
      const targetMod = ctx.graph.resolveModule(imp.specifier, mod.filePath);
      if (targetMod !== null) {
        const nsRes = resolveExportedNamespace(
          ctx,
          targetMod,
          imp.exportedName,
          visited,
          depth + 1,
          budget,
        );
        if (nsRes !== null) {
          acquiredKeys.push(...nsRes.activeKeys);
          curState = { kind: "namespace", mod: nsRes.mod };
        }
      }
    }
    if (curState === null) {
      const identRes = resolveLocalOrImportedIdent(ctx, mod, baseName, visited, depth + 1, budget);
      if (identRes !== null) {
        acquiredKeys.push(...identRes.activeKeys);
        curState = { kind: "expr", expr: identRes.expr, mod: identRes.mod };
      }
    }
  }

  if (curState === null) {
    releaseActiveKeys(visited, acquiredKeys);
    return null;
  }

  for (let idx = 1; idx < parts.length; idx += 1) {
    const propName = parts[idx]!;
    const prefix = parts.slice(0, idx).join(".");
    const memberKey = `${curState.mod.filePath}::member::${prefix}.${propName}`;
    const refMemberKey = `${mod.filePath}::member::${prefix}.${propName}`;
    if (visited.has(memberKey) || visited.has(refMemberKey)) {
      releaseActiveKeys(visited, acquiredKeys);
      return null;
    }
    visited.add(memberKey);
    acquiredKeys.push(memberKey);
    if (refMemberKey !== memberKey) {
      visited.add(refMemberKey);
      acquiredKeys.push(refMemberKey);
    }

    if (curState.kind === "namespace") {
      if (idx < parts.length - 1) {
        const nsRes = resolveExportedNamespace(
          ctx,
          curState.mod,
          propName,
          visited,
          depth + idx,
          budget,
        );
        if (nsRes !== null) {
          acquiredKeys.push(...nsRes.activeKeys);
          curState = { kind: "namespace", mod: nsRes.mod };
          continue;
        }
      }
      const expRes = resolveExportedBinding(
        ctx,
        curState.mod,
        propName,
        visited,
        depth + idx,
        budget,
      );
      if (expRes === null) {
        releaseActiveKeys(visited, acquiredKeys);
        return null;
      }
      acquiredKeys.push(...expRes.activeKeys);
      curState = { kind: "expr", expr: expRes.expr, mod: expRes.mod };
      continue;
    }

    const objProps = resolveObjectPropsExpr(
      curState.expr,
      ctx,
      curState.mod,
      visited,
      depth + idx,
      budget,
    );
    const prop = objProps?.props.get(propName);
    if (prop === undefined) {
      releaseActiveKeys(visited, acquiredKeys);
      return null;
    }
    curState = { kind: "expr", expr: prop.valueExpr, mod: prop.mod };
  }

  if (curState.kind !== "expr") {
    releaseActiveKeys(visited, acquiredKeys);
    return null;
  }
  return { expr: curState.expr, mod: curState.mod, activeKeys: acquiredKeys };
}

function isCyclicRefVisited(expr: string, mod: ParsedTsModule, visited: Set<string>): boolean {
  if (TS_IDENTIFIER.test(expr) && visited.has(`${mod.filePath}::ident::${expr}`)) {
    return true;
  }
  const dotIdx = expr.lastIndexOf(".");
  if (dotIdx > 0 && visited.has(`${mod.filePath}::member::${expr}`)) {
    return true;
  }
  return false;
}

function resolveObjectPropsExpr(
  rawExpr: string,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedObjectProps | null {
  if (!consumeStep(depth, budget)) return null;
  const expr = unwrapStaticExpr(rawExpr);
  if (isCyclicRefVisited(expr, mod, visited)) return null;

  const memoKey = `${mod.filePath}\0${expr}`;
  const cached = ctx.objectMemo.get(memoKey);
  if (cached !== undefined) return cached;

  let result: ResolvedObjectProps | null = null;
  if (expr.startsWith("{")) {
    const closeIdx = findMatchingDelimiter(expr, 0, "{", "}");
    if (closeIdx !== expr.length - 1) return null;
    const body = expr.slice(1, closeIdx);
    const props = new Map<string, ResolvedObjectProp>();
    let complete = true;
    for (const entry of splitTopLevelCommas(body)) {
      const trimmed = entry.trim();
      if (trimmed === "") continue;
      if (trimmed.startsWith("...")) {
        const spreadTarget = trimmed.slice(3).trim();
        const spreadResolved = resolveObjectPropsExpr(
          spreadTarget,
          ctx,
          mod,
          visited,
          depth + 1,
          budget,
        );
        if (spreadResolved === null) {
          complete = false;
          continue;
        }
        if (!spreadResolved.complete) complete = false;
        for (const [k, v] of spreadResolved.props) {
          props.set(k, v);
        }
        continue;
      }
      const colonIdx = findTopLevelColon(trimmed);
      if (colonIdx !== -1) {
        const rawKey = trimmed.slice(0, colonIdx).trim();
        const key = unquoteJsStringLiteral(rawKey) ?? (TS_IDENTIFIER.test(rawKey) ? rawKey : null);
        if (key === null) {
          complete = false;
          continue;
        }
        props.set(key, { valueExpr: trimmed.slice(colonIdx + 1).trim(), mod });
      } else if (TS_IDENTIFIER.test(trimmed)) {
        props.set(trimmed, { valueExpr: trimmed, mod });
      } else {
        complete = false;
      }
    }
    result = { props, complete };
  } else {
    const refResolved = resolveStaticReferenceExpr(expr, ctx, mod, visited, depth + 1, budget);
    if (refResolved !== null) {
      try {
        result = resolveObjectPropsExpr(
          refResolved.expr,
          ctx,
          refResolved.mod,
          visited,
          depth + 1,
          budget,
        );
      } finally {
        releaseActiveKeys(visited, refResolved.activeKeys);
      }
    }
  }

  if (result !== null && result.complete && budget.remaining > 0) {
    ctx.objectMemo.set(memoKey, result);
  }
  return result;
}

function resolveStringScalarExpr(
  rawExpr: string,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): string | null {
  if (!consumeStep(depth, budget)) return null;
  const expr = unwrapStaticExpr(rawExpr);
  if (isCyclicRefVisited(expr, mod, visited)) return null;

  const lit = unquoteJsStringLiteral(expr);
  if (lit !== null) return lit;

  const memoKey = `${mod.filePath}\0${expr}`;
  const cached = ctx.scalarMemo.get(memoKey);
  if (cached !== undefined) return cached;

  let result: string | null = null;
  const refResolved = resolveStaticReferenceExpr(expr, ctx, mod, visited, depth + 1, budget);
  if (refResolved !== null) {
    try {
      result = resolveStringScalarExpr(
        refResolved.expr,
        ctx,
        refResolved.mod,
        visited,
        depth + 1,
        budget,
      );
    } finally {
      releaseActiveKeys(visited, refResolved.activeKeys);
    }
  }

  if (result !== null && budget.remaining > 0) {
    ctx.scalarMemo.set(memoKey, result);
  }
  return result;
}

function findTrailingSliceCall(expr: string): {
  readonly baseExpr: string;
  readonly start: number | undefined;
  readonly end: number | undefined;
} | null {
  if (!expr.endsWith(")")) return null;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]!;
    if (ch === '"' || ch === "'" || ch === "`") {
      i = skipStringLiteral(expr, i) - 1;
      continue;
    }
    if (ch === "/" && isRegexStart(expr.slice(0, i))) {
      const reEnd = tryScanRegexLiteral(expr, i);
      if (reEnd !== -1) {
        i = reEnd - 1;
        continue;
      }
    }
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "{") brace += 1;
    else if (ch === "}") brace -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    else if (paren === 0 && brace === 0 && bracket === 0 && ch === ".") {
      const rest = expr.slice(i + 1);
      const m = /^slice\s*\(/.exec(rest);
      if (m === null) continue;
      const openIdx = i + 1 + m[0].length - 1;
      const closeIdx = findMatchingDelimiter(expr, openIdx, "(", ")");
      if (closeIdx !== expr.length - 1) continue;
      const baseExpr = expr.slice(0, i).trim();
      if (baseExpr === "") return null;
      const argsText = expr.slice(openIdx + 1, closeIdx).trim();
      const rawArgs = argsText === "" ? [] : splitTopLevelCommas(argsText).map((s) => s.trim());
      if (rawArgs.length > 2) return null;
      const parseIntArg = (raw: string | undefined): number | undefined | null => {
        if (raw === undefined || raw === "") return undefined;
        if (!/^-?\d+$/.test(raw)) return null;
        return Number.parseInt(raw, 10);
      };
      const start = parseIntArg(rawArgs[0]);
      const end = parseIntArg(rawArgs[1]);
      if (start === null || end === null) return null;
      return { baseExpr, start, end };
    }
  }
  return null;
}

function resolveStringArrayExpr(
  rawExpr: string,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): readonly string[] | null {
  if (!consumeStep(depth, budget)) return null;
  const expr = unwrapStaticExpr(rawExpr);
  if (isCyclicRefVisited(expr, mod, visited)) return null;

  const memoKey = `${mod.filePath}\0${expr}`;
  const cached = ctx.arrayMemo.get(memoKey);
  if (cached !== undefined) return cached;

  let result: readonly string[] | null = null;
  const sliceCall = findTrailingSliceCall(expr);
  if (sliceCall !== null) {
    const base = resolveStringArrayExpr(sliceCall.baseExpr, ctx, mod, visited, depth + 1, budget);
    if (base !== null) {
      result = base.slice(sliceCall.start, sliceCall.end);
    }
  } else if (expr.startsWith("[")) {
    const closeIdx = findMatchingDelimiter(expr, 0, "[", "]");
    if (closeIdx === expr.length - 1) {
      const inner = expr.slice(1, closeIdx);
      const out: string[] = [];
      let failed = false;
      for (const part of splitTopLevelCommas(inner)) {
        const trimmed = part.trim();
        if (trimmed === "") continue;
        if (trimmed.startsWith("...")) {
          const spreadItems = resolveStringArrayExpr(
            trimmed.slice(3).trim(),
            ctx,
            mod,
            visited,
            depth + 1,
            budget,
          );
          if (spreadItems === null) {
            failed = true;
            break;
          }
          out.push(...spreadItems);
          continue;
        }
        const strVal = resolveStringScalarExpr(trimmed, ctx, mod, visited, depth + 1, budget);
        if (strVal === null) {
          failed = true;
          break;
        }
        out.push(strVal);
      }
      if (!failed) result = out;
    }
  } else if (/^Object\.keys\s*\(/.test(expr)) {
    const openIdx = expr.indexOf("(");
    const closeIdx = findMatchingDelimiter(expr, openIdx, "(", ")");
    if (closeIdx === expr.length - 1) {
      const targetExpr = expr.slice(openIdx + 1, closeIdx).trim();
      const objProps = resolveObjectPropsExpr(targetExpr, ctx, mod, visited, depth + 1, budget);
      if (objProps !== null && objProps.complete) {
        result = [...objProps.props.keys()];
      }
    }
  } else if (/^new\s+Set\s*\(/.test(expr)) {
    const openIdx = expr.indexOf("(");
    const closeIdx = findMatchingDelimiter(expr, openIdx, "(", ")");
    if (closeIdx === expr.length - 1) {
      const targetExpr = expr.slice(openIdx + 1, closeIdx).trim();
      const inner = resolveStringArrayExpr(targetExpr, ctx, mod, visited, depth + 1, budget);
      if (inner !== null) {
        result = [...new Set(inner)];
      }
    }
  } else {
    const refResolved = resolveStaticReferenceExpr(expr, ctx, mod, visited, depth + 1, budget);
    if (refResolved !== null) {
      try {
        result = resolveStringArrayExpr(
          refResolved.expr,
          ctx,
          refResolved.mod,
          visited,
          depth + 1,
          budget,
        );
      } finally {
        releaseActiveKeys(visited, refResolved.activeKeys);
      }
    }
  }

  if (result !== null && budget.remaining > 0) {
    ctx.arrayMemo.set(memoKey, result);
  }
  return result;
}

function parseOptionalOption(optsArg: string): boolean {
  const trimmed = optsArg.trim();
  if (trimmed.startsWith("{")) {
    const closeIdx = findMatchingDelimiter(trimmed, 0, "{", "}");
    if (closeIdx === trimmed.length - 1) {
      const props = extractTopLevelProps(trimmed.slice(1, closeIdx));
      return props.get("optional")?.trim() === "true";
    }
  }
  return /\boptional\s*:\s*true\b/.test(optsArg);
}

interface ParsedColumnInternal {
  readonly column: TableColumnSchema;
  readonly refTargetTable?: string | undefined;
}

function parseStaticColumnCallInternal(
  rawExpr: string,
  currentTableName: string,
  tableIdByVar: ReadonlyMap<string, TableIdLookupEntry>,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ParsedColumnInternal | null {
  if (!consumeStep(depth, budget)) return null;
  const cleaned = unwrapStaticExpr(stripTrailingAnnotateChains(unwrapStaticExpr(rawExpr)));
  const match = /^col\.([A-Za-z_][A-Za-z0-9_]*)\s*\(([\s\S]*)\)$/.exec(cleaned);
  if (match === null) {
    if (isCyclicRefVisited(cleaned, mod, visited)) return null;
    const refResolved = resolveStaticReferenceExpr(cleaned, ctx, mod, visited, depth + 1, budget);
    if (refResolved === null) return null;
    try {
      return parseStaticColumnCallInternal(
        refResolved.expr,
        currentTableName,
        tableIdByVar,
        ctx,
        refResolved.mod,
        visited,
        depth + 1,
        budget,
      );
    } finally {
      releaseActiveKeys(visited, refResolved.activeKeys);
    }
  }

  const kind = match[1]!;
  const argsText = match[2]!.trim();
  const topArgs = splitTopLevelCommas(argsText);
  const optsArg =
    kind === "enum" || kind === "ref" || kind === "asset" || kind === "list"
      ? (topArgs[1] ?? "")
      : (topArgs[0] ?? "");
  const optional = parseOptionalOption(optsArg);

  switch (kind) {
    case "id":
      return { column: { tsType: "RowId", isIdColumn: true } };
    case "devNote":
      return { column: { tsType: "never", devNote: true } };
    case "int":
      return { column: { tsType: "number", optional, isIntScalar: true } };
    case "num":
    case "ratio":
      return { column: { tsType: "number", optional } };
    case "bool":
      return { column: { tsType: "boolean", optional } };
    case "string":
      return { column: { tsType: "string", optional } };
    case "asset": {
      const assetKind = unquoteJsStringLiteral(topArgs[0] ?? "");
      return {
        column: {
          tsType:
            assetKind !== null && assetKind.length > 0
              ? `import("@takten/assets").AssetPath<${JSON.stringify(assetKind)}>`
              : "string",
          optional,
        },
      };
    }
    case "ref": {
      const firstArg = (topArgs[0] ?? "").trim();
      const arrowTarget =
        /^\(\s*\)\s*=>\s*(?:\{\s*return\s+)?([A-Za-z_$][A-Za-z0-9_$]*)/.exec(firstArg)?.[1] ??
        /^function\s*\(\s*\)\s*\{\s*return\s+([A-Za-z_$][A-Za-z0-9_$]*)/.exec(firstArg)?.[1];
      if (arrowTarget === undefined) {
        return { column: { tsType: "string", optional } };
      }
      const resolved = tableIdByVar.get(arrowTarget);
      if (resolved !== undefined) {
        if (resolved.tableName === currentTableName) {
          return {
            column: { tsType: "RowId", optional },
            refTargetTable: resolved.tableName,
          };
        }
        return {
          column: {
            tsType: `import("@project/tables").${resolved.idTypeName}`,
            optional,
          },
          refTargetTable: resolved.tableName,
        };
      }
      return {
        column: {
          tsType: `import("@project/tables").${toSafeTableTypeBase(arrowTarget)}Id`,
          optional,
        },
      };
    }
    case "message":
    case "messageKey": {
      const paramsTs = parseMessageParamsArg(argsText);
      return {
        column: {
          tsType: `import("@project/messages").MessageKeyFor<${paramsTs}>`,
          optional,
        },
      };
    }
    case "enum": {
      const firstArg = (topArgs[0] ?? "").trim();
      const resolved = resolveStringArrayExpr(firstArg, ctx, mod, visited, depth + 1, budget);
      if (resolved !== null && resolved.length > 0) {
        const unique = [...new Set(resolved)];
        return {
          column: {
            tsType: unique.map((v) => JSON.stringify(v)).join(" | "),
            optional,
          },
        };
      }
      return { column: { tsType: "string", optional } };
    }
    case "list": {
      const firstArg = (topArgs[0] ?? "").trim();
      const inner = parseStaticColumnCallInternal(
        firstArg,
        currentTableName,
        tableIdByVar,
        ctx,
        mod,
        visited,
        depth + 1,
        budget,
      );
      const itemType = inner?.column.tsType ?? "string";
      const wrapped = itemType.includes("|") ? `(${itemType})` : itemType;
      return { column: { tsType: `readonly ${wrapped}[]`, optional } };
    }
    default:
      return null;
  }
}

interface RawParsedTableDecl {
  readonly kind: "table" | "constants";
  readonly varName?: string | undefined;
  readonly tableName: string;
  readonly typeName?: string | undefined;
  readonly idTypeName: string;
  readonly keyTypeName: string;
  readonly keyInputTypeName: string;
  readonly groupKeyTypeName: string;
  readonly valuesTypeName: string;
  readonly rowTypeName: string;
  readonly idsConstName: string;
  readonly keysConstName: string;
  readonly specBody: string;
  readonly topLevelProps: ReadonlyMap<string, string>;
}

function extractTopLevelProps(specBody: string): ReadonlyMap<string, string> {
  const props = new Map<string, string>();
  for (const entry of splitTopLevelCommas(specBody)) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    const colonIdx = findTopLevelColon(trimmed);
    if (colonIdx === -1) continue;
    const rawKey = trimmed.slice(0, colonIdx).trim();
    const key = unquoteJsStringLiteral(rawKey) ?? (TS_IDENTIFIER.test(rawKey) ? rawKey : null);
    if (key === null) continue;
    props.set(key, trimmed.slice(colonIdx + 1).trim());
  }
  return props;
}

function parseStringOrArrayOption(raw: string | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const trimmed = unwrapStaticExpr(raw);
  if (trimmed.startsWith("[")) {
    const closeIdx = findMatchingDelimiter(trimmed, 0, "[", "]");
    if (closeIdx === -1) return undefined;
    const inner = trimmed.slice(1, closeIdx);
    const items: string[] = [];
    for (const part of splitTopLevelCommas(inner)) {
      const value = unquoteJsStringLiteral(part);
      if (value !== null && value !== "") items.push(value);
    }
    return items.length > 0 ? items : undefined;
  }
  const single = unquoteJsStringLiteral(trimmed);
  return single !== null && single !== "" ? [single] : undefined;
}

/**
 * Statically extracts `defineTable("<name>", { ... })` and `defineConstantsTable("<name>", { ... })`
 * declarations from `src/tables.ts` without executing any project code, preserving exact
 * `@takten/tables` column types, addressing modes (`key`, `compositeKey`, `groupBy`, `constants`),
 * and custom `typeName` export names (`<TypeName>Id`, `<TypeName>Row`, `<TYPE_NAME>_IDS`, etc.).
 */
export function parseStaticTableSchemas(
  source: string,
  options?: ParseStaticTableSchemasOptions,
): ReadonlyMap<string, StaticTableSchema> {
  const graph = createStaticModuleGraph(source, options);
  const ctx: ResolutionContext = {
    graph,
    objectMemo: new Map(),
    arrayMemo: new Map(),
    scalarMemo: new Map(),
  };
  const clean = graph.entryMod.clean;
  const decls: RawParsedTableDecl[] = [];
  const tableIdByVar = new Map<string, TableIdLookupEntry>();

  const callRe =
    /(?:(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*)?\b(defineTable|defineConstantsTable)\s*\(\s*["']([^"']+)["']\s*(?:,|\))/g;
  let match: RegExpExecArray | null;
  while ((match = callRe.exec(clean)) !== null) {
    const varName = match[1];
    const callKind = match[2] === "defineConstantsTable" ? "constants" : "table";
    const tableName = match[3]!;
    let specBody = "";
    if (match[0].endsWith(",")) {
      const specStart = clean.indexOf("{", match.index + match[0].length);
      if (specStart === -1) continue;
      const specEnd = findMatchingDelimiter(clean, specStart, "{", "}");
      if (specEnd === -1) continue;
      specBody = clean.slice(specStart + 1, specEnd);
    } else if (callKind === "table") {
      continue;
    }

    const topLevelProps = extractTopLevelProps(specBody);
    const rawTypeName = unquoteJsStringLiteral(topLevelProps.get("typeName") ?? "") ?? undefined;
    const typeName =
      rawTypeName !== undefined &&
      TS_IDENTIFIER.test(rawTypeName) &&
      !RESERVED_IDENTIFIERS.has(rawTypeName)
        ? rawTypeName
        : undefined;
    const baseName = typeName ?? toSafeTableTypeBase(tableName);
    const upper = toSafeUpperSnakeTable(baseName);
    const idTypeName = `${baseName}Id`;
    const keyTypeName = `${baseName}Key`;
    const keyInputTypeName = `${baseName}KeyInput`;
    const groupKeyTypeName = `${baseName}GroupKey`;
    const valuesTypeName = `${baseName}Values`;
    const rowTypeName = `${baseName}Row`;
    const idsConstName = `${upper}_IDS`;
    const keysConstName = `${upper}_KEYS`;
    if (varName !== undefined) {
      tableIdByVar.set(varName, { tableName, idTypeName });
    }
    decls.push({
      kind: callKind,
      varName,
      tableName,
      typeName,
      idTypeName,
      keyTypeName,
      keyInputTypeName,
      groupKeyTypeName,
      valuesTypeName,
      rowTypeName,
      idsConstName,
      keysConstName,
      specBody,
      topLevelProps,
    });
  }

  const mutableSchemas = new Map<
    string,
    {
      readonly schema: Omit<StaticTableSchema, "columns"> & {
        readonly columns: Map<string, TableColumnSchema>;
      };
      readonly refTargets: Map<string, string>;
    }
  >();

  for (const decl of decls) {
    const budget: ResolutionBudget = { remaining: MAX_STATIC_RESOLUTION_STEPS };
    const baseFields = {
      name: decl.tableName,
      typeName: decl.typeName,
      idTypeName: decl.idTypeName,
      keyTypeName: decl.keyTypeName,
      keyInputTypeName: decl.keyInputTypeName,
      groupKeyTypeName: decl.groupKeyTypeName,
      valuesTypeName: decl.valuesTypeName,
      rowTypeName: decl.rowTypeName,
      idsConstName: decl.idsConstName,
      keysConstName: decl.keysConstName,
    };

    if (decl.kind === "constants") {
      const keyColumn = unquoteJsStringLiteral(decl.topLevelProps.get("keyColumn") ?? "") ?? "id";
      const valueColumn =
        unquoteJsStringLiteral(decl.topLevelProps.get("valueColumn") ?? "") ?? "value";
      const hasExplicitTypeCol = decl.topLevelProps.has("typeColumn");
      const hasUnits = decl.topLevelProps.has("units");
      const explicitTypeCol = hasExplicitTypeCol
        ? (unquoteJsStringLiteral(decl.topLevelProps.get("typeColumn") ?? "") ?? undefined)
        : undefined;
      const typeColumn = hasExplicitTypeCol ? explicitTypeCol : hasUnits ? "unit" : undefined;
      const devNoteColumn =
        unquoteJsStringLiteral(decl.topLevelProps.get("devNoteColumn") ?? "") ?? undefined;

      let unitsMap: Map<string, TableColumnSchema> | undefined;
      if (hasUnits) {
        const rawUnits = decl.topLevelProps.get("units")!;
        const resolvedUnits = resolveObjectPropsExpr(
          rawUnits,
          ctx,
          graph.entryMod,
          new Set(),
          0,
          budget,
        );
        if (resolvedUnits !== null) {
          const parsedUnits = new Map<string, TableColumnSchema>();
          for (const [unitName, prop] of resolvedUnits.props) {
            const parsedCol = parseStaticColumnCallInternal(
              prop.valueExpr,
              decl.tableName,
              tableIdByVar,
              ctx,
              prop.mod,
              new Set(),
              0,
              budget,
            );
            if (parsedCol !== null) parsedUnits.set(unitName, parsedCol.column);
          }
          if (
            parsedUnits.size > 0 &&
            resolvedUnits.complete &&
            parsedUnits.size === resolvedUnits.props.size
          ) {
            unitsMap = parsedUnits;
          }
        }
      }

      const rawValue = decl.topLevelProps.get("value");
      const valueDef =
        rawValue !== undefined
          ? parseStaticColumnCallInternal(
              rawValue,
              decl.tableName,
              tableIdByVar,
              ctx,
              graph.entryMod,
              new Set(),
              0,
              budget,
            )?.column
          : undefined;

      let entriesMap: Map<string, StaticConstantEntryRule> | undefined;
      if (decl.topLevelProps.has("entries")) {
        const rawEntries = decl.topLevelProps.get("entries")!;
        const resolvedEntries = resolveObjectPropsExpr(
          rawEntries,
          ctx,
          graph.entryMod,
          new Set(),
          0,
          budget,
        );
        if (resolvedEntries !== null) {
          const parsedEntries = new Map<string, StaticConstantEntryRule>();
          for (const [entryKey, prop] of resolvedEntries.props) {
            const unitName = resolveStringScalarExpr(
              prop.valueExpr,
              ctx,
              prop.mod,
              new Set(),
              0,
              budget,
            );
            if (unitName !== null) {
              parsedEntries.set(entryKey, { kind: "unit", unit: unitName });
              continue;
            }
            const entryCol = parseStaticColumnCallInternal(
              prop.valueExpr,
              decl.tableName,
              tableIdByVar,
              ctx,
              prop.mod,
              new Set(),
              0,
              budget,
            );
            if (entryCol !== null) {
              parsedEntries.set(entryKey, { kind: "column", column: entryCol.column });
            }
          }
          if (parsedEntries.size > 0) entriesMap = parsedEntries;
        }
      }

      const hasEntries = decl.topLevelProps.has("entries");
      const effectiveUnits =
        unitsMap ??
        (!hasUnits && (typeColumn !== undefined || hasEntries)
          ? BUILTIN_CONSTANT_UNIT_TYPES
          : undefined);
      const inferredValueType = (() => {
        if (valueDef !== undefined) return valueDef.tsType;
        if (typeColumn === undefined && !hasEntries) return "number";
        if (unitsMap !== undefined) {
          const types = [...new Set([...unitsMap.values()].map((u) => u.tsType))];
          if (types.length > 0) return types.join(" | ");
        }
        return "number | boolean | string";
      })();

      const columns = new Map<string, TableColumnSchema>();
      columns.set(keyColumn, { tsType: "RowId", isIdColumn: true });
      columns.set(valueColumn, { tsType: inferredValueType });
      if (typeColumn !== undefined) {
        const unitKeys =
          effectiveUnits !== undefined && effectiveUnits.size > 0
            ? [...effectiveUnits.keys()].map((k) => JSON.stringify(k)).join(" | ")
            : "string";
        columns.set(typeColumn, { tsType: unitKeys });
      }
      if (devNoteColumn !== undefined) {
        columns.set(devNoteColumn, { tsType: "never", devNote: true });
      }
      mutableSchemas.set(decl.tableName, {
        schema: {
          ...baseFields,
          mode: {
            kind: "constants",
            keyColumn,
            valueColumn,
            ...(typeColumn !== undefined ? { typeColumn } : {}),
          },
          columns,
          constants: {
            hasExplicitUnits: hasUnits,
            ...(unitsMap !== undefined ? { units: unitsMap } : {}),
            ...(valueDef !== undefined ? { valueDef } : {}),
            ...(entriesMap !== undefined ? { entries: entriesMap } : {}),
          },
        },
        refTargets: new Map(),
      });
      continue;
    }

    const colsRaw = decl.topLevelProps.get("columns");
    if (colsRaw === undefined) continue;
    const resolvedCols = resolveObjectPropsExpr(colsRaw, ctx, graph.entryMod, new Set(), 0, budget);
    if (resolvedCols === null) continue;
    const columns = new Map<string, TableColumnSchema>();
    const refTargets = new Map<string, string>();
    for (const [key, prop] of resolvedCols.props) {
      const parsedCol = parseStaticColumnCallInternal(
        prop.valueExpr,
        decl.tableName,
        tableIdByVar,
        ctx,
        prop.mod,
        new Set(),
        0,
        budget,
      );
      if (parsedCol !== null) {
        columns.set(key, parsedCol.column);
        if (parsedCol.refTargetTable !== undefined) {
          refTargets.set(key, parsedCol.refTargetTable);
        }
      }
    }
    if (resolvedCols.complete && columns.size === 0) continue;

    const groupCols = parseStringOrArrayOption(decl.topLevelProps.get("groupBy"));
    const keyCols = parseStringOrArrayOption(decl.topLevelProps.get("key"));
    let mode: StaticTableMode;
    if (groupCols !== undefined) {
      mode = { kind: "groupBy", columns: groupCols as readonly [string, ...string[]] };
    } else if (keyCols !== undefined) {
      mode =
        keyCols.length === 1
          ? { kind: "key", column: keyCols[0]! }
          : {
              kind: "compositeKey",
              columns: keyCols as readonly [string, string, ...string[]],
            };
    } else {
      mode = { kind: "key", column: "id" };
    }

    mutableSchemas.set(decl.tableName, {
      schema: {
        ...baseFields,
        mode,
        columns,
      },
      refTargets,
    });
  }

  // Propagate `isIntScalar` transitively across `col.ref(() => target)` columns (cycle-guarded).
  const isTableIntKey = (tableName: string, visiting = new Set<string>()): boolean => {
    if (visiting.has(tableName)) return false;
    const entry = mutableSchemas.get(tableName);
    if (entry === undefined || entry.schema.mode.kind !== "key") return false;
    const keyColName = entry.schema.mode.column;
    const keyCol = entry.schema.columns.get(keyColName);
    if (keyCol === undefined) return false;
    if (keyCol.isIntScalar === true) return true;
    const targetTable = entry.refTargets.get(keyColName);
    if (targetTable === undefined) return false;
    visiting.add(tableName);
    return isTableIntKey(targetTable, visiting);
  };

  for (const [, entry] of mutableSchemas) {
    for (const [colName, targetTable] of entry.refTargets) {
      if (!isTableIntKey(targetTable)) continue;
      const existing = entry.schema.columns.get(colName);
      if (existing !== undefined && existing.isIntScalar !== true) {
        entry.schema.columns.set(colName, { ...existing, isIntScalar: true });
      }
    }
  }

  const schemas = new Map<string, StaticTableSchema>();
  for (const [name, entry] of mutableSchemas) {
    schemas.set(name, entry.schema);
  }
  return schemas;
}
