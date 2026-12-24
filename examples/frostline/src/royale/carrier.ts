import { carrier } from "@project/tables";
import { NULL_ENTITY, type ComponentSnapshot, type EntityId, type World } from "@takten/ecs";
import { createRng, detAtan2, hashString, v2, type Vec3 } from "@takten/math";
import type { TablesApi } from "@takten/tables";
import { Action, Intent, Motion, buttons } from "./control";
import { Deployment } from "./layout";
import { Match, Member, Squad, valleySeedRevision } from "./match";

export function selectRoute(tables: TablesApi, seed: number, start: number) {
  const ids = [...carrier.ids].sort();
  const draw = createRng(hashString(valleySeedRevision + "/carrier", seed));
  const route = ids[Math.floor(draw() * ids.length)]!;
  const { startX, startZ, endX, endZ, altitude, countdown, transit } = tables.get(carrier, route);
  const departure = start + countdown;
  return { route, startX, startZ, endX, endZ, altitude, departure, arrival: departure + transit };
}

type Route = Omit<ComponentSnapshot<typeof Deployment.schema>, "hotZone">;

/** The sky and tactical map share this clock, including both endpoints. */
export function carrierMap(route: Route, step: number) {
  if (route.route === "pending") throw new Error("Carrier map requested before boarding");
  const progress = v2.clamp((step - route.departure) / (route.arrival - route.departure), 0, 1);
  const dx = route.endX - route.startX;
  const dz = route.endZ - route.startZ;
  return {
    ...route,
    progress,
    countdown: Math.max(0, route.departure - step),
    x: route.startX + dx * progress,
    y: route.altitude,
    z: route.startZ + dz * progress,
    yaw: detAtan2(-dx, -dz),
  };
}

export function seatPosition(ship: ReturnType<typeof carrierMap>, slot: number) {
  // Keep the whole four-row cabin in bounds even at the first and last launch.
  const across = ((slot % 8) - 3.5) * 1.2;
  const along = (Math.floor(slot / 8) - 1.5) * 1.2;
  const eastWest = Math.abs(ship.endX - ship.startX) > Math.abs(ship.endZ - ship.startZ);
  return {
    x: eastWest ? v2.clamp(ship.x, -253.7, 253.7) + along : ship.x + across,
    y: ship.y,
    z: eastWest ? ship.z + across : v2.clamp(ship.z, -253.7, 253.7) + along,
  };
}

/** A premade may already have a designated leader. Otherwise prefer the first human by slot. */
export function boardCarrier(world: World, match: EntityId, tables: TablesApi, step: number) {
  const { roster, seed } = world.get(match, Match);
  const route = selectRoute(tables, seed, step);
  world.set(match, Deployment, route);
  world.set(match, Match, { phase: "carrier", phaseStart: step });
  const leaders = new Map<EntityId, EntityId>();
  for (const actor of roster) {
    const { squad, controller, entry } = world.get(actor, Member);
    if (entry !== "duos") continue;
    const leader = leaders.get(squad);
    if (
      !leader ||
      (controller === "human" && world.getField(leader, Member, "controller") !== "human")
    )
      leaders.set(squad, actor);
  }
  const ship = carrierMap(route, step);
  for (const actor of roster) {
    const { squad, entry } = world.get(actor, Member);
    const leader =
      entry === "duos" ? world.getField(squad, Squad, "jumpmaster") || leaders.get(squad)! : actor;
    world.setField(squad, Squad, "jumpmaster", leader);
    world.set(actor, Motion, {
      phase: "aboard",
      since: step,
      yaw: ship.yaw,
      follow: leader === actor ? NULL_ENTITY : leader,
    });
  }
  return ship;
}

/** Run before flight. Spawn the capsule at the returned seat for its placement step. */
export function carrierStep(world: World, match: EntityId, step: number) {
  const launches: { actor: EntityId; position: Vec3 }[] = [];
  if (world.getField(match, Match, "phase") !== "carrier") return launches;
  const ship = carrierMap(world.get(match, Deployment), step);
  const { roster } = world.get(match, Match);
  const jumping = new Set<EntityId>();
  for (const actor of roster) {
    if (world.getField(actor, Motion, "phase") !== "aboard") continue;
    const levels = world.getField(actor, Intent, "levels");
    const pressed = levels & ~world.getField(actor, Action, "previousLevels");
    const leader = world.getField(actor, Motion, "follow");
    if (
      leader &&
      (pressed & buttons.detach || world.getField(leader, Member, "controller") === "retired")
    )
      world.setField(actor, Motion, "follow", NULL_ENTITY);
    if (pressed & buttons.jump) jumping.add(actor);
    world.set(actor, Action, { previousLevels: levels, suppressedLevels: levels });
  }
  if (ship.countdown) return launches;
  for (const actor of roster) {
    const { phase, follow } = world.get(actor, Motion);
    if (phase !== "aboard") continue;
    if (step < ship.arrival && !jumping.has(follow || actor)) continue;
    world.set(actor, Motion, { phase: "descending", since: step, launchedAt: step });
    launches.push({ actor, position: seatPosition(ship, world.getField(actor, Member, "slot")) });
  }
  if (step >= ship.arrival) world.set(match, Match, { phase: "active", phaseStart: step });
  return launches;
}
