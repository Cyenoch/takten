import { DataReader } from "@takten/assets";
import { ImportOutput, resolvePath } from "./builder";
import type { ImportOptions } from "./types";

export interface TiledImportOptions extends ImportOptions {
  /**
   * JSON maps, external tile sets and object templates by path. For XML references in JSON,
   * supply the corresponding .tsj and .tj exports. Images resolve relative to their owner.
   */
  readonly files: Readonly<Record<string, string>>;
  /** Path for the tile set document that all maps share, e.g. "caves.tileset.json". */
  readonly tileset: string;
}

/** What a field is when the engine needs nothing for it, and what to report otherwise. */
export type Unsupported = Readonly<Record<string, readonly [normal: unknown, message: string]>>;

export const GID_MASK = 0x0fffffff;

const OBJECT_FIELDS =
  words(`capsule class ellipse gid height id name opacity point polygon polyline properties rotation text
  type visible width x y`);

export function words(text: string): readonly string[] {
  return text.split(/\s+/);
}

export const text = (r: DataReader, key: string): string => r.optional(key, (v) => v.string(), "");
export const number = (r: DataReader, key: string, fallback = 0): number =>
  r.optional(key, (v) => v.number(), fallback);
export const flag = (r: DataReader, key: string, fallback = false): boolean =>
  r.optional(key, (v) => v.boolean(), fallback);
export const list = (r: DataReader, key: string): readonly DataReader[] =>
  r.optional(key, (v) => v.list(), []);
export const classOf = (r: DataReader): string => text(r, "class") || text(r, "type");

export const readPoints = (r: DataReader): number[] =>
  r.list().flatMap((p) => [p.at("x").number(), p.at("y").number()]);

export function readProperties(r: DataReader): Record<string, unknown> {
  return Object.fromEntries(
    list(r, "properties").map((p) => [p.at("name").string(), p.at("value").value]),
  );
}

/** Tiled writes the alpha first: "#aarrggbb". */
export function readColor(r: DataReader, key: string): string | undefined {
  const color = text(r, key).replace("#", "").toLowerCase();
  if (color === "") return undefined;
  return color.length === 8 ? `#${color.slice(2)}${color.slice(0, 2)}` : `#${color}`;
}

/** Source files, references and field diagnostics shared by maps and tile sets. */
export class TiledSource {
  readonly output: ImportOutput;
  private readonly templates = new Map<string, DataReader>();

  constructor(readonly options: TiledImportOptions) {
    this.output = new ImportOutput(options, "tiled");
  }

  open(path: string, reference?: DataReader): DataReader {
    const file = Object.hasOwn(this.options.files, path) ? this.options.files[path] : undefined;
    if (file === undefined && reference) return reference.fail("missing file " + path);
    if (file === undefined)
      throw new Error(`[tilemap] the import needs "${path}"; add it to \`files\``);
    const source = `"${path}"`;
    return new DataReader(new DataReader(file, source).parsed(JSON.parse), source);
  }

  object(
    o: DataReader,
    path: string,
    where: string,
  ): { object: DataReader; template?: string; tileset?: DataReader } {
    if (!o.has("template")) {
      this.check(o, where, OBJECT_FIELDS, {});
      return { object: o };
    }
    const template = resolvePath(path, o.at("template").string()).replace(/\.tx$/i, ".tj");
    let document = this.templates.get(template);
    if (!document) {
      document = this.open(template, o.at("template"));
      document.at("type").oneOf(["template"]);
      this.templates.set(template, document);
    }
    const base = document.at("object");
    if (base.has("template"))
      base.at("template").fail("flatten the nested template before importing");
    const properties = new Map(
      [...list(base, "properties"), ...list(o, "properties")].map((p) => [
        p.at("name").string(),
        p.value,
      ]),
    );
    const inherited = { ...(base.value as Record<string, unknown>) };
    const shapes = ["polygon", "polyline", "point", "ellipse", "capsule", "text"];
    if (shapes.some((key) => o.has(key) && o.at(key).value !== false)) {
      for (const key of shapes) delete inherited[key];
    }
    const merged = {
      ...inherited,
      ...(o.value as Record<string, unknown>),
      class: classOf(o) || classOf(base),
      name: text(o, "name") || text(base, "name"),
      properties: [...properties.values()],
    } as Record<string, unknown>;
    delete merged.template;
    if (!number(o, "width") || !number(o, "height")) {
      merged.width = number(base, "width");
      merged.height = number(base, "height");
    }
    const inherit = base.has("gid") && !number(o, "gid");
    if (inherit) merged.gid = base.at("gid").integer(1, 0xffffffff);
    const object = new DataReader(merged, where + " template " + template);
    this.check(object, where, OBJECT_FIELDS, {});
    return {
      object,
      template,
      ...(inherit && { tileset: document.at("tileset") }),
    };
  }

  image(r: DataReader, path: string, where: string): string {
    const image = this.output.sourceImage(path, r.at("image").string(), where);
    const colorKey = readColor(r, "transparentcolor");
    if (!colorKey) return this.output.texture(image);
    if (!/^#[0-9a-f]{6}$/.test(colorKey))
      r.at("transparentcolor").fail("expected an RGB color key");
    if (!this.options.bakeAtlas) {
      this.output.issues.add(where, `color key ${colorKey} needs bakeAtlas or a PNG with alpha`);
      return image;
    }
    this.output.conversions.add(where, "color key " + colorKey + " decoded to alpha");
    return this.output.texture(image, colorKey);
  }

  /** Reports every field that is neither converted nor harmless, including those of later versions of Tiled. */
  check(r: DataReader, where: string, known: readonly string[], unsupported: Unsupported): void {
    for (const [key, value] of Object.entries(r.value as object)) {
      if (known.includes(key)) continue;
      const rule = Object.hasOwn(unsupported, key) ? unsupported[key] : undefined;
      if (!rule)
        this.output.issues.add(where, `"${key}" was left out: the importer does not know it`);
      else if (JSON.stringify(value) !== JSON.stringify(rule[0]))
        this.output.issues.add(where, rule[1]);
    }
  }
}
