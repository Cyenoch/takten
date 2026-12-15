export interface FuzzyMatchOptions {
  readonly pathMode?: boolean;
}

export interface FuzzyQueryToken {
  readonly text: string;
  readonly weight: number;
}

export interface PreparedFuzzyCandidate {
  readonly raw: string;
  readonly lower: string;
  readonly lowerBaseStart: number;
  readonly lowerBase: string;
  /** Aligned to `lower` indices when `raw` has non-ASCII chars whose case folding can shift offsets. */
  readonly textWordStarts: Uint8Array | null;
  readonly pathWordStarts: Uint8Array | null;
}

export const MAX_QUERY_TOKENS = 32;

function hasNonAscii(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 127) return true;
  }
  return false;
}

function isWordStartCharCodes(
  prev: number,
  curr: number,
  includeExtendedSeparators: boolean,
): boolean {
  // / . - _
  if (prev === 47 || prev === 46 || prev === 45 || prev === 95) {
    return true;
  }
  // space tab : #
  if (includeExtendedSeparators && (prev === 32 || prev === 9 || prev === 58 || prev === 35)) {
    return true;
  }
  // camelCase boundary: ASCII lowercase followed by ASCII uppercase
  return prev >= 97 && prev <= 122 && curr >= 65 && curr <= 90;
}

function buildAlignedWordStarts(
  raw: string,
  lower: string,
): {
  readonly textWordStarts: Uint8Array;
  readonly pathWordStarts: Uint8Array;
} {
  const textWordStarts = new Uint8Array(lower.length);
  const pathWordStarts = new Uint8Array(lower.length);

  if (lower.length > 0) {
    textWordStarts[0] = 1;
    pathWordStarts[0] = 1;
  }

  let ri = 0;
  let li = 0;
  while (ri < raw.length && li < lower.length) {
    const code = raw.codePointAt(ri)!;
    const step = code > 0xffff ? 2 : 1;
    const ch = raw.slice(ri, ri + step);
    const loweredLen = ch.toLowerCase().length;

    if (ri > 0) {
      const prev = raw.charCodeAt(ri - 1);
      const curr = raw.charCodeAt(ri);
      if (isWordStartCharCodes(prev, curr, true)) textWordStarts[li] = 1;
      if (isWordStartCharCodes(prev, curr, false)) pathWordStarts[li] = 1;
    }

    ri += step;
    li += loweredLen;
  }

  // Also ensure any ASCII separator in `lower` (invariant under toLowerCase) marks the next char.
  for (let i = 1; i < lower.length; i++) {
    const prev = lower.charCodeAt(i - 1);
    if (prev === 47 || prev === 46 || prev === 45 || prev === 95) {
      textWordStarts[i] = 1;
      pathWordStarts[i] = 1;
    } else if (prev === 32 || prev === 9 || prev === 58 || prev === 35) {
      textWordStarts[i] = 1;
    }
  }

  return { textWordStarts, pathWordStarts };
}

/**
 * Pre-normalizes a candidate string using whole-string `toLowerCase()` so context-sensitive
 * Unicode casing (e.g. Greek final sigma) matches accurately while keeping aligned boundaries.
 */
export function prepareFuzzyCandidate(raw: string): PreparedFuzzyCandidate {
  const lower = raw.toLowerCase();
  const lowerBaseStart = lower.lastIndexOf("/") + 1;
  const lowerBase = lowerBaseStart === 0 ? lower : lower.slice(lowerBaseStart);

  if (!hasNonAscii(raw)) {
    return {
      raw,
      lower,
      lowerBaseStart,
      lowerBase,
      textWordStarts: null,
      pathWordStarts: null,
    };
  }

  const { textWordStarts, pathWordStarts } = buildAlignedWordStarts(raw, lower);
  return {
    raw,
    lower,
    lowerBaseStart,
    lowerBase,
    textWordStarts,
    pathWordStarts,
  };
}

function isWordStartAt(
  candidate: PreparedFuzzyCandidate,
  lowerIdx: number,
  includeExtendedSeparators: boolean,
): boolean {
  if (lowerIdx === 0) return true;
  const starts = includeExtendedSeparators ? candidate.textWordStarts : candidate.pathWordStarts;
  if (starts !== null) {
    return starts[lowerIdx] === 1;
  }
  return isWordStartCharCodes(
    candidate.raw.charCodeAt(lowerIdx - 1),
    candidate.raw.charCodeAt(lowerIdx),
    includeExtendedSeparators,
  );
}

/**
 * Splits on Unicode whitespace (`/\s+/`), lowercases, and deduplicates query tokens.
 * Returns `null` when unique tokens exceed `MAX_QUERY_TOKENS` (32) rather than silently
 * dropping terms and violating the all-terms match contract.
 */
export function tokenizeFuzzyQuery(query: string): readonly FuzzyQueryToken[] | null {
  const trimmed = query.trim();
  if (trimmed === "") return [];

  const parts = trimmed.split(/\s+/);
  const counts = new Map<string, number>();

  for (let i = 0; i < parts.length; i++) {
    const token = parts[i]!.toLowerCase();
    if (token.length === 0) continue;
    const existing = counts.get(token);
    if (existing !== undefined) {
      counts.set(token, existing + 1);
    } else {
      if (counts.size >= MAX_QUERY_TOKENS) return null;
      counts.set(token, 1);
    }
  }

  const tokens: FuzzyQueryToken[] = [];
  for (const [text, weight] of counts) {
    tokens.push({ text, weight });
  }
  return tokens;
}

function boundSubsequenceBonus(rawBonus: number): number {
  if (rawBonus <= 2_000) {
    return Math.max(-900, rawBonus);
  }
  const excess = rawBonus - 2_000;
  return 2_000 + (1_500 * excess) / (excess + 2_000);
}

function scoreSubsequence(
  candidate: PreparedFuzzyCandidate,
  lowerToken: string,
  pathMode: boolean,
): number | null {
  const { raw, lower, lowerBaseStart } = candidate;
  if (lowerToken.length > lower.length) return null;

  let qi = 0;
  let rawBonus = 0;
  let prevMatch = -2;
  for (let pi = 0; pi < lower.length && qi < lowerToken.length; pi++) {
    if (lower[pi] === lowerToken[qi]) {
      if (pathMode && pi >= lowerBaseStart) rawBonus += 20;
      if (isWordStartAt(candidate, pi, true)) rawBonus += 35;
      if (pi === prevMatch + 1) rawBonus += 25;
      else if (prevMatch >= 0) rawBonus -= Math.min(12, pi - prevMatch - 1);
      prevMatch = pi;
      qi++;
    }
  }
  if (qi < lowerToken.length) return null;

  const lengthPenalty = Math.min(400, raw.length * 0.05);
  return 2_000 + boundSubsequenceBonus(rawBonus) - lengthPenalty;
}

function scorePathToken(candidate: PreparedFuzzyCandidate, lowerToken: string): number | null {
  const { raw, lower, lowerBase } = candidate;
  const lengthPenalty = Math.min(400, raw.length * 0.01);

  if (lower === lowerToken) return 10_000 - lengthPenalty;
  if (lowerBase === lowerToken) return 9_000 - lengthPenalty;
  const dotIdx = lowerBase.indexOf(".");
  if (dotIdx > 0 && lowerBase.slice(0, dotIdx) === lowerToken) return 8_700 - lengthPenalty;
  if (lowerBase.startsWith(lowerToken)) return 8_000 - lengthPenalty;

  const baseIdx = lowerBase.indexOf(lowerToken);
  if (baseIdx >= 0) {
    const posPenalty = Math.min(400, baseIdx * 0.5 + lengthPenalty);
    return 7_000 - posPenalty;
  }

  const pathIdx = lower.indexOf(lowerToken);
  if (pathIdx >= 0) {
    const posPenalty = Math.min(400, pathIdx * 0.25 + lengthPenalty);
    return 6_000 - posPenalty;
  }

  return scoreSubsequence(candidate, lowerToken, true);
}

/**
 * Single-pass KMP scan finding the earliest boundary-aligned occurrence of `lowerToken`
 * after `firstIdx` in guaranteed O(|lower| + |lowerToken|) time.
 */
function findWordBoundarySubstringKmp(
  candidate: PreparedFuzzyCandidate,
  lowerToken: string,
  firstIdx: number,
): number {
  const { lower } = candidate;
  const m = lowerToken.length;
  if (m === 0) return -1;

  if (m === 1) {
    const ch = lowerToken.charCodeAt(0);
    for (let i = firstIdx + 1; i < lower.length; i++) {
      if (lower.charCodeAt(i) === ch && isWordStartAt(candidate, i, true)) return i;
    }
    return -1;
  }

  const lps = new Int32Array(m);
  for (let i = 1, len = 0; i < m;) {
    if (lowerToken.charCodeAt(i) === lowerToken.charCodeAt(len)) {
      lps[i++] = ++len;
    } else if (len > 0) {
      len = lps[len - 1]!;
    } else {
      lps[i++] = 0;
    }
  }

  for (let ti = firstIdx + 1, qi = 0; ti < lower.length;) {
    if (lower.charCodeAt(ti) === lowerToken.charCodeAt(qi)) {
      ti++;
      qi++;
      if (qi === m) {
        const matchStart = ti - m;
        if (isWordStartAt(candidate, matchStart, true)) return matchStart;
        qi = lps[qi - 1]!;
      }
    } else if (qi > 0) {
      qi = lps[qi - 1]!;
    } else {
      ti++;
    }
  }

  return -1;
}

function scoreTextToken(candidate: PreparedFuzzyCandidate, lowerToken: string): number | null {
  const { raw, lower } = candidate;
  const lengthPenalty = Math.min(400, raw.length * 0.01);

  if (lower === lowerToken) return 10_000 - lengthPenalty;
  if (lower.startsWith(lowerToken)) return 8_500 - lengthPenalty;

  const firstIdx = lower.indexOf(lowerToken);
  if (firstIdx >= 0) {
    const wordIdx = isWordStartAt(candidate, firstIdx, true)
      ? firstIdx
      : findWordBoundarySubstringKmp(candidate, lowerToken, firstIdx);
    if (wordIdx >= 0) {
      const posPenalty = Math.min(400, wordIdx * 0.5 + lengthPenalty);
      return 7_500 - posPenalty;
    }
    const posPenalty = Math.min(400, firstIdx * 0.25 + lengthPenalty);
    return 6_500 - posPenalty;
  }

  return scoreSubsequence(candidate, lowerToken, false);
}

/**
 * Legacy-compatible single-query path scorer matching `quickOpenModel.ts`'s `scoreQuickOpenPath`
 * bit-for-bit (raw slash offset, `/ . - _` + camelCase boundaries, full-query subsequence).
 */
export function scorePathQuery(path: string, query: string): number | null {
  if (query === "") return 0;
  const lowerPath = path.toLowerCase();
  const lowerQuery = query.toLowerCase();
  const slashIdx = path.lastIndexOf("/");
  const baseStart = slashIdx + 1;
  const lowerBase = lowerPath.slice(baseStart);

  if (lowerPath === lowerQuery) return 10_000 - path.length * 0.01;
  if (lowerBase === lowerQuery) return 9_000 - path.length * 0.01;
  const dotIdx = lowerBase.indexOf(".");
  if (dotIdx > 0 && lowerBase.slice(0, dotIdx) === lowerQuery) return 8_700 - path.length * 0.01;
  if (lowerBase.startsWith(lowerQuery)) return 8_000 - path.length * 0.01;

  const baseIdx = lowerBase.indexOf(lowerQuery);
  if (baseIdx >= 0) {
    return 7_000 - baseIdx * 0.5 - path.length * 0.01;
  }

  const pathIdx = lowerPath.indexOf(lowerQuery);
  if (pathIdx >= 0) {
    return 6_000 - pathIdx * 0.25 - path.length * 0.01;
  }

  let qi = 0;
  let score = 2_000;
  let prevMatch = -2;
  for (let pi = 0; pi < lowerPath.length && qi < lowerQuery.length; pi++) {
    if (lowerPath[pi] === lowerQuery[qi]) {
      if (pi >= baseStart) score += 20;
      if (pi === 0 || isWordStartCharCodes(path.charCodeAt(pi - 1), path.charCodeAt(pi), false)) {
        score += 35;
      }
      if (pi === prevMatch + 1) score += 25;
      else if (prevMatch >= 0) score -= Math.min(12, pi - prevMatch - 1);
      prevMatch = pi;
      qi++;
    }
  }
  if (qi < lowerQuery.length) return null;
  return score - path.length * 0.05;
}

/** Scores a pre-prepared candidate against a raw query or pre-tokenized query tokens. */
export function scorePreparedFuzzyText(
  candidate: PreparedFuzzyCandidate,
  queryOrTokens: string | readonly FuzzyQueryToken[] | null,
  options: FuzzyMatchOptions = {},
): number | null {
  const tokens =
    typeof queryOrTokens === "string" ? tokenizeFuzzyQuery(queryOrTokens) : queryOrTokens;
  if (tokens === null) return null;
  if (tokens.length === 0) return 0;

  const pathMode = options.pathMode === true;
  let total = 0;
  for (const token of tokens) {
    if (token.text.length === 0) continue;
    const score = pathMode
      ? scorePathToken(candidate, token.text)
      : scoreTextToken(candidate, token.text);
    if (score === null) return null;
    total += score * token.weight;
  }
  return total;
}

/**
 * Unified multi-token fuzzy scorer used across CommandDialog:
 * exact > prefix > word-boundary/camelCase > substring > ordered subsequence with gap penalty.
 * Multi-token Unicode whitespace queries require every token to match and sum token scores.
 */
export function scoreFuzzyText(
  candidate: string,
  query: string,
  options: FuzzyMatchOptions = {},
): number | null {
  const tokens = tokenizeFuzzyQuery(query);
  if (tokens === null) return null;
  if (tokens.length === 0) return 0;
  return scorePreparedFuzzyText(prepareFuzzyCandidate(candidate), tokens, options);
}
