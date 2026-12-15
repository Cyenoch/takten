import { existsSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { ProblemError, type Project } from "@takten/tools-host";
import { Effect, Schema } from "effect";

import { resolveInsideProject } from "./i18n";

export const SUBPACKAGES_PLUGIN_USE = "@takten/build/subpackages";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const bytes = Schema.Int.check(Schema.isGreaterThan(0));

const subpackageName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][\w-]*$/, {
    message: "use letters, digits, - and _ starting with a letter or digit",
  }),
  Schema.makeFilter((raw) =>
    raw === "main" || raw === "total"
      ? '"main" and "total" are reserved for targets.<target>.budgets/limits'
      : true,
  ),
);

export const SubpackagesConfigSchema = Schema.Struct({
  /** Code entry modules (relative to project root) split out of the main mini-game bundle into `subpackages/<name>/game.js`. */
  entries: Schema.Record(subpackageName, nonEmpty).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  /** Per-subpackage size target in bytes (exceeding emits a warning). */
  budgets: Schema.Record(subpackageName, bytes).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  /** Per-subpackage hard size limit in bytes (exceeding fails the build). */
  limits: Schema.Record(subpackageName, bytes).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
});

export type SubpackagesConfig = Schema.Schema.Type<typeof SubpackagesConfigSchema>;

export interface ResolvedCodeSubpackages {
  /** Validated subpackage name -> absolute path of its entry module on disk, sorted by subpackage name. */
  readonly entries: Readonly<Record<string, string>>;
  /** Validated subpackage name -> normalized project-relative path, sorted by subpackage name. */
  readonly relativeEntries: Readonly<Record<string, string>>;
  /** Validated subpackage name -> byte budget. */
  readonly budgets: Readonly<Record<string, number>>;
  /** Validated subpackage name -> hard byte limit. */
  readonly limits: Readonly<Record<string, number>>;
}

const decodeConfig = Schema.decodeUnknownSync(SubpackagesConfigSchema);

function subpackageProblem(message: string, path = "/plugins"): ProblemError {
  return new ProblemError(`[subpackages] takten.json: ${message}`, [
    {
      severity: "error",
      code: "subpackages",
      file: "takten.json",
      path,
      message,
    },
  ]);
}

/** Resolves and validates `@takten/build/subpackages` configuration for `project`. */
export function resolveCodeSubpackages(project: Project): ResolvedCodeSubpackages {
  const entries: Record<string, string> = {};
  const relativeEntries: Record<string, string> = {};
  const budgets: Record<string, number> = {};
  const limits: Record<string, number> = {};

  const pluginBlocks = project.config.plugins.filter(
    (entry) => entry.use === SUBPACKAGES_PLUGIN_USE,
  );
  if (pluginBlocks.length === 0) {
    return { entries, relativeEntries, budgets, limits };
  }

  for (const block of pluginBlocks) {
    let parsed: SubpackagesConfig;
    try {
      parsed = decodeConfig(block.config);
    } catch (cause) {
      throw subpackageProblem(cause instanceof Error ? cause.message : String(cause));
    }

    for (const [name, rawRel] of Object.entries(parsed.entries).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      if (Object.hasOwn(entries, name)) {
        throw subpackageProblem(`duplicate code entry for subpackage "${name}"`);
      }
      if (project.config.subpackages[name]?.remote === true) {
        throw subpackageProblem(
          `subpackage "${name}" is marked "remote: true" and cannot contain executable code`,
        );
      }
      const abs = resolveInsideProject(project, rawRel, "subpackages");
      if (!existsSync(abs) || !statSync(abs).isFile()) {
        throw subpackageProblem(`subpackage "${name}" entry "${rawRel}" does not exist`);
      }
      entries[name] = abs;
      relativeEntries[name] = posix.normalize(rawRel.replaceAll("\\", "/"));
    }

    for (const [name, value] of Object.entries(parsed.budgets)) {
      if (Object.hasOwn(budgets, name)) {
        throw subpackageProblem(`duplicate budget for subpackage "${name}"`);
      }
      budgets[name] = value;
    }

    for (const [name, value] of Object.entries(parsed.limits)) {
      if (Object.hasOwn(limits, name)) {
        throw subpackageProblem(`duplicate limit for subpackage "${name}"`);
      }
      limits[name] = value;
    }
  }

  const knownLocal = new Set([
    ...Object.keys(entries),
    ...Object.entries(project.config.subpackages)
      .filter(([, cfg]) => !cfg.remote)
      .map(([name]) => name),
  ]);

  for (const [field, map] of [
    ["budgets", budgets],
    ["limits", limits],
  ] as const) {
    for (const name of Object.keys(map)) {
      if (project.config.subpackages[name]?.remote === true) {
        throw subpackageProblem(
          `remote subpackage "${name}" cannot be configured in subpackages.${field}`,
        );
      }
      if (!knownLocal.has(name)) {
        throw subpackageProblem(`unknown local subpackage "${name}" in subpackages.${field}`);
      }
    }
  }

  return { entries, relativeEntries, budgets, limits };
}

/** Generates the `.takten/subpackages.ts` (`@project/subpackages`) source module. */
export function generateSubpackagesModule(
  project: Project,
  entries: Readonly<Record<string, string>>,
): string {
  const engineDir = join(project.root, ".takten");
  const sorted = Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length === 0) {
    return `// Generated by @takten/build/subpackages; do not edit.
import { getSubpackage } from "@takten/build/runtime";

export type CodeSubpackageMap = Record<never, never>;
export type CodeSubpackageName = keyof CodeSubpackageMap;

export function requireSubpackage<K extends CodeSubpackageName>(name: K): CodeSubpackageMap[K] {
  return getSubpackage<CodeSubpackageMap[K]>(name);
}

export const subpackages: CodeSubpackageMap = {};
`;
  }

  const typeImports = sorted.map(([, absPath], index) => {
    const rel = relative(engineDir, absPath)
      .replaceAll("\\", "/")
      .replace(/\.[cm]?[jt]sx?$/, "");
    const spec = rel.startsWith(".") ? rel : `./${rel}`;
    return `import type * as Subpkg_${index} from ${JSON.stringify(spec)};`;
  });
  const mapEntries = sorted.map(
    ([name], index) => `  readonly ${JSON.stringify(name)}: typeof Subpkg_${index};`,
  );
  const proxyEntries = sorted.map(
    ([name], index) =>
      `  ${JSON.stringify(name)}: createSubpackageProxy<typeof Subpkg_${index}>(${JSON.stringify(name)}),`,
  );

  return `// Generated by @takten/build/subpackages; do not edit.
import { createSubpackageProxy, getSubpackage } from "@takten/build/runtime";
${typeImports.join("\n")}

export interface CodeSubpackageMap {
${mapEntries.join("\n")}
}

export type CodeSubpackageName = keyof CodeSubpackageMap;

export function requireSubpackage<K extends CodeSubpackageName>(name: K): CodeSubpackageMap[K] {
  return getSubpackage<CodeSubpackageMap[K]>(name);
}

export const subpackages: CodeSubpackageMap = {
${proxyEntries.join("\n")}
};
`;
}

/** Entry wrapper script evaluated when a mini-game host loads `subpackages/<name>/game.js`. */
export function miniGameSubpackageEntry(name: string, entryAbsPath: string): string {
  return `import { registerSubpackageModule } from "@takten/build/runtime";
import * as subpkg from ${JSON.stringify(entryAbsPath)};
registerSubpackageModule(${JSON.stringify(name)}, subpkg);
`;
}
