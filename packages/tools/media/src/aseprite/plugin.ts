import { existsSync, lstatSync } from "node:fs";
import { rm } from "node:fs/promises";
import { basename, join, posix, relative, resolve } from "node:path";
import { BuildServiceKey, type OwnedFileInfo, type RecordImport } from "@takten/build";
import { isObject, stringifyCanonical, type JsonObject } from "@takten/scene";
import {
  assertWritable,
  configFile,
  definePlugin,
  FileChangedError,
  matchesAny,
  problemFile,
  ProblemError,
  removeUnchanged,
  spellingOnDisk,
  writeIfChanged,
  type Problem,
  type Project,
} from "@takten/tools-host";
import { Effect, Layer, Schema } from "effect";

import {
  filesIn,
  misspelt,
  readSymlinkTarget,
  refusedError,
  takeSpelling,
  unlinkConfinedSymlink,
  untilUnchanged,
} from "../importFiles";
import { clipDocument, hasAdditions, importOf, withoutPlace } from "./clip";
import { readDrawing, type Drawing } from "./drawing";

const CLIP = ".clip.json";

export const name = "aseprite";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));

export const Config = Schema.Struct({
  /** The folder with the drawings, relative to the project. Outside the assets folder, or they would ship. */
  from: nonEmpty.pipe(Schema.withDecodingDefaultKey(Effect.succeed("art"))),
  /** Drawings whose layers stay apart, e.g. `["units/*"]`, relative to that folder. */
  separate: Schema.Array(nonEmpty).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
});
type AsepriteConfig = Schema.Schema.Type<typeof Config>;

const problemIn = (project: Project, file: string, message: string, path?: string): Problem => ({
  severity: "error",
  code: name,
  message,
  file: problemFile(project, file),
  ...(path !== undefined && { path }),
});

function parseClip(project: Project, file: string, text: string) {
  try {
    const doc = JSON.parse(text) as JsonObject;
    if (!isObject(doc)) throw new Error("not a clip");
    return { doc, imported: importOf(doc) };
  } catch (cause) {
    throw refusedError(name, [problemIn(project, file, (cause as Error).message)]);
  }
}

/** The folders of a picture from that of its drawing on. */
function foldersOf(picture: string, folder: string): string[] {
  const names = picture
    .slice(folder.length + 1)
    .split("/")
    .slice(0, -1);
  return [folder, ...names.map((_, i) => [folder, ...names.slice(0, i + 1)].join("/"))];
}

const OWN_PICTURE = /(?:^|\/)\d+\.png$/;
const IN_DRAWING = /^(.+?\.(?:ase|aseprite))\/(?:.+\/)?\d+\.png$/;

/**
 * Brings the files of one drawing up to date. What is refused is refused before anything is written. If somebody saves
 * meanwhile or the disk is full, a part can be written already, and the next import goes on from there.
 */
async function writeDrawing(
  project: Project,
  source: string,
  drawing: Drawing,
  isGone: (picture: string) => boolean,
  record?: RecordImport,
): Promise<void> {
  const { assetsDir } = project;
  const { folder, pictures, clips } = drawing;
  const dir = join(assetsDir, folder);
  misspelt(assetsDir, folder);
  // Where upper and lower case are the same, the names are still the old ones here.
  const current = new Set(
    [...clips.keys()].map((path) => basename(spellingOnDisk(assetsDir, path) ?? path)),
  );
  const refusals: Problem[] = [];
  const gone: { file: string; text: string; linkTarget?: string }[] = [];
  for (const clip of filesIn(dir, `*${CLIP}`)) {
    if (current.has(clip)) continue;
    const file = join(dir, clip);
    const entry = lstatSync(file, { throwIfNoEntry: false });
    if (!entry) throw new FileChangedError(file);
    const linkTarget = entry.isSymbolicLink() ? readSymlinkTarget(file) : undefined;
    const text = await Bun.file(file).text();
    const { doc, imported } = parseClip(project, file, text);
    // Somebody else's, which only lies here.
    if (!imported) continue;
    if (hasAdditions(doc, imported)) {
      const tag = clip.slice(0, -CLIP.length);
      const message = `${source} has no tag "${tag}" any more, but this clip has additions; rename the file like the new tag, or delete it`;
      refusals.push(problemIn(project, file, message));
    }
    gone.push({ file, text, linkTarget });
  }
  const documents: { file: string; text: string; expected: string | null }[] = [];
  for (const [path, clip] of clips) {
    const file = join(assetsDir, path);
    const expected = existsSync(file) ? await Bun.file(file).text() : null;
    const previous = expected === null ? {} : parseClip(project, file, expected).doc;
    for (const { path: at, message } of withoutPlace(clip, previous, isGone)) {
      refusals.push(problemIn(project, file, message, at));
    }
    documents.push({ file, text: stringifyCanonical(clipDocument(clip, previous)), expected });
  }
  if (refusals.length > 0) throw refusedError(name, refusals);
  for (const { file, text } of documents) await assertWritable(file, text);
  for (const [path, png] of pictures) await assertWritable(join(assetsDir, path), png);

  const folders = new Set([...pictures.keys()].flatMap((path) => foldersOf(path, folder)));
  for (const path of [...folders, ...clips.keys()]) takeSpelling(assetsDir, path, record);
  for (const { file, text, expected } of documents) {
    if ((await writeIfChanged(file, text, { expected })) !== "unchanged") {
      record?.({ file, content: text, expected });
    }
  }
  for (const { file, text, linkTarget } of gone) {
    if (linkTarget !== undefined) unlinkConfinedSymlink(assetsDir, file, linkTarget);
    else {
      removeUnchanged(file, text);
      record?.({ file, content: null, expected: text });
    }
  }
  for (const [path, png] of pictures) {
    const file = join(assetsDir, path);
    if ((await writeIfChanged(file, png)) !== "unchanged") record?.({ file, content: png });
  }
  for (const picture of filesIn(dir, "**/*.png")) {
    if (OWN_PICTURE.test(picture) && !pictures.has(`${folder}/${picture}`)) {
      const file = join(dir, picture);
      await rm(file);
      record?.({ file, content: null });
    }
  }
}

/** A drawing that is gone or has another name leaves its clips behind, with what was added to them. */
async function assertNoneLeft(project: Project, known: ReadonlySet<string>): Promise<void> {
  const { assetsDir } = project;
  const refusals: Problem[] = [];
  for (const path of filesIn(assetsDir, `**/*.{ase,aseprite}/*${CLIP}`)) {
    const folder = posix.dirname(path);
    if (known.has(folder)) continue;
    const file = join(assetsDir, path);
    const { doc, imported } = parseClip(project, file, await Bun.file(file).text());
    if (!imported || !hasAdditions(doc, imported)) continue;
    const message = `there is no drawing ${folder} any more, but this clip has additions; rename its folder like the drawing, or delete the clip; without "imported" in it, it is a clip of your own`;
    refusals.push(problemIn(project, file, message));
  }
  if (refusals.length > 0) throw refusedError(name, refusals);
}

/** Turns Aseprite files into pictures and clips in the assets folder. The Aseprite file stays the source. */
export const asepritePlugin = definePlugin({
  name,
  Config,
  requires: [BuildServiceKey],
  layer: ({ from, separate }: AsepriteConfig) =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const build = yield* BuildServiceKey;
        /** By source, for as long as the file stays the same. */
        let known = new Map<string, { readonly hash: string; readonly drawing: Drawing }>();
        /** Why files have to keep their name, by path in the project. Not of clips that a refused import has no place for. */
        let reasons: ReadonlyMap<string, OwnedFileInfo> = new Map();

        yield* build.before(
          "aseprite",
          async (project, record) => {
            const dir = resolve(project.root, from);
            if (!existsSync(dir)) {
              throw new Error(
                `[aseprite] ${configFile(project.root)}: "from" is ${from}, but ${dir} does not exist`,
              );
            }
            if (!relative(project.assetsDir, dir).startsWith("..")) {
              throw new Error(
                `[aseprite] ${dir} is in the assets folder, so the drawings would ship`,
              );
            }
            const sources = filesIn(dir, "**/*.{ase,aseprite}");
            const unused = separate.filter((glob) => !sources.some((s) => matchesAny([glob], s)));
            if (unused.length > 0) {
              throw new Error(`[aseprite] no drawing in ${dir} matches "${unused.join('", "')}"`);
            }
            const next: typeof known = new Map();
            for (const source of sources) {
              const file = join(dir, source);
              try {
                const bytes = await Bun.file(file).bytes();
                const hash = Bun.SHA256.hash(bytes, "hex");
                const apart = matchesAny(separate, source);
                const before = known.get(source);
                const drawing =
                  before?.hash === hash ? before.drawing : await readDrawing(bytes, source, apart);
                next.set(source, { hash, drawing });
              } catch (cause) {
                throw new Error(`[aseprite] ${file}: ${(cause as Error).message}`, { cause });
              }
            }
            known = next;
            const inProject = (file: string) => relative(project.root, file).replaceAll("\\", "/");
            reasons = new Map(
              [...known].flatMap(([source, { drawing }]): [string, OwnedFileInfo][] => {
                const own = inProject(join(dir, source));
                const made = [...drawing.pictures.keys(), ...drawing.clips.keys()];
                return [
                  [own, { kind: "source-of-generated", tool: "aseprite" }],
                  ...made.map((path): [string, OwnedFileInfo] => [
                    inProject(join(project.assetsDir, path)),
                    { kind: "generated-from", source: own, tool: "aseprite" },
                  ]),
                ];
              }),
            );
            const { assetsDir } = project;
            // Where upper and lower case are the same, a folder can still have the old name here.
            const folders = new Set(
              sources.map((source) => spellingOnDisk(assetsDir, source) ?? source),
            );
            await assertNoneLeft(project, folders);
            const pictures = new Set(
              [...known.values()].flatMap(({ drawing }) => [...drawing.pictures.keys()]),
            );
            /** Those of a drawing that is gone or has another name are only there if somebody kept them. */
            const isGone = (text: string) => {
              const [path = ""] = text.split("#");
              const folder = IN_DRAWING.exec(path)?.[1];
              if (folder === undefined || pictures.has(path)) return false;
              return folders.has(folder) || spellingOnDisk(assetsDir, path) !== path;
            };
            const refusals: Problem[] = [];
            for (const [source, { drawing }] of known) {
              const file = join(dir, source);
              try {
                await untilUnchanged(() =>
                  writeDrawing(project, inProject(file), drawing, isGone, record),
                );
              } catch (cause) {
                if (!(cause instanceof ProblemError)) {
                  throw new Error(`[aseprite] ${file}: ${(cause as Error).message}`, { cause });
                }
                refusals.push(...cause.problems);
              }
            }
            if (refusals.length > 0) throw refusedError(name, refusals);
          },
          {
            inputs: ["code", "documents", "assetPaths", "assetContent"],
            inputDirectories: () => [from],
          },
          name,
        );
        yield* build.owned("aseprite", (file) => reasons.get(file), name);

        yield* build.module(
          "aseprite",
          {
            inputs: ["code", "documents", "assetPaths", "assetContent"],
            source: async () => {
              const slices = Object.fromEntries(
                [...known].flatMap(([source, { drawing }]) =>
                  Object.keys(drawing.slices).length > 0 ? [[source, drawing.slices]] : [],
                ),
              );
              return `// Generated from the Aseprite files; do not edit.
/** By drawing, slice and picture, in pixels. */
export const slices = ${JSON.stringify(slices, null, 2)} as const;
`;
            },
          },
          name,
        );
      }),
    ),
});

export default asepritePlugin;
