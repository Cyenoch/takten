import { join, resolve } from "node:path";
import { mustRename, type Dir, type PublishPlace } from "@takten/tools-host/publish";
import { Effect, Schema } from "effect";

import type { RemoteFile } from "./assets";
import { formatBytes } from "./budget";
import type { BuildReport } from "./build";
import { isRemoteFile } from "./runtime/remoteFiles";

const folderName = (build: string): string => `${build}-remote`;

/** Next to the build and not in it, because the hosts' tools upload the whole folder of a build. */
export const remoteFolder = (outDir: string): string => folderName(resolve(outDir));

/**
 * The files of `remoteFolder` that builds wrote and nobody has removed yet. Only these are ever deleted. It sits beside
 * the build, so nobody uploads it with either folder.
 */
const ownedList = (leaf: string): string => `.${leaf}-remote.json`;

/**
 * A name as `remoteName` writes it, all in lower case. The list has no other spelling, so two names in it are two files
 * also where letter case is ignored, and adding and removing compare names as they are.
 */
const RemoteName = Schema.String.check(Schema.isPattern(/^[0-9a-f]{8}-\d+(?:\.[0-9a-z_]+)?$/));
const decodeOwned = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(RemoteName)));

export class RemoteFilesError extends Schema.TaggedError<RemoteFilesError>()("RemoteFilesError", {
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `remote files at ${this.path}: ${String(this.cause)}`;
  }
}

const failAt = (path: string) => (cause: unknown) => new RemoteFilesError({ path, cause });

const readOwned = Effect.fnUntraced(function* (parent: Dir, leaf: string) {
  const name = ownedList(leaf);
  const fail = failAt(join(parent.path, name));
  const text = yield* Effect.try({
    try: () => (parent.kind(name) === "missing" ? undefined : parent.read(name).toString()),
    catch: fail,
  });
  if (text === undefined) return new Set<string>();
  return new Set(yield* decodeOwned(text).pipe(Effect.mapError(fail)));
});

const writeOwned = (
  { parent, leaf, staging }: PublishPlace,
  before: ReadonlySet<string>,
  names: ReadonlySet<string>,
) => {
  const list = ownedList(leaf);
  const path = join(parent.path, list);
  if (before.size === names.size && [...names].every((name) => before.has(name)))
    return Effect.void;
  return Effect.try({
    try: () => {
      staging.write(list, `${JSON.stringify([...names].sort())}\n`);
      mustRename(staging.rename(list, parent, list, "replace"), `replacing ${path}`);
    },
    catch: failAt(path),
  });
};

/**
 * Runs before a build becomes current. It removes nothing, so the current build keeps all its files. It repairs an owned
 * file whose content does not fit its name any more. Any other content under a name that the build needs is an error,
 * and so is a file that is only there under a name with other letter case: a server tells the two names apart.
 * Files are recorded as owned before they are in the folder.
 */
export const addRemoteFiles = Effect.fn("addRemoteFiles")(function* (
  place: PublishPlace,
  files: readonly RemoteFile[],
) {
  const { parent, leaf, staging } = place;
  const owned = yield* readOwned(parent, leaf);
  if (files.length === 0 && owned.size === 0) return;
  // Also when there is nothing to add: a folder that cannot be cleaned up later is refused before the build is current.
  const folder = yield* parent.open(folderName(leaf), files.length > 0);
  if (!folder) return;

  // The names as the folder spells them. Where letter case is ignored, asking for `a.png` also finds `a.PNG`.
  const spelled = new Set(
    yield* Effect.try({ try: () => folder.list(), catch: failAt(folder.path) }),
  );
  const staged = new Map<string, "new" | "replace">();
  // Several subpackages can have the same file.
  for (const [name, content] of new Map(files.map((file) => [file.name, file.content]))) {
    yield* Effect.try({
      try: () => {
        const kind = folder.kind(name);
        if (kind !== "missing") {
          if (!spelled.has(name))
            throw new Error("already there under a name with other letter case");
          const there = kind === "file" ? folder.read(name) : undefined;
          if (there?.equals(content)) return;
          if (!there || !owned.has(name) || isRemoteFile(name, there)) {
            throw new Error("already there with other content");
          }
        }
        // Somebody copies everything in the folder, so only whole files are moved there.
        staging.write(name, content);
        staged.set(name, kind === "missing" ? "new" : "replace");
      },
      catch: failAt(join(folder.path, name)),
    });
  }
  yield* writeOwned(place, owned, new Set([...owned, ...staged.keys()]));
  for (const [name, mode] of staged) {
    const path = join(folder.path, name);
    yield* Effect.try({
      try: () => mustRename(staging.rename(name, folder, name, mode), "moving it there"),
      catch: failAt(path),
    });
  }
}, Effect.scoped);

const dropUnused = Effect.fnUntraced(function* (
  place: PublishPlace,
  files: readonly RemoteFile[],
  failed: RemoteFilesError[],
) {
  const { parent, leaf } = place;
  const used = new Set(files.map(({ name }) => name));
  const owned = yield* readOwned(parent, leaf);
  const unused = [...owned].filter((name) => !used.has(name));
  if (unused.length === 0) return;
  const path = join(parent.path, folderName(leaf));
  const folder = yield* parent
    .open(folderName(leaf), false)
    .pipe(Effect.mapError(({ problem }) => new RemoteFilesError({ path, cause: problem })));
  const stuck = new Set<string>();
  for (const name of folder ? unused : []) {
    const removed = yield* Effect.result(
      Effect.try({
        try: () => {
          if (folder?.kind(name) === "file" && isRemoteFile(name, folder.read(name)))
            folder.removeFile(name);
        },
        catch: failAt(join(path, name)),
      }),
    );
    if (removed._tag === "Success") continue;
    failed.push(removed.failure);
    stuck.add(name);
  }
  const still = [...owned].filter((name) => stuck.has(name) || used.has(name));
  yield* writeOwned(place, owned, new Set(still));
}, Effect.scoped);

/**
 * Runs after a build became current: removes the owned files it does not use. The build is in place whatever happens
 * here, so this never fails: it returns what it could not do. A file that could not be removed stays owned, and the
 * next build tries again. A file that somebody gave other content is theirs: it stays and is not owned any more.
 */
export const dropRemoteFiles = Effect.fn("dropRemoteFiles")(function* (
  place: PublishPlace,
  files: readonly RemoteFile[],
) {
  const failed: RemoteFilesError[] = [];
  yield* dropUnused(place, files, failed).pipe(
    Effect.catch((error) => Effect.sync(() => void failed.push(error))),
  );
  return failed as readonly RemoteFilesError[];
});

/** What somebody has to do with them, or undefined if there are none. */
export function formatRemote({
  outDir,
  remote,
  project,
}: Pick<BuildReport, "outDir" | "remote" | "project">): string | undefined {
  if (remote.length === 0) return undefined;
  const sizes = new Map(remote.map(({ name, content }) => [name, content.length]));
  const bytes = [...sizes.values()].reduce((sum, size) => sum + size, 0);
  return `for the server: ${sizes.size} files, ${formatBytes(bytes)} in ${remoteFolder(outDir)}; copy them to ${project.config.remoteUrl} before anybody gets this build`;
}
