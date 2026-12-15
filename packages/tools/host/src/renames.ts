import { dlopen, read } from "bun:ffi";
import { constants } from "node:os";

/**
 * - `swap`: both entries must exist and atomically exchange places (`RENAME_SWAP` / `RENAME_EXCHANGE`).
 * - `new`: fails with `exists` if anything already exists at the target (`RENAME_EXCL` / `RENAME_NOREPLACE`).
 * - `replace`: atomically points target at source, replacing an existing regular file or creating it if absent.
 */
export type RenameMode = "swap" | "new" | "replace";

export type RenameResult =
  | { readonly status: "done" }
  | { readonly status: "exists" }
  | { readonly status: "refused"; readonly errno: number; readonly path: string }
  | { readonly status: "unsupported"; readonly reason: string };

export const AT_FDCWD =
  process.platform === "darwin" ? -2 : process.platform === "linux" ? -100 : -1;

type NativePosixRenameAt = (
  fromDirFd: number,
  fromName: Uint8Array,
  toDirFd: number,
  toName: Uint8Array,
  mode: RenameMode,
) => number;

type NativeWin32Rename = (from: Uint8Array, to: Uint8Array, mode: RenameMode) => RenameResult;

type NativeBackend =
  | { readonly kind: "posix"; readonly call: NativePosixRenameAt }
  | { readonly kind: "win32"; readonly call: NativeWin32Rename }
  | { readonly kind: "unsupported"; readonly reason: string };

const { EEXIST, EINVAL, ENOENT, ENOTSUP, EOPNOTSUPP, ENOSYS } = constants.errno;
const UNSUPPORTED_ERRNOS = new Set(
  [ENOTSUP, EOPNOTSUPP, ENOSYS].filter((code): code is number => typeof code === "number"),
);

const utf8Encoder = new TextEncoder();
const cstr = (text: string): Uint8Array => utf8Encoder.encode(`${text}\0`);

const utf16z = (text: string): Uint8Array => Buffer.from(`${text}\0`, "utf16le");

const isSingleComponent = (name: string): boolean =>
  name.length > 0 &&
  name !== "." &&
  name !== ".." &&
  !name.includes("/") &&
  !name.includes("\\") &&
  !name.includes("\0");

/** Maps a native rename syscall errno to a `RenameResult`. `EINVAL` is `refused`, never `unsupported`. */
export function classifyRenameErrno(errno: number, path: string): RenameResult {
  if (errno === 0) return { status: "done" };
  if (errno === EEXIST) return { status: "exists" };
  if (UNSUPPORTED_ERRNOS.has(errno)) {
    return {
      status: "unsupported",
      reason: `filesystem does not support atomic rename (errno ${errno})`,
    };
  }
  return { status: "refused", errno, path };
}

function loadNative(): NativeBackend {
  if (process.platform === "darwin") {
    try {
      const { symbols } = dlopen("libSystem.B.dylib", {
        renameatx_np: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
        renameat: { args: ["i32", "ptr", "i32", "ptr"], returns: "i32" },
        __error: { args: [], returns: "ptr" },
      });
      return {
        kind: "posix",
        call: (fromDirFd, fromName, toDirFd, toName, mode) => {
          const rc =
            mode === "replace"
              ? symbols.renameat(fromDirFd, fromName, toDirFd, toName)
              : symbols.renameatx_np(fromDirFd, fromName, toDirFd, toName, mode === "swap" ? 2 : 4);
          if (rc === 0) return 0;
          const ptr = symbols.__error();
          return ptr ? read.i32(ptr, 0) : -1;
        },
      };
    } catch (cause) {
      throw new Error("failed to load native renameatx_np/renameat from libSystem.B.dylib", {
        cause,
      });
    }
  }
  if (process.platform === "linux") {
    try {
      const { symbols } = dlopen("libc.so.6", {
        renameat2: { args: ["i32", "ptr", "i32", "ptr", "u32"], returns: "i32" },
        __errno_location: { args: [], returns: "ptr" },
      });
      return {
        kind: "posix",
        call: (fromDirFd, fromName, toDirFd, toName, mode) => {
          const flags = mode === "swap" ? 2 : mode === "new" ? 1 : 0;
          if (symbols.renameat2(fromDirFd, fromName, toDirFd, toName, flags) === 0) return 0;
          const ptr = symbols.__errno_location();
          return ptr ? read.i32(ptr, 0) : -1;
        },
      };
    } catch (cause) {
      throw new Error("failed to load native renameat2 from libc.so.6", { cause });
    }
  }
  if (process.platform === "win32") {
    try {
      const { symbols } = dlopen("kernel32.dll", {
        MoveFileExW: { args: ["ptr", "ptr", "u32"], returns: "i32" },
        GetLastError: { args: [], returns: "u32" },
      });
      const ERROR_FILE_NOT_FOUND = 2;
      const ERROR_PATH_NOT_FOUND = 3;
      const ERROR_FILE_EXISTS = 80;
      const ERROR_ALREADY_EXISTS = 183;
      const MOVEFILE_REPLACE_EXISTING = 0x1;
      const MOVEFILE_WRITE_THROUGH = 0x8;
      return {
        kind: "win32",
        call: (from, to, mode) => {
          if (mode === "swap") {
            return {
              status: "unsupported",
              reason: "Win32 MoveFileExW does not support atomic swap",
            };
          }
          const flags = mode === "replace" ? MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH : 0;
          if (symbols.MoveFileExW(from, to, flags) !== 0) {
            return { status: "done" };
          }
          const err = symbols.GetLastError();
          if (err === ERROR_FILE_EXISTS || err === ERROR_ALREADY_EXISTS) {
            return { status: "exists" };
          }
          if (err === ERROR_FILE_NOT_FOUND || err === ERROR_PATH_NOT_FOUND) {
            return { status: "refused", errno: ENOENT, path: "" };
          }
          return { status: "refused", errno: err, path: "" };
        },
      };
    } catch (cause) {
      throw new Error("failed to load native MoveFileExW from kernel32.dll", { cause });
    }
  }
  return {
    kind: "unsupported",
    reason: `native atomic rename is unavailable on ${process.platform}`,
  };
}

let cached: NativeBackend | undefined;

/**
 * Directory-descriptor-relative atomic rename (`renameatx_np` / `renameat` on macOS, `renameat2` on Linux).
 * When `fromDirFd` or `toDirFd` is an open directory fd (not `AT_FDCWD`), the corresponding name must be a single
 * path component so kernel resolution stays strictly inside that open directory inode.
 */
export function renameAtomicAt(
  fromDirFd: number,
  fromName: string,
  toDirFd: number,
  toName: string,
  mode: RenameMode,
  reportPath: string = toName,
): RenameResult {
  if (fromName.includes("\0") || toName.includes("\0")) {
    return { status: "refused", errno: EINVAL, path: reportPath };
  }
  if (fromDirFd !== AT_FDCWD && !isSingleComponent(fromName)) {
    return { status: "refused", errno: EINVAL, path: reportPath };
  }
  if (toDirFd !== AT_FDCWD && !isSingleComponent(toName)) {
    return { status: "refused", errno: EINVAL, path: reportPath };
  }
  cached ??= loadNative();
  if (cached.kind === "unsupported") {
    return { status: "unsupported", reason: cached.reason };
  }
  if (cached.kind === "win32") {
    if (fromDirFd !== AT_FDCWD || toDirFd !== AT_FDCWD) {
      return {
        status: "unsupported",
        reason: "POSIX directory-fd renameat is unavailable on win32",
      };
    }
    const res = cached.call(utf16z(fromName), utf16z(toName), mode);
    return res.status === "refused" ? { ...res, path: reportPath } : res;
  }
  const errno = cached.call(fromDirFd, cstr(fromName), toDirFd, cstr(toName), mode);
  return classifyRenameErrno(errno, reportPath);
}

/**
 * Atomic file-system rename (`renameatx_np` on macOS, `renameat2` on Linux, `MoveFileExW` on Windows).
 * Throws on native loader failure instead of falling back silently.
 * Returns `unsupported` only when the OS/mode has no native call or the filesystem returns `ENOTSUP`/`EOPNOTSUPP`/`ENOSYS`.
 */
export function renameAtomic(from: string, to: string, mode: RenameMode): RenameResult {
  return renameAtomicAt(AT_FDCWD, from, AT_FDCWD, to, mode, to);
}
