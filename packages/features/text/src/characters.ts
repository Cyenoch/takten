import { LineBreaker } from "linebreak";
import { collectGraphemes } from "unicode-segmenter/grapheme";

/** Letters that join their neighbours: a run of them is drawn as a whole, so the canvas shapes it. */
const JOINED: readonly RegExp[] = [
  /(?![\p{Nd}\p{P}\p{S}])[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Mongolian}\u0640]/u,
  /(?![\p{Nd}\p{P}])[\p{Script=Devanagari}\p{Script=Bengali}\p{Script=Tamil}\p{Script=Telugu}\p{Script=Kannada}\p{Script=Malayalam}\p{Script=Gujarati}\p{Script=Gurmukhi}\p{Script=Oriya}\p{Script=Sinhala}]/u,
];

const INVISIBLE = /^[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u;
const COLOR_EMOJI = /\p{Emoji_Presentation}|\ufe0f/u;

/** Where a text cursor may stand, also inside joined words: what a reader calls a character. */
export const splitCursorUnits = (text: string): string[] => collectGraphemes(text);

/** The units that are measured, broken and drawn: characters and joined words. */
export function splitCharacters(text: string): string[] {
  const characters = splitCursorUnits(text);
  if (!JOINED.some((letter) => letter.test(text))) return characters;
  const units: string[] = [];
  let open = -1;
  for (const char of characters) {
    const script = JOINED.findIndex((letter) => letter.test(char));
    if (script >= 0 && script === open) units[units.length - 1] += char;
    else units.push(char);
    open = script;
  }
  return units;
}

export const isInvisible = (char: string): boolean => INVISIBLE.test(char);
/** Drawn in its own colours, so it must not be tinted. */
export const isColorEmoji = (char: string): boolean => COLOR_EMOJI.test(char);
export const isNewline = (char: string): boolean => /^(?:\r\n|[\n\r\u2028\u2029])$/.test(char);
/** Spaces a line may break after. No-break spaces are not among them. */
export const isSpace = (char: string): boolean =>
  /^[ \t\u1680\u2000-\u2006\u2008-\u200a\u205f\u3000]$/.test(char);

const WIDE: readonly (readonly [number, number])[] = [
  [0x1100, 0x115f],
  [0x2600, 0x27bf],
  [0x2e80, 0x303e],
  [0x3041, 0xa4cf],
  [0xa960, 0xa97f],
  [0xac00, 0xd7a3],
  [0xf900, 0xfaff],
  [0xfe30, 0xfe6f],
  [0xff01, 0xff9f],
  [0xffe0, 0xffe6],
  [0x1f1e6, 0x1f64f],
  [0x1f680, 0x1f6ff],
  [0x1f900, 0x1faff],
  [0x20000, 0x3fffd],
];

/** Ideographs, kana, hangul, full-width forms and emoji. */
export function isWide(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return code >= 0x1100 && WIDE.some(([from, to]) => code >= from && code <= to);
}

const CJK = String.raw`[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]`;
const LONE = new RegExp(String.raw`^[\p{P}\s]*${CJK}[\p{P}\p{M}～\s]*$`, "u");

/** One ideograph, kana or hangul syllable, with nothing but punctuation around it. */
export const isLoneCharacter = (text: string): boolean => LONE.test(text);

/** Scripts written without spaces whose words only a dictionary knows. */
const SPACELESS_LETTER =
  /(?=\p{L})[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
/** Thai and Lao vowels that are written in front of their consonant, and signs that follow a word. */
const LEADING_VOWEL = /^[\u0e40-\u0e44\u0ec0-\u0ec4]/;
const TRAILING_SIGN = /^[\u0e2f\u0e30\u0e32\u0e45\u0e46\u0eaf\u0eb0\u0eb2\u0ec6\u17d7]/;

export type WordSegmenter = (
  text: string,
) => Iterable<{ readonly index: number; readonly isWordLike?: boolean }>;

/** The host's dictionary, or undefined where there is none (older mini-game clients). */
export function hostSegmenter(): WordSegmenter | undefined {
  if (typeof Intl === "undefined" || !("Segmenter" in Intl)) return undefined;
  const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });
  return (text) => segmenter.segment(text);
}

/** Stricter than the standard: "～", "〃" and "•" never start a line, and "C++" and "100%%" stay whole. */
const KEPT = /.[～〃•]|([+%])\1/su;
/** A number up to the character after it, which is or begins its unit: "3 秒", "20%的", "5+ 层". */
const NUMBER_WITH_UNIT = new RegExp(String.raw`\p{Nd}[%％‰+]?\p{Zs}*(?=${CJK})`, "gu");

/**
 * The offsets a line may start at, by the Unicode line breaking rules (UAX #14). These leave scripts without spaces to a
 * dictionary; without one their lines break between syllables, which is readable but can split a word.
 */
export function lineStarts(text: string, segmenter: WordSegmenter | undefined): Set<number> {
  const starts = new Set<number>();
  const breaker = new LineBreaker(text);
  for (let next = breaker.nextBreak(); next; next = breaker.nextBreak()) {
    const { position } = next;
    if (!KEPT.test(text.slice(position - 1, position + 1))) starts.add(position);
  }
  for (const { 0: number, index } of text.matchAll(NUMBER_WITH_UNIT)) {
    starts.delete(index + number.length);
  }
  if (!SPACELESS_LETTER.test(text)) return starts;

  const words = segmenter && new Set(Array.from(segmenter(text), (word) => word.index));
  let at = 0;
  let left = "";
  for (const right of splitCursorUnits(text)) {
    if (
      SPACELESS_LETTER.test(left) &&
      SPACELESS_LETTER.test(right) &&
      !LEADING_VOWEL.test(left) &&
      !TRAILING_SIGN.test(right) &&
      (!words || words.has(at))
    )
      starts.add(at);
    at += right.length;
    left = right;
  }
  return starts;
}
