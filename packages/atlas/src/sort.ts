const SEGMENT_RE = /(\d+|\D+)/g;
const LEADING_ZEROS_RE = /^0+/;

/**
 * Normalize a relative path to POSIX `/` separators with collapsed slashes and no leading `./` or `/`.
 * Returns `""` for `"."`, `"./"`, or `"/"`.
 * ES2018-safe (avoids `String.prototype.replaceAll`).
 */
export function normalizePosixPath(input: string): string {
  const normalized = input
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^(?:\.\/)+/, "")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "");
  return normalized === "." ? "" : normalized;
}

function compareNumericStrings(a: string, b: string): number {
  const trimmedA = a.replace(LEADING_ZEROS_RE, "");
  const trimmedB = b.replace(LEADING_ZEROS_RE, "");
  if (trimmedA.length !== trimmedB.length) return trimmedA.length - trimmedB.length;
  if (trimmedA !== trimmedB) return trimmedA < trimmedB ? -1 : 1;
  // Tie-break equal numeric values (e.g. "01" vs "1") deterministically by raw length
  return a.length - b.length;
}

/**
 * Deterministic, arbitrary-precision natural comparison:
 * `"explosion-2"` sorts before `"explosion-10"`, and >15-digit / >308-digit numeric segments
 * never lose precision or produce NaN.
 */
export function naturalCompare(a: string, b: string): number {
  if (a === b) return 0;
  const partsA = a.match(SEGMENT_RE) ?? [];
  const partsB = b.match(SEGMENT_RE) ?? [];
  const len = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const sa = partsA[i]!;
    const sb = partsB[i]!;
    if (sa === sb) continue;
    const isNumA = sa.charCodeAt(0) >= 48 && sa.charCodeAt(0) <= 57;
    const isNumB = sb.charCodeAt(0) >= 48 && sb.charCodeAt(0) <= 57;
    if (isNumA && isNumB) {
      const diff = compareNumericStrings(sa, sb);
      if (diff !== 0) return diff;
      continue;
    }
    if (sa < sb) return -1;
    if (sa > sb) return 1;
  }
  if (partsA.length !== partsB.length) return partsA.length - partsB.length;
  return a < b ? -1 : 1;
}

export function lexicographicCompare(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1;
}
