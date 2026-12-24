import { existsSync, statSync } from "node:fs";
import { join, posix, relative } from "node:path";
import { ProblemError, type MiniGameTarget, type Project } from "@takten/tools-host";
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

const wasmAssignments = Schema.Record(
  subpackageName,
  Schema.NonEmptyArray(
    Schema.String.check(
      Schema.isPattern(/^wasm\/[^/\\*?[\]{}]+\.wasm$/, {
        message: "expected an exact imported key such as wasm/physics.wasm",
      }),
    ),
  ),
).check(Schema.isMinProperties(1));

export const SubpackagesConfigSchema = Schema.Struct({
  /** Code entry modules (relative to project root) split out of the main mini-game bundle into `subpackages/<name>/game.js`. */
  entries: Schema.Record(subpackageName, nonEmpty).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed({})),
  ),
  /** Exact imported keys by target and dedicated local package. */
  wasm: Schema.optionalKey(
    Schema.Struct({
      wechat: Schema.optionalKey(wasmAssignments),
      douyin: Schema.optionalKey(wasmAssignments),
    })
      .check(Schema.isMinProperties(1))
      .annotate({
        description:
          'Map wechat or douyin to local packages of imported modules, e.g. {"wechat":{"physics":["wasm/physics.wasm"]}}. Use exact keys. The first load downloads the package.',
      }),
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
  /** Logical module key to its dedicated local package, per host. */
  readonly wasm: Readonly<Record<MiniGameTarget, ReadonlyMap<string, string>>>;
  /** Validated subpackage name -> byte budget. */
  readonly budgets: Readonly<Record<string, number>>;
  /** Validated subpackage name -> hard byte limit. */
  readonly limits: Readonly<Record<string, number>>;
}

const decodeConfig = Schema.decodeUnknownSync(SubpackagesConfigSchema, {
  onExcessProperty: "error",
});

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

  const wasm = { wechat: new Map<string, string>(), douyin: new Map<string, string>() };
  const pluginBlocks = project.config.plugins.filter(
    (entry) => entry.use === SUBPACKAGES_PLUGIN_USE,
  );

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

    for (const target of ["wechat", "douyin"] as const) {
      const owners = wasm[target];
      for (const [name, keys] of Object.entries(parsed.wasm?.[target] ?? {})) {
        for (const key of keys) {
          const other = owners.get(key);
          if (other !== undefined)
            throw subpackageProblem(
              `${target}: duplicate WASM assignment "${key}" in "${other}" and "${name}"`,
            );
          owners.set(key, name);
        }
      }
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

  for (const [target, owners] of Object.entries(wasm)) {
    for (const [key, name] of owners) {
      if (Object.hasOwn(entries, name) || Object.hasOwn(project.config.subpackages, name)) {
        throw subpackageProblem(
          `${target}: WASM "${key}" needs a dedicated local package. "${name}" is already a code, asset or remote subpackage`,
        );
      }
      knownLocal.add(name);
    }
  }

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

  return { entries, relativeEntries, wasm, budgets, limits };
}

export function runtimeSubpackage(project: Project, config: ResolvedCodeSubpackages): string {
  const reserved = new Set(
    [
      ...Object.keys(project.config.subpackages),
      ...Object.keys(config.entries),
      ...config.wasm.wechat.values(),
      ...config.wasm.douyin.values(),
    ].map((name) => name.toLowerCase()),
  );
  let name = "runtime";
  for (let suffix = 2; reserved.has(name); suffix++) name = "runtime-" + suffix;
  return name;
}

/** Local roots shared by the host manifest and size accounting. */
export function localSubpackages(
  project: Project,
  target: MiniGameTarget,
  config: ResolvedCodeSubpackages,
): string[] {
  return [
    runtimeSubpackage(project, config),
    ...new Set([
      ...Object.entries(project.config.subpackages)
        .filter(([, cfg]) => !cfg.remote)
        .map(([name]) => name),
      ...Object.keys(config.entries),
      ...config.wasm[target].values(),
    ]),
  ];
}

export function assignedWasm(
  config: ResolvedCodeSubpackages,
  target: MiniGameTarget,
  used: ReadonlyMap<string, unknown>,
) {
  const assignments = config.wasm[target];
  for (const [key, name] of assignments) {
    if (!used.has(key))
      throw subpackageProblem(
        `${target}: subpackage "${name}" assigns "${key}" but the game does not use this WASM import`,
      );
  }
  return assignments;
}

/** Generates the `.takten/subpackages.ts` (`@project/subpackages`) source module. */
export function generateSubpackagesModule(
  project: Project,
  entries: Readonly<Record<string, string>>,
): string {
  const header = `// Generated by @takten/build/subpackages; do not edit.
// For imported WASM, set config.wasm.wechat or config.wasm.douyin to { "physics": ["wasm/physics.wasm"] }.
// Platform.loadWasm downloads the dedicated local package on first use. The API below is for code entries.`;
  const engineDir = join(project.root, ".takten");
  const sorted = Object.entries(entries).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (sorted.length === 0) {
    return `${header}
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

  return `${header}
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
