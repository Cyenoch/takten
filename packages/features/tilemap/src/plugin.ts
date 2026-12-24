import { defineRawResource, defineRuntimeResource } from "@takten/ecs";
import type { DataFiles } from "@takten/assets";
import type { Plugin } from "@takten/core";

import { TileFocus } from "./chunkEntities";
import { DirtyChunks, TileDualGrid, TileLayer, TileLayerState } from "./components";
import type { TilemapGenerators } from "./generated";
import type { NameLists } from "./names";
import { overrideBytes, Overrides } from "./overrides";
import { provideTilemaps } from "./serviceLayer";
import { TilemapsService } from "./tilemaps";

export interface TilemapOptions {
  /** Reads map and tile set files; pass the platform. Not needed if everything is defined in code. */
  readonly files?: DataFiles;
  /** The project's lists of names, the same ones that scenes are loaded with. Masks in tile sets name their bits. */
  readonly names?: NameLists;
  /**
   * How many cells may differ from their maps at once, over all layers. They are all that snapshots store of a map:
   * 16 bytes each. Default 3072.
   */
  readonly maxEdits?: number;
  /** Make the cells of maps without an end, by the name that `GeneratedMapDef` has. */
  readonly generators?: TilemapGenerators;
  /**
   * How many chunks of 32x32 cells each layer of a generated map keeps in memory, 4 KB each and what was made from them.
   * It never changes a result, but no view or `TileFocus` can cover more at once. Default 1024.
   */
  readonly maxChunks?: number;
}

/**
 * Phases between `update` and `physics`: in `tilemap`, colliders and navigation follow the cells changed so far in the
 * step; `tilemapEnd` forgets the list of changes.
 */
export const TILEMAP_PHASE = "tilemap";
const END_PHASE = "tilemapEnd";

export function tilemapPlugin({
  files,
  names,
  maxEdits = 3072,
  generators = {},
  maxChunks = 1024,
}: TilemapOptions = {}): Plugin {
  for (const [name, value] of Object.entries({ maxEdits, maxChunks })) {
    if (Number.isInteger(value) && value >= 1) continue;
    throw new Error(`[tilemap] ${name} must be an integer >= 1, got ${value}`);
  }
  const Cells = defineRawResource("TilemapEdits", overrideBytes(maxEdits));
  const Service = defineRuntimeResource<"TilemapService", TilemapsService>("TilemapService", {
    onRestore: (tilemaps) => tilemaps.invalidate(),
  });
  return {
    name: "tilemap",
    requires: ["assets", "transform"],
    build(b) {
      b.component(TileLayer, TileLayerState, TileFocus, TileDualGrid).resource(
        DirtyChunks,
        Cells,
        Service,
      );
      provideTilemaps(b, (app, assets) => {
        const { world } = app;
        const overrides = new Overrides(world, world.rawResource(Cells), maxEdits);
        const service = new TilemapsService(
          app,
          assets,
          overrides,
          world.resource(DirtyChunks),
          files,
          names,
          generators,
          maxChunks,
        );
        world.setResource(Service, service);
        return service;
      });
      b.phase(TILEMAP_PHASE, "update").phase(END_PHASE, TILEMAP_PHASE);
      b.system(TILEMAP_PHASE, "tilemap.attach", ({ world }) => {
        const service = world.getResource(Service);
        return () => service.attach();
      });
      b.system(END_PHASE, "tilemap.clearChanges", ({ world }) => {
        const dirty = world.resource(DirtyChunks);
        return () => {
          if (dirty.count === 0 && !dirty.all) return;
          // Zeroed, so that equal states have equal hashes whatever happened before.
          dirty.layer.fill(0);
          dirty.cx.fill(0);
          dirty.cy.fill(0);
          dirty.count = 0;
          dirty.all = false;
        };
      });
    },
  };
}
