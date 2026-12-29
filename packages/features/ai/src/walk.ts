import {
  NAV_ARRIVED,
  NAV_LINK,
  NAV_UNREACHABLE,
  NavAgent,
  Navigation,
  setDestination,
  stopAgent,
} from "@takten/navigation";
import { detHypot } from "@takten/math";
import { Transform2D } from "@takten/transform";

import type { BoardDocs, Point } from "./board";
import type { Action, Mind, Status } from "./brain";
import { Senses } from "./perception";

/** What `walk` needs of a mind, whatever its blackboard. */
type Body = Omit<Mind, "board">;

/**
 * One thought of walking to a point. It has arrived when navigation says so or, with a `reach`, when it is that close
 * and nothing is in between. Fails once it stands as close as it can get. With `yields` it then steps aside for others,
 * which navigation only lets agents do that have arrived.
 */
export function walk(
  mind: Body,
  x: number,
  y: number,
  reach: number,
  yields = false,
  floor?: number,
): Status {
  const { app, world, entity, elapsed } = mind;
  mind.claim("walk");
  const get = (
    field: "status" | "goalX" | "goalY" | "goalFloor" | "floor" | "vx" | "vy" | "layers" | "radius",
  ) => world.getField(entity, NavAgent, field);
  const status = get("status");
  const here = get("floor");
  const goalFloor = floor ?? here;
  const nav = app.get(Navigation);
  if (!nav.hasFloor(here) || !nav.hasFloor(goalFloor)) {
    stopWalking(mind);
    return "failure";
  }
  // In the middle of a link it can neither stop nor be anywhere.
  if (status !== NAV_LINK) {
    const sameGoal = get("goalFloor") === goalFloor && get("goalX") === x && get("goalY") === y;
    const arrived = status === NAV_ARRIVED && sameGoal;
    const isNear = (): boolean => {
      const atX = world.getField(entity, Transform2D, "x");
      const atY = world.getField(entity, Transform2D, "y");
      if (detHypot(x - atX, y - atY) > reach) return false;
      const body = { layers: get("layers"), radius: get("radius"), floor: here };
      return nav.lineOfSight(atX, atY, x, y, body);
    };
    const stuck =
      sameGoal && elapsed > 0 && status === NAV_UNREACHABLE && get("vx") === 0 && get("vy") === 0;
    if (here === goalFloor && (arrived || (reach > 0 && isNear()))) {
      if (!yields) stopAgent(world, entity);
      else if (status !== NAV_ARRIVED) {
        const { x: hereX, y: hereY } = world.get(entity, Transform2D);
        setDestination(world, entity, hereX, hereY);
      }
      return "success";
    }
    if (stuck) {
      stopAgent(world, entity);
      return "failure";
    }
  }
  setDestination(world, entity, x, y, goalFloor);
  return "running";
}

/** Ends a walk that something else interrupts. A link is crossed to its end first. */
export function stopWalking(mind: Body): void {
  const { world, entity } = mind;
  if (!mind.owns("walk")) return;
  if (world.getField(entity, NavAgent, "status") !== NAV_LINK) stopAgent(world, entity);
  else {
    const x = world.getField(entity, NavAgent, "linkX");
    const y = world.getField(entity, NavAgent, "linkY");
    setDestination(world, entity, x, y, world.getField(entity, NavAgent, "linkFloor"));
  }
}

/**
 * An action that walks an entity with a `NavAgent` to a place, which may move: `walkTo(lastSeen)`, or with the keys it
 * reads `walkTo<{ home: Point }>(({ board }) => board.get("home"))`. Supply a grid floor for a destination
 * on another storey. Fails without a place or a way to it.
 */
export function walkTo<B extends BoardDocs>(
  place: (mind: Mind<B>) => (Point & { readonly floor?: number }) | undefined,
): Action<B, { readonly reach: number }> {
  return {
    params: { reach: 0 },
    tick(mind, { reach }) {
      const to = place(mind);
      if (to) return walk(mind, to.x, to.y, reach, false, to.floor);
      if (mind.elapsed > 0) stopWalking(mind);
      return "failure";
    },
    stop: stopWalking,
  };
}

/** Where `Senses` last saw or heard the target; undefined when it knows of none. */
export function lastSeen({ world, entity }: Pick<Mind, "world" | "entity">): Point | undefined {
  if (!world.getField(entity, Senses, "known")) return undefined;
  return {
    x: world.getField(entity, Senses, "lastX"),
    y: world.getField(entity, Senses, "lastY"),
  };
}
