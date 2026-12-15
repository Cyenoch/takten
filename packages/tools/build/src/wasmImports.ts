import { basename } from "node:path";

/** What an import of the file is worth: the path that games give to `platform.loadWasm`. */
const wasmPath = (file: string): string => `wasm/${basename(file)}`;

/**
 * Lets packages ship WASM: `import physics from "./physics.wasm"` is the path for `platform.loadWasm`. The hosts of
 * mini games load it from a file in the package only, never from bytes in the code.
 */
export function wasmImports() {
  const imported = new Map<string, string>();
  const plugin: Bun.BunPlugin = {
    name: "wasm-imports",
    setup(build) {
      build.onLoad({ filter: /\.wasm$/ }, ({ path: file }) => {
        const path = wasmPath(file);
        const other = imported.get(path);
        if (other !== undefined && other !== file) {
          throw new Error(`${other} and ${file} have the same name; rename one of them`);
        }
        imported.set(path, file);
        return { contents: `export default ${JSON.stringify(path)};`, loader: "js" };
      });
    },
  };
  return {
    plugin,
    /** Path to file of what the scripts still mention: imports that are not used are dropped from them. */
    async usedBy(scripts: readonly Blob[]): Promise<ReadonlyMap<string, string>> {
      if (imported.size === 0) return imported;
      const code = (await Promise.all(scripts.map((script) => script.text()))).join("\n");
      return new Map([...imported].filter(([path]) => code.includes(path)));
    },
  };
}
