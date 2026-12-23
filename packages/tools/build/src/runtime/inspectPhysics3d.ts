import type { App } from "@takten/core";
import { Physics3D, type Physics3DApi, type QueryFilter3D } from "@takten/physics3d";
import { sceneIdOf } from "@takten/scene/runtime";
import { inspectionPage, type PhysicsInspectionQuery } from "./inspectionQuery";

function rowsFor(
  app: App,
  physics: Physics3DApi,
  query: PhysicsInspectionQuery,
): readonly object[] {
  // Lifetime numbers have already been checked at the JSON boundary.
  const filter = "filter" in query ? (query.filter as QueryFilter3D) : undefined;
  switch (query.kind) {
    case "ray":
      return physics.ray(query.origin, query.direction, query.distance, filter);
    case "sweep":
      return physics.sweep(query.shape, query.pose, query.direction, query.distance, filter);
    case "overlap":
      return physics.overlap(query.shape, query.pose, filter);
    case "pairs":
      return physics.pairs();
    case "stats":
      return [
        {
          ...physics.stats(),
          activePairs: physics.pairs().length,
          worldBytes: app.world.snapshotByteLength,
          solverMs: null,
        },
      ];
    case "shapes": {
      const { colliders, joints } = physics.debug();
      const shapes = [
        ...colliders.map(({ geometry, ...row }) => ({
          ...row,
          kind: "collider",
          geometry: geometry?.name ?? null,
        })),
        ...joints.map((row) => ({ ...row, kind: "joint" })),
      ];
      return shapes
        .sort((a, b) => a.entity - b.entity)
        .map((row) => ({
          ...row,
          id: app.world.isAlive(row.entity) ? (sceneIdOf(app.world, row.entity) ?? null) : null,
        }));
    }
  }
}

/** Both play and replay call this synchronously at an already selected World boundary. */
export function inspectPhysics3d(
  app: App,
  query: PhysicsInspectionQuery,
  offset: number,
  limit: number,
) {
  const physics = app.tryGet(Physics3D);
  if (!physics) throw new Error("[physics3d.inspect] Physics3D service is not installed");
  const stepIndex = physics.stepIndex;
  if (stepIndex === undefined)
    throw new Error("[physics3d.inspect] before the first physics commit");
  const rows = rowsFor(app, physics, query);
  return { physics: { stepIndex, total: rows.length }, ...inspectionPage(rows, offset, limit) };
}
