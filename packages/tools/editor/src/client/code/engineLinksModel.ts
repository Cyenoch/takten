import {
  CONTENT_MAPPER_EXTENSIONS,
  parseCsvWithSpans,
  scanJsonObjectKeysDetailed,
} from "@takten/tools-host/contentMapper/protocol";
import type { TsCodeRefSnapshot } from "@takten/tools-host/lsp";

import type { I18nMeta, TableMeta } from "../../contentTypes";
import { t } from "../messages";

export interface LinkRange {
  readonly startLine: number;
  readonly startColumn: number;
  readonly endLine: number;
  readonly endColumn: number;
}

export type EngineLinkTarget =
  | {
      readonly kind: "table-row";
      readonly table: string;
      readonly file: string;
      readonly rowId: string;
      readonly column?: string;
      readonly range: LinkRange;
    }
  | {
      readonly kind: "table-column";
      readonly table: string;
      readonly file: string;
      readonly column: string;
      readonly range: LinkRange;
    }
  | {
      readonly kind: "message";
      readonly file: string;
      readonly key: string;
      readonly range: LinkRange;
    }
  | {
      readonly kind: "document";
      readonly file: string;
      readonly entityId?: string;
      readonly range: LinkRange;
    }
  | {
      readonly kind: "asset";
      readonly file: string;
      readonly asset: string;
      readonly range: LinkRange;
    };

export interface ComponentCodeLensTarget {
  readonly component: string;
  readonly line: number;
  readonly column: number;
  readonly usageCount: number;
}

export interface EngineLinkExtractionContext {
  readonly snapshot: TsCodeRefSnapshot | null;
  readonly documents: ReadonlySet<string>;
  readonly assets: ReadonlySet<string>;
  readonly assetsFolder: string;
  readonly tables: readonly TableMeta[];
  readonly i18n: I18nMeta | null;
}

export interface EngineHoverContext {
  readonly mainTables: Readonly<Record<string, unknown>>;
  readonly runtimeMessages: Readonly<Record<string, Readonly<Record<string, string>>>>;
  readonly sourceLocale: string | null;
  readonly documentEntityCount: (file: string) => number;
}

export const ENGINE_LINK_SCHEME = "takten-visual";

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    const ch = text.charCodeAt(i);
    if (ch === 10) starts.push(i + 1);
    else if (ch === 13) {
      if (i + 1 < text.length && text.charCodeAt(i + 1) === 10) i++;
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineColumn(
  lineStarts: readonly number[],
  offset: number,
  textLength: number,
): { readonly line: number; readonly column: number } {
  const clamped = Math.max(0, Math.min(textLength, offset));
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineStarts[mid]! <= clamped) lo = mid;
    else hi = mid - 1;
  }
  return {
    line: lo + 1,
    column: clamped - lineStarts[lo]! + 1,
  };
}

interface StringLiteralSpan {
  readonly value: string;
  readonly contentStart: number;
  readonly contentEnd: number;
}

function scanSingleLineStringLiterals(text: string): readonly StringLiteralSpan[] {
  const out: StringLiteralSpan[] = [];
  const len = text.length;
  let i = 0;
  while (i < len) {
    const ch = text.charCodeAt(i);
    // Line comment //
    if (ch === 47 && i + 1 < len && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < len && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
      continue;
    }
    // Block comment /* ... */
    if (ch === 47 && i + 1 < len && text.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i + 1 < len && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) i++;
      i += 2;
      continue;
    }
    // String literal "..." or '...'
    if (ch === 34 || ch === 39) {
      const quote = ch;
      const contentStart = i + 1;
      let j = contentStart;
      let hasEscape = false;
      let closed = false;
      while (j < len) {
        const c = text.charCodeAt(j);
        if (c === 10 || c === 13) break;
        if (c === 92) {
          hasEscape = true;
          j += 2;
          continue;
        }
        if (c === quote) {
          closed = true;
          break;
        }
        j++;
      }
      if (closed && !hasEscape && j > contentStart) {
        out.push({
          value: text.slice(contentStart, j),
          contentStart,
          contentEnd: j,
        });
      }
      i = closed ? j + 1 : j;
      continue;
    }
    i++;
  }
  return out;
}

/** Extracts Code -> Visual link targets (table rows/cols, i18n keys, scenes/prefabs, and assets). */
export function extractEngineLinks(
  file: string,
  text: string,
  ctx: EngineLinkExtractionContext,
): readonly EngineLinkTarget[] {
  const lineStarts = computeLineStarts(text);
  const textLen = text.length;
  const tableFileByName = new Map(ctx.tables.map((t) => [t.name, t.file]));
  const links: EngineLinkTarget[] = [];
  const occupied = new Set<string>();

  if (ctx.snapshot) {
    for (const site of ctx.snapshot.sites) {
      if (site.location.file !== file) continue;
      if (site.startOffset < 0 || site.endOffset <= site.startOffset || site.endOffset > textLen) {
        continue;
      }
      const start = offsetToLineColumn(lineStarts, site.startOffset, textLen);
      const end = offsetToLineColumn(lineStarts, site.endOffset, textLen);
      const range: LinkRange = {
        startLine: start.line,
        startColumn: start.column,
        endLine: end.line,
        endColumn: end.column,
      };
      const key = `${range.startLine}:${range.startColumn}:${range.endLine}:${range.endColumn}`;

      if (site.target.kind === "table-row") {
        const tableFile = tableFileByName.get(site.target.table);
        if (!tableFile) continue;
        occupied.add(key);
        links.push({
          kind: "table-row",
          table: site.target.table,
          file: tableFile,
          rowId: site.target.key,
          range,
        });
      } else if (site.target.kind === "table-column") {
        const tableFile = tableFileByName.get(site.target.table);
        if (!tableFile) continue;
        occupied.add(key);
        links.push({
          kind: "table-column",
          table: site.target.table,
          file: tableFile,
          column: site.target.column,
          range,
        });
      } else if (site.target.kind === "message" && ctx.i18n) {
        occupied.add(key);
        links.push({
          kind: "message",
          file: ctx.i18n.sourceFile,
          key: site.target.key,
          range,
        });
      }
    }
  }

  for (const lit of scanSingleLineStringLiterals(text)) {
    const start = offsetToLineColumn(lineStarts, lit.contentStart, textLen);
    const end = offsetToLineColumn(lineStarts, lit.contentEnd, textLen);
    const range: LinkRange = {
      startLine: start.line,
      startColumn: start.column,
      endLine: end.line,
      endColumn: end.column,
    };
    const key = `${range.startLine}:${range.startColumn}:${range.endLine}:${range.endColumn}`;
    if (occupied.has(key)) continue;

    if (ctx.documents.has(lit.value)) {
      occupied.add(key);
      links.push({ kind: "document", file: lit.value, range });
      continue;
    }
    if (!lit.value.endsWith(".prefab") && ctx.documents.has(`${lit.value}.prefab`)) {
      occupied.add(key);
      links.push({ kind: "document", file: `${lit.value}.prefab`, range });
      continue;
    }
    if (!lit.value.endsWith(".scene") && ctx.documents.has(`${lit.value}.scene`)) {
      occupied.add(key);
      links.push({ kind: "document", file: `${lit.value}.scene`, range });
      continue;
    }

    if (ctx.assets.has(lit.value)) {
      occupied.add(key);
      links.push({
        kind: "asset",
        file: ctx.assetsFolder + lit.value,
        asset: lit.value,
        range,
      });
      continue;
    }
    if (ctx.assetsFolder && lit.value.startsWith(ctx.assetsFolder)) {
      const rel = lit.value.slice(ctx.assetsFolder.length);
      if (ctx.assets.has(rel)) {
        occupied.add(key);
        links.push({ kind: "asset", file: lit.value, asset: rel, range });
      }
    }
  }

  return links;
}

export function encodeEngineLinkUri(link: EngineLinkTarget): string {
  const params = new URLSearchParams({
    kind: link.kind,
    file: link.file,
    sl: String(link.range.startLine),
    sc: String(link.range.startColumn),
    el: String(link.range.endLine),
    ec: String(link.range.endColumn),
  });
  if (link.kind === "table-row") {
    params.set("table", link.table);
    params.set("rowId", link.rowId);
    if (link.column !== undefined) params.set("column", link.column);
  } else if (link.kind === "table-column") {
    params.set("table", link.table);
    params.set("column", link.column);
  } else if (link.kind === "message") {
    params.set("key", link.key);
  } else if (link.kind === "document") {
    if (link.entityId !== undefined) params.set("entityId", link.entityId);
  } else if (link.kind === "asset") {
    params.set("asset", link.asset);
  }
  return `${ENGINE_LINK_SCHEME}://open?${params.toString()}`;
}

export function parseEngineLinkUri(rawUri: string): EngineLinkTarget | null {
  let url: URL;
  try {
    url = new URL(rawUri);
  } catch {
    return null;
  }
  if (url.protocol !== `${ENGINE_LINK_SCHEME}:`) return null;
  const p = url.searchParams;
  const kind = p.get("kind");
  const file = p.get("file");
  if (!kind || !file) return null;
  const range: LinkRange = {
    startLine: Number(p.get("sl") ?? "1"),
    startColumn: Number(p.get("sc") ?? "1"),
    endLine: Number(p.get("el") ?? "1"),
    endColumn: Number(p.get("ec") ?? "1"),
  };
  switch (kind) {
    case "table-row": {
      const table = p.get("table");
      const rowId = p.get("rowId");
      const column = p.get("column");
      return table && rowId
        ? { kind, table, file, rowId, ...(column !== null ? { column } : {}), range }
        : null;
    }
    case "table-column": {
      const table = p.get("table");
      const column = p.get("column");
      return table && column ? { kind, table, file, column, range } : null;
    }
    case "message": {
      const key = p.get("key");
      return key !== null ? { kind, file, key, range } : null;
    }
    case "document": {
      const entityId = p.get("entityId");
      return { kind, file, ...(entityId !== null ? { entityId } : {}), range };
    }
    case "asset": {
      const asset = p.get("asset");
      return asset ? { kind, file, asset, range } : null;
    }
    default:
      return null;
  }
}

/** Formats concise Markdown hover information for an engine link target. */
export function formatEngineHoverMarkdown(link: EngineLinkTarget, ctx: EngineHoverContext): string {
  switch (link.kind) {
    case "table-row": {
      const tableObj = Object.hasOwn(ctx.mainTables, link.table)
        ? (ctx.mainTables[link.table] as Readonly<Record<string, unknown>> | undefined)
        : undefined;
      const rowVal =
        tableObj && Object.hasOwn(tableObj, link.rowId) ? tableObj[link.rowId] : undefined;
      if (rowVal && typeof rowVal === "object") {
        const preview = Object.entries(rowVal as Record<string, unknown>)
          .slice(0, 6)
          .map(([k, v]) => `- \`${k}\`: ${JSON.stringify(v)}`)
          .join("\n");
        return `**Table Row** \`${link.table}.${link.rowId}\` (${link.file})\n\n${preview}`;
      }
      return `**Table Row** \`${link.table}.${link.rowId}\` (${link.file})`;
    }
    case "table-column":
      return `**Table Column** \`${link.table}.${link.column}\` (${link.file})`;
    case "message": {
      const lines: string[] = [`**Message Key** \`${link.key}\``];
      if (ctx.sourceLocale && Object.hasOwn(ctx.runtimeMessages, ctx.sourceLocale)) {
        const srcText = ctx.runtimeMessages[ctx.sourceLocale]?.[link.key];
        if (srcText !== undefined) lines.push(`- ${ctx.sourceLocale}: ${srcText}`);
      }
      for (const [locale, map] of Object.entries(ctx.runtimeMessages)) {
        if (locale === ctx.sourceLocale) continue;
        if (Object.hasOwn(map, link.key)) {
          lines.push(`- ${locale}: ${map[link.key]}`);
        }
      }
      return lines.join("\n");
    }
    case "document": {
      const count = ctx.documentEntityCount(link.file);
      return `**Scene/Prefab** \`${link.file}\` (${count} ${count === 1 ? "entity" : "entities"})`;
    }
    case "asset":
      return `**Project Asset** \`${link.file}\``;
  }
}

const DEFINE_COMPONENT_RE = /\bdefineComponent\s*\(\s*(["'])([A-Za-z0-9_.-]+)\1/g;

/** Finds `defineComponent("Name", ...)` declarations for inline CodeLens usage links. */
export function extractComponentCodeLenses(
  text: string,
  registeredComponents: ReadonlySet<string>,
  countUsages: (component: string) => number,
): readonly ComponentCodeLensTarget[] {
  const lineStarts = computeLineStarts(text);
  const out: ComponentCodeLensTarget[] = [];
  DEFINE_COMPONENT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DEFINE_COMPONENT_RE.exec(text)) !== null) {
    const component = match[2]!;
    if (!registeredComponents.has(component)) continue;
    const pos = offsetToLineColumn(lineStarts, match.index, text.length);
    out.push({
      component,
      line: pos.line,
      column: pos.column,
      usageCount: countUsages(component),
    });
  }
  return out;
}

/** Locates the 1-based line and column of a JSON property key (e.g. entity ID or message key). */
export function locateJsonLineForKey(
  text: string,
  key: string,
): { readonly line: number; readonly column: number } | null {
  const needle = JSON.stringify(key);
  const lines = text.split(/\r\n|\n|\r/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const idx = line.indexOf(needle);
    if (idx < 0) continue;
    const after = line.slice(idx + needle.length).trimStart();
    if (after.startsWith(":")) {
      return { line: i + 1, column: idx + 1 };
    }
  }
  return null;
}

export type VisualNavigationHost = {
  canOpen(file: string): boolean;
  goTo(file: string, entities: readonly string[]): void;
  focusCell(file: string, rowId?: string, column?: string): void;
  focusAsset(file: string): void;
};

export type VisualTargetOpenOutcome =
  { readonly ok: true } | { readonly ok: false; readonly reason: string };

const RESERVED_PREFIXES = [".takten/", ".git/", "node_modules/", "dist/", "releases/", "engine/"];
const STRICTLY_BLOCKED_SOURCE_PREFIXES = [".git/", "releases/"];

export function contentExtensionOf(
  file: string,
): (typeof CONTENT_MAPPER_EXTENSIONS)[number] | null {
  const lower = file.toLowerCase();
  for (const ext of CONTENT_MAPPER_EXTENSIONS) {
    if (lower.endsWith(ext)) return ext;
  }
  return null;
}

/** Client-side project-path boundary validation before requesting server `pathPolicy` verification. */
export function validateReverseTargetPath(
  rawFile: string,
  options?: {
    readonly requireContentExtension?: boolean;
    readonly allowReadonlySourcePrefixes?: boolean;
  },
):
  | { readonly ok: true; readonly canonical: string }
  | {
      readonly ok: false;
      readonly reason: "invalid-path" | "unsupported-extension";
      readonly message: string;
    } {
  const normalized = rawFile.replace(/^\/+/, "");
  if (
    normalized.length === 0 ||
    rawFile.startsWith("/") ||
    rawFile.includes("\\") ||
    rawFile.includes("\0") ||
    /^[A-Za-z]:/.test(rawFile)
  ) {
    return {
      ok: false,
      reason: "invalid-path",
      message: t.code.reverseJumpInvalidPath(rawFile),
    };
  }
  const segments = normalized.split("/");
  if (segments.some((s) => s.length === 0 || s === "." || s === "..")) {
    return {
      ok: false,
      reason: "invalid-path",
      message: t.code.reverseJumpInvalidPath(rawFile),
    };
  }
  const folded = normalized.toLowerCase();
  const blockedPrefixes = options?.allowReadonlySourcePrefixes
    ? STRICTLY_BLOCKED_SOURCE_PREFIXES
    : RESERVED_PREFIXES;
  for (const prefix of blockedPrefixes) {
    const exact = prefix.slice(0, -1);
    if (folded === exact || folded.startsWith(prefix)) {
      return {
        ok: false,
        reason: "invalid-path",
        message: t.code.reverseJumpInvalidPath(rawFile),
      };
    }
  }
  if (options?.requireContentExtension !== false && contentExtensionOf(normalized) === null) {
    return {
      ok: false,
      reason: "unsupported-extension",
      message: t.code.reverseJumpUnsupportedTarget(normalized),
    };
  }
  return { ok: true, canonical: normalized };
}

function lineColumnToOffset(
  lineStarts: readonly number[],
  textLength: number,
  line: number,
  column: number,
): number {
  const lineIdx = Math.max(0, Math.min(lineStarts.length - 1, line - 1));
  const lineStart = lineStarts[lineIdx]!;
  const nextStart = lineIdx + 1 < lineStarts.length ? lineStarts[lineIdx + 1]! : textLength;
  return Math.max(lineStart, Math.min(nextStart, lineStart + Math.max(0, column - 1)));
}

function spanToLinkRange(
  lineStarts: readonly number[],
  textLength: number,
  start: number,
  length: number,
): LinkRange {
  const s = offsetToLineColumn(lineStarts, start, textLength);
  const e = offsetToLineColumn(lineStarts, start + Math.max(0, length), textLength);
  return { startLine: s.line, startColumn: s.column, endLine: e.line, endColumn: e.column };
}

function tableNameFromCsvPath(file: string): string {
  const slash = file.lastIndexOf("/");
  const base = slash >= 0 ? file.slice(slash + 1) : file;
  return base.toLowerCase().endsWith(".csv") ? base.slice(0, -4) : base;
}

/**
 * Resolves a Code -> Visual target inside one of the 4 unified Takten content extensions
 * (`.csv`, `.messages`, `.scene`, `.prefab`), rejecting malformed files or unsupported targets.
 */
export function resolveVisualTargetFromContent(params: {
  readonly file: string;
  readonly text: string;
  readonly line?: number;
  readonly column?: number;
  readonly documents?: ReadonlySet<string>;
}):
  | { readonly ok: true; readonly target: EngineLinkTarget }
  | {
      readonly ok: false;
      readonly reason: "invalid-path" | "unsupported-target" | "malformed-content";
      readonly message: string;
    } {
  const pathCheck = validateReverseTargetPath(params.file);
  if (!pathCheck.ok) {
    return {
      ok: false,
      reason: pathCheck.reason === "invalid-path" ? "invalid-path" : "unsupported-target",
      message: pathCheck.message,
    };
  }
  const file = pathCheck.canonical;
  const ext = contentExtensionOf(file);
  if (ext === null) {
    return {
      ok: false,
      reason: "unsupported-target",
      message: t.code.reverseJumpUnsupportedTarget(file),
    };
  }

  if (params.documents !== undefined && !params.documents.has(file)) {
    return {
      ok: false,
      reason: "unsupported-target",
      message: t.code.reverseJumpUnsupportedTarget(file),
    };
  }

  const lineStarts = computeLineStarts(params.text);
  const textLen = params.text.length;
  const targetLine = params.line ?? 1;
  const targetCol = params.column ?? 1;
  const offset = lineColumnToOffset(lineStarts, textLen, targetLine, targetCol);
  const defaultRange: LinkRange = {
    startLine: targetLine,
    startColumn: targetCol,
    endLine: targetLine,
    endColumn: targetCol,
  };

  if (ext === ".csv") {
    const parsed = parseCsvWithSpans(params.text);
    if (parsed.error) {
      return {
        ok: false,
        reason: "malformed-content",
        message: t.code.reverseJumpMalformedFile(file, parsed.error.messageText),
      };
    }
    const header = parsed.rows[0];
    if (!header || header.length === 0) {
      return {
        ok: false,
        reason: "malformed-content",
        message: t.code.reverseJumpMalformedFile(file, "CSV is missing a header row"),
      };
    }
    const table = tableNameFromCsvPath(file);
    const idColIdx = Math.max(
      0,
      header.findIndex((c) => c.value === "id"),
    );

    if (params.line === 1) {
      const hitHeader =
        header.find((c) => offset >= c.start && offset <= c.start + Math.max(1, c.length)) ??
        header[0]!;
      const colName = hitHeader.value.trim();
      if (!colName) {
        return {
          ok: false,
          reason: "malformed-content",
          message: t.code.reverseJumpMalformedFile(file, "CSV header column name cannot be empty"),
        };
      }
      return {
        ok: true,
        target: {
          kind: "table-column",
          table,
          file,
          column: colName,
          range: spanToLinkRange(lineStarts, textLen, hitHeader.start, hitHeader.length),
        },
      };
    }

    const dataRows = parsed.rows.slice(1);
    let matchedRow = dataRows.find((cells) => {
      if (cells.length === 0) return false;
      const firstLine = offsetToLineColumn(lineStarts, cells[0]!.start, textLen).line;
      const lastCell = cells[cells.length - 1]!;
      const lastLine = offsetToLineColumn(
        lineStarts,
        lastCell.start + lastCell.length,
        textLen,
      ).line;
      return targetLine >= firstLine && targetLine <= lastLine;
    });
    if (!matchedRow && params.line === undefined) {
      matchedRow = dataRows[0];
    }

    if (matchedRow) {
      const idCell = matchedRow[idColIdx] ?? matchedRow[0];
      const rowId = idCell?.value ?? "";
      if (rowId.length > 0) {
        let column: string | undefined;
        if (params.column !== undefined) {
          const hitCellIdx = matchedRow.findIndex(
            (c) => offset >= c.start && offset <= c.start + c.length,
          );
          if (hitCellIdx >= 0 && hitCellIdx !== idColIdx) {
            const colHeader = header[hitCellIdx]?.value.trim();
            if (colHeader) column = colHeader;
          }
        }
        return {
          ok: true,
          target: {
            kind: "table-row",
            table,
            file,
            rowId,
            ...(column !== undefined ? { column } : {}),
            range: idCell
              ? spanToLinkRange(lineStarts, textLen, idCell.start, idCell.length)
              : defaultRange,
          },
        };
      }
    }

    const fallbackCol = header[idColIdx]?.value.trim() || header[0]!.value.trim();
    if (!fallbackCol) {
      return {
        ok: false,
        reason: "malformed-content",
        message: t.code.reverseJumpMalformedFile(file, "CSV has no valid column names"),
      };
    }
    return {
      ok: true,
      target: {
        kind: "table-column",
        table,
        file,
        column: fallbackCol,
        range: spanToLinkRange(lineStarts, textLen, header[0]!.start, header[0]!.length),
      },
    };
  }

  let jsonDoc: unknown;
  try {
    const cleanJson = params.text.charCodeAt(0) === 0xfeff ? params.text.slice(1) : params.text;
    jsonDoc = JSON.parse(cleanJson);
  } catch (error) {
    return {
      ok: false,
      reason: "malformed-content",
      message: t.code.reverseJumpMalformedFile(
        file,
        error instanceof Error ? error.message : String(error),
      ),
    };
  }
  if (typeof jsonDoc !== "object" || jsonDoc === null || Array.isArray(jsonDoc)) {
    return {
      ok: false,
      reason: "malformed-content",
      message: t.code.reverseJumpMalformedFile(file, "Root value must be a JSON object"),
    };
  }

  if (ext === ".messages") {
    const scanned = scanJsonObjectKeysDetailed(params.text);
    let matchedKey: string | undefined;
    let matchedSpan: { readonly start: number; readonly length: number } | undefined;
    for (const [k, span] of scanned.spans) {
      const endOffset =
        span.valueStart !== undefined && span.valueLength !== undefined
          ? span.valueStart + span.valueLength
          : span.start + span.length;
      if (offset >= span.start && offset <= endOffset) {
        matchedKey = k;
        matchedSpan = span;
        break;
      }
      const keyLine = offsetToLineColumn(lineStarts, span.start, textLen).line;
      if (params.line !== undefined && keyLine === params.line) {
        matchedKey = k;
        matchedSpan = span;
        break;
      }
    }
    if (matchedKey === undefined) {
      const firstKey = Object.keys(jsonDoc as Record<string, unknown>)[0] ?? "";
      matchedKey = firstKey;
      matchedSpan = scanned.spans.get(firstKey);
    }
    return {
      ok: true,
      target: {
        kind: "message",
        file,
        key: matchedKey,
        range: matchedSpan
          ? spanToLinkRange(lineStarts, textLen, matchedSpan.start, matchedSpan.length)
          : defaultRange,
      },
    };
  }

  // .scene / .prefab
  const entitiesObj = (jsonDoc as { readonly entities?: unknown }).entities;
  if (typeof entitiesObj !== "object" || entitiesObj === null || Array.isArray(entitiesObj)) {
    return {
      ok: false,
      reason: "malformed-content",
      message: t.code.reverseJumpMalformedFile(file, "Missing valid entities object"),
    };
  }
  const scannedEntities = scanJsonObjectKeysDetailed(params.text, "entities");
  let entityId: string | undefined;
  let entitySpan: { readonly start: number; readonly length: number } | undefined;
  for (const [id, span] of scannedEntities.spans) {
    if (!Object.hasOwn(entitiesObj, id)) continue;
    const valEnd =
      span.valueStart !== undefined && span.valueLength !== undefined
        ? span.valueStart + span.valueLength
        : span.start + span.length;
    if (offset >= span.start && offset <= valEnd) {
      entityId = id;
      entitySpan = span;
      break;
    }
    const keyLine = offsetToLineColumn(lineStarts, span.start, textLen).line;
    if (params.line !== undefined && keyLine === params.line) {
      entityId = id;
      entitySpan = span;
      break;
    }
  }
  return {
    ok: true,
    target: {
      kind: "document",
      file,
      ...(entityId !== undefined ? { entityId } : {}),
      range: entitySpan
        ? spanToLinkRange(lineStarts, textLen, entitySpan.start, entitySpan.length)
        : defaultRange,
    },
  };
}

/** Routes a Code -> Visual engine link target to the corresponding editor workspace view. */
export function openVisualEngineTarget(
  link: EngineLinkTarget,
  nav: VisualNavigationHost,
  enterVisualMode: () => void,
): VisualTargetOpenOutcome {
  const pathCheck = validateReverseTargetPath(link.file, {
    requireContentExtension: link.kind !== "asset",
  });
  if (!pathCheck.ok) {
    return { ok: false, reason: pathCheck.message };
  }
  if (link.kind !== "asset" && !nav.canOpen(link.file)) {
    return { ok: false, reason: t.code.reverseJumpUnsupportedTarget(link.file) };
  }
  enterVisualMode();
  switch (link.kind) {
    case "table-row":
      nav.focusCell(link.file, link.rowId, link.column);
      return { ok: true };
    case "table-column":
      nav.focusCell(link.file, undefined, link.column);
      return { ok: true };
    case "message":
      nav.focusCell(link.file, link.key.length > 0 ? link.key : undefined);
      return { ok: true };
    case "document":
      nav.goTo(link.file, link.entityId ? [link.entityId] : []);
      return { ok: true };
    case "asset":
      nav.focusAsset(link.file);
      return { ok: true };
  }
}

export type ReverseNavigationState =
  | { readonly status: "idle" }
  | {
      readonly status: "resolving";
      readonly epoch: number;
      readonly file: string;
      readonly mode: "visual" | "source";
      readonly line?: number;
      readonly column?: number;
    }
  | {
      readonly status: "navigated";
      readonly epoch: number;
      readonly target:
        | { readonly mode: "visual"; readonly link: EngineLinkTarget }
        | {
            readonly mode: "source";
            readonly file: string;
            readonly line?: number;
            readonly column?: number;
          };
    }
  | {
      readonly status: "error";
      readonly epoch: number;
      readonly file: string;
      readonly message: string;
    };

export type ReverseJumpOutcome =
  | {
      readonly status: "navigated";
      readonly mode: "visual" | "source";
      readonly target?: EngineLinkTarget;
    }
  | { readonly status: "cancelled" }
  | { readonly status: "error"; readonly message: string };

export interface ReverseNavigationHost {
  readonly visualNav: VisualNavigationHost;
  readonly getOpenDocuments: () => ReadonlySet<string> | undefined;
  readonly getDirtyBufferText: (file: string) => string | undefined;
  readonly readTargetFile: (
    file: string,
    signal: AbortSignal,
  ) => Promise<{ readonly text: string; readonly binary: boolean }>;
  readonly openSourceFile: (
    file: string,
    line: number | undefined,
    column: number | undefined,
    signal: AbortSignal,
  ) => Promise<void>;
  readonly handoffCleanManagedTabs: () => Promise<void>;
  readonly enterVisualMode: () => void;
  readonly notifyError: (title: string, description: string) => void;
}

/**
 * Epoch + AbortSignal state machine guarding Code -> Visual and Alt source-mode reverse jumps
 * against stale overwrites, post-dispose mutations, missing/malformed targets, and path escapes.
 */
export class ReverseNavigationController {
  private currentState: ReverseNavigationState = { status: "idle" };
  private epoch = 0;
  private activeAbort: AbortController | null = null;
  private disposed = false;

  constructor(private readonly host: ReverseNavigationHost) {}

  get state(): ReverseNavigationState {
    return this.currentState;
  }

  cancel(): void {
    this.epoch += 1;
    this.activeAbort?.abort();
    this.activeAbort = null;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.cancel();
  }

  async jump(request: {
    readonly file: string;
    readonly line?: number;
    readonly column?: number;
    readonly mode?: "visual" | "source";
  }): Promise<ReverseJumpOutcome> {
    if (this.disposed) {
      return { status: "cancelled" };
    }
    this.activeAbort?.abort();
    const myEpoch = ++this.epoch;
    const ac = new AbortController();
    this.activeAbort = ac;

    const mode = request.mode ?? "visual";
    const isContent = contentExtensionOf(request.file) !== null;
    const effectiveMode: "visual" | "source" = mode === "visual" && isContent ? "visual" : "source";

    const fail = (message: string): ReverseJumpOutcome => {
      if (this.disposed || myEpoch !== this.epoch || ac.signal.aborted) {
        return { status: "cancelled" };
      }
      this.activeAbort = null;
      this.currentState = { status: "error", epoch: myEpoch, file: request.file, message };
      this.host.notifyError(t.code.reverseJumpFailedTitle, message);
      return { status: "error", message };
    };

    const isStale = () => this.disposed || myEpoch !== this.epoch || ac.signal.aborted;

    const clientPathCheck = validateReverseTargetPath(request.file, {
      requireContentExtension: effectiveMode === "visual",
      allowReadonlySourcePrefixes: effectiveMode === "source" && !isContent,
    });
    if (!clientPathCheck.ok) {
      return fail(clientPathCheck.message);
    }
    const targetFile = clientPathCheck.canonical;

    this.currentState = {
      status: "resolving",
      epoch: myEpoch,
      file: targetFile,
      mode: effectiveMode,
      ...(request.line !== undefined ? { line: request.line } : {}),
      ...(request.column !== undefined ? { column: request.column } : {}),
    };

    if (effectiveMode === "source") {
      try {
        await this.host.openSourceFile(targetFile, request.line, request.column, ac.signal);
      } catch (error) {
        if (isStale()) return { status: "cancelled" };
        const msg = error instanceof Error ? error.message : String(error);
        return fail(t.code.reverseJumpReadFailed(targetFile, msg));
      }
      if (isStale()) return { status: "cancelled" };
      this.activeAbort = null;
      this.currentState = {
        status: "navigated",
        epoch: myEpoch,
        target: {
          mode: "source",
          file: targetFile,
          ...(request.line !== undefined ? { line: request.line } : {}),
          ...(request.column !== undefined ? { column: request.column } : {}),
        },
      };
      return { status: "navigated", mode: "source" };
    }

    // Visual target: authorize against server pathPolicy (`/_editor/code/read` with AbortSignal),
    // resolve cell/key/entity using unsaved dirty buffer if any (else server text), verify visual host,
    // then hand off clean tabs and enter visual view.
    let readResult: { readonly text: string; readonly binary: boolean };
    try {
      readResult = await this.host.readTargetFile(targetFile, ac.signal);
    } catch (error) {
      if (isStale()) return { status: "cancelled" };
      const msg = error instanceof Error ? error.message : String(error);
      return fail(t.code.reverseJumpReadFailed(targetFile, msg));
    }
    if (isStale()) return { status: "cancelled" };
    if (readResult.binary) {
      return fail(t.code.reverseJumpMalformedFile(targetFile, "File is binary"));
    }

    const effectiveText = this.host.getDirtyBufferText(targetFile) ?? readResult.text;
    const resolved = resolveVisualTargetFromContent({
      file: targetFile,
      text: effectiveText,
      line: request.line,
      column: request.column,
      documents: this.host.getOpenDocuments(),
    });
    if (!resolved.ok) {
      return fail(resolved.message);
    }

    await this.host.handoffCleanManagedTabs().catch(() => undefined);
    if (isStale()) return { status: "cancelled" };

    const openRes = openVisualEngineTarget(
      resolved.target,
      this.host.visualNav,
      this.host.enterVisualMode,
    );
    if (!openRes.ok) {
      return fail(openRes.reason);
    }

    this.activeAbort = null;
    this.currentState = {
      status: "navigated",
      epoch: myEpoch,
      target: { mode: "visual", link: resolved.target },
    };
    return { status: "navigated", mode: "visual", target: resolved.target };
  }
}

/** Locates the 1-based line and column of a CSV row by its first-column ID. */
export function locateCsvLineForRowId(
  text: string,
  rowId: string,
): { readonly line: number; readonly column: number } | null {
  const lines = text.split(/\r\n|\n|\r/);
  const quoted = `"${rowId.replaceAll('"', '""')}"`;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (
      line === rowId ||
      line.startsWith(`${rowId},`) ||
      line === quoted ||
      line.startsWith(`${quoted},`)
    ) {
      return { line: i + 1, column: 1 };
    }
  }
  return null;
}
