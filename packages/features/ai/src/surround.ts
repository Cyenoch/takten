import { NULL_ENTITY, Read, type EntityId, type World } from "@takten/ecs";
import type { App } from "@takten/core";
import { detCos, detHypot, detSin } from "@takten/math";
import { NavAgent, Navigation, type NavigationApi } from "@takten/navigation";
import { GlobalTransform2D, Transform2D } from "@takten/transform";

import type { BoardDocs } from "./board";
import type { Action, Mind } from "./brain";
import { Places } from "./layer";
import { Senses } from "./perception";
import { SquadMember } from "./squad";
import { stopWalking, walk } from "./walk";

const RINGS = 8;
const MAX_PLACES = 64;

const groundCost = (
  nav: NavigationApi,
  x: number,
  y: number,
  radius: number,
  floor: number,
): number => nav.areas.cost(nav.areaAt(x, y, radius, floor));

function targetFloor(world: World, target: EntityId, fallback: number) {
  return world.has(target, NavAgent) ? world.getField(target, NavAgent, "floor") : fallback;
}

export interface PlacesApi {
  /** Takes the best place, or returns false when there is none. */
  take(self: EntityId, target: EntityId, distance: number, gap: number): boolean;
}
export { Places };

/** Created when somebody first surrounds a target: an App without `@takten/navigation` has no agents to place. */
export function lazyPlaces(app: App): PlacesApi {
  let places: PlacesApi | undefined;
  return { take: (...args) => (places ??= createPlaces(app)).take(...args) };
}

function createPlaces(app: App): PlacesApi {
  const { world } = app;
  const query = world.query(Read(SquadMember), Read(NavAgent));
  const [member, agent] = query.cursors;
  const x = world.field(GlobalTransform2D, "tx");
  const y = world.field(GlobalTransform2D, "ty");
  /** Places of the others: x, y and radius in turn. */
  const taken: number[] = [];

  const findTaken = (self: EntityId, floor: number) => {
    taken.length = 0;
    for (let i = 0, n = query.count(); i < n; i++) {
      const other = query.seek(i);
      const { around } = member;
      if (other === self || around === NULL_ENTITY || !x.has(around)) continue;
      if (targetFloor(world, around, agent.floor) !== floor) continue;
      taken.push(x.get(around) + member.placeX, y.get(around) + member.placeY, agent.radius);
    }
  };
  const isFree = (atX: number, atY: number, radius: number): boolean => {
    for (let i = 0; i < taken.length; i += 3) {
      const dx = (taken[i] as number) - atX;
      const dy = (taken[i + 1] as number) - atY;
      // Neighbours on a ring are a little closer than the arc between them.
      const apart = 0.95 * ((taken[i + 2] as number) + radius);
      if (dx * dx + dy * dy < apart * apart) return false;
    }
    return true;
  };

  return {
    take(self, target, distance, gap) {
      const nav = app.get(Navigation);
      const { radius, layers, floor: here } = world.get(self, NavAgent);
      const floor = targetFloor(world, target, here);
      if (!nav.hasFloor(here) || !nav.hasFloor(floor)) {
        world.setField(self, SquadMember, "around", NULL_ENTITY);
        return false;
      }
      const body = { radius, layers, floor };
      const centreX = x.get(target);
      const centreY = y.get(target);
      const fromX = world.getField(self, Transform2D, "x") - centreX;
      const fromY = world.getField(self, Transform2D, "y") - centreY;
      const away = detHypot(fromX, fromY);
      const spacing = 2 * radius + gap;
      /** What a ring further out, or another place than now, must be closer by. */
      const penalty = 2 * spacing;
      findTaken(self, floor);
      let best = Infinity;
      let bestX = 0;
      let bestY = 0;
      const consider = (toX: number, toY: number, extra: number) => {
        let cost = detHypot(toX - fromX, toY - fromY) + extra;
        if (cost >= best || !isFree(centreX + toX, centreY + toY, radius)) return;
        // Costly ground, such as a fire, only if there is nothing better.
        cost +=
          penalty * Math.max(0, groundCost(nav, centreX + toX, centreY + toY, radius, floor) - 1);
        if (cost >= best) return;
        if (!nav.lineOfSight(centreX, centreY, centreX + toX, centreY + toY, body)) return;
        best = cost;
        bestX = toX;
        bestY = toY;
      };
      const { around, placeX, placeY } = world.get(self, SquadMember);
      // First the one it has: once it is there, hardly any ring can be better.
      if (around === target) {
        const ring = Math.max(0, Math.round((detHypot(placeX, placeY) - distance) / spacing));
        consider(placeX, placeY, ring * penalty);
      }
      for (let ring = 0; ring < RINGS; ring++) {
        const r = distance + ring * spacing;
        const extra = (ring + 1) * penalty;
        if (Math.abs(away - r) + extra >= best) continue;
        const count = Math.max(1, Math.min(MAX_PLACES, Math.floor((2 * Math.PI * r) / spacing)));
        for (let i = 0; i < count; i++) {
          const angle = (2 * Math.PI * i) / count;
          consider(r * detCos(angle), r * detSin(angle), extra);
        }
      }
      const found = best < Infinity;
      world.set(self, SquadMember, {
        around: found ? target : NULL_ENTITY,
        placeX: bestX,
        placeY: bestY,
      });
      return found;
    },
  };
}

/** Whom `Senses` knows about; undefined when that is nobody, or only a noise. */
export function knownTarget({
  world,
  entity,
}: Pick<Mind, "world" | "entity">): EntityId | undefined {
  const target = world.getField(entity, Senses, "target");
  return target !== NULL_ENTITY && world.isActive(target) ? target : undefined;
}

function leave(mind: Omit<Mind, "board">): void {
  const { world, entity } = mind;
  world.setField(entity, SquadMember, "around", NULL_ENTITY);
  stopWalking(mind);
}

/**
 * An action that keeps a `SquadMember` with a `NavAgent` on a place around a target, `surround(knownTarget)`, until
 * something else is done. Places are on rings, in a straight line from the target and free of those of all other
 * members. Fails without a target, a free place or a way there.
 */
export function surround<B extends BoardDocs>(
  target: (mind: Mind<B>) => EntityId | undefined,
): Action<B, { readonly distance: number; readonly gap: number }> {
  return {
    /** Of the innermost ring, and between two bodies. */
    params: { distance: 60, gap: 8 },
    tick(mind, { distance, gap }) {
      const { app, world, entity } = mind;
      const centre = target(mind);
      if (centre === undefined || !app.get(Places).take(entity, centre, distance, gap)) {
        if (mind.elapsed > 0) leave(mind);
        return "failure";
      }
      const x = world.getField(centre, GlobalTransform2D, "tx");
      const y = world.getField(centre, GlobalTransform2D, "ty");
      const { placeX, placeY } = world.get(entity, SquadMember);
      const radius = world.getField(entity, NavAgent, "radius");
      const here = world.getField(entity, NavAgent, "floor");
      const floor = targetFloor(world, centre, here);
      const nav = app.get(Navigation);
      const at = world.get(entity, Transform2D);
      const isWorse =
        groundCost(nav, at.x, at.y, radius, here) >
        groundCost(nav, x + placeX, y + placeY, radius, floor);
      // It does not shuffle along with every small step of the target, but it does not stop short in a fire either.
      const status = walk(mind, x + placeX, y + placeY, isWorse ? 0 : radius, true, floor);
      if (status !== "failure") return "running";
      leave(mind);
      return "failure";
    },
    stop: leave,
  };
}
