import { Effect, FileSystem } from "effect";

import { digestArchive, fetchArchive, readArchive, unpackArchive } from "./archives";
import { toolchain } from "./digests";
import { digestFolder, expectFiles } from "@takten/tools-host/fileDigests";

/** Puts the SDK's TypeScript sources from the verified core archive where `tsconfig.json` looks for them. */
export const unpackDevkit = Effect.fn("unpackDevkit")(function* (
  cache: string,
  fallbackArchiveCache?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const core = (yield* toolchain).core;
  const bytes = yield* readArchive(core, cache).pipe(
    Effect.catchTag("NoArchiveError", () =>
      fallbackArchiveCache && fallbackArchiveCache !== cache
        ? readArchive(core, fallbackArchiveCache).pipe(
            Effect.catchTag("NoArchiveError", () => fetchArchive(core, cache)),
          )
        : fetchArchive(core, cache),
    ),
  );
  const expected = new Map(
    [...(yield* digestArchive(bytes))]
      .filter(([path]) => path.startsWith("api/"))
      .map(([path, digest]) => [path.slice("api/".length), digest] as const),
  );
  const target = `${cache}/api`;
  const matches = digestFolder(target).pipe(
    Effect.flatMap((actual) => expectFiles(target, actual, expected)),
  );
  if (yield* Effect.isSuccess(matches)) return;
  yield* fs.makeDirectory(cache, { recursive: true });
  const temporary = yield* fs.makeTempDirectoryScoped({ directory: cache, prefix: "devkit-" });
  yield* unpackArchive(bytes, temporary, ["api/**"]);
  yield* fs.remove(target, { recursive: true, force: true });
  // A check that runs at the same time may have put it there first.
  yield* fs.rename(`${temporary}/api`, target).pipe(Effect.catch(() => matches));
}, Effect.scoped);
