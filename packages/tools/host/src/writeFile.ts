/**
 * Local atomic file writer and optimistic CAS (`expected`) helpers for Takten editor tools.
 *
 * ## Guarantees
 * 1. **Exclusive staging & cleanup**: staging files are created exclusively with `O_CREAT | O_EXCL`
 *    (`0o600`), written and `fchmod`-bound to the open staging descriptor, and tracked via an
 *    explicit 3-state slot lifecycle (`unswapped_temp | swapped_unverified | verified_discardable`)
 *    so unswapped or verified-discardable slots are removed while any unverified displaced backup
 *    in `.takten-recovery-<pid>-<uuid>` is strictly preserved on disk.
 * 2. **Non-blocking, no-follow regular-file verification**: target and displaced-file reads open
 *    with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, verify `fstatSync(fd).isFile()`, read via `pread`,
 *    and close the descriptor in `finally` — never blocking on FIFOs/devices or following symlinks.
 * 3. **Linearized optimistic CAS (`expected`) & fail-closed atomic exchange requirement**:
 *    - Unconditional writes (`expected === undefined`) stage into `.takten-tmp-<pid>-<uuid>` and
 *      publish via standard atomic `rename`.
 *    - Conditional (`expected`) updates (`replaceFile` with `expected`, `exchangeFile`,
 *      `removeUnchanged`) require native atomic exchange / no-replace rename (`RENAME_SWAP` /
 *      `RENAME_EXCHANGE` / `RENAME_EXCL` / `RENAME_NOREPLACE`) and fail closed with
 *      `AtomicExchangeUnsupportedError` rather than degrading to check-then-`rename` (which would
 *      silently overwrite concurrent saves). Swap slots are pre-allocated as `.takten-recovery-*`:
 *      if the displaced file matches `expected`, the CAS succeeded; if post-swap verification fails
 *      or a dual-write conflict prevents rollback, the displaced `.takten-recovery-*` file is kept.
 * 4. **Startup sweep exemption**: `sweepStaleTempParts` removes only stale dead-PID `.takten-tmp-*`
 *    (and `.takten-<pid>-<uuid>`) staging files while skipping `.takten-recovery-*` recovery files.
 *
 * ## Threat Model & POSIX Userspace Boundary
 * Consistent with standard POSIX `rename(2)` atomic-write semantics (VS Code, Git, SQLite, Zed),
 * userspace cannot query the kernel open-file-descriptor count of a replaced inode, nor combine
 * "verify `targetPath` identity/bytes + unlink temporary/backup entry" into a single atomic syscall.
 * Uncooperative external processes that continue writing through an already-open descriptor to a
 * displaced/unlinked inode after `rename`, as well as same-UID tampering with private staging
 * files, are outside the guarantees of this local editor file writer.
 */

import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  type BigIntStats,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Cause, Effect, Exit, FileSystem, Path, type PlatformError } from "effect";

import * as renames from "./renames";

/** Somebody else wrote a file after it was read. */
export class FileChangedError extends Error {
  constructor(
    readonly file: string,
    readonly recoveryBackupPath?: string,
  ) {
    super(
      recoveryBackupPath === undefined
        ? `${file} was changed by somebody else in the meantime`
        : `${file} was changed by somebody else in the meantime (displaced content preserved at ${recoveryBackupPath})`,
    );
    this.name = "FileChangedError";
  }
}

/** Rollback or post-swap verification could not safely complete; displaced content is kept on disk. */
export class UnverifiedRollbackError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "UnverifiedRollbackError";
  }
}

/** Conditional (`expected`) CAS save or removal requires native atomic rename (`RENAME_SWAP` / `RENAME_EXCL`). */
export class AtomicExchangeUnsupportedError extends Error {
  constructor(
    readonly file: string,
    readonly reason: string,
  ) {
    super(
      `cannot perform conditional atomic update on ${file}: filesystem does not support atomic rename/exchange (${reason})`,
    );
    this.name = "AtomicExchangeUnsupportedError";
  }
}

type Content = string | Uint8Array;

export interface ReplaceOptions {
  /** What the new content was made from, null for no file. If something else is there now, this throws `FileChangedError`. */
  readonly expected?: Content | null | undefined;
  /** The folder where the new content is written first, on the same disk. Default: that of the file. */
  readonly partsIn?: string;
  /** Runs immediately after the temporary file is written and right before the atomic swap/rename. */
  readonly beforeSwap?: () => Promise<void> | void;
}

const utf8Encoder = new TextEncoder();
const bytesOf = (content: Content): Uint8Array =>
  typeof content === "string" ? utf8Encoder.encode(content) : content;

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException).code;

const VERIFY_OPEN_FLAGS =
  constants.O_RDONLY |
  constants.O_NOFOLLOW |
  constants.O_NONBLOCK |
  ("O_CLOEXEC" in constants ? (constants as Record<string, number>).O_CLOEXEC! : 0);

const inodeFromStat = (stat: BigIntStats): string => `${stat.dev} ${stat.ino}`;
const versionFromStat = (stat: BigIntStats): string =>
  `${stat.dev} ${stat.ino} ${stat.size} ${stat.mtimeNs}`;

function regularFileInodeOf(file: string): string | undefined {
  const st = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  return st && st.isFile() ? inodeFromStat(st) : undefined;
}

function openRegularFd(
  file: string,
): { readonly fd: number; readonly stat: BigIntStats } | undefined {
  let fd: number;
  try {
    fd = openSync(file, VERIFY_OPEN_FLAGS);
  } catch (error) {
    const code = codeOf(error);
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") {
      throw new Error(`${file} is a symbolic link (ELOOP)`, { cause: error });
    }
    throw error;
  }
  let stat: BigIntStats;
  try {
    stat = fstatSync(fd, { bigint: true });
  } catch (error) {
    closeSync(fd);
    throw error;
  }
  if (!stat.isFile()) {
    closeSync(fd);
    throw new Error(`${file} is not a regular file`);
  }
  return { fd, stat };
}

function fdHasExactBytes(fd: number, expected: Uint8Array): boolean {
  const st1 = fstatSync(fd, { bigint: true });
  if (!st1.isFile() || st1.size !== BigInt(expected.byteLength)) return false;
  const buf = Buffer.allocUnsafe(Math.min(expected.byteLength + 1, 65_536));
  let pos = 0;
  while (pos < expected.byteLength) {
    const toRead = Math.min(buf.length, expected.byteLength - pos);
    const n = readSync(fd, buf, 0, toRead, pos);
    if (n <= 0) return false;
    if (!buf.subarray(0, n).equals(expected.subarray(pos, pos + n))) return false;
    pos += n;
  }
  if (readSync(fd, buf, 0, 1, pos) !== 0) return false;
  const st2 = fstatSync(fd, { bigint: true });
  return st2.isFile() && st2.size === BigInt(expected.byteLength);
}

function hasExactBytes(file: string, expectedBytes: Uint8Array | null): boolean {
  const opened = openRegularFd(file);
  if (!opened) return expectedBytes === null;
  try {
    return expectedBytes !== null && fdHasExactBytes(opened.fd, expectedBytes);
  } finally {
    closeSync(opened.fd);
  }
}

const TEMP_PART_PREFIX = ".takten-tmp-";
const tempPartIn = (dir: string) =>
  join(dir, `${TEMP_PART_PREFIX}${process.pid}-${crypto.randomUUID()}`);
const STALE_TEMP_PART =
  /^\.takten(?:-tmp)?-(\d+)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Distinct dot-prefixed prefix for preserved recovery backups when a swap or delete-restore
 * encounters an unverified state, read error, or concurrent target replacement. Startup sweeps
 * (`clearParts` / `sweepStaleTempParts`) strictly skip every `.takten-recovery-*` entry.
 */
export const RECOVERY_BACKUP_PREFIX = ".takten-recovery-";

export function makeRecoveryBackupName(pid: number = process.pid, suffix?: number): string {
  const base = `${RECOVERY_BACKUP_PREFIX}${pid}-${crypto.randomUUID()}`;
  return suffix !== undefined ? `${base}-${suffix}` : base;
}

export function isRecoveryBackupFileName(name: string): boolean {
  return name.startsWith(RECOVERY_BACKUP_PREFIX);
}

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) !== "ESRCH";
  }
}

/**
 * Sweeps orphaned temporary write staging files left by dead processes in `dir`, while strictly
 * skipping all `.takten-recovery-*` recovery backup files.
 */
export function sweepStaleTempParts(dir: string): void {
  const absDir = resolve(dir);
  let names: string[];
  try {
    names = readdirSync(absDir);
  } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    throw error;
  }
  for (const name of names) {
    if (isRecoveryBackupFileName(name)) continue;
    const pid = STALE_TEMP_PART.exec(name)?.[1];
    if (pid === undefined || isRunning(Number(pid))) continue;
    const entryAbs = join(absDir, name);
    const st = lstatSync(entryAbs, { throwIfNoEntry: false });
    if (!st || !st.isFile()) continue;
    rmSync(entryAbs, { force: true });
  }
}

const cleared = new Set<string>();

function clearParts(dir: string): void {
  if (cleared.has(dir)) return;
  try {
    readdirSync(resolve(dir));
  } catch (error) {
    if (codeOf(error) === "ENOENT") return;
    throw error;
  }
  cleared.add(dir);
  sweepStaleTempParts(dir);
}

/**
 * Explicit 3-state slot lifecycle:
 * - `unswapped_temp`: exclusive staging file not yet swapped with `targetPath` (safe to delete);
 * - `swapped_unverified`: holds a real displaced file not yet proven safe to discard (NEVER delete);
 * - `verified_discardable`: CAS matched `expected`, or rollback restored `targetPath` and returned `ownInode` (safe to delete).
 */
type SwapSlotState = "unswapped_temp" | "swapped_unverified" | "verified_discardable";

interface SwapSlot {
  readonly path: string;
  state: SwapSlotState;
}

function cleanupSwapSlotIfSafe(slot: SwapSlot | undefined): void {
  if (slot === undefined) return;
  if (slot.state === "unswapped_temp" || slot.state === "verified_discardable") {
    rmSync(slot.path, { force: true });
  }
}

interface ExclusiveStagingHandle {
  readonly slot: SwapSlot;
  fd: number;
  readonly ownInode: string;
}

function openExclusiveStagingFd(dir: string, asRecoverySlot: boolean): ExclusiveStagingHandle {
  const openFlags =
    constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | (constants.O_NOFOLLOW ?? 0);
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = asRecoverySlot
      ? join(dir, makeRecoveryBackupName(process.pid, attempt === 0 ? undefined : attempt))
      : tempPartIn(dir);
    try {
      const fd = openSync(candidate, openFlags, 0o600);
      try {
        const st = fstatSync(fd, { bigint: true });
        return {
          slot: { path: candidate, state: "unswapped_temp" },
          fd,
          ownInode: inodeFromStat(st),
        };
      } catch (error) {
        closeSync(fd);
        rmSync(candidate, { force: true });
        throw error;
      }
    } catch (error) {
      if (codeOf(error) === "EEXIST") continue;
      throw error;
    }
  }
  throw new Error(`cannot create exclusive staging file in ${dir}`);
}

function closeStagingHandle(handle: ExclusiveStagingHandle | undefined): void {
  if (handle === undefined || handle.fd < 0) return;
  const fd = handle.fd;
  handle.fd = -1;
  try {
    closeSync(fd);
  } catch {
    // Ignore close errors during cleanup.
  }
}

/** The resolved target file if `file` exists (following a user link to it), and its permissions; undefined if new. */
function existing(file: string): { readonly path: string; readonly mode: number } | undefined {
  const entryStat = lstatSync(file, { throwIfNoEntry: false });
  if (!entryStat) return undefined;
  let path: string;
  try {
    path = realpathSync(file);
  } catch (cause) {
    if (codeOf(cause) === "ENOENT") {
      if (entryStat.isSymbolicLink()) {
        throw new Error(`${file} is a link to a file that does not exist`, { cause });
      }
      return undefined;
    }
    throw cause;
  }
  const opened = openRegularFd(path);
  if (!opened) {
    if (entryStat.isSymbolicLink()) {
      throw new Error(`${file} is a link to a file that does not exist`);
    }
    return undefined;
  }
  const mode = Number(opened.stat.mode & 0o7777n);
  const readOnlyMode = (opened.stat.mode & 0o222n) === 0n;
  closeSync(opened.fd);
  if (readOnlyMode) {
    throw new Error(`${file} is read-only`);
  }
  try {
    accessSync(path, constants.W_OK);
  } catch (cause) {
    throw new Error(`${file} is read-only`, { cause });
  }
  return { path, mode };
}

type ReplaceExpectedOutcome =
  { readonly kind: "created" } | { readonly kind: "swapped"; readonly backupInode: string };

/**
 * Atomically places `slot.path` at `file` if `file` still holds `expected`.
 * Linearizes at the atomic swap/create point and fails closed with `AtomicExchangeUnsupportedError`
 * when the filesystem does not provide native atomic exchange / no-replace rename.
 */
function replaceExpected(
  slot: SwapSlot,
  ownInode: string,
  file: string,
  expected: Content | null,
): ReplaceExpectedOutcome {
  const expectedBytes = expected === null ? null : bytesOf(expected);

  if (expectedBytes === null) {
    const preOpened = openRegularFd(file);
    if (preOpened !== undefined) {
      closeSync(preOpened.fd);
      throw new FileChangedError(file);
    }
    const res = renames.renameAtomic(slot.path, file, "new");
    if (res.status === "done") {
      slot.state = "verified_discardable";
      return { kind: "created" };
    }
    if (res.status === "exists") throw new FileChangedError(file);
    if (res.status === "unsupported") {
      throw new AtomicExchangeUnsupportedError(file, res.reason);
    }
    throw new Error(`cannot replace ${file} (errno ${res.errno})`);
  }

  const preOpened = openRegularFd(file);
  if (!preOpened) throw new FileChangedError(file);
  let oldVer: string;
  try {
    if (!fdHasExactBytes(preOpened.fd, expectedBytes)) {
      throw new FileChangedError(file);
    }
    oldVer = versionFromStat(preOpened.stat);
  } finally {
    closeSync(preOpened.fd);
  }

  const res = renames.renameAtomic(slot.path, file, "swap");
  if (res.status === "done") {
    slot.state = "swapped_unverified";

    // Keep nothing slow between swap #1 and rollback swap #2: check `(dev, ino, size, mtimeNs)` first,
    // and only open + `pread` `slot.path` when metadata matched `oldVer`.
    let displacedInode: string;
    let matchesExpected: boolean;
    try {
      const displacedStat = lstatSync(slot.path, { bigint: true, throwIfNoEntry: false });
      if (!displacedStat || !displacedStat.isFile()) {
        throw new Error("displaced entry vanished or is not a regular file");
      }
      displacedInode = inodeFromStat(displacedStat);
      matchesExpected =
        versionFromStat(displacedStat) === oldVer && hasExactBytes(slot.path, expectedBytes);
    } catch (cause) {
      throw new UnverifiedRollbackError(
        `cannot verify displaced file after atomic swap on ${file}; recovery backup preserved at ${slot.path}`,
        { cause },
      );
    }

    if (matchesExpected) {
      slot.state = "verified_discardable";
      return { kind: "swapped", backupInode: displacedInode };
    }

    // Displaced content did not match `expected`: roll back ONLY if `file` still holds `ownInode`.
    if (regularFileInodeOf(file) === ownInode) {
      const rb = renames.renameAtomic(slot.path, file, "swap");
      if (rb.status !== "done") {
        if (
          rb.status === "refused" &&
          rb.errno === osConstants.errno.ENOENT &&
          lstatSync(file, { throwIfNoEntry: false }) === undefined
        ) {
          throw new FileChangedError(file, slot.path);
        }
        throw new UnverifiedRollbackError(
          `cannot roll back ${file} after concurrent edit (status ${rb.status}); displaced content preserved at ${slot.path}`,
        );
      }
      if (regularFileInodeOf(slot.path) === ownInode) {
        slot.state = "verified_discardable";
        throw new FileChangedError(file);
      }
      // A newer concurrent save `V2` replaced `ownInode` right before `rb`, so `rb` placed `V2` in `slot.path`.
      // Swap `V2` back to `file` if `file` currently holds `displacedInode`, leaving displaced `V1` in `slot.path`.
      if (regularFileInodeOf(file) === displacedInode) {
        renames.renameAtomic(slot.path, file, "swap");
      }
    }

    throw new FileChangedError(file, slot.path);
  }

  if (res.status === "exists") throw new FileChangedError(file);
  if (res.status === "unsupported") {
    throw new AtomicExchangeUnsupportedError(file, res.reason);
  }
  if (
    res.errno === osConstants.errno.ENOENT &&
    lstatSync(file, { throwIfNoEntry: false }) === undefined
  ) {
    throw new FileChangedError(file);
  }
  throw new Error(`cannot replace ${file} (errno ${res.errno})`);
}

/**
 * Writes a file in one step: whoever reads it, or finds it after a crash, has the old content or the new one. Links and
 * permissions stay, and a read-only file is an error.
 */
export async function replaceFile(
  file: string,
  content: Content,
  { expected, partsIn, beforeSwap }: ReplaceOptions = {},
): Promise<void> {
  const old = existing(file);
  const path = old?.path ?? file;
  const dir = partsIn ?? dirname(path);
  await mkdir(dirname(path), { recursive: true });
  await mkdir(dir, { recursive: true });
  clearParts(dir);
  const ownBytes = bytesOf(content);
  const usesSwapSlot = expected !== undefined && expected !== null;
  let staged: ExclusiveStagingHandle | undefined;
  try {
    staged = openExclusiveStagingFd(dir, usesSwapSlot);
    await Bun.write(Bun.file(staged.fd), content);
    if (old) fchmodSync(staged.fd, old.mode);
    if (beforeSwap) await beforeSwap();
    if (!fdHasExactBytes(staged.fd, ownBytes)) {
      throw new Error(`cannot replace ${path}: staged descriptor failed pre-publish check`);
    }
    if (process.platform === "win32") closeStagingHandle(staged);
    if (expected === undefined) {
      const cur = lstatSync(path, { throwIfNoEntry: false });
      if (cur && !cur.isFile()) {
        throw new Error(
          cur.isSymbolicLink()
            ? `${path} is a symbolic link (ELOOP)`
            : `${path} is not a regular file`,
        );
      }
      renameSync(staged.slot.path, path);
      staged.slot.state = "verified_discardable";
    } else {
      replaceExpected(staged.slot, staged.ownInode, path, expected);
    }
  } finally {
    closeStagingHandle(staged);
    cleanupSwapSlotIfSafe(staged?.slot);
  }
}

/** A file that was replaced, until somebody decides about the old one. */
export interface Replaced {
  /** Whether the file still has what was written. At once, so that nothing comes between this and what depends on it. */
  isUnchanged(): boolean;
  /**
   * Puts the old file back, which needs no space on the disk. Throws `FileChangedError` if somebody else has written to the
   * file since: what they wrote stays.
   */
  restore(): Promise<void>;
  /** Deletes the old file. */
  discard(): Promise<void>;
}

/** `replaceFile` for work on several files that happens as a whole or not at all: the old file is kept in `partsIn`. */
export async function exchangeFile(
  file: string,
  content: Content,
  { expected, partsIn }: { readonly expected: Content; readonly partsIn: string },
): Promise<Replaced> {
  const old = existing(file);
  if (!old) throw new FileChangedError(file);
  await mkdir(partsIn, { recursive: true });
  clearParts(partsIn);
  const ownBytes = bytesOf(content);
  let staged: ExclusiveStagingHandle | undefined;
  const discard = async () => {
    cleanupSwapSlotIfSafe(staged?.slot);
  };
  let swapped: ReplaceExpectedOutcome;
  try {
    staged = openExclusiveStagingFd(partsIn, true);
    await Bun.write(Bun.file(staged.fd), content);
    fchmodSync(staged.fd, old.mode);
    if (!fdHasExactBytes(staged.fd, ownBytes)) {
      throw new Error(`cannot replace ${old.path}: staged descriptor failed pre-publish check`);
    }
    if (process.platform === "win32") closeStagingHandle(staged);
    swapped = replaceExpected(staged.slot, staged.ownInode, old.path, expected);
  } catch (error) {
    closeStagingHandle(staged);
    await discard();
    throw error;
  } finally {
    closeStagingHandle(staged);
  }

  return {
    isUnchanged: () => hasExactBytes(old.path, ownBytes),
    async restore() {
      if (swapped.kind !== "swapped" || staged === undefined) {
        throw new UnverifiedRollbackError(`cannot restore ${old.path}: no backup available`);
      }
      replaceExpected(staged.slot, swapped.backupInode, old.path, content);
      await discard();
    },
    discard,
  };
}

function probeTargetBytes(file: string, bytes: Uint8Array): "missing" | "matching" | "different" {
  const entry = lstatSync(file, { throwIfNoEntry: false });
  if (!entry) return "missing";
  let target: string;
  if (entry.isSymbolicLink()) {
    try {
      target = realpathSync(file);
    } catch (error) {
      if (codeOf(error) === "ENOENT") return "missing";
      throw error;
    }
  } else {
    target = file;
  }
  const opened = openRegularFd(target);
  if (!opened) return "missing";
  try {
    return fdHasExactBytes(opened.fd, bytes) ? "matching" : "different";
  } finally {
    closeSync(opened.fd);
  }
}

/** Check permissions for a changed file or a deletion (null) before starting a batch. */
export async function assertWritable(file: string, content: Content | null): Promise<void> {
  if (content === null || probeTargetBytes(file, bytesOf(content)) !== "matching") existing(file);
}

export type WriteOutcome = "created" | "changed" | "unchanged";

/** `replaceFile`, unless the file is right already: writing it would wake up editors and watchers. */
export async function writeIfChanged(
  file: string,
  content: Content,
  options: ReplaceOptions = {},
): Promise<WriteOutcome> {
  const bytes = bytesOf(content);
  const probe = probeTargetBytes(file, bytes);
  if (probe === "matching") {
    clearParts(options.partsIn ?? dirname(file));
    return "unchanged";
  }
  await replaceFile(file, bytes, options);
  return probe === "missing" ? "created" : "changed";
}

/** Deletes a file that still has this content, and throws `FileChangedError` otherwise. A read-only file is an error. */
export function removeUnchanged(file: string, expected: Content): void {
  const expectedBytes = bytesOf(expected);
  const preOpen = openRegularFd(file);
  if (!preOpen) throw new FileChangedError(file);
  let matches: boolean;
  let preInode: string;
  let readOnlyMode: boolean;
  try {
    matches = fdHasExactBytes(preOpen.fd, expectedBytes);
    preInode = inodeFromStat(preOpen.stat);
    readOnlyMode = (preOpen.stat.mode & 0o222n) === 0n;
  } finally {
    closeSync(preOpen.fd);
  }
  if (!matches) throw new FileChangedError(file);
  if (readOnlyMode) throw new Error(`${file} is read-only`);
  if (regularFileInodeOf(file) === preInode) {
    try {
      accessSync(file, constants.W_OK);
    } catch (cause) {
      if (codeOf(cause) === "ENOENT") throw new FileChangedError(file);
      throw new Error(`${file} is read-only`, { cause });
    }
  }
  const beforeMove = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!beforeMove) throw new FileChangedError(file);
  if (!beforeMove.isFile()) throw new Error(`${file} is not a regular file`);

  let slot: SwapSlot | undefined;
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate: SwapSlot = {
      path: join(
        dirname(file),
        makeRecoveryBackupName(process.pid, attempt === 0 ? undefined : attempt),
      ),
      state: "unswapped_temp",
    };
    const moved = renames.renameAtomic(file, candidate.path, "new");
    if (moved.status === "exists") continue;
    if (moved.status === "unsupported") {
      throw new AtomicExchangeUnsupportedError(file, moved.reason);
    }
    if (moved.status !== "done") {
      if (moved.status === "refused" && moved.errno === osConstants.errno.ENOENT) {
        throw new FileChangedError(file);
      }
      throw new Error(`cannot stage removal of ${file} (errno ${moved.errno})`);
    }
    candidate.state = "swapped_unverified";
    slot = candidate;
    break;
  }
  if (slot === undefined) {
    throw new Error(`cannot stage removal of ${file}: exhausted recovery slot names`);
  }

  let isSame = false;
  try {
    isSame = hasExactBytes(slot.path, expectedBytes);
  } catch (cause) {
    throw new UnverifiedRollbackError(
      `cannot verify displaced file while removing ${file}; recovery backup preserved at ${slot.path}`,
      { cause },
    );
  }

  if (isSame) {
    slot.state = "verified_discardable";
    cleanupSwapSlotIfSafe(slot);
    return;
  }

  const back = renames.renameAtomic(slot.path, file, "new");
  if (back.status === "done") {
    slot.state = "verified_discardable";
    throw new FileChangedError(file);
  }
  if (back.status === "exists") {
    throw new FileChangedError(file, slot.path);
  }
  const reason =
    back.status === "refused" ? `errno ${back.errno}` : `atomic rename unsupported: ${back.reason}`;
  throw new UnverifiedRollbackError(
    `cannot restore ${file} (${reason}); displaced content preserved at ${slot.path}`,
  );
}

export interface WriteFileAtomicOptions {
  /** Folder where the temporary file is written first (must be on the same filesystem). Default: `dirname(file)`. */
  readonly tempDir?: string;
  /** File mode applied to a newly created file before atomic rename. Ignored when overwriting an existing file (its mode is preserved). */
  readonly mode?: number;
  /** Runs immediately after the temporary file is written and before the atomic rename. */
  readonly beforeRename?: Effect.Effect<void, PlatformError.PlatformError>;
}

/**
 * Atomically writes `content` to `file` using Effect `FileSystem`: creates the sibling temporary file
 * exclusively with restrictive `0o600` mode (`flag: "wx"`), applies the target mode before rename
 * (preserving symlink destination and existing file mode), and commits via atomic `rename`.
 * Temp-file write and rename execute inside `Effect.uninterruptible`; if commit fails, the temp file
 * is removed and any cleanup failure is combined into the returned failure cause.
 */
export const writeFileAtomic = Effect.fn("writeFileAtomic")(function* (
  file: string,
  content: Content,
  options: WriteFileAtomicOptions = {},
): Effect.fn.Return<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const lstat = yield* fs.lstat(file).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed(undefined),
    ),
  );
  const targetMeta =
    lstat === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const real = yield* fs.realPath(file);
          yield* fs.access(real, { writable: true });
          const info = yield* fs.stat(real);
          return { path: real, mode: info.mode & 0o7777 };
        });

  const targetPath = targetMeta?.path ?? file;
  const targetDir = path.dirname(targetPath);
  const stagingDir = options.tempDir ?? targetDir;

  yield* fs.makeDirectory(targetDir, { recursive: true });
  if (stagingDir !== targetDir) {
    yield* fs.makeDirectory(stagingDir, { recursive: true });
  }

  const bytes = bytesOf(content);
  const tempPath = path.join(
    stagingDir,
    `${TEMP_PART_PREFIX}${process.pid}-${crypto.randomUUID()}`,
  );

  yield* Effect.uninterruptible(
    Effect.gen(function* () {
      let committed = false;
      const writeAndCommit = Effect.gen(function* () {
        yield* fs.writeFile(tempPath, bytes, { flag: "wx", mode: 0o600 });
        const finalMode = targetMeta?.mode ?? options.mode;
        if (finalMode !== undefined && finalMode !== 0o600) {
          yield* fs.chmod(tempPath, finalMode);
        }
        if (options.beforeRename !== undefined) {
          yield* options.beforeRename;
        }
        yield* fs.rename(tempPath, targetPath);
        committed = true;
      });

      const mainExit = yield* Effect.exit(writeAndCommit);
      if (Exit.isSuccess(mainExit)) return;

      if (!committed) {
        const cleanupExit = yield* Effect.exit(fs.remove(tempPath, { force: true }));
        if (Exit.isFailure(cleanupExit)) {
          return yield* Effect.failCause(Cause.combine(mainExit.cause, cleanupExit.cause));
        }
      }
      return yield* Effect.failCause(mainExit.cause);
    }),
  );
});
