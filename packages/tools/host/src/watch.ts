import {
  fstatSync,
  lstatSync,
  readdirSync,
  realpathSync,
  statSync,
  watch,
  type BigIntStats,
  type Dirent,
} from "node:fs";
import { join } from "node:path";
import { logger } from "@takten/log";

import { setWatchCatchUpPending } from "./watchDiagnostics";

const log = logger("watch");

const SETTLE_MS = 50;

/**
 * Bun on macOS feeds all recursive watchers of a process from one FSEvents stream, and starts it again whenever one of
 * them opens or closes. What changes until it runs again is never reported, also to the watchers that stayed open, and
 * under load that takes more than a second. Nothing tells when it runs again, so after each opening or closing every open
 * folder is compared with the disk a few more times, the last one after far longer than a start has been seen to take.
 */
const CATCH_UP_AFTER_MS = process.platform === "darwin" ? [100, 400, 1_000, 2_500, 6_000] : [];
const catchUps = new Set<() => void>();
let catchUpTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * Under heavy file churn the stream has also been seen to go silent with nothing opening or closing, so a save made then
 * is never reported. Events from the stream and `catchUpAfterActivity` therefore start the same catch-ups. They keep
 * running every `ACTIVE_STEP_MS` until neither events nor scans find activity for `ACTIVE_FOR_MS`, so an idle process scans
 * nothing. `@parcel/watcher` would report the drops instead, but 2.6.0 delivers events up to 16 s late on a busy Mac
 * (parcel-bundler/watcher#281, fixed by #282): revisit once that ships.
 */
const ACTIVE_FOR_MS = 6_000;
const ACTIVE_STEP_MS = 1_000;
let lastActivity = Number.NEGATIVE_INFINITY;
/** Of the latest opening or closing: a schedule of an earlier one stops, also when a catch-up opened or closed one. */
let catchUpGeneration = 0;

/** Whether a schedule may go on. */
const isCurrent = (generation: number): boolean =>
  generation === catchUpGeneration && catchUps.size > 0;

function catchUpFrom(generation: number, step: number, sinceMs: number): void {
  if (!isCurrent(generation)) return;
  if (CATCH_UP_AFTER_MS.length === 0) return;
  const active = performance.now() - lastActivity < ACTIVE_FOR_MS;
  const at = CATCH_UP_AFTER_MS[step] ?? (active ? sinceMs + ACTIVE_STEP_MS : undefined);
  if (at === undefined) return;
  catchUpTimer = setTimeout(() => {
    if (!isCurrent(generation)) return;
    catchUpTimer = undefined;
    setWatchCatchUpPending(false);
    // Not those that a catch-up opens: they have just looked at the disk.
    for (const catchUp of Array.from(catchUps)) {
      if (catchUps.has(catchUp)) catchUp();
    }
    catchUpFrom(generation, step + 1, at);
  }, at - sinceMs);
  setWatchCatchUpPending(true);
  // Nothing waits for it: a process that is done ends.
  catchUpTimer.unref();
}

/**
 * Something was just written to, or changed in, a watched folder: what is written next is found for a few seconds even
 * if the stream reports nothing. For a process that writes files itself, such as the editor after a build or a save.
 */
export function catchUpAfterActivity(): void {
  lastActivity = performance.now();
  if (catchUpTimer === undefined) catchUpFrom(catchUpGeneration, 0, 0);
}

function watchersChanged(): void {
  catchUpGeneration += 1;
  clearTimeout(catchUpTimer);
  catchUpTimer = undefined;
  setWatchCatchUpPending(false);
  catchUpFrom(catchUpGeneration, 0, 0);
}

interface SharedWatch {
  readonly listeners: Set<(file: string | null) => void>;
  readonly problems: Set<(error: unknown) => void>;
  readonly close: () => void;
}

/**
 * One system watcher per folder, however many listen to it: opening or closing one starts the stream of all of them
 * again (see above), so a folder that is already watched gets no second one.
 */
const sharedWatches = new Map<string, SharedWatch>();

function listenTo(
  dir: string,
  onFile: (file: string | null) => void,
  onProblem: (error: unknown) => void,
): () => void {
  const key = realpathSync(dir);
  let shared = sharedWatches.get(key);
  if (!shared) {
    const listeners = new Set<(file: string | null) => void>();
    const problems = new Set<(error: unknown) => void>();
    const watcher = watch(dir, { recursive: true }, (_event, file) => {
      for (const listener of Array.from(listeners)) listener(file);
    });
    watcher.on("error", (error) => {
      for (const problem of Array.from(problems)) problem(error);
    });
    shared = { listeners, problems, close: () => watcher.close() };
    sharedWatches.set(key, shared);
    watchersChanged();
  }
  const { listeners, problems, close } = shared;
  listeners.add(onFile);
  problems.add(onProblem);
  return () => {
    listeners.delete(onFile);
    problems.delete(onProblem);
    if (listeners.size > 0) return;
    sharedWatches.delete(key);
    close();
    watchersChanged();
  };
}

const isIgnoredEntry = (
  parentRel: string,
  name: string,
  includeDirs: ReadonlySet<string>,
): boolean => {
  if (name === "node_modules" || name === "dist" || name.endsWith(".log")) return true;
  if (name.startsWith(".")) return !(parentRel === "" && includeDirs.has(name));
  return false;
};

/**
 * Whether `watchFolder` skips `rel`, relative to its folder with forward slashes: what is below `node_modules`, `dist`,
 * a dot-folder other than one of `includeDirs` at the top, or a `.log` file.
 */
export function isWatchIgnoredPath(
  rel: string,
  includeDirs: ReadonlySet<string> = new Set(),
): boolean {
  if (rel === "") return false;
  const parts = rel.split("/");
  return parts.some((part, i) => isIgnoredEntry(i === 0 ? "" : "sub", part, includeDirs));
}

const identity = ({ dev, ino }: { readonly dev: number | bigint; readonly ino: number | bigint }) =>
  `${dev} ${ino}`;

/** The files that this process prints into, as in `takten dev > out.txt 2> errors.txt`. */
function ownOutput(): ReadonlySet<string> {
  const files = [process.stdout.fd, process.stderr.fd].flatMap((fd) => {
    try {
      const stats = fstatSync(fd);
      return stats.isFile() ? [identity(stats)] : [];
    } catch (error) {
      // A process without a terminal can have it closed.
      if ((error as NodeJS.ErrnoException).code !== "EBADF") throw error;
      return [];
    }
  });
  return new Set(files);
}

/** Relative to the watched folder, with forward slashes; "" when the system did not say which file. */
export type ChangedPaths = ReadonlySet<string>;

export type FileChangeKind = "created" | "changed" | "deleted";

export interface FileChange {
  /** Relative to the watched folder, with forward slashes; "" when the system did not say which file. */
  readonly file: string;
  readonly kind: FileChangeKind;
}

/** An explicit filesystem problem encountered while scanning or watching a folder. */
export interface WatchProblem {
  /** Relative to the watched folder ("" for the root watcher itself). */
  readonly path: string;
  readonly code: string;
  readonly message: string;
}

export interface WatchOptions {
  /**
   * Top-level dot-directories to include in watching (e.g. `[".takten"]`).
   * Dot-prefixed entries inside those directories (such as atomic temp files `.takten-<pid>-<uuid>`) stay ignored.
   */
  readonly includeDirs?: readonly string[];
  /** Invoked once per `(path, code)` when a scan encounters an unreadable path, symlink loop, or watcher error. */
  readonly onProblem?: (problem: WatchProblem) => void;
}

/**
 * Coalesces sequential file change batches into one per-path list, keeping `created` / `changed` / `deleted`
 * accurate across intermediate writes (e.g. `created` followed by `changed` stays `created`).
 */
export function mergeFileChanges(...batches: readonly (readonly FileChange[])[]): FileChange[] {
  const merged = new Map<string, FileChangeKind>();
  for (const batch of batches) {
    for (const { file, kind } of batch) {
      const prev = merged.get(file);
      if (prev === undefined) {
        merged.set(file, kind);
      } else if (prev === "created") {
        if (kind === "deleted") merged.delete(file);
      } else if (prev === "deleted") {
        merged.set(file, kind === "deleted" ? "deleted" : "changed");
      } else {
        merged.set(file, kind === "deleted" ? "deleted" : "changed");
      }
    }
  }
  return [...merged.entries()]
    .map(([file, kind]): FileChange => ({ file, kind }))
    .sort((a, b) => a.file.localeCompare(b.file));
}

/** `ctimeNs` changes with every write, also one that gives the file its old size and modification time back. */
export interface FileVersion {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
}

interface DirNode {
  dev: bigint;
  ino: bigint;
  birthtimeNs: bigint;
  /** Child regular files (or symlinks to regular files) keyed by exact on-disk entry spelling. */
  readonly files: Map<string, FileVersion>;
  /** Child real directories (never directory symlinks) keyed by exact on-disk entry spelling. */
  readonly dirs: Map<string, DirNode>;
}

export const versionOf = (stats: BigIntStats): FileVersion => ({
  dev: stats.dev,
  ino: stats.ino,
  size: stats.size,
  mtimeNs: stats.mtimeNs,
  ctimeNs: stats.ctimeNs,
});

export const sameVersion = (a: FileVersion, b: FileVersion): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs;

const makeDirNode = (stats?: BigIntStats): DirNode => ({
  dev: stats?.dev ?? 0n,
  ino: stats?.ino ?? 0n,
  birthtimeNs: stats?.birthtimeNs ?? 0n,
  files: new Map(),
  dirs: new Map(),
});

const isMissingError = (code: string | undefined): boolean =>
  code === "ENOENT" || code === "ENOTDIR";

const joinRel = (parent: string, name: string): string => (parent ? `${parent}/${name}` : name);

const parentOf = (rel: string): string => {
  const slash = rel.lastIndexOf("/");
  return slash === -1 ? "" : rel.slice(0, slash);
};

const depthOf = (rel: string): number => {
  if (rel === "") return 0;
  let count = 1;
  for (let i = 0; i < rel.length; i++) {
    if (rel.charCodeAt(i) === 47) count++;
  }
  return count;
};

function findDirNode(root: DirNode, rel: string): DirNode | undefined {
  if (rel === "") return root;
  let current: DirNode | undefined = root;
  for (const segment of rel.split("/")) {
    current = current.dirs.get(segment);
    if (!current) return undefined;
  }
  return current;
}

function removeDirNode(root: DirNode, rel: string): void {
  if (rel === "") return;
  const parent = findDirNode(root, parentOf(rel));
  const name = rel.slice(rel.lastIndexOf("/") + 1);
  parent?.dirs.delete(name);
}

function hasFileAncestor(root: DirNode, rel: string): boolean {
  let current: DirNode | undefined = root;
  let start = 0;
  while (true) {
    const slash = rel.indexOf("/", start);
    if (slash === -1) return false;
    const segment = rel.slice(start, slash);
    if (current.files.has(segment)) return true;
    current = current.dirs.get(segment);
    if (!current) return false;
    start = slash + 1;
  }
}

/** Reports the changes below `dir` in batches with `created` / `changed` / `deleted` kinds. Returns the stop function. */
export function watchFolder(
  dir: string,
  listener: (paths: ChangedPaths, changes: readonly FileChange[]) => void,
  options?: WatchOptions,
): () => void {
  const includeDirs = new Set(options?.includeDirs ?? []);
  const output = ownOutput();
  const reportedProblems = new Map<string, string>();

  const reportProblem = (path: string, error: unknown): void => {
    const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
    const message = error instanceof Error ? error.message : String(error);
    if (reportedProblems.get(path) === code) return;
    reportedProblems.set(path, code);
    log.warn("watcher problem at {path} ({code}): {message}", {
      path: path || ".",
      code,
      message,
    });
    options?.onProblem?.({ path, code, message });
  };

  const clearProblem = (path: string): void => {
    reportedProblems.delete(path);
  };

  const clearProblemsUnder = (prefix: string): void => {
    reportedProblems.delete(prefix);
    const sub = prefix ? `${prefix}/` : "";
    for (const key of reportedProblems.keys()) {
      if (sub === "" || key.startsWith(sub)) reportedProblems.delete(key);
    }
  };

  const isOwnOutput = (file: string): boolean => {
    if (output.size === 0) return false;
    try {
      const stats = statSync(join(dir, file));
      return output.has(identity(stats));
    } catch {
      return false;
    }
  };

  const emitDeletedSubtree = (
    node: DirNode,
    prefix: string,
    changes: Map<string, FileChangeKind> | null,
  ): void => {
    for (const fileName of node.files.keys()) {
      const rel = joinRel(prefix, fileName);
      clearProblem(rel);
      changes?.set(rel, "deleted");
    }
    for (const [dirName, child] of node.dirs) {
      const childRel = joinRel(prefix, dirName);
      clearProblem(childRel);
      emitDeletedSubtree(child, childRel, changes);
    }
    node.files.clear();
    node.dirs.clear();
  };

  const statDirSafe = (fullPath: string, rel: string): BigIntStats | "missing" | "error" => {
    try {
      const stats = lstatSync(fullPath, { bigint: true });
      return stats.isDirectory() ? stats : "missing";
    } catch (error) {
      if (isMissingError((error as NodeJS.ErrnoException).code)) return "missing";
      reportProblem(rel, error);
      return "error";
    }
  };

  /**
   * Unified directory reconciliation used for BOTH initial scan and incremental batches:
   * - Never follows directory symlinks.
   * - Compares membership by exact on-disk entry spelling (`readdirSync` dirent names).
   * - Compares file versions (`dev`/`ino`/`size`/`mtimeNs`/`ctimeNs`) in `deep` mode or for touched files; an event for
   *   a file whose version is the same, as the system repeats them when its stream starts again, is no change.
   * - Preserves known state on unreadable (`EACCES`/`EPERM`) or erroring paths and reports problems once.
   */
  const reconcileDir = (
    relDir: string,
    node: DirNode,
    deep: boolean,
    touched: ReadonlySet<string>,
    changes: Map<string, FileChangeKind> | null,
    reconciledDeep: Set<string>,
  ): "ok" | "missing" | "unreadable" => {
    const fullDir = relDir ? join(dir, relDir) : dir;
    let entries: Dirent[];
    try {
      entries = readdirSync(fullDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (isMissingError(code)) {
        clearProblemsUnder(relDir);
        emitDeletedSubtree(node, relDir, changes);
        return "missing";
      }
      reportProblem(relDir, error);
      return "unreadable";
    }

    clearProblem(relDir);
    if (deep) reconciledDeep.add(relDir);

    const dirStats = statDirSafe(fullDir, relDir);
    if (dirStats !== "missing" && dirStats !== "error") {
      node.dev = dirStats.dev;
      node.ino = dirStats.ino;
      node.birthtimeNs = dirStats.birthtimeNs;
    }

    const seenFiles = new Set<string>();
    const seenDirs = new Set<string>();

    for (const entry of entries) {
      const name = entry.name;
      if (isIgnoredEntry(relDir, name, includeDirs)) continue;
      const childRel = joinRel(relDir, name);
      const childFull = join(fullDir, name);

      if (entry.isDirectory()) {
        seenDirs.add(name);
        const existingDir = node.dirs.get(name);
        if (!existingDir) {
          const childStats = statDirSafe(childFull, childRel);
          if (childStats === "missing") {
            seenDirs.delete(name);
            continue;
          }
          const childNode = makeDirNode(childStats === "error" ? undefined : childStats);
          node.dirs.set(name, childNode);
          const status = reconcileDir(childRel, childNode, true, touched, changes, reconciledDeep);
          if (status === "missing") {
            node.dirs.delete(name);
            seenDirs.delete(name);
          }
        } else if (deep) {
          const status = reconcileDir(
            childRel,
            existingDir,
            true,
            touched,
            changes,
            reconciledDeep,
          );
          if (status === "missing") {
            node.dirs.delete(name);
            seenDirs.delete(name);
          }
        }
        continue;
      }

      if (entry.isFile()) {
        const prev = node.files.get(name);
        // In shallow parent mode, skip statSync on untouched siblings whose exact spelling stayed intact.
        if (!deep && prev !== undefined && !touched.has(childRel)) {
          seenFiles.add(name);
          continue;
        }
        try {
          const stats = lstatSync(childFull, { bigint: true });
          if (!stats.isFile() || output.has(identity(stats))) continue;
          clearProblem(childRel);
          const next = versionOf(stats);
          seenFiles.add(name);
          if (prev === undefined) {
            node.files.set(name, next);
            changes?.set(childRel, "created");
          } else if (!sameVersion(prev, next)) {
            node.files.set(name, next);
            changes?.set(childRel, "changed");
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (isMissingError(code)) {
            clearProblem(childRel);
          } else {
            reportProblem(childRel, error);
            if (prev !== undefined) seenFiles.add(name);
          }
        }
        continue;
      }

      if (entry.isSymbolicLink()) {
        const prev = node.files.get(name);
        try {
          // Follow symlinks ONLY for regular files; NEVER traverse directory symlinks.
          const stats = statSync(childFull, { bigint: true });
          clearProblem(childRel);
          if (!stats.isFile() || output.has(identity(stats))) continue;
          const next = versionOf(stats);
          seenFiles.add(name);
          if (prev === undefined) {
            node.files.set(name, next);
            changes?.set(childRel, "created");
          } else if (!sameVersion(prev, next)) {
            node.files.set(name, next);
            changes?.set(childRel, "changed");
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (isMissingError(code)) {
            clearProblem(childRel);
          } else {
            reportProblem(childRel, error);
            if (prev !== undefined) seenFiles.add(name);
          }
        }
      }
    }

    for (const oldFile of node.files.keys()) {
      if (seenFiles.has(oldFile)) continue;
      const oldRel = joinRel(relDir, oldFile);
      node.files.delete(oldFile);
      clearProblem(oldRel);
      changes?.set(oldRel, "deleted");
    }

    for (const [oldDir, oldChild] of node.dirs.entries()) {
      if (seenDirs.has(oldDir)) continue;
      const oldRel = joinRel(relDir, oldDir);
      node.dirs.delete(oldDir);
      clearProblemsUnder(oldRel);
      emitDeletedSubtree(oldChild, oldRel, changes);
    }

    return "ok";
  };

  const rootNode = makeDirNode();
  reconcileDir("", rootNode, true, new Set(), null, new Set());

  let pending = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;

  const nearestKnownAncestorDir = (rel: string): string => {
    let current = parentOf(rel);
    while (current !== "" && !findDirNode(rootNode, current)) {
      current = parentOf(current);
    }
    return current;
  };

  const flush = () => {
    const batch = pending;
    pending = new Set();
    if (batch.size === 0) return;

    const changes = new Map<string, FileChangeKind>();
    const reconciledDeep = new Set<string>();

    if (batch.has("")) {
      reconcileDir("", rootNode, true, batch, changes, reconciledDeep);
      if (changes.size === 0) changes.set("", "changed");
    } else {
      const shallowParents = new Set<string>();
      const deepCandidates = new Set<string>();

      for (const rel of batch) {
        const parent = nearestKnownAncestorDir(rel);
        shallowParents.add(parent);
        // If the immediate parent exists in our tree but disappeared on disk, climb up to reconcile its parent too.
        if (parent !== "") {
          const parentStatus = statDirSafe(join(dir, parent), parent);
          if (parentStatus === "missing") {
            let anc = parentOf(parent);
            while (anc !== "" && statDirSafe(join(dir, anc), anc) === "missing") {
              anc = parentOf(anc);
            }
            shallowParents.add(anc);
          }
        }

        // Inspect `rel` without following symlinks to decide whether a directory was replaced or mutated.
        try {
          const stats = lstatSync(join(dir, rel), { bigint: true });
          if (stats.isDirectory()) {
            const existing = findDirNode(rootNode, rel);
            if (!existing) {
              // Brand-new directory: Phase 1 on its parent will deep-scan it once.
            } else if (
              existing.dev !== stats.dev ||
              existing.ino !== stats.ino ||
              existing.birthtimeNs !== stats.birthtimeNs
            ) {
              // Directory was replaced by a new inode (e.g. directory swap with same file names): deep reconcile once.
              deepCandidates.add(rel);
            } else {
              // Same directory inode mutated (e.g. child added/removed or chmod): shallow reconcile.
              shallowParents.add(rel);
            }
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!isMissingError(code)) reportProblem(rel, error);
        }
      }

      // Deduplicate deep roots so no subtree is reconciled more than once per batch.
      const deepRoots: string[] = [];
      for (const candidate of [...deepCandidates].sort(
        (a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b),
      )) {
        const covered = deepRoots.some(
          (root) => candidate === root || candidate.startsWith(`${root}/`),
        );
        if (!covered) deepRoots.push(candidate);
      }

      const sortedShallow = [...shallowParents]
        .filter((p) => !deepRoots.some((r) => p === r || p.startsWith(`${r}/`)))
        .sort((a, b) => depthOf(a) - depthOf(b) || a.localeCompare(b));

      // Phase 1: shallow parent reconciles (shallowest first) catch renames, case-only renames, swaps, and new dirs.
      for (const parentRel of sortedShallow) {
        if (
          reconciledDeep.has(parentRel) ||
          [...reconciledDeep].some((r) => parentRel.startsWith(`${r}/`))
        ) {
          continue;
        }
        const node = findDirNode(rootNode, parentRel);
        if (!node) continue;
        const status = reconcileDir(parentRel, node, false, batch, changes, reconciledDeep);
        if (status === "missing") removeDirNode(rootNode, parentRel);
      }

      // Phase 2: deep reconciles for replaced directory subtrees (one pass each).
      for (const rootRel of deepRoots) {
        if (
          reconciledDeep.has(rootRel) ||
          [...reconciledDeep].some((r) => rootRel.startsWith(`${r}/`))
        ) {
          continue;
        }
        const node = findDirNode(rootNode, rootRel);
        if (!node) continue;
        const status = reconcileDir(rootRel, node, true, batch, changes, reconciledDeep);
        if (status === "missing") removeDirNode(rootNode, rootRel);
      }
    }

    emit(changes);
  };

  const emit = (changes: ReadonlyMap<string, FileChangeKind>) => {
    if (changes.size === 0) return;

    const list: FileChange[] = [...changes.entries()]
      .map(([file, kind]) => ({ file, kind }))
      .sort((a, b) => a.file.localeCompare(b.file));
    // Omit deleted descendants whose ancestor became a regular file from `paths` so stat-based callers avoid ENOTDIR;
    // the full deletion list stays in `changes`.
    const paths = new Set<string>();
    for (const [file, kind] of changes) {
      if (kind === "deleted" && hasFileAncestor(rootNode, file)) continue;
      paths.add(file);
    }
    listener(paths, list);
  };

  /** Reports what the stream missed while it was starting again. */
  const catchUp = () => {
    const changes = new Map<string, FileChangeKind>();
    reconcileDir("", rootNode, true, new Set(), changes, new Set());
    if (changes.size > 0) lastActivity = performance.now();
    emit(changes);
  };

  // In the same turn as the scan above: events come later, so nothing that changes after it is missed.
  catchUps.add(catchUp);
  const stopListening = listenTo(
    dir,
    (file) => {
      const normalized = (file ?? "").replaceAll("\\", "/").replace(/\/+$/, "");
      if (normalized && (isWatchIgnoredPath(normalized, includeDirs) || isOwnOutput(normalized)))
        return;
      // Only what the folder's listeners take in counts: churn in `.git`, logs or `node_modules` keeps nothing scanning.
      catchUpAfterActivity();
      pending.add(normalized);
      clearTimeout(timer);
      timer = setTimeout(flush, SETTLE_MS);
    },
    (error) => reportProblem("", error),
  );
  return () => {
    clearTimeout(timer);
    catchUps.delete(catchUp);
    stopListening();
  };
}
