/** One character of a bitmap font, in pixels of its page. */
export interface BitmapGlyph {
  readonly page: number;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** From the pen position and the top of the line to the top-left corner of the image. */
  readonly offsetX: number;
  readonly offsetY: number;
  readonly advance: number;
}

/** Pages that hold distances to the edge of the characters instead of pictures: sharp at any size. */
export interface DistanceField {
  readonly type: "sdf" | "msdf" | "mtsdf";
  /** Width of the band around the edge that the distances cover, in pixels of the page. */
  readonly range: number;
}

export interface BitmapFont {
  /** The font size the pages were drawn at; every other number scales with it. */
  readonly size: number;
  /** From the top of the line to the baseline. */
  readonly base: number;
  readonly lineHeight: number;
  /** Texture handles. */
  readonly pages: readonly number[];
  readonly glyphs: ReadonlyMap<string, BitmapGlyph>;
  /** Keyed by the two characters. */
  readonly kernings: ReadonlyMap<string, number>;
  readonly field?: DistanceField;
  /** How the pages are scaled. Absent: as the textures are set up. */
  readonly filter?: "linear" | "nearest";
}

type Values = ReadonlyMap<string, unknown>;
interface FontRecord {
  readonly tag: string;
  readonly values: Values;
}

/** One record per line of the text form or element of the XML form. */
function* readText(source: string): Generator<FontRecord> {
  for (const [, tag = "", rest = ""] of source.matchAll(
    /^\s*<?(info|common|page|char|kerning|distanceField)\s([^\n]*)/gm,
  )) {
    const values = new Map<string, unknown>();
    for (const [, key = "", quoted, bare] of rest.matchAll(/(\w+)=(?:"([^"]*)"|([^\s"/>]+))/g)) {
      if (!values.has(key)) values.set(key, quoted ?? bare ?? "");
    }
    yield { tag, values };
  }
}

/** The JSON form: the same records as objects, with the page files as a list of names. */
function* readJson(source: string, prefix: string): Generator<FontRecord> {
  const json = JSON.parse(source) as Readonly<Record<string, unknown>>;
  const record = (tag: string, value: unknown): FontRecord => ({
    tag,
    values: new Map(Object.entries((value ?? {}) as object)),
  });
  const list = (key: string): readonly unknown[] => {
    const value = json[key] ?? [];
    if (!Array.isArray(value)) throw new Error(`${prefix}"${key}" is not a list`);
    return value;
  };
  for (const tag of ["info", "common", "distanceField"]) {
    const entry = json[tag];
    if (entry === undefined) continue;
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new Error(`${prefix}"${tag}" must be an object, got ${JSON.stringify(entry)}`);
    }
    yield record(tag, entry);
  }
  for (const [id, file] of list("pages").entries()) yield record("page", { id, file });
  for (const char of list("chars")) yield record("char", char);
  for (const kerning of list("kernings")) yield record("kerning", kerning);
}

function readField(values: Values, prefix: string): DistanceField | undefined {
  const rawType = values.get("fieldType");
  if (typeof rawType !== "string" || rawType.trim() === "") {
    throw new Error(
      `${prefix}"distanceField.fieldType" must be a non-empty string, got ${JSON.stringify(rawType)}`,
    );
  }
  const type = rawType.trim();
  if (type === "none") return undefined;
  if (type !== "sdf" && type !== "msdf" && type !== "mtsdf") {
    throw new Error(
      `${prefix}"distanceField.fieldType" "${type}" is not supported; use "mtsdf", "msdf", "sdf", or "none"`,
    );
  }
  const rawRange = values.get("distanceRange");
  const validRangeInput =
    typeof rawRange === "number" || (typeof rawRange === "string" && rawRange.trim() !== "");
  const range = validRangeInput ? Number(rawRange) : Number.NaN;
  if (!Number.isFinite(range) || range <= 0) {
    throw new Error(
      `${prefix}"distanceField.distanceRange" must be a finite number above 0, got ${JSON.stringify(rawRange)}`,
    );
  }
  return { type, range };
}

/** Reads a BMFont descriptor in text, XML or JSON form. `pageTexture` turns a page's file name into a texture handle. */
export function parseBitmapFont(
  source: string,
  pageTexture: (file: string) => number,
  fileName?: string,
): BitmapFont {
  const prefix = fileName ? `${fileName}: ` : "";
  const glyphs = new Map<string, BitmapGlyph>();
  const kernings = new Map<string, number>();
  const pages: number[] = [];
  let size = 0;
  let base = 0;
  let lineHeight = 0;
  let field: DistanceField | undefined;
  let filter: BitmapFont["filter"];

  const records = /^\s*\{/.test(source) ? readJson(source, prefix) : readText(source);
  for (const { tag, values } of records) {
    const num = (key: string): number => {
      const value = Number(values.get(key) ?? Number.NaN);
      if (!Number.isFinite(value)) throw new Error(`${prefix}"${tag}" has no number "${key}"`);
      return value;
    };
    const char = (key: string): string => String.fromCodePoint(num(key));
    if (tag === "distanceField") {
      field = readField(values, prefix);
    } else if (tag === "info") {
      // Negative when the size was matched to the character height.
      size = Math.abs(num("size"));
      // Drawn without smoothing: a pixel font.
      if (String(values.get("smooth")) === "0") filter = "nearest";
    } else if (tag === "common") {
      lineHeight = num("lineHeight");
      base = num("base");
    } else if (tag === "page") {
      const file = values.get("file");
      if (typeof file !== "string" || file === "") throw new Error('"page" has no file name');
      pages[num("id")] = pageTexture(file);
    } else if (tag === "char") {
      // Some exporters write a "missing character" with id -1.
      if (num("id") < 0) continue;
      glyphs.set(char("id"), {
        page: num("page"),
        x: num("x"),
        y: num("y"),
        width: num("width"),
        height: num("height"),
        offsetX: num("xoffset"),
        offsetY: num("yoffset"),
        advance: num("xadvance"),
      });
    } else {
      kernings.set(char("first") + char("second"), num("amount"));
    }
  }

  if (!(size > 0 && lineHeight > 0) || glyphs.size === 0 || pages.length === 0) {
    throw new Error("not a BMFont file in text, XML or JSON form (binary files are not supported)");
  }
  for (const [char, { page }] of glyphs) {
    if (pages[page] === undefined)
      throw new Error(`"${char}" is on page ${page}, which is missing`);
  }
  return {
    size,
    base,
    lineHeight,
    pages,
    glyphs,
    kernings,
    ...(field && { field }),
    ...(filter && { filter }),
  };
}
