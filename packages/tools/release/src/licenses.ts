import { existsSync } from "node:fs";
import { extname, resolve } from "node:path";
import { scanAssets } from "@takten/build";
import {
  configFile,
  ENGINE_ROOT,
  matchesAny,
  readContainedFileUtf8,
  resolveContainedFileResult,
  type Project,
} from "@takten/tools-host";
import { Effect, FileSystem, Result } from "effect";

import { dependenciesOf, type Dependency } from "./dependencies";
import { errorMessage, LicensesError, type ReleaseError } from "./errors";

/** Where a game finds the texts, next to `index.html` or `game.js`. */
export const LICENSES_FILE = "licenses.txt";

export interface Licenses {
  readonly text: string;
  /** What has no licence text. A release must not have any. */
  readonly missing: readonly string[];
}

const FONTS = new Set([".ttf", ".otf", ".woff", ".woff2"]);

const section = (title: string, texts: readonly string[]): string =>
  [title, "=".repeat(title.length), ...texts.map((text) => text.trim())].join("\n\n");

const projectText = (project: Project, file: string) =>
  Effect.gen(function* () {
    const resolved = resolveContainedFileResult(project.root, file, {
      allowBackslash: true,
      field: "licenses",
    });
    if (Result.isFailure(resolved)) {
      const { reason, details } = resolved.failure;
      if (reason === "not-found") {
        return yield* new LicensesError({
          reason: `${configFile(project.root)} names the licence file ${file}, which is missing or empty`,
        });
      }
      if (reason === "symlink-path") {
        return yield* new LicensesError({
          reason: `${configFile(project.root)} names the licence file ${file}, refusing symbolic link`,
        });
      }
      if (reason === "outside-root") {
        return yield* new LicensesError({
          reason: `${configFile(project.root)} names the licence file ${file}, which resolves outside the project root`,
        });
      }
      if (reason === "not-a-file") {
        return yield* new LicensesError({
          reason: `${configFile(project.root)} names the licence file ${file}, which must be a regular file`,
        });
      }
      return yield* new LicensesError({
        reason: `cannot inspect ${file}: ${details}`,
      });
    }
    const raw = yield* Effect.try({
      try: () => readContainedFileUtf8(resolved.success.realPath),
      catch: (cause) =>
        new LicensesError({
          reason: `cannot read ${resolved.success.absPath}: ${errorMessage(cause)}`,
          cause,
        }),
    });
    const text = raw.trim();
    if (text !== "") return text;
    return yield* new LicensesError({
      reason: `${configFile(project.root)} names the licence file ${file}, which is missing or empty`,
    });
  });

const withProjectTexts = (project: Project, dependency: Dependency) =>
  Effect.gen(function* () {
    const file = project.config.licenses.packages[dependency.name];
    if (file === undefined) return dependency;
    const extra = yield* projectText(project, file);
    return { ...dependency, texts: [...dependency.texts, extra] };
  });

/** One section per licence file, with the assets it covers. */
const assetSections = (project: Project) =>
  Effect.gen(function* () {
    const { assets: rules } = project.config.licenses;
    const covered = new Map<string, string[]>(rules.map(({ file }) => [file, []]));
    const uncovered: string[] = [];
    for (const { path: asset } of scanAssets(project)) {
      const rule = rules.find(({ include }) => matchesAny(include, asset));
      if (rule) covered.get(rule.file)?.push(asset);
      else uncovered.push(asset);
    }
    const sections: string[] = [];
    for (const [file, paths] of covered) {
      if (paths.length === 0) {
        return yield* new LicensesError({
          reason: `${configFile(project.root)}: no asset is covered by the licence file ${file}; its patterns match nothing that an earlier one does not`,
        });
      }
      sections.push(section(`Assets: ${paths.join(", ")}`, [yield* projectText(project, file)]));
    }
    return { sections, uncovered };
  });

/**
 * What has to go with a copy of the game: the licences of npm packages with code in it, of code the engine ported, and
 * of the assets the project names. `modules` are the source files with code in the scripts. The same sources give the
 * same text.
 */
export const collectLicenses: (
  project: Project,
  modules: readonly string[],
) => Effect.Effect<Licenses, LicensesError | ReleaseError, FileSystem.FileSystem> = Effect.fn(
  "Release.collectLicenses",
)(function* (project: Project, modules: readonly string[]) {
  const fs = yield* FileSystem.FileSystem;
  const rawDependencies = yield* dependenciesOf(modules);
  const dependencies = yield* Effect.forEach(
    rawDependencies,
    (found) => withProjectTexts(project, found),
    { concurrency: "unbounded" },
  );
  const { sections, uncovered } = yield* assetSections(project);
  const bundledNotice = resolve(import.meta.dir, "../THIRD_PARTY_NOTICES.md");
  const monorepoNotice = resolve(ENGINE_ROOT, "../THIRD_PARTY_NOTICES.md");
  const noticePath = existsSync(bundledNotice) ? bundledNotice : monorepoNotice;
  const engine = yield* fs
    .readFileString(noticePath)
    .pipe(
      Effect.mapError(
        (cause) =>
          new LicensesError({ reason: `cannot read ${noticePath}: ${errorMessage(cause)}`, cause }),
      ),
    );
  const missing = [
    ...dependencies
      .filter(({ texts }) => texts.length === 0)
      .map(
        ({ name, version, license }) =>
          `the package ${name} ${version} (${license ?? "no licence declared"}) is in the game and has no licence file; name one in "licenses.packages"`,
      ),
    ...uncovered
      .filter((path) => FONTS.has(extname(path).toLowerCase()))
      .map((path) => `the font ${path} has no licence; name its file in "licenses.assets"`),
  ];
  const packages = dependencies.map(({ name, version, license, texts }) =>
    section(`${name} ${version} (${license ?? "no licence declared"})`, texts),
  );
  return {
    text: `${[...packages, engine.trim(), ...sections].join("\n\n\n")}\n`,
    missing,
  };
});
