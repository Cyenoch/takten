import type { DebugLayer } from "@takten/render";

import { Physics2D } from "./index";

const COLORS = { static: 0x7aa2ff, kinematic: 0xffc46b, dynamic: 0x5fe08c } as const;
const SENSOR = 0xff7ad9;

/** Outlines of colliders by type of body; sensors have a colour of their own. */
export const physicsDebug: DebugLayer = {
  name: "physics",
  create(app) {
    const physics = app.tryGet(Physics2D);
    return (
      physics && {
        draw(out) {
          for (const shape of physics.debugShapes()) {
            const style = { color: shape.isSensor ? SENSOR : COLORS[shape.type] };
            if (shape.kind === "circle") out.circle(shape.x, shape.y, shape.radius, style);
            else out.path(shape.points, shape.closed, style);
          }
        },
        entitiesAt: (x, y) => physics.overlapPoint(x, y),
      }
    );
  },
};
