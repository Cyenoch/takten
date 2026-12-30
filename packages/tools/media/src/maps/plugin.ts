import { existsSync, readFileSync, mkdirSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { DataReader } from "@takten/assets";
import { dataEqual, serializeDataJson, type DataRoot } from "@takten/commands";
import { parseDocument, serializeDocument } from "@takten/scene";
import { remapImportedLayers } from "@takten/tilemap/editing";
import {
  BuildServiceKey,
  listProjectFiles,
  loadAuthoring,
  type OwnedFileInfo,
} from "@takten/build";
import { parseTilemap } from "@takten/tilemap";
import {
  importLdtk,
  importTiled,
  readRevision,
  type ImportedMap,
  type ImportIssue,
  type ImportResult,
} from "@takten/tilemap/import";
import {
  configFile,
  definePlugin,
  sha256Hex,
  problemFile,
  ProblemError,
  spellingOnDisk,
  type Problem,
  type Project,
} from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";

import { lockProject } from "@takten/session";
import { mapAtlases } from "./atlas";
import { publishMaps, recoverMaps } from "./publish";
import { filesIn, misspelt, refusedError, takeSpelling, untilUnchanged } from "../importFiles";

export const name = "maps";

export const Config = Schema.Struct({
  /** The folder with the maps, relative to the project. Outside the assets folder, or they would ship. */
  from: Schema.String.check(Schema.isMinLength(1)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("maps")),
  ),
  /** Approves only the exact conversion report and input revision shown by a refused import. */
  acceptConversion: Schema.optionalKey(Schema.String),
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
  readonly atlases: ReturnType<typeof mapAtlases>;
  /** By path in the assets folder. */
  readonly files: Texts;
  /** Paths in the assets folder. */
  readonly images: ReadonlySet<string>;
  readonly issues: readonly ImportIssue[];
  /** Additions that have no place any more, one text per map or project. */
  readonly lost: readonly string[];
}

async function importMaps(
  project: Project,
  from: string,
  solid: MapsConfig["solid"],
  sources: Texts,
  previous: Texts,
): Promise<Imported> {
  const { root, assetsDir } = project;
  const atlases = mapAtlases(project, from);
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
    const objects = result.maps.map((map, i): [string, string] => {
      const path = objectsOf(map, i) + OBJECTS;
      const owner = source === "Tiled" ? maps[i] : source;
      const before = previous[path];
      const baseline = sha256Hex(serializeDataJson(map as unknown as DataRoot));
      const incoming = { ...map, imported: { source: owner, baseline, coverage: result.coverage } };
      const serialized = JSON.stringify(incoming, null, 2) + "\n";
      if (before !== undefined) {
        const existing = JSON.parse(before);
        if (dataEqual(existing, JSON.parse(serialized))) return [path, before];
        const { imported: prior, ...data } = existing;
        if (sha256Hex(serializeDataJson(data)) !== (prior?.baseline ?? baseline))
          lost.push(
            path +
              ": unexplained local changes to map objects; keep a copy before replacing the sidecar",
          );
      }
      return [path, serialized];
    });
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

  const tiled = pick(sources, /\.t[ms]?j$/);
  const maps = Object.keys(tiled).filter((path) => path.endsWith(".tmj"));
  if (maps.length > 0) {
    const tileset = `${from}/tiled.tileset.json`;
    const result = await importTiled({
      files: tiled,
      tileset,
      texture,
      previous,
      bakeAtlas: atlases.bakeAtlas,
    });
    // It makes one map of each file, in their order.
    add("Tiled", result, (_, i) => (maps[i] as string).replace(/\.tmj$/, ""));
  }
  const ldtk = pick(sources, /\.ldtkl?$/);
  for (const project of Object.keys(ldtk).filter((path) => path.endsWith(".ldtk"))) {
    const tileset = project.replace(/\.ldtk$/, ".tileset.json");
    const result = importLdtk({
      project,
      files: ldtk,
      bakeAtlas: atlases.bakeAtlas,
      tileset,
      texture,
      previous,
      ...(solid && { solid }),
    });
    add(project, result, ({ name }) => posix.join(posix.dirname(project), name));
  }
  return { files: Object.fromEntries(files), images, issues, lost, atlases };
}

function revisionOf(path: string, text: string) {
  const r = new DataReader(JSON.parse(text), path);
  return r.has("imported") ? readRevision(r) : undefined;
}

/** Retain legacy maps identified by a sidecar and newer maps with embedded ownership. */
const importedMaps = (documents: Texts) =>
  Object.entries(documents).flatMap(([path, text]) => {
    const objects = path.replace(/\.tilemap\.json$/, OBJECTS);
    if (objects === path) return [];
    const revision = revisionOf(path, text);
    return revision || documents[objects] !== undefined ? [{ path, objects, text, revision }] : [];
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
  const refusals = importedMaps(documents).flatMap(({ path, objects, text, revision }) => {
    if (files[path] !== undefined) return [];
    const { layers } = parseTilemap(text, path);
    if (revision?.overrides.length) {
      const { id, x, y, base, value } = revision.overrides[0]!;
      return [
        {
          path,
          message:
            revision.source +
            " layer " +
            id +
            " (" +
            x +
            "," +
            y +
            "): base " +
            base +
            ", incoming missing layer, local " +
            value +
            ". Detach or restore the missing source.",
        },
      ];
    }
    const layer = layers.find(({ zIndex, ySort }) => zIndex !== 0 || ySort);
    if (!layer) return [];
    const message = `no map becomes it any more, but its layer "${layer.name}" has a zIndex or ySort from the engine's editor; rename it and ${objects} like the map, or delete both`;
    return [{ path, message }];
  });
  if (refusals.length > 0) throw refused(project, refusals);
}

async function layerReferences(project: Project, previous: Texts, files: Texts) {
  const moves = new Map<string, { before: readonly string[]; after: readonly string[] }>();
  for (const { path, revision } of importedMaps(previous)) {
    if (!revision) continue;
    const before = revision.ids;
    const after = files[path] === undefined ? [] : revisionOf(path, files[path])!.ids;
    if (before.some((id, i) => id !== after[i])) moves.set(path, { before, after });
  }
  const prior: Record<string, string> = {},
    next: Record<string, string> = {};
  if (!moves.size) return { prior, next };
  const paths = listProjectFiles(project.root, /\.(scene|prefab)$/);
  if (!paths.length) return { prior, next };
  const { registry } = await loadAuthoring(project);
  const docs = new Map(
    paths.map((path) => {
      const text = readFileSync(join(project.root, path), "utf8");
      prior[path] = text;
      return [path, parseDocument(text, path, registry)];
    }),
  );
  for (const [path, doc] of remapImportedLayers(docs, registry, moves)) {
    next[path] = doc === docs.get(path) ? prior[path]! : serializeDocument(doc, path, registry);
  }
  return { prior, next };
}

/** Turns the maps of Tiled and LDtk into documents in the assets folder. The map of the other editor stays the source. */
export const mapsPlugin = definePlugin({
  name,
  Config,
  requires: [BuildServiceKey],
  layer: ({ from, solid, acceptConversion }: MapsConfig) =>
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
            if (folder === "" || folder.startsWith("..")) {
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
              const sources = inFolder(await readTexts(dir, "**/*.{tmj,tsj,tj,ldtk,ldtkl}"));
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
                ...[...Object.keys(imported.files), ...imported.atlases.requests.keys()].map(
                  (path): [string, OwnedFileInfo] => [
                    inProject(path),
                    { kind: "generated-from", source: folder, tool: "maps" },
                  ],
                ),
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
              if (issues.length) {
                const review = sha256Hex(
                  JSON.stringify([
                    1,
                    sources,
                    solid,
                    issues,
                    [...imported.atlases.requests.keys()],
                  ]),
                );
                if (review !== acceptConversion)
                  throw refused(project, [
                    {
                      message:
                        "Review these map conversions before publishing. Set acceptConversion to " +
                        review +
                        " to accept this source revision:" +
                        list(issues),
                    },
                  ]);
              }
              const atlases = await imported.atlases.render();
              const references = await layerReferences(project, documents, imported.files);
              const verify = () => {
                if (!imported.atlases.unchanged())
                  throw new Error("Map images changed during import. Review the updated atlas.");
                for (const [path, text] of Object.entries(sources))
                  if (readFileSync(join(root, path), "utf8") !== text)
                    throw new Error(path + " changed during import; review the new source");
              };
              verify();
              for (const path of oldNames.values()) takeSpelling(assetsDir, path, record);
              if (Object.keys(imported.files).length || Object.keys(references.next).length) {
                mkdirSync(assetsDir, { recursive: true });
                await publishMaps(
                  root,
                  assetsDir,
                  folder,
                  documents,
                  imported.files,
                  verify,
                  record,
                  references,
                  atlases,
                );
              }
              const key = hashOf(sources, { ...documents, ...imported.files });
              done = atlases.length ? undefined : { key, images: imported.images };
            };
            const release = await lockProject(root, 30000, undefined, "imports");
            try {
              await recoverMaps(root, assetsDir, folder, record);
              if (!existsSync(dir))
                throw new Error(
                  configFile(root) +
                    ': "from" is ' +
                    from +
                    ", which is not a folder in the project",
                );
              await untilUnchanged(update);
            } catch (cause) {
              if (cause instanceof ProblemError) throw cause;
              throw new Error(`[maps] ${dir}: ${(cause as Error).message}`, { cause });
            } finally {
              release();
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
