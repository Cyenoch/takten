import { existsSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dir, "../..");
export const RELEASE_DIR = join(REPO_ROOT, ".release");
export const STAGE_DIR = join(RELEASE_DIR, "stage");
export const TARBALLS_DIR = join(RELEASE_DIR, "tarballs");
export const MANIFEST_PATH = join(RELEASE_DIR, "manifest.json");

export interface ReleasePaths {
  readonly releaseDir: string;
  readonly stageDir: string;
  readonly tarballsDir: string;
  readonly manifestPath: string;
}

export function resolveReleasePaths(argv: readonly string[] = []): ReleasePaths {
  let releaseDir = RELEASE_DIR;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--out-dir" && i + 1 < argv.length) {
      releaseDir = resolve(argv[++i]!);
    } else if (arg.startsWith("--out-dir=")) {
      releaseDir = resolve(arg.slice("--out-dir=".length));
    }
  }
  return {
    releaseDir,
    stageDir: join(releaseDir, "stage"),
    tarballsDir: join(releaseDir, "tarballs"),
    manifestPath: join(releaseDir, "manifest.json"),
  };
}

export const REPO_GIT_URL = "git+https://github.com/Cyenoch/takten.git";
export const REPO_HOMEPAGE = "https://github.com/Cyenoch/takten#readme";
export const REPO_BUGS = "https://github.com/Cyenoch/takten/issues";

export type ExportValue =
  | string
  | {
      readonly types?: string;
      readonly default?: string;
    };

export interface SourceManifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly license?: string;
  readonly type?: string;
  readonly sideEffects?: boolean | readonly string[];
  readonly description?: string;
  readonly bin?: Record<string, string> | string;
  readonly main?: string;
  readonly module?: string;
  readonly types?: string;
  readonly exports?: Readonly<Record<string, ExportValue>>;
  readonly dependencies?: Readonly<Record<string, string>>;
  readonly devDependencies?: Readonly<Record<string, string>>;
  readonly peerDependencies?: Readonly<Record<string, string>>;
  readonly peerDependenciesMeta?: Readonly<Record<string, unknown>>;
  readonly optionalDependencies?: Readonly<Record<string, string>>;
}

export interface PublishablePackage {
  readonly name: string;
  readonly slug: string;
  readonly dir: string;
  readonly relDir: string;
  readonly manifest: SourceManifest;
  readonly stageDir: string;
  readonly rootDir: "src" | "pkg";
  readonly runtimeEnv: "universal" | "bun";
  readonly needsBunTypes: boolean;
  readonly needsReactTypes: boolean;
  readonly needsGameEnvTypes: boolean;
}

export interface ReleaseManifestEntry {
  readonly name: string;
  readonly version: string;
  readonly slug: string;
  readonly relDir: string;
  readonly tarball: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly unpackedFiles: number;
  readonly dependencies: readonly string[];
}

export interface ReleaseManifest {
  readonly generatedAt: string;
  readonly packages: readonly ReleaseManifestEntry[];
}

export function parsePackagesSelection(argv: readonly string[]): string[] | undefined {
  let rawList: string | undefined;
  let rawJson: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--packages" && i + 1 < argv.length) {
      rawList = argv[++i];
    } else if (arg.startsWith("--packages=")) {
      rawList = arg.slice("--packages=".length);
    } else if (arg === "--packages-json" && i + 1 < argv.length) {
      rawJson = argv[++i];
    } else if (arg.startsWith("--packages-json=")) {
      rawJson = arg.slice("--packages-json=".length);
    }
  }

  if (rawJson !== undefined) {
    const parsed = JSON.parse(rawJson) as unknown;
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new Error("--packages-json must be a JSON array of package paths or names");
    }
    return parsed.map((item) => item.trim()).filter((item) => item.length > 0);
  }
  if (rawList !== undefined) {
    return rawList
      .split(",")
      .map((item) => item.trim())
      .filter((item) => item.length > 0);
  }
  return undefined;
}

export function selectPublishablePackages(
  orderedAll: readonly PublishablePackage[],
  selection: readonly string[] | undefined,
): PublishablePackage[] {
  if (selection === undefined) return [...orderedAll];
  const byPath = new Map(orderedAll.map((p) => [p.relDir, p]));
  const byName = new Map(orderedAll.map((p) => [p.name, p]));
  const wanted = new Set<string>();
  for (const token of selection) {
    const normalized = token.replace(/\/+$/, "");
    const match = byPath.get(normalized) ?? byName.get(normalized);
    if (!match) {
      throw new Error(`Unknown publishable package selector: "${token}"`);
    }
    wanted.add(match.name);
  }
  return orderedAll.filter((p) => wanted.has(p.name));
}

export function transitiveClosure(
  orderedAll: readonly PublishablePackage[],
  selected: readonly PublishablePackage[],
): PublishablePackage[] {
  const byName = new Map(orderedAll.map((p) => [p.name, p]));
  const known = new Set(byName.keys());
  const needed = new Set<string>();
  const queue = selected.map((p) => p.name);
  while (queue.length > 0) {
    const name = queue.shift()!;
    if (needed.has(name)) continue;
    needed.add(name);
    const pkg = byName.get(name);
    if (!pkg) continue;
    for (const dep of internalDepsOf(pkg, known)) {
      if (!needed.has(dep)) queue.push(dep);
    }
  }
  // If `@takten/transform` is in closure, ensure `@takten/scene` is too (and vice-versa) for authoring typecheck.
  if (needed.has("@takten/transform") && !needed.has("@takten/scene")) {
    for (const extra of transitiveClosure(orderedAll, [byName.get("@takten/scene")!])) {
      needed.add(extra.name);
    }
  }
  return orderedAll.filter((p) => needed.has(p.name));
}

export function npmDistTagForVersion(version: string): string {
  const dash = version.indexOf("-");
  if (dash === -1) return "latest";
  const pre = version.slice(dash + 1);
  const tag = pre.split(".")[0];
  return tag && tag.length > 0 ? tag : "prerelease";
}

const EXCLUDED_PACKAGE_DIRS = new Set([
  "packages/backends/physics2d-builtin",
  "packages/tools/desktop",
  "packages/ecs/bench-compare",
  "packages/ecs/effect-check",
  "packages/tools/host/src/contentMapper",
]);

const BUN_ENGINE_PACKAGES = new Set([
  "@takten/server",
  "@takten/build",
  "@takten/cli",
  "@takten/editor",
  "@takten/tools-host",
  "@takten/media",
  "@takten/relay",
  "@takten/release",
  "@takten/save-server",
  "@takten/session",
  "takten",
]);

const BUN_TYPE_PACKAGES = new Set([
  "@takten/atlas",
  "@takten/commands",
  "@takten/ecs",
  "@takten/core",
  "@takten/platform",
  "@takten/net",
  "@takten/physics2d",
  "@takten/physics2d-box2d",
  "@takten/audio-webaudio",
  "@takten/audio-native",
  "@takten/render-native",
  "@takten/save",
  "@takten/server",
  "@takten/build",
  "@takten/cli",
  "@takten/editor",
  "@takten/tools-host",
  "@takten/media",
  "@takten/relay",
  "@takten/release",
  "@takten/save-server",
  "@takten/session",
  "takten",
]);

const PKG_ROOT_DIR_PACKAGES = new Set(["@takten/ecs", "@takten/atlas"]);

export function slugOf(name: string): string {
  return name.startsWith("@") ? name.slice(1).replaceAll("/", "-") : name;
}

export function discoverPublishablePackages(stageDir = STAGE_DIR): readonly PublishablePackage[] {
  const glob = new Bun.Glob("packages/**/package.json");
  const list: PublishablePackage[] = [];

  for (const relManifest of [...glob.scanSync({ cwd: REPO_ROOT })].sort()) {
    if (relManifest.includes("node_modules/")) continue;
    const relDir = dirname(relManifest).replaceAll("\\", "/");
    if (EXCLUDED_PACKAGE_DIRS.has(relDir)) continue;

    const absManifest = join(REPO_ROOT, relManifest);
    const manifest = JSON.parse(readFileSync(absManifest, "utf8")) as SourceManifest;
    // The in-repo device check shares engine fixtures through source package resolution.
    // Exclude those entry points before computing both build paths and the staged manifest.
    const exports = Object.fromEntries(
      Object.entries(manifest.exports ?? {}).filter(([key]) => key !== "./testing/device"),
    );
    const slug = slugOf(manifest.name);
    const dir = dirname(absManifest);

    list.push({
      name: manifest.name,
      slug,
      dir,
      relDir,
      manifest: { ...manifest, exports },
      stageDir: join(stageDir, slug),
      rootDir: PKG_ROOT_DIR_PACKAGES.has(manifest.name) ? "pkg" : "src",
      runtimeEnv: BUN_ENGINE_PACKAGES.has(manifest.name) ? "bun" : "universal",
      needsBunTypes: BUN_TYPE_PACKAGES.has(manifest.name),
      needsReactTypes: manifest.name === "@takten/editor",
      needsGameEnvTypes:
        !BUN_ENGINE_PACKAGES.has(manifest.name) && manifest.name !== "@takten/atlas",
    });
  }

  return list;
}

export function internalDepsOf(pkg: PublishablePackage, known: ReadonlySet<string>): string[] {
  const raw = {
    ...pkg.manifest.dependencies,
    ...pkg.manifest.peerDependencies,
    ...pkg.manifest.optionalDependencies,
  };
  return Object.keys(raw)
    .filter((dep) => known.has(dep) && dep !== pkg.name)
    .sort();
}

/**
 * Computes topological publish order (dependencies first, dependents last).
 * Handles the sole mutual type-cycle edge (`@takten/scene` <-> `@takten/transform`) deterministically.
 */
export function sortTopologically(packages: readonly PublishablePackage[]): PublishablePackage[] {
  const byName = new Map(packages.map((p) => [p.name, p]));
  const known = new Set(byName.keys());
  const inDegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();

  for (const pkg of packages) {
    inDegree.set(pkg.name, 0);
    dependents.set(pkg.name, []);
  }

  for (const pkg of packages) {
    for (const dep of internalDepsOf(pkg, known)) {
      // Break the known scene <-> transform authoring cycle so transform publishes/orders cleanly before scene.
      if (pkg.name === "@takten/transform" && dep === "@takten/scene") continue;
      inDegree.set(pkg.name, (inDegree.get(pkg.name) ?? 0) + 1);
      dependents.get(dep)!.push(pkg.name);
    }
  }

  const ready = packages
    .map((p) => p.name)
    .filter((name) => (inDegree.get(name) ?? 0) === 0)
    .sort();
  const ordered: PublishablePackage[] = [];

  while (ready.length > 0) {
    const current = ready.shift()!;
    ordered.push(byName.get(current)!);
    for (const next of (dependents.get(current) ?? []).sort()) {
      const rem = (inDegree.get(next) ?? 0) - 1;
      inDegree.set(next, rem);
      if (rem === 0) {
        ready.push(next);
        ready.sort();
      }
    }
  }

  if (ordered.length !== packages.length) {
    const remaining = packages
      .filter((p) => !ordered.some((o) => o.name === p.name))
      .map((p) => p.name);
    throw new Error(
      `Unexpected dependency cycle among publishable packages: ${remaining.join(", ")}`,
    );
  }

  return ordered;
}

/**
 * Partitions an ordered item list into parallelizable dependency waves where every item in wave `k`
 * depends only on items in waves `< k` (or items outside the selection). Breaks the known
 * `@takten/transform` <-> `@takten/scene` cycle consistently with `sortTopologically`.
 */
export function groupByDependencyWaves<
  T extends { readonly name: string; readonly dependencies: readonly string[] },
>(items: readonly T[]): readonly (readonly T[])[] {
  const selected = new Set(items.map((item) => item.name));
  const remaining = new Map(items.map((item) => [item.name, item]));
  const completed = new Set<string>();
  const waves: T[][] = [];

  while (remaining.size > 0) {
    const wave: T[] = [];
    for (const item of items) {
      if (!remaining.has(item.name)) continue;
      const depsReady = item.dependencies.every((dep) => {
        if (!selected.has(dep)) return true;
        if (item.name === "@takten/transform" && dep === "@takten/scene") return true;
        return completed.has(dep);
      });
      if (depsReady) {
        wave.push(item);
      }
    }
    if (wave.length === 0) {
      throw new Error(
        `Unexpected dependency cycle while building release waves: ${[...remaining.keys()].join(", ")}`,
      );
    }
    for (const item of wave) {
      completed.add(item.name);
      remaining.delete(item.name);
    }
    waves.push(wave);
  }

  return waves;
}

export function distPathForSource(pkg: PublishablePackage, sourceRel: string): string {
  const clean = sourceRel.replace(/^\.\//, "");
  const withoutSrc =
    pkg.rootDir === "src" && clean.startsWith("src/") ? clean.slice("src/".length) : clean;
  return `./dist/${withoutSrc.replace(/\.[cm]?tsx?$/, ".js")}`;
}

export function dtsPathForSource(pkg: PublishablePackage, sourceRel: string): string {
  return distPathForSource(pkg, sourceRel).replace(/\.js$/, ".d.ts");
}

export function rewriteExternalVersion(version: string): string {
  // Keep prerelease pins exact (e.g. `7.1.1-rc`); widen stable pinned `x.y.z` to `^x.y.z`.
  if (version.includes("-") || /^[\^~><*]/.test(version)) return version;
  if (/^\d+\.\d+\.\d+$/.test(version)) return `^${version}`;
  return version;
}

export function readRootLicense(): string {
  const licensePath = join(REPO_ROOT, "LICENSE");
  if (!existsSync(licensePath)) {
    throw new Error(`Missing root LICENSE at ${relative(REPO_ROOT, licensePath)}`);
  }
  return readFileSync(licensePath, "utf8");
}

/**
 * Visits module specifiers (`import`/`export ... from "..."`, `import "..."`, `import("...")`,
 * and `require("...")`) while skipping comments, shebang lines, and template/non-import strings.
 */
export function transformModuleSpecifiers(
  text: string,
  transform: (spec: string) => string | undefined,
): string {
  const out: string[] = [];
  let lastFlush = 0;
  let i = 0;
  const n = text.length;

  if (text.startsWith("#!")) {
    while (i < n && text.charCodeAt(i) !== 10) i++;
  }

  let prevIdent = "";
  let prevPunct = "";
  let beforeLParenIdent = "";

  while (i < n) {
    const ch = text.charCodeAt(i);

    if (ch === 47 && text.charCodeAt(i + 1) === 47) {
      i += 2;
      while (i < n && text.charCodeAt(i) !== 10) i++;
      continue;
    }
    if (ch === 47 && text.charCodeAt(i + 1) === 42) {
      i += 2;
      while (i < n && !(text.charCodeAt(i) === 42 && text.charCodeAt(i + 1) === 47)) i++;
      i += 2;
      continue;
    }
    if (ch === 96) {
      i++;
      while (i < n) {
        const tc = text.charCodeAt(i);
        if (tc === 92) {
          i += 2;
          continue;
        }
        if (tc === 96) {
          i++;
          break;
        }
        i++;
      }
      prevIdent = "";
      prevPunct = "";
      continue;
    }

    if (ch === 34 || ch === 39) {
      const quote = ch;
      const strStart = i + 1;
      i++;
      while (i < n) {
        const sc = text.charCodeAt(i);
        if (sc === 92) {
          i += 2;
          continue;
        }
        if (sc === quote) break;
        i++;
      }
      const strEnd = i;
      i++;
      const rawSpec = text.slice(strStart, strEnd);

      const isModuleSpecifier =
        prevIdent === "from" ||
        prevIdent === "import" ||
        (prevPunct === "(" && (beforeLParenIdent === "import" || beforeLParenIdent === "require"));

      if (isModuleSpecifier) {
        const nextSpec = transform(rawSpec);
        if (nextSpec !== undefined && nextSpec !== rawSpec) {
          out.push(text.slice(lastFlush, strStart), nextSpec);
          lastFlush = strEnd;
        }
      }

      prevIdent = "";
      prevPunct = "";
      beforeLParenIdent = "";
      continue;
    }

    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) {
      i++;
      continue;
    }

    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95 || ch === 36) {
      const start = i;
      i++;
      while (i < n) {
        const ic = text.charCodeAt(i);
        if (
          (ic >= 65 && ic <= 90) ||
          (ic >= 97 && ic <= 122) ||
          (ic >= 48 && ic <= 57) ||
          ic === 95 ||
          ic === 36
        ) {
          i++;
        } else {
          break;
        }
      }
      prevIdent = text.slice(start, i);
      prevPunct = "";
      continue;
    }

    if (ch === 40) {
      beforeLParenIdent = prevIdent;
      prevPunct = "(";
      prevIdent = "";
    } else {
      prevPunct = text[i] ?? "";
      prevIdent = "";
      beforeLParenIdent = "";
    }
    i++;
  }

  if (lastFlush === 0) return text;
  out.push(text.slice(lastFlush));
  return out.join("");
}

export function scanModuleSpecifiers(text: string): string[] {
  const found: string[] = [];
  transformModuleSpecifiers(text, (spec) => {
    found.push(spec);
    return undefined;
  });
  return found;
}
