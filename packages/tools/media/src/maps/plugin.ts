import { existsSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { BuildServiceKey, type OwnedFileInfo } from "@takten/build";
import { parseTilemap } from "@takten/tilemap";
import {
  importLdtk,
  importTiled,
  type ImportedMap,
  type ImportIssue,
  type ImportResult,
} from "@takten/tilemap/import";
import {
  assertWritable,
  configFile,
  definePlugin,
  problemFile,
  ProblemError,
  spellingOnDisk,
  writeIfChanged,
  type Problem,
  type Project,
} from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";

import { filesIn, misspelt, refusedError, takeSpelling, untilUnchanged } from "../importFiles";

export const name = "maps";

export const Config = Schema.Struct({
  /** The folder with the maps, relative to the project. Outside the assets folder, or they would ship. */
  from: Schema.String.check(Schema.isMinLength(1)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("maps")),
  ),
  /** Which IntGrid values of LDtk are walls, by layer. */
  solid: Schema.optionalKey(Schema.Record(Schema.String, Schema.Array(Schema.Int))),
});
type MapsConfig = Schema.Schema.Type<typeof Config>;

/** Next to every imported map. */
const OBJECTS = ".objects.json";

type Texts = Readonly<Record<string, string>>;

/** Sorted: numbers of tiles and the order of sources follow it. */
async function readTexts(dir: string, glob: string): Promise<Texts> {
  const read = async (path: string) => [path, await Bun.file(join(dir, path)).text()] as const;
  return Object.fromEntries(await Promise.all(filesIn(dir, glob).map(read)));
}

const hashOf = (...texts: readonly Texts[]): string =>
  Bun.SHA256.hash(JSON.stringify(texts.map((each) => Object.entries(each).sort())), "hex");

const pick = (texts: Texts, suffix: RegExp): Texts =>
  Object.fromEntries(Object.entries(texts).filter(([path]) => suffix.test(path)));

const list = (issues: readonly ImportIssue[]) =>
  issues.map(({ where, message }) => `\n- ${where}: ${message}`).join("");

interface Imported {
  /** By path in the assets folder. */
  readonly files: Texts;
  /** Paths in the assets folder. */
  readonly images: ReadonlySet<string>;
  readonly issues: readonly ImportIssue[];
  /** Additions that have no place any more, one text per map or project. */
  readonly lost: readonly string[];
}

async function importMaps(
  { root, assetsDir }: Project,
  from: string,
  solid: MapsConfig["solid"],
  sources: Texts,
  previous: Texts,
): Promise<Imported> {
  const images = new Set<string>();
  /** `path` is relative to the project, like those of the maps. */
  const texture = (path: string): string => {
    const asset = relative(assetsDir, join(root, path)).replaceAll("\\", "/");
    if (asset.startsWith("../")) {
      throw new Error(
        `the image ${path} is not in the assets folder; move it there, and choose it again in the map editor`,
      );
    }
    const found = spellingOnDisk(assetsDir, asset);
    if (found !== asset) {
      const other = found === undefined ? "" : `, only ${found}`;
      throw new Error(
        `the image ${path} is not there${other}; choose the right one in the map editor`,
      );
    }
    images.add(asset);
    return asset;
  };
  const files = new Map<string, string>();
  const issues: ImportIssue[] = [];
  const lost: string[] = [];
  const add = (
    source: string,
    result: ImportResult,
    objectsOf: (map: ImportedMap, i: number) => string,
  ) => {
    if (result.lost.length > 0) {
      lost.push(
        `${source}: what was added in the engine's editor has no place any more; bring it back in the map, or remove the addition:${list(result.lost)}`,
      );
    }
    const objects = result.maps.map((map, i): [string, string] => [
      `${objectsOf(map, i)}${OBJECTS}`,
      `${JSON.stringify(map, null, 2)}\n`,
    ]);
    for (const [path, text] of [...Object.entries(result.documents), ...objects]) {
      // Names of levels come from the file.
      if (!posix.normalize(path).startsWith(`${from}/`)) {
        throw new Error(`${source}: ${path} would be outside the folder ${from}`);
      }
      if (files.has(path)) throw new Error(`${source}: another map becomes ${path} as well`);
      files.set(path, text);
    }
    issues.push(
      ...result.issues.map((issue) => ({ ...issue, where: `${source}: ${issue.where}` })),
    );
  };

  const tiled = pick(sources, /\.t[ms]j$/);
  const maps = Object.keys(tiled).filter((path) => path.endsWith(".tmj"));
  if (maps.length > 0) {
    const tileset = `${from}/tiled.tileset.json`;
    const result = await importTiled({ files: tiled, tileset, texture, previous });
    // It makes one map of each file, in their order.
    add("Tiled", result, (_, i) => (maps[i] as string).replace(/\.tmj$/, ""));
  }
  const ldtk = pick(sources, /\.ldtkl?$/);
  for (const project of Object.keys(ldtk).filter((path) => path.endsWith(".ldtk"))) {
    const tileset = project.replace(/\.ldtk$/, ".tileset.json");
    const result = importLdtk({
      project,
      files: ldtk,
      tileset,
      texture,
      previous,
      ...(solid && { solid }),
    });
    add(project, result, ({ name }) => posix.join(posix.dirname(project), name));
  }
  return { files: Object.fromEntries(files), images, issues, lost };
}

/** Documents of imported maps, which have objects next to them. */
const importedMaps = (documents: Texts) =>
  Object.entries(documents).flatMap(([path, text]) => {
    const objects = path.replace(/\.tilemap\.json$/, OBJECTS);
    return objects === path || documents[objects] === undefined ? [] : [{ path, objects, text }];
  });

const refused = (project: Project, refusals: readonly { path?: string; message: string }[]) =>
  refusedError(
    name,
    refusals.map(({ path, message }): Problem => ({
      severity: "error",
      code: name,
      message,
      ...(path !== undefined && { file: problemFile(project, join(project.assetsDir, path)) }),
    })),
  );

/** The numbers of its sources are in the maps, also in those of other people. A new one would begin with 1 again. */
function assertTileSetsThere(project: Project, documents: Texts): void {
  const layers = importedMaps(documents).flatMap(
    ({ path, text }) => parseTilemap(text, path).layers,
  );
  const named = new Set(layers.map(({ tileset }) => tileset));
  const gone = [...named].filter((path) => !existsSync(join(project.assetsDir, path)));
  if (gone.length === 0) return;
  const message =
    "it is gone, but imported maps use its numbers; bring it back, or delete those maps too: then the tiles get new numbers, and maps of your own may show other ones";
  throw refused(
    project,
    gone.map((path) => ({ path, message })),
  );
}

/** A map that is gone or has another name leaves its documents behind, with what was added to them. */
function assertNoneLeft(project: Project, documents: Texts, files: Texts): void {
  const refusals = importedMaps(documents).flatMap(({ path, objects, text }) => {
    if (files[path] !== undefined) return [];
    const { layers } = parseTilemap(text, path);
    const layer = layers.find(({ zIndex, ySort }) => zIndex !== 0 || ySort);
    if (!layer) return [];
    const message = `no map becomes it any more, but its layer "${layer.name}" has a zIndex or ySort from the engine's editor; rename it and ${objects} like the map, or delete both; without the second file, the first one is a map of your own`;
    return [{ path, message }];
  });
  if (refusals.length > 0) throw refused(project, refusals);
}

/** Turns the maps of Tiled and LDtk into documents in the assets folder. The map of the other editor stays the source. */
export const mapsPlugin = definePlugin({
  name,
  Config,
  requires: [BuildServiceKey],
  layer: ({ from, solid }: MapsConfig) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        let issues: readonly ImportIssue[] = [];
        /** The sources of the last import, and the documents as it left them. */
        let done: { readonly key: string; readonly images: ReadonlySet<string> } | undefined;
        /** Why files have to keep their name, by path in the project. Not of documents that a refused import has no place for. */
        let reasons: ReadonlyMap<string, OwnedFileInfo> = new Map();

        yield* build.before(
          "maps",
          async (project, record) => {
            const { root, assetsDir } = project;
            const dir = resolve(root, from);
            const folder = relative(root, dir).replaceAll("\\", "/");
            if (!existsSync(dir) || folder === "" || folder.startsWith("..")) {
              throw new Error(
                `[maps] ${configFile(root)}: "from" is ${from}, which is not a folder in the project`,
              );
            }
            if (!relative(assetsDir, dir).startsWith("..")) {
              throw new Error(`[maps] ${dir} is in the assets folder, so the maps would ship`);
            }
            const inFolder = (texts: Texts): Texts =>
              Object.fromEntries(
                Object.entries(texts).map(([path, text]) => [`${folder}/${path}`, text]),
              );
            const update = async () => {
              const sources = inFolder(await readTexts(dir, "**/*.{tmj,tsj,ldtk,ldtkl}"));
              for (const path of new Bun.Glob("**/*.tmx").scanSync({ cwd: dir, onlyFiles: true })) {
                if (existsSync(join(dir, path.replace(/tmx$/, "tmj")))) continue;
                throw new Error(`${path} is XML; save the map as JSON (.tmj) in Tiled`);
              }
              let documents = inFolder(
                await readTexts(join(assetsDir, folder), "**/*.{tileset,tilemap,objects}.json"),
              );
              assertTileSetsThere(project, documents);
              const isThere = (image: string) => spellingOnDisk(assetsDir, image) === image;
              if (done?.key === hashOf(sources, documents) && [...done.images].every(isThere))
                return;
              let imported = await importMaps(project, folder, solid, sources, documents);
              const oldNames = new Map(
                Object.keys(imported.files).flatMap((path) => {
                  const found = misspelt(assetsDir, path);
                  return found === undefined ? [] : [[found, path] as const];
                }),
              );
              if (oldNames.size > 0) {
                // What was added to them is only found under the new name.
                documents = Object.fromEntries(
                  Object.entries(documents).map(([path, text]) => [
                    oldNames.get(path) ?? path,
                    text,
                  ]),
                );
                imported = await importMaps(project, folder, solid, sources, documents);
              }
              issues = imported.issues;
              const inProject = (asset: string) =>
                relative(root, join(assetsDir, asset)).replaceAll("\\", "/");
              reasons = new Map([
                ...[...imported.images].map((path): [string, OwnedFileInfo] => [
                  inProject(path),
                  { kind: "referenced-by-map", folder },
                ]),
                ...Object.keys(imported.files).map((path): [string, OwnedFileInfo] => [
                  inProject(path),
                  { kind: "generated-from", source: folder, tool: "maps" },
                ]),
                ...Object.keys(sources).map((path): [string, OwnedFileInfo] => [
                  path,
                  { kind: "source-of-generated", tool: "maps" },
                ]),
              ]);
              if (imported.lost.length > 0) {
                throw refused(
                  project,
                  imported.lost.map((message) => ({ message })),
                );
              }
              assertNoneLeft(project, documents, imported.files);
              for (const [path, text] of Object.entries(imported.files)) {
                await assertWritable(join(assetsDir, path), text);
              }
              // From here on, nothing is refused.
              for (const path of oldNames.values()) takeSpelling(assetsDir, path, record);
              for (const [path, text] of Object.entries(imported.files)) {
                const file = join(assetsDir, path);
                const expected = documents[path] ?? null;
                if ((await writeIfChanged(file, text, { expected })) !== "unchanged") {
                  record?.({ file, content: text, expected });
                }
              }
              const key = hashOf(sources, { ...documents, ...imported.files });
              done = { key, images: imported.images };
            };
            try {
              await untilUnchanged(update);
            } catch (cause) {
              if (cause instanceof ProblemError) throw cause;
              throw new Error(`[maps] ${dir}: ${(cause as Error).message}`, { cause });
            }
          },
          {
            inputs: ["code", "documents", "assetPaths", "assetContent"],
            inputDirectories: ({ root, assetsDir }) => [
              from,
              join(assetsDir, relative(root, resolve(root, from))),
            ],
          },
          name,
        );

        yield* build.owned("maps", (file) => reasons.get(file), name);
        yield* build.check(
          "maps",
          () =>
            issues.map(({ where, message, count }) => ({
              severity: "warning" as const,
              message: `${where}: ${message}${count > 1 ? ` (${count} times)` : ""}`,
            })),
          name,
        );
      }),
    ),
});

export default mapsPlugin;
