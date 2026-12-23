import { documentKind, type DocumentIssue } from "@takten/scene";
import { Schema } from "effect";

import { assetUses, isWithin, type AssetUsers } from "./assetUses";
import { defineCommand } from "./command";
import type { Draft } from "./draft";
import { CommandError } from "./errors";
import { inFolderOnDisk, sameNameOn, type FileMove, type ProjectDisk } from "./moves";

/**
 * Where uploaded and deleted files wait while a step can still bring them back. Only one session at a time knows what
 * is there, so a host empties it when it starts, and nothing else of `.takten`.
 */
export const STAGED_FILES = ".takten/files";

export const isStaged = (file: string): boolean =>
  isWithin(STAGED_FILES, file) && file !== STAGED_FILES;

/** What was in each file of a step when it last moved, by the path where it waits or has waited. */
export type Versions = ReadonlyMap<string, string>;

/**
 * Looks at the files that `moves` takes from or to where they wait. Nothing else keeps what is in them, so none may move with
 * another content than in `known`, which is from the last time.
 */
export function readVersions(
  disk: Pick<ProjectDisk, "version">,
  moves: readonly FileMove[],
  known: Versions = new Map(),
): Versions {
  const versions = new Map<string, string>();
  const missing: DocumentIssue[] = [];
  const changed: DocumentIssue[] = [];
  for (const { from, to } of moves) {
    const waiting = [from, to].find(isStaged);
    if (waiting === undefined) continue;
    // Nobody knows the file by the path where it waits.
    const issue = { file: waiting === from ? to : from, path: "" };
    const version = disk.version(from);
    if (version === null) missing.push({ ...issue, message: `${from} is not on disk` });
    else if (version !== (known.get(waiting) ?? version)) {
      changed.push({ ...issue, message: `${from} has changed on disk since` });
    } else versions.set(waiting, version);
  }
  const textOf = (issues: readonly DocumentIssue[]) =>
    issues.map(({ file, message }) => `${file}: ${message}`).join("; ");
  if (missing.length > 0)
    throw new CommandError({ code: "NOT_FOUND", message: textOf(missing), issues: missing });
  if (changed.length > 0)
    throw new CommandError({ code: "FILE_CHANGED", message: textOf(changed), issues: changed });
  return versions;
}

/** Whoever closes the project without saving has what is on disk, and needs the files that it names. */
export function assertNotSaved(
  disk: Pick<ProjectDisk, "saved" | "sameName">,
  users: Pick<AssetUsers, "registry" | "kindOf" | "assetsDir">,
  moves: readonly FileMove[],
): void {
  const leaving = moves.filter(({ to }) => isStaged(to));
  if (leaving.length === 0) return;
  const { registry, kindOf, assetsDir } = users;
  const saved = { ...disk.saved(), registry, kindOf, assetsDir };
  const issues = leaving.flatMap(({ from }) =>
    assetUses(saved, from, sameNameOn(disk)).map(({ file, path }) => ({
      file,
      path,
      message: `names ${from}`,
    })),
  );
  if (issues.length === 0) return;
  const files = [...new Set(issues.map(({ file }) => file))].join(", ");
  const names = leaving.map(({ from }) => from).join(", ");
  throw new CommandError({
    code: "UNSAVED_FILE",
    message: `save ${files} first: on disk it names ${names}`,
    issues,
  });
}

export const projectPath = (description: string) =>
  Schema.String.annotate({ description }).check(
    Schema.makeFilter(
      (text) =>
        (!/[\\\0]|^[A-Za-z]:/.test(text) &&
          text.split("/").every((p) => !["", ".", ".."].includes(p))) ||
        "use a path inside the project, like assets/enemies/slime.png",
    ),
  );
const staged = (description: string) =>
  projectPath(description).check(
    Schema.makeFilter((text) => isStaged(text) || `use a path in ${STAGED_FILES}`),
  );

const refuse = (message: string) => new CommandError({ code: "NOT_ALLOWED", message });

/** A picture, sound or font: what is not a scene, prefab or data file, which `document.write` writes and deletes. */
function assertPlainAsset(draft: Draft, file: string): void {
  if (!isWithin(draft.assetsDir, file) || file === draft.assetsDir) {
    throw refuse(`${file} is outside ${draft.assetsDir}`);
  }
  if (documentKind(file) !== null || draft.kindOf(file) !== undefined) {
    throw refuse(`${file} is a document; use document.write for it`);
  }
}

const taken = (file: string, message: string) =>
  new CommandError({
    code: "TARGET_EXISTS",
    message: `${message} ${file}`,
    issues: [{ file, path: "", message }],
  });

export const addAsset = defineCommand(
  "asset.add",
  `Moves files that wait in ${STAGED_FILES}, e.g. uploads, into the assets folder. Never replaces a file.`,
  Schema.Struct({
    files: Schema.Array(
      Schema.Struct({
        from: staged(`The waiting file, e.g. ${STAGED_FILES}/3f2a/torch.png`),
        to: projectPath("Where it goes, e.g. assets/props/torch.png"),
      }),
    ).check(Schema.isMinLength(1)),
  }),
  (draft, { files: wanted }) => {
    const files = wanted.map(({ from, to }) => ({ from, to: inFolderOnDisk(draft.disk, to) }));
    const sameName = sameNameOn(draft.disk);
    const existing = new Set(draft.disk?.list().map(sameName));
    const added = new Set<string>();
    for (const { to } of files) {
      assertPlainAsset(draft, to);
      const name = sameName(to);
      if (existing.has(name)) throw taken(to, "there already is");
      if (added.has(name)) throw taken(to, "two of the files would be");
      added.add(name);
    }
    draft.move(files);
  },
);

export const deleteAsset = defineCommand(
  "asset.delete",
  `Moves a picture, sound or other file of the assets folder to ${STAGED_FILES}, where undo finds it. Refused while a document or data file names it, in the editor or on disk.`,
  Schema.Struct({
    file: projectPath("E.g. assets/props/torch.png"),
    to: staged(`Any new path, e.g. ${STAGED_FILES}/9c1d/torch.png`),
  }),
  (draft, { file, to }) => {
    assertPlainAsset(draft, file);
    if (draft.disk && !draft.disk.list().includes(file)) {
      throw new CommandError({ code: "NOT_FOUND", message: `there is no ${file}` });
    }
    const uses = assetUses(draft, file, sameNameOn(draft.disk));
    if (uses.length > 0) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: `${file} is used by ${[...new Set(uses.map((use) => use.file))].join(", ")}`,
        issues: uses.map((use) => ({ file: use.file, path: use.path, message: `names ${file}` })),
      });
    }
    draft.move([{ from: file, to }]);
  },
);
