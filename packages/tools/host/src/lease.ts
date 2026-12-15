import { dlopen, read } from "bun:ffi";
import { closeSync, constants as fsConstants } from "node:fs";
import { constants as osConstants } from "node:os";

import { Duration, Effect, Schedule, Schema, Scope } from "effect";

import { AT_FDCWD } from "./renames";

const LOCK_EX = 2;
const LOCK_NB = 4;

const EAGAIN = osConstants.errno.EAGAIN;
const EWOULDBLOCK = osConstants.errno.EWOULDBLOCK;
const EINTR = osConstants.errno.EINTR;
const ELOOP = osConstants.errno.ELOOP;
const ENOENT = osConstants.errno.ENOENT;

const POSIX_O_CLOEXEC =
  process.platform === "darwin" ? 0x01000000 : process.platform === "linux" ? 0x80000 : 0;

export class LeaseError extends Schema.TaggedError<LeaseError>()("LeaseError", {
  path: Schema.String,
  problem: Schema.String,
}) {
  override get message(): string {
    return `Lease error at ${this.path}: ${this.problem}`;
  }
}

export interface Lease {
  readonly path: string;
  readonly release: Effect.Effect<void>;
}

export interface TryAcquireLeaseOptions {
  /** Whether to create the lock file if missing. Defaults to `true`. */
  readonly create?: boolean;
}

export interface AcquireLeaseOptions extends TryAcquireLeaseOptions {
  /** Maximum time to wait for a busy lease before failing. Defaults to 60_000 ms. */
  readonly timeoutMs?: number;
}

type PosixLeaseBackend = {
  readonly kind: "posix";
  readonly openAt: (
    dirFd: number,
    name: Uint8Array,
    flags: number,
    mode: number,
  ) => [number, number];
  readonly flock: (fd: number, operation: number) => number;
};

type Win32LeaseBackend = {
  readonly kind: "win32";
  readonly tryLockPath: (
    path: string,
    create: boolean,
  ) =>
    | { readonly status: "acquired"; readonly release: () => void }
    | { readonly status: "busy" }
    | { readonly status: "missing" }
    | { readonly status: "symlink" }
    | { readonly status: "error"; readonly detail: string };
};

type NativeLeaseBackend =
  PosixLeaseBackend | Win32LeaseBackend | { readonly kind: "error"; readonly problem: string };

const cstr = (text: string): Uint8Array => new TextEncoder().encode(`${text}\0`);
const utf16z = (text: string): Uint8Array => Buffer.from(`${text}\0`, "utf16le");

const isSingleComponent = (name: string): boolean =>
  name.length > 0 &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\\") &&
  !name.includes("\0");

const safeClose = (fd: number): void => {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
};

function loadNativeLeaseBackend(): NativeLeaseBackend {
  if (process.platform === "darwin") {
    try {
      // `__openat` is Darwin's non-variadic syscall wrapper; `openat` has variadic `mode_t` which uses stack ABI on arm64.
      const { symbols } = dlopen("libSystem.B.dylib", {
        __openat: { args: ["i32", "ptr", "i32", "u32"], returns: "i32" },
        flock: { args: ["i32", "i32"], returns: "i32" },
        __error: { args: [], returns: "ptr" },
      });
      const readErrno = () => {
        const ptr = symbols.__error();
        return ptr ? read.i32(ptr, 0) : -1;
      };
      return {
        kind: "posix",
        openAt: (dirFd, name, flags, mode) => {
          const fd = symbols.__openat(dirFd, name, flags, mode);
          return fd >= 0 ? [fd, 0] : [-1, readErrno()];
        },
        flock: (fd, operation) => (symbols.flock(fd, operation) === 0 ? 0 : readErrno()),
      };
    } catch (cause) {
      return {
        kind: "error",
        problem: `failed to load __openat/flock from libSystem.B.dylib: ${String(cause)}`,
      };
    }
  }
  if (process.platform === "linux") {
    try {
      const { symbols } = dlopen("libc.so.6", {
        openat: { args: ["i32", "ptr", "i32", "u32"], returns: "i32" },
        flock: { args: ["i32", "i32"], returns: "i32" },
        __errno_location: { args: [], returns: "ptr" },
      });
      const readErrno = () => {
        const ptr = symbols.__errno_location();
        return ptr ? read.i32(ptr, 0) : -1;
      };
      return {
        kind: "posix",
        openAt: (dirFd, name, flags, mode) => {
          const fd = symbols.openat(dirFd, name, flags, mode);
          return fd >= 0 ? [fd, 0] : [-1, readErrno()];
        },
        flock: (fd, operation) => (symbols.flock(fd, operation) === 0 ? 0 : readErrno()),
      };
    } catch (cause) {
      return {
        kind: "error",
        problem: `failed to load openat/flock from libc.so.6: ${String(cause)}`,
      };
    }
  }
  if (process.platform === "win32") {
    try {
      const { symbols } = dlopen("kernel32.dll", {
        CreateFileW: {
          args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"],
          returns: "i64",
        },
        GetFileInformationByHandle: { args: ["i64", "ptr"], returns: "i32" },
        LockFileEx: { args: ["i64", "u32", "u32", "u32", "u32", "ptr"], returns: "i32" },
        UnlockFileEx: { args: ["i64", "u32", "u32", "u32", "ptr"], returns: "i32" },
        CloseHandle: { args: ["i64"], returns: "i32" },
        GetLastError: { args: [], returns: "u32" },
      });
      const GENERIC_READ_WRITE = 0xc0000000;
      const FILE_SHARE_ALL = 0x07;
      const OPEN_EXISTING = 3;
      const OPEN_ALWAYS = 4;
      const FILE_ATTRIBUTE_NORMAL = 0x80;
      const FILE_FLAG_OPEN_REPARSE_POINT = 0x00200000;
      const FILE_ATTRIBUTE_REPARSE_POINT = 0x0400;
      const LOCKFILE_FAIL_IMMEDIATELY = 0x01;
      const LOCKFILE_EXCLUSIVE_LOCK = 0x02;
      const ERROR_FILE_NOT_FOUND = 2;
      const ERROR_PATH_NOT_FOUND = 3;
      const ERROR_LOCK_VIOLATION = 33;
      const ERROR_IO_PENDING = 997;

      return {
        kind: "win32",
        tryLockPath: (path, create) => {
          const handle = symbols.CreateFileW(
            utf16z(path),
            GENERIC_READ_WRITE,
            FILE_SHARE_ALL,
            null,
            create ? OPEN_ALWAYS : OPEN_EXISTING,
            FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT,
            null,
          );
          if (handle === -1n) {
            const err = symbols.GetLastError();
            if (!create && (err === ERROR_FILE_NOT_FOUND || err === ERROR_PATH_NOT_FOUND)) {
              return { status: "missing" };
            }
            return { status: "error", detail: `CreateFileW failed with Win32 error ${err}` };
          }
          // BY_HANDLE_FILE_INFORMATION is 52 bytes; dwFileAttributes is DWORD at offset 0.
          const info = new Uint8Array(56);
          const infoView = new DataView(info.buffer);
          if (symbols.GetFileInformationByHandle(handle, info) === 0) {
            const err = symbols.GetLastError();
            symbols.CloseHandle(handle);
            return {
              status: "error",
              detail: `GetFileInformationByHandle failed with Win32 error ${err}`,
            };
          }
          if ((infoView.getUint32(0, true) & FILE_ATTRIBUTE_REPARSE_POINT) !== 0) {
            symbols.CloseHandle(handle);
            return { status: "symlink" };
          }
          const overlapped = new Uint8Array(32);
          const locked = symbols.LockFileEx(
            handle,
            LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY,
            0,
            1,
            0,
            overlapped,
          );
          if (locked === 0) {
            const err = symbols.GetLastError();
            symbols.CloseHandle(handle);
            if (err === ERROR_LOCK_VIOLATION || err === ERROR_IO_PENDING) {
              return { status: "busy" };
            }
            return { status: "error", detail: `LockFileEx failed with Win32 error ${err}` };
          }
          return {
            status: "acquired",
            release: () => {
              symbols.UnlockFileEx(handle, 0, 1, 0, new Uint8Array(32));
              symbols.CloseHandle(handle);
            },
          };
        },
      };
    } catch (cause) {
      return {
        kind: "error",
        problem: `failed to load LockFileEx from kernel32.dll: ${String(cause)}`,
      };
    }
  }
  return {
    kind: "error",
    problem: `OS file leases are not implemented on ${process.platform}`,
  };
}

let cachedBackend: NativeLeaseBackend | undefined;

const getBackend = (
  reportPath: string,
): Effect.Effect<PosixLeaseBackend | Win32LeaseBackend, LeaseError> => {
  cachedBackend ??= loadNativeLeaseBackend();
  if (cachedBackend.kind === "error") {
    return Effect.fail(new LeaseError({ path: reportPath, problem: cachedBackend.problem }));
  }
  return Effect.succeed(cachedBackend);
};

const tryLockPosixFd = (
  backend: PosixLeaseBackend,
  fd: number,
):
  | { readonly status: "acquired" | "busy" }
  | { readonly status: "error"; readonly errno: number } => {
  while (true) {
    const errno = backend.flock(fd, LOCK_EX | LOCK_NB);
    if (errno === 0) return { status: "acquired" };
    if (errno === EINTR) continue;
    if (errno === EWOULDBLOCK || errno === EAGAIN) return { status: "busy" };
    return { status: "error", errno };
  }
};

const tryAcquirePosix = (
  backend: PosixLeaseBackend,
  dirFd: number,
  nameOrPath: string,
  reportPath: string,
  create: boolean,
): Effect.Effect<Lease | undefined, LeaseError> =>
  Effect.gen(function* () {
    if (nameOrPath.length === 0 || nameOrPath.includes("\0")) {
      return yield* new LeaseError({
        path: reportPath,
        problem: "expected a non-empty lease path without NUL bytes",
      });
    }
    if (dirFd !== AT_FDCWD && !isSingleComponent(nameOrPath)) {
      return yield* new LeaseError({
        path: reportPath,
        problem: `expected a single lock filename relative to directory fd, got ${JSON.stringify(nameOrPath)}`,
      });
    }
    const flags =
      (create ? fsConstants.O_CREAT : 0) |
      fsConstants.O_RDWR |
      (fsConstants.O_NOFOLLOW ?? 0) |
      POSIX_O_CLOEXEC;
    const [fd, openErrno] = backend.openAt(dirFd, cstr(nameOrPath), flags, 0o600);
    if (fd < 0) {
      if (!create && openErrno === ENOENT) return undefined;
      if (openErrno === ELOOP) {
        return yield* new LeaseError({
          path: reportPath,
          problem: "lease file cannot be a symbolic link",
        });
      }
      return yield* new LeaseError({
        path: reportPath,
        problem: `failed to open lease file (errno ${openErrno})`,
      });
    }

    const locked = tryLockPosixFd(backend, fd);
    if (locked.status === "busy") {
      safeClose(fd);
      return undefined;
    }
    if (locked.status === "error") {
      safeClose(fd);
      return yield* new LeaseError({
        path: reportPath,
        problem: `flock failed with errno ${locked.errno}`,
      });
    }

    let released = false;
    const release = Effect.sync(() => {
      if (released) return;
      released = true;
      safeClose(fd);
    });
    return { path: reportPath, release };
  });

const tryAcquireWin32 = (
  backend: Win32LeaseBackend,
  path: string,
  create: boolean,
): Effect.Effect<Lease | undefined, LeaseError> =>
  Effect.gen(function* () {
    if (path.length === 0 || path.includes("\0")) {
      return yield* new LeaseError({
        path,
        problem: "expected a non-empty lease path without NUL bytes",
      });
    }
    const res = backend.tryLockPath(path, create);
    if (res.status === "missing" || res.status === "busy") return undefined;
    if (res.status === "symlink") {
      return yield* new LeaseError({
        path,
        problem: "lease file cannot be a symbolic link",
      });
    }
    if (res.status === "error") {
      return yield* new LeaseError({ path, problem: res.detail });
    }
    const releaseHandle = res.release;
    let released = false;
    const release = Effect.sync(() => {
      if (released) return;
      released = true;
      releaseHandle();
    });
    return { path, release };
  });

/**
 * Attempts to acquire an OS-backed exclusive lease (`flock` on macOS/Linux, `LockFileEx` on Windows) without blocking.
 * Lock files remain stable on disk (never unlinked on release), eliminating open/unlink inode races.
 * The kernel automatically releases the lock if the holding process exits or is terminated (`SIGKILL` / `TerminateProcess`).
 */
export const tryAcquireLease = Effect.fn("tryAcquireLease")(function* (
  path: string,
  options?: TryAcquireLeaseOptions,
): Effect.fn.Return<Lease | undefined, LeaseError> {
  const create = options?.create ?? true;
  const backend = yield* getBackend(path);
  if (backend.kind === "win32") {
    return yield* tryAcquireWin32(backend, path, create);
  }
  return yield* tryAcquirePosix(backend, AT_FDCWD, path, path, create);
});

/**
 * Attempts to acquire an OS-backed exclusive lease relative to an already-opened POSIX directory descriptor (`openat` + `flock`).
 */
export const tryAcquireLeaseAt = Effect.fn("tryAcquireLeaseAt")(function* (
  dirFd: number,
  name: string,
  reportPath: string,
  options?: TryAcquireLeaseOptions,
): Effect.fn.Return<Lease | undefined, LeaseError> {
  const create = options?.create ?? true;
  const backend = yield* getBackend(reportPath);
  if (backend.kind === "win32") {
    return yield* new LeaseError({
      path: reportPath,
      problem: "POSIX directory-fd lease acquisition is not applicable on win32",
    });
  }
  return yield* tryAcquirePosix(backend, dirFd, name, reportPath, create);
});

/** Non-blocking scoped lease; automatically released when the scope closes. */
export const tryAcquireLeaseScoped = Effect.fn("tryAcquireLeaseScoped")(function* (
  path: string,
  options?: TryAcquireLeaseOptions,
): Effect.fn.Return<Lease | undefined, LeaseError, Scope.Scope> {
  return yield* Effect.acquireRelease(tryAcquireLease(path, options), (lease) =>
    lease ? lease.release : Effect.void,
  );
});

type WaitAttemptError =
  { readonly _tag: "busy" } | { readonly _tag: "fatal"; readonly error: LeaseError };

const acquireWithSchedule = (
  tryOnce: Effect.Effect<Lease | undefined, LeaseError>,
  reportPath: string,
  timeoutMs: number,
): Effect.Effect<Lease, LeaseError, Scope.Scope> =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    // Each single attempt + finalizer registration is atomic/uninterruptible so an acquired fd can never leak,
    // while the Schedule-backed sleep between busy attempts runs in the caller's interruptible region.
    const attemptOnce: Effect.Effect<Lease, WaitAttemptError> = Effect.uninterruptible(
      Effect.gen(function* () {
        const lease = yield* tryOnce.pipe(
          Effect.mapError((error): WaitAttemptError => ({ _tag: "fatal", error })),
        );
        if (!lease) {
          return yield* Effect.fail<WaitAttemptError>({ _tag: "busy" });
        }
        yield* Scope.addFinalizer(scope, lease.release);
        return lease;
      }),
    );

    const schedule = Schedule.min([
      Schedule.exponential("5 millis"),
      Schedule.spaced("25 millis"),
    ]).pipe(
      Schedule.modifyDelay(({ elapsed, duration }) =>
        Effect.succeed(
          Duration.millis(Math.max(0, Math.min(Duration.toMillis(duration), timeoutMs - elapsed))),
        ),
      ),
      Schedule.while(({ elapsed }) => elapsed < timeoutMs),
      Schedule.setInputType<WaitAttemptError>(),
      Schedule.while(({ input }) => input._tag === "busy"),
    );

    return yield* attemptOnce.pipe(
      Effect.retryOrElse(schedule, (err) =>
        err._tag === "fatal"
          ? Effect.fail(err.error)
          : Effect.fail(
              new LeaseError({
                path: reportPath,
                problem: `timed out after ${timeoutMs} ms waiting for exclusive lease`,
              }),
            ),
      ),
    );
  });

/**
 * Acquires an OS-backed exclusive lease inside a `Scope`, waiting interruptibly via Effect `Schedule`
 * without blocking the JS event loop or masking fiber interruption during backoff sleeps.
 */
export const acquireLeaseScoped = Effect.fn("acquireLeaseScoped")(function* (
  path: string,
  options?: AcquireLeaseOptions,
): Effect.fn.Return<Lease, LeaseError, Scope.Scope> {
  const timeoutMs = options?.timeoutMs ?? 60_000;
  return yield* acquireWithSchedule(
    tryAcquireLease(path, { create: options?.create ?? true }),
    path,
    timeoutMs,
  );
});

/**
 * Acquires an OS-backed exclusive lease relative to an open POSIX directory descriptor inside a `Scope`,
 * waiting interruptibly via Effect `Schedule`.
 */
export const acquireLeaseAtScoped = Effect.fn("acquireLeaseAtScoped")(function* (
  dirFd: number,
  name: string,
  reportPath: string,
  options?: AcquireLeaseOptions,
): Effect.fn.Return<Lease, LeaseError, Scope.Scope> {
  const timeoutMs = options?.timeoutMs ?? 60_000;
  return yield* acquireWithSchedule(
    tryAcquireLeaseAt(dirFd, name, reportPath, { create: options?.create ?? true }),
    reportPath,
    timeoutMs,
  );
});
