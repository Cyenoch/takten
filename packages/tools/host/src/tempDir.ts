import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, FileSystem, type PlatformError, type Scope } from "effect";

/** Exit codes that POSIX shells use for termination signals. */
const SIGNALS = [
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const;

const undos = new Set<() => void>();

const undoAll = () => {
  // LIFO order: e.g. close browsers before removing the profile folder they write to.
  for (const undo of [...undos].reverse()) undo();
};

const listeners = SIGNALS.map(([signal, code]) => ({
  signal,
  end: () => {
    if (process.listenerCount(signal) === 1) process.exit(code);
  },
}));

/**
 * Registers a synchronous cleanup callback for process exit, including Ctrl-C (`SIGINT`), `SIGTERM`, and `SIGHUP`.
 * Returns a disposer that unregisters the callback; call it as soon as the resource is cleaned up.
 */
export function atExit(undo: () => void): () => void {
  if (undos.size === 0) {
    process.on("exit", undoAll);
    // Without a listener, a signal skips "exit". Prepend so a command's own `once` handler still runs.
    for (const { signal, end } of listeners) process.prependListener(signal, end);
  }
  undos.add(undo);
  return () => {
    if (!undos.delete(undo) || undos.size > 0) return;
    process.off("exit", undoAll);
    for (const { signal, end } of listeners) process.off(signal, end);
  };
}

export interface TemporaryFolder extends AsyncDisposable {
  readonly path: string;
}

/** Temporary folder removed on `await using` disposal and on abrupt process termination signals. */
export async function temporaryFolder(prefix: string): Promise<TemporaryFolder> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  const forget = atExit(() => rmSync(path, { recursive: true, force: true }));
  return {
    path,
    async [Symbol.asyncDispose]() {
      await rm(path, { recursive: true, force: true });
      forget();
    },
  };
}

export interface TemporaryFolderOptions {
  /** Parent directory for the temporary folder. Defaults to the OS temp directory. */
  readonly directory?: string;
}

/**
 * Creates a temporary directory bound to the caller's `Scope` via Effect `FileSystem`.
 * The directory is removed recursively when the scope closes (on normal exit, failure, or interruption).
 */
export const temporaryFolderScoped = (
  prefix: string,
  options?: TemporaryFolderOptions,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* Effect.acquireRelease(
      fs.makeTempDirectory({
        prefix,
        ...(options?.directory !== undefined ? { directory: options.directory } : {}),
      }),
      (dir) =>
        fs
          .remove(dir, { recursive: true, force: true })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning(`Failed to remove temporary directory "${dir}": ${String(error)}`),
            ),
          ),
    );
  });
