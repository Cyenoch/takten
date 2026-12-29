import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import type { ResolvedDocument } from "@takten/scene";
import { setPreviewOffsets3D } from "@takten/transform";

import type { ViewportOffsets3D } from "./types";

/** One edit viewport owns the borrowed offsets. Never carry a partial draw into another document. */
export class SpatialOffsets {
  private readonly offsets = new Map<EntityId, Vec3>();
  private readonly points: Vec3[] = [];

  constructor(private readonly app: App) {}

  sync(
    document: ResolvedDocument,
    entities: ReadonlyMap<string, EntityId>,
    apply: ViewportOffsets3D,
  ) {
    const { app, offsets, points } = this;
    this.clear();
    let collecting = true;
    try {
      apply({
        app,
        document,
        entities,
        offset(id, x, y, z) {
          if (!collecting) throw new Error("[editor] viewportOffsets3D must be synchronous");
          const entity = entities.get(id);
          if (
            entity === undefined ||
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            !Number.isFinite(z)
          )
            throw new Error(`invalid display offset for "${id}"`);
          const point = offsets.get(entity) ?? (points[offsets.size] ??= { x, y, z });
          point.x = x;
          point.y = y;
          point.z = z;
          offsets.set(entity, point);
        },
      });
    } finally {
      collecting = false;
    }
    setPreviewOffsets3D(app, offsets);
  }

  clear() {
    setPreviewOffsets3D(this.app);
    this.offsets.clear();
  }
}
