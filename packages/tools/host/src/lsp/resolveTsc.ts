import { existsSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Effect } from "effect";

import { LspExecutableError } from "./types";

export interface ResolvedTsc {
  /** Path to the native TypeScript 7 compiler binary (`tsc` / `tsc.exe`). */
  readonly executable: string;
  readonly version: string;
  /** Whether TypeScript came from the game project's own `node_modules` or the engine's install. */
  readonly source: "project" | "engine";
}

export interface ResolveTscOptions {
  /**
   * When `true`, strictly ignores `<projectRoot>/node_modules/typescript` and resolves only the
   * engine-bundled TypeScript 7 binary (`source: "engine"`).
   */
  readonly requireEngineBinary?: boolean;
}

function parseMajorVersion(version: string): number | null {
  const match = /^(\d+)\.\d+\.\d+/.exec(version);
  return match === null ? null : Number(match[1]);
}

function readPackageVersion(tsPackageJsonPath: string): {
  readonly realPkg: string;
  readonly version: string;
} | null {
  try {
    const realPkg = realpathSync(tsPackageJsonPath);
    const pkg = JSON.parse(readFileSync(realPkg, "utf8")) as { readonly version?: unknown };
    const version = typeof pkg.version === "string" ? pkg.version : "unknown";
    return { realPkg, version };
  } catch {
    return null;
  }
}

function tryResolveNativeBinary(
  tsPackageJsonPath: string,
  source: "project" | "engine",
  requiredVersion?: string,
): ResolvedTsc | null {
  const pkgInfo = readPackageVersion(tsPackageJsonPath);
  if (pkgInfo === null) return null;
  const { realPkg, version } = pkgInfo;
  const major = parseMajorVersion(version);
  if (major === null || major < 7) return null;
  if (requiredVersion !== undefined && version !== requiredVersion) {
    return null;
  }

  const platformPkg = `@typescript/typescript-${process.platform}-${process.arch}/package.json`;
  const req = createRequire(realPkg);
  let platformPkgPath: string;
  try {
    platformPkgPath = req.resolve(platformPkg);
  } catch {
    return null;
  }
  const platformInfo = readPackageVersion(platformPkgPath);
  if (platformInfo === null) return null;
  if (requiredVersion !== undefined && platformInfo.version !== requiredVersion) {
    return null;
  }
  const binName = process.platform === "win32" ? "tsc.exe" : "tsc";
  const executable = join(dirname(platformInfo.realPkg), "lib", binName);
  if (!existsSync(executable)) return null;
  return { executable, version, source };
}

/**
 * Resolves the native TypeScript 7 binary for a game project.
 *
 * Checks the project's own `node_modules/typescript` first only when both `typescript` and its
 * native platform package exactly match the engine's pinned `typescript/async` SDK version (TS 7
 * native API protocols differ even between 7.0, 7.1-beta, and 7.1-rc), then falls back to the
 * engine's pinned TypeScript 7 install. Spawning the native Go binary directly avoids the Node/Bun
 * wrapper process and ensures `Scope` cleanup terminates the server immediately without leaving an
 * orphaned child.
 */
export const resolveTscExecutable = Effect.fn("ProjectLsp.resolveTscExecutable")(function* (
  projectRoot: string,
  options?: ResolveTscOptions,
): Effect.fn.Return<ResolvedTsc, LspExecutableError> {
  // Resolve the engine's pinned TypeScript first so we know the exact API version spoken by the
  // host's `typescript/async` client.
  let enginePkg: string;
  try {
    enginePkg = Bun.resolveSync("typescript/package.json", import.meta.dir);
  } catch (error) {
    return yield* new LspExecutableError({
      projectRoot,
      reason: `could not resolve engine typescript package: ${String(error)}`,
    });
  }
  const engineInfo = readPackageVersion(enginePkg);
  const engineMajor = engineInfo === null ? null : parseMajorVersion(engineInfo.version);
  if (engineInfo === null || engineMajor === null || engineMajor < 7) {
    return yield* new LspExecutableError({
      projectRoot,
      reason: `engine typescript at ${enginePkg} has unsupported version ${engineInfo?.version ?? "unknown"}`,
    });
  }

  // 1. Check the game project's own typescript installation first (unless requireEngineBinary is set).
  if (!options?.requireEngineBinary) {
    const projectPkg = join(projectRoot, "node_modules/typescript/package.json");
    if (existsSync(projectPkg)) {
      const fromProject = tryResolveNativeBinary(projectPkg, "project", engineInfo.version);
      if (fromProject !== null) return fromProject;
    }
  }

  // 2. Fall back to (or enforce) the engine's pinned TypeScript 7 package.
  const fromEngine = tryResolveNativeBinary(enginePkg, "engine", engineInfo.version);
  if (fromEngine === null) {
    return yield* new LspExecutableError({
      projectRoot,
      reason: `typescript at ${enginePkg} does not provide a native TS 7 binary for ${process.platform}-${process.arch}`,
    });
  }
  return fromEngine;
});
