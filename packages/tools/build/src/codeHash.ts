import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, sep } from "node:path";
import { ENGINE_ROOT, type Project } from "@takten/tools-host";

import { bundleCode, gameEntry } from "./bundle";
import { generatedEntry, generatedModule } from "./engineResolver";
import {
  generateSubpackagesModule,
  resolveCodeSubpackages,
  SUBPACKAGES_PLUGIN_USE,
} from "./subpackages";

const BASE_NO_CONTENT: ReadonlyMap<string, string> = new Map([
  [
    "documents",
    `export const documents = {}; export const names = {}; export const playedByCode = []; export * from "@project/prefabs";`,
  ],
  ["prefabs", `export const prefabFiles = {};`],
  ["tables.data", `export const mainTableData = {};`],
]);

/** Extracts exported value names from a generated `@project/*` module (preferring in-memory text) to build a content-free stub. */
function exportConstStub(
  file: string,
  fallbackExports: readonly string[],
  inMemory?: string,
): string {
  const names = new Set(fallbackExports);
  const text = inMemory ?? (existsSync(file) ? readFileSync(file, "utf8") : undefined);
  if (text !== undefined) {
    for (const match of text.matchAll(/\bexport\s+const\s+([A-Za-z_$][\w$]*)\b/g)) {
      names.add(match[1]!);
    }
  }
  return [...names]
    .sort()
    .map((name) => `export const ${name} = undefined;`)
    .join(" ");
}

/**
 * Virtual content-free stubs for `hashCode`: excludes dynamic scene, prefab, table row,
 * and message payload bytes (changes to those are tracked by `runContentHash`), while
 * keeping `@project/characters` hashed whenever screen glyph sets change.
 */
function noContentModules(
  project: Project,
  batchModules?: ReadonlyMap<string, string>,
): Map<string, string> {
  const map = new Map(BASE_NO_CONTENT);
  const messagesText = batchModules?.get("messages");
  if (
    project.config.i18n !== undefined ||
    messagesText !== undefined ||
    existsSync(generatedModule(project, "messages"))
  ) {
    map.set(
      "messages",
      exportConstStub(
        generatedModule(project, "messages"),
        ["sourceCatalog", "localePaths", "localeSubpackages", "MESSAGE_KEYS_NO_PARAM"],
        messagesText,
      ),
    );
  }
  const tablesText = batchModules?.get("tables");
  if (
    project.config.tables !== undefined ||
    tablesText !== undefined ||
    existsSync(generatedModule(project, "tables"))
  ) {
    map.set("tables", exportConstStub(generatedModule(project, "tables"), [], tablesText));
  }
  return map;
}

/** All packages of the engine (`packages/`), including `packages/ecs`. */
const PACKAGES = ENGINE_ROOT;

const isBelow = (path: string) => !path.startsWith("..");

/** The same on every machine: from the package, from the project, or from the engine. */
function portableName(project: Project, file: string): string {
  const inProject = relative(realpathSync(project.root), file);
  const inEngine = relative(PACKAGES, file);
  const [, inPackage] = /.*[\\/]node_modules[\\/](.*)$/.exec(file) ?? [];
  const name = inPackage ?? (isBelow(inProject) || !isBelow(inEngine) ? inProject : inEngine);
  return name.replaceAll(sep, "/");
}

/** True when `project` has `.web.{ts,tsx}` platform override files alongside its source tree. */
export function hasWebPlatformOverrides(project: Project): boolean {
  const sourceDir = dirname(project.entry);
  for (const _ of new Bun.Glob("**/*.web.{ts,tsx}").scanSync({ cwd: sourceDir })) {
    return true;
  }
  return false;
}

export interface HashedCode {
  /**
   * Identifies the code a game runs, so that a replay can say whether it changed: the sources of a
   * headless run and any additional sources selected by web overrides.
   */
  readonly hash: string;
  /**
   * The files that the hash is of, as `Bundle.read` has them, with `files`. A bundle that gets them runs the code that
   * the hash names, whatever is saved meanwhile.
   */
  readonly files: ReadonlyMap<string, Uint8Array>;
}

/**
 * Reads the code a game runs, once: the hash and the game that goes with it are made of what this returns.
 * `files`: what the caller has read of the project already, used instead of what is on disk.
 * Needs the modules of plugins, see `BuildService.generateModules`.
 */
export async function hashCode(
  project: Project,
  files: ReadonlyMap<string, Uint8Array> = new Map(),
  batchModules?: ReadonlyMap<string, string>,
): Promise<HashedCode> {
  const noContent = noContentModules(project, batchModules);
  const effectiveModules = new Map<string, string>(batchModules ?? []);
  if (
    !effectiveModules.has("subpackages") &&
    project.config.plugins.some((entry) => entry.use === SUBPACKAGES_PLUGIN_USE)
  ) {
    effectiveModules.set(
      "subpackages",
      generateSubpackagesModule(project, resolveCodeSubpackages(project).entries),
    );
  }
  for (const [name, stub] of noContent) effectiveModules.set(name, stub);
  const source = gameEntry(project, "headless", { files: {}, regions: {}, subpackages: {} });
  const options = {
    modules: effectiveModules,
    strictModules: batchModules !== undefined,
    files,
    keepRead: true,
  };
  const headless = await bundleCode(project, "headless", source, options);
  const hashed = new Map([...files, ...headless.read]);
  const inputs = new Set(headless.inputs);
  // Bind the browser's actual import graph as well. An override can change behavior without changing the Arena layout.
  if (hasWebPlatformOverrides(project)) {
    const web = await bundleCode(
      project,
      "web-dev",
      gameEntry(project, "web-dev", { files: {}, regions: {}, subpackages: {} }),
      { ...options, files: hashed },
    );
    for (const file of web.inputs) inputs.add(file);
    for (const [path, bytes] of web.read) hashed.set(path, bytes);
  }
  const generated = [
    generatedEntry(project),
    ...[...noContent.keys()].map((name) => generatedModule(project, name)),
  ];
  const hashes = await Promise.all(
    [...inputs]
      .filter((file) => !generated.includes(file))
      .map(async (file) => {
        // Prefer in-memory effective modules (batch modules and cold-start generated modules) over disk so concurrent and cold-start runs never read missing or stale `.takten/*` files.
        let inMemoryContent: Uint8Array | undefined;
        for (const [name, text] of effectiveModules) {
          if (!noContent.has(name) && generatedModule(project, name) === file) {
            inMemoryContent = new TextEncoder().encode(text);
            break;
          }
        }
        // What another plugin loads is no part of the code: a WASM file is read when the game asks for it.
        const content = inMemoryContent ?? hashed.get(file) ?? (await Bun.file(file).bytes());
        return `${portableName(project, file)} ${Bun.SHA256.hash(content, "hex")}`;
      }),
  );
  return { hash: Bun.SHA256.hash(hashes.sort().join(), "hex").slice(0, 16), files: hashed };
}
