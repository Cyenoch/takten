import { createDataAssets, DataReader, type AssetPath, type DataFiles } from "@takten/assets";
import type { Plugin } from "@takten/core";

import { provideWfcFiles, WfcFiles } from "./layer";
import { compileWfc, readWfc, type WfcDef, type WfcRules } from "./wfcDef";

export { WfcFiles };

/** Names of the tiles of each `*.wfc.json` file of the project. The build writes them to `.takten/wfc.d.ts`. */
// oxlint-disable-next-line typescript/no-empty-interface
export interface WfcNameMap {}

type NamesOf<P extends string> = P extends keyof WfcNameMap
  ? Extract<WfcNameMap[P], string>
  : string;

export interface WfcFilesApi {
  /** Starts to load a file, with its tile set if the rules come from terrains. The handle is for `whenLoaded`. */
  file(path: AssetPath<"wfc">): number;
  /**
   * The rules of a file, or undefined while it or its tile set is loading. Another object after the file or the tile set
   * was replaced, so compare it to know when to make a map again.
   */
  rules<const P extends AssetPath<"wfc">>(path: P): WfcRules<NamesOf<P>> | undefined;
  /** For editors: shows another version of a file, such as one with unsaved changes. Throws if it is not valid. */
  replaceRules(path: string, def: WfcDef): void;
}

/** Loads `*.wfc.json` files; pass the platform. */
export function wfcPlugin({ files }: { readonly files?: DataFiles } = {}): Plugin {
  return {
    name: "wfc",
    requires: ["assets", "tilemap"],
    build(b) {
      provideWfcFiles(b, (assets, tilemaps) => {
        // `whenLoaded` of a file waits for what is asked for here.
        const parse = (r: DataReader): WfcDef => {
          const def = readWfc(r);
          if (def.model === "terrains") assets.byPath("tileset", def.tileset);
          return def;
        };
        const defs = createDataAssets<WfcDef, WfcDef>(assets, "wfc", parse, files, {
          readInSteps: true,
        });
        return {
          release: () => defs.release(),
          api: {
            file: (path) => defs.file(path),
            rules(path) {
              const def = defs.get(defs.file(path));
              if (!def) return undefined;
              if (def.model !== "terrains") return compileWfc(def);
              const tileset = tilemaps.tileset(def.tileset);
              return tileset && compileWfc(def, tileset);
            },
            replaceRules(path, def) {
              defs.replace(path, () => parse(new DataReader(def, `"${path}"`)));
            },
          },
        };
      });
    },
  };
}
