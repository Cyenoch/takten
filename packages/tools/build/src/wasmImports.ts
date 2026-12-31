import { basename } from "node:path";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";

/** Verify the exact frozen bytes used for code, publication and replay, including external engines. */
export function verifyWasm(file: string, bytes: Uint8Array): void {
  const path = file.replaceAll("\\", "/");
  if (!path.endsWith("/" + rapier3dIdentity.module)) return;
  const actual = Bun.SHA256.hash(bytes, "hex");
  if (actual !== rapier3dIdentity.sha256)
    throw new Error(
      `[build] ${file}: Rapier ${rapier3dIdentity.version} WASM SHA-256 mismatch. Expected ${rapier3dIdentity.sha256}, got ${actual}`,
    );
}

/** What an import of the file is worth: the path that games give to `platform.loadWasm`. */
const wasmPath = (file: string): string => `wasm/${basename(file)}`;

/**
 * Lets packages ship WASM: `import physics from "./physics.wasm"` is the path for `platform.loadWasm`. The hosts of
 * mini games load it from a file in the package only, never from bytes in the code.
 */
export function wasmImports(embedded?: ReadonlyMap<string, Uint8Array>): Bun.BunPlugin {
  return {
    name: "wasm-imports",
    setup(build) {
      build.onLoad({ filter: /\.wasm$/ }, ({ path }) => ({
        contents: `export default ${JSON.stringify(wasmPath(path))};`,
        loader: "js",
      }));
      if (!embedded?.size) return;
      // Only the generated native entry imports the binary. The normal game import still
      // names the logical path, including when an engine package re-exports that path.
      build.onResolve({ filter: /^native-wasm:/ }, ({ path }) => ({
        path: path.slice("native-wasm:".length),
        namespace: "native-wasm",
      }));
      build.onLoad({ namespace: "native-wasm", filter: /.*/ }, ({ path }) => {
        const contents = embedded.get(path);
        if (!contents) throw new Error(`[build] missing frozen WASM module: ${path}`);
        return { contents, loader: "wasm" };
      });
    },
  };
}

/** Use Bun's retained modules. Publication tables and arbitrary strings cannot keep an import alive. */
export function usedWasm(modules: Iterable<string>): Map<string, string> {
  const used = new Map<string, string>();
  for (const file of modules) {
    if (!file.endsWith(".wasm")) continue;
    const path = wasmPath(file);
    const other = used.get(path);
    if (other !== undefined && other !== file)
      throw new Error(`${other} and ${file} have the same name; rename one of them`);
    used.set(path, file);
  }
  return used;
}

export function wasmBlobs(
  wasm: ReadonlyMap<string, string>,
  read: ReadonlyMap<string, Uint8Array>,
) {
  return new Map(
    [...wasm].map(([key, file]) => [
      key,
      new Blob([new Uint8Array(read.get(file)!)], { type: "application/wasm" }),
    ]),
  );
}

/** Include original binary content even on hosts with fixed filenames or Brotli conversion. */
export function hashWasm(
  hasher: Bun.CryptoHasher,
  wasm: ReadonlyMap<string, string>,
  read: ReadonlyMap<string, Uint8Array>,
) {
  for (const key of [...wasm.keys()].sort()) {
    hasher.update(JSON.stringify([key, Bun.SHA256.hash(read.get(wasm.get(key)!)!, "hex")]));
  }
  return hasher;
}
