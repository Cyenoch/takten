import { isColorEmoji, isInvisible } from "@takten/text";

/** A text the game can show, and where it comes from. */
export interface UsedText {
  readonly text: string;
  /** For messages, e.g. `message "menu.start" (zh-CN, locales/zh-CN.json)`. */
  readonly where: string;
  /** Characters of other texts are kept if the font has them, and come from the device if not. */
  readonly required: boolean;
}

const range = (from: number, to: number): string =>
  String.fromCharCode(...Array.from({ length: to - from + 1 }, (_, i) => from + i));

/**
 * In every subset, as far as the font has them: ASCII, for numbers, names and whatever code puts together, and what
 * `@takten/text` draws without being told to, the ellipsis of shortened texts and the bullet of lists.
 */
export const ALWAYS: UsedText = {
  text: `${range(0x20, 0x7e)} …•`,
  where: "every subset",
  required: false,
};

/** The characters of GB 2312: 6,763 hanzi, and its punctuation, full-width forms, kana and symbols. */
function gb2312(): string {
  const decoder = new TextDecoder("gb18030");
  let text = "";
  for (let row = 0xa1; row <= 0xf7; row++) {
    for (let cell = 0xa1; cell <= 0xfe; cell++) {
      text += decoder.decode(Uint8Array.of(row, cell));
    }
  }
  // What GB 2312 leaves open is private use or unassigned in the bigger character set that is decoded here.
  return text.replace(/[\p{Co}\p{Cn}�]/gu, "");
}

export const INPUT_SETS = { gb2312 } as const;

const graphemes = new Intl.Segmenter("en", { granularity: "grapheme" });
const IGNORABLE = /^[\p{Default_Ignorable_Code_Point}\p{Zs}]$/u;

/** The characters of a text that a font has to draw. The device draws colour emoji. */
function drawnCharacters(text: string): string[] {
  const drawn: string[] = [];
  // A letter and its accent are drawn as one glyph where there is one.
  for (const { segment } of graphemes.segment(text.normalize("NFC"))) {
    if (!isColorEmoji(segment)) drawn.push(...segment);
  }
  return drawn;
}

export interface MissingGlyph {
  readonly character: string;
  readonly where: string;
}

/** The characters a subset gets, sorted, and the ones it should have but the font does not. */
export function chooseCharacters(
  available: ReadonlySet<number>,
  texts: readonly UsedText[],
  allowMissing: string,
): { readonly characters: string; readonly missing: readonly MissingGlyph[] } {
  const kept = new Set<string>();
  const missing = new Map<string, MissingGlyph>();
  const allowed = new Set(allowMissing);
  for (const { text, where, required } of texts) {
    for (const character of drawnCharacters(text)) {
      if (available.has(character.codePointAt(0) as number)) kept.add(character);
      else if (
        required &&
        !allowed.has(character) &&
        !isInvisible(character) &&
        !IGNORABLE.test(character) &&
        !missing.has(character)
      ) {
        missing.set(character, { character, where });
      }
    }
  }
  return { characters: [...kept].sort().join(""), missing: [...missing.values()] };
}

const always = new Set(ALWAYS.text);

/** What drawing these texts needs besides `ALWAYS`, sorted. Letters stay together with their accents. */
export function charactersToDraw(texts: readonly string[]): string {
  const needed = new Set<string>();
  for (const { segment } of graphemes.segment(texts.join("\n").normalize("NFC"))) {
    if (always.has(segment) || isColorEmoji(segment)) continue;
    if (!isInvisible(segment) && !IGNORABLE.test(segment)) needed.add(segment);
  }
  return [...needed].sort().join("");
}
