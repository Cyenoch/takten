import { CString, dlopen, read, toArrayBuffer } from "bun:ffi";
import {
  closeSync,
  constants as fsConstants,
  cpSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

import { Effect, Schema, Scope } from "effect";

import { acquireLeaseAtScoped, acquireLeaseScoped, LeaseError } from "./lease";
import {
  AT_FDCWD,
  renameAtomic,
  renameAtomicAt,
  type RenameMode,
  type RenameResult,
} from "./renames";

/*
 * The open directories that `publish.ts` works in. Every path is opened from a trusted root without following links:
 * directory descriptors on macOS and Linux, handles that forbid a rename on Windows. All work below happens relative to
 * them, so nobody who replaces a parent directory with a link can lead a publisher elsewhere.
 */

export class PublishPathError extends Schema.TaggedError<PublishPathError>()("PublishPathError", {
  path: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `refusing output path ${this.path}: ${this.problem}`;
  }
}

type EntryKind = "missing" | "symlink" | "dir" | "file" | "other";

/** An open directory: a descriptor on POSIX, a pinned handle on Windows. Sync methods throw with the full path. */
export interface Dir {
  readonly path: string;
  kind(name: string): EntryKind;
  list(): readonly string[];
  /** Opens a child directory that is not a link, creating it with `create`; `undefined` when it is missing. */
  open(
    name: string,
    create: boolean,
  ): Effect.Effect<Dir | undefined, PublishPathError, Scope.Scope>;
  /** Reads a regular file, never through a link. */
  read(name: string): Buffer;
  /** Creates or truncates a regular file and flushes it to disk. */
  write(name: string, content: string | Uint8Array): void;
  /** Removes a file or a whole tree without following links; a missing entry is fine. */
  remove(name: string): void;
  /** Removes a file or a link, and fails on a directory; a missing entry is fine. */
  removeFile(name: string): void;
  rename(from: string, to: Dir, toName: string, mode: RenameMode): RenameResult;
  /** Moves `source` in as `name`, or copies it when it is on another volume or `move` is false. */
  take(source: string, name: string, move: boolean): Effect.Effect<void, unknown>;
  /** Puts `staging/next` in the place of `leaf`. If `leaf` exists, its previous content ends up in `staging`. */
  install(staging: Dir, leaf: string, exists: boolean): void;
  lock(name: string, timeoutMs: number | undefined): Effect.Effect<void, LeaseError, Scope.Scope>;
}

/** The new version inside the staging directory of `publishOutput`. */
export const NEXT = "next";

/** Keeps the original error: `Effect.try` without `catch` wraps it in one whose text says nothing about it. */
export const attempt = <A>(run: () => A): Effect.Effect<A, unknown> =>
  Effect.try({ try: run, catch: (cause) => cause });

/** Whether `name` is the name of one entry of a directory, and not a path. */
export const isSingleSegment = (name: string): boolean =>
  name.length > 0 &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\\") &&
  !name.includes("\0");

const renameFailure = (result: RenameResult): string =>
  result.status === "refused"
    ? `errno ${result.errno}`
    : result.status === "exists"
      ? "the target already exists"
      : result.status === "unsupported"
        ? result.reason
        : "done";

export const mustRename = (result: RenameResult, what: string): void => {
  if (result.status !== "done") throw new Error(`${what} failed (${renameFailure(result)})`);
};

/** For directories that must exist: opened with `create`, or just seen by this publisher under its lease. */
export const present = <A>(
  value: A | undefined,
  path: string,
): Effect.Effect<A, PublishPathError> =>
  value === undefined
    ? Effect.fail(new PublishPathError({ path, problem: "directory vanished while publishing" }))
    : Effect.succeed(value);

// --- POSIX -----------------------------------------------------------------

const { EEXIST, EISDIR, ELOOP, ENOENT, ENOTDIR, EPERM, EXDEV } = osConstants.errno;
const O_CLOEXEC =
  process.platform === "darwin" ? 0x01000000 : process.platform === "linux" ? 0x80000 : 0;
const AT_REMOVEDIR =
  process.platform === "darwin" ? 0x0080 : process.platform === "linux" ? 0x0200 : 0;
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;
const DIR_FLAGS = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC;
const COPY_CHUNK_BYTES = 256 * 1024;

const cstr = (text: string): Uint8Array => new TextEncoder().encode(`${text}\0`);

export interface PosixOps {
  readonly openAt: (dirFd: number, name: string, flags: number, mode: number) => [number, number];
  readonly mkdirAt: (dirFd: number, name: string, mode: number) => number;
  readonly unlinkAt: (dirFd: number, name: string, flags: number) => number;
  readonly symlinkAt: (target: string, dirFd: number, name: string) => number;
  /** Names in the directory, without `.` and `..`. */
  readonly listDir: (dirFd: number, path: string) => string[];
}

let posixOps: PosixOps | undefined;

interface RawPosix {
  readonly openat: (dirFd: number, name: Uint8Array, flags: number, mode: number) => number;
  readonly mkdirat: (dirFd: number, name: Uint8Array, mode: number) => number;
  readonly unlinkat: (dirFd: number, name: Uint8Array, flags: number) => number;
  readonly symlinkat: (target: Uint8Array, dirFd: number, name: Uint8Array) => number;
  readonly errno: () => number;
}

const errnoAt = (location: () => unknown) => (): number => {
  const ptr = location();
  return typeof ptr === "number" && ptr !== 0 ? read.i32(ptr, 0) : -1;
};

/**
 * Only portable symbols are bound. On Linux `libc.so.6` also names musl, whose dynamic linker maps every `libc.*`
 * request to itself, and a directory descriptor is listed through `/proc/self/fd`, which reopens the same inode.
 */
export function getPosixOps(): PosixOps {
  if (posixOps) return posixOps;
  const args = {
    mkdirat: { args: ["i32", "ptr", "u32"], returns: "i32" },
    unlinkat: { args: ["i32", "ptr", "i32"], returns: "i32" },
    symlinkat: { args: ["ptr", "i32", "ptr"], returns: "i32" },
  } as const;
  const openArgs = { args: ["i32", "ptr", "i32", "u32"], returns: "i32" } as const;
  if (process.platform === "darwin") {
    // `__openat` is the non-variadic wrapper; variadic `openat` passes `mode` on the stack on arm64.
    const { symbols } = dlopen("libSystem.B.dylib", {
      ...args,
      __openat: openArgs,
      __error: { args: [], returns: "ptr" },
    });
    const raw: RawPosix = { ...symbols, openat: symbols.__openat, errno: errnoAt(symbols.__error) };
    posixOps = makePosixOps(raw, darwinListDir(raw));
  } else if (process.platform === "linux") {
    const { symbols } = dlopen("libc.so.6", {
      ...args,
      openat: openArgs,
      __errno_location: { args: [], returns: "ptr" },
    });
    posixOps = makePosixOps(
      { ...symbols, errno: errnoAt(symbols.__errno_location) },
      (dirFd, path) => {
        try {
          return readdirSync(`/proc/self/fd/${dirFd}`);
        } catch (cause) {
          throw new Error(`cannot list ${path}: ${String(cause)}`);
        }
      },
    );
  } else {
    throw new Error(`POSIX directory descriptors are unavailable on ${process.platform}`);
  }
  return posixOps;
}

const makePosixOps = (raw: RawPosix, listDir: PosixOps["listDir"]): PosixOps => {
  const ok = (rc: number): number => (rc === 0 ? 0 : raw.errno());
  return {
    openAt: (dirFd, name, flags, mode) => {
      const fd = raw.openat(dirFd, cstr(name), flags, mode);
      return fd >= 0 ? [fd, 0] : [-1, raw.errno()];
    },
    mkdirAt: (dirFd, name, mode) => ok(raw.mkdirat(dirFd, cstr(name), mode)),
    unlinkAt: (dirFd, name, flags) => ok(raw.unlinkat(dirFd, cstr(name), flags)),
    symlinkAt: (target, dirFd, name) => ok(raw.symlinkat(cstr(target), dirFd, cstr(name))),
    listDir,
  };
};

/** `fdopendir` takes over the descriptor, so it gets a fresh one with its own offset. */
function darwinListDir(raw: RawPosix): PosixOps["listDir"] {
  const dirent = { args: ["ptr"], returns: "ptr" } as const;
  const opendir = { args: ["i32"], returns: "ptr" } as const;
  const lib =
    process.arch === "x64"
      ? (() => {
          const { symbols } = dlopen("libSystem.B.dylib", {
            fdopendir$INODE64: opendir,
            readdir$INODE64: dirent,
            closedir: { args: ["ptr"], returns: "i32" },
            __error: { args: [], returns: "ptr" },
          });
          return {
            ...symbols,
            fdopendir: symbols.fdopendir$INODE64,
            readdir: symbols.readdir$INODE64,
          };
        })()
      : dlopen("libSystem.B.dylib", {
          fdopendir: opendir,
          readdir: dirent,
          closedir: { args: ["ptr"], returns: "i32" },
          __error: { args: [], returns: "ptr" },
        }).symbols;
  const clearErrno = () => {
    const ptr = lib.__error();
    if (ptr) new Int32Array(toArrayBuffer(ptr, 0, 4))[0] = 0;
  };
  return (dirFd, path) => {
    const flags = fsConstants.O_RDONLY | fsConstants.O_DIRECTORY | O_CLOEXEC;
    const fd = raw.openat(dirFd, cstr("."), flags, 0);
    if (fd < 0) throw new Error(`cannot list ${path} (errno ${raw.errno()})`);
    const dir = lib.fdopendir(fd);
    if (!dir) {
      const code = raw.errno();
      closeSync(fd);
      throw new Error(`cannot list ${path} (errno ${code})`);
    }
    const names: string[] = [];
    try {
      while (true) {
        clearErrno();
        const entry = lib.readdir(dir);
        if (!entry) {
          const code = raw.errno();
          if (code !== 0) throw new Error(`cannot list ${path} (errno ${code})`);
          return names;
        }
        // struct dirent with 64-bit inodes: d_namlen at 18, d_name at 21.
        const name = new CString(entry, 21, read.u16(entry, 18)).toString();
        if (name !== "." && name !== "..") names.push(name);
      }
    } finally {
      lib.closedir(dir);
    }
  };
}

const closeFd = (fd: number) => Effect.sync(() => closeSync(fd));

class PosixDir implements Dir {
  constructor(
    readonly ops: PosixOps,
    readonly fd: number,
    readonly path: string,
  ) {}

  kind(name: string): EntryKind {
    const flags = fsConstants.O_RDONLY | O_NOFOLLOW | fsConstants.O_NONBLOCK | O_CLOEXEC;
    const [fd, code] = this.ops.openAt(this.fd, name, flags, 0);
    if (fd < 0) {
      if (code === ENOENT) return "missing";
      if (code === ELOOP) return "symlink";
      throw new Error(`cannot inspect ${join(this.path, name)} (errno ${code})`);
    }
    try {
      const info = fstatSync(fd);
      return info.isDirectory() ? "dir" : info.isFile() ? "file" : "other";
    } finally {
      closeSync(fd);
    }
  }

  list(): readonly string[] {
    return this.ops.listDir(this.fd, this.path);
  }

  open(
    name: string,
    create: boolean,
  ): Effect.Effect<PosixDir | undefined, PublishPathError, Scope.Scope> {
    const path = join(this.path, name);
    return Effect.acquireRelease(
      Effect.suspend(() => {
        let [fd, code] = this.ops.openAt(this.fd, name, DIR_FLAGS, 0);
        if (fd < 0 && code === ENOENT && create) {
          const made = this.ops.mkdirAt(this.fd, name, 0o755);
          if (made !== 0 && made !== EEXIST) {
            return Effect.fail(
              new PublishPathError({ path, problem: `cannot create directory (errno ${made})` }),
            );
          }
          [fd, code] = this.ops.openAt(this.fd, name, DIR_FLAGS, 0);
        }
        if (fd >= 0) return Effect.succeed<number | undefined>(fd);
        if (code === ENOENT) return Effect.succeed(undefined);
        // macOS reports a link opened with `O_DIRECTORY | O_NOFOLLOW` as `ENOTDIR`.
        return Effect.try({
          try: () => code === ELOOP || (code === ENOTDIR && this.kind(name) === "symlink"),
          catch: pathFailure(path),
        }).pipe(
          Effect.flatMap((link) =>
            Effect.fail(
              new PublishPathError({
                path,
                problem: link
                  ? "output path cannot be or pass through a symbolic link"
                  : code === ENOTDIR
                    ? "is not a directory"
                    : `cannot open directory (errno ${code})`,
              }),
            ),
          ),
        );
      }),
      (fd) => (fd === undefined ? Effect.void : closeFd(fd)),
    ).pipe(Effect.map((fd) => (fd === undefined ? undefined : new PosixDir(this.ops, fd, path))));
  }

  read(name: string): Buffer {
    const flags = fsConstants.O_RDONLY | O_NOFOLLOW | fsConstants.O_NONBLOCK | O_CLOEXEC;
    const [fd, code] = this.ops.openAt(this.fd, name, flags, 0);
    if (fd < 0) throw new Error(`cannot open ${join(this.path, name)} (errno ${code})`);
    try {
      if (!fstatSync(fd).isFile())
        throw new Error(`${join(this.path, name)} is not a regular file`);
      return readFileSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  write(name: string, content: string | Uint8Array): void {
    const flags =
      fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_WRONLY | O_NOFOLLOW | O_CLOEXEC;
    const [fd, code] = this.ops.openAt(this.fd, name, flags, 0o644);
    if (fd < 0) throw new Error(`cannot write ${join(this.path, name)} (errno ${code})`);
    try {
      writeAll(fd, typeof content === "string" ? Buffer.from(content) : content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  removeFile(name: string): void {
    const code = this.ops.unlinkAt(this.fd, name, 0);
    if (code !== 0 && code !== ENOENT) {
      throw new Error(`cannot remove ${join(this.path, name)} (errno ${code})`);
    }
  }

  remove(name: string): void {
    const path = join(this.path, name);
    const unlinked = this.ops.unlinkAt(this.fd, name, 0);
    if (unlinked === 0 || unlinked === ENOENT) return;
    if (unlinked !== EPERM && unlinked !== EISDIR) {
      throw new Error(`cannot remove ${path} (errno ${unlinked})`);
    }
    const [fd, code] = this.ops.openAt(this.fd, name, DIR_FLAGS, 0);
    if (fd < 0) {
      if (code === ENOENT) return;
      throw new Error(`cannot open ${path} for removal (errno ${code})`);
    }
    try {
      const child = new PosixDir(this.ops, fd, path);
      for (const entry of child.list()) child.remove(entry);
    } finally {
      closeSync(fd);
    }
    const removed = this.ops.unlinkAt(this.fd, name, AT_REMOVEDIR);
    if (removed !== 0 && removed !== ENOENT) {
      throw new Error(`cannot remove directory ${path} (errno ${removed})`);
    }
  }

  rename(from: string, to: PosixDir, toName: string, mode: RenameMode): RenameResult {
    return renameAtomicAt(this.fd, from, to.fd, toName, mode, join(to.path, toName));
  }

  take(source: string, name: string, move: boolean): Effect.Effect<void, unknown> {
    if (move) {
      const moved = renameAtomicAt(AT_FDCWD, source, this.fd, name, "new", join(this.path, name));
      if (moved.status === "done") return Effect.void;
      if (moved.status !== "refused" || moved.errno !== EXDEV) {
        return Effect.fail(new Error(`cannot move ${source} in (${renameFailure(moved)})`));
      }
    }
    return copyTree(source, this, name);
  }

  install(staging: PosixDir, leaf: string, exists: boolean): void {
    mustRename(
      staging.rename(NEXT, this, leaf, exists ? "swap" : "new"),
      `exchanging ${join(this.path, leaf)}`,
    );
  }

  lock(name: string, timeoutMs: number | undefined) {
    return Effect.asVoid(
      acquireLeaseAtScoped(this.fd, name, join(this.path, name), {
        create: true,
        ...(timeoutMs !== undefined && { timeoutMs }),
      }),
    );
  }
}

function writeAll(fd: number, bytes: Uint8Array, length = bytes.length): void {
  let offset = 0;
  while (offset < length) {
    const written = writeSync(fd, bytes, offset, length - offset);
    if (written <= 0) throw new Error("short write");
    offset += written;
  }
}

/**
 * Copies a tree depth first. Every descriptor belongs to the scope of the level that opened it, so a failure or an
 * interruption closes all of them; at most one directory per level is open.
 */
const copyTree = (source: string, into: PosixDir, name: string): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const info = yield* attempt(() => lstatSync(source));
    const mode = info.mode & 0o777;
    const target = join(into.path, name);
    if (info.isSymbolicLink()) {
      const link = yield* attempt(() => readlinkSync(source));
      const linked = into.ops.symlinkAt(link, into.fd, name);
      if (linked !== 0)
        return yield* Effect.fail(new Error(`cannot link ${target} (errno ${linked})`));
      return;
    }
    if (info.isFile()) {
      const createFlags =
        fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | O_NOFOLLOW | O_CLOEXEC;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const from = yield* Effect.acquireRelease(
            attempt(() => openSync(source, fsConstants.O_RDONLY | O_NOFOLLOW)),
            closeFd,
          );
          const to = yield* Effect.acquireRelease(
            Effect.suspend(() => {
              const [fd, code] = into.ops.openAt(into.fd, name, createFlags, mode);
              return fd >= 0
                ? Effect.succeed(fd)
                : Effect.fail(new Error(`cannot create ${target} (errno ${code})`));
            }),
            closeFd,
          );
          const buffer = new Uint8Array(COPY_CHUNK_BYTES);
          while (true) {
            const count = yield* attempt(() => readSync(from, buffer, 0, buffer.length, null));
            if (count === 0) break;
            yield* attempt(() => writeAll(to, buffer, count));
            yield* Effect.yieldNow;
          }
          yield* attempt(() => fchmodSync(to, mode));
        }),
      );
      return;
    }
    if (!info.isDirectory()) {
      return yield* Effect.fail(new Error(`cannot copy ${source}: not a file, directory or link`));
    }
    const made = into.ops.mkdirAt(into.fd, name, 0o700);
    if (made !== 0) return yield* Effect.fail(new Error(`cannot create ${target} (errno ${made})`));
    yield* Effect.scoped(
      Effect.gen(function* () {
        const dir = yield* present(yield* into.open(name, false), target);
        for (const entry of yield* attempt(() => readdirSync(source))) {
          yield* copyTree(join(source, entry), dir, entry);
        }
        yield* attempt(() => fchmodSync(dir.fd, mode));
      }),
    );
  });

const openPosixRoot = Effect.fnUntraced(function* (path: string) {
  const ops = getPosixOps();
  const fd = yield* Effect.acquireRelease(
    Effect.suspend(() => {
      const [fd, code] = ops.openAt(AT_FDCWD, path, DIR_FLAGS & ~O_NOFOLLOW, 0);
      return fd >= 0
        ? Effect.succeed(fd)
        : Effect.fail(new PublishPathError({ path, problem: `cannot open (errno ${code})` }));
    }),
    closeFd,
  );
  return new PosixDir(ops, fd, path);
});

// --- Windows ---------------------------------------------------------------

type PinResult =
  | { readonly status: "ok"; readonly handle: bigint }
  | { readonly status: "missing" }
  | { readonly status: "refused"; readonly problem: string };

interface WindowsPins {
  readonly pin: (path: string) => PinResult;
  readonly close: (handle: bigint) => void;
}

let windowsPins: WindowsPins | undefined;

/** Opens a directory without `FILE_SHARE_DELETE`, so nobody can rename or replace it while the handle is open. */
function loadWindowsPins(): WindowsPins {
  if (windowsPins) return windowsPins;
  const { symbols } = dlopen("kernel32.dll", {
    CreateFileW: { args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"], returns: "i64" },
    GetFileInformationByHandle: { args: ["i64", "ptr"], returns: "i32" },
    CloseHandle: { args: ["i64"], returns: "i32" },
    GetLastError: { args: [], returns: "u32" },
  });
  const GENERIC_READ = 0x80000000;
  const FILE_SHARE_READ_WRITE = 0x03;
  const OPEN_EXISTING = 3;
  const FILE_FLAG_BACKUP_SEMANTICS = 0x02000000;
  const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
  const FILE_ATTRIBUTE_DIRECTORY = 0x10;
  const FILE_ATTRIBUTE_REPARSE_POINT = 0x400;
  const pin = (path: string): PinResult => {
    const handle = symbols.CreateFileW(
      Buffer.from(`${path}\0`, "utf16le"),
      GENERIC_READ,
      FILE_SHARE_READ_WRITE,
      null,
      OPEN_EXISTING,
      FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT,
      null,
    );
    if (handle === -1n) {
      const code = symbols.GetLastError();
      return code === 2 || code === 3
        ? { status: "missing" }
        : { status: "refused", problem: `CreateFileW failed with Win32 error ${code}` };
    }
    const info = new Uint8Array(56);
    if (symbols.GetFileInformationByHandle(handle, info) === 0) {
      const code = symbols.GetLastError();
      symbols.CloseHandle(handle);
      return {
        status: "refused",
        problem: `GetFileInformationByHandle failed with Win32 error ${code}`,
      };
    }
    const attributes = new DataView(info.buffer).getUint32(0, true);
    const problem =
      (attributes & FILE_ATTRIBUTE_REPARSE_POINT) !== 0
        ? "output path cannot be or pass through a symbolic link or junction"
        : (attributes & FILE_ATTRIBUTE_DIRECTORY) === 0
          ? "is not a directory"
          : undefined;
    if (problem === undefined) return { status: "ok", handle };
    symbols.CloseHandle(handle);
    return { status: "refused", problem };
  };
  windowsPins = { pin, close: (handle) => void symbols.CloseHandle(handle) };
  return windowsPins;
}

const pinWindowsDirectory = (path: string, create: boolean) =>
  Effect.acquireRelease(
    Effect.suspend(() => {
      const { pin } = loadWindowsPins();
      if (create) {
        try {
          // The parent is pinned and exists, so this makes at most `path` itself.
          mkdirSync(path, { recursive: true });
        } catch (cause) {
          return Effect.fail(
            new PublishPathError({ path, problem: `cannot create: ${String(cause)}` }),
          );
        }
      }
      const pinned = pin(path);
      if (pinned.status === "ok") return Effect.succeed<bigint | undefined>(pinned.handle);
      if (pinned.status === "missing") return Effect.succeed(undefined);
      return Effect.fail(new PublishPathError({ path, problem: pinned.problem }));
    }),
    (handle) => Effect.sync(() => handle !== undefined && loadWindowsPins().close(handle)),
  );

const ERROR_NOT_SAME_DEVICE = 17;

class WindowsDir implements Dir {
  constructor(readonly path: string) {}

  kind(name: string): EntryKind {
    const info = lstatSync(join(this.path, name), { throwIfNoEntry: false });
    if (!info) return "missing";
    return info.isSymbolicLink()
      ? "symlink"
      : info.isDirectory()
        ? "dir"
        : info.isFile()
          ? "file"
          : "other";
  }

  list(): readonly string[] {
    return readdirSync(this.path);
  }

  open(name: string, create: boolean) {
    const path = join(this.path, name);
    return pinWindowsDirectory(path, create).pipe(
      Effect.map((handle) => (handle === undefined ? undefined : new WindowsDir(path))),
    );
  }

  read(name: string): Buffer {
    if (this.kind(name) !== "file")
      throw new Error(`${join(this.path, name)} is not a regular file`);
    return readFileSync(join(this.path, name));
  }

  write(name: string, content: string | Uint8Array): void {
    const fd = openSync(join(this.path, name), "w");
    try {
      writeAll(fd, typeof content === "string" ? Buffer.from(content) : content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  removeFile(name: string): void {
    rmSync(join(this.path, name), { force: true });
  }

  remove(name: string): void {
    rmSync(join(this.path, name), { recursive: true, force: true });
  }

  rename(from: string, to: WindowsDir, toName: string, mode: RenameMode): RenameResult {
    return renameAtomic(join(this.path, from), join(to.path, toName), mode);
  }

  take(source: string, name: string, move: boolean): Effect.Effect<void, unknown> {
    const target = join(this.path, name);
    return attempt(() => {
      if (move) {
        const moved = renameAtomic(source, target, "new");
        if (moved.status === "done") return;
        if (moved.status !== "refused" || moved.errno !== ERROR_NOT_SAME_DEVICE) {
          throw new Error(`cannot move ${source} in (${renameFailure(moved)})`);
        }
      }
      cpSync(source, target, {
        recursive: true,
        errorOnExist: true,
        force: false,
        verbatimSymlinks: true,
      });
    });
  }

  /**
   * Windows cannot exchange two directories. The old one moves into `staging` before the new one moves out of it, so
   * `leaf` is missing between the two renames. If the second one fails, the old one moves back.
   */
  install(staging: WindowsDir, leaf: string, exists: boolean): void {
    const target = join(this.path, leaf);
    const previous = "previous";
    if (exists) {
      mustRename(this.rename(leaf, staging, previous, "new"), `moving ${target} aside`);
    }
    const moved = staging.rename(NEXT, this, leaf, "new");
    if (moved.status === "done") return;
    const restored = exists ? staging.rename(previous, this, leaf, "new") : undefined;
    throw new Error(
      `moving the new build to ${target} failed (${renameFailure(moved)})` +
        (restored && restored.status !== "done"
          ? `; the previous build is at ${join(staging.path, previous)} (${renameFailure(restored)})`
          : ""),
    );
  }

  lock(name: string, timeoutMs: number | undefined) {
    return Effect.asVoid(
      acquireLeaseScoped(join(this.path, name), {
        create: true,
        ...(timeoutMs !== undefined && { timeoutMs }),
      }),
    );
  }
}

const openWindowsRoot = Effect.fnUntraced(function* (path: string) {
  const handle = yield* pinWindowsDirectory(path, false);
  if (handle === undefined) return yield* new PublishPathError({ path, problem: "does not exist" });
  return new WindowsDir(path);
});

// --- Walking to a destination ---------------------------------------------

const isInside = (rel: string): boolean =>
  rel.length > 0 && !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);

/** `/tmp`, `/var` and `/etc` are links into `/private` on macOS; they are the only links a path may start with. */
const withoutMacLinks = (segments: string[]): string[] => {
  const [first] = segments;
  if (process.platform !== "darwin" || (first !== "tmp" && first !== "var" && first !== "etc")) {
    return segments;
  }
  const link = lstatSync(`/${first}`).isSymbolicLink() ? readlinkSync(`/${first}`) : undefined;
  return link === `private/${first}` || link === `/private/${first}`
    ? ["private", ...segments]
    : segments;
};

interface Destination {
  /** The open parent directory, or `undefined` when an ancestor is missing and `create` is false. */
  readonly parent: Dir | undefined;
  readonly leaf: string;
  readonly path: string;
}

/** Opens every directory above `destination` from a trusted root, never following a link. */
export const openDestination = Effect.fnUntraced(function* (
  destination: string,
  options: { readonly boundaryRoot?: string | undefined; readonly create: boolean },
): Effect.fn.Return<Destination, PublishPathError, Scope.Scope> {
  if (destination.length === 0 || destination.includes("\0")) {
    return yield* new PublishPathError({
      path: destination,
      problem: "expected a path without NUL bytes",
    });
  }
  const resolved = resolve(destination);
  let base: string;
  let segments: string[];
  if (options.boundaryRoot !== undefined) {
    const root = resolve(options.boundaryRoot);
    base = yield* Effect.try({
      try: () => realpathSync(root),
      catch: (cause) =>
        new PublishPathError({ path: root, problem: `cannot resolve: ${String(cause)}` }),
    });
    const rel = [relative(base, resolved), relative(root, resolved)].find(isInside);
    if (rel === undefined) {
      return yield* new PublishPathError({
        path: destination,
        problem: `output path must stay strictly inside ${base}`,
      });
    }
    segments = rel.split(sep);
  } else {
    base = parse(resolved).root;
    segments = withoutMacLinks(resolved.slice(base.length).split(sep).filter(Boolean));
  }
  const leaf = segments.at(-1);
  if (leaf === undefined || !segments.every(isSingleSegment)) {
    return yield* new PublishPathError({ path: destination, problem: "invalid output path" });
  }
  let dir: Dir | undefined =
    process.platform === "win32" ? yield* openWindowsRoot(base) : yield* openPosixRoot(base);
  for (const segment of segments.slice(0, -1)) {
    dir = yield* dir.open(segment, options.create);
    if (dir === undefined) break;
  }
  return { parent: dir, leaf, path: resolved };
});

export const pathFailure = (path: string) => (cause: unknown) =>
  new PublishPathError({ path, problem: String(cause) });
