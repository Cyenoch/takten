/** The Unicode Bidirectional Algorithm (UAX #9): which way each character of a paragraph runs. */
import { lastIndexWhere } from "./lastIndex";

const enum C {
  L,
  R,
  AL,
  EN,
  ES,
  ET,
  AN,
  CS,
  NSM,
  BN,
  B,
  S,
  WS,
  ON,
  LRE,
  LRO,
  RLE,
  RLO,
  PDF,
  LRI,
  RLI,
  FSI,
  PDI,
}

/** Text without any of these runs left to right and needs none of the work below. */
const MAY_REORDER =
  /[\u0590-\u08ff\u200f\u202a-\u202e\u2066-\u2069\ufb1d-\ufdff\ufe70-\ufefe\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/** First matching row wins; everything else is left to right. */
const CLASSES: readonly (readonly [C, RegExp])[] = [
  [
    C.EN,
    /[0-9\u00b2\u00b3\u00b9\u06f0-\u06f9\u2070\u2074-\u2079\u2080-\u2089\u2488-\u249b\uff10-\uff19\u{102e1}-\u{102fb}\u{1ccf0}-\u{1ccf9}\u{1d7ce}-\u{1d7ff}\u{1f100}-\u{1f10a}\u{1fbf0}-\u{1fbf9}]/u,
  ],
  [C.ES, /[+\-\u207a\u207b\u208a\u208b\u2212\ufb29\ufe62\ufe63\uff0b\uff0d]/],
  [C.CS, /[,./:\u00a0\u060c\u202f\u2044\ufe50\ufe52\ufe55\uff0c\uff0e\uff0f\uff1a]/],
  [C.AL, /[\u060b\ufdfc\u{1ecb0}]/u],
  [C.R, /[\u07fe\u07ff]/],
  [
    C.ET,
    /[#%\u00b0\u00b1\u0609\u060a\u066a\u09f2\u09f3\u0af1\u0bf9\u2030-\u2034\u212e\u2213\ua838\ua839\ufe5f\ufe6a\uff03\uff05\u{11fdd}-\u{11fe0}]|\p{Sc}/u,
  ],
  // oxlint-disable-next-line no-control-regex
  [C.B, /[\n\r\u001c-\u001e\u0085\u2029]/],
  // oxlint-disable-next-line no-control-regex
  [C.S, /[\t\v\u001f]/],
  [C.WS, /[\f \u1680\u2000-\u200a\u2028\u205f\u3000]/],
  [C.LRE, /\u202a/],
  [C.RLE, /\u202b/],
  [C.PDF, /\u202c/],
  [C.LRO, /\u202d/],
  [C.RLO, /\u202e/],
  [C.LRI, /\u2066/],
  [C.RLI, /\u2067/],
  [C.FSI, /\u2068/],
  [C.PDI, /\u2069/],
  [C.L, /\u200e/],
  [C.R, /\u200f/],
  [C.AL, /\u061c/],
  [
    C.AN,
    /[\u0600-\u0605\u0660-\u0669\u066b\u066c\u06dd\u0890\u0891\u08e2\u{10d30}-\u{10d39}\u{10d40}-\u{10d49}\u{10e60}-\u{10e7e}]/u,
  ],
  [C.NSM, /[\p{Mn}\p{Me}]/u],
  [C.BN, /[\p{Cc}\p{Default_Ignorable_Code_Point}\ufeff]/u],
  [
    C.ON,
    /[\u07f6-\u07f9\u{1091f}\u{10b39}-\u{10b3f}\u{10d6e}\u{1eef0}\u{1eef1}\u0606\u0607\u060e\u060f\u06de\u06e9\ufd3e-\ufd4f\ufdcf\ufdfd-\ufdff]/u,
  ],
  [
    C.AL,
    /[\u0600-\u07bf\u0860-\u08ff\ufb50-\ufdff\ufe70-\ufeff\u{10d00}-\u{10d3f}\u{10ec0}-\u{10eff}\u{10f30}-\u{10f6f}\u{1ec70}-\u{1ecbf}\u{1ed00}-\u{1ed4f}\u{1ee00}-\u{1eeff}]/u,
  ],
  [C.R, /[\u0590-\u05ff\u07c0-\u085f\ufb1d-\ufb4f\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u],
  // Signs of one left-to-right script (the Devanagari danda, circled ideographs) run with its letters.
  [
    C.L,
    /(?![\p{Script=Common}\p{Script=Inherited}\p{Script=Han}\p{Script=Greek}\p{Script=Tibetan}\p{Script=Mongolian}\p{Script=Khmer}\p{Script=Yi}\p{Script=Canadian_Aboriginal}\p{Script=Ogham}\p{Script=Coptic}])[\p{P}\p{S}]/u,
  ],
  [
    C.L,
    /[\u0964\u0965\u00aa\u00ba\u3200-\u321c\u3220-\u324f\u3260-\u327b\u327f-\u32b0\u32c0-\u32cb\u32d0-\u3376\u337b-\u33dd\u33e0-\u33fe\u249c-\u24e9\u{1d000}-\u{1d1e8}\u{1f110}-\u{1f12e}\u{1f130}-\u{1f169}\u{1f170}-\u{1f1ac}\u{1f1e6}-\u{1f202}\u{1f210}-\u{1f23b}\u{1f240}-\u{1f248}]/u,
  ],
  [
    C.ON,
    /[\p{P}\p{S}\u00bc-\u00be\u02b9\u02ba\u02c2-\u02cf\u2150-\u215f\u2189\u2460-\u2487\u24ea-\u24ff\u2776-\u2793\u3251-\u325f\u32b1-\u32bf\u{1f300}-\u{1faff}]/u,
  ],
];

const MAX_KNOWN = 4096;
const known = new Map<string, C>();

function classOf(char: string): C {
  let found = known.get(char);
  if (found === undefined) {
    found = CLASSES.find(([, pattern]) => pattern.test(char))?.[0] ?? C.L;
    if (known.size >= MAX_KNOWN) known.clear();
    known.set(char, found);
  }
  return found;
}

/** Opening and closing in turn (BidiBrackets.txt). */
const BRACKETS =
  "()[]{}\u0f3a\u0f3b\u0f3c\u0f3d\u169b\u169c\u2045\u2046\u207d\u207e\u208d\u208e\u2308\u2309\u230a\u230b\u2329\u232a\u2768\u2769\u276a\u276b\u276c\u276d\u276e\u276f\u2770\u2771\u2772\u2773\u2774\u2775\u27c5\u27c6\u27e6\u27e7\u27e8\u27e9\u27ea\u27eb\u27ec\u27ed\u27ee\u27ef\u2983\u2984\u2985\u2986\u2987\u2988\u2989\u298a\u298b\u298c\u298d\u2990\u298f\u298e\u2991\u2992\u2993\u2994\u2995\u2996\u2997\u2998\u29d8\u29d9\u29da\u29db\u29fc\u29fd\u2e22\u2e23\u2e24\u2e25\u2e26\u2e27\u2e28\u2e29\u2e55\u2e56\u2e57\u2e58\u2e59\u2e5a\u2e5b\u2e5c\u3008\u3009\u300a\u300b\u300c\u300d\u300e\u300f\u3010\u3011\u3014\u3015\u3016\u3017\u3018\u3019\u301a\u301b\ufe59\ufe5a\ufe5b\ufe5c\ufe5d\ufe5e\uff08\uff09\uff3b\uff3d\uff5b\uff5d\uff5f\uff60\uff62\uff63";
/** Not brackets to the algorithm, but mirrored all the same. */
const MIRRORED = `${BRACKETS}<>\u00ab\u00bb\u2039\u203a\u2264\u2265\u226a\u226b\u2208\u220b\uff1c\uff1e`;

const pairs = (list: string): Map<string, string> => {
  const map = new Map<string, string>();
  for (let i = 0; i < list.length; i += 2) {
    map.set(list[i] as string, list[i + 1] as string);
    map.set(list[i + 1] as string, list[i] as string);
  }
  return map;
};
const MIRROR = pairs(MIRRORED);
const OPENING = new Map<string, string>();
const CLOSING = new Set<string>();
for (let i = 0; i < BRACKETS.length; i += 2) {
  OPENING.set(BRACKETS[i] as string, BRACKETS[i + 1] as string);
  CLOSING.add(BRACKETS[i + 1] as string);
}
/** U+2329 and U+232A are the same characters as U+3008 and U+3009. */
const canonical = (char: string): string =>
  char === "\u2329" ? "\u3008" : char === "\u232a" ? "\u3009" : char;

/** What is drawn for a character in right-to-left text: "(" looks like ")". */
export const mirrored = (char: string): string => MIRROR.get(char) ?? char;

const MAX_DEPTH = 125;
const isIsolate = (c: C): boolean => c === C.LRI || c === C.RLI || c === C.FSI;
const isRemoved = (c: C): boolean => c === C.BN || (c >= C.LRE && c <= C.PDF);
const isNeutral = (c: C): boolean => (c >= C.B && c <= C.ON) || c >= C.LRI;
const directionOf = (level: number): C => ((level & 1) === 1 ? C.R : C.L);

/** The isolate each PDI closes, and the PDI of each isolate. */
function matchIsolates(classes: readonly C[]): Map<number, number> {
  const match = new Map<number, number>();
  const open: number[] = [];
  classes.forEach((c, i) => {
    if (isIsolate(c)) open.push(i);
    else if (c === C.PDI) {
      const start = open.pop();
      if (start === undefined) return;
      match.set(start, i);
      match.set(i, start);
    }
  });
  return match;
}

/** P2, P3: the direction of the first strong character, skipping isolates. */
function firstStrong(
  classes: readonly C[],
  match: ReadonlyMap<number, number>,
  from: number,
  to: number,
): 0 | 1 | undefined {
  for (let i = from; i < to; i++) {
    const c = classes[i] as C;
    if (c === C.L) return 0;
    if (c === C.R || c === C.AL) return 1;
    if (isIsolate(c)) i = match.get(i) ?? to;
  }
  return undefined;
}

/** X1 to X8. Overrides are written into `classes`. */
function explicitLevels(classes: C[], match: ReadonlyMap<number, number>, base: 0 | 1): Uint8Array {
  const levels = new Uint8Array(classes.length);
  const stack: { level: number; override: C | undefined; isolate: boolean }[] = [
    { level: base, override: undefined, isolate: false },
  ];
  let overflowIsolates = 0;
  let overflowEmbeddings = 0;
  let validIsolates = 0;
  const top = () => stack.at(-1) as (typeof stack)[number];
  const nextLevel = (rtl: boolean) => (rtl ? (top().level + 1) | 1 : (top().level + 2) & ~1);

  classes.forEach((c, i) => {
    levels[i] = top().level;
    if (c === C.B) {
      levels[i] = base;
    } else if (c === C.RLE || c === C.LRE || c === C.RLO || c === C.LRO) {
      const rtl = c === C.RLE || c === C.RLO;
      const level = nextLevel(rtl);
      if (level <= MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) {
        const override = c === C.RLO ? C.R : c === C.LRO ? C.L : undefined;
        stack.push({ level, override, isolate: false });
      } else if (overflowIsolates === 0) overflowEmbeddings++;
    } else if (isIsolate(c)) {
      const { override } = top();
      if (override !== undefined) classes[i] = override;
      const rtl =
        c === C.RLI ||
        (c === C.FSI && firstStrong(classes, match, i + 1, match.get(i) ?? classes.length) === 1);
      const level = nextLevel(rtl);
      if (level <= MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) {
        validIsolates++;
        stack.push({ level, override: undefined, isolate: true });
      } else overflowIsolates++;
    } else if (c === C.PDI) {
      if (overflowIsolates > 0) overflowIsolates--;
      else if (validIsolates > 0) {
        overflowEmbeddings = 0;
        while (!top().isolate) stack.pop();
        stack.pop();
        validIsolates--;
      }
      levels[i] = top().level;
      const { override } = top();
      if (override !== undefined) classes[i] = override;
    } else if (c === C.PDF) {
      if (overflowIsolates === 0) {
        if (overflowEmbeddings > 0) overflowEmbeddings--;
        else if (!top().isolate && stack.length > 1) stack.pop();
      }
    } else if (c !== C.BN) {
      const { override } = top();
      if (override !== undefined) classes[i] = override;
    }
  });
  return levels;
}

/** X9, X10: positions that are resolved together, the insides of isolates left out. */
function isolatingRuns(
  original: readonly C[],
  levels: Uint8Array,
  match: ReadonlyMap<number, number>,
): number[][] {
  const runs: number[][] = [];
  let run: number[] = [];
  for (let i = 0; i < original.length; i++) {
    if (isRemoved(original[i] as C)) continue;
    const last = run.at(-1);
    if (last !== undefined && levels[last] !== levels[i]) {
      runs.push(run);
      run = [];
    }
    run.push(i);
  }
  if (run.length > 0) runs.push(run);

  const startingAt = new Map(runs.map((r) => [r[0] as number, r]));
  const sequences: number[][] = [];
  for (const first of runs) {
    const start = first[0] as number;
    // Joined to the run that holds its isolate.
    if (original[start] === C.PDI && match.has(start)) continue;
    const sequence = [...first];
    for (;;) {
      const last = sequence.at(-1) as number;
      const next = isIsolate(original[last] as C) ? match.get(last) : undefined;
      const continuation = next === undefined ? undefined : startingAt.get(next);
      if (!continuation) break;
      sequence.push(...continuation);
    }
    sequences.push(sequence);
  }
  return sequences;
}

/** W1 to W7, over the classes of one sequence. */
function resolveWeak(t: C[], before: C): void {
  let previous = before;
  let strong = before;
  for (let i = 0; i < t.length; i++) {
    if (t[i] === C.NSM) t[i] = previous >= C.LRI ? C.ON : previous;
    previous = t[i] as C;
    if (t[i] === C.EN && strong === C.AL) t[i] = C.AN;
    else if (t[i] === C.L || t[i] === C.R || t[i] === C.AL) strong = t[i] as C;
  }
  for (let i = 0; i < t.length; i++) if (t[i] === C.AL) t[i] = C.R;
  for (let i = 1; i + 1 < t.length; i++) {
    const around = t[i - 1] === t[i + 1] ? t[i - 1] : undefined;
    if (t[i] === C.ES && around === C.EN) t[i] = C.EN;
    else if (t[i] === C.CS && (around === C.EN || around === C.AN)) t[i] = around;
  }
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== C.ET) continue;
    let end = i;
    while (t[end] === C.ET) end++;
    const number = t[i - 1] === C.EN || t[end] === C.EN;
    t.fill(number ? C.EN : C.ON, i, end);
    i = end - 1;
  }
  strong = before;
  for (let i = 0; i < t.length; i++) {
    const c = t[i] as C;
    if (c === C.ES || c === C.CS) t[i] = C.ON;
    else if (c === C.L || c === C.R) strong = c;
    else if (c === C.EN && strong === C.L) t[i] = C.L;
  }
}

/** Numbers count as right to left for the neutrals around them. */
const strongOf = (c: C | undefined): C | undefined =>
  c === C.L ? C.L : c === C.R || c === C.EN || c === C.AN ? C.R : undefined;

/** N0: both brackets of a pair take one direction. */
function resolveBrackets(
  t: C[],
  chars: readonly string[],
  nonspacing: readonly boolean[],
  before: C,
  embedding: C,
): void {
  const open: { readonly close: string; readonly at: number }[] = [];
  const found: [number, number][] = [];
  for (let i = 0; i < t.length; i++) {
    if (t[i] !== C.ON) continue;
    const char = canonical(chars[i] as string);
    const close = OPENING.get(char);
    if (close !== undefined) {
      if (open.length === 63) break;
      open.push({ close, at: i });
    } else if (CLOSING.has(char)) {
      const at = lastIndexWhere(open, (o) => o.close === char);
      if (at < 0) continue;
      found.push([(open[at] as (typeof open)[number]).at, i]);
      open.length = at;
    }
  }
  found.sort((a, b) => a[0] - b[0]);
  for (const [start, end] of found) {
    let inside: C | undefined;
    for (let i = start + 1; i < end; i++) {
      const strong = strongOf(t[i]);
      if (strong === undefined) continue;
      inside = strong;
      if (strong === embedding) break;
    }
    if (inside === undefined) continue;
    let direction = embedding;
    if (inside !== embedding) {
      let context = before;
      for (let i = start - 1; i >= 0; i--) {
        const strong = strongOf(t[i]);
        if (strong === undefined) continue;
        context = strong;
        break;
      }
      if (context === inside) direction = inside;
    }
    for (const at of [start, end]) {
      t[at] = direction;
      for (let i = at + 1; nonspacing[i]; i++) t[i] = direction;
    }
  }
}

/** N1, N2: neutrals between two equal directions take it, others the direction around them. */
function resolveNeutral(t: C[], before: C, after: C, embedding: C): void {
  for (let i = 0; i < t.length; i++) {
    if (!isNeutral(t[i] as C)) continue;
    let end = i;
    while (end < t.length && isNeutral(t[end] as C)) end++;
    const left = i === 0 ? before : strongOf(t[i - 1]);
    const right = end === t.length ? after : strongOf(t[end]);
    t.fill(left === right ? (left ?? embedding) : embedding, i, end);
    i = end - 1;
  }
}

export interface ParagraphLevels {
  /** Of the paragraph: 1 when it runs right to left. */
  readonly base: 0 | 1;
  /** Per UTF-16 unit; odd runs right to left. Undefined when everything runs left to right. */
  readonly levels: Uint8Array | undefined;
}

/** Levels of one paragraph. `auto` takes the direction of its first letter. */
export function resolveLevels(text: string, direction: "auto" | "ltr" | "rtl"): ParagraphLevels {
  if (direction !== "rtl" && !MAY_REORDER.test(text)) return { base: 0, levels: undefined };
  const chars = [...text];
  const original = chars.map(classOf);
  const match = matchIsolates(original);
  const base =
    direction === "auto"
      ? (firstStrong(original, match, 0, original.length) ?? 0)
      : direction === "rtl"
        ? 1
        : 0;
  const classes = [...original];
  const embeddings = explicitLevels(classes, match, base);
  const levels = embeddings.slice();

  for (const run of isolatingRuns(original, embeddings, match)) {
    const first = run[0] as number;
    const last = run.at(-1) as number;
    const level = embeddings[first] as number;
    // Next to the sequence, skipping what X9 removes.
    let i = first - 1;
    while (i >= 0 && isRemoved(original[i] as C)) i--;
    const before = directionOf(Math.max(level, i < 0 ? base : (embeddings[i] as number)));
    let k = last + 1;
    while (k < original.length && isRemoved(original[k] as C)) k++;
    const open = isIsolate(original[last] as C) && !match.has(last);
    const outside = k >= original.length || open ? base : (embeddings[k] as number);
    const after = directionOf(Math.max(level, outside));

    const t = run.map((at) => classes[at] as C);
    const embedding = directionOf(level);
    resolveWeak(t, before);
    resolveBrackets(
      t,
      run.map((at) => chars[at] as string),
      run.map((at) => original[at] === C.NSM),
      before,
      embedding,
    );
    resolveNeutral(t, before, after, embedding);
    run.forEach((at, n) => {
      const c = t[n];
      // I1, I2
      if ((level & 1) === 0) levels[at] = level + (c === C.R ? 1 : c === C.L ? 0 : 2);
      else levels[at] = level + (c === C.R ? 0 : 1);
    });
  }

  // L1: separators and the spaces before them or at the end follow the paragraph.
  let trailing = true;
  for (let i = original.length - 1; i >= 0; i--) {
    const c = original[i] as C;
    if (c === C.B || c === C.S) trailing = true;
    else if (c !== C.WS && !isIsolate(c) && c !== C.PDI && !isRemoved(c)) trailing = false;
    if (trailing) levels[i] = base;
    // Removed characters go with what is in front of them.
    else if (isRemoved(c)) levels[i] = i > 0 ? (levels[i - 1] as number) : base;
  }

  const units = new Uint8Array(text.length);
  let unit = 0;
  chars.forEach((char, i) => {
    units.fill(levels[i] as number, unit, unit + char.length);
    unit += char.length;
  });
  return { base, levels: units };
}

/** L2: the order things of these levels stand in on a line, from left to right. */
export function visualOrder(levels: readonly number[]): number[] {
  const order = levels.map((_, i) => i);
  const highest = Math.max(0, ...levels);
  for (let level = highest; level > 0; level--) {
    for (let i = 0; i < order.length; i++) {
      let end = i;
      while (end < order.length && (levels[order[end] as number] as number) >= level) end++;
      if (end - i > 1) order.splice(i, end - i, ...order.slice(i, end).reverse());
      i = Math.max(i, end);
    }
  }
  return order;
}
