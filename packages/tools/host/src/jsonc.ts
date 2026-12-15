const isJsonWhitespace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

function skipJsoncTrivia(source: string, index: number): number {
  let i = index;
  while (i < source.length) {
    const ch = source[i];
    if (isJsonWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError("JSONC Parse error: Unterminated block comment");
      }
      continue;
    }
    break;
  }
  return i;
}

function scanJsoncStringEnd(source: string, startQuote: number): number {
  let i = startQuote + 1;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === '"') return i + 1;
    i += 1;
  }
  throw new SyntaxError("JSONC Parse error: Unterminated string literal");
}

function scanJsoncValueEnd(source: string, start: number): number {
  const first = source[start];
  if (first === '"') return scanJsoncStringEnd(source, start);
  if (first === "{" || first === "[") {
    let depth = 0;
    let i = start;
    while (i < source.length) {
      i = skipJsoncTrivia(source, i);
      const ch = source[i];
      if (ch === '"') {
        i = scanJsoncStringEnd(source, i);
      } else if (ch === "{" || ch === "[") {
        depth += 1;
        i += 1;
      } else if (ch === "}" || ch === "]") {
        depth -= 1;
        i += 1;
        if (depth === 0) return i;
      } else {
        i += 1;
      }
    }
    throw new SyntaxError("JSONC Parse error: Unterminated composite value");
  }
  let i = start;
  while (i < source.length) {
    const ch = source[i];
    if (ch === "," || ch === "}" || ch === "]" || ch === "/" || isJsonWhitespace(ch)) break;
    i += 1;
  }
  return i;
}

/**
 * Finds the first newline index (`\n`) inside trivia span `[from, to)` outside any `//` or `/* *\/` comments,
 * as well as the end index of the last non-whitespace trivia token (comment) in `[from, to)`.
 */
function scanTriviaTail(
  source: string,
  from: number,
  to: number,
): { readonly firstSafeNewline: number | null; readonly lastCommentEnd: number } {
  let i = from;
  let firstSafeNewline: number | null = null;
  let lastCommentEnd = from;

  while (i < to) {
    const ch = source[i];
    if (ch === "\n") {
      firstSafeNewline ??= i;
      i += 1;
      continue;
    }
    if (isJsonWhitespace(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < to && source[i] !== "\n" && source[i] !== "\r") i += 1;
      lastCommentEnd = i;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < to) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
      }
      lastCommentEnd = i;
      continue;
    }
    i += 1;
  }

  return { firstSafeNewline, lastCommentEnd };
}

function hasCommentInSpan(source: string, from: number, to: number): boolean {
  let i = from;
  while (i < to) {
    const ch = source[i];
    if (ch === '"') {
      i = scanJsoncStringEnd(source, i);
      continue;
    }
    if (ch === "/" && (source[i + 1] === "/" || source[i + 1] === "*")) {
      return true;
    }
    i += 1;
  }
  return false;
}

/**
 * Updates or inserts a top-level string property inside a JSONC object while preserving UTF-8 BOM,
 * line/block comments, trailing commas, and surrounding formatting. Handles duplicate keys cleanly
 * and verifies that the effective parsed property matches `value`.
 */
export function updateJsoncTopLevelString(text: string, key: string, value: string): string {
  const initialParsed = parseJsonc(text);
  if (typeof initialParsed !== "object" || initialParsed === null || Array.isArray(initialParsed)) {
    throw new SyntaxError("Expected root JSONC object");
  }

  const hasBom = text.charCodeAt(0) === 0xfeff;
  const source = hasBom ? text.slice(1) : text;
  const bom = hasBom ? "\uFEFF" : "";

  let i = skipJsoncTrivia(source, 0);
  if (source[i] !== "{") throw new SyntaxError("Expected '{'");
  const openBraceIndex = i;
  i += 1;

  let indent = "  ";
  let hasProps = false;
  let lastPropEnd = i;
  let hasTrailingComma = false;
  let tailStart = i;
  const matches: Array<{
    readonly keyStart: number;
    readonly valStart: number;
    readonly valEnd: number;
    readonly commaIndex: number | null;
  }> = [];
  let closeBraceIndex = -1;

  while (i < source.length) {
    i = skipJsoncTrivia(source, i);
    const ch = source[i];
    if (ch === "}") {
      closeBraceIndex = i;
      break;
    }
    if (ch !== '"') {
      throw new SyntaxError("Expected property key in JSONC object");
    }
    const keyStart = i;
    const keyLineStart = source.lastIndexOf("\n", keyStart - 1);
    if (keyLineStart >= 0) {
      const candidateIndent = source.slice(keyLineStart + 1, keyStart);
      if (/^[\t ]+$/.test(candidateIndent)) indent = candidateIndent;
    }
    const keyEnd = scanJsoncStringEnd(source, keyStart);
    const propName = JSON.parse(source.slice(keyStart, keyEnd)) as string;
    i = skipJsoncTrivia(source, keyEnd);
    if (source[i] !== ":") throw new SyntaxError("Expected ':' after property key");
    i = skipJsoncTrivia(source, i + 1);
    const valStart = i;
    const valEnd = scanJsoncValueEnd(source, valStart);

    i = skipJsoncTrivia(source, valEnd);
    let commaIndex: number | null = null;
    if (source[i] === ",") {
      commaIndex = i;
      hasTrailingComma = true;
      lastPropEnd = valEnd;
      tailStart = i + 1;
      i += 1;
    } else {
      hasTrailingComma = false;
      lastPropEnd = valEnd;
      tailStart = valEnd;
    }
    hasProps = true;

    if (propName === key) {
      matches.push({ keyStart, valStart, valEnd, commaIndex });
    }
  }

  if (closeBraceIndex < 0) {
    throw new SyntaxError("Unexpected end of JSONC object");
  }

  let updated: string;
  if (matches.length > 0) {
    const encodedVal = JSON.stringify(value);
    const edits: Array<{ readonly start: number; readonly end: number; readonly text: string }> =
      [];
    const lastMatch = matches[matches.length - 1]!;
    edits.push({ start: lastMatch.valStart, end: lastMatch.valEnd, text: encodedVal });

    for (let mIdx = 0; mIdx < matches.length - 1; mIdx += 1) {
      const m = matches[mIdx]!;
      if (m.commaIndex !== null && !hasCommentInSpan(source, m.keyStart, m.commaIndex + 1)) {
        let removeStart = m.keyStart;
        let removeEnd = m.commaIndex + 1;
        while (
          removeEnd < source.length &&
          (source[removeEnd] === " " || source[removeEnd] === "\t")
        ) {
          removeEnd += 1;
        }
        const lineStart = source.lastIndexOf("\n", removeStart - 1) + 1;
        const onlyIndentBefore = /^[\t ]*$/.test(source.slice(lineStart, removeStart));
        const hasLineEndAfter = source[removeEnd] === "\r" || source[removeEnd] === "\n";
        if (onlyIndentBefore && hasLineEndAfter) {
          removeStart = lineStart;
          if (source[removeEnd] === "\r" && source[removeEnd + 1] === "\n") removeEnd += 2;
          else if (source[removeEnd] === "\n") removeEnd += 1;
        }
        edits.push({ start: removeStart, end: removeEnd, text: "" });
      } else {
        edits.push({ start: m.valStart, end: m.valEnd, text: encodedVal });
      }
    }

    edits.sort((a, b) => b.start - a.start);
    let buffer = source;
    for (const edit of edits) {
      buffer = buffer.slice(0, edit.start) + edit.text + buffer.slice(edit.end);
    }
    updated = buffer;
  } else {
    const encodedKey = JSON.stringify(key);
    const encodedVal = JSON.stringify(value);
    const eol = source.includes("\r\n") ? "\r\n" : "\n";
    const lineStart = source.lastIndexOf("\n", closeBraceIndex - 1);
    const closeIndent =
      lineStart >= 0
        ? (source.slice(lineStart + 1, closeBraceIndex).match(/^[\t ]*/)?.[0] ?? "")
        : "";

    if (!hasProps) {
      const { lastCommentEnd } = scanTriviaTail(source, openBraceIndex + 1, closeBraceIndex);
      const afterComments = source.slice(lastCommentEnd, closeBraceIndex);
      if (afterComments.includes("\n")) {
        updated =
          source.slice(0, lastCommentEnd) +
          `${eol}${indent}${encodedKey}: ${encodedVal}` +
          source.slice(lastCommentEnd);
      } else {
        updated =
          source.slice(0, lastCommentEnd) +
          `${eol}${indent}${encodedKey}: ${encodedVal}${eol}${closeIndent}` +
          source.slice(closeBraceIndex);
      }
    } else {
      const comma = hasTrailingComma ? "" : ",";
      const commaAt = lastPropEnd;
      const { firstSafeNewline } = scanTriviaTail(source, tailStart, closeBraceIndex);
      if (firstSafeNewline !== null) {
        const insertAt = firstSafeNewline + 1;
        const propLine = `${indent}${encodedKey}: ${encodedVal}${eol}`;
        updated =
          source.slice(0, commaAt) +
          comma +
          source.slice(commaAt, insertAt) +
          propLine +
          source.slice(insertAt);
      } else {
        updated =
          source.slice(0, commaAt) +
          comma +
          source.slice(commaAt, closeBraceIndex) +
          `${eol}${indent}${encodedKey}: ${encodedVal}${eol}${closeIndent}` +
          source.slice(closeBraceIndex);
      }
    }
  }

  const nextText = bom + updated;
  const verified = parseJsonc(nextText);
  if (
    typeof verified !== "object" ||
    verified === null ||
    Array.isArray(verified) ||
    (verified as Record<string, unknown>)[key] !== value
  ) {
    throw new SyntaxError(`JSONC Parse error: updated "${key}" could not be verified`);
  }
  return nextText;
}

/**
 * Parses JSONC (JSON with `//` line comments, `/* *\/` block comments, trailing commas before `}` or `]`,
 * and an optional leading UTF-8 BOM). Rejects non-JSON syntax such as single-quoted strings,
 * unterminated block comments, empty/double commas, or trailing tokens.
 */
export function parseJsonc(text: string): unknown {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  let noComments = "";
  let inString = false;
  let escape = false;

  for (let i = 0; i < source.length;) {
    const ch = source[i]!;
    if (inString) {
      noComments += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        throw new SyntaxError("JSONC Parse error: Unterminated block comment");
      }
      // Preserve token separation so `1/*c*/2` does not merge into `12`.
      noComments += " ";
      continue;
    }
    noComments += ch;
    i += 1;
  }

  let cleaned = "";
  inString = false;
  escape = false;
  let lastSignificant = "";
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i]!;
    if (inString) {
      cleaned += ch;
      if (escape) escape = false;
      else if (ch === "\\") escape = true;
      else if (ch === '"') {
        inString = false;
        lastSignificant = '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (
      ch === "," &&
      lastSignificant !== "" &&
      lastSignificant !== "{" &&
      lastSignificant !== "[" &&
      lastSignificant !== ","
    ) {
      let k = i + 1;
      while (k < noComments.length && isJsonWhitespace(noComments[k])) k += 1;
      if (noComments[k] === "}" || noComments[k] === "]") continue;
    }
    cleaned += ch;
    if (!isJsonWhitespace(ch)) lastSignificant = ch;
  }
  return JSON.parse(cleaned);
}
