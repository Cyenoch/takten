import type { App } from "@takten/core";
import { isNullEntity, type SlotIndex } from "@takten/ecs";
import type { StartOptions } from "./createGameApp";
import { inspectionPage, type MotionLayersQuery } from "./inspectionQuery";
import { spatialId } from "./seeEntities";

/** Recordings reproduce simulation steps. Presentation clocks advance on displayed frames only. */
export function motionLayers(
  app: App,
  inspector: StartOptions["modelLayers"],
  query: MotionLayersQuery,
  offset: number,
  limit: number,
  replay = false,
) {
  if (!inspector) throw new Error("[motion.inspect] No model playback in this build");
  if (!inspector.files.includes(query.model))
    throw new Error("[motion.inspect] Unknown model " + query.model);
  const { fields } = query;
  const worlds =
    !replay && app.hasPresentation ? (["game", "presentation"] as const) : (["game"] as const);
  let total = 0;
  const selected = [];
  for (const name of worlds) {
    const world = name === "game" ? app.world : app.presentation;
    for (let slot = 1; slot <= world.maxEntities; slot++) {
      const entity = world.entityAtSlot(slot as SlotIndex);
      if (isNullEntity(entity) || !world.isActive(entity)) continue;
      const layers = inspector.sample(app, world, entity, query.model);
      if (!layers.length) continue;
      const actor = spatialId(app, world, entity);
      for (const [index, layer] of layers.entries()) {
        const id = name + "/" + entity + "/" + layer.component + "/" + index;
        if (query.layer && query.layer !== id) continue;
        if (query.ids && !query.ids.includes(actor) && !query.ids.includes(id)) continue;
        if (query.clip && query.clip !== layer.clip) continue;
        total++;
        if (total <= offset || selected.length === limit) continue;
        const row = { id, world: name, entity: actor, lifetime: entity, ...layer };
        selected.push(
          fields
            ? Object.fromEntries(
                Object.entries(row).filter(([key]) => key === "id" || fields.includes(key)),
              )
            : row,
        );
      }
    }
  }
  if (offset > total) throw new Error("[motion.inspect] Cursor is outside the available results");
  const { rows } = inspectionPage(selected, 0, limit, 60 * 1024);
  const next = offset + rows.length;
  return { motion: { worlds, total }, rows, ...(next < total && { nextOffset: next }) };
}
