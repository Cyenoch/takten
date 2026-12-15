import { defineComponent, defineRelation, type EntityId, type World } from "@takten/ecs";
import type { Plugin } from "@takten/core";
import {
  DirectionalLight2D,
  LightOccluder2D,
  OccluderCull,
  occludersFromOutline,
  PointLight2D,
} from "@takten/light2d";
import { mat2d } from "@takten/math";
import { addTransform, ChildOf, Transform2D, worldPositionNow } from "@takten/transform";

import { CHUNK_SCHEMA, chunkEntities, chunkSystem, focusReader } from "./chunkEntities";
import { TileLayer } from "./components";
import { chunkOccluders, type TileOccluder } from "./occluders";
import type { ChunkRange, LiveLayer } from "./layer";
import { boxAround } from "./navigation";
import { TILEMAP_PHASE } from "./plugin";

/** One per chunk with occluders; they belong to it, and it to the layer. */
const Chunk = defineComponent("TileOccluderChunk", CHUNK_SCHEMA);
const ChunkOf = defineRelation("TileOccluderChunkOf", { acyclic: true, onDeleteTarget: "cascade" });
const TileOccluderOf = defineRelation("TileOccluderOf", {
  acyclic: true,
  onDeleteTarget: "cascade",
});

const CULL = { none: OccluderCull.None, front: OccluderCull.Front, back: OccluderCull.Back };

/**
 * What the lights with shadows reach. How far a directional light does depends on the view, which the simulation must
 * not know: for those it is what is around every `TileFocus`.
 */
function lightReader(world: World): (layer: LiveLayer) => readonly ChunkRange[] {
  const lamps = world.query(PointLight2D, Transform2D);
  const suns = world.query(DirectionalLight2D);
  const focusRanges = focusReader(world);
  return (layer) => {
    const ranges: ChunkRange[] = [];
    const toLayer = mat2d.invert(mat2d.identity(), layer.matrixNow());
    const { offsetX, offsetY } = layer.source;
    for (let i = 0, n = lamps.count(); i < n; i++) {
      const e = lamps.seek(i);
      const { enabled, castShadows, range } = world.get(e, PointLight2D);
      if (!enabled || !castShadows) continue;
      const { x, y } = worldPositionNow(world, e, { x: 0, y: 0 });
      const lit = { x: x - range, y: y - range, width: 2 * range, height: 2 * range };
      const box = boxAround(toLayer, lit);
      ranges.push(layer.rangeOf({ ...box, x: box.x - offsetX, y: box.y - offsetY }));
    }
    for (let i = 0, n = suns.count(); i < n; i++) {
      const { enabled, castShadows } = world.get(suns.seek(i), DirectionalLight2D);
      if (enabled && castShadows) return [...ranges, ...focusRanges(layer)];
    }
    return ranges;
  };
}

/**
 * Makes a `LightOccluder2D` from the outlines of every `TileLayer` with `occlusion` on, and remakes those of a chunk
 * when its cells change. Add it after `light2dPlugin`.
 */
export const tilemapLight2dPlugin: Plugin = {
  name: "tilemap.light2d",
  requires: ["tilemap", "light2d"],
  build(b) {
    b.component(Chunk).relation(ChunkOf, TileOccluderOf);
    b.system(TILEMAP_PHASE, "tilemap.occluders", (app) => {
      const { world } = app;
      const store = chunkEntities<TileOccluder>(world, {
        Chunk,
        ChunkOf,
        build(layer, chunk, outlines) {
          const old: EntityId[] = [];
          world.eachSource(chunk, TileOccluderOf, (e) => old.push(e));
          for (const e of old) world.destroyImmediate(e);
          for (const { points, mask, cull } of outlines) {
            for (const occluder of occludersFromOutline(points, { mask, cull: CULL[cull] })) {
              const e = world.spawn();
              addTransform(world, e);
              world.relate(e, ChildOf, layer.entity);
              world.add(e, LightOccluder2D, occluder);
              world.relate(e, TileOccluderOf, chunk);
            }
          }
        },
      });
      return chunkSystem(app, {
        store,
        prepare: ({ entity }) => world.getField(entity, TileLayer, "occlusion"),
        partsOf: chunkOccluders,
        rangesOf: lightReader(world),
      });
    });
  },
};
