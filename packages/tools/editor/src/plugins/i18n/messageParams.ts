import {
  extractParamContract,
  isParamKindAssignable,
  parseMessage,
  type MessageParamContract,
  type ParamKind,
} from "@takten/i18n/compiler";

const FORMAT_STYLES: Readonly<Record<"number" | "date" | "time", ReadonlySet<string>>> = {
  number: new Set(["integer", "percent"]),
  date: new Set(["short", "medium", "long"]),
  time: new Set(["short", "medium"]),
};

const WORD_RE = /^[\w.=-]+/;
const ESCAPED_ICU_RE = /^'([{}#])'/;

export interface TextRange {
  readonly start: number;
  readonly end: number;
}

export interface ScannedParamSpan extends TextRange {
  readonly name: string;
  readonly localKind: ParamKind;
}

export type InlineParamStatus = "declared" | "unknown" | "incompatible";

export interface InlineParamToken extends TextRange {
  readonly name: string;
  readonly kind: ParamKind;
  readonly expectedKind?: ParamKind;
  readonly status: InlineParamStatus;
  readonly tooltip: string;
}

export interface MissingParamInfo {
  readonly name: string;
  readonly kind: ParamKind;
}

export interface MessageParamAnalysis {
  readonly tokens: readonly InlineParamToken[];
  readonly missingParams: readonly MissingParamInfo[];
  readonly usedParams: ReadonlySet<string>;
}

export interface InlineTextRun {
  readonly text: string;
  readonly highlighted: boolean;
}

export type InlineMessageSegment =
  | { readonly kind: "text"; readonly text: string; readonly highlighted: boolean }
  | {
      readonly kind: "param";
      readonly token: InlineParamToken;
      readonly runs: readonly InlineTextRun[];
    };

export interface TextAreaLike {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
  focus(options?: { readonly preventScroll?: boolean }): void;
  setSelectionRange(start: number, end: number): void;
}

function mergeLocalKind(a: ParamKind, b: ParamKind): ParamKind | undefined {
  if (a === b) return a;
  if (a === "text" && (b === "number" || b === "select")) return b;
  if (b === "text" && (a === "number" || a === "select")) return a;
  return undefined;
}

/**
 * Scans ICU placeholder spans in `text` using the exact same grammar rules as `@takten/i18n`'s
 * `parseMessage` (respecting `'{'`/`'}'`/`'#'` escapes, whitespace inside `{ name }`, typed
 * formats, `plural`/`select` branches, and `#` count references).
 *
 * Malformed `{...}` blocks roll back cleanly without throwing or dropping surrounding spans.
 */
export function scanMessageParamSpans(text: string): readonly ScannedParamSpan[] {
  let at = 0;
  const spans: ScannedParamSpan[] = [];

  const skipSpace = (): void => {
    while (at < text.length && /\s/.test(text.charAt(at))) at += 1;
  };

  const readWord = (): string | null => {
    skipSpace();
    const found = WORD_RE.exec(text.slice(at))?.[0];
    if (!found) return null;
    at += found.length;
    skipSpace();
    return found;
  };

  const scanBody = (nested: boolean, countParam: string | undefined): void => {
    while (at < text.length) {
      if (ESCAPED_ICU_RE.test(text.slice(at, at + 3))) {
        at += 3;
        continue;
      }
      const ch = text.charAt(at);
      if (ch === "{") {
        const savedAt = at;
        const savedLen = spans.length;
        if (!scanArgument(countParam)) {
          spans.length = savedLen;
          at = savedAt + 1;
        }
      } else if (ch === "}") {
        if (nested) return;
        at += 1;
      } else if (ch === "#" && countParam !== undefined) {
        spans.push({ start: at, end: at + 1, name: countParam, localKind: "number" });
        at += 1;
      } else {
        at += 1;
      }
    }
  };

  const skipBalancedBlock = (): void => {
    let depth = 1;
    while (at < text.length && depth > 0) {
      if (ESCAPED_ICU_RE.test(text.slice(at, at + 3))) {
        at += 3;
        continue;
      }
      const ch = text.charAt(at);
      if (ch === "{") depth += 1;
      else if (ch === "}") depth -= 1;
      at += 1;
    }
  };

  const scanArgument = (outerCount: string | undefined): boolean => {
    const argStart = at;
    at += 1;
    skipSpace();
    const nameStart = at;
    const name = readWord();
    if (name === null) return false;
    const nameEnd = nameStart + name.length;

    if (text.charAt(at) === "}") {
      at += 1;
      spans.push({ start: argStart, end: at, name, localKind: "text" });
      return true;
    }
    if (text.charAt(at) !== ",") return false;
    at += 1;

    const kind = readWord();
    if (kind === null) return false;

    if (kind === "number" || kind === "date" || kind === "time") {
      if (text.charAt(at) === ",") {
        at += 1;
        const style = readWord();
        if (style === null || !FORMAT_STYLES[kind].has(style)) return false;
      }
      if (text.charAt(at) !== "}") return false;
      at += 1;
      const localKind: ParamKind = kind === "number" ? "number" : "date";
      spans.push({ start: argStart, end: at, name, localKind });
      return true;
    }

    if (kind !== "plural" && kind !== "select") {
      // Unsupported ICU kinds with arguments/branches (e.g. `selectordinal`) must not roll back
      // and leak branch bodies like `{1st}` or `{other}` as top-level `{param}` tokens.
      if (text.charAt(at) === "," || text.charAt(at) === "}") {
        skipBalancedBlock();
        return true;
      }
      return false;
    }
    if (text.charAt(at) !== ",") return false;
    at += 1;
    skipSpace();

    // Once `{name, plural|select,` is matched, commit `name` and scan branch bodies in place
    // so missing `other` or unclosed trailing `}` while typing never leaks branch text as `{param}`.
    spans.push({
      start: nameStart,
      end: nameEnd,
      name,
      localKind: kind === "plural" ? "number" : "select",
    });

    const branchCountParam = kind === "plural" ? name : outerCount;
    while (at < text.length && text.charAt(at) !== "}") {
      const ch = text.charAt(at);
      if (ch === "{") {
        at += 1;
        scanBody(true, branchCountParam);
        if (text.charAt(at) === "}") at += 1;
        skipSpace();
        continue;
      }
      const selector = readWord();
      if (selector === null) {
        at += 1;
        continue;
      }
      if (text.charAt(at) === "{") {
        at += 1;
        scanBody(true, branchCountParam);
        if (text.charAt(at) === "}") at += 1;
        skipSpace();
      }
    }

    if (text.charAt(at) === "}") at += 1;
    return true;
  };

  scanBody(false, undefined);
  return spans;
}

/**
 * Extracts parameter names referenced in `text`. Prefers `@takten/i18n`'s `parseMessage` +
 * `extractParamContract`, falling back to valid scanned spans when `text` is mid-edit or
 * has a partial syntax error.
 */
export function extractUsedParamNames(text: string): ReadonlySet<string> {
  if (text === "") return new Set();
  try {
    return new Set(Object.keys(extractParamContract(parseMessage(text))));
  } catch {
    const spans = scanMessageParamSpans(text);
    return new Set(spans.map((span) => span.name));
  }
}

export interface AnalyzeMessageParamsOptions {
  readonly mode: "source" | "target";
  readonly sourceContract: MessageParamContract | null;
}

/**
 * Analyzes placeholder tokens and missing declared parameters in a catalog message string
 * against `@takten/i18n`'s `parseMessage`, `extractParamContract`, and `isParamKindAssignable`.
 */
export function analyzeMessageParams(
  text: string,
  options: AnalyzeMessageParamsOptions,
): MessageParamAnalysis {
  let parsedContract: MessageParamContract | null = null;
  try {
    parsedContract = extractParamContract(parseMessage(text));
  } catch {
    parsedContract = null;
  }

  const spans = scanMessageParamSpans(text);
  const usedParams =
    parsedContract !== null
      ? new Set(Object.keys(parsedContract))
      : new Set(spans.map((span) => span.name));

  // Track intra-message kind compatibility when source message failed `parseMessage`.
  const mergedLocalKinds = new Map<string, ParamKind>();
  const conflictingLocalNames = new Set<string>();
  if (options.mode === "source" && parsedContract === null) {
    for (const span of spans) {
      const prev = mergedLocalKinds.get(span.name);
      if (prev === undefined) {
        mergedLocalKinds.set(span.name, span.localKind);
      } else {
        const merged = mergeLocalKind(prev, span.localKind);
        if (merged === undefined) conflictingLocalNames.add(span.name);
        else mergedLocalKinds.set(span.name, merged);
      }
    }
  }

  const tokens: InlineParamToken[] = spans.map((span) => {
    if (options.mode === "source") {
      if (parsedContract !== null) {
        const kind = Object.hasOwn(parsedContract, span.name)
          ? parsedContract[span.name]!
          : span.localKind;
        return {
          start: span.start,
          end: span.end,
          name: span.name,
          kind,
          status: "declared",
          tooltip: `${span.name}: ${kind}`,
        };
      }
      if (conflictingLocalNames.has(span.name)) {
        return {
          start: span.start,
          end: span.end,
          name: span.name,
          kind: span.localKind,
          status: "incompatible",
          tooltip: `Parameter "${span.name}" has conflicting types in this message`,
        };
      }
      const kind = mergedLocalKinds.get(span.name) ?? span.localKind;
      return {
        start: span.start,
        end: span.end,
        name: span.name,
        kind,
        status: "declared",
        tooltip: `${span.name}: ${kind}`,
      };
    }

    const declaredKind =
      options.sourceContract !== null && Object.hasOwn(options.sourceContract, span.name)
        ? options.sourceContract[span.name]
        : undefined;

    if (declaredKind === undefined) {
      return {
        start: span.start,
        end: span.end,
        name: span.name,
        kind: span.localKind,
        status: "unknown",
        tooltip:
          options.sourceContract === null
            ? `Source message is undefined or has syntax errors; cannot validate "${span.name}"`
            : `Parameter "${span.name}" is not declared in source message`,
      };
    }

    if (!isParamKindAssignable(declaredKind, span.localKind)) {
      return {
        start: span.start,
        end: span.end,
        name: span.name,
        kind: span.localKind,
        expectedKind: declaredKind,
        status: "incompatible",
        tooltip: `Parameter "${span.name}" is ${declaredKind} in source message and cannot be used as ${span.localKind}`,
      };
    }

    return {
      start: span.start,
      end: span.end,
      name: span.name,
      kind: declaredKind,
      status: "declared",
      tooltip: `${span.name}: ${declaredKind}`,
    };
  });

  const missingParams: MissingParamInfo[] = [];
  if (options.mode === "target" && text !== "" && options.sourceContract !== null) {
    for (const name of Object.keys(options.sourceContract)) {
      if (!usedParams.has(name)) {
        missingParams.push({ name, kind: options.sourceContract[name]! });
      }
    }
  }

  return { tokens, missingParams, usedParams };
}

/** Finds all non-overlapping case-insensitive occurrences of `query.trim()` in `text`. */
export function findSearchMatches(text: string, query: string): readonly TextRange[] {
  const q = query.trim();
  if (q === "" || text === "") return [];
  const lowerQuery = q.toLowerCase();
  if (lowerQuery === "") return [];
  const lowerText = text.toLowerCase();

  if (lowerText.length === text.length) {
    const matches: TextRange[] = [];
    let from = 0;
    while (from <= lowerText.length - lowerQuery.length) {
      const idx = lowerText.indexOf(lowerQuery, from);
      if (idx === -1) break;
      matches.push({ start: idx, end: idx + lowerQuery.length });
      from = idx + lowerQuery.length;
    }
    return matches;
  }

  const startMap: number[] = [];
  const endMap: number[] = [];
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const lowerPiece = text.slice(i, i + step).toLowerCase();
    for (let j = 0; j < lowerPiece.length; j += 1) {
      startMap.push(i);
      endMap.push(i + step);
    }
    i += step;
  }

  const matches: TextRange[] = [];
  let from = 0;
  while (from <= lowerText.length - lowerQuery.length) {
    const idx = lowerText.indexOf(lowerQuery, from);
    if (idx === -1) break;
    const start = startMap[idx];
    const end = endMap[idx + lowerQuery.length - 1];
    if (start !== undefined && end !== undefined && start < end) {
      matches.push({ start, end });
    }
    from = idx + lowerQuery.length;
  }
  return matches;
}

/**
 * Splits `text` across both inline parameter spans and search highlight ranges without ever
 * dropping, duplicating, or misaligning characters—even when a search match crosses a `{param}` boundary.
 */
export function buildInlineMessageSegments(
  text: string,
  tokens: readonly InlineParamToken[],
  searchQuery: string,
): readonly InlineMessageSegment[] {
  if (text === "") return [];
  const searchMatches = findSearchMatches(text, searchQuery);
  if (tokens.length === 0 && searchMatches.length === 0) {
    return [{ kind: "text", text, highlighted: false }];
  }

  const boundaries = new Set<number>([0, text.length]);
  for (const token of tokens) {
    boundaries.add(token.start);
    boundaries.add(token.end);
  }
  for (const match of searchMatches) {
    boundaries.add(match.start);
    boundaries.add(match.end);
  }
  const points = [...boundaries].sort((a, b) => a - b);

  const segments: InlineMessageSegment[] = [];
  let tokenIdx = 0;
  let matchIdx = 0;

  let activeParam: InlineParamToken | null = null;
  let activeRuns: InlineTextRun[] = [];

  const flushParam = (): void => {
    if (activeParam !== null) {
      segments.push({ kind: "param", token: activeParam, runs: activeRuns });
      activeParam = null;
      activeRuns = [];
    }
  };

  for (let i = 0; i < points.length - 1; i += 1) {
    const segStart = points[i]!;
    const segEnd = points[i + 1]!;
    if (segStart >= segEnd) continue;

    while (tokenIdx < tokens.length && tokens[tokenIdx]!.end <= segStart) {
      tokenIdx += 1;
    }
    const currentToken = tokens[tokenIdx];
    const insideToken =
      currentToken !== undefined && currentToken.start <= segStart && segEnd <= currentToken.end
        ? currentToken
        : null;

    while (matchIdx < searchMatches.length && searchMatches[matchIdx]!.end <= segStart) {
      matchIdx += 1;
    }
    const currentMatch = searchMatches[matchIdx];
    const highlighted =
      currentMatch !== undefined && currentMatch.start <= segStart && segEnd <= currentMatch.end;

    const slice = text.slice(segStart, segEnd);
    if (insideToken !== null) {
      if (activeParam !== insideToken) {
        flushParam();
        activeParam = insideToken;
      }
      const prevRun = activeRuns.at(-1);
      if (prevRun && prevRun.highlighted === highlighted) {
        activeRuns[activeRuns.length - 1] = { text: prevRun.text + slice, highlighted };
      } else {
        activeRuns.push({ text: slice, highlighted });
      }
    } else {
      flushParam();
      const prevSeg = segments.at(-1);
      if (prevSeg && prevSeg.kind === "text" && prevSeg.highlighted === highlighted) {
        segments[segments.length - 1] = {
          kind: "text",
          text: prevSeg.text + slice,
          highlighted,
        };
      } else {
        segments.push({ kind: "text", text: slice, highlighted });
      }
    }
  }

  flushParam();
  return segments;
}

/** Pure helper that inserts `{paramName}` at `[selectionStart, selectionEnd)` and returns the new caret offset. */
export function insertParamAtSelection(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  paramName: string,
): { readonly text: string; readonly caret: number } {
  const clampedA = Math.max(0, Math.min(selectionStart, text.length));
  const clampedB = Math.max(0, Math.min(selectionEnd, text.length));
  const start = Math.min(clampedA, clampedB);
  const end = Math.max(clampedA, clampedB);
  const token = `{${paramName}}`;
  return {
    text: text.slice(0, start) + token + text.slice(end),
    caret: start + token.length,
  };
}

/**
 * Inserts `{paramName}` at the active selection of `textarea`, keeping focus and preserving the
 * native `<textarea>` undo stack via `document.execCommand("insertText")` when supported, with a
 * deterministic fallback that notifies `onApplyText`.
 */
export function insertParamIntoTextArea(
  textarea: TextAreaLike,
  paramName: string,
  onApplyText: (nextText: string) => void,
  fallbackSelection?: TextRange | null,
): { readonly text: string; readonly caret: number } {
  const currentValue = textarea.value;
  const isFocused =
    typeof document !== "undefined" && (document.activeElement as unknown) === textarea;
  const rawStart =
    isFocused || textarea.selectionStart !== null
      ? (textarea.selectionStart ?? fallbackSelection?.start ?? currentValue.length)
      : (fallbackSelection?.start ?? currentValue.length);
  const rawEnd =
    isFocused || textarea.selectionEnd !== null
      ? (textarea.selectionEnd ?? fallbackSelection?.end ?? rawStart)
      : (fallbackSelection?.end ?? rawStart);

  const clampedA = Math.max(0, Math.min(rawStart, currentValue.length));
  const clampedB = Math.max(0, Math.min(rawEnd, currentValue.length));
  const start = Math.min(clampedA, clampedB);
  const end = Math.max(clampedA, clampedB);
  const token = `{${paramName}}`;
  const expected = insertParamAtSelection(currentValue, start, end, paramName);

  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(start, end);

  let insertedNatively = false;
  if (typeof document !== "undefined" && typeof document.execCommand === "function") {
    try {
      insertedNatively = document.execCommand("insertText", false, token);
    } catch {
      insertedNatively = false;
    }
  }

  if (insertedNatively && textarea.value === expected.text) {
    textarea.setSelectionRange(expected.caret, expected.caret);
    onApplyText(expected.text);
  } else {
    textarea.value = expected.text;
    textarea.setSelectionRange(expected.caret, expected.caret);
    onApplyText(expected.text);
  }

  return expected;
}

export interface KeyedSelection extends TextRange {
  readonly key: string;
}

/**
 * Consumes a pending post-insert selection after a React commit.
 * Unconditionally clears `pending` (even when `activeKey === null`, mismatched key, or missing
 * textarea) so stale selection ranges never survive cancellation or row switches.
 */
export function consumePendingSelection(
  pending: KeyedSelection | null,
  activeKey: string | null,
  textarea: TextAreaLike | null,
): { readonly nextPending: null; readonly applied: KeyedSelection | null } {
  if (!pending || activeKey === null || activeKey !== pending.key || !textarea) {
    return { nextPending: null, applied: null };
  }
  textarea.focus({ preventScroll: true });
  textarea.setSelectionRange(pending.start, pending.end);
  return { nextPending: null, applied: pending };
}
