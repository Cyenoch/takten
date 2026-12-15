import type { EntityId } from "@takten/ecs";
import { EMPTY, Tilemaps } from "@takten/tilemap";

import type { EntityBounds, ShownWorld } from "../../client/api";

const layerOf = ({ app }: ShownWorld, entity: EntityId) => app.get(Tilemaps).tryLayer(entity);

export const tileLayerBounds: EntityBounds = {
  component: "TileLayer",
  background: true,
  rect(viewport, entity) {
    const layer = layerOf(viewport, entity);
    if (!layer || layer.endless) return null;
    const cells = layer.drawnBox;
    if (!cells) return null;
    const box = layer.grid.boundsOf(cells.x, cells.y, cells.width, cells.height);
    const { offsetX, offsetY } = layer.source;
    return { ...box, x: box.x + offsetX, y: box.y + offsetY };
  },
  hit(viewport, entity, x, y) {
    const layer = layerOf(viewport, entity);
    if (!layer) return false;
    const cell = layer.worldToCell(x, y);
    return layer.get(cell.x, cell.y) !== EMPTY;
  },
};
