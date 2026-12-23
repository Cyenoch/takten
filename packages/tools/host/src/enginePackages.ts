import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, posix, resolve } from "node:path";

const MONOREPO_CANDIDATE = resolve(import.meta.dir, "../../..");
const SCOPE_CANDIDATE = resolve(import.meta.dir, "../..");
const OWN_PACKAGE_DIR = resolve(import.meta.dir, "..");

const TOOLS = ["atlas", "tools/*"];
const RUNTIME = ["*", "features/*", "backends/*"];

const TOOL_PACKAGE_NAMES = new Set<string>([
  "@takten/atlas",
  "@takten/build",
  "@takten/cli",
  "@takten/desktop",
  "@takten/editor",
  "@takten/tools-host",
  "@takten/media",
  "@takten/relay",
  "@takten/release",
  "@takten/save-server",
  "@takten/session",
  "@takten/voxel",
]);

const IGNORED_PACKAGE_NAMES = new Set<string>([
  "@takten/content-mapper",
  "@takten/ecs-bench-compare",
  "@takten/ecs-effect-check",
]);

const isMonorepoLayout = (): boolean =>
  existsSync(join(MONOREPO_CANDIDATE, "core/package.json")) &&
  existsSync(join(MONOREPO_CANDIDATE, "features"));

const isMonorepo = isMonorepoLayout();

const scanMonorepoRuntime = (): string[] =>
  RUNTIME.flatMap((dir) => [...new Bun.Glob(`${dir}/package.json`).scanSync(MONOREPO_CANDIDATE)])
    .filter((manifest) => manifest !== "atlas/package.json" && manifest !== "takten/package.json")
    .map((manifest) => join(MONOREPO_CANDIDATE, manifest));

const scanMonorepoTools = (): string[] =>
  TOOLS.flatMap((dir) => [...new Bun.Glob(`${dir}/package.json`).scanSync(MONOREPO_CANDIDATE)]).map(
    (manifest) => join(MONOREPO_CANDIDATE, manifest),
  );

type ExportTarget =
  | string
  | {
      readonly types?: string;
      readonly import?: string | { readonly types?: string; readonly default?: string };
      readonly default?: string;
    };

interface PackageManifest {
  readonly name: string;
  readonly exports?: Readonly<Record<string, ExportTarget>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

const isEnginePackageName = (name: string): boolean =>
  name.startsWith("@takten/") &&
  !name.startsWith("@takten/example-") &&
  !IGNORED_PACKAGE_NAMES.has(name);

function safeReadManifest(manifestPath: string): PackageManifest | undefined {
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<PackageManifest>;
    if (typeof parsed.name !== "string" || !isEnginePackageName(parsed.name)) return undefined;
    return parsed as PackageManifest;
  } catch {
    return undefined;
  }
}

function discoverInstalledManifests(): Map<
  string,
  { readonly dir: string; readonly pkg: PackageManifest }
> {
  const found = new Map<string, { readonly dir: string; readonly pkg: PackageManifest }>();
  const queue: string[] = [];

  const enqueueManifest = (manifestPath: string) => {
    if (!existsSync(manifestPath)) return;
    const pkg = safeReadManifest(manifestPath);
    if (!pkg || found.has(pkg.name)) return;
    const dir = realpathSync(dirname(manifestPath));
    found.set(pkg.name, { dir, pkg });
    for (const dep of Object.keys({
      ...pkg.dependencies,
      ...pkg.peerDependencies,
      ...pkg.optionalDependencies,
    })) {
      if (isEnginePackageName(dep) && !found.has(dep)) {
        queue.push(dep);
      }
    }
  };

  enqueueManifest(join(OWN_PACKAGE_DIR, "package.json"));

  if (basename(SCOPE_CANDIDATE) === "@takten" && existsSync(SCOPE_CANDIDATE)) {
    for (const entry of readdirSync(SCOPE_CANDIDATE, { withFileTypes: true })) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      enqueueManifest(join(SCOPE_CANDIDATE, entry.name, "package.json"));
    }
  }

  const resolvers: NodeRequire[] = [];
  for (const anchor of [import.meta.url, process.argv[1]]) {
    if (!anchor) continue;
    try {
      resolvers.push(createRequire(anchor));
    } catch {
      // Anchor may not be a valid filesystem/file URL path.
    }
  }
  for (const req of resolvers) {
    try {
      enqueueManifest(req.resolve("@takten/cli/package.json"));
    } catch {
      // `@takten/cli` may not be present in minimal runtime-only installs.
    }
  }

  while (queue.length > 0) {
    const dep = queue.shift()!;
    if (found.has(dep)) continue;
    for (const [, entry] of found) {
      try {
        const req = createRequire(join(entry.dir, "package.json"));
        enqueueManifest(req.resolve(`${dep}/package.json`));
        break;
      } catch {
        // Try next discovered package anchor.
      }
    }
    if (!found.has(dep)) {
      for (const req of resolvers) {
        try {
          enqueueManifest(req.resolve(`${dep}/package.json`));
          break;
        } catch {
          // Continue searching remaining resolvers.
        }
      }
    }
  }

  return found;
}

/** Holds the engine's package root (`packages/` in monorepo, or `@takten` scope folder when installed). */
export const ENGINE_ROOT = isMonorepo
  ? MONOREPO_CANDIDATE
  : basename(SCOPE_CANDIDATE) === "@takten"
    ? SCOPE_CANDIDATE
    : OWN_PACKAGE_DIR;

/**
 * The real folder of every engine package reserved for tools and build plugins (`packages/atlas` and `packages/tools/*`).
 */
export function toolPackageFolders(): string[] {
  if (isMonorepo) {
    return scanMonorepoTools().map((manifest) => realpathSync(dirname(manifest)));
  }
  return [...discoverInstalledManifests().values()]
    .filter(({ pkg }) => TOOL_PACKAGE_NAMES.has(pkg.name))
    .map(({ dir }) => dir)
    .sort();
}

/**
 * The real folder of every package of the engine as it is now: a package may be added while the tools run.
 * Non-package folders below `ENGINE_ROOT` are ignored.
 */
export function enginePackageFolders(): string[] {
  if (isMonorepo) {
    return [...scanMonorepoRuntime(), ...scanMonorepoTools()].map((manifest) =>
      realpathSync(dirname(manifest)),
    );
  }
  return [...discoverInstalledManifests().values()].map(({ dir }) => dir).sort();
}

/** Holds every folder containing engine packages (`[ENGINE_ROOT]` in monorepo, or all installed package dirs). */
export const ENGINE_FOLDERS: readonly string[] = isMonorepo
  ? [ENGINE_ROOT]
  : enginePackageFolders();

/**
 * Resolves the real directory of a specific `@takten/*` engine package in both monorepo and installed `node_modules` layouts.
 */
export function enginePackageDir(name: string): string | undefined {
  if (isMonorepo) {
    for (const manifest of [...scanMonorepoRuntime(), ...scanMonorepoTools()]) {
      const pkg = safeReadManifest(manifest);
      if (pkg?.name === name) return realpathSync(dirname(manifest));
    }
    return undefined;
  }
  return discoverInstalledManifests().get(name)?.dir;
}

/**
 * Whether a real path is code of the engine: below one of `packages` (by default those there now), and neither in
 * `node_modules` nor in a folder whose name begins with a dot, like the `.takten/` that tools write for a project.
 */
export function isEngineSource(
  file: string,
  packages: readonly string[] = enginePackageFolders(),
): boolean {
  const normFile = file.replaceAll("\\", "/");
  const pkg = packages
    .map((folder) => folder.replaceAll("\\", "/"))
    .find((folder) => normFile.startsWith(`${folder}/`));
  if (pkg === undefined) return false;
  const folders = normFile
    .slice(pkg.length + 1)
    .split("/")
    .slice(0, -1);
  return !folders.some((name) => name === "node_modules" || name.startsWith("."));
}

function collectManifests(user: "game" | "plugin"): readonly {
  readonly dir: string;
  readonly pkg: PackageManifest;
}[] {
  if (isMonorepo) {
    const paths = (
      user === "game" ? scanMonorepoRuntime() : [...scanMonorepoRuntime(), ...scanMonorepoTools()]
    ).sort();
    const out: { readonly dir: string; readonly pkg: PackageManifest }[] = [];
    for (const manifestPath of paths) {
      const pkg = safeReadManifest(manifestPath);
      if (pkg) out.push({ dir: dirname(manifestPath), pkg });
    }
    return out;
  }
  const installed = [...discoverInstalledManifests().values()].sort((a, b) =>
    a.pkg.name < b.pkg.name ? -1 : a.pkg.name > b.pkg.name ? 1 : 0,
  );
  return user === "game"
    ? installed.filter(({ pkg }) => !TOOL_PACKAGE_NAMES.has(pkg.name))
    : installed;
}

const joinSpecifier = (name: string, subpath: string): string =>
  subpath === "." ? name : posix.join(name, subpath);

function resolveExportFiles(
  dir: string,
  target: ExportTarget,
): { readonly runtime: string; readonly types?: string } | undefined {
  if (typeof target === "string") {
    return { runtime: join(dir, target) };
  }
  const runtimeRel =
    (typeof target.import === "string" ? target.import : target.import?.default) ?? target.default;
  if (typeof runtimeRel !== "string") return undefined;
  const typesRel =
    target.types ?? (typeof target.import === "object" ? target.import.types : undefined);
  return {
    runtime: join(dir, runtimeRel),
    ...(typeof typesRel === "string" ? { types: join(dir, typesRel) } : {}),
  };
}

/**
 * Every import specifier the engine offers, with the runtime entry file behind it. Projects always get the engine
 * their CLI belongs to, so they need no install step and can never load two copies of it.
 * Only plugins of the tools may use `atlas` and the packages in `tools/`; games may not.
 */
export function enginePackages(user: "game" | "plugin"): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  for (const { dir, pkg } of collectManifests(user)) {
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      const resolved = resolveExportFiles(dir, target);
      if (resolved) files.set(joinSpecifier(pkg.name, subpath), resolved.runtime);
    }
  }
  return files;
}

/**
 * Every import specifier the engine offers, mapped to `[typesPath, runtimePath]` (or `[runtimePath]` when identical)
 * for generated `tsconfig.json` `paths` across both raw `.ts` monorepo sources and compiled `dist/*.d.ts` packages.
 */
export function engineTypePackages(
  user: "game" | "plugin",
): ReadonlyMap<string, readonly string[]> {
  const entries = new Map<string, readonly string[]>();
  for (const { dir, pkg } of collectManifests(user)) {
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      const resolved = resolveExportFiles(dir, target);
      if (!resolved) continue;
      const list =
        resolved.types !== undefined && resolved.types !== resolved.runtime
          ? [resolved.types, resolved.runtime]
          : [resolved.runtime];
      entries.set(joinSpecifier(pkg.name, subpath), list);
    }
  }
  return entries;
}
