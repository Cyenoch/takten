import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  type Dirent,
} from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { installedInputHashes, projectInputRevision } from "@takten/build";
import { CommandError, folderOf } from "@takten/commands";
import {
  deleteProjectRegularFileAtomicAsync,
  exchangeFile,
  FileChangedError,
  hasUtf8Bom,
  MAX_CODE_FILE_BYTES,
  readRegularFileWithMeta,
  renameAtomic,
  sha256Hex,
  spellingOnDisk,
  writeProjectRegularFileAtomicAsync,
  type FileIdentity,
  type RegularFileReadMeta,
  type Replaced,
} from "@takten/tools-host";
import { Result } from "effect";

export class OutsideProjectError extends Error {
  constructor(readonly path: string) {
    super(`"${path}" is outside the project`);
    this.name = "OutsideProjectError";
  }
}

/** There is something, but nobody can say what is in it. */
export class UnreadableError extends Error {
  constructor(
    file: string,
    readonly reason: string,
  ) {
    super(`${file} ${reason}`);
    this.name = "UnreadableError";
  }
}

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;
/** Also if what should be its folder is a file. */
const isMissing = (error: unknown) => ["ENOENT", "ENOTDIR"].includes(codeOf(error) ?? "");

const isForbidden = (error: unknown) => ["EACCES", "EPERM"].includes(codeOf(error) ?? "");

/** What can be wrong with one file alone. */
const UNREADABLE: Readonly<Record<string, string>> = {
  EISDIR: "is a folder",
  EACCES: "may not be read",
  EPERM: "may not be read",
  ELOOP: "is a link to itself",
};

/** Throws for a path that leaves the project by its spelling alone; links are checked when it is used. */
export function assertProjectPath(path: string): void {
  const parts = path.split("/");
  if (
    path === "" ||
    isAbsolute(path) ||
    /[\\\0]|^[A-Za-z]:/.test(path) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new OutsideProjectError(path);
  }
}

/** Without the mark that some programs put at the start. */
const textOf = (bytes: Uint8Array | null) => bytes && new TextDecoder().decode(bytes);

const taken = (file: string) =>
  new CommandError({
    code: "TARGET_EXISTS",
    message: `there already is ${file}`,
    issues: [{ file, path: "", message: "exists already" }],
  });

export const refused = (file: string, message: string) =>
  new CommandError({
    code: "NOT_ALLOWED",
    message: `${file} ${message}`,
    issues: [{ file, path: "", message }],
  });

const swapCase = (name: string) =>
  name.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()));

/** Whether the disk of this folder takes upper and lower case for the same. It is asked about a name that is in there. */
function ignoresCase(folder: string): boolean {
  const names = readdirSync(folder);
  let name = names.find((each) => swapCase(each) !== each && !names.includes(swapCase(each)));
  if (name === undefined) {
    name = ".takten";
    mkdirSync(join(folder, name), { recursive: true });
  }
  return lstatSync(join(folder, swapCase(name)), { throwIfNoEntry: false }) !== undefined;
}

const isSkipped = (folder: string) => /^(?:\..*|node_modules|dist)$/.test(folder);

/** Replace only the writes of the current save when checking its original revision. */
export interface StagedVersion {
  readonly before: string | null;
  readonly after: string | null;
}

/** Keep selected inputs from the same reads that determine the project revision. */
export type BinaryInput = { bytes: Uint8Array; digest: string };
export type BinarySelection = Map<string, BinaryInput | undefined>;

export interface DocumentRead {
  readonly text: string | null;
  readonly identity: FileIdentity | null;
  readonly version?: RegularFileReadMeta["version"];
  readonly rawSha256?: string;
}

/** The files of one project, by path relative to its root with forward slashes. Nothing outside is reachable. */
export class ProjectFiles {
  private constructor(
    readonly root: string,
    private readonly ignoresCase: boolean,
  ) {}

  static async open(root: string): Promise<ProjectFiles> {
    const real = await realpath(root);
    return new ProjectFiles(real, ignoresCase(real));
  }

  /** A disk revision covers spelling, membership and bytes, including code and assets. */
  revision(
    accepted?: ReadonlyMap<string, string | null>,
    staged?: ReadonlyMap<string, StagedVersion>,
    selected?: BinarySelection,
  ): string {
    const { files, closed } = this.scan();
    if (closed.length) throw refused(closed[0]!, "may not be read");
    const remaining = new Map(accepted);
    const inputs = new Map<string, string>();
    for (const file of files) {
      const read = readRegularFileWithMeta(join(this.root, file), Number.MAX_SAFE_INTEGER, file, {
        boundaryRoot: this.root,
      });
      if (Result.isFailure(read)) throw refused(file, read.failure.detail);
      const { bytes } = read.success;
      if (!staged?.has(file) && remaining.has(file) && remaining.get(file) !== textOf(bytes)) {
        throw new FileChangedError(file);
      }
      remaining.delete(file);
      const digest = sha256Hex(bytes);
      inputs.set(file, digest);
      if (selected?.has(file)) selected.set(file, { bytes, digest });
    }
    for (const [file, { before, after }] of staged ?? []) {
      if ((inputs.get(file) ?? null) !== after) throw new FileChangedError(file);
      remaining.delete(file);
      if (before === null) inputs.delete(file);
      else inputs.set(file, before);
    }
    for (const [file, text] of remaining) {
      if (text !== null) throw new FileChangedError(file);
    }
    return projectInputRevision(this.root, inputs, installedInputHashes(this.root));
  }

  /** The same text for every way to write one path on this disk: in other case if it ignores that, and for both kinds of `é`. */
  readonly sameName = (path: string): string => {
    const composed = path.normalize("NFC");
    return this.ignoresCase ? composed.toLowerCase() : composed;
  };

  /** Sorted project inputs. Skip links, dot folders, node_modules, dist and the root releases folder. */
  list(suffixes?: readonly string[]): string[] {
    return this.scan(suffixes).files;
  }

  /** `closed` are the folders that may not be read, with a slash at the end. */
  scan(suffixes: readonly string[] = [""]): { files: string[]; closed: string[] } {
    const found: string[] = [];
    const closed: string[] = [];
    const visit = (folder: string) => {
      for (const entry of this.entriesOf(folder, closed)) {
        const path = folder + entry.name;
        if (entry.isDirectory() && path !== "releases" && !isSkipped(entry.name)) visit(`${path}/`);
        else if (entry.isFile() && suffixes.some((end) => path.endsWith(end))) found.push(path);
      }
    };
    visit("");
    return { files: found.sort(), closed: closed.sort() };
  }

  private entriesOf(folder: string, closed: string[]): Dirent[] {
    try {
      return readdirSync(join(this.root, folder), { withFileTypes: true });
    } catch (error) {
      // Without the project itself there is nothing to go on with.
      if (folder === "") throw error;
      if (isForbidden(error)) closed.push(folder);
      // It went after its own folder was read.
      else if (!isMissing(error)) throw error;
      return [];
    }
  }

  /**
   * What is on disk right now; null if there is no such file. Nobody can edit between this and what is done with it. Throws an
   * `UnreadableError` for a folder, a link to outside and a file without permission.
   */
  read(path: string): string | null {
    return textOf(this.bytes(path));
  }

  /** `read` for one who only compares the text with what they know of the file, and takes nothing over. */
  look(path: string): string | null {
    return textOf(this.bytes(path));
  }

  /**
   * Returns raw-byte BOM metadata and raw-byte SHA-256 digest (including any leading `0xEF 0xBB 0xBF`)
   * of `path` on disk, or `null` when absent.
   */
  rawMetaOf(path: string): { readonly hasBom: boolean; readonly rawSha256: string } | null {
    const b = this.bytes(path);
    if (b === null) return null;
    return { hasBom: hasUtf8Bom(b), rawSha256: sha256Hex(b) };
  }

  /**
   * Reads `path` once as raw bytes and derives both BOM-stripped UTF-8 text and raw-byte SHA-256
   * digest (including any UTF-8 BOM) from the same snapshot, avoiding TOCTOU between text and hash.
   */
  readRawSnapshot(path: string): { readonly text: string; readonly rawSha256: string } | null {
    const b = this.bytes(path);
    if (b === null) return null;
    return { text: new TextDecoder().decode(b), rawSha256: sha256Hex(b) };
  }

  /**
   * Returns the physical `(dev, ino)` identity of `path` on disk when it exists as a regular file
   * at this exact case spelling, or `null` otherwise (never throws on missing/unreadable files).
   */
  identityOf(path: string): FileIdentity | null {
    try {
      const located = this.locate(path);
      if (this.spelledAs(path, located) !== path) return null;
      const st = lstatSync(located, { bigint: true, throwIfNoEntry: false });
      if (!st || st.isSymbolicLink() || !st.isFile()) return null;
      return { dev: st.dev, ino: st.ino };
    } catch {
      return null;
    }
  }

  /**
   * Reads `path` via root-pinned `O_NOFOLLOW` descriptor and returns both its decoded text and
   * physical `(dev, ino)` identity (`null` when missing or spelled in different case on disk).
   */
  readWithIdentity(path: string, previous?: DocumentRead): DocumentRead {
    try {
      const located = this.locate(path);
      if (this.spelledAs(path, located) !== path) {
        return { text: null, identity: null };
      }
      const res = readRegularFileWithMeta(
        join(this.root, path),
        MAX_CODE_FILE_BYTES * 16,
        path,
        {
          boundaryRoot: this.root,
        },
        previous?.version,
      );
      if (Result.isFailure(res)) {
        if (res.failure.reason === "not-found") return { text: null, identity: null };
        if (res.failure.reason === "symlink-forbidden") {
          throw new UnreadableError(path, "is a link to outside");
        }
        if (res.failure.reason === "not-a-file") {
          const st = lstatSync(located, { throwIfNoEntry: false });
          if (st?.isDirectory()) throw new UnreadableError(path, "is a folder");
          throw new UnreadableError(path, "may not be read");
        }
        throw new UnreadableError(path, "may not be read");
      }
      if (res.success === null) return previous!;
      return {
        text: textOf(res.success.bytes),
        identity: res.success.identity,
        version: res.success.version,
        rawSha256: sha256Hex(res.success.bytes),
      };
    } catch (error) {
      if (error instanceof UnreadableError) throw error;
      if (isMissing(error)) return { text: null, identity: null };
      const isOutside = error instanceof OutsideProjectError;
      const reason = isOutside ? "is a link to outside" : UNREADABLE[codeOf(error) ?? ""];
      if (reason === undefined) throw error;
      throw new UnreadableError(path, reason);
    }
  }

  /**
   * Replaces the file in one go via root-pinned `dirfd` + `O_NOFOLLOW` + full-chain `(dev, ino)`
   * atomic swap, or deletes it if `text` is `null`. Throws `FileChangedError` if it no longer has `expected`.
   */
  async write(
    path: string,
    text: string | null,
    expected: string | null,
    options?: {
      readonly beforeSwap?: () => Promise<void> | void;
    },
  ): Promise<void> {
    assertProjectPath(path);
    this.locate(".takten");
    const there = this.bytes(path);
    if (textOf(there) !== expected) throw new FileChangedError(path);

    if (text === null) {
      if (there === null) {
        if (options?.beforeSwap) await options.beforeSwap();
        if (this.bytes(path) !== null) throw new FileChangedError(path);
        return;
      }
      await deleteProjectRegularFileAtomicAsync(
        this.root,
        path,
        there,
        options?.beforeSwap ? { beforeSwap: options.beforeSwap } : undefined,
      );
      return;
    }

    const spelled = this.spelling(path);
    if (spelled !== path) throw new Error(`on disk ${path} is ${spelled}`);

    const preserveBom = there !== null && hasUtf8Bom(there);
    const outcome = await writeProjectRegularFileAtomicAsync(this.root, path, text, {
      expectedBytes: there,
      preserveBom,
      maxBytes: MAX_CODE_FILE_BYTES * 16,
      requireWritable: true,
      ...(options?.beforeSwap ? { beforeSwap: options.beforeSwap } : {}),
    });
    if (outcome.kind === "conflict") {
      throw new FileChangedError(path);
    }
    if (outcome.kind === "invalid-target") {
      if (outcome.reason === "symlink") {
        throw new OutsideProjectError(path);
      }
      throw new Error(outcome.message);
    }
  }

  /** `write` for a file that is there, whose old one can be put back until it is discarded. */
  async exchange(path: string, text: string, expected: string): Promise<Replaced> {
    const there = this.bytes(path);
    if (!there || textOf(there) !== expected) throw new FileChangedError(path);
    return exchangeFile(this.locate(path), text, {
      expected: there,
      partsIn: this.locate(".takten"),
    });
  }

  digest(path: string, draft?: string): string | null {
    assertProjectPath(path);
    const bytes =
      draft ?? this.bytes(path, /\.glb$/i.test(path) ? Number.MAX_SAFE_INTEGER : undefined);
    return bytes === null ? null : sha256Hex(bytes);
  }

  /** Another text for each content; null if there is no such file, also if there is a folder. */
  version(path: string): string | null {
    try {
      if (!statSync(this.locate(path), { throwIfNoEntry: false })?.isFile()) return null;
      const bytes = this.bytes(path);
      return bytes && Bun.hash(bytes).toString(36);
    } catch (error) {
      if (isForbidden(error)) throw refused(path, "may not be read");
      if (error instanceof UnreadableError) throw refused(path, error.reason);
      throw error;
    }
  }

  /** In bytes; null if there is no such file, also if there is a folder. */
  size(path: string): number | null {
    const stats = statSync(this.locate(path), { throwIfNoEntry: false });
    return stats?.isFile() ? stats.size : null;
  }

  private bytes(path: string, maxBytes = MAX_CODE_FILE_BYTES * 16): Uint8Array | null {
    try {
      const file = this.locate(path);
      if (this.spelledAs(path, file) !== path) return null;
      const readRes = readRegularFileWithMeta(file, maxBytes, path, {
        boundaryRoot: this.root,
      });
      if (Result.isSuccess(readRes)) {
        return readRes.success.bytes;
      }
      if (readRes.failure.reason === "not-found") return null;
      if (readRes.failure.reason === "symlink-forbidden") {
        throw new UnreadableError(path, "is a link to outside");
      }
      const st = lstatSync(file, { throwIfNoEntry: false });
      throw new UnreadableError(path, st?.isDirectory() ? "is a folder" : "may not be read");
    } catch (error) {
      if (error instanceof UnreadableError) throw error;
      if (isMissing(error)) return null;
      const isOutside = error instanceof OutsideProjectError;
      const reason = isOutside ? "is a link to outside" : UNREADABLE[codeOf(error) ?? ""];
      if (reason === undefined) throw error;
      throw new UnreadableError(path, reason);
    }
  }

  /** Throws `NOT_ALLOWED` if `path` (or its parent folder) cannot be written on disk. */
  assertWritable(path: string, reportPath = path): void {
    let located: string;
    try {
      located = this.locate(path);
    } catch (error) {
      if (error instanceof OutsideProjectError) throw refused(reportPath, "is a link to outside");
      const reason = UNREADABLE[codeOf(error) ?? ""];
      if (reason !== undefined) throw refused(reportPath, reason);
      throw error;
    }
    if (!lstatSync(located, { throwIfNoEntry: false })) return;
    if (!statSync(located, { throwIfNoEntry: false })?.isFile()) {
      throw refused(reportPath, "is not a writable file");
    }
    try {
      accessSync(located, constants.W_OK);
      accessSync(dirname(located), constants.W_OK);
    } catch {
      throw refused(reportPath, "is read-only");
    }
  }

  /** Throws `NOT_ALLOWED` (or `TARGET_EXISTS` if a file blocks a folder) if source or target parent folders cannot be written. */
  assertMoveFoldersWritable(from: string, to: string): void {
    this.assertFolderWritable(folderOf(from), from);
    if (from !== to && this.sameName(from) === this.sameName(to)) {
      const [old, wanted] = [from.split("/"), to.split("/")];
      for (let depth = 1; depth < old.length; depth++) {
        if (old[depth - 1] === wanted[depth - 1]) continue;
        const at = [...wanted.slice(0, depth - 1), old[depth - 1]].join("/");
        this.assertFolderWritable(folderOf(at), at);
      }
    }
    this.assertFolderWritable(folderOf(to), to);
  }

  private assertFolderWritable(folder: string, reportPath: string): void {
    const parts = folder === "" ? [] : folder.split("/");
    let deepestExisting = this.root;
    let deepestReport = reportPath;
    for (let i = 0; i < parts.length; i++) {
      const prefix = parts.slice(0, i + 1).join("/");
      let located: string;
      try {
        located = this.locate(prefix);
      } catch (error) {
        if (error instanceof OutsideProjectError) throw refused(prefix, "is a link to outside");
        const reason = UNREADABLE[codeOf(error) ?? ""];
        if (reason !== undefined) throw refused(prefix, reason);
        throw error;
      }
      const entryLocated = this.entry(prefix);
      const st = statSync(entryLocated, { throwIfNoEntry: false });
      if (!st) {
        try {
          accessSync(deepestExisting, constants.W_OK);
        } catch {
          throw refused(deepestReport, "is read-only");
        }
        return;
      }
      if (!st.isDirectory()) throw taken(prefix);
      deepestExisting = located;
      deepestReport = prefix;
    }
    try {
      accessSync(deepestExisting, constants.W_OK);
    } catch {
      throw refused(deepestReport, "is read-only");
    }
  }

  /** Throws `TARGET_EXISTS` instead of replacing something, also an empty folder. */
  rename(from: string, to: string): void {
    const [old, next] = [this.entry(from), this.entry(to)];
    const result = renameAtomic(old, next, "new");
    if (result.status === "done") return;
    if (result.status === "exists") throw taken(to);
    if (result.status === "refused") {
      throw new Error(`cannot rename ${from} to ${to} (errno ${result.errno})`);
    }
    // Check-then-rename fallback ONLY when atomic rename is unsupported (e.g. Windows, exFAT).
    if (this.isOther(from, to)) throw taken(to);
    renameSync(old, next);
  }

  /** Whether there is something at `to` that is not `from` itself in another spelling. */
  isOther(from: string, to: string): boolean {
    try {
      lstatSync(this.entry(to));
    } catch (error) {
      if (isMissing(error)) return false;
      if (!isForbidden(error)) throw error;
      throw refused(to, "may not be read");
    }
    return spellingOnDisk(this.root, from) !== spellingOnDisk(this.root, to);
  }

  /** Throws `TARGET_EXISTS` with the file that is in the way. */
  createFolder(path: string): void {
    try {
      mkdirSync(this.locate(path), { recursive: true });
    } catch (error) {
      const parts = path.split("/");
      const file = parts
        .map((_, i) => parts.slice(0, i + 1).join("/"))
        .find((at) => statSync(this.entry(at), { throwIfNoEntry: false })?.isDirectory() === false);
      if (file === undefined) throw error;
      throw taken(file);
    }
  }

  /** Does nothing if it is not empty or not a folder. One that may not be removed stays: the files that were in it have moved. */
  removeEmptyFolder(path: string): void {
    try {
      rmdirSync(this.entry(path));
    } catch (error) {
      const isLeft = ["ENOTEMPTY", "EEXIST", "EBUSY"].includes(codeOf(error) ?? "");
      if (!isLeft && !isMissing(error) && !isForbidden(error)) throw error;
    }
  }

  /**
   * The path as the disk writes the part of it that is there. Where upper and lower case are the same, every file has only one
   * path here: under any other there is nothing.
   */
  spelling(path: string): string {
    try {
      return this.spelledAs(path, this.locate(path));
    } catch (error) {
      const reason = UNREADABLE[codeOf(error) ?? ""];
      throw reason === undefined ? error : refused(path, reason);
    }
  }

  private spelledAs(path: string, located: string): string {
    const real = relative(this.root, located).replaceAll("\\", "/");
    // Otherwise there is a link on the way.
    return this.sameName(real) === this.sameName(path) ? real : path;
  }

  /** Whether changes there can be about files in it. Of what is in a closed folder nobody can say. */
  isFolder(path: string): boolean {
    try {
      return statSync(this.locate(path), { throwIfNoEntry: false })?.isDirectory() ?? false;
    } catch (error) {
      if (isForbidden(error)) return true;
      if (error instanceof OutsideProjectError || codeOf(error) === "ELOOP") return false;
      throw error;
    }
  }

  /** The absolute path with links resolved, of a file that may not exist yet. Throws if it is outside. */
  locate(path: string): string {
    assertProjectPath(path);
    const missing: string[] = [];
    let at = join(this.root, path);
    for (;;) {
      try {
        const real = realpathSync(at);
        const inside = relative(this.root, real);
        if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
          throw new OutsideProjectError(path);
        }
        // On Linux realpathSync succeeds on a mode-000 directory; match Darwin's EACCES for unreadable directories.
        if (statSync(real, { throwIfNoEntry: false })?.isDirectory()) {
          accessSync(real, constants.R_OK | constants.X_OK);
        }
        return join(real, ...missing);
      } catch (error) {
        if (!isMissing(error)) throw error;
        missing.unshift(basename(at));
        at = dirname(at);
      }
    }
  }

  /** The entry of its folder itself, in this spelling, and not what a link points to. */
  private entry(path: string): string {
    assertProjectPath(path);
    const folder = dirname(path);
    return join(folder === "." ? this.root : this.locate(folder), basename(path));
  }
}
