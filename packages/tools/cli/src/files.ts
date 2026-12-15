import { stat } from "node:fs/promises";
import { CliUsageError } from "@takten/tools-host";
import { Effect } from "effect";

async function kindOf(path: string): Promise<"file" | "folder" | undefined> {
  try {
    return (await stat(path)).isDirectory() ? "folder" : "file";
  } catch (error) {
    if (["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
      return undefined;
    }
    throw error;
  }
}

/** A file named on the command line. */
export const readInputEffect = (path: string): Effect.Effect<Uint8Array<ArrayBuffer>, unknown> =>
  Effect.gen(function* () {
    const kind = yield* Effect.tryPromise({
      try: () => kindOf(path),
      catch: (error) => error,
    });
    if (kind !== "file") {
      return yield* new CliUsageError({
        message: `${path} ${kind ? "is a folder" : "does not exist"}`,
      });
    }
    return yield* Effect.tryPromise({
      try: () => Bun.file(path).bytes(),
      catch: (error) => error,
    });
  });

/** Before work whose result goes to `path`. */
export const assertNoFolderEffect = (flag: string, path: string): Effect.Effect<void, unknown> =>
  Effect.gen(function* () {
    const kind = yield* Effect.tryPromise({
      try: () => kindOf(path),
      catch: (error) => error,
    });
    if (kind === "folder") {
      return yield* new CliUsageError({ message: `${flag}: ${path} is a folder` });
    }
  });
