import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, relative, sep } from "node:path";
import { ENGINE_ROOT, type Project } from "@takten/tools-host";

import { bundleCode, gameEntry, type Bundle } from "./bundle";
import { DOC_STUBS, generatedEntry, generatedModule } from "./engineResolver";
import { hasCollisionTools } from "./modelSources";
import { documentsInCode, documentsModule, type GeneratedDocuments } from "./projectTypes";
import { bundledPreloads } from "./references";
import {
  generateSubpackagesModule,
  resolveCodeSubpackages,
  SUBPACKAGES_PLUGIN_USE,
} from "./subpackages";

const BASE_NO_CONTENT: ReadonlyMap<string, string> = new Map([
  ...Object.entries(DOC_STUBS),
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
  // runContentHash tracks baked vertices and indices through the physical catalog.
  if (hasCollisionTools(project)) map.set("collision", "export const baked = [];");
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
  // Virtual @project modules use the path passed to the build. Bun resolves source
  // modules through the filesystem, so a symlinked project can have both spellings.
  const root = file.startsWith(project.root + sep) ? project.root : realpathSync(project.root);
  const inProject = relative(root, file);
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
  /** Select only references in the target's frozen graph, before any asset manifest is injected. */
  playedByCode(
    documents: GeneratedDocuments,
    platform: "web" | "headless",
  ): Promise<GeneratedDocuments["playedByCode"]>;
  /**
   * Identifies the code a game runs, so that a replay can say whether it changed: the sources of a
   * headless run, additional sources selected by web overrides and the WASM used by either target.
   */
  readonly hash: string;
  /** Web imports retained by the same discovery build used to identify recordings. */
  readonly webWasm: Bundle["wasm"];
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
  const generated = new Set([
    generatedEntry(project),
    ...[...noContent.keys()].map((name) => generatedModule(project, name)),
  ]);
  const modules = new Map<string, string>();
  for (const [name, text] of effectiveModules) modules.set(generatedModule(project, name), text);
  const sourceHashes = (inputs: readonly string[], read: Bundle["read"]) =>
    Promise.all(
      inputs
        .filter((file) => !generated.has(file) && !file.endsWith(".wasm"))
        .map(async (file) => {
          const content = modules.get(file) ?? read.get(file) ?? (await Bun.file(file).bytes());
          return `${portableName(project, file)} ${Bun.SHA256.hash(content, "hex")}`;
        }),
    );
  const hashes = await sourceHashes(headless.inputs, hashed);
  for (const [key, file] of headless.wasm) {
    hashes.push(`${key} ${Bun.SHA256.hash(headless.read.get(file)!, "hex")}`);
  }
  const digest = (entries: string[]) => Bun.SHA256.hash(entries.sort().join(), "hex").slice(0, 16);
  // Use one renderer-independent Web graph for the dev page, editor, CLI and replay.
  // A configured render backend can add Three or WebGPU modules to the final page.
  const web = await bundleCode(
    project,
    "web-dev",
    gameEntry(project, "web-dev", { files: {}, regions: {}, subpackages: {} }),
    { ...options, files: hashed },
  );
  const frozen = new Map([...hashed, ...web.read]);
  // Keep the historical source set for games without platform overrides. Browser runtime
  // dependencies alone must not invalidate their recordings.
  const extra: string[] = [];
  if (hasWebPlatformOverrides(project)) {
    const known = new Set(headless.inputs);
    extra.push(
      ...(await sourceHashes(
        web.inputs.filter((file) => !known.has(file)),
        frozen,
      )),
    );
  }
  // A platform define can remove the entire dynamic import from the headless graph.
  for (const [key, file] of web.wasm) {
    const shared = headless.wasm.get(key);
    if (shared === file) continue;
    // Distinguish two target-specific binaries with the same published name even if they swap.
    const name = shared === undefined ? key : `web:${key}`;
    extra.push(`${name} ${Bun.SHA256.hash(web.read.get(file)!, "hex")}`);
  }
  return {
    hash: digest([...hashes, ...extra]),
    files: frozen,
    webWasm: web.wasm,
    playedByCode: (documents, platform) =>
      bundledPreloads(project, documents, platform === "headless" ? headless.files : web.files),
  };
}

/** Loose runs consume the exact sources and target preloads discovered together above. */
export async function codeForRun(
  project: Project,
  documents: GeneratedDocuments,
  platform: "web" | "headless",
) {
  const code = await hashCode(project, new Map(), documents.modules);
  const playedByCode = await code.playedByCode(documents, platform);
  const modules = new Map(documents.modules);
  if (documents.effects.size) {
    modules.set(
      "documents",
      documentsModule(documentsInCode(project, documents.data), { ...documents, playedByCode }),
    );
  }
  return { hash: code.hash, files: code.files, webWasm: code.webWasm, modules, playedByCode };
}
