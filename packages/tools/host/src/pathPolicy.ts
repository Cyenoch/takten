import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  write as writeAsyncCb,
  writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { Effect, Result, Schema } from "effect";

import { getRenameAtomicAtOverride } from "./pathPolicyRenameHook";
import { getPosixOps } from "./publishDir";
import { AT_FDCWD, renameAtomic, renameAtomicAt } from "./renames";
import { sameVersion, versionOf, type FileVersion } from "./watch";
import {
  FileChangedError,
  isRecoveryBackupFileName,
  makeRecoveryBackupName,
  sweepStaleTempParts,
  UnverifiedRollbackError,
} from "./writeFile";

export { compareCodeUnit, hasControlChar, isPlainRecord } from "./pure";

/** Unified 2 MiB file/buffer ceiling enforced across HTTP and WebSocket code workspace operations. */
export const MAX_CODE_FILE_BYTES = 2 * 1024 * 1024;

export type PathAccessMode = "read" | "write";

export type PathPolicyReason =
  | "invalid-path"
  | "outside-root"
  | "reserved-path"
  | "read-only"
  | "symlink-escape"
  | "symlink-write-forbidden"
  | "irregular-file";

/** Read-only generated type and JSON Schema artifacts inside `.takten/`. All other `.takten/**` files are strictly blocked. */
export const TAKTEN_READONLY_ALLOWLIST: ReadonlySet<string> = new Set([
  "tables.ts",
  "messages.ts",
  "documents.ts",
  "prefabs.ts",
  "shaders.gen.ts",
  "assets.d.ts",
  "env.d.ts",
  "wfc.d.ts",
  "animation.d.ts",
  "scene.schema.json",
  "prefab.schema.json",
  "takten.schema.json",
]);

const RESERVED_ANY_SEGMENT = new Set([".git", "node_modules"]);
const RESERVED_ROOT_DIRS = new Set([".git", "node_modules", "releases"]);
const HIDDEN_TREE_SEGMENTS = new Set([
  ".git",
  ".ds_store",
  "thumbs.db",
  ".archived",
  ".agents",
  ".claude",
  ".codex",
  ".cursor",
  ".vscode",
  ".idea",
  ".github",
]);
const TEMP_SWAP_FILE = /^\.takten(?:-(?:tmp|del|bak|recovery))?-\d+-[0-9a-f-]+$/i;
const CONTROLLED_LSP_TSCONFIG = "tsconfig.engine-lsp.json";

export class PathPolicyError extends Schema.TaggedError<PathPolicyError>()("PathPolicyError", {
  path: Schema.String,
  mode: Schema.Literals(["read", "write"]),
  reason: Schema.Literals([
    "invalid-path",
    "outside-root",
    "reserved-path",
    "read-only",
    "symlink-escape",
    "symlink-write-forbidden",
    "irregular-file",
  ]),
  detail: Schema.String,
}) {
  override get message(): string {
    return `[path-policy] ${this.detail} (${this.path})`;
  }
}

export interface FileIdentity {
  readonly dev: bigint;
  readonly ino: bigint;
}

export function formatFileIdentity(id: FileIdentity): string {
  return `${id.dev}:${id.ino}`;
}

export interface ResolvedProjectPath {
  /** Normalized NFC POSIX project-relative path (canonical on-disk case when `!hasSymlink`). */
  readonly path: string;
  /** Canonical symlink-resolved & case-normalized project-relative path inside `realRoot`. */
  readonly canonicalPath: string;
  /** Resolved canonical filesystem target path inside `realRoot`. */
  readonly absPath: string;
  /** Canonical `realpath.native` of the project root. */
  readonly realRoot: string;
  /** Whether the target currently exists on disk. */
  readonly exists: boolean;
  /** Physical `(dev, ino)` identity when `exists` is true, or `null` when absent. */
  readonly identity: FileIdentity | null;
  /** Canonical lock/ownership key shared across symlinks, hardlinks, and case-insensitive aliases. */
  readonly identityKey: string;
  /** True when the path may only be opened read-only (`.takten/*` allowlist, `dist/**`, or symlink). */
  readonly readOnly: boolean;
  /** True when the target or one of its ancestors traversed a symbolic link. */
  readonly hasSymlink: boolean;
}

export type TreeEntryVisibility =
  | { readonly kind: "hidden" }
  | {
      readonly kind: "visible";
      readonly readOnly: boolean;
      readonly muted: boolean;
      readonly expandChildren: boolean;
    };

function failPolicy(
  path: string,
  mode: PathAccessMode,
  reason: PathPolicyReason,
  detail: string,
): Result.Result<never, PathPolicyError> {
  return Result.fail(new PathPolicyError({ path, mode, reason, detail }));
}

function insideRealRoot(realRoot: string, candidateAbs: string): string | null {
  const rel = relative(realRoot, candidateAbs);
  if (rel === "" || rel === "." || rel.startsWith("..") || isAbsolute(rel)) {
    return null;
  }
  return rel.replaceAll("\\", "/");
}

function checkLogicalSegments(
  reportPath: string,
  nfcSegments: readonly string[],
  mode: PathAccessMode,
): Result.Result<{ readonly readOnly: boolean }, PathPolicyError> {
  const folded = nfcSegments.map((seg) => seg.toLowerCase());

  for (let i = 0; i < folded.length; i++) {
    const seg = folded[i]!;
    if (RESERVED_ANY_SEGMENT.has(seg)) {
      return failPolicy(reportPath, mode, "reserved-path", `access to "${seg}" is forbidden`);
    }
    if (TEMP_SWAP_FILE.test(seg)) {
      return failPolicy(reportPath, mode, "reserved-path", "temporary swap file is forbidden");
    }
    if (seg === ".takten" && i > 0) {
      return failPolicy(reportPath, mode, "reserved-path", "nested .takten directory is forbidden");
    }
  }

  const rootSeg = folded[0]!;
  if (rootSeg === "releases") {
    return failPolicy(reportPath, mode, "reserved-path", 'access to "releases/" is forbidden');
  }
  if (nfcSegments.length === 1 && rootSeg === CONTROLLED_LSP_TSCONFIG) {
    return failPolicy(
      reportPath,
      mode,
      "reserved-path",
      `access to "${CONTROLLED_LSP_TSCONFIG}" is forbidden`,
    );
  }

  if (rootSeg === ".takten") {
    const exactRoot = nfcSegments[0]!;
    const child = nfcSegments[1];
    if (
      exactRoot !== ".takten" ||
      nfcSegments.length !== 2 ||
      child === undefined ||
      !TAKTEN_READONLY_ALLOWLIST.has(child)
    ) {
      return failPolicy(
        reportPath,
        mode,
        "reserved-path",
        `access to "${reportPath}" in .takten/ is forbidden`,
      );
    }
    if (mode === "write") {
      return failPolicy(
        reportPath,
        mode,
        "read-only",
        `generated file "${reportPath}" is read-only`,
      );
    }
    return Result.succeed({ readOnly: true });
  }

  if (rootSeg === "dist") {
    if (mode === "write") {
      return failPolicy(reportPath, mode, "read-only", 'build output "dist/" is read-only');
    }
    return Result.succeed({ readOnly: true });
  }

  return Result.succeed({ readOnly: false });
}

interface InodeId {
  readonly dev: bigint;
  readonly ino: bigint;
}

function sameInode(a: InodeId, b: InodeId): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

const swapAsciiCase = (name: string): string =>
  name.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

const caseInsensitiveCache = new Map<string, boolean>();

/** Probes whether `realRoot` resides on a case-insensitive filesystem without writing to disk. */
export function isCaseInsensitiveRoot(realRoot: string): boolean {
  const cached = caseInsensitiveCache.get(realRoot);
  if (cached !== undefined) return cached;
  let result = process.platform === "darwin" || process.platform === "win32";
  try {
    const names = readdirSync(realRoot);
    const sample = names.find(
      (each) => swapAsciiCase(each) !== each && !names.includes(swapAsciiCase(each)),
    );
    if (sample !== undefined) {
      const orig = lstatSync(join(realRoot, sample), { bigint: true, throwIfNoEntry: false });
      const swapped = lstatSync(join(realRoot, swapAsciiCase(sample)), {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (orig) {
        result = Boolean(swapped && sameInode(orig, swapped));
      }
    } else {
      const rootStat = lstatSync(realRoot, { bigint: true, throwIfNoEntry: false });
      const parent = dirname(realRoot);
      const base = basename(realRoot);
      const parentStat = lstatSync(parent, { bigint: true, throwIfNoEntry: false });
      if (
        rootStat &&
        parentStat &&
        rootStat.dev === parentStat.dev &&
        swapAsciiCase(base) !== base &&
        !readdirSync(parent).includes(swapAsciiCase(base))
      ) {
        const swappedRoot = lstatSync(join(parent, swapAsciiCase(base)), {
          bigint: true,
          throwIfNoEntry: false,
        });
        result = Boolean(swappedRoot && sameInode(rootStat, swappedRoot));
      }
    }
  } catch {
    // Keep platform default if directory listing fails.
  }
  caseInsensitiveCache.set(realRoot, result);
  return result;
}

function collectReservedDirInodes(realRoot: string, includeTaktenDir: boolean): InodeId[] {
  const out: InodeId[] = [];
  const names = includeTaktenDir ? [...RESERVED_ROOT_DIRS, ".takten"] : [...RESERVED_ROOT_DIRS];
  for (const name of names) {
    const st = lstatSync(join(realRoot, name), { bigint: true, throwIfNoEntry: false });
    if (st) out.push({ dev: st.dev, ino: st.ino });
  }
  return out;
}

function isHardlinkedToProtectedTaktenFile(realRoot: string, target: InodeId): boolean {
  const taktenDir = join(realRoot, ".takten");
  if (!existsSync(taktenDir)) return false;
  let entries: string[];
  try {
    entries = readdirSync(taktenDir);
  } catch {
    return true;
  }
  for (const name of entries) {
    if (TAKTEN_READONLY_ALLOWLIST.has(name)) continue;
    const st = lstatSync(join(taktenDir, name), { bigint: true, throwIfNoEntry: false });
    if (st && sameInode(target, { dev: st.dev, ino: st.ino })) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a project-relative path against lexical escape rules, normalized logical reserved zones
 * (NFC + case-folding), segment-by-segment `lstat` symlink rules, and canonical `realpath` bounds.
 */
export function checkProjectPath(
  projectRoot: string,
  rawPath: string,
  mode: PathAccessMode,
): Result.Result<ResolvedProjectPath, PathPolicyError> {
  if (rawPath.length === 0 || rawPath.length > 1024) {
    return failPolicy(rawPath, mode, "invalid-path", "path must be 1..1024 characters");
  }
  if (rawPath.startsWith("/") || rawPath.endsWith("/") || isAbsolute(rawPath)) {
    return failPolicy(rawPath, mode, "outside-root", "path must be project-relative");
  }
  if (/[\\\0:]/.test(rawPath)) {
    return failPolicy(rawPath, mode, "invalid-path", "path contains forbidden characters");
  }

  const rawSegments = rawPath.split("/");
  for (const seg of rawSegments) {
    if (seg === "" || seg === ".") {
      return failPolicy(rawPath, mode, "invalid-path", "path contains empty or dot segment");
    }
    if (seg === "..") {
      return failPolicy(rawPath, mode, "outside-root", "path traversal (..) is forbidden");
    }
  }

  const nfcPath = rawPath.normalize("NFC");
  const nfcSegments = nfcPath.split("/");
  const logicalCheck = checkLogicalSegments(rawPath, nfcSegments, mode);
  if (Result.isFailure(logicalCheck)) return Result.fail(logicalCheck.failure);

  let realRoot: string;
  try {
    realRoot = realpathSync.native(resolve(projectRoot));
  } catch (cause) {
    return failPolicy(
      rawPath,
      mode,
      "outside-root",
      `project root cannot be resolved: ${String(cause)}`,
    );
  }

  const inTaktenAllowlist = nfcSegments[0] === ".takten";
  const reservedInodes = collectReservedDirInodes(realRoot, !inTaktenAllowlist);

  let currentAbs = realRoot;
  let deepestExistingAbs = realRoot;
  let missingTail: string[] = [];
  let exists = true;
  let hasSymlink = false;

  for (let i = 0; i < nfcSegments.length; i++) {
    const seg = nfcSegments[i]!;
    const nextAbs = join(currentAbs, seg);
    let st;
    try {
      st = lstatSync(nextAbs, { bigint: true, throwIfNoEntry: false });
    } catch {
      return failPolicy(rawPath, mode, "reserved-path", "path cannot be inspected");
    }

    if (st === undefined) {
      exists = false;
      deepestExistingAbs = currentAbs;
      missingTail = nfcSegments.slice(i);
      currentAbs = join(currentAbs, ...missingTail);
      break;
    }

    if (st.isSymbolicLink()) {
      if (mode === "write") {
        return failPolicy(
          rawPath,
          mode,
          "symlink-write-forbidden",
          "write operations forbid symbolic links on target or parent directories",
        );
      }
      if (inTaktenAllowlist) {
        return failPolicy(
          rawPath,
          mode,
          "symlink-escape",
          ".takten allowlisted files may not be symbolic links",
        );
      }

      hasSymlink = true;
      let resolvedLink: string;
      try {
        resolvedLink = realpathSync.native(nextAbs);
      } catch {
        // Broken symlink: still inspect raw link target so links pointing outside or to reserved zones fail with 403.
        let linkTarget: string;
        try {
          linkTarget = readlinkSync(nextAbs);
        } catch {
          return failPolicy(rawPath, mode, "symlink-escape", "unreadable symbolic link");
        }
        const lexicalTarget = resolve(dirname(nextAbs), linkTarget);
        const relBroken = insideRealRoot(realRoot, lexicalTarget);
        if (relBroken === null) {
          return failPolicy(
            rawPath,
            mode,
            "symlink-escape",
            "symbolic link points outside project root",
          );
        }
        const brokenSegments = relBroken.normalize("NFC").split("/");
        const brokenCheck = checkLogicalSegments(rawPath, brokenSegments, mode);
        if (Result.isFailure(brokenCheck)) return Result.fail(brokenCheck.failure);
        return failPolicy(rawPath, mode, "symlink-escape", "broken symbolic link");
      }

      const relResolved = insideRealRoot(realRoot, resolvedLink);
      if (relResolved === null) {
        return failPolicy(rawPath, mode, "symlink-escape", "symbolic link escapes project root");
      }
      const resolvedSegments = relResolved.normalize("NFC").split("/");
      const targetCheck = checkLogicalSegments(rawPath, resolvedSegments, mode);
      if (Result.isFailure(targetCheck)) return Result.fail(targetCheck.failure);
      let linkTargetStat;
      try {
        linkTargetStat = statSync(resolvedLink, { bigint: true, throwIfNoEntry: false });
      } catch {
        return failPolicy(rawPath, mode, "symlink-escape", "cannot stat symbolic link target");
      }
      if (linkTargetStat === undefined) {
        return failPolicy(rawPath, mode, "symlink-escape", "broken symbolic link");
      }
      if (i < nfcSegments.length - 1 && !linkTargetStat.isDirectory()) {
        return failPolicy(
          rawPath,
          mode,
          "invalid-path",
          "intermediate path segment is not a directory",
        );
      }
      if (
        i === nfcSegments.length - 1 &&
        !linkTargetStat.isFile() &&
        !linkTargetStat.isDirectory()
      ) {
        return failPolicy(
          rawPath,
          mode,
          "irregular-file",
          "special filesystem node (FIFO, socket, or device) is forbidden",
        );
      }
      currentAbs = resolvedLink;
      continue;
    }

    if (i < nfcSegments.length - 1 && !st.isDirectory()) {
      return failPolicy(
        rawPath,
        mode,
        "invalid-path",
        "intermediate path segment is not a directory",
      );
    }
    if (i === nfcSegments.length - 1 && !st.isFile() && !st.isDirectory()) {
      return failPolicy(
        rawPath,
        mode,
        "irregular-file",
        "special filesystem node (FIFO, socket, or device) is forbidden",
      );
    }

    const inode: InodeId = { dev: st.dev, ino: st.ino };
    if (reservedInodes.some((reserved) => sameInode(inode, reserved))) {
      return failPolicy(rawPath, mode, "reserved-path", "path resolves to a reserved directory");
    }
    if (st.isFile() && st.nlink > 1n && isHardlinkedToProtectedTaktenFile(realRoot, inode)) {
      return failPolicy(
        rawPath,
        mode,
        "reserved-path",
        "path hardlinks to a protected .takten file",
      );
    }

    currentAbs = nextAbs;
  }

  let canonicalPath: string;
  let identity: FileIdentity | null = null;
  let identityKey: string;

  if (exists) {
    let finalReal: string;
    try {
      finalReal = realpathSync.native(currentAbs);
    } catch {
      return failPolicy(rawPath, mode, "symlink-escape", "cannot resolve canonical target path");
    }
    const finalRel = insideRealRoot(realRoot, finalReal);
    if (finalRel === null) {
      return failPolicy(rawPath, mode, "outside-root", "resolved path escapes project root");
    }
    canonicalPath = finalRel.normalize("NFC");
    const finalSegments = canonicalPath.split("/");
    const finalCheck = checkLogicalSegments(rawPath, finalSegments, mode);
    if (Result.isFailure(finalCheck)) return Result.fail(finalCheck.failure);

    let finalStat;
    try {
      finalStat = lstatSync(finalReal, { bigint: true, throwIfNoEntry: false });
    } catch {
      return failPolicy(rawPath, mode, "reserved-path", "canonical target cannot be inspected");
    }
    if (finalStat === undefined || finalStat.isSymbolicLink()) {
      return failPolicy(rawPath, mode, "symlink-escape", "canonical target vanished or is a link");
    }
    if (!finalStat.isFile() && !finalStat.isDirectory()) {
      return failPolicy(
        rawPath,
        mode,
        "irregular-file",
        "special filesystem node (FIFO, socket, or device) is forbidden",
      );
    }
    identity = { dev: finalStat.dev, ino: finalStat.ino };
    identityKey = `ino:${formatFileIdentity(identity)}`;
    currentAbs = finalReal;
  } else {
    let realAncestor: string;
    try {
      realAncestor = realpathSync.native(deepestExistingAbs);
    } catch {
      return failPolicy(rawPath, mode, "outside-root", "cannot resolve ancestor directory");
    }
    const ancestorRel = realAncestor === realRoot ? "" : insideRealRoot(realRoot, realAncestor);
    if (ancestorRel === null) {
      return failPolicy(rawPath, mode, "outside-root", "ancestor directory escapes project root");
    }
    canonicalPath = (
      ancestorRel === "" ? missingTail.join("/") : `${ancestorRel}/${missingTail.join("/")}`
    ).normalize("NFC");
    const canonicalSegments = canonicalPath.split("/");
    const canonicalCheck = checkLogicalSegments(rawPath, canonicalSegments, mode);
    if (Result.isFailure(canonicalCheck)) return Result.fail(canonicalCheck.failure);
    currentAbs = resolve(realRoot, canonicalPath);
    if (insideRealRoot(realRoot, currentAbs) === null) {
      return failPolicy(rawPath, mode, "outside-root", "target path escapes project root");
    }
    const keyPath = isCaseInsensitiveRoot(realRoot) ? canonicalPath.toLowerCase() : canonicalPath;
    identityKey = `path:${keyPath}`;
  }

  return Result.succeed({
    path: hasSymlink ? nfcPath : canonicalPath,
    canonicalPath,
    absPath: currentAbs,
    realRoot,
    exists,
    identity,
    identityKey,
    readOnly: logicalCheck.success.readOnly || hasSymlink,
    hasSymlink,
  });
}

/** Effect wrapper around `checkProjectPath` surfacing `PathPolicyError` in the typed error channel. */
export const validateProjectPath = Effect.fn("PathPolicy.validateProjectPath")(function* (
  projectRoot: string,
  rawPath: string,
  mode: PathAccessMode,
): Effect.fn.Return<ResolvedProjectPath, PathPolicyError> {
  const checked = checkProjectPath(projectRoot, rawPath, mode);
  if (Result.isFailure(checked)) {
    return yield* checked.failure;
  }
  return checked.success;
});

/**
 * Classifies how a project-relative directory or file entry should be presented in `FilesPanel` / `/_editor/code/tree`.
 *
 * - `.git/**`, `.DS_Store`, `.archived/**`, hidden tool dirs (`.agents`, `.claude`, `.codex`, `.vscode`, `.github`, etc.),
 *   and non-allowlisted `.takten/**` are completely hidden.
 * - Top-level `node_modules` and `releases` are shown muted + read-only without expanding their children.
 * - Allowlisted `.takten/*` and `dist/**` are shown muted + read-only.
 */
export function classifyTreePath(relPath: string, isDir: boolean): TreeEntryVisibility {
  const nfc = relPath.normalize("NFC");
  const segments = nfc.split("/");
  if (segments.some((s) => s === "" || s === "." || s === ".." || TEMP_SWAP_FILE.test(s))) {
    return { kind: "hidden" };
  }
  const folded = segments.map((s) => s.toLowerCase());
  if (folded.some((s) => HIDDEN_TREE_SEGMENTS.has(s))) return { kind: "hidden" };
  if (folded.some((s, i) => s === ".takten" && i > 0)) return { kind: "hidden" };

  const root = folded[0]!;
  if (segments.length === 1 && root === CONTROLLED_LSP_TSCONFIG) {
    return { kind: "hidden" };
  }
  if (root === ".takten") {
    if (segments[0] !== ".takten") return { kind: "hidden" };
    if (segments.length === 1 && isDir) {
      return { kind: "visible", readOnly: true, muted: true, expandChildren: true };
    }
    if (segments.length === 2 && !isDir && TAKTEN_READONLY_ALLOWLIST.has(segments[1]!)) {
      return { kind: "visible", readOnly: true, muted: true, expandChildren: false };
    }
    return { kind: "hidden" };
  }

  if (root === "node_modules" || root === "releases") {
    if (segments.length === 1 && isDir) {
      return { kind: "visible", readOnly: true, muted: true, expandChildren: false };
    }
    return { kind: "hidden" };
  }
  if (folded.includes("node_modules")) {
    return { kind: "hidden" };
  }

  if (root === "dist") {
    return { kind: "visible", readOnly: true, muted: true, expandChildren: isDir };
  }

  return { kind: "visible", readOnly: false, muted: false, expandChildren: isDir };
}

export interface ValidatedWriteSubtree {
  readonly root: ResolvedProjectPath;
  readonly isDir: boolean;
  /** Sorted project-relative file paths inside the subtree (or `[root.path]` when `isDir === false` and `root.exists`). */
  readonly files: readonly string[];
  /** Sorted project-relative directory paths inside the subtree (including `root.path` when `isDir === true`), shallow-to-deep. */
  readonly dirs: readonly string[];
}

/**
 * Validates `rawPath` in `"write"` mode and, when `rawPath` is a directory, recursively validates
 * EVERY descendant entry (without skipping `.git`, `.takten`, `node_modules`, symlinks, swap files,
 * or FIFOs/sockets) so directory delete/move cannot smuggle protected or irregular descendants.
 */
export function validateSubtreeForWrite(
  projectRoot: string,
  rawPath: string,
): Result.Result<ValidatedWriteSubtree, PathPolicyError> {
  const rootCheck = checkProjectPath(projectRoot, rawPath, "write");
  if (Result.isFailure(rootCheck)) return Result.fail(rootCheck.failure);
  const root = rootCheck.success;
  if (!root.exists) {
    return Result.succeed({ root, isDir: false, files: [], dirs: [] });
  }

  let st;
  try {
    st = lstatSync(root.absPath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return failPolicy(rawPath, "write", "reserved-path", "path cannot be inspected");
  }
  if (st === undefined) {
    return Result.succeed({ root, isDir: false, files: [], dirs: [] });
  }
  if (st.isSymbolicLink()) {
    return failPolicy(
      rawPath,
      "write",
      "symlink-write-forbidden",
      "write operations forbid symbolic links",
    );
  }
  if (st.isFile()) {
    return Result.succeed({ root, isDir: false, files: [root.path], dirs: [] });
  }
  if (!st.isDirectory()) {
    return failPolicy(
      rawPath,
      "write",
      "irregular-file",
      "special filesystem node (FIFO, socket, or device) is forbidden",
    );
  }

  const files: string[] = [];
  const dirs: string[] = [root.path];

  const walk = (dirAbs: string, dirRel: string): PathPolicyError | null => {
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true });
    } catch (cause) {
      return new PathPolicyError({
        path: dirRel,
        mode: "write",
        reason: "reserved-path",
        detail: `directory cannot be read: ${String(cause)}`,
      });
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const childRel = `${dirRel}/${entry.name}`;
      const childCheck = checkProjectPath(projectRoot, childRel, "write");
      if (Result.isFailure(childCheck)) return childCheck.failure;
      if (entry.isSymbolicLink()) {
        return new PathPolicyError({
          path: childRel,
          mode: "write",
          reason: "symlink-write-forbidden",
          detail: "write operations forbid symbolic links inside directory",
        });
      }
      if (entry.isDirectory()) {
        dirs.push(childCheck.success.path);
        const subErr = walk(childCheck.success.absPath, childCheck.success.path);
        if (subErr !== null) return subErr;
      } else if (entry.isFile()) {
        files.push(childCheck.success.path);
      } else {
        return new PathPolicyError({
          path: childRel,
          mode: "write",
          reason: "irregular-file",
          detail: "special filesystem node inside directory is forbidden",
        });
      }
    }
    return null;
  };

  const err = walk(root.absPath, root.path);
  if (err !== null) return Result.fail(err);
  files.sort();
  dirs.sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b));
  return Result.succeed({ root, isDir: true, files, dirs });
}

export type RegularFileReadReason =
  "not-found" | "not-a-file" | "symlink-forbidden" | "identity-changed" | "too-large" | "io-error";

export class RegularFileReadError extends Schema.TaggedError<RegularFileReadError>()(
  "RegularFileReadError",
  {
    path: Schema.String,
    reason: Schema.Literals([
      "not-found",
      "not-a-file",
      "symlink-forbidden",
      "identity-changed",
      "too-large",
      "io-error",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[file-read] ${this.detail} (${this.path})`;
  }
}

export interface ReadRegularFileOptions {
  /** Optional trusted canonical root directory: walks each segment via `openat(..., O_DIRECTORY | O_NOFOLLOW)`. */
  readonly boundaryRoot?: string;
  /** Optional expected `(dev, ino)` identity from policy resolution; rejects if swapped before `open`. */
  readonly expectedIdentity?: FileIdentity | null;
}

export interface RegularFileReadMeta {
  readonly bytes: Buffer;
  readonly identity: FileIdentity;
  readonly version: FileVersion;
}

const POSIX_O_CLOEXEC =
  process.platform === "darwin" ? 0x01000000 : process.platform === "linux" ? 0x80000 : 0;
const POSIX_O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const POSIX_DIR_FLAGS =
  constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | POSIX_O_NOFOLLOW | POSIX_O_CLOEXEC;
const POSIX_FILE_READ_FLAGS =
  constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | POSIX_O_NOFOLLOW | POSIX_O_CLOEXEC;

const isPosixPlatform = process.platform === "darwin" || process.platform === "linux";

function isSymlinkOpenErrnoCode(code: string | undefined): boolean {
  return code === "ELOOP" || code === "EMLINK" || code === "EFTYPE";
}

function isPosixEntrySymlink(dirFd: number, name: string): boolean {
  const ops = getPosixOps();
  const [fd, errno] = ops.openAt(dirFd, name, POSIX_FILE_READ_FLAGS, 0);
  if (fd >= 0) {
    try {
      closeSync(fd);
    } catch {
      // Ignore cleanup error.
    }
    return false;
  }
  return errno === osConstants.errno.ELOOP;
}

function openRegularFileFdPosixAt(
  boundaryRoot: string,
  absPath: string,
  reportPath: string,
): Result.Result<number, RegularFileReadError> {
  let realBoundary: string;
  try {
    realBoundary = realpathSync.native(resolve(boundaryRoot));
  } catch (cause) {
    return Result.fail(
      new RegularFileReadError({
        path: reportPath,
        reason: "io-error",
        detail: `cannot resolve boundary root: ${String(cause)}`,
      }),
    );
  }
  const resolvedAbs = resolve(absPath);
  const rel =
    insideRealRoot(realBoundary, resolvedAbs) ?? insideRealRoot(resolve(boundaryRoot), resolvedAbs);
  if (rel === null) {
    return Result.fail(
      new RegularFileReadError({
        path: reportPath,
        reason: "symlink-forbidden",
        detail: "target path escapes boundary root",
      }),
    );
  }
  const segments = rel.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return Result.fail(
      new RegularFileReadError({
        path: reportPath,
        reason: "io-error",
        detail: "invalid relative segments",
      }),
    );
  }

  let dirFd: number;
  try {
    dirFd = openSync(realBoundary, POSIX_DIR_FLAGS);
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    if (isSymlinkOpenErrnoCode(code)) {
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "symlink-forbidden",
          detail: "boundary root is a symbolic link",
        }),
      );
    }
    return Result.fail(
      new RegularFileReadError({
        path: reportPath,
        reason: "io-error",
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
    );
  }

  const ops = getPosixOps();
  try {
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      const [nextDirFd, errno] = ops.openAt(dirFd, seg, POSIX_DIR_FLAGS, 0);
      if (nextDirFd < 0) {
        if (errno === osConstants.errno.ENOENT) {
          return Result.fail(
            new RegularFileReadError({
              path: reportPath,
              reason: "not-found",
              detail: "file not found",
            }),
          );
        }
        if (
          errno === osConstants.errno.ELOOP ||
          (errno === osConstants.errno.ENOTDIR && isPosixEntrySymlink(dirFd, seg))
        ) {
          return Result.fail(
            new RegularFileReadError({
              path: reportPath,
              reason: "symlink-forbidden",
              detail: "intermediate path segment is a symbolic link",
            }),
          );
        }
        if (errno === osConstants.errno.ENOTDIR) {
          return Result.fail(
            new RegularFileReadError({
              path: reportPath,
              reason: "not-found",
              detail: "intermediate path segment is not a directory",
            }),
          );
        }
        return Result.fail(
          new RegularFileReadError({
            path: reportPath,
            reason: "io-error",
            detail: `cannot open directory segment "${seg}" (errno ${errno})`,
          }),
        );
      }
      closeSync(dirFd);
      dirFd = nextDirFd;
    }

    const leaf = segments.at(-1)!;
    const [fileFd, fileErrno] = ops.openAt(dirFd, leaf, POSIX_FILE_READ_FLAGS, 0);
    if (fileFd < 0) {
      if (fileErrno === osConstants.errno.ENOENT) {
        return Result.fail(
          new RegularFileReadError({
            path: reportPath,
            reason: "not-found",
            detail: "file not found",
          }),
        );
      }
      if (fileErrno === osConstants.errno.ELOOP) {
        return Result.fail(
          new RegularFileReadError({
            path: reportPath,
            reason: "symlink-forbidden",
            detail: "symbolic link is forbidden",
          }),
        );
      }
      if (fileErrno === osConstants.errno.EISDIR) {
        return Result.fail(
          new RegularFileReadError({
            path: reportPath,
            reason: "not-a-file",
            detail: "path is a directory, not a regular file",
          }),
        );
      }
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "io-error",
          detail: `cannot open file (errno ${fileErrno})`,
        }),
      );
    }
    return Result.succeed(fileFd);
  } finally {
    try {
      closeSync(dirFd);
    } catch {
      // Ignore descriptor cleanup error.
    }
  }
}

/**
 * Opens `absPath` with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` (and `openat` directory-fd walking from
 * `options.boundaryRoot` on POSIX), verifies `fstat(fd).isFile()` + optional `(dev, ino)` identity
 * on the SAME open descriptor, and enforces `maxBytes` before and after reading.
 * Passing the last accepted version returns null on a match, after all open and access checks.
 */
export function readRegularFileWithMeta(
  absPath: string,
  maxBytes?: number,
  reportPath?: string,
  options?: ReadRegularFileOptions,
): Result.Result<RegularFileReadMeta, RegularFileReadError>;
export function readRegularFileWithMeta(
  absPath: string,
  maxBytes: number,
  reportPath: string,
  options: ReadRegularFileOptions,
  ifChangedSince: FileVersion | undefined,
): Result.Result<RegularFileReadMeta | null, RegularFileReadError>;
export function readRegularFileWithMeta(
  absPath: string,
  maxBytes: number = MAX_CODE_FILE_BYTES,
  reportPath: string = absPath,
  options?: ReadRegularFileOptions,
  ifChangedSince?: FileVersion,
): Result.Result<RegularFileReadMeta | null, RegularFileReadError> {
  let fd: number;
  if (options?.boundaryRoot !== undefined && isPosixPlatform) {
    const opened = openRegularFileFdPosixAt(options.boundaryRoot, absPath, reportPath);
    if (Result.isFailure(opened)) return Result.fail(opened.failure);
    fd = opened.success;
  } else {
    const openFlags =
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
    try {
      fd = openSync(absPath, openFlags);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return Result.fail(
          new RegularFileReadError({
            path: reportPath,
            reason: "not-found",
            detail: "file not found",
          }),
        );
      }
      if (isSymlinkOpenErrnoCode(code)) {
        return Result.fail(
          new RegularFileReadError({
            path: reportPath,
            reason: "symlink-forbidden",
            detail: "symbolic link is forbidden",
          }),
        );
      }
      if (code === "EISDIR") {
        return Result.fail(
          new RegularFileReadError({
            path: reportPath,
            reason: "not-a-file",
            detail: "path is a directory, not a regular file",
          }),
        );
      }
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "io-error",
          detail: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }
  }

  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "not-a-file",
          detail: "path is not a regular file",
        }),
      );
    }
    const actualIdentity: FileIdentity = { dev: st.dev, ino: st.ino };
    if (
      options?.expectedIdentity !== undefined &&
      options.expectedIdentity !== null &&
      !sameInode(actualIdentity, options.expectedIdentity)
    ) {
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "identity-changed",
          detail: "file inode changed concurrently before open",
        }),
      );
    }
    if (st.size > BigInt(maxBytes)) {
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "too-large",
          detail: `file exceeds maximum allowed size (${maxBytes} bytes)`,
        }),
      );
    }
    const version = versionOf(st);
    if (ifChangedSince && sameVersion(version, ifChangedSince)) return Result.succeed(null);
    const bytes = readFileSync(fd);
    if (bytes.byteLength > maxBytes) {
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "too-large",
          detail: `file exceeds maximum allowed size (${maxBytes} bytes)`,
        }),
      );
    }
    if (!sameVersion(version, fstatSync(fd, { bigint: true }))) {
      return Result.fail(
        new RegularFileReadError({
          path: reportPath,
          reason: "identity-changed",
          detail: "file changed while reading",
        }),
      );
    }
    return Result.succeed({ bytes, identity: actualIdentity, version });
  } catch (cause) {
    return Result.fail(
      new RegularFileReadError({
        path: reportPath,
        reason: "io-error",
        detail: cause instanceof Error ? cause.message : String(cause),
      }),
    );
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Descriptor cleanup only.
    }
  }
}

export function readRegularFileBytes(
  absPath: string,
  maxBytes: number = MAX_CODE_FILE_BYTES,
  reportPath: string = absPath,
  options?: ReadRegularFileOptions,
): Result.Result<Buffer, RegularFileReadError> {
  const res = readRegularFileWithMeta(absPath, maxBytes, reportPath, options);
  if (Result.isFailure(res)) return Result.fail(res.failure);
  return Result.succeed(res.success.bytes);
}

const strictUtf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const lenientUtf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: false });
const utf8Encoder = new TextEncoder();

/**
 * Decodes raw UTF-8 bytes while preserving any leading UTF-8 BOM (`0xEF 0xBB 0xBF` / `\uFEFF`)
 * verbatim. Throws `TypeError` on malformed UTF-8 sequences unless `options.fatal === false`.
 */
export function decodeUtf8Verbatim(
  bytes: Uint8Array,
  options?: { readonly fatal?: boolean },
): string {
  return (options?.fatal === false ? lenientUtf8Decoder : strictUtf8Decoder).decode(bytes);
}

/**
 * Computes SHA-256 hex digest directly over raw bytes (or UTF-8 encoded string bytes without
 * stripping UTF-8 BOM), keeping HTTP/WS/disk save receipts bit-identical on BOM-prefixed files.
 */
export function sha256Hex(input: Uint8Array | string): string {
  const raw = typeof input === "string" ? utf8Encoder.encode(input) : input;
  return new Bun.CryptoHasher("sha256").update(raw).digest("hex");
}

export const UTF8_BOM_BYTES = new Uint8Array([0xef, 0xbb, 0xbf]);

/** Returns true when `bytes` begins with the 3-byte UTF-8 BOM (`0xEF 0xBB 0xBF`). */
export function hasUtf8Bom(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

/** Strips a single leading `\uFEFF` BOM code unit from `text` if present. */
export function stripLeadingBomChar(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/**
 * Decodes raw disk UTF-8 bytes into BOM-free logical UTF-16 `text` (matching Monaco `ITextModel`
 * and TypeScript LSP 1-based line/column coordinates), while recording `hasBom` and computing
 * `rawSha256` over the complete raw disk bytes INCLUDING any leading `0xEF 0xBB 0xBF`.
 */
export function decodeUtf8LogicalText(
  bytes: Uint8Array,
  options?: { readonly fatal?: boolean },
): {
  readonly text: string;
  readonly hasBom: boolean;
  readonly rawSha256: string;
} {
  const hasBom = hasUtf8Bom(bytes);
  const payload = hasBom ? bytes.subarray(3) : bytes;
  const text = decodeUtf8Verbatim(payload, options);
  return {
    text,
    hasBom,
    rawSha256: sha256Hex(bytes),
  };
}

/**
 * Encodes logical UTF-16 `text` back to raw UTF-8 disk bytes, deterministically prepending
 * a single `0xEF 0xBB 0xBF` BOM when `hasBom === true` WITHOUT stripping any leading `U+FEFF`
 * that belongs to the logical content itself (e.g. double-BOM files).
 */
export function encodeUtf8WithBom(logicalText: string, hasBom: boolean): Buffer {
  const body = Buffer.from(logicalText, "utf8");
  return hasBom ? Buffer.concat([UTF8_BOM_BYTES, body]) : body;
}

/** Computes the exact raw-disk-byte SHA-256 digest that `encodeUtf8WithBom(logicalText, hasBom)` produces. */
export function hashLogicalTextAsDiskBytes(logicalText: string, hasBom: boolean): string {
  return sha256Hex(encodeUtf8WithBom(logicalText, hasBom));
}

/** Non-blocking `O_NOFOLLOW` regular-file UTF-8 reader backed by `readRegularFileWithMeta` (preserves BOM). */
export function readRegularFileUtf8(
  absPath: string,
  maxBytes: number = MAX_CODE_FILE_BYTES,
  reportPath: string = absPath,
  options?: ReadRegularFileOptions,
): Result.Result<string, RegularFileReadError> {
  const bytes = readRegularFileBytes(absPath, maxBytes, reportPath, options);
  if (Result.isFailure(bytes)) return Result.fail(bytes.failure);
  return Result.succeed(decodeUtf8Verbatim(bytes.success, { fatal: false }));
}

function writeAllFd(fd: number, data: Uint8Array): void {
  let offset = 0;
  while (offset < data.byteLength) {
    offset += writeSync(fd, data, offset, data.byteLength - offset);
  }
}

async function writeAndSyncFdAsync(fd: number, data: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < data.byteLength) {
    const count = await new Promise<number>((resolvePromise, rejectPromise) => {
      writeAsyncCb(fd, data, offset, data.byteLength - offset, null, (err, written) => {
        if (err) rejectPromise(err);
        else resolvePromise(written);
      });
    });
    offset += count;
  }
  await new Promise<void>((resolvePromise, rejectPromise) => {
    fsync(fd, (err) => {
      if (err) rejectPromise(err);
      else resolvePromise();
    });
  });
}

/**
 * Creates missing parent directory segments beneath `realRoot` one segment at a time without
 * following symlinks, recording ONLY directories newly created by this call and providing
 * reverse-order (`deepest -> shallowest`) empty-directory cleanup on failure.
 */
export function createTrackedParentDirs(
  realRoot: string,
  parentRelDir: string,
):
  | {
      readonly ok: true;
      readonly createdAbsDirs: readonly string[];
      readonly rollbackCreatedDirs: () => void;
    }
  | { readonly ok: false; readonly reason: "symlink" | "invalid"; readonly message: string } {
  const createdAbsDirs: string[] = [];
  const rollbackCreatedDirs = () => {
    for (let i = createdAbsDirs.length - 1; i >= 0; i--) {
      try {
        rmdirSync(createdAbsDirs[i]!);
      } catch {
        // Ignore non-empty or already-removed directories; never touch pre-existing directories.
      }
    }
  };

  if (parentRelDir === "" || parentRelDir === ".") {
    return { ok: true, createdAbsDirs, rollbackCreatedDirs };
  }
  const segments = parentRelDir.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return { ok: false, reason: "invalid", message: "Invalid parent directory segments" };
  }

  let curAbs = resolve(realRoot);
  for (const seg of segments) {
    curAbs = join(curAbs, seg);
    const st = lstatSync(curAbs, { bigint: true, throwIfNoEntry: false });
    if (st !== undefined) {
      if (st.isSymbolicLink()) {
        rollbackCreatedDirs();
        return {
          ok: false,
          reason: "symlink",
          message: `Parent directory segment "${seg}" is a symbolic link`,
        };
      }
      if (!st.isDirectory()) {
        rollbackCreatedDirs();
        return {
          ok: false,
          reason: "invalid",
          message: `Parent path segment "${seg}" is not a directory`,
        };
      }
      continue;
    }
    try {
      mkdirSync(curAbs);
      createdAbsDirs.push(curAbs);
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code === "EEXIST") {
        const after = lstatSync(curAbs, { bigint: true, throwIfNoEntry: false });
        if (after !== undefined && !after.isSymbolicLink() && after.isDirectory()) {
          continue;
        }
      }
      rollbackCreatedDirs();
      return {
        ok: false,
        reason: "invalid",
        message: `Cannot create parent directory "${seg}": ${String(cause)}`,
      };
    }
  }
  return { ok: true, createdAbsDirs, rollbackCreatedDirs };
}

export type InvalidWriteTargetReason =
  "symlink" | "parent-moved" | "read-only" | "too-large" | "not-a-file" | "io";

export type AtomicProjectWriteOutcome =
  | {
      readonly kind: "saved";
      readonly file: string;
      readonly baseHash: string;
      readonly hasBom: boolean;
      readonly existed: boolean;
      readonly identity: FileIdentity;
    }
  | {
      readonly kind: "conflict";
      readonly file: string;
      readonly diskText: string | null;
      readonly baseHash: string | null;
      readonly hasBom?: boolean;
    }
  | {
      readonly kind: "invalid-target";
      readonly status: 403 | 413 | 500;
      readonly reason?: InvalidWriteTargetReason;
      readonly message: string;
    };

export interface WriteProjectRegularFileOptions {
  readonly expectedHash?: string | null;
  readonly expectedBytes?: Uint8Array | null;
  readonly preserveBom?: boolean;
  readonly hashText?: (value: string) => string;
  readonly maxBytes?: number;
  readonly requireWritable?: boolean;
  readonly beforeSwap?: () => Promise<void> | void;
}

function verifyPosixDirectoryChainFromRoot(
  ops: ReturnType<typeof getPosixOps>,
  realRoot: string,
  rootFd: number,
  expectedRootId: FileIdentity,
  stagingFd: number,
  expectedStagingId: FileIdentity,
  parentSegments: readonly string[],
  expectedChainIds: readonly FileIdentity[],
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: InvalidWriteTargetReason; readonly message: string } {
  const rootStatOnDisk = lstatSync(realRoot, { bigint: true, throwIfNoEntry: false });
  if (
    rootStatOnDisk === undefined ||
    rootStatOnDisk.isSymbolicLink() ||
    !rootStatOnDisk.isDirectory() ||
    !sameInode({ dev: rootStatOnDisk.dev, ino: rootStatOnDisk.ino }, expectedRootId)
  ) {
    return {
      ok: false,
      reason: "parent-moved",
      message: "Project root directory changed or moved before commit",
    };
  }
  const rootFdStat = fstatSync(rootFd, { bigint: true });
  if (!sameInode({ dev: rootFdStat.dev, ino: rootFdStat.ino }, expectedRootId)) {
    return {
      ok: false,
      reason: "parent-moved",
      message: "Pinned project root descriptor identity mismatch",
    };
  }

  const [sVerifyFd, sVerifyErr] = ops.openAt(rootFd, ".takten", POSIX_DIR_FLAGS, 0);
  if (sVerifyFd < 0) {
    return {
      ok: false,
      reason: sVerifyErr === osConstants.errno.ELOOP ? "symlink" : "parent-moved",
      message: `.takten staging directory became invalid before commit (errno ${sVerifyErr})`,
    };
  }
  try {
    const sStat = fstatSync(sVerifyFd, { bigint: true });
    const pinnedSStat = fstatSync(stagingFd, { bigint: true });
    if (
      !sameInode({ dev: sStat.dev, ino: sStat.ino }, expectedStagingId) ||
      !sameInode({ dev: pinnedSStat.dev, ino: pinnedSStat.ino }, expectedStagingId)
    ) {
      return {
        ok: false,
        reason: "parent-moved",
        message: ".takten staging directory identity changed before commit",
      };
    }
  } finally {
    closeSync(sVerifyFd);
  }

  let curFd = rootFd;
  try {
    for (let i = 0; i < parentSegments.length; i++) {
      const seg = parentSegments[i]!;
      const [nextFd, nextErr] = ops.openAt(curFd, seg, POSIX_DIR_FLAGS, 0);
      if (nextFd < 0) {
        const isSym =
          nextErr === osConstants.errno.ELOOP ||
          (nextErr === osConstants.errno.ENOTDIR && isPosixEntrySymlink(curFd, seg));
        return {
          ok: false,
          reason: isSym ? "symlink" : "parent-moved",
          message: isSym
            ? `Parent directory "${seg}" was replaced with a symbolic link before commit`
            : `Parent directory "${seg}" was moved or removed before commit (errno ${nextErr})`,
        };
      }
      const st = fstatSync(nextFd, { bigint: true });
      if (!sameInode({ dev: st.dev, ino: st.ino }, expectedChainIds[i]!)) {
        closeSync(nextFd);
        return {
          ok: false,
          reason: "parent-moved",
          message: `Parent directory "${seg}" changed (dev, ino) identity before commit`,
        };
      }
      if (curFd !== rootFd) closeSync(curFd);
      curFd = nextFd;
    }
    return { ok: true };
  } finally {
    if (curFd !== rootFd) {
      try {
        closeSync(curFd);
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}

interface PinnedTargetContext {
  readonly rootFd: number;
  readonly stagingFd: number;
  readonly parentFd: number;
  readonly expectedRootId: FileIdentity;
  readonly expectedStagingId: FileIdentity;
  readonly parentSegments: readonly string[];
  readonly chainIdentities: readonly FileIdentity[];
  readonly leaf: string;
  readonly stagingDirAbs: string;
  readonly absPath: string;
  readonly rollbackCreatedDirs: () => void;
  readonly close: () => void;
}

type OpenTargetContextResult =
  | { readonly ok: true; readonly ctx: PinnedTargetContext }
  | {
      readonly ok: false;
      readonly status: 403 | 500;
      readonly reason: InvalidWriteTargetReason | "parent-missing";
      readonly message: string;
    };

function closeFdQuietly(fd: number): void {
  if (fd < 0) return;
  try {
    closeSync(fd);
  } catch {
    // Ignore descriptor cleanup error.
  }
}

function errnoCodeToPosixErrno(code: string | undefined): number {
  if (code === "ENOENT") return osConstants.errno.ENOENT;
  if (code === "EISDIR") return osConstants.errno.EISDIR;
  if (isSymlinkOpenErrnoCode(code)) return osConstants.errno.ELOOP;
  return -1;
}

function openPinnedTargetContext(
  realRoot: string,
  canonicalRelPath: string,
  createParents: boolean,
): OpenTargetContextResult {
  const segments = canonicalRelPath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return { ok: false, status: 403, reason: "io", message: "Invalid relative path segments" };
  }
  const parentSegments = segments.slice(0, -1);
  const leaf = segments.at(-1)!;
  const resolvedRoot = resolve(realRoot);
  const stagingDirAbs = join(resolvedRoot, ".takten");
  const absPath = resolve(realRoot, canonicalRelPath);

  const rootLstat = lstatSync(realRoot, { bigint: true, throwIfNoEntry: false });
  if (rootLstat === undefined || rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    return {
      ok: false,
      status: 403,
      reason: "symlink",
      message: "Project root is missing or a symbolic link",
    };
  }
  const expectedRootId: FileIdentity = { dev: rootLstat.dev, ino: rootLstat.ino };

  if (!isPosixPlatform) {
    let rollbackCreatedDirs = () => {};
    if (createParents) {
      const parentRel = parentSegments.join("/");
      const tracked = createTrackedParentDirs(realRoot, parentRel);
      if (!tracked.ok) {
        return {
          ok: false,
          status: 403,
          reason: tracked.reason === "symlink" ? "symlink" : "io",
          message: tracked.message,
        };
      }
      rollbackCreatedDirs = tracked.rollbackCreatedDirs;
    }

    const chainIdentities: FileIdentity[] = [];
    let cur = resolvedRoot;
    for (const seg of parentSegments) {
      cur = join(cur, seg);
      const st = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
      if (st === undefined) {
        rollbackCreatedDirs();
        return {
          ok: false,
          status: 403,
          reason: createParents ? "parent-moved" : "parent-missing",
          message: `Parent directory "${seg}" does not exist`,
        };
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        rollbackCreatedDirs();
        return {
          ok: false,
          status: 403,
          reason: st.isSymbolicLink() ? "symlink" : "not-a-file",
          message: `Parent path segment "${seg}" is invalid`,
        };
      }
      chainIdentities.push({ dev: st.dev, ino: st.ino });
    }

    const stagingBefore = lstatSync(stagingDirAbs, { bigint: true, throwIfNoEntry: false });
    if (stagingBefore !== undefined && stagingBefore.isSymbolicLink()) {
      rollbackCreatedDirs();
      return {
        ok: false,
        status: 403,
        reason: "symlink",
        message: ".takten staging directory is a symbolic link",
      };
    }
    try {
      mkdirSync(stagingDirAbs, { recursive: true });
      const stagingStat = lstatSync(stagingDirAbs, { bigint: true });
      return {
        ok: true,
        ctx: {
          rootFd: -1,
          stagingFd: -1,
          parentFd: -1,
          expectedRootId,
          expectedStagingId: { dev: stagingStat.dev, ino: stagingStat.ino },
          parentSegments,
          chainIdentities,
          leaf,
          stagingDirAbs,
          absPath,
          rollbackCreatedDirs,
          close: () => {},
        },
      };
    } catch (cause) {
      rollbackCreatedDirs();
      return {
        ok: false,
        status: 500,
        reason: "io",
        message: `Cannot prepare .takten staging directory: ${cause instanceof Error ? cause.message : String(cause)}`,
      };
    }
  }

  const ops = getPosixOps();
  let rootFd = -1;
  let stagingFd = -1;
  let parentFd = -1;
  const createdAbsDirs: string[] = [];
  const rollbackCreatedDirs = () => {
    for (let i = createdAbsDirs.length - 1; i >= 0; i--) {
      try {
        rmdirSync(createdAbsDirs[i]!);
      } catch {
        // Ignore non-empty or already removed directories.
      }
    }
  };
  const closeAll = () => {
    if (parentFd !== rootFd) closeFdQuietly(parentFd);
    closeFdQuietly(stagingFd);
    closeFdQuietly(rootFd);
  };

  try {
    try {
      rootFd = openSync(realRoot, POSIX_DIR_FLAGS);
    } catch (cause) {
      return {
        ok: false,
        status: 403,
        reason: "io",
        message: `Cannot open project root: ${String(cause)}`,
      };
    }
    const openedRootStat = fstatSync(rootFd, { bigint: true });
    if (!sameInode({ dev: openedRootStat.dev, ino: openedRootStat.ino }, expectedRootId)) {
      closeAll();
      return {
        ok: false,
        status: 403,
        reason: "parent-moved",
        message: "Project root identity changed during open",
      };
    }

    let [sFd, sErr] = ops.openAt(rootFd, ".takten", POSIX_DIR_FLAGS, 0);
    if (sFd < 0 && sErr === osConstants.errno.ENOENT) {
      const mk = ops.mkdirAt(rootFd, ".takten", 0o755);
      if (mk !== 0 && mk !== osConstants.errno.EEXIST) {
        closeAll();
        return {
          ok: false,
          status: 500,
          reason: "io",
          message: `Cannot create .takten staging directory (errno ${mk})`,
        };
      }
      [sFd, sErr] = ops.openAt(rootFd, ".takten", POSIX_DIR_FLAGS, 0);
    }
    if (sFd < 0) {
      const sIsSym =
        sErr === osConstants.errno.ELOOP ||
        (sErr === osConstants.errno.ENOTDIR && isPosixEntrySymlink(rootFd, ".takten"));
      closeAll();
      return {
        ok: false,
        status: 403,
        reason: sIsSym ? "symlink" : "io",
        message: sIsSym
          ? ".takten staging directory is a symbolic link"
          : `Refusing .takten staging directory (errno ${sErr})`,
      };
    }
    stagingFd = sFd;
    const stagingStat = fstatSync(stagingFd, { bigint: true });
    const expectedStagingId: FileIdentity = { dev: stagingStat.dev, ino: stagingStat.ino };

    const chainIdentities: FileIdentity[] = [];
    let curFd = rootFd;
    for (let i = 0; i < parentSegments.length; i++) {
      const seg = parentSegments[i]!;
      let [nextFd, nextErr] = ops.openAt(curFd, seg, POSIX_DIR_FLAGS, 0);
      if (nextFd < 0 && nextErr === osConstants.errno.ENOENT) {
        if (!createParents) {
          if (curFd !== rootFd) closeFdQuietly(curFd);
          closeAll();
          return {
            ok: false,
            status: 403,
            reason: "parent-missing",
            message: `Parent directory "${seg}" does not exist`,
          };
        }
        const mk = ops.mkdirAt(curFd, seg, 0o755);
        if (mk === 0) {
          createdAbsDirs.push(join(resolvedRoot, ...parentSegments.slice(0, i + 1)));
        } else if (mk !== osConstants.errno.EEXIST) {
          if (curFd !== rootFd) closeFdQuietly(curFd);
          closeAll();
          rollbackCreatedDirs();
          return {
            ok: false,
            status: 403,
            reason: "io",
            message: `Cannot create parent directory "${seg}" (errno ${mk})`,
          };
        }
        [nextFd, nextErr] = ops.openAt(curFd, seg, POSIX_DIR_FLAGS, 0);
      }
      if (nextFd < 0) {
        const isSym =
          nextErr === osConstants.errno.ELOOP ||
          (nextErr === osConstants.errno.ENOTDIR && isPosixEntrySymlink(curFd, seg));
        if (curFd !== rootFd) closeFdQuietly(curFd);
        closeAll();
        rollbackCreatedDirs();
        return {
          ok: false,
          status: 403,
          reason: isSym ? "symlink" : "not-a-file",
          message: isSym
            ? `Parent path segment "${seg}" is a symbolic link`
            : `Parent path segment "${seg}" is not a directory (errno ${nextErr})`,
        };
      }
      const st = fstatSync(nextFd, { bigint: true });
      chainIdentities.push({ dev: st.dev, ino: st.ino });
      if (curFd !== rootFd) closeFdQuietly(curFd);
      curFd = nextFd;
    }
    parentFd = curFd;

    return {
      ok: true,
      ctx: {
        rootFd,
        stagingFd,
        parentFd,
        expectedRootId,
        expectedStagingId,
        parentSegments,
        chainIdentities,
        leaf,
        stagingDirAbs,
        absPath,
        rollbackCreatedDirs,
        close: closeAll,
      },
    };
  } catch (cause) {
    closeAll();
    rollbackCreatedDirs();
    throw cause;
  }
}

function verifyPinnedDirectoryChain(
  ctx: PinnedTargetContext,
  realRoot: string,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: InvalidWriteTargetReason; readonly message: string } {
  if (isPosixPlatform) {
    return verifyPosixDirectoryChainFromRoot(
      getPosixOps(),
      realRoot,
      ctx.rootFd,
      ctx.expectedRootId,
      ctx.stagingFd,
      ctx.expectedStagingId,
      ctx.parentSegments,
      ctx.chainIdentities,
    );
  }
  const rootNow = lstatSync(realRoot, { bigint: true, throwIfNoEntry: false });
  if (
    !rootNow ||
    rootNow.isSymbolicLink() ||
    !rootNow.isDirectory() ||
    !sameInode(rootNow, ctx.expectedRootId)
  ) {
    return { ok: false, reason: "parent-moved", message: "Project root changed before commit" };
  }
  const stagingNow = lstatSync(ctx.stagingDirAbs, { bigint: true, throwIfNoEntry: false });
  if (
    !stagingNow ||
    stagingNow.isSymbolicLink() ||
    !stagingNow.isDirectory() ||
    !sameInode(stagingNow, ctx.expectedStagingId)
  ) {
    return {
      ok: false,
      reason: stagingNow?.isSymbolicLink() ? "symlink" : "parent-moved",
      message: ".takten staging directory changed before commit",
    };
  }
  let cur = resolve(realRoot);
  for (let i = 0; i < ctx.parentSegments.length; i++) {
    const seg = ctx.parentSegments[i]!;
    cur = join(cur, seg);
    const st = lstatSync(cur, { bigint: true, throwIfNoEntry: false });
    if (
      !st ||
      st.isSymbolicLink() ||
      !st.isDirectory() ||
      !sameInode(st, ctx.chainIdentities[i]!)
    ) {
      return {
        ok: false,
        reason: st?.isSymbolicLink() ? "symlink" : "parent-moved",
        message: `Parent directory "${seg}" moved or changed before commit`,
      };
    }
  }
  return { ok: true };
}

function openNoFollowReadFd(
  dirFd: number,
  name: string,
  absPath: string,
): { readonly fd: number; readonly errno: number } {
  if (isPosixPlatform) {
    const [fd, errno] = getPosixOps().openAt(dirFd, name, POSIX_FILE_READ_FLAGS, 0);
    return { fd, errno };
  }
  const st = lstatSync(absPath, { bigint: true, throwIfNoEntry: false });
  if (st?.isSymbolicLink()) {
    return { fd: -1, errno: osConstants.errno.ELOOP };
  }
  try {
    const fd = openSync(
      absPath,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0),
    );
    return { fd, errno: 0 };
  } catch (cause) {
    return { fd: -1, errno: errnoCodeToPosixErrno((cause as NodeJS.ErrnoException)?.code) };
  }
}

function unlinkStagingTemp(ctx: PinnedTargetContext, tempName: string): void {
  try {
    if (isPosixPlatform) {
      getPosixOps().unlinkAt(ctx.stagingFd, tempName, 0);
    } else {
      const tempAbs = join(ctx.stagingDirAbs, tempName);
      try {
        chmodSync(tempAbs, 0o600);
      } catch {
        // Ignore missing/unwritable chmod error.
      }
      rmSync(tempAbs, { force: true });
    }
  } catch {
    // Best-effort staging cleanup.
  }
}

function promoteToRecoveryBackup(ctx: PinnedTargetContext, tempName: string): string {
  if (isRecoveryBackupFileName(tempName)) return tempName;
  const recoveryName = makeRecoveryBackupName();
  const res = isPosixPlatform
    ? renameAtomicAt(ctx.stagingFd, tempName, ctx.stagingFd, recoveryName, "new", recoveryName)
    : renameAtomic(join(ctx.stagingDirAbs, tempName), join(ctx.stagingDirAbs, recoveryName), "new");
  if (res.status === "done") return recoveryName;
  if (!isPosixPlatform && res.status === "unsupported") {
    try {
      renameSync(join(ctx.stagingDirAbs, tempName), join(ctx.stagingDirAbs, recoveryName));
      return recoveryName;
    } catch {
      // Keep original tempName if even renameSync fails.
    }
  }
  return tempName;
}

function renameBetweenStagingAndTarget(
  fromStagingToTarget: boolean,
  ctx: PinnedTargetContext,
  tempName: string,
  mode: "new" | "swap" | "replace",
  renameImpl: typeof renameAtomicAt,
  canonicalRelPath: string,
) {
  if (isPosixPlatform) {
    return fromStagingToTarget
      ? renameImpl(ctx.stagingFd, tempName, ctx.parentFd, ctx.leaf, mode, canonicalRelPath)
      : renameImpl(ctx.parentFd, ctx.leaf, ctx.stagingFd, tempName, mode, canonicalRelPath);
  }
  const tempPath = join(ctx.stagingDirAbs, tempName);
  return fromStagingToTarget
    ? renameImpl(AT_FDCWD, tempPath, AT_FDCWD, ctx.absPath, mode, canonicalRelPath)
    : renameImpl(AT_FDCWD, ctx.absPath, AT_FDCWD, tempPath, mode, canonicalRelPath);
}

function invalidTarget(
  status: 403 | 413 | 500,
  reason: InvalidWriteTargetReason,
  message: string,
): AtomicProjectWriteOutcome {
  return { kind: "invalid-target", status, reason, message };
}

function openLeafErrorOutcome(
  errno: number,
  canonicalRelPath: string,
  missingAsConflict: boolean,
): AtomicProjectWriteOutcome | null {
  if (errno === osConstants.errno.ENOENT) {
    return missingAsConflict
      ? { kind: "conflict", file: canonicalRelPath, diskText: null, baseHash: null }
      : null;
  }
  if (errno === osConstants.errno.ELOOP) {
    return invalidTarget(
      403,
      "symlink",
      `[path-policy] target path is a symbolic link (${canonicalRelPath})`,
    );
  }
  if (errno === osConstants.errno.EISDIR) {
    return invalidTarget(
      403,
      "not-a-file",
      `[file-read] path is a directory, not a regular file (${canonicalRelPath})`,
    );
  }
  return invalidTarget(
    403,
    missingAsConflict ? "not-a-file" : "io",
    `[file-read] cannot inspect target (errno ${errno}) (${canonicalRelPath})`,
  );
}

/**
 * Atomic regular-file write inside `realRoot`:
 * pins root, `.takten`, and parent directories (`openat(..., O_DIRECTORY | O_NOFOLLOW)` on POSIX),
 * enforces optimistic CAS (`expectedHash`/`expectedBytes`), writes and fsyncs a unique `O_CREAT|O_EXCL`
 * staging file, runs `beforeSwap`, re-verifies the directory chain, and commits via atomic rename.
 */
export async function writeProjectRegularFileAtomicAsync(
  realRoot: string,
  canonicalRelPath: string,
  content: string | Uint8Array,
  options: WriteProjectRegularFileOptions = {},
): Promise<AtomicProjectWriteOutcome> {
  const maxBytes = options.maxBytes ?? MAX_CODE_FILE_BYTES;
  const binary = typeof content !== "string";
  const preserveBom = !binary && Boolean(options.preserveBom);
  const renameImpl = getRenameAtomicAtOverride() ?? renameAtomicAt;
  const contentBytes = binary ? Buffer.from(content) : encodeUtf8WithBom(content, preserveBom);
  const hashBytes = (bytes: Buffer) =>
    !binary && options.hashText
      ? options.hashText(decodeUtf8Verbatim(bytes, { fatal: false }))
      : sha256Hex(bytes);
  function conflict(bytes: Buffer | null, baseHash: string | null): AtomicProjectWriteOutcome {
    const decoded =
      bytes === null || binary ? null : decodeUtf8LogicalText(bytes, { fatal: false });
    return {
      kind: "conflict",
      file: canonicalRelPath,
      diskText: decoded?.text ?? null,
      baseHash,
      ...(decoded && { hasBom: decoded.hasBom }),
    };
  }
  if (contentBytes.byteLength > maxBytes) {
    return invalidTarget(413, "too-large", `File exceeds ${maxBytes} bytes limit`);
  }

  const openedCtx = openPinnedTargetContext(realRoot, canonicalRelPath, true);
  if (!openedCtx.ok) {
    return invalidTarget(
      openedCtx.status,
      openedCtx.reason === "parent-missing" ? "io" : openedCtx.reason,
      openedCtx.message,
    );
  }
  const ctx = openedCtx.ctx;

  try {
    let existed = false;
    let oldBytes: Buffer | null = null;
    let oldIdentity: FileIdentity | null = null;
    let targetMode = 0o644;

    const existing = openNoFollowReadFd(ctx.parentFd, ctx.leaf, ctx.absPath);
    if (existing.fd >= 0) {
      try {
        const st = fstatSync(existing.fd, { bigint: true });
        if (!st.isFile()) {
          ctx.rollbackCreatedDirs();
          return invalidTarget(
            403,
            "not-a-file",
            `[file-read] path is not a regular file (${canonicalRelPath})`,
          );
        }
        if (st.size > BigInt(maxBytes)) {
          ctx.rollbackCreatedDirs();
          return invalidTarget(
            413,
            "too-large",
            `[file-read] file exceeds maximum allowed size (${maxBytes} bytes) (${canonicalRelPath})`,
          );
        }
        targetMode = Number(st.mode) & 0o7777;
        if (options.requireWritable && (targetMode & 0o222) === 0) {
          ctx.rollbackCreatedDirs();
          return invalidTarget(403, "read-only", `${canonicalRelPath} is read-only`);
        }
        const buf = readFileSync(existing.fd);
        if (buf.byteLength > maxBytes) {
          ctx.rollbackCreatedDirs();
          return invalidTarget(
            413,
            "too-large",
            `[file-read] file exceeds maximum allowed size (${maxBytes} bytes) (${canonicalRelPath})`,
          );
        }
        existed = true;
        oldBytes = buf;
        oldIdentity = { dev: st.dev, ino: st.ino };
      } finally {
        closeFdQuietly(existing.fd);
      }
    } else {
      const errOutcome = openLeafErrorOutcome(existing.errno, canonicalRelPath, false);
      if (errOutcome !== null) {
        ctx.rollbackCreatedDirs();
        return errOutcome;
      }
    }

    const currentHash = oldBytes === null ? null : hashBytes(oldBytes);
    const matchesExpected =
      options.expectedBytes !== undefined
        ? (oldBytes === null && options.expectedBytes === null) ||
          (oldBytes !== null &&
            options.expectedBytes !== null &&
            oldBytes.equals(options.expectedBytes))
        : options.expectedHash === currentHash;
    if (!matchesExpected) {
      ctx.rollbackCreatedDirs();
      return conflict(oldBytes, currentHash);
    }

    sweepStaleTempParts(ctx.stagingDirAbs);

    const tempName = `.takten-${process.pid}-${crypto.randomUUID()}`;
    const createFlags =
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      POSIX_O_NOFOLLOW |
      POSIX_O_CLOEXEC;
    let tempFd = -1;
    if (isPosixPlatform) {
      const [fd, err] = getPosixOps().openAt(ctx.stagingFd, tempName, createFlags, targetMode);
      if (fd < 0) {
        ctx.rollbackCreatedDirs();
        return invalidTarget(500, "io", `Cannot create staging file (errno ${err})`);
      }
      tempFd = fd;
    } else {
      try {
        tempFd = openSync(join(ctx.stagingDirAbs, tempName), createFlags, targetMode);
      } catch (cause) {
        ctx.rollbackCreatedDirs();
        return invalidTarget(
          500,
          "io",
          `Cannot create staging file: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }

    let writtenIdentity: FileIdentity;
    try {
      await writeAndSyncFdAsync(tempFd, contentBytes);
      const st = fstatSync(tempFd, { bigint: true });
      writtenIdentity = { dev: st.dev, ino: st.ino };
    } catch (cause) {
      closeFdQuietly(tempFd);
      unlinkStagingTemp(ctx, tempName);
      ctx.rollbackCreatedDirs();
      return invalidTarget(500, "io", `Failed writing staging file: ${String(cause)}`);
    }
    closeFdQuietly(tempFd);

    try {
      if (options.beforeSwap) await options.beforeSwap();
    } catch (hookError) {
      unlinkStagingTemp(ctx, tempName);
      ctx.rollbackCreatedDirs();
      throw hookError;
    }

    const chainCheck = verifyPinnedDirectoryChain(ctx, realRoot);
    if (!chainCheck.ok) {
      unlinkStagingTemp(ctx, tempName);
      ctx.rollbackCreatedDirs();
      return invalidTarget(403, chainCheck.reason, chainCheck.message);
    }

    const readLatestConflict = (): AtomicProjectWriteOutcome => {
      const latest = openNoFollowReadFd(ctx.parentFd, ctx.leaf, ctx.absPath);
      if (latest.fd < 0) {
        return openLeafErrorOutcome(latest.errno, canonicalRelPath, true)!;
      }
      try {
        const st = fstatSync(latest.fd, { bigint: true });
        if (!st.isFile() || st.size > BigInt(maxBytes)) {
          return { kind: "conflict", file: canonicalRelPath, diskText: null, baseHash: null };
        }
        const latestBytes = readFileSync(latest.fd);
        return conflict(latestBytes, hashBytes(latestBytes));
      } finally {
        closeFdQuietly(latest.fd);
      }
    };

    const failWithRenameResult = (
      res: Exclude<ReturnType<typeof renameAtomicAt>, { readonly status: "done" }>,
    ): AtomicProjectWriteOutcome => {
      unlinkStagingTemp(ctx, tempName);
      ctx.rollbackCreatedDirs();
      if (existed && res.status === "refused" && res.errno === osConstants.errno.ENOENT) {
        return { kind: "conflict", file: canonicalRelPath, diskText: null, baseHash: null };
      }
      return invalidTarget(
        500,
        "io",
        res.status === "refused"
          ? `Atomic rename refused (errno ${res.errno})`
          : String(res.status),
      );
    };

    if (!existed) {
      const res = renameBetweenStagingAndTarget(
        true,
        ctx,
        tempName,
        "new",
        renameImpl,
        canonicalRelPath,
      );
      if (!isPosixPlatform && res.status === "unsupported") {
        const st = lstatSync(ctx.absPath, { bigint: true, throwIfNoEntry: false });
        if (st !== undefined) {
          unlinkStagingTemp(ctx, tempName);
          ctx.rollbackCreatedDirs();
          return st.isSymbolicLink()
            ? invalidTarget(
                403,
                "symlink",
                `[path-policy] target replaced with symbolic link (${canonicalRelPath})`,
              )
            : readLatestConflict();
        }
        try {
          renameSync(join(ctx.stagingDirAbs, tempName), ctx.absPath);
        } catch (cause) {
          unlinkStagingTemp(ctx, tempName);
          ctx.rollbackCreatedDirs();
          return invalidTarget(
            500,
            "io",
            `Rename failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          );
        }
      } else if (res.status === "exists") {
        unlinkStagingTemp(ctx, tempName);
        ctx.rollbackCreatedDirs();
        return readLatestConflict();
      } else if (res.status !== "done") {
        return failWithRenameResult(res);
      }
    } else {
      // Guard against target turning into a symlink/directory before swap.
      const preCheck = openNoFollowReadFd(ctx.parentFd, ctx.leaf, ctx.absPath);
      if (preCheck.fd < 0) {
        unlinkStagingTemp(ctx, tempName);
        ctx.rollbackCreatedDirs();
        return openLeafErrorOutcome(preCheck.errno, canonicalRelPath, true)!;
      }
      let preCheckValid = false;
      try {
        preCheckValid = fstatSync(preCheck.fd, { bigint: true }).isFile();
      } finally {
        closeFdQuietly(preCheck.fd);
      }
      if (!preCheckValid) {
        unlinkStagingTemp(ctx, tempName);
        ctx.rollbackCreatedDirs();
        return invalidTarget(
          403,
          "not-a-file",
          `[file-read] target is not a regular file (${canonicalRelPath})`,
        );
      }

      const swapRes = renameBetweenStagingAndTarget(
        true,
        ctx,
        tempName,
        "swap",
        renameImpl,
        canonicalRelPath,
      );
      if (swapRes.status === "done") {
        // Displaced target is now at `(staging, tempName)`: verify it matches `oldIdentity` + `oldBytes`.
        const displaced = openNoFollowReadFd(
          ctx.stagingFd,
          tempName,
          join(ctx.stagingDirAbs, tempName),
        );
        let displacedWasSymlink = displaced.errno === osConstants.errno.ELOOP;
        let validSwap = false;
        if (displaced.fd >= 0) {
          try {
            const st = fstatSync(displaced.fd, { bigint: true });
            if (st.isFile() && oldIdentity !== null && oldBytes !== null) {
              if (sameInode({ dev: st.dev, ino: st.ino }, oldIdentity)) {
                validSwap = readFileSync(displaced.fd).equals(oldBytes);
              }
            } else if (!st.isFile()) {
              displacedWasSymlink = true;
            }
          } finally {
            closeFdQuietly(displaced.fd);
          }
        }

        if (validSwap) {
          unlinkStagingTemp(ctx, tempName);
        } else {
          const rb = renameBetweenStagingAndTarget(
            true,
            ctx,
            tempName,
            "swap",
            renameImpl,
            canonicalRelPath,
          );
          if (rb.status !== "done") {
            const savedName = promoteToRecoveryBackup(ctx, tempName);
            throw new UnverifiedRollbackError(
              `Rollback failed for "${canonicalRelPath}" (${rb.status === "refused" ? `errno ${rb.errno}` : rb.status}); backup preserved at .takten/${savedName}`,
            );
          }
          // Verify the entry returned to `(staging, tempName)` still holds our `writtenIdentity` before unlinking.
          const returned = openNoFollowReadFd(
            ctx.stagingFd,
            tempName,
            join(ctx.stagingDirAbs, tempName),
          );
          let returnedIsOurs = false;
          if (returned.fd >= 0) {
            try {
              const rst = fstatSync(returned.fd, { bigint: true });
              returnedIsOurs =
                rst.isFile() &&
                sameInode({ dev: rst.dev, ino: rst.ino }, writtenIdentity) &&
                readFileSync(returned.fd).equals(contentBytes);
            } finally {
              closeFdQuietly(returned.fd);
            }
          }
          if (!returnedIsOurs) {
            const savedName = promoteToRecoveryBackup(ctx, tempName);
            throw new UnverifiedRollbackError(
              `Post-rollback verification failed for "${canonicalRelPath}"; backup preserved at .takten/${savedName}`,
            );
          }
          unlinkStagingTemp(ctx, tempName);
          if (displacedWasSymlink) {
            return invalidTarget(
              403,
              "symlink",
              `[path-policy] target replaced with symbolic link during write (${canonicalRelPath})`,
            );
          }
          return readLatestConflict();
        }
      } else if (!isPosixPlatform && swapRes.status === "unsupported") {
        // Non-POSIX filesystem lacks atomic swap (e.g., Windows): verify target untouched immediately before replace.
        const latest = openNoFollowReadFd(ctx.parentFd, ctx.leaf, ctx.absPath);
        let matchesOld = false;
        if (latest.fd >= 0) {
          try {
            const st = fstatSync(latest.fd, { bigint: true });
            matchesOld =
              st.isFile() &&
              oldIdentity !== null &&
              oldBytes !== null &&
              sameInode({ dev: st.dev, ino: st.ino }, oldIdentity) &&
              readFileSync(latest.fd).equals(oldBytes);
          } finally {
            closeFdQuietly(latest.fd);
          }
        }
        if (!matchesOld) {
          unlinkStagingTemp(ctx, tempName);
          ctx.rollbackCreatedDirs();
          return latest.errno === osConstants.errno.ELOOP
            ? invalidTarget(
                403,
                "symlink",
                `[path-policy] target replaced with symbolic link (${canonicalRelPath})`,
              )
            : readLatestConflict();
        }
        const repRes = renameBetweenStagingAndTarget(
          true,
          ctx,
          tempName,
          "replace",
          renameImpl,
          canonicalRelPath,
        );
        if (repRes.status === "unsupported") {
          try {
            renameSync(join(ctx.stagingDirAbs, tempName), ctx.absPath);
          } catch (cause) {
            unlinkStagingTemp(ctx, tempName);
            ctx.rollbackCreatedDirs();
            return invalidTarget(
              500,
              "io",
              `Rename failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
          }
        } else if (repRes.status !== "done") {
          return failWithRenameResult(repRes);
        }
      } else {
        return failWithRenameResult(swapRes);
      }
    }

    return {
      kind: "saved",
      file: canonicalRelPath,
      baseHash: hashBytes(contentBytes),
      hasBom: preserveBom,
      existed,
      identity: writtenIdentity,
    };
  } finally {
    ctx.close();
  }
}

/** Synchronous counterpart to `writeProjectRegularFileAtomicAsync` when no async `beforeSwap` hook is used. */
export function writeProjectRegularFileAtomic(
  realRoot: string,
  canonicalRelPath: string,
  text: string,
  options: Omit<WriteProjectRegularFileOptions, "beforeSwap">,
): Promise<AtomicProjectWriteOutcome> {
  return writeProjectRegularFileAtomicAsync(realRoot, canonicalRelPath, text, options);
}

/**
 * Conditional regular-file delete inside `realRoot`:
 * verifies the directory chain and `expectedBytes`, runs optional `beforeSwap`, stages the file into
 * `.takten/` to verify `expectedBytes` atomically, unlinks on match, or restores on concurrent change.
 */
export async function deleteProjectRegularFileAtomicAsync(
  realRoot: string,
  canonicalRelPath: string,
  expectedBytes: Uint8Array,
  options?: {
    readonly beforeSwap?: () => Promise<void> | void;
  },
): Promise<void> {
  const renameImpl = getRenameAtomicAtOverride() ?? renameAtomicAt;
  const openedCtx = openPinnedTargetContext(realRoot, canonicalRelPath, false);
  if (!openedCtx.ok) {
    if (openedCtx.reason === "parent-missing") {
      throw new FileChangedError(canonicalRelPath);
    }
    throw new Error(openedCtx.message);
  }
  const ctx = openedCtx.ctx;

  try {
    const existing = openNoFollowReadFd(ctx.parentFd, ctx.leaf, ctx.absPath);
    if (existing.fd < 0) {
      if (existing.errno === osConstants.errno.ENOENT) {
        throw new FileChangedError(canonicalRelPath);
      }
      throw new Error(`Cannot open "${canonicalRelPath}" for deletion (errno ${existing.errno})`);
    }
    let oldIdentity: FileIdentity;
    try {
      const st = fstatSync(existing.fd, { bigint: true });
      if (!st.isFile()) throw new Error(`${canonicalRelPath} is not a regular file`);
      if ((Number(st.mode) & 0o222) === 0) throw new Error(`${canonicalRelPath} is read-only`);
      if (!readFileSync(existing.fd).equals(expectedBytes)) {
        throw new FileChangedError(canonicalRelPath);
      }
      oldIdentity = { dev: st.dev, ino: st.ino };
    } finally {
      closeFdQuietly(existing.fd);
    }

    if (options?.beforeSwap) await options.beforeSwap();

    const chainCheck = verifyPinnedDirectoryChain(ctx, realRoot);
    if (!chainCheck.ok) {
      throw new Error(chainCheck.message);
    }

    sweepStaleTempParts(ctx.stagingDirAbs);

    const tempName = makeRecoveryBackupName();
    let moveOut = renameBetweenStagingAndTarget(
      false,
      ctx,
      tempName,
      "new",
      renameImpl,
      canonicalRelPath,
    );
    if (!isPosixPlatform && moveOut.status === "unsupported") {
      try {
        renameSync(ctx.absPath, join(ctx.stagingDirAbs, tempName));
        moveOut = { status: "done" };
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
          throw new FileChangedError(canonicalRelPath);
        }
        throw cause;
      }
    }
    if (moveOut.status !== "done") {
      if (moveOut.status === "refused" && moveOut.errno === osConstants.errno.ENOENT) {
        throw new FileChangedError(canonicalRelPath);
      }
      throw new Error(
        `Cannot stage deletion of "${canonicalRelPath}" (${moveOut.status === "refused" ? `errno ${moveOut.errno}` : moveOut.status})`,
      );
    }

    const moved = openNoFollowReadFd(ctx.stagingFd, tempName, join(ctx.stagingDirAbs, tempName));
    let same = false;
    if (moved.fd >= 0) {
      try {
        const st = fstatSync(moved.fd, { bigint: true });
        if (st.isFile() && sameInode({ dev: st.dev, ino: st.ino }, oldIdentity)) {
          same = readFileSync(moved.fd).equals(expectedBytes);
        }
      } finally {
        closeFdQuietly(moved.fd);
      }
    }

    if (!same) {
      let rb = renameBetweenStagingAndTarget(
        true,
        ctx,
        tempName,
        "new",
        renameImpl,
        canonicalRelPath,
      );
      if (!isPosixPlatform && rb.status === "unsupported") {
        const collide = lstatSync(ctx.absPath, { bigint: true, throwIfNoEntry: false });
        if (collide !== undefined) {
          rb = { status: "exists" };
        } else {
          try {
            renameSync(join(ctx.stagingDirAbs, tempName), ctx.absPath);
            rb = { status: "done" };
          } catch (cause) {
            rb = {
              status: "refused",
              errno: errnoCodeToPosixErrno((cause as NodeJS.ErrnoException)?.code),
              path: canonicalRelPath,
            };
          }
        }
      }
      if (rb.status === "done") {
        throw new FileChangedError(canonicalRelPath);
      }
      const savedName = promoteToRecoveryBackup(ctx, tempName);
      if (rb.status === "exists") {
        throw new FileChangedError(canonicalRelPath, `.takten/${savedName}`);
      }
      const reason = rb.status === "refused" ? `errno ${rb.errno}` : rb.reason;
      throw new UnverifiedRollbackError(
        `Cannot restore concurrent content during delete of "${canonicalRelPath}" (${reason}); backup preserved at .takten/${savedName}`,
      );
    }

    unlinkStagingTemp(ctx, tempName);
  } finally {
    ctx.close();
  }
}

export type AtomicProjectCreateOutcome =
  | {
      readonly kind: "created";
      readonly baseHash: string;
      readonly identity: FileIdentity | null;
    }
  | { readonly kind: "exists" }
  | { readonly kind: "invalid-target"; readonly status: 403 | 413 | 500; readonly message: string };

/** Fd-bound exclusive file or directory creation (`O_CREAT | O_EXCL | O_NOFOLLOW` / `mkdirAt`) from `realRoot`. */
export function createProjectEntryAtomic(
  realRoot: string,
  canonicalRelPath: string,
  entryKind: "file" | "dir",
  content: string,
  hashText: (value: string) => string,
  maxBytes: number = MAX_CODE_FILE_BYTES,
): AtomicProjectCreateOutcome {
  if (entryKind === "file" && Buffer.byteLength(content, "utf8") > maxBytes) {
    return { kind: "invalid-target", status: 413, message: `File exceeds ${maxBytes} bytes limit` };
  }
  if (!isPosixPlatform) {
    const absPath = resolve(realRoot, canonicalRelPath);
    if (existsSync(absPath)) return { kind: "exists" };
    if (entryKind === "dir") {
      mkdirSync(absPath, { recursive: true });
      return { kind: "created", baseHash: "", identity: null };
    }
    mkdirSync(dirname(absPath), { recursive: true });
    const fd = openSync(
      absPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o644,
    );
    try {
      writeAllFd(fd, Buffer.from(content, "utf8"));
      fsyncSync(fd);
      const st = fstatSync(fd, { bigint: true });
      return {
        kind: "created",
        baseHash: hashText(content),
        identity: { dev: st.dev, ino: st.ino },
      };
    } finally {
      closeSync(fd);
    }
  }

  const segments = canonicalRelPath.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return { kind: "invalid-target", status: 403, message: "Invalid relative path segments" };
  }
  const leaf = segments.at(-1)!;
  const ops = getPosixOps();
  let rootFd = -1;
  let parentFd = -1;
  try {
    try {
      rootFd = openSync(realRoot, POSIX_DIR_FLAGS);
    } catch (cause) {
      return {
        kind: "invalid-target",
        status: 403,
        message: `Cannot open project root: ${String(cause)}`,
      };
    }
    let curFd = rootFd;
    for (let i = 0; i < segments.length - 1; i++) {
      const seg = segments[i]!;
      let [nextFd, nextErr] = ops.openAt(curFd, seg, POSIX_DIR_FLAGS, 0);
      if (nextFd < 0 && nextErr === osConstants.errno.ENOENT) {
        const mk = ops.mkdirAt(curFd, seg, 0o755);
        if (mk !== 0 && mk !== osConstants.errno.EEXIST) {
          return {
            kind: "invalid-target",
            status: 403,
            message: `Cannot create parent directory "${seg}" (errno ${mk})`,
          };
        }
        [nextFd, nextErr] = ops.openAt(curFd, seg, POSIX_DIR_FLAGS, 0);
      }
      if (nextFd < 0) {
        return {
          kind: "invalid-target",
          status: 403,
          message: `Parent path segment "${seg}" is a symbolic link or non-directory`,
        };
      }
      if (curFd !== rootFd) closeSync(curFd);
      curFd = nextFd;
    }
    parentFd = curFd;

    if (entryKind === "dir") {
      const mk = ops.mkdirAt(parentFd, leaf, 0o755);
      if (mk === osConstants.errno.EEXIST) return { kind: "exists" };
      if (mk !== 0) {
        return {
          kind: "invalid-target",
          status: 403,
          message: `Cannot create directory "${canonicalRelPath}" (errno ${mk})`,
        };
      }
      return { kind: "created", baseHash: "", identity: null };
    }

    const createFlags =
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      POSIX_O_NOFOLLOW |
      POSIX_O_CLOEXEC;
    const [fd, err] = ops.openAt(parentFd, leaf, createFlags, 0o644);
    if (fd < 0) {
      if (err === osConstants.errno.EEXIST) return { kind: "exists" };
      if (err === osConstants.errno.ELOOP) {
        return {
          kind: "invalid-target",
          status: 403,
          message: `Target "${canonicalRelPath}" is a symbolic link`,
        };
      }
      return {
        kind: "invalid-target",
        status: 403,
        message: `Cannot create file "${canonicalRelPath}" (errno ${err})`,
      };
    }
    try {
      writeAllFd(fd, Buffer.from(content, "utf8"));
      fsyncSync(fd);
      const st = fstatSync(fd, { bigint: true });
      return {
        kind: "created",
        baseHash: hashText(content),
        identity: { dev: st.dev, ino: st.ino },
      };
    } finally {
      closeSync(fd);
    }
  } finally {
    if (parentFd >= 0 && parentFd !== rootFd) {
      try {
        closeSync(parentFd);
      } catch {
        // Ignore cleanup error.
      }
    }
    if (rootFd >= 0) {
      try {
        closeSync(rootFd);
      } catch {
        // Ignore cleanup error.
      }
    }
  }
}

/**
 * Resolves a read-only `engine/...` path and verifies canonical containment inside `engineRoot`
 * (and regular-file status when it exists on disk).
 */
export function resolveEngineReadPath(
  engineRoot: string,
  rawPath: string,
): Result.Result<string, PathPolicyError> {
  if (!rawPath.startsWith("engine/") || rawPath.length > 1024) {
    return failPolicy(rawPath, "read", "invalid-path", "engine path must start with engine/");
  }
  if (/[\\\0:]/.test(rawPath) || rawPath.endsWith("/")) {
    return failPolicy(rawPath, "read", "invalid-path", "path contains forbidden characters");
  }
  const rel = rawPath.slice("engine/".length);
  const segs = rel.split("/");
  for (const seg of segs) {
    if (seg === "" || seg === ".") {
      return failPolicy(rawPath, "read", "invalid-path", "path contains empty or dot segment");
    }
    if (seg === "..") {
      return failPolicy(rawPath, "read", "outside-root", "path traversal (..) is forbidden");
    }
    const low = seg.toLowerCase();
    if (low === ".git" || low === "node_modules") {
      return failPolicy(rawPath, "read", "reserved-path", `access to "${low}" is forbidden`);
    }
  }
  let realEngine: string;
  try {
    realEngine = realpathSync(resolve(engineRoot));
  } catch (cause) {
    return failPolicy(
      rawPath,
      "read",
      "outside-root",
      `engine root cannot be resolved: ${String(cause)}`,
    );
  }
  const candidate = resolve(realEngine, rel.normalize("NFC"));
  if (insideRealRoot(realEngine, candidate) === null) {
    return failPolicy(rawPath, "read", "outside-root", "engine path escapes engine root");
  }
  if (!existsSync(candidate)) {
    return Result.succeed(candidate);
  }
  let realTarget: string;
  try {
    realTarget = realpathSync(candidate);
  } catch {
    return failPolicy(rawPath, "read", "symlink-escape", "cannot resolve engine file");
  }
  if (insideRealRoot(realEngine, realTarget) === null) {
    return failPolicy(rawPath, "read", "symlink-escape", "symbolic link escapes engine root");
  }
  let st;
  try {
    st = statSync(realTarget, { bigint: true, throwIfNoEntry: false });
  } catch {
    return failPolicy(rawPath, "read", "reserved-path", "engine path cannot be inspected");
  }
  if (st !== undefined && !st.isFile() && !st.isDirectory()) {
    return failPolicy(
      rawPath,
      "read",
      "irregular-file",
      "special filesystem node (FIFO, socket, or device) is forbidden",
    );
  }
  return Result.succeed(realTarget);
}
