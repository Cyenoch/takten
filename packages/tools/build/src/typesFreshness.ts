import { existsSync, lstatSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { documentKind } from "@takten/scene";
import { writeIfChanged, type Project } from "@takten/tools-host";
import { Option, Schema } from "effect";

import { scanAssets } from "./assets";
import { authoringFile } from "./authoring";
import { discoverComponentFiles } from "./componentDiscovery";
import { managedLocaleFiles } from "./i18n";
import { collisionInputs, hasCollisionTools } from "./modelSources";
import { listDocumentInputs } from "./overrides";
import { isAnimationAsset, isProjectInput, listProjectFiles } from "./projectFiles";
import type { GeneratedDocuments, TypeGenTarget } from "./projectTypes";
import { discoverMaterialGraphs } from "./shaders/project";
import { discoverProjectShaders } from "./shaders";

const MANIFEST_REL_PATH = ".takten/.types-manifest.json";
const MANIFEST_VERSION = 3;

export type FreshnessGroup =
  "configs" | "assets" | "wfc" | "documents" | "tables" | "locales" | "migrations" | "shaders";

export const ALL_FRESHNESS_GROUPS: readonly FreshnessGroup[] = [
  "configs",
  "assets",
  "wfc",
  "documents",
  "tables",
  "locales",
  "migrations",
  "shaders",
];

const hashesByPath = Schema.Record(Schema.String, Schema.String);
const GroupManifest = Schema.Struct({ inputs: hashesByPath, outputs: hashesByPath });
const decodeManifest = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(MANIFEST_VERSION),
      groups: Schema.Record(Schema.String, GroupManifest),
    }),
  ),
);

export interface TypesFreshnessResult {
  readonly fresh: boolean;
  readonly missing: boolean;
  readonly staleInputs: readonly string[];
  readonly staleOutputs: readonly string[];
  readonly reason: string | undefined;
}

function sha256Text(text: string): string {
  return new Bun.CryptoHasher("sha256").update(text).digest("hex");
}

function hashFileIfExists(absPath: string): string | undefined {
  const info = lstatSync(absPath, { throwIfNoEntry: false });
  if (!info || !info.isFile()) return undefined;
  return new Bun.CryptoHasher("sha256").update(readFileSync(absPath)).digest("hex");
}

function projectRel(project: Project, absPath: string): string {
  return relative(project.root, absPath).replaceAll("\\", "/");
}

function scanRelativeFiles(absDir: string, globPattern: string): string[] {
  if (!existsSync(absDir)) return [];
  return [...new Bun.Glob(globPattern).scanSync({ cwd: absDir, onlyFiles: true })]
    .map((p) => p.replaceAll("\\", "/"))
    .sort();
}

function collectGroupInputs(
  project: Project,
  group: FreshnessGroup,
  authoringInputs: readonly string[] = [],
): Record<string, string> {
  const hashes: Record<string, string> = {};

  const addFile = (relPath: string) => {
    if (Object.hasOwn(hashes, relPath)) return;
    const abs = resolve(project.root, relPath);
    const digest = hashFileIfExists(abs);
    if (digest !== undefined) hashes[relPath] = digest;
  };

  switch (group) {
    case "configs": {
      addFile("takten.json");
      addFile("tsconfig.json");
      addFile("scripts/tsconfig.json");
      for (const file of scanRelativeFiles(join(project.root, "plugins"), "**/*.ts")) {
        addFile(`plugins/${file}`);
      }
      const flags = JSON.stringify({
        hasPlugins: existsSync(join(project.root, "plugins")),
        hasScripts: existsSync(join(project.root, "scripts")),
        entry: projectRel(project, project.entry),
      });
      hashes["config:layout"] = sha256Text(flags);
      break;
    }
    case "tables": {
      const tables = project.config.tables;
      if (!tables) break;
      addFile(tables.schema.replaceAll("\\", "/"));
      const tablesDir = tables.dir.replace(/\/+$/, "");
      for (const file of scanRelativeFiles(resolve(project.root, tablesDir), "*.csv")) {
        addFile(`${tablesDir}/${file}`);
      }
      break;
    }
    case "locales": {
      const i18n = project.config.i18n;
      if (!i18n) break;
      for (const rel of managedLocaleFiles(project)) {
        addFile(rel);
      }
      break;
    }
    case "documents": {
      for (const file of collisionInputs(project)) addFile(file);
      for (const rel of listDocumentInputs(project, /\.(?:scene|prefab|motion3d\.json)$/)) {
        addFile(rel);
      }
      const authoringRel = projectRel(project, authoringFile(project));
      addFile(authoringRel);
      // A project can put hints and permission declarations in modules imported by the registry.
      for (const path of authoringInputs) {
        if (isProjectInput(path) && projectRel(project, resolve(project.root, path)) === path)
          addFile(path);
      }
      try {
        for (const discovered of discoverComponentFiles(project)) {
          addFile(discovered.relPath);
        }
      } catch {
        // Syntax errors in component sources are reported cleanly by type generation.
      }
      const assetsRelDir = projectRel(project, project.assetsDir);
      for (const asset of scanAssets(project)) {
        if (isAnimationAsset(asset.path)) {
          addFile(asset.sprite?.manifest ?? `${assetsRelDir}/${asset.path}`);
        }
      }
      break;
    }
    case "assets": {
      const assetPaths = scanAssets(project).map((asset) => asset.path);
      hashes["assets:paths"] = sha256Text(JSON.stringify(assetPaths));
      break;
    }
    case "wfc": {
      const assetsRelDir = projectRel(project, project.assetsDir);
      for (const asset of scanAssets(project)) {
        if (asset.path.endsWith(".wfc.json")) {
          addFile(`${assetsRelDir}/${asset.path}`);
        }
      }
      break;
    }
    case "migrations": {
      const migrationsDir = project.config.server?.migrationsDir.replace(/\/+$/, "");
      if (!migrationsDir) break;
      for (const file of scanRelativeFiles(resolve(project.root, migrationsDir), "*.sql")) {
        addFile(`${migrationsDir}/${file}`);
      }
      break;
    }
    case "shaders": {
      try {
        for (const asset of scanAssets(project)) {
          if (/\.(?:vfx|vfxlib|curve)\.json$/.test(asset.path))
            addFile(projectRel(project, asset.file));
        }
        for (const rel of discoverProjectShaders(project)) {
          addFile(rel);
        }
      } catch {
        // Invalid shader layout will be reported cleanly by shader compilation.
      }
      break;
    }
  }

  return hashes;
}

function expectedGroupOutputs(project: Project, group: FreshnessGroup): string[] {
  switch (group) {
    case "configs":
      return [
        ".takten/tsconfig.json",
        ".takten/tsconfig.game.json",
        ".takten/takten.schema.json",
        ...(project.config.server !== undefined ? [".takten/tsconfig.server.json"] : []),
        ...(existsSync(join(project.root, "scripts/tsconfig.json"))
          ? [".takten/tsconfig.scripts.json"]
          : []),
      ];
    case "assets":
      return [".takten/assets.d.ts"];
    case "wfc": {
      const hasWfc = scanAssets(project).some((asset) => asset.path.endsWith(".wfc.json"));
      return hasWfc ? [".takten/wfc.d.ts"] : [];
    }
    case "documents":
      return [
        ...(hasCollisionTools(project) ? [".takten/collision.ts"] : []),
        ".takten/documents.ts",
        ".takten/prefabs.ts",
        ...(existsSync(join(project.root, ".takten/presentation.ts"))
          ? [".takten/presentation.ts"]
          : []),
        ".takten/animation.d.ts",
        ".takten/scene.schema.json",
        ".takten/prefab.schema.json",
      ];
    case "tables":
      return project.config.tables !== undefined
        ? [".takten/tables.ts", ".takten/tables.data.ts"]
        : [];
    case "locales":
      return project.config.i18n !== undefined ? [".takten/messages.ts"] : [];
    case "migrations":
      return project.config.server !== undefined ? [".takten/migrations.gen.ts"] : [];
    case "shaders": {
      try {
        return discoverProjectShaders(project).length > 0 || discoverMaterialGraphs(project).size
          ? [".takten/shaders.gen.ts"]
          : [];
      } catch {
        return [];
      }
    }
  }
}

function collectGroupOutputs(project: Project, group: FreshnessGroup): Record<string, string> {
  const outputs: Record<string, string> = {};
  for (const relPath of expectedGroupOutputs(project, group)) {
    const digest = hashFileIfExists(resolve(project.root, relPath));
    if (digest !== undefined) {
      outputs[relPath] = digest;
    }
  }
  return outputs;
}

export function freshnessGroupsForTargets(
  targets: ReadonlySet<TypeGenTarget>,
): readonly FreshnessGroup[] {
  const groups = new Set<FreshnessGroup>();
  for (const target of targets) {
    if (target === "modules") {
      groups.add("tables");
      groups.add("locales");
    } else {
      groups.add(target);
    }
  }
  return [...groups];
}

function readManifest(project: Project) {
  const abs = join(project.root, MANIFEST_REL_PATH);
  if (!existsSync(abs)) return undefined;
  return Option.getOrUndefined(decodeManifest(readFileSync(abs, "utf8")));
}

export type BakeInputs = Map<string, string>;

/** The compiler's output keys distinguish compiled documents from incidental reads by plugins. */
export function bakeInputsCurrent(
  project: Project,
  inputs: BakeInputs,
  documents: GeneratedDocuments | undefined,
  hashes?: Record<string, string>,
) {
  for (const [file, digest] of inputs) {
    if ((hashes ? hashes[file] : hashFileIfExists(join(project.root, file))) !== digest)
      return false;
  }
  if (documents) {
    const files = hashes
      ? Object.keys(hashes)
      : listDocumentInputs(project, /\.(?:scene|prefab|vfx(?:lib)?\.json)$/);
    const folder = projectRel(project, project.assetsDir) + "/";
    if (
      files.some(
        (file) => file.startsWith(folder) && /\.vfx(?:lib)?\.json$/.test(file) && !inputs.has(file),
      )
    )
      return false;
    const paths = files.filter((file) => documentKind(file));
    if (
      paths.length !== Object.keys(documents.data).length ||
      paths.some((file) => !Object.hasOwn(documents.data, file) || !inputs.has(file))
    )
      return false;
  }
  if (!hasCollisionTools(project)) return true;
  const files = hashes ? Object.keys(hashes) : listProjectFiles(project.root, /\.collision\.json$/);
  return files.every((file) => !file.endsWith(".collision.json") || inputs.has(file));
}

/** Updates `.takten/.types-manifest.json` quietly after type generation succeeds. */
export async function writeTypesManifest(
  project: Project,
  groupsToUpdate: Iterable<FreshnessGroup> = ALL_FRESHNESS_GROUPS,
  documents?: GeneratedDocuments,
  baked?: BakeInputs,
): Promise<void> {
  const existing = readManifest(project);
  const groups: Partial<Record<FreshnessGroup, typeof GroupManifest.Type>> = {
    ...existing?.groups,
  };
  for (const group of groupsToUpdate) {
    const inputs = collectGroupInputs(project, group, documents?.authoringSources);
    if (group === "documents" && baked && !bakeInputsCurrent(project, baked, documents, inputs)) {
      throw new Error("[build] Bake inputs changed during publication");
    }
    groups[group] = {
      inputs,
      outputs: collectGroupOutputs(project, group),
    };
  }
  const manifest = {
    version: MANIFEST_VERSION,
    groups,
  };
  await writeIfChanged(
    join(project.root, MANIFEST_REL_PATH),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

function formatInputList(items: readonly string[], limit = 5): string {
  if (items.length <= limit) return items.join(", ");
  return `${items.slice(0, limit).join(", ")} (+${items.length - limit} more)`;
}

function syntheticInputLabel(key: string, project: Project): string {
  if (key === "assets:paths") return `${projectRel(project, project.assetsDir)}/`;
  if (key === "config:layout") return "takten.json";
  return key;
}

/**
 * Checks whether `.takten/` generated types and modules match the current project source inputs
 * (`tables.ts`, `*.csv`, `*.messages`, `*.scene`, `*.prefab`, `assets`, migrations, shaders, `takten.json`).
 */
export function detectStaleTypes(project: Project): TypesFreshnessResult {
  const engineDir = join(project.root, ".takten");
  if (!existsSync(engineDir) || !existsSync(join(engineDir, "tsconfig.json"))) {
    return {
      fresh: false,
      missing: true,
      staleInputs: [".takten/"],
      staleOutputs: [],
      reason: "Generated types in .takten/ are missing. Run `takten types` to generate.",
    };
  }

  const staleInputs = new Set<string>();
  const staleOutputs = new Set<string>();
  const manifest = readManifest(project);

  // Imported authoring dependencies are only known after a successful generation.
  for (const group of ALL_FRESHNESS_GROUPS) {
    const recorded = manifest?.groups[group];
    if (!recorded) {
      staleOutputs.add(MANIFEST_REL_PATH);
      continue;
    }
    const currentInputs = collectGroupInputs(project, group, Object.keys(recorded.inputs));
    for (const [key, digest] of Object.entries(currentInputs)) {
      if (recorded.inputs[key] !== digest) staleInputs.add(syntheticInputLabel(key, project));
    }
    for (const key of Object.keys(recorded.inputs)) {
      if (!Object.hasOwn(currentInputs, key)) staleInputs.add(syntheticInputLabel(key, project));
    }
    for (const relOut of new Set([
      ...expectedGroupOutputs(project, group),
      ...Object.keys(recorded.outputs),
    ])) {
      const diskHash = hashFileIfExists(resolve(project.root, relOut));
      if (diskHash === undefined || recorded.outputs[relOut] !== diskHash) {
        staleOutputs.add(relOut);
      }
    }
  }

  const sortedInputs = [...staleInputs].sort();
  const sortedOutputs = [...staleOutputs].sort();

  if (sortedInputs.length === 0 && sortedOutputs.length === 0) {
    return {
      fresh: true,
      missing: false,
      staleInputs: [],
      staleOutputs: [],
      reason: undefined,
    };
  }

  const reason =
    sortedInputs.length > 0
      ? `Generated types in .takten/ are out of date because ${formatInputList(sortedInputs)} changed. Run \`takten types\` to regenerate.`
      : `Generated types in .takten/ are out of date because ${formatInputList(sortedOutputs)} changed or is missing. Run \`takten types\` to regenerate.`;

  return {
    fresh: false,
    missing: false,
    staleInputs: sortedInputs,
    staleOutputs: sortedOutputs,
    reason,
  };
}
