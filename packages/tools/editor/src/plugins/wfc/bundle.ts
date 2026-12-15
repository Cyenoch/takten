/** The code of the worker, put into the editor's bundle by `with { type: "macro" }`. */
export function workerCode(): string {
  const { success, stdout, stderr } = Bun.spawnSync([
    process.execPath,
    "build",
    `${import.meta.dir}/work.ts`,
    "--target=browser",
    "--format=esm",
    "--minify",
  ]);
  if (!success) throw new Error(`[wfc] the worker does not build: ${stderr.toString()}`);
  return stdout.toString();
}
