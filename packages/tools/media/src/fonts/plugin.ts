import { join } from "node:path";
import { AssetsServiceKey, BuildServiceKey, type AssetContext } from "@takten/build";
import { definePlugin, matchesAny } from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";
import { convert } from "fontverter";
import { Blob as HarfBuzzBlob, Face } from "harfbuzzjs";
import subsetFont from "subset-font";

import { cached } from "../cache";
import {
  ALWAYS,
  chooseCharacters,
  INPUT_SETS,
  type MissingGlyph,
  type UsedText,
} from "./characters";
import { keysWithoutScreen, screenCharacters } from "./screens";
import { readMessages, sceneTexts, usesFont } from "./texts";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const globs = Schema.Array(nonEmpty).check(Schema.isMinLength(1));

const rule = Schema.Struct({
  /** Font files, relative to the assets folder. */
  include: globs.pipe(Schema.withDecodingDefaultKey(Effect.succeed(["**/*"]))),
  /** Messages that are shown in this font, e.g. `["title.*"]`. */
  keys: globs.pipe(Schema.withDecodingDefaultKey(Effect.succeed(["**"]))),
  /** Languages that are shown in this font; all by default. */
  locales: globs.pipe(Schema.withDecodingDefaultKey(Effect.succeed(["**"]))),
  /** More characters, e.g. of texts that code puts together. */
  text: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  /** Files of the project, with globs, whose characters are all needed, e.g. tables with names. */
  files: Schema.Array(nonEmpty).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
  /** What players can type: a known set, or files with the characters. */
  input: Schema.optionalKey(Schema.Union([Schema.Literals(["gb2312"]), globs])),
  /** Characters that the device may draw because the font does not have them. */
  allowMissing: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
  /** Fixes axes of a variable font, e.g. `{ "wght": 400 }`. Mini games cannot set them later. */
  axes: Schema.optionalKey(
    Schema.Record(Schema.String.check(Schema.isBetweenLength(4, 4)), Schema.Finite),
  ),
});
type Rule = Schema.Schema.Type<typeof rule>;

export const name = "fonts";

export const Config = Schema.Struct({
  /** The first rule that includes a font applies. A font without a rule is shipped as it is. */
  fonts: Schema.Array(rule).pipe(Schema.withDecodingDefaultKey(Effect.succeed([{}]))),
  /** Messages that each screen shows, e.g. `{ "menu": ["menu.*", "common.*"] }`, for `@project/characters`. */
  screens: Schema.optionalKey(Schema.Record(nonEmpty, globs)),
});
type FontsConfig = Schema.Schema.Type<typeof Config>;

/** Only used in vertical text, which `@takten/text` does not have. */
const VERTICAL = new Set(["vert", "vrt2", "vkrn", "vpal", "vhal", "valt"]);
const VERTICAL_TABLES = ["vhea", "vmtx", "VORG"];

const LISTED = 20;

async function fileTexts(
  { root }: AssetContext["project"],
  patterns: readonly string[],
): Promise<UsedText[]> {
  const texts: UsedText[] = [];
  for (const pattern of patterns) {
    const files = [...new Bun.Glob(pattern).scanSync({ cwd: root, onlyFiles: true })].sort();
    if (files.length === 0) throw new Error(`no file of the project matches "${pattern}"`);
    for (const file of files) {
      const text = await Bun.file(join(root, file)).text();
      texts.push({ text, where: file, required: true });
    }
  }
  return texts;
}

async function usedTexts(
  path: string,
  { keys, locales, text, files, input }: Rule,
  { project, scenes, target, i18n }: AssetContext,
): Promise<UsedText[]> {
  const texts: UsedText[] = [ALWAYS];
  for (const message of await readMessages(project, target, i18n)) {
    const { locale, key, file } = message;
    if (!matchesAny(locales, locale) || (key !== undefined && !matchesAny(keys, key))) continue;
    texts.push({
      text: message.text,
      where: `message "${key}" (${locale}${file === undefined ? "" : `, ${file}`})`,
      required: key !== undefined,
    });
  }
  for (const { font, ...scene } of sceneTexts(scenes ?? {})) {
    if (font === undefined || usesFont(font, path)) texts.push({ ...scene, required: true });
  }
  if (text !== "") texts.push({ text, where: 'the rule\'s "text"', required: true });
  texts.push(...(await fileTexts(project, files)));
  if (typeof input === "string") {
    texts.push({ text: INPUT_SETS[input](), where: `the input set ${input}`, required: true });
  } else if (input) {
    texts.push(...(await fileTexts(project, input)));
  }
  return texts;
}

function missingGlyphs(path: string, missing: readonly MissingGlyph[]): Error {
  const lines = missing.slice(0, LISTED).map(({ character, where }) => {
    const code = (character.codePointAt(0) as number).toString(16).toUpperCase().padStart(4, "0");
    return `  ${character} (U+${code}) in ${where}`;
  });
  if (missing.length > LISTED) lines.push(`  and ${missing.length - LISTED} more`);
  return new Error(
    `[fonts] ${path} has no glyph for ${missing.length} character(s) the game shows; change the text or the font, or list them in "allowMissing" to let the device draw them:\n${lines.join("\n")}`,
  );
}

/** What is needed to choose characters and features, from any font format. */
async function inspect(path: string, content: Uint8Array) {
  let sfnt: Uint8Array;
  try {
    sfnt = await convert(Buffer.from(content), "sfnt");
  } catch (cause) {
    throw new Error(`[fonts] cannot read ${path}: ${(cause as Error).message}`, { cause });
  }
  const face = new Face(new HarfBuzzBlob(new Uint8Array(sfnt).buffer));
  const available = new Set(face.collectUnicodes());
  if (available.size === 0) throw new Error(`[fonts] cannot read ${path}: it has no characters`);
  const features = new Set([
    ...face.getTableFeatureTags("GSUB"),
    ...face.getTableFeatureTags("GPOS"),
  ]);
  return {
    available,
    features: [...features].filter((tag) => !VERTICAL.has(tag)).sort(),
    axes: Object.keys(face.getAxisInfos()),
    isCff: Buffer.from(sfnt.subarray(0, 4)).toString("latin1") === "OTTO",
  };
}

/** For tests of what a screen draws ahead. */
export { screenCharacters, type Screens } from "./screens";

/** Reduces fonts to the characters the game shows, and fails if one of them has no glyph. */
export const fontsPlugin = definePlugin({
  name,
  Config,
  requires: [AssetsServiceKey, BuildServiceKey],
  layer: (config: FontsConfig) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const build = yield* BuildServiceKey;
        const { screens } = config;
        if (screens) {
          yield* build.module(
            "characters",
            {
              // Derived from takten.json `i18n` catalogs (generated in Batch 1) and screen config.
              inputs: ["code", "locales", "assetPaths", "assetContent"],
              async source(project, context) {
                if (!project.config.i18n) {
                  throw new Error('[fonts] "screens" needs "i18n" in takten.json');
                }
                const characters = screenCharacters(
                  screens,
                  await readMessages(project, context?.target ?? "dev", context?.i18n),
                );
                return `// Generated from the messages and the "screens" of @takten/media/fonts; do not edit.
/** What to draw ahead for a screen, by screen and language. Without ASCII, "…" and "•". */
export const characters = ${JSON.stringify(characters, null, 2)} as const;
`;
              },
            },
            name,
          );
          yield* build.check(
            "screens",
            async ({ project, target, i18n }) => {
              if (!project.config.i18n) {
                throw new Error('[fonts] "screens" needs "i18n" in takten.json');
              }
              const keys = keysWithoutScreen(screens, await readMessages(project, target, i18n));
              if (keys.length === 0) return [];
              const more = keys.length > LISTED ? ` and ${keys.length - LISTED} more` : "";
              const message = `${keys.length} message(s) belong to no screen and are not drawn ahead: ${keys.slice(0, LISTED).join(", ")}${more}`;
              return [{ severity: "warning", message }];
            },
            name,
          );
        }

        yield* assets.importer(
          "fonts",
          {
            extensions: ["ttf", "otf", "woff", "woff2"],
            async convert({ path, content }, context) {
              const { target, project } = context;
              if (target === "dev") return undefined;
              const found = config.fonts.find(({ include }) => matchesAny(include, path));
              if (!found) return undefined;
              const bytes = await content.bytes();
              const font = await inspect(path, bytes);
              if (target !== "web" && font.isCff) {
                throw new Error(
                  `[fonts] ${path} has PostScript outlines (CFF), and ${target} reads only TrueType; use the .ttf version of the font`,
                );
              }
              const unknown = Object.keys(found.axes ?? {}).filter(
                (axis) => !font.axes.includes(axis),
              );
              if (unknown.length > 0) {
                throw new Error(
                  `[fonts] ${path} has no axis "${unknown.join('", "')}"; it has: ${font.axes.join(", ") || "none"}`,
                );
              }
              let texts: UsedText[];
              try {
                texts = await usedTexts(path, found, context);
              } catch (cause) {
                const { message } = cause as Error;
                throw new Error(message.startsWith("[") ? message : `[fonts] ${path}: ${message}`, {
                  cause,
                });
              }
              const { characters, missing } = chooseCharacters(
                font.available,
                texts,
                found.allowMissing,
              );
              if (missing.length > 0) throw missingGlyphs(path, missing);
              const options = {
                targetFormat: target === "web" ? ("woff2" as const) : ("sfnt" as const),
                keepFeatures: font.features,
                dropTables: VERTICAL_TABLES,
                ...(found.axes && { variationAxes: found.axes }),
              };
              const subset = await cached(
                project,
                "font",
                bytes,
                { characters, options },
                () => subsetFont(Buffer.from(bytes), characters, options),
                context.signal,
              );
              return {
                // With both extensions, so that `body.ttf` and `body.woff2` do not become one file.
                name: `${path}.${target === "web" ? "woff2" : "ttf"}`,
                content: new Blob([new Uint8Array(subset)]),
              };
            },
          },
          name,
        );
      }),
    ),
});

export default fontsPlugin;
