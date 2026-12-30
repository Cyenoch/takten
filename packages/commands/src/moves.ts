import type { DocumentIssue } from "@takten/scene";

import { isWithin, type AssetUsers } from "./assetUses";
import { CommandError } from "./errors";

/** A file that got another name or folder. Project paths. */
export interface FileMove {
  readonly from: string;
  readonly to: string;
}

export const invertMoves = (moves: readonly FileMove[]): FileMove[] =>
  moves.map(({ from, to }) => ({ from: to, to: from }));

/** The files under their new names, for a client that has those before the moves. */
export function applyMoves<T>(
  files: ReadonlyMap<string, T>,
  moves: readonly FileMove[],
): ReadonlyMap<string, T> {
  if (!moves.some(({ from }) => files.has(from))) return files;
  const next = new Map(files);
  for (const { from } of moves) next.delete(from);
  for (const { from, to } of moves) {
    const content = files.get(from);
    if (content !== undefined) next.set(to, content);
  }
  return next;
}

/**
 * The project's files on disk, by project path. Everything happens at once (no promises), so that a step either
 * reaches both the disk and the history or neither. Refuse paths outside the project, also through links.
 */
export interface ProjectDisk {
  /** Every file, documents included, and with a slash at the end every folder that may not be read. */
  list(): readonly string[];
  /** Documents with changes that are not on disk. */
  unsaved(): ReadonlySet<string>;
  /** The documents and data files as they are on disk, without those that are not valid. */
  saved(): Pick<AssetUsers, "documents" | "data">;
  /** Another text for each content of a file, e.g. a hash; null if there is no such file. */
  version(file: string): string | null;
  /** SHA-256 of the reviewed draft text, or of the current bytes for external inputs. */
  digest?(file: string, draft?: string): string | null;
  /**
   * Whether there is something at `to` that is not `from` itself. Where upper and lower case are the same, `a.png` is
   * `A.png`. Compare the entries of the folder, not only device and inode: two hard links are two files.
   */
  isOther(from: string, to: string): boolean;
  /**
   * The path as the disk writes the part of it that is there. Absent where every path is right, because no two ways to write
   * one are the same.
   */
  spelling?(path: string): string;
  /** The same text for every way to write one path on this disk. Absent like `spelling`. */
  sameName?(path: string): string;
  /** Where a document is on disk, if the session has it under another way to write its path. All other paths here are those on disk. */
  diskPathOf?(document: string): string;
  /**
   * Why a file has to stay and keep its name, e.g. that `maps/cave.tmj`, which is imported, names it; undefined if it
   * does not. Asked for every file that would move and every document that would be deleted, also by undo and redo.
   */
  ownerOf?(file: string): string | undefined;
  /**
   * Does not replace anything: if there is something at `to` by now, it throws a `CommandError` with `TARGET_EXISTS`.
   */
  rename(from: string, to: string): void;
  /** With the folders it is in. Does nothing if it exists. Throws `TARGET_EXISTS` if a file is in the way. */
  mkdir(folder: string): void;
  /** Tidies up after the files that were in it have moved. Does nothing if it is not empty, not there or may not be removed. */
  removeEmptyFolder(folder: string): void;
}

export const folderOf = (file: string): string => file.slice(0, Math.max(0, file.lastIndexOf("/")));

/** For comparing paths by what is the same file on `disk`. */
export const sameNameOn = (disk: Pick<ProjectDisk, "sameName"> | null) => (path: string) =>
  disk?.sameName?.(path) ?? path;

/** `path`, in the folder as the disk writes it. Two documents must never be one file. */
export function inFolderOnDisk(disk: Pick<ProjectDisk, "spelling"> | null, path: string): string {
  const folder = folderOf(path);
  if (folder === "" || !disk?.spelling) return path;
  return disk.spelling(folder) + path.slice(folder.length);
}

/** Something that a step has done on the disk and that cannot be taken back. */
export interface Stuck {
  readonly issue: DocumentIssue;
  readonly cause: unknown;
}

/** Files on their way to other names. Nothing has moved before `run`. */
export interface DiskMoves {
  /** Moves them in order, and throws at the first one that cannot be moved. */
  run(): void;
  /** Tidies up the folders that are empty now. */
  finish(): void;
  /** Takes back what `run` has done, the last one first. Returns the files that stay under their new name. */
  rollback(): readonly Stuck[];
}

/** The error for a step on the disk that failed with `cause`. `stuck` is what of it could not be taken back. */
export function stepFailure(cause: unknown, stuck: readonly Stuck[]): CommandError {
  if (stuck.length === 0 && cause instanceof CommandError) return cause;
  const isKnown = cause instanceof CommandError;
  const reason = isKnown ? cause.message : `cannot move the files: ${String(cause)}`;
  if (stuck.length === 0) {
    return new CommandError({ code: "MOVE_FAILED", message: `${reason}; nothing was moved` });
  }
  const left = stuck.map(({ issue, cause }) => `${issue.file} ${issue.message} (${String(cause)})`);
  return new CommandError({
    code: "MOVE_FAILED",
    message: `${reason}. This could not be taken back: ${left.join("; ")}`,
    issues: [...(isKnown ? cause.issues : []), ...stuck.map(({ issue }) => issue)],
  });
}

export function assertMoveOwnership(
  disk: Pick<ProjectDisk, "ownerOf">,
  moves: readonly FileMove[],
) {
  const owned = moves.flatMap(({ from }) => {
    const message = disk.ownerOf?.(from);
    return message === undefined ? [] : [{ file: from, path: "", message }];
  });
  if (owned.length > 0) {
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `cannot rename ${owned.map(({ file, message }) => `${file}: ${message}`).join("; ")}`,
      issues: owned,
    });
  }
}

export function diskMoves(
  disk: Omit<ProjectDisk, "unsaved">,
  moves: readonly FileMove[],
): DiskMoves {
  const done: FileMove[] = [];
  const rename = (from: string, to: string) => {
    if (from === to) return;
    disk.rename(from, to);
    done.push({ from, to });
  };
  /** Where files were to go: the folders may be new. */
  const tried: string[] = [];
  const folders = new Set<string>();
  const leaving = new Set(moves.map(({ from }) => from));
  /** What has come into a folder since would get another path too. */
  const assertMovesWhole = (folder: string) => {
    const others = disk.list().filter((file) => isWithin(folder, file) && !leaving.has(file));
    if (others.length === 0) return;
    const message = "would get another path too";
    throw new CommandError({
      code: "NOT_ALLOWED",
      message: `${others.join(", ")} ${message}`,
      issues: others.map((file) => ({ file, path: "", message })),
    });
  };
  /** Renames the folders on the way that differ only in case, and returns where `from` is then. */
  const renameFolders = (from: string, to: string): string => {
    const [old, wanted] = [from.split("/"), to.split("/")];
    if (from.toLowerCase() !== to.toLowerCase()) return from;
    for (let depth = 1; depth < old.length; depth++) {
      const at = [...wanted.slice(0, depth - 1), old[depth - 1]].join("/");
      const goal = wanted.slice(0, depth).join("/");
      // On a disk that tells the two apart, `goal` is a new folder, and the files move into it one by one.
      if (at === goal || disk.isOther(at, goal)) continue;
      if (!folders.has(goal)) {
        assertMovesWhole(at);
        rename(at, goal);
      }
      folders.add(goal);
      old[depth - 1] = wanted[depth - 1] as string;
    }
    return old.join("/");
  };
  return {
    run() {
      assertMoveOwnership(disk, moves);
      const taken = moves.filter(({ from, to }) => disk.isOther(from, to));
      if (taken.length > 0) {
        throw new CommandError({
          code: "TARGET_EXISTS",
          message: `there already is ${taken.map(({ to }) => to).join(", ")}`,
          issues: taken.map(({ to }) => ({ file: to, path: "", message: "exists already" })),
        });
      }
      for (const { from, to } of moves) {
        const folder = folderOf(to);
        tried.push(to);
        if (folder !== "") disk.mkdir(folder);
        const at = renameFolders(from, to);
        const spelled = inFolderOnDisk(disk, to);
        // It would be another path for what is in that folder.
        if (spelled !== to) {
          const issue = { file: folderOf(spelled), path: "", message: "exists already" };
          throw new CommandError({
            code: "TARGET_EXISTS",
            message: `there already is ${issue.file}`,
            issues: [issue],
          });
        }
        rename(at, to);
      }
    },
    finish() {
      removeEmptied(
        disk,
        moves.map(({ from }) => from),
      );
    },
    rollback() {
      const stuck: Stuck[] = [];
      for (const { from, to } of [...done].reverse()) {
        try {
          const folder = folderOf(from);
          if (folder !== "") disk.mkdir(folder);
          disk.rename(to, from);
        } catch (cause) {
          stuck.push({ issue: { file: to, path: "", message: `belongs to ${from}` }, cause });
        }
      }
      removeEmptied(disk, tried);
      return stuck;
    },
  };
}

/** Moves the files in order. If one cannot be moved, the others are back where they were when it throws. */
export function moveOnDisk(disk: Omit<ProjectDisk, "unsaved">, moves: readonly FileMove[]): void {
  const moving = diskMoves(disk, moves);
  try {
    moving.run();
  } catch (cause) {
    throw stepFailure(cause, moving.rollback());
  }
  moving.finish();
}

/** Removes the folders that `files` were in, where nothing else is left. */
function removeEmptied(
  disk: Pick<ProjectDisk, "removeEmptyFolder">,
  files: readonly string[],
): void {
  const folders = new Set<string>();
  for (const file of files) {
    for (let at = folderOf(file); at !== ""; at = folderOf(at)) folders.add(at);
  }
  const deepestFirst = [...folders].sort((a, b) => b.split("/").length - a.split("/").length);
  for (const folder of deepestFirst) disk.removeEmptyFolder(folder);
}
