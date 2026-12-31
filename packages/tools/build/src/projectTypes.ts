import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { unlink } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { deflateSync } from "node:zlib";
import { machineTypes } from "@takten/animation/documents";
import { wfcTypes } from "@takten/procgen/documents";
import {
  engineTypePackages,
  generateProjectTaktenSchema,
  isMiniGameTarget,
  sha256Hex,
  PLATFORM_TARGETS,
  writeIfChanged,
  type FileChange,
  type Project,
  type Target,
} from "@takten/tools-host";
import { Effect } from "effect";

import { scenesInSubpackages, type AssetsService } from "./assets";
import { generatedModule } from "./engineResolver";
import { GAME_LIBRARY } from "./newerCode";
import { compileProjectMigrations } from "./migrations";
import type { NamedAsset } from "./runtime/createGameApp";
import type { CompiledDocuments } from "./sceneCompiler";
import { compileProjectShaders, type CompiledProjectShaders } from "./shaders";
import { resolveBuildSibling, resolveBuildTypeEntry } from "./sibling";
import { resolveCodeSubpackages } from "./subpackages";

/** Project input categories that generated `.takten/` outputs can depend on. */
export type TypeGenInput =
  | "code"
  | "documents"
  | "assetPaths"
  | "assetContent"
  | "wfc"
  | "tables"
  | "locales"
  | "migrations"
  | "shaders"
  | "engine";

/** Input categories (other than direct `.takten/*` reconciliation) that generators can declare. */
export type GeneratorInput = Exclude<TypeGenInput, "engine">;

export const ALL_GENERATOR_INPUTS: readonly GeneratorInput[] = [
  "code",
  "documents",
  "assetPaths",
  "assetContent",
  "wfc",
  "tables",
  "locales",
  "migrations",
  "shaders",
];

/** Independently runnable `.takten/` generator targets. */
export type TypeGenTarget =
  "configs" | "assets" | "wfc" | "documents" | "modules" | "migrations" | "shaders";

export const ALL_TYPE_TARGETS: ReadonlySet<TypeGenTarget> = new Set([
  "configs",
  "assets",
  "wfc",
  "documents",
  "modules",
  "migrations",
  "shaders",
]);

export interface TypeGeneratorDeclaration {
  /** Input categories (other than direct `.takten/*` reconciliation) that invalidate this generator. */
  readonly inputs: readonly GeneratorInput[];
  /** Whether this generator owns a project-relative `.takten/*` path. */
  readonly owns: (file: string) => boolean;
}

/**
 * Declares which inputs affect each built-in `.takten/` generator output.
 * Plugin-supplied modules and import steps declare their own `inputs` in addition to `modules.inputs`.
 */
export const TYPE_GENERATORS: Readonly<Record<TypeGenTarget, TypeGeneratorDeclaration>> = {
  configs: {
    inputs: ["code"],
    owns: (file) =>
      file === ".takten/env.d.ts" ||
      file === ".takten/.forbidden/effect.ts" ||
      file === ".takten/types/game/env.d.ts" ||
      file === ".takten/types/server/env.d.ts" ||
      file === ".takten/game/env.d.ts" ||
      file === ".takten/takten.schema.json" ||
      (file.startsWith(".takten/tsconfig.") && file.endsWith(".json")),
  },
  assets: {
    inputs: ["assetPaths"],
    owns: (file) => file === ".takten/assets.d.ts",
  },
  wfc: {
    inputs: ["wfc"],
    owns: (file) => file === ".takten/wfc.d.ts",
  },
  documents: {
    inputs: ["code", "documents"],
    owns: (file) =>
      file === ".takten/documents.ts" ||
      file === ".takten/prefabs.ts" ||
      file === ".takten/presentation.ts" ||
      file === ".takten/animation.d.ts" ||
      file === ".takten/scene.schema.json" ||
      file === ".takten/prefab.schema.json",
  },
  modules: {
    inputs: ["code", "tables", "locales"],
    owns: (file) =>
      file.startsWith(".takten/") &&
      !file.startsWith(".takten/.") &&
      file.endsWith(".ts") &&
      !file.endsWith(".d.ts") &&
      file !== ".takten/documents.ts" &&
      file !== ".takten/prefabs.ts" &&
      file !== ".takten/presentation.ts" &&
      file !== ".takten/migrations.gen.ts" &&
      file !== ".takten/shaders.gen.ts",
  },
  migrations: {
    inputs: ["migrations"],
    owns: (file) => file === ".takten/migrations.gen.ts",
  },
  shaders: {
    inputs: ["shaders"],
    owns: (file) => file === ".takten/shaders.gen.ts",
  },
};

export interface SelectTypeTargetsOptions {
  readonly inputs: ReadonlySet<TypeGenInput>;
  readonly engineFiles: readonly string[];
  readonly moduleInputs?: ReadonlySet<GeneratorInput>;
}

/** Routes a set of changed input categories and `.takten/*` paths to only the affected generator targets. */
export function selectTypeTargets({
  inputs,
  engineFiles,
  moduleInputs,
}: SelectTypeTargetsOptions): ReadonlySet<TypeGenTarget> {
  if (inputs.has("engine") && (engineFiles.length === 0 || engineFiles.includes(".takten"))) {
    return ALL_TYPE_TARGETS;
  }
  const selected = new Set<TypeGenTarget>();
  for (const target of ALL_TYPE_TARGETS) {
    const decl = TYPE_GENERATORS[target];
    if (
      engineFiles.some(decl.owns) ||
      decl.inputs.some((dep) => inputs.has(dep)) ||
      (target === "modules" &&
        moduleInputs !== undefined &&
        [...moduleInputs].some((dep) => inputs.has(dep)))
    ) {
      selected.add(target);
    }
  }
  return selected;
}

const ENV_TYPES = realpathSync(join(import.meta.dir, "../types/game.d.ts")).replaceAll("\\", "/");
const SERVER_ENV_TYPES = realpathSync(join(import.meta.dir, "../types/server.d.ts")).replaceAll(
  "\\",
  "/",
);

/** A font can be one of the system's, and a file can be followed by options: `body.ttf#bold=body-bold.ttf`. */
const fontTypes = (paths: readonly string[]): string[] => [
  "`system:${string}`",
  ...paths.flatMap((path) => [JSON.stringify(path), `\`${templateText(path)}#\${string}\``]),
];

/** `text` inside a template literal. */
const templateText = (text: string): string => text.replace(/[`\\]|\$\{/g, "\\$&");

/** `glow.shader.json` is an asset of kind `shader`; these kinds also take definitions written in code. */
const DOCUMENT = /\.([a-z][a-z0-9-]*)\.json$/;

/** Fills the `AssetPathMap` of `@takten/assets`, which makes a wrong path a type error. */
function assetTypes(
  assets: AssetsService,
  project: Project,
  all: readonly string[],
  onUnreadable?: Parameters<AssetsService["kinds"]>[1],
): string {
  const kinds = new Map<string, string[]>();
  const add = (kind: string, types: readonly string[]) =>
    kinds.set(kind, [...(kinds.get(kind) ?? []), ...types]);
  for (const [kind, paths] of assets.kinds(project, onUnreadable)) {
    add(kind, kind === "font" ? fontTypes(paths) : paths.map((path) => JSON.stringify(path)));
  }
  for (const path of all) {
    const kind = DOCUMENT.exec(path)?.[1];
    if (kind === undefined) continue;
    if (!kinds.has(kind)) add(kind, ["`inline:${string}`"]);
    add(kind, [JSON.stringify(path)]);
  }
  const members = [...kinds].map(([kind, types]) => {
    const union = types.length === 0 ? " never" : types.map((t) => `\n      | ${t}`).join("");
    return `    ${JSON.stringify(kind)}:${union};`;
  });
  return `// Generated from the assets folder; do not edit.
import "@takten/assets";

declare module "@takten/assets" {
  interface AssetPathMap {
${members.join("\n")}
  }
}
`;
}

/** Gets each file of `.takten` that was created, changed or deleted, right after that succeeded. */
export type RecordChange = (change: FileChange) => void;

/** Writes `.takten/<name>` and records it if its bytes differed. */
async function writeRecorded(
  project: Project,
  name: string,
  text: string,
  record: RecordChange,
): Promise<void> {
  const outcome = await writeIfChanged(join(project.root, ".takten", name), text);
  if (outcome !== "unchanged") record({ file: `.takten/${name}`, kind: outcome });
}

/** Deletes a single tool-owned file inside `.takten/` without ever recursing into directories or touching user files. */
async function unlinkOwnedFile(
  project: Project,
  name: string,
  record: RecordChange,
): Promise<void> {
  const target = join(project.root, ".takten", name);
  const stats = lstatSync(target, { throwIfNoEntry: false });
  if (!stats || stats.isDirectory()) return;
  await unlink(target);
  record({ file: `.takten/${name}`, kind: "deleted" });
}

/** Only for projects that have such files, because the types import `@takten/procgen`. */
async function writeWfcTypes(
  project: Project,
  all: readonly string[],
  record: RecordChange,
): Promise<void> {
  const paths = all.filter((path) => path.endsWith(".wfc.json"));
  if (paths.length === 0) {
    await unlinkOwnedFile(project, "wfc.d.ts", record);
    return;
  }
  const texts = paths.map(
    async (path) => [path, await Bun.file(join(project.assetsDir, path)).text()] as const,
  );
  await writeRecorded(project, "wfc.d.ts", wfcTypes(new Map(await Promise.all(texts))), record);
}

export interface GeneratedDocuments extends CompiledDocuments {
  readonly presentationModule?: string;
  readonly preparationGroups?: readonly import("./presentation").PreparationGroup[];
  /** Composition, particle and curve documents from this exact generation. */
  readonly effectFiles: ReadonlyMap<string, string>;
  /** Input paths of the registry bundle, for type freshness checks. */
  readonly authoringSources: readonly string[];
  readonly playedByCode: readonly NamedAsset[];
  /** Immutable generated `@project/*` module texts produced by this batch. */
  readonly modules?: ReadonlyMap<string, string>;
  /** Immutable compiled asset payloads (`@locale/*`, `@table/*`, `@scene/*`, animations) for this batch. */
  readonly compiled?: ReadonlyMap<string, string>;
}

/** What is in the module `@project/documents`: all but the scenes whose data is in a subpackage. */
export function documentsInCode(project: Project, data: CompiledDocuments["data"]) {
  const elsewhere = scenesInSubpackages(project);
  return Object.fromEntries(
    Object.entries(data).filter(([file]) => !Object.hasOwn(elsewhere, file)),
  );
}

/** Bun runs the development backend directly against the on-disk project modules. */
export function developmentDocuments(project: Project, documents: GeneratedDocuments) {
  return project.config.server ? documents.data : documentsInCode(project, documents.data);
}

function documentExports(
  documents: CompiledDocuments["data"],
  navigation3D: CompiledDocuments["navigation3D"],
  target?: Target,
): string {
  if (target && isMiniGameTarget(target)) {
    // Budget for the decoder and for keys the minifier can shorten in a plain literal.
    const decoderBudget = 12 * 1024;
    const data = JSON.stringify({ documents, navigation3D });
    const bytes = Buffer.byteLength(data);
    if (bytes > decoderBudget) {
      const packed = deflateSync(data, { level: 9 }).toString("base64");
      if (packed.length + decoderBudget < bytes * 0.85) {
        const runtime = resolveBuildSibling(import.meta.dir, "runtime/packedDocuments.ts");
        return `import { unpackDocuments } from ${JSON.stringify(runtime)};
export const { documents, navigation3D } = unpackDocuments("${packed}", ${bytes});`;
      }
    }
  }
  const files = Object.keys(documents).map((file) => JSON.stringify(file));
  // Keep the file union in the type system and the entity graph in one JSON value.
  // Inferring a literal type for every field of a large level dominates type checking.
  return `export const navigation3D = ${JSON.stringify(navigation3D)};
export const documents: Readonly<
  Record<${files.join(" | ") || "never"}, SceneData>
> = /* @__PURE__ */ JSON.parse(${JSON.stringify(JSON.stringify(documents))});`;
}

export function documentsModule(
  data: CompiledDocuments["data"],
  {
    names: lists,
    playedByCode,
    navigation3D,
    geometry3D,
    fixedOccurrences3D,
  }: Pick<
    GeneratedDocuments,
    "names" | "playedByCode" | "navigation3D" | "geometry3D" | "fixedOccurrences3D"
  >,
  target?: Target,
): string {
  const collisionInputs = Object.fromEntries(
    [...(fixedOccurrences3D ?? [])].map(([file, placements]) => [
      file,
      sha256Hex(JSON.stringify([geometry3D?.fingerprint, placements])),
    ]),
  );
  return `// Generated from *.scene and *.prefab; do not edit.
import type { NameList, SceneData } from "@takten/scene/runtime";

export * from "./prefabs";

${documentExports(data, navigation3D, target)}
export const collisionInputs: Readonly<Record<string,string>> = ${JSON.stringify(collisionInputs)};

/** For the option \`names\` of \`loadScene\` and \`loadPrefabs\`. */
export const names: Readonly<Record<string, NameList>> = ${JSON.stringify(lists)};

/** For whoever starts the game: clips and state machines that its sources name. */
export const playedByCode: readonly { readonly kind: string; readonly path: string }[] = ${JSON.stringify(playedByCode)};
`;
}

/** In place of the modules above while the scenes are broken and there are no older ones. */
export const NO_DOCUMENTS = `// The scenes of the project have errors; do not edit.
import type { SceneData } from "@takten/scene/runtime";

export * from "./prefabs";

export const documents: Readonly<Record<string, SceneData>> = {};
export const navigation3D = {}; export const names = {};
export const collisionInputs: Readonly<Record<string,string>> = {};
export const playedByCode = [];
`;
export const NO_PREFABS = `// The scenes of the project have errors; do not edit.
export const prefabFiles: any = {};
export type PrefabShapes = any;
export const sceneEntities: Record<string, ReturnType<typeof import("@takten/scene/runtime").sceneEntitiesFor<string>>> = {};
export type PresentationParts = Record<string, string>;
`;

/** Absolute, because a relative path out of a project behind a link leads somewhere else. */
const importPaths = (files: Iterable<readonly [string, string | readonly string[]]>) =>
  Object.fromEntries(
    [...files].map(([name, file]) => [
      name,
      (typeof file === "string" ? [file] : file).map((entry) => entry.replaceAll("\\", "/")),
    ]),
  );

const OWN_MODULES = ["presentation", "documents", "prefabs", "migrations.gen", "shaders.gen"];

/** Writes the modules of plugins, and removes those of plugins that are gone, so that importing one fails. */
export async function writeModules(
  project: Project,
  modules: ReadonlyMap<string, string>,
  record: RecordChange,
): Promise<void> {
  for (const [name, text] of modules) await writeRecorded(project, `${name}.ts`, text, record);
  const dir = join(project.root, ".takten");
  if (!existsSync(dir)) return;
  for (const file of new Bun.Glob("*.ts").scanSync(dir)) {
    const name = file.slice(0, -".ts".length);
    if (name.endsWith(".d") || OWN_MODULES.includes(name) || modules.has(name)) continue;
    await unlinkOwnedFile(project, file, record);
  }
}

const COMPILER_OPTIONS = {
  target: "ES2023",
  lib: ["ES2023", "DOM", "DOM.Iterable", "ESNext.Disposable"],
  module: "ESNext",
  moduleResolution: "Bundler",
  jsx: "react-jsx",
  jsxImportSource: "@takten/ui",
  resolveJsonModule: true,
  strict: true,
  noUncheckedIndexedAccess: true,
  noImplicitOverride: true,
  verbatimModuleSyntax: true,
  isolatedModules: true,
  noEmit: true,
  skipLibCheck: true,
};

const SERVER_COMPILER_OPTIONS = {
  ...COMPILER_OPTIONS,
  lib: ["ES2023", "ESNext.Disposable"],
};

const packageDir = (name: string) =>
  realpathSync(dirname(Bun.resolveSync(`${name}/package.json`, import.meta.dir)));

type PackageExportTarget =
  | string
  | null
  | {
      readonly types?: string;
      readonly import?: string | { readonly types?: string; readonly default?: string };
      readonly default?: string;
    };

let cachedEffectPaths: Readonly<Record<string, string[]>> | undefined;

const effectPaths = (): Readonly<Record<string, string[]>> => {
  if (cachedEffectPaths !== undefined) return cachedEffectPaths;
  const dir = packageDir("effect").replaceAll("\\", "/");
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    readonly exports?: Readonly<Record<string, PackageExportTarget>>;
  };
  const exportsMap = manifest.exports ?? {};
  const nullPatterns: RegExp[] = [];
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (target !== null) continue;
    const escaped = subpath.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", "(.+)");
    nullPatterns.push(new RegExp(`^${escaped}$`));
  }
  const paths: Record<string, string[]> = {};
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (target === null) continue;
    const key = subpath === "." ? "effect" : `effect/${subpath.slice(2)}`;
    if (typeof target === "string") {
      if (!target.startsWith("./")) continue;
      if (target.includes("*")) {
        const subStar = subpath.indexOf("*");
        const targetStar = target.indexOf("*");
        const subPrefix = subpath.slice(2, subStar);
        const subSuffix = subpath.slice(subStar + 1);
        const targetPrefix = target.slice(2, targetStar);
        const targetSuffix = target.slice(targetStar + 1);
        for (const relFile of new Bun.Glob(`**/*${targetSuffix}`).scanSync({
          cwd: join(dir, targetPrefix),
        })) {
          const normFile = relFile.replaceAll("\\", "/");
          const stem = normFile.slice(0, normFile.length - targetSuffix.length);
          const candidateSubpath = `./${subPrefix}${stem}${subSuffix}`;
          if (Object.hasOwn(exportsMap, candidateSubpath)) continue;
          if (nullPatterns.some((re) => re.test(candidateSubpath))) continue;
          const runtime = `${dir}/${targetPrefix}${normFile}`;
          const dts = runtime.replace(/\.js$/, ".d.ts");
          paths[`effect/${subPrefix}${stem}${subSuffix}`] = existsSync(dts)
            ? [dts, runtime]
            : [runtime];
        }
      } else if (target.endsWith(".js")) {
        const runtime = `${dir}/${target.slice(2)}`;
        const dts = runtime.replace(/\.js$/, ".d.ts");
        paths[key] = existsSync(dts) ? [dts, runtime] : [runtime];
      } else {
        paths[key] = [`${dir}/${target.slice(2)}`];
      }
      continue;
    }
    const typesRel =
      target.types ?? (typeof target.import === "object" ? target.import.types : undefined);
    const runtimeRel =
      (typeof target.import === "string" ? target.import : target.import?.default) ??
      target.default;
    const candidates: string[] = [];
    if (typeof typesRel === "string" && typesRel.startsWith("./")) {
      candidates.push(`${dir}/${typesRel.slice(2)}`);
    }
    if (typeof runtimeRel === "string" && runtimeRel.startsWith("./")) {
      candidates.push(`${dir}/${runtimeRel.slice(2)}`);
    }
    if (candidates.length > 0) paths[key] = candidates;
  }
  // Catch-all sentinel after exact public exports prevents `tsc` or Bun from falling back to a
  // project-local `node_modules/effect` on unexported private subpaths (`effect/internal/*`, `effect/index`, etc.).
  paths["effect/*"] = ["./.forbidden/effect.ts", "./.takten/.forbidden/effect.ts"];
  cachedEffectPaths = paths;
  return paths;
};

const FORBIDDEN_EFFECT_SUBPATH_SOURCE = `// Generated by Takten; unexported private \`effect/*\` subpaths are forbidden.
const __taktenForbiddenEffectSubpath__: never =
  "Importing unexported private effect/* subpaths is forbidden";
throw new Error(__taktenForbiddenEffectSubpath__);
`;

let cachedPixiPaths: Readonly<Record<string, string[]>> | undefined;

const pixiPaths = (): Readonly<Record<string, string[]>> => {
  if (cachedPixiPaths !== undefined) return cachedPixiPaths;
  const dir = packageDir("pixi.js").replaceAll("\\", "/");
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
    readonly exports?: Readonly<
      Record<
        string,
        {
          readonly import?: {
            readonly types?: string;
            readonly default?: string;
          };
        }
      >
    >;
  };
  const paths: Record<string, string[]> = {};
  for (const [subpath, target] of Object.entries(manifest.exports ?? {})) {
    const entry = target.import?.default;
    if (typeof entry !== "string" || !entry.startsWith("./")) continue;
    const key = subpath === "." ? "pixi.js" : `pixi.js/${subpath.slice(2)}`;
    const mjs = `${dir}/${entry.slice(2)}`;
    const dtsRel = target.import?.types ?? entry.replace(/\.mjs$/, ".d.ts");
    const dts = `${dir}/${dtsRel.replace(/^\.\//, "")}`;
    paths[key] = existsSync(dts) ? [dts, mjs] : [mjs];
  }
  cachedPixiPaths = paths;
  return paths;
};

/** The packages of `@takten/build` that game code and project tests/scripts may import. */
const BUILD_RUNTIME = "@takten/build/runtime";
const BAKES = "@takten/build/bakes";
const PLAY = "@takten/build/play";
const TESTING = "@takten/build/testing";
const TSX_PRELOAD = "@takten/build/tsx-preload";

const BUN_TYPES = { types: ["bun"], typeRoots: [dirname(packageDir("@types/bun"))] };

function configuredServerEntries(project: Project): string[] {
  const serverCfg = project.config.server;
  if (!serverCfg) return [];
  const entries = [serverCfg.entry, serverCfg.apiEntry, serverCfg.gameEntry]
    .filter((rel): rel is string => rel !== undefined)
    .map((rel) => resolve(project.root, rel));
  return [...new Set(entries)];
}

function dedicatedServerFolders(project: Project): string[] {
  const folders = new Set<string>();
  const clientDir = dirname(project.entry);
  for (const entryPath of configuredServerEntries(project)) {
    const serverDir = dirname(entryPath);
    if (
      serverDir === project.root ||
      serverDir === clientDir ||
      project.entry.startsWith(`${serverDir}${sep}`)
    ) {
      continue;
    }
    folders.add(serverDir);
  }
  return [...folders];
}

function dedicatedClientFolder(project: Project): string | undefined {
  const entries = configuredServerEntries(project);
  if (entries.length === 0) return undefined;
  const clientDir = dirname(project.entry);
  if (
    clientDir === project.root ||
    entries.some(
      (serverEntry) =>
        clientDir === dirname(serverEntry) || serverEntry.startsWith(`${clientDir}${sep}`),
    )
  ) {
    return undefined;
  }
  return clientDir;
}

const siblingDtsOf = (entryPath: string): string => entryPath.replace(/\.[cm]?[jt]sx?$/, ".d.ts");

/** Relative to `.takten`: the modules that a build starts from. What they import ships with them. */
function shippedModules(project: Project): string[] {
  const { root, entry, config } = project;
  const { openDataContext, startScreen } = config;
  const own = [openDataContext, startScreen.use].filter((path) => path?.startsWith("./"));
  // `.native.{ts,tsx}` modules target Bun AOT desktop executables (checked by root tsconfig with Bun types),
  // not the `types: []` portable browser/mini-game `tsconfig.game.json`.
  const portablePlatforms = PLATFORM_TARGETS.filter((target) => target !== "native");
  const platform = new Bun.Glob(`**/*.{${portablePlatforms.join()}}.{ts,tsx}`);
  const source = dirname(entry);
  const serverFolders = dedicatedServerFolders(project);
  const serverEntries = new Set(configuredServerEntries(project));
  // With the entry in the root of the project they are in the same folder. `exclude` does not apply to `files`.
  const isOwn = (path: string) => {
    const full = join(source, path);
    if (serverEntries.has(full) || /\.server\.[cm]?[jt]sx?$/.test(path)) return false;
    if (serverFolders.some((dir) => full === dir || full.startsWith(dir + sep))) {
      return false;
    }
    return (
      !/(?:^|[/\\])node_modules[/\\]/.test(path) &&
      !["dist", "plugins", ".takten"].some((dir) => full.startsWith(join(root, dir) + sep))
    );
  };
  const codeSubpkgEntries = Object.values(resolveCodeSubpackages(project).entries);
  const files = [
    ...new Set([
      entry,
      ...codeSubpkgEntries,
      ...own.map((path) => join(root, path as string)),
      ...[...platform.scanSync({ cwd: source })].filter(isOwn).map((path) => join(source, path)),
    ]),
  ];
  return files.map((file) => relative(join(root, ".takten"), file).replaceAll("\\", "/")).sort();
}

const tryStep = <A>(fn: () => Promise<A>): Effect.Effect<A, unknown> =>
  Effect.tryPromise({ try: fn, catch: (cause) => cause });

/** The project config shared by editor generation and in-memory AOT builds. */
export function generatedProjectConfig(project: Project) {
  const scripts = join(project.root, "scripts");
  const includeScripts = existsSync(scripts) && !existsSync(join(scripts, "tsconfig.json"));
  return {
    compilerOptions: {
      ...COMPILER_OPTIONS,
      // Generated host imports use the configured game entry's exact extension.
      allowImportingTsExtensions: true,
      ...BUN_TYPES,
      paths: {
        ...importPaths([
          ...engineTypePackages("game"),
          [BUILD_RUNTIME, resolveBuildTypeEntry(import.meta.dir, "runtime/index.ts")],
          [BAKES, resolveBuildTypeEntry(import.meta.dir, "bakes.ts")],
          [PLAY, resolveBuildTypeEntry(import.meta.dir, "play.ts")],
          [TESTING, resolveBuildTypeEntry(import.meta.dir, "testing.ts")],
          [TSX_PRELOAD, resolveBuildTypeEntry(import.meta.dir, "tsxPreload.ts")],
        ]),
        ...effectPaths(),
        ...pixiPaths(),
        "@project/*": ["./*"],
      },
    },
    include: ["../src", "./*.d.ts", ...(includeScripts ? ["../scripts"] : [])],
    exclude: ["../**/node_modules", "../dist"],
  };
}

/**
 * Writes the folder `.takten`: types, schemas, and the module with the compiled scenes. The project's tsconfig extends
 * `tsconfig.json`, and the one of its plugins `tsconfig.plugins.json`, so editors and tsc find the engine without an
 * install. `takten check` also uses `tsconfig.game.json`, which knows no more than what old phones have. Without `documents`, what was made
 * from the last ones stays. `record` gets each change as soon as it is on disk, also when a later write fails.
 */
export const writeGenerated = Effect.fn("Build.writeGenerated")(function* (
  assets: AssetsService,
  project: Project,
  paths: readonly string[],
  documents: GeneratedDocuments | undefined,
  targets: ReadonlySet<TypeGenTarget> = ALL_TYPE_TARGETS,
  record: RecordChange = () => {},
  precompiledShaders?: CompiledProjectShaders | null,
  onUnreadable?: Parameters<AssetsService["kinds"]>[1],
): Effect.fn.Return<void, unknown> {
  const dir = join(project.root, ".takten");
  const write = (name: string, config: unknown) =>
    tryStep(() => writeRecorded(project, name, `${JSON.stringify(config, null, 2)}\n`, record));

  if (targets.has("configs")) {
    const hasRootConfig = existsSync(join(project.root, "tsconfig.json"));
    const hasPlugins = existsSync(join(project.root, "plugins"));
    const hasScriptsConfig = existsSync(join(project.root, "scripts/tsconfig.json"));
    const serverFolders = dedicatedServerFolders(project);
    const clientFolder = dedicatedClientFolder(project);
    const relServerFolders = serverFolders.map((folder) =>
      relative(dir, folder).replaceAll("\\", "/"),
    );
    const relClientFolder =
      clientFolder !== undefined ? relative(dir, clientFolder).replaceAll("\\", "/") : undefined;
    const allServerEntries = configuredServerEntries(project);
    const existingServerEntries = allServerEntries.filter((entryPath) => existsSync(entryPath));
    const effectiveServerEntries =
      existingServerEntries.length > 0 ? existingServerEntries : allServerEntries;
    const relServerEntries = effectiveServerEntries.map((entryPath) =>
      relative(dir, entryPath).replaceAll("\\", "/"),
    );
    const clientEntryDts = siblingDtsOf(project.entry);
    const serverEntryDtsList = effectiveServerEntries.map((entryPath) => siblingDtsOf(entryPath));
    const relServerEntryDtsList = relServerEntries.map((relEntry) => siblingDtsOf(relEntry));
    const relClientEntryDts = siblingDtsOf(relative(dir, project.entry).replaceAll("\\", "/"));
    const effectMapping = effectPaths();
    const pixiMapping = pixiPaths();
    yield* write("tsconfig.json", generatedProjectConfig(project));
    // Only what ships, without Bun and with the library of the oldest clients.
    // Narrowed `ENV_TYPES` (`declare var process`) is mounted exclusively in `tsconfig.game.json` `files`
    // (outside `project.root`) so overriding `exclude` in root `tsconfig.json` never leaks it into server code.
    yield* write("tsconfig.game.json", {
      extends: hasRootConfig ? "../tsconfig.json" : "./tsconfig.json",
      compilerOptions: {
        target: GAME_LIBRARY,
        lib: [GAME_LIBRARY, ...COMPILER_OPTIONS.lib.slice(1)],
        jsx: COMPILER_OPTIONS.jsx,
        jsxImportSource: COMPILER_OPTIONS.jsxImportSource,
        types: [],
        // For the TypeScript that an entry in JavaScript imports.
        allowJs: true,
        checkJs: false,
      },
      files: [
        ...shippedModules(project),
        ENV_TYPES,
        ...(existsSync(clientEntryDts) && !serverEntryDtsList.includes(clientEntryDts)
          ? [relClientEntryDts]
          : []),
      ],
      include: [
        ...(relClientFolder !== undefined ? [relClientFolder] : []),
        "../**/*.d.ts",
        "./*.d.ts",
      ],
      exclude: [
        "../**/node_modules",
        "../dist",
        "../admin",
        "../plugins",
        "../scripts",
        "../**/*.test.ts",
        "../**/*.test.tsx",
        "../**/*.spec.ts",
        "../**/*.spec.tsx",
        "../**/*.server.ts",
        "../**/*.server.tsx",
        "../**/*.server.d.ts",
        "../**/server/*.d.ts",
        "../**/server/**/*.d.ts",
        ...relServerFolders.flatMap((relFolder) => [relFolder, `${relFolder}/**`]),
        ...relServerEntries,
        ...relServerEntryDtsList.filter((relDts) => relDts !== relClientEntryDts),
      ],
    });
    if (relServerEntries.length > 0) {
      yield* write("tsconfig.server.json", {
        compilerOptions: {
          ...SERVER_COMPILER_OPTIONS,
          ...BUN_TYPES,
          paths: {
            ...importPaths([
              ...engineTypePackages("game"),
              [BUILD_RUNTIME, resolveBuildTypeEntry(import.meta.dir, "runtime/index.ts")],
              [TESTING, resolveBuildTypeEntry(import.meta.dir, "testing.ts")],
            ]),
            ...effectMapping,
            ...pixiMapping,
            "@project/*": ["./*"],
          },
        },
        files: [
          ...relServerEntries,
          SERVER_ENV_TYPES,
          ...effectiveServerEntries.flatMap((_entryPath, i) => {
            const dts = serverEntryDtsList[i]!;
            return existsSync(dts) && dts !== clientEntryDts ? [relServerEntryDtsList[i]!] : [];
          }),
        ],
        include: [...relServerFolders, ...relServerEntryDtsList, "../**/*.server.d.ts", "./*.d.ts"],
        exclude: [
          "../**/node_modules",
          "../dist",
          "../admin",
          "../plugins",
          "../**/*.web.d.ts",
          "../**/*.wechat.d.ts",
          "../**/*.douyin.d.ts",
          "../**/*.game.d.ts",
          "../**/*.client.d.ts",
          "../**/game/*.d.ts",
          "../**/game/**/*.d.ts",
          "../**/client/*.d.ts",
          "../**/client/**/*.d.ts",
          ...(relClientFolder !== undefined ? [relClientFolder, `${relClientFolder}/**`] : []),
          ...(!relServerEntryDtsList.includes(relClientEntryDts) ? [relClientEntryDts] : []),
        ],
      });
    } else {
      yield* tryStep(() => unlinkOwnedFile(project, "tsconfig.server.json", record));
    }
    yield* write("tsconfig.plugins.json", {
      compilerOptions: {
        ...COMPILER_OPTIONS,
        ...BUN_TYPES,
        paths: {
          ...importPaths(engineTypePackages("plugin")),
          ...effectMapping,
          ...pixiMapping,
        },
      },
      include: ["../plugins"],
      exclude: ["../**/node_modules", "../dist"],
    });
    if (hasScriptsConfig) {
      yield* write("tsconfig.scripts.json", {
        extends: "./tsconfig.json",
        include: ["../scripts"],
        exclude: ["../**/node_modules", "../dist"],
      });
    } else {
      yield* tryStep(() => unlinkOwnedFile(project, "tsconfig.scripts.json", record));
    }
    const serverOutsideSrc = allServerEntries.some(
      (entryPath) => !entryPath.startsWith(join(project.root, "src") + sep),
    );
    // Solution graph connecting every non-overlapping tsconfig of the game so the language server sees the whole project.
    const references: { readonly path: string }[] = [
      { path: hasRootConfig ? "../tsconfig.json" : "./tsconfig.json" },
      ...(serverOutsideSrc ? [{ path: "./tsconfig.server.json" }] : []),
      ...(hasPlugins
        ? [
            {
              path: existsSync(join(project.root, "plugins/tsconfig.json"))
                ? "../plugins/tsconfig.json"
                : "./tsconfig.plugins.json",
            },
          ]
        : []),
      ...(hasScriptsConfig ? [{ path: "../scripts/tsconfig.json" }] : []),
    ];
    yield* write("tsconfig.solution.json", {
      files: [],
      references,
    });
    const gameEnv = yield* tryStep(() => Bun.file(ENV_TYPES).text());
    // `tsconfig.json` and `tsconfig.server.json` load `@types/bun`, whose `process` must never be narrowed.
    // Narrowed `declare var process` stays outside `project.root` (`ENV_TYPES` in `tsconfig.game.json` `files`).
    const sharedEnv = gameEnv.replace(/^declare var process:[^\n]*\n?/m, "");
    yield* tryStep(() => writeRecorded(project, "env.d.ts", sharedEnv, record));
    yield* tryStep(() =>
      writeRecorded(project, ".forbidden/effect.ts", FORBIDDEN_EFFECT_SUBPATH_SOURCE, record),
    );
    // Clean only exact legacy tool-owned files without recursive directory deletion.
    yield* tryStep(() => unlinkOwnedFile(project, "types/game/env.d.ts", record));
    yield* tryStep(() => unlinkOwnedFile(project, "types/server/env.d.ts", record));
    yield* tryStep(() => unlinkOwnedFile(project, "game/env.d.ts", record));

    const schemaResult = yield* generateProjectTaktenSchema(project);
    if (schemaResult.outcome !== "unchanged") {
      record({ file: ".takten/takten.schema.json", kind: schemaResult.outcome });
    }
  }

  if (targets.has("assets")) {
    yield* tryStep(() =>
      writeRecorded(
        project,
        "assets.d.ts",
        assetTypes(assets, project, paths, onUnreadable),
        record,
      ),
    );
  }

  if (targets.has("wfc")) yield* tryStep(() => writeWfcTypes(project, paths, record));

  if (targets.has("migrations")) {
    if (project.config.server !== undefined) {
      const compiledMigrations = compileProjectMigrations(project);
      yield* tryStep(() =>
        writeRecorded(project, "migrations.gen.ts", compiledMigrations.code, record),
      );
    } else {
      yield* tryStep(() => unlinkOwnedFile(project, "migrations.gen.ts", record));
    }
  }

  if (targets.has("shaders")) {
    const compiledShaders =
      precompiledShaders === undefined
        ? compileProjectShaders(project)
        : (precompiledShaders ?? undefined);
    if (compiledShaders === undefined) {
      yield* tryStep(() => unlinkOwnedFile(project, "shaders.gen.ts", record));
    } else {
      yield* tryStep(() => writeRecorded(project, "shaders.gen.ts", compiledShaders.code, record));
    }
  }

  if (targets.has("documents")) {
    const prefabs = generatedModule(project, "prefabs");
    const compiled = generatedModule(project, "documents");
    if (!documents) {
      if (!existsSync(prefabs) || !existsSync(compiled)) {
        yield* tryStep(() => writeRecorded(project, "prefabs.ts", NO_PREFABS, record));
        yield* tryStep(() => writeRecorded(project, "documents.ts", NO_DOCUMENTS, record));
      }
      return;
    }
    const presentation = documents.presentationModule;
    yield* tryStep(() =>
      presentation
        ? writeRecorded(project, "presentation.ts", presentation, record)
        : unlinkOwnedFile(project, "presentation.ts", record),
    );
    yield* tryStep(() => writeRecorded(project, "prefabs.ts", documents.prefabTypes, record));
    yield* tryStep(() =>
      writeRecorded(
        project,
        "documents.ts",
        documentsModule(developmentDocuments(project, documents), documents),
        record,
      ),
    );
    yield* tryStep(() =>
      writeRecorded(project, "animation.d.ts", machineTypes(documents.animations), record),
    );
    yield* tryStep(() =>
      writeRecorded(project, "scene.schema.json", documents.schemas.scene, record),
    );
    yield* tryStep(() =>
      writeRecorded(project, "prefab.schema.json", documents.schemas.prefab, record),
    );
  }
});
