import { replaceTerrainSource } from "@takten/graphics3d";
import { terrainKind, terrainOf } from "@takten/graphics3d/authoring";

import type { DataFiles } from "../editor";

/** The project may have imported its initial grid before the session saved a new version. */
export const terrainFiles: DataFiles = {
  suffix: terrainKind.suffix,
  compiled: true,
  apply: (app, path, data) => replaceTerrainSource(app, path, terrainOf(data, path)),
  remove: (app, path) => replaceTerrainSource(app, path, undefined),
};
