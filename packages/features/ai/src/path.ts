import { closestDistanceOnCurve2d, sampleCurve2d } from "@takten/math";
import { NavAgent } from "@takten/navigation";
import { Paths } from "@takten/path";
import { Transform2D } from "@takten/transform";

import type { Action, BoardDocs, Mind } from "./index";
import { AiAgent } from "./components";
import { stopWalking, walk } from "./walk";

const sample = { x: 0, y: 0, tangentX: 1, tangentY: 0 };

/**
 * An action that walks an entity with a `NavAgent` along a path of `@takten/path`, in world coordinates and around
 * obstacles, from the point of it that is closest. A closed path has no end; an open one succeeds at its end, or with
 * `reverse` at its start. There and back: `repeat(0, sequence(act("patrol"), act("patrol", { reverse: true })))`.
 */
export function patrolPath<B extends BoardDocs>(
  path: (mind: Mind<B>) => number,
): Action<B, { readonly reverse: boolean }> {
  return {
    params: { reverse: false },
    tick(mind, { reverse }) {
      const { app, world, entity } = mind;
      const curve = app.get(Paths).curve(path(mind));
      const x = world.getField(entity, Transform2D, "x");
      const y = world.getField(entity, Transform2D, "y");
      // Far enough ahead that it does not arrive before the next thought.
      const pace = world.getField(entity, NavAgent, "speed") * app.stepDt;
      const steps = Math.max(1, world.getField(entity, AiAgent, "every"));
      const ahead = world.getField(entity, NavAgent, "stopDistance") + 2 * pace * steps;
      const to = closestDistanceOnCurve2d(curve, x, y) + (reverse ? -ahead : ahead);
      sampleCurve2d(curve, to, sample);
      const status = walk(mind, sample.x, sample.y, 0);
      const toEnd = !curve.closed && (reverse ? to <= 0 : to >= curve.length);
      return status === "success" && !toEnd ? "running" : status;
    },
    stop: stopWalking,
  };
}
