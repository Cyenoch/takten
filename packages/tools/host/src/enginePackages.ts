import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export const ENGINE_ROOT = resolve(import.meta.dir, "../../..");

const TOOLS = ["atlas", "tools/*"];
const RUNTIME = ["*", "features/*", "backends/*"];

const scanRuntime = (): string[] =>
  RUNTIME.flatMap((dir) => [...new Bun.Glob(`${dir}/package.json`).scanSync(ENGINE_ROOT)]).filter(
    (manifest) => manifest !== "atlas/package.json",
  );

const scanTools = (): string[] =>
  TOOLS.flatMap((dir) => [...new Bun.Glob(`${dir}/package.json`).scanSync(ENGINE_ROOT)]);

/** Holds every package of the engine (`packages/`). */
export const ENGINE_FOLDERS: readonly string[] = [ENGINE_ROOT];

/**
 * The real folder of every engine package reserved for tools and build plugins (`packages/atlas` and `packages/tools/*`).
 */
export function toolPackageFolders(): string[] {
  return scanTools().map((manifest) => realpathSync(dirname(join(ENGINE_ROOT, manifest))));
}

/**
 * The real folder of every package of the engine as it is now: a package may be added while the tools run.
 * Non-package folders below `ENGINE_ROOT` are ignored.
 */
export function enginePackageFolders(): string[] {
  return [...scanRuntime(), ...scanTools()].map((manifest) =>
    realpathSync(dirname(join(ENGINE_ROOT, manifest))),
  );
}

/**
 * Whether a real path is code of the engine: below one of `packages` (by default those there now), and neither in
 * `node_modules` nor in a folder whose name begins with a dot, like the `.takten/` that tools write for a project.
 */
export function isEngineSource(
  file: string,
  packages: readonly string[] = enginePackageFolders(),
): boolean {
  const pkg = packages.find((folder) => file.startsWith(`${folder}/`));
  if (pkg === undefined) return false;
  const folders = file
    .slice(pkg.length + 1)
    .split("/")
    .slice(0, -1);
  return !folders.some((name) => name === "node_modules" || name.startsWith("."));
}

type ExportTarget = string | { readonly default: string };

/**
 * Every import specifier the engine offers, with the source file behind it. Projects always get the engine
 * their CLI belongs to, so they need no install step and can never load two copies of it.
 * Only plugins of the tools may use `atlas` and the packages in `tools/`; games may not.
 */
export function enginePackages(user: "game" | "plugin"): ReadonlyMap<string, string> {
  const manifests = (user === "game" ? scanRuntime() : [...scanRuntime(), ...scanTools()]).sort();
  const files = new Map<string, string>();
  for (const manifest of manifests) {
    const path = join(ENGINE_ROOT, manifest);
    const pkg = JSON.parse(readFileSync(path, "utf8")) as {
      name: string;
      exports?: Record<string, ExportTarget>;
    };
    for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
      const file = typeof target === "string" ? target : target.default;
      files.set(join(pkg.name, subpath), join(dirname(path), file));
    }
  }
  return files;
}
