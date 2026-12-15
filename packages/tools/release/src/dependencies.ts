import { dirname, join } from "node:path";
import { Effect, FileSystem } from "effect";

import { errorMessage, ReleaseError } from "./errors";

export interface Dependency {
  readonly name: string;
  readonly version: string;
  readonly license: string | null;
  /** The texts of its licence files. */
  readonly texts: readonly string[];
}

interface PackageJson {
  readonly name?: unknown;
  readonly version?: unknown;
  readonly license?: unknown;
}

const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)(?:[.-].*)?$/i;

const readPackage = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = join(dir, "package.json");
    const hasPkg = yield* fs
      .exists(file)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({ reason: `cannot inspect ${file}: ${errorMessage(cause)}`, cause }),
        ),
      );
    if (!hasPkg) return undefined;
    const raw = yield* fs
      .readFileString(file)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({ reason: `cannot read ${file}: ${errorMessage(cause)}`, cause }),
        ),
      );
    const { name, version, license } = yield* Effect.try({
      try: () => JSON.parse(raw) as PackageJson,
      catch: (cause) =>
        new ReleaseError({ reason: `cannot parse ${file}: ${errorMessage(cause)}`, cause }),
    });
    // Packages have more of these in subfolders, to tell Node the module format.
    if (typeof name !== "string" || typeof version !== "string") return undefined;
    const entries = yield* fs
      .readDirectoryEntries(dir)
      .pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({ reason: `cannot read ${dir}: ${errorMessage(cause)}`, cause }),
        ),
      );
    const files = entries
      .filter((entry) => entry.type === "File" && LICENSE_FILE.test(entry.name))
      .map((entry) => entry.name)
      .sort();
    const texts = yield* Effect.forEach(files, (textFile) =>
      fs.readFileString(join(dir, textFile)).pipe(
        Effect.mapError(
          (cause) =>
            new ReleaseError({
              reason: `cannot read ${join(dir, textFile)}: ${errorMessage(cause)}`,
              cause,
            }),
        ),
      ),
    );
    return {
      name,
      version,
      license: typeof license === "string" ? license : null,
      texts,
    } satisfies Dependency;
  });

/** The npm packages that these source files belong to, sorted. Files outside of node_modules are the game and the engine. */
export const dependenciesOf: (
  modules: readonly string[],
) => Effect.Effect<Dependency[], ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.dependenciesOf",
)(function* (modules: readonly string[]) {
  const found = new Map<string, Dependency>();
  const seen = new Set<string>();
  for (const module of modules) {
    if (!module.includes("/node_modules/")) continue;
    for (let dir = dirname(module); !dir.endsWith("/node_modules"); dir = dirname(dir)) {
      if (seen.has(dir)) break;
      seen.add(dir);
      const dependency = yield* readPackage(dir);
      if (!dependency) continue;
      found.set(`${dependency.name}@${dependency.version}`, dependency);
      break;
    }
  }
  return [...found].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, dependency]) => dependency);
});
