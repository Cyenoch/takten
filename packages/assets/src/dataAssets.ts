import { Effect } from "effect";

import { DataReader } from "./dataReader";
import type { AssetsApi } from "./registry";

/** The part of the platform that reads data files. */
export interface DataFiles {
  fetchText(path: string): Effect.Effect<string, unknown>;
}

/** Assets of one kind that are plain JSON: particle effects, meshes, curves. */
export interface DataAssets<TDef, T> {
  /** Handle of a JSON file. Starts loading on first use. */
  file(path: string): number;
  /**
   * Handle of a definition written in code, available at once. The handle depends on the content only, so equal
   * definitions share it on every machine.
   */
  inline(def: TDef): number;
  /**
   * For editors: what `make` returns takes the place of the file's content, at once, so not during a step. If `make`
   * throws, nothing changes. See `LoaderBinding.replace`.
   */
  replace(path: string, make: () => T): number;
  /** The parsed asset, or undefined while it is loading, after a failure, and for handle 0. */
  get(handle: number): T | undefined;
  release(): void;
}

const INLINE = "inline:";

export interface DataAssetsOptions {
  /** See `AssetLoader.readInSteps`. */
  readonly readInSteps?: boolean;
}

/** `parse` throws through its reader on anything that is not a `TDef`. */
export function createDataAssets<TDef, T>(
  assets: Pick<AssetsApi, "asset" | "setLoader">,
  kind: string,
  parse: (r: DataReader) => T,
  files?: DataFiles,
  { readInSteps = false }: DataAssetsOptions = {},
): DataAssets<TDef, T> {
  const inline = new Set<string>();
  const parseInline = (path: string): T =>
    parse(new DataReader(JSON.parse(path.slice(INLINE.length)), `inline ${kind}`));

  const binding = assets.setLoader<T>(kind, {
    load: (path, needs) =>
      Effect.gen(function* () {
        if (path.startsWith(INLINE)) {
          return yield* Effect.try({
            try: () => needs(() => parseInline(path)),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
        }
        if (!files) {
          return yield* Effect.fail(new Error(`no platform was given to load ${kind} files`));
        }
        const text = yield* files.fetchText(path);
        return yield* Effect.try({
          try: () => {
            const r = new DataReader(JSON.parse(text), `"${path}"`);
            return needs(() => parse(r));
          },
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }),
    unload() {},
    readInSteps,
  });

  return {
    file: (path) => assets.asset(kind, path),
    inline(def) {
      const path = INLINE + JSON.stringify(def);
      if (inline.has(path)) return assets.asset(kind, path);
      // Not by loading it: simulation code relies on having it at once.
      const handle = binding.replace(path, () => parseInline(path));
      inline.add(path);
      return handle;
    },
    replace: (path, make) => binding.replace(path, make),
    get: (handle) => binding.get(handle),
    release: () => binding.release(),
  };
}
