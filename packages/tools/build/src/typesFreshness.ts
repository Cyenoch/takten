import { existsSync, lstatSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { writeIfChanged, type Project } from "@takten/tools-host";

import { scanAssets } from "./assets";
import { authoringFile } from "./authoring";
import { discoverComponentFiles } from "./componentDiscovery";
import { managedLocaleFiles } from "./i18n";
import { listProjectFiles } from "./projectFiles";
import type { TypeGenTarget } from "./projectTypes";
import { discoverProjectShaders } from "./shaders";

const MANIFEST_REL_PATH = ".takten/.types-manifest.json";
const MANIFEST_VERSION = 1;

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

interface GroupManifest {
  readonly inputs: Record<string, string>;
  readonly outputs: Record<string, string>;
}

interface TypesManifest {
  readonly version: number;
  readonly groups: Partial<Record<FreshnessGroup, GroupManifest>>;
}

export interface TypesFreshnessResult {
  readonly fresh: boolean;
  readonly missing: boolean;
  readonly staleInputs: readonly string[];
  readonly staleOutputs: readonly string[];
  readonly reason: string | undefined;
}

const ANIMATION_SUFFIXES = [".clip.json", ".machine.json", ".skin.json", ".skinset.json"] as const;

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
): { readonly hashes: Record<string, string>; readonly files: readonly string[] } {
  const hashes: Record<string, string> = {};
  const files: string[] = [];

  const addFile = (relPath: string) => {
    if (Object.hasOwn(hashes, relPath)) return;
    const abs = resolve(project.root, relPath);
    const digest = hashFileIfExists(abs);
    if (digest !== undefined) {
      hashes[relPath] = digest;
      files.push(relPath);
    }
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
      for (const rel of listProjectFiles(project.root, /\.(?:scene|prefab|motion3d\.json)$/)) {
        addFile(rel);
      }
      const authoringRel = projectRel(project, authoringFile(project));
      addFile(authoringRel);
      // A project can put hints and permission declarations in modules imported by the registry.
      for (const path of authoringInputs) {
        if (path.startsWith("src/") && projectRel(project, resolve(project.root, path)) === path)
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
        if (
          ANIMATION_SUFFIXES.some((suffix) => asset.path.endsWith(suffix)) ||
          /\.(?:voxel|glb)$/i.test(asset.path)
        ) {
          addFile(`${assetsRelDir}/${asset.path}`);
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
        for (const rel of discoverProjectShaders(project)) {
          addFile(rel);
        }
      } catch {
        // Invalid shader layout will be reported cleanly by shader compilation.
      }
      break;
    }
  }

  return { hashes, files };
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
        ".takten/documents.ts",
        ".takten/prefabs.ts",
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
        return discoverProjectShaders(project).length > 0 ? [".takten/shaders.gen.ts"] : [];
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

function readManifest(project: Project): TypesManifest | undefined {
  const abs = join(project.root, MANIFEST_REL_PATH);
  if (!existsSync(abs)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(abs, "utf8")) as Partial<TypesManifest>;
    if (
      parsed.version !== MANIFEST_VERSION ||
      typeof parsed.groups !== "object" ||
      !parsed.groups
    ) {
      return undefined;
    }
    return parsed as TypesManifest;
  } catch {
    return undefined;
  }
}

/** Updates `.takten/.types-manifest.json` quietly after type generation succeeds. */
export async function writeTypesManifest(
  project: Project,
  groupsToUpdate: Iterable<FreshnessGroup> = ALL_FRESHNESS_GROUPS,
  authoringSources: readonly string[] = [],
): Promise<void> {
  const existing = readManifest(project);
  const groups: Partial<Record<FreshnessGroup, GroupManifest>> = { ...existing?.groups };
  for (const group of groupsToUpdate) {
    groups[group] = {
      inputs: collectGroupInputs(project, group, authoringSources).hashes,
      outputs: collectGroupOutputs(project, group),
    };
  }
  const manifest: TypesManifest = {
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

  if (manifest) {
    for (const group of ALL_FRESHNESS_GROUPS) {
      const recorded = manifest.groups[group];
      const currentInputs = collectGroupInputs(
        project,
        group,
        Object.keys(recorded?.inputs ?? {}),
      ).hashes;
      if (!recorded) {
        for (const key of Object.keys(currentInputs)) {
          staleInputs.add(syntheticInputLabel(key, project));
        }
      } else {
        for (const [key, digest] of Object.entries(currentInputs)) {
          if (recorded.inputs[key] !== digest) {
            staleInputs.add(syntheticInputLabel(key, project));
          }
        }
        for (const key of Object.keys(recorded.inputs)) {
          if (!Object.hasOwn(currentInputs, key)) {
            staleInputs.add(syntheticInputLabel(key, project));
          }
        }
      }

      for (const relOut of expectedGroupOutputs(project, group)) {
        const diskHash = hashFileIfExists(resolve(project.root, relOut));
        if (diskHash === undefined || (recorded && recorded.outputs[relOut] !== diskHash)) {
          staleOutputs.add(relOut);
        }
      }
    }
  } else {
    // Fallback for projects whose `.takten/` predates `.types-manifest.json`: compare each group's inputs against that group's outputs.
    for (const group of ALL_FRESHNESS_GROUPS) {
      let groupMinOutMtimeMs = Number.POSITIVE_INFINITY;
      for (const relOut of expectedGroupOutputs(project, group)) {
        const absOut = resolve(project.root, relOut);
        if (!existsSync(absOut)) {
          staleOutputs.add(relOut);
        } else {
          groupMinOutMtimeMs = Math.min(groupMinOutMtimeMs, statSync(absOut).mtimeMs);
        }
      }
      if (Number.isFinite(groupMinOutMtimeMs)) {
        for (const relIn of collectGroupInputs(project, group).files) {
          const absIn = resolve(project.root, relIn);
          if (existsSync(absIn) && statSync(absIn).mtimeMs > groupMinOutMtimeMs) {
            staleInputs.add(relIn);
          }
        }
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
