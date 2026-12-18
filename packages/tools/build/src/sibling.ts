import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * Resolves a sibling module inside `@takten/build` across both monorepo source (`*.ts`)
 * and compiled npm package output (`dist/*.js`).
 */
export function resolveBuildSibling(baseDir: string, relTsPath: string): string {
  const tsPath = join(baseDir, relTsPath);
  if (existsSync(tsPath)) return tsPath;
  const jsPath = tsPath.replace(/\.[cm]?tsx?$/, ".js");
  return existsSync(jsPath) ? jsPath : tsPath;
}

/**
 * Returns `[dtsPath, jsPath]` for compiled `@takten/build` entries when a sibling `.d.ts` exists,
 * or `[entryPath]` in monorepo source mode.
 */
export function resolveBuildTypeEntry(baseDir: string, relTsPath: string): readonly string[] {
  const resolved = resolveBuildSibling(baseDir, relTsPath);
  if (resolved.endsWith(".js")) {
    const dtsPath = resolved.replace(/\.js$/, ".d.ts");
    if (existsSync(dtsPath)) return [dtsPath, resolved];
  }
  return [resolved];
}
