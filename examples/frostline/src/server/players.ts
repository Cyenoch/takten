import type { App } from "@takten/core";
import { NULL_ENTITY, type EntityId } from "@takten/ecs";
import type { WorldHost } from "@takten/net";
import { Physics3D } from "@takten/physics3d";
import type { ManagedRoomHandle } from "@takten/server";
import { Transform3D } from "@takten/transform";
import { muzzleHeight } from "../sight";
import { world } from "../online";
import { Action, Pose, events } from "../prediction";
import { Member } from "../royale/match";
import { Shot, entrants, sight, Soldier } from "../state";
import { Control, readActor, ActionOutcome, botSeat, humanSeat, occupancy } from "../control";

export function bindPlayers(
  app: App,
  host: WorldHost,
  slots: Map<number, EntityId>,
  room?: ManagedRoomHandle<"replication">,
  ready?: () => void,
) {
  const w = app.world;
  const actors = Array.from({ length: entrants }, (_, slot) => {
    const id = slots.get(slot)!;
    const actorId = host.share(id, { kind: slot });
    w.add(id, Member, { actor: actorId, slot });
    w.add(id, Control);
    w.add(id, Pose);
    w.add(id, Action, { slot });
    return { id, actorId };
  });
  let projectileId = 0;
  const offOutcome = app.onStepEvent(ActionOutcome, (event) => {
    const { seat, controlGen, inputSeq, action, accepted, projectile } = event;
    const objectId = projectile ? ++projectileId : 0;
    host.send(
      events[0],
      { action, result: accepted ? 0 : 1, reason: accepted ? 0 : 1, objectId },
      seat,
      { actorId: actors[seat - 1]!.actorId, controlGen, inputSeq },
    );
  });
  const offShot = app.onStepEvent(Shot, (shot) => {
    if (!w.getField(shot.owner, Control, "fire")) return;
    const slot = w.getField(shot.owner, Soldier, "slot");
    const victimId =
      shot.victim === NULL_ENTITY ? 0 : actors[w.getField(shot.victim, Soldier, "slot")]!.actorId;
    host.send(
      events[2],
      {
        victimId,
        pellet: shot.pellet,
        x: Math.round(shot.endX * 100),
        y: Math.round(muzzleHeight * 100),
        z: Math.round(shot.endZ * 100),
        damage: shot.damage,
        flags: Number(shot.wall) | (Number(shot.lethal) << 1) | (Number(shot.armorBroken) << 2),
      },
      slot + 1,
      {
        actorId: actors[slot]!.actorId,
        controlGen: w.getField(shot.owner, Control, "generation"),
        inputSeq: w.getField(shot.owner, Control, "sequence"),
      },
    );
  });
  const released = new Set<number>();
  const retired = new Set<number>();
  const offSeats = room
    ? room.seats.onControlChange((event) => {
        if (event.kind === "released" && room.seats.roster()) released.add(event.seat);
      })
    : undefined;
  const offBefore = room
    ? host.onBeforeStep(() => {
        const roster = room.seats.roster();
        if (!roster) return;
        const bindings = occupancy.bytes(w);
        bindings.fill(botSeat);
        for (const { seat } of roster.players)
          if (!released.has(seat)) bindings[seat - 1] = humanSeat;
      })
    : undefined;
  function readSelf(seat: number) {
    const { id, actorId } = actors[seat - 1]!;
    const state = readActor(app, id);
    return { actorId, state, correction: state.health ? undefined : ("death" as const) };
  }
  const unbind = world.bindHost(host, {
    ready,
    placed: () => app.get(Physics3D).stepIndex !== undefined,
    readSelf,
    result: readSelf,
    priority(id, seat) {
      if (!w.getField(id, Soldier, "health")) return "hidden";
      const self = actors[seat - 1]!.id;
      const dx = w.getField(id, Transform3D, "x") - w.getField(self, Transform3D, "x");
      const dz = w.getField(id, Transform3D, "z") - w.getField(self, Transform3D, "z");
      return dx * dx + dz * dz <= sight * sight ? "near" : "hidden";
    },
    consume() {},
  });
  const offAfter = room
    ? app.onAfterStep(
        () => {
          const roster = room.seats.roster();
          if (!roster) return;
          for (const { seat } of roster.players) {
            if (released.has(seat) || retired.has(seat)) continue;
            const id = actors[seat - 1]!.id;
            if ((!w.isAlive(id) || !w.getField(id, Soldier, "health")) && room.seats.retire(seat))
              retired.add(seat);
          }
        },
        { committed: true },
      )
    : undefined;
  const dispose = () => {
    offAfter?.();
    offBefore?.();
    offSeats?.();
    offShot();
    offOutcome();
    unbind();
  };
  host.onClose(dispose);
  return dispose;
}
