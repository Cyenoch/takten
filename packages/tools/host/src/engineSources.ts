import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { enginePackageFolders, isEngineSource } from "./enginePackages";

const contentOf = (file: string): number | bigint => Bun.hash(readFileSync(file));

/**
 * The content of every file of the engine that Bun runs or bundles as code, when this module was first imported, by
 * real path. Bun reads a module once and keeps it, so a process imports this one before the rest of the engine, as
 * `takten` does: then every module that it runs was read from a file with this content, unless the file has changed
 * since. A process that imports the tools along with its other code, e.g. the tests of a project, has read those
 * files a moment before; only `takten` and what it starts, like the editor, are sure of what they compare with.
 * Never read when somebody first asks: by then a file may differ from the module in memory.
 */
const atStart = new Map<string, number | bigint>();
const startPackages = enginePackageFolders();
for (const folder of startPackages) {
  const code = new Bun.Glob("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,json,css,wasm}");
  for (const path of code.scanSync({ cwd: folder, dot: true })) {
    const file = join(folder, path);
    if (isEngineSource(file, startPackages)) atStart.set(file, contentOf(file));
  }
}

/**
 * The engine's files that are not what they were when the tools started, or were not there then: of those that this
 * process has run, and of `used`, real paths of files that it is about to run or to put into a bundle beside them.
 * What is not code of the engine (`isEngineSource`) does not count. Only the content counts: a file that was written
 * again with the same text is the same, and one with another text and the old time is not. A package added since
 * the start is of the engine, and none of its files were there then.
 */
export function changedEngineSources(used: Iterable<string>): string[] {
  const packages = enginePackageFolders();
  // Bun lists every module that it has run here, also those that were imported.
  const files = new Set(
    [...Object.keys(require.cache), ...used].filter((file) => isEngineSource(file, packages)),
  );
  // A file that is gone is not what it was either.
  return [...files].filter(
    (file) => atStart.get(file) !== (existsSync(file) ? contentOf(file) : null),
  );
}
