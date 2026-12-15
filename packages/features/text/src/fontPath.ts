import { splitReference } from "@takten/assets";

export interface FontPathOptions {
  /** Paths of the files for bold and italic text, with options of their own. A style without a file is imitated. */
  readonly bold?: string;
  readonly italic?: string;
  readonly boldItalic?: string;
  /** Scaling of a bitmap font. Default: `nearest` for fonts drawn without smoothing, else that of its textures. */
  readonly filter?: "linear" | "nearest";
  /** Axes of a variable font, e.g. `{ wght: 650, wdth: 80 }`. */
  readonly axes?: Readonly<Record<string, number>>;
  /** OpenType features, e.g. `{ smcp: 1, liga: 0 }`. */
  readonly features?: Readonly<Record<string, number>>;
}

export interface FontFile extends FontPathOptions {
  readonly file: string;
  /** What the file itself contains, set for the files of `bold` and `italic`. */
  readonly weight?: "bold";
  readonly style?: "italic";
}

const PATHS = ["bold", "italic", "boldItalic"] as const;
const NUMBERS = ["axes", "features"] as const;
const WORDS = { filter: ["linear", "nearest"], weight: ["bold"], style: ["italic"] } as const;

/** Names a font and how to load it in one string, so scene files can store it. */
export const fontPath = <P extends string>(
  file: P,
  options: FontPathOptions,
): P | `${P}#${string}` => formatFontPath({ ...options, file });

export function formatFontPath<P extends string>(
  font: FontFile & { readonly file: P },
): P | `${P}#${string}` {
  const parts: string[] = [];
  for (const key of PATHS) {
    const path = font[key];
    if (path !== undefined) parts.push(`${key}=${path.replace(/[%&#]/g, encodeURIComponent)}`);
  }
  for (const key of NUMBERS) {
    const values = Object.entries(font[key] ?? {}).map(([tag, value]) => `${tag}:${value}`);
    if (values.length > 0) parts.push(`${key}=${values.join(",")}`);
  }
  for (const key of ["filter", "weight", "style"] as const) {
    if (font[key] !== undefined) parts.push(`${key}=${font[key]}`);
  }
  return parts.length === 0 ? font.file : `${font.file}#${parts.join("&")}`;
}

export function parseFontPath(path: string): FontFile {
  const { file, fragment } = splitReference(path);
  const invalid = (part: string) =>
    new Error(`[text] font path "${path}": "${part}" is not a font option`);
  if (file === "") throw new Error(`[text] font path "${path}" has no file`);
  const font: Record<string, unknown> = { file };
  for (const part of fragment?.split("&") ?? []) {
    const at = part.indexOf("=");
    const key = part.slice(0, Math.max(0, at));
    const value = part.slice(at + 1);
    if (PATHS.some((k) => k === key)) font[key] = decodeURIComponent(value);
    else if (NUMBERS.some((k) => k === key)) {
      const pairs = value.split(",").map((pair) => {
        const match = /^(\w{4}):(-?\d+(?:\.\d+)?)$/.exec(pair);
        if (!match) throw invalid(part);
        return [match[1] as string, Number(match[2])];
      });
      font[key] = Object.fromEntries(pairs);
    } else if (Object.hasOwn(WORDS, key)) {
      const words: readonly string[] = WORDS[key as keyof typeof WORDS];
      if (!words.includes(value)) throw invalid(part);
      font[key] = value;
    } else throw invalid(part);
  }
  return font as unknown as FontFile;
}
