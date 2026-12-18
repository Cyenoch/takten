import { existsSync } from "node:fs";
import { join } from "node:path";

/** The code of the worker, put into the editor's bundle by `with { type: "macro" }`. */
export function workerCode(): string {
  const tsWorker = join(import.meta.dir, "work.ts");
  const entry = existsSync(tsWorker) ? tsWorker : join(import.meta.dir, "work.js");
  const { success, stdout, stderr } = Bun.spawnSync([
    process.execPath,
    "build",
    entry,
    "--target=browser",
    "--format=esm",
    "--minify",
  ]);
  if (!success) throw new Error(`[wfc] the worker does not build: ${stderr.toString()}`);
  return stdout.toString();
}
