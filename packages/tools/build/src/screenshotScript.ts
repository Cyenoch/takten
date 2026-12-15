import { lstatSync, realpathSync } from "node:fs";
import { stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CliUsageError, ProblemError } from "@takten/tools-host";

import type { PlayedGame } from "./playedGame";

/** TypeScript or JavaScript scenario function executed against a live `PlayedGame`. */
export type ScreenshotScenario = (game: PlayedGame) => Promise<void> | void;

const SCENARIO_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"]);

/**
 * Defines a strongly-typed screenshot scenario function for `@takten/build/play`.
 * Enables IDE autocompletion and type checking for `PlayedGame` inside `.ts` scenario files.
 */
export function defineScreenshotScenario(
  fn: ScreenshotScenario,
): (game: PlayedGame) => Promise<void> {
  if (typeof fn !== "function") {
    throw new TypeError("[play] defineScreenshotScenario expects a scenario function");
  }
  return async (game: PlayedGame) => {
    await fn(game);
  };
}

/** Returns whether `filePath` has a supported scenario script extension. */
export function isScreenshotScenarioPath(filePath: string): boolean {
  return SCENARIO_EXTENSIONS.has(extname(filePath).toLowerCase());
}

function isRelativeContainedPath(value: string): string | true {
  if (value.includes("\0")) return "screenshot path must not contain NUL bytes";
  if (value.length === 0) return "screenshot path must not be empty";
  if (
    isAbsolute(value) ||
    value.startsWith("/") ||
    value.startsWith("\\") ||
    /^[A-Za-z]:/.test(value)
  ) {
    return "screenshot path must be relative to the output directory";
  }
  const segments = value.split(/[/\\]+/);
  if (segments.includes("..")) return "screenshot path must not contain '..' parent segments";
  if (segments.every((seg) => seg.length === 0 || seg === ".")) {
    return "screenshot path must name a file";
  }
  return true;
}

function resolveRealBaseDir(baseDir: string): string {
  const absBase = resolve(baseDir);
  const missing: string[] = [];
  let probe = absBase;
  for (;;) {
    const st = lstatSync(probe, { bigint: true, throwIfNoEntry: false });
    if (st !== undefined) {
      const realProbe = realpathSync.native(probe);
      return missing.length === 0 ? realProbe : resolve(realProbe, ...missing);
    }
    const parent = resolve(probe, "..");
    if (parent === probe) return absBase;
    missing.unshift(probe.slice(parent.length).replace(/^[/\\]+/, ""));
    probe = parent;
  }
}

/**
 * Resolves a scenario screenshot output path strictly inside `baseOutDir`, rejecting NUL bytes,
 * absolute or parent-escaping paths, directories, and symlinks on target or existing parent segments.
 */
export function resolveScreenshotOutPath(baseOutDir: string, relativeOut: string): string {
  const fail = (message: string): never => {
    throw new ProblemError(`[screenshot] screenshot.out: ${message}`, [
      { severity: "error", code: "usage", path: "screenshot.out", message },
    ]);
  };

  const check = isRelativeContainedPath(relativeOut);
  if (check !== true) fail(check);

  const segments = relativeOut.split(/[/\\]+/).filter((seg) => seg.length > 0 && seg !== ".");
  const realBase = resolveRealBaseDir(baseOutDir);
  let current = realBase;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    current = join(current, seg);
    const st = lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (st === undefined) break;
    if (st.isSymbolicLink()) {
      fail(`symbolic link at "${seg}" escapes or bypasses output directory containment`);
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      fail(`intermediate path segment "${seg}" is not a directory`);
    }
    if (i === segments.length - 1 && st.isDirectory()) {
      fail(`target path "${seg}" is a directory`);
    }
  }
  const resolvedTarget = resolve(realBase, ...segments);
  const rel = relative(realBase, resolvedTarget);
  if (
    rel === "" ||
    rel === ".." ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    fail("screenshot path escapes the output directory");
  }
  return resolvedTarget;
}

let playResolverRegistered = false;
let scenarioReloadSeq = 0;
const scenarioRequire = createRequire(import.meta.url);

function ensurePlayImportResolver(): void {
  if (playResolverRegistered) return;
  playResolverRegistered = true;
  Bun.plugin({
    name: "takten-screenshot-play-resolver",
    setup(build) {
      build.module("@takten/build/play", async () => {
        const mod = await import("./play");
        return { exports: { ...mod }, loader: "object" };
      });
    },
  });
}

/**
 * Validates and loads a TypeScript/JavaScript screenshot scenario module from `scriptPath`,
 * returning its `default` or named `run` scenario function.
 */
export async function loadScreenshotScenario(scriptPath: string): Promise<ScreenshotScenario> {
  if (scriptPath.includes("\0")) {
    throw new CliUsageError({ message: "scenario script path must not contain NUL bytes" });
  }
  const absPath = resolve(process.cwd(), scriptPath);
  let st: Awaited<ReturnType<typeof stat>>;
  try {
    st = await stat(absPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new CliUsageError({ message: `scenario script "${scriptPath}" does not exist` });
    }
    throw error;
  }
  if (st.isDirectory()) {
    throw new CliUsageError({ message: `scenario script "${scriptPath}" is a directory` });
  }
  if (!isScreenshotScenarioPath(scriptPath)) {
    throw new CliUsageError({
      message: `scenario script "${scriptPath}" must be a .ts, .mts, .cts, .js, .mjs, or .cjs module`,
    });
  }

  ensurePlayImportResolver();
  const realScript = realpathSync.native(absPath);
  delete scenarioRequire.cache[realScript];
  let loaded: unknown;
  try {
    try {
      loaded = scenarioRequire(realScript);
    } catch (requireError) {
      const detail = requireError instanceof Error ? requireError.message : String(requireError);
      if (!detail.includes('use "await import()" instead')) {
        throw requireError;
      }
      const url = `${pathToFileURL(realScript).href}?taktenReload=${++scenarioReloadSeq}&mtime=${Math.trunc(st.mtimeMs)}`;
      loaded = await import(url);
    }
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    throw new ProblemError(
      `[screenshot] failed to load scenario "${scriptPath}": ${detail}`,
      [{ severity: "error", code: "usage", file: scriptPath, message: detail }],
      { cause },
    );
  }

  if (typeof loaded === "function") {
    return loaded as ScreenshotScenario;
  }
  const mod = loaded as { readonly default?: unknown; readonly run?: unknown };
  if (typeof mod.default === "function") {
    return mod.default as ScreenshotScenario;
  }
  if (typeof mod.run === "function") {
    return mod.run as ScreenshotScenario;
  }
  const defaultObj =
    typeof mod.default === "object" && mod.default !== null
      ? (mod.default as { readonly run?: unknown })
      : undefined;
  if (typeof defaultObj?.run === "function") {
    return defaultObj.run as ScreenshotScenario;
  }
  if (mod.run !== undefined || defaultObj?.run !== undefined) {
    throw new ProblemError(
      `[screenshot] scenario "${scriptPath}" named "run" export must be a function`,
      [
        {
          severity: "error",
          code: "usage",
          file: scriptPath,
          message: 'named "run" export must be a function',
        },
      ],
    );
  }
  if (mod.default !== undefined && defaultObj === undefined) {
    throw new ProblemError(
      `[screenshot] scenario "${scriptPath}" default export must be a function`,
      [
        {
          severity: "error",
          code: "usage",
          file: scriptPath,
          message: "default export must be a function",
        },
      ],
    );
  }
  throw new ProblemError(
    `[screenshot] scenario "${scriptPath}" must export a default function (via defineScreenshotScenario) or a named "run" function`,
    [
      {
        severity: "error",
        code: "usage",
        file: scriptPath,
        message: 'missing default or named "run" export',
      },
    ],
  );
}
