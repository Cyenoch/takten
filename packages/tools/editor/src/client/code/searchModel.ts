export interface CodeSearchMatch {
  readonly file: string;
  readonly line: number;
  readonly column: number;
  readonly lineText: string;
  readonly matchLength: number;
}

export interface CodeSearchResponse {
  readonly query: string;
  readonly results: readonly CodeSearchMatch[];
  readonly fileCount: number;
  readonly totalMatches: number;
  readonly truncated: boolean;
  readonly cancelled?: boolean;
}

export interface SearchTextOptions {
  readonly query: string;
  readonly caseSensitive: boolean;
  readonly wholeWord: boolean;
  readonly maxMatches?: number;
}

const MAX_LINE_PREVIEW_CHARS = 400;
const SINGLE_WORD_CHAR_RE = /^[\p{L}\p{N}_$]$/u;

/** Deterministic code-unit (ASCII) lexicographical comparator; never locale-dependent. */
export function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isWordBoundaryOk(line: string, start: number, length: number): boolean {
  const firstChar = line[start] ?? "";
  const lastChar = line[start + length - 1] ?? "";
  if (SINGLE_WORD_CHAR_RE.test(firstChar) && start > 0) {
    if (SINGLE_WORD_CHAR_RE.test(line[start - 1] ?? "")) return false;
  }
  if (SINGLE_WORD_CHAR_RE.test(lastChar) && start + length < line.length) {
    if (SINGLE_WORD_CHAR_RE.test(line[start + length] ?? "")) return false;
  }
  return true;
}

/**
 * Pure literal substring search over a file's text lines (zero RegExp compilation).
 * Returns exact 1-based line & column coordinates in ascending order.
 */
export function searchTextLines(
  file: string,
  text: string,
  options: SearchTextOptions,
): { readonly matches: readonly CodeSearchMatch[]; readonly truncated: boolean } {
  const { query, caseSensitive, wholeWord, maxMatches = Number.POSITIVE_INFINITY } = options;
  if (query.length === 0 || query.includes("\n") || query.includes("\r") || maxMatches <= 0) {
    return { matches: [], truncated: false };
  }

  const needle = caseSensitive ? query : query.toLowerCase();
  const lines = text.split(/\r\n|\n|\r/);
  const matches: CodeSearchMatch[] = [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx]!;
    if (rawLine.length < query.length) continue;

    const haystack = caseSensitive ? rawLine : rawLine.toLowerCase();
    const preview =
      rawLine.length <= MAX_LINE_PREVIEW_CHARS ? rawLine : rawLine.slice(0, MAX_LINE_PREVIEW_CHARS);

    let fromIndex = 0;
    while (fromIndex <= haystack.length - needle.length) {
      const foundIdx = haystack.indexOf(needle, fromIndex);
      if (foundIdx < 0) break;

      const matchLen = query.length;
      if (!wholeWord || isWordBoundaryOk(haystack, foundIdx, needle.length)) {
        if (matches.length >= maxMatches) {
          return { matches, truncated: true };
        }
        matches.push({
          file,
          line: lineIdx + 1,
          column: foundIdx + 1,
          lineText: preview,
          matchLength: matchLen,
        });
        fromIndex = foundIdx + Math.max(1, needle.length);
      } else {
        fromIndex = foundIdx + 1;
      }
    }
  }

  return { matches, truncated: false };
}

/**
 * Replaces server search matches for dirty client tabs with live in-memory buffer matches
 * while keeping strict ASCII lexicographical file ordering and configured result caps.
 */
export function mergeDirtyBufferSearchResults(
  serverResponse: CodeSearchResponse,
  dirtyTabs: readonly { readonly file: string; readonly text: string }[],
  options: {
    readonly query: string;
    readonly caseSensitive: boolean;
    readonly wholeWord: boolean;
    readonly maxResults: number;
    readonly maxFiles: number;
  },
): CodeSearchResponse {
  if (dirtyTabs.length === 0) return serverResponse;
  const dirtyFiles = new Set(dirtyTabs.map((t) => t.file));
  const combined: CodeSearchMatch[] = serverResponse.results.filter((r) => !dirtyFiles.has(r.file));

  for (const tab of dirtyTabs) {
    const res = searchTextLines(tab.file, tab.text, {
      query: options.query,
      caseSensitive: options.caseSensitive,
      wholeWord: options.wholeWord,
      maxMatches: options.maxResults,
    });
    for (const m of res.matches) combined.push(m);
  }

  combined.sort((a, b) => compareAscii(a.file, b.file) || a.line - b.line || a.column - b.column);

  const limited: CodeSearchMatch[] = [];
  const files = new Set<string>();
  let truncated = serverResponse.truncated;

  for (const match of combined) {
    if (!files.has(match.file)) {
      if (files.size >= options.maxFiles) {
        truncated = true;
        break;
      }
      files.add(match.file);
    }
    if (limited.length >= options.maxResults) {
      truncated = true;
      break;
    }
    limited.push(match);
  }

  return {
    query: serverResponse.query,
    results: limited,
    fileCount: files.size,
    totalMatches: limited.length,
    truncated,
  };
}
