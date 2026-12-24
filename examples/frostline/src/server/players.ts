import type { App } from "@takten/core";
import { NULL_ENTITY, Read, type EntityId } from "@takten/ecs";
import type { WorldHost } from "@takten/net";
import { Physics3D } from "@takten/physics3d";
import type { ManagedRoomHandle } from "@takten/server";
import { Transform3D } from "@takten/transform";
import { muzzleHeight, spotted } from "../sight";
import { world } from "../online";
import { Action, FragMotion, Pose, events, PublicRound } from "../prediction";
import { freezeRoster, roster, type Party } from "../royale/roster";
import { Match, Member } from "../royale/match";
import { Frag, Shot, entrants, Round, sight, Soldier } from "../state";
import { Control, readActor, ActionOutcome, botSeat, humanSeat, occupancy } from "../control";

export function bindPlayers(
  app: App,
  host: WorldHost,
  room?: ManagedRoomHandle<"replication">,
  ready?: (seat: number) => void,
  parties?: () => readonly Party[],
) {
  const w = app.world;
  const match = w.query(Match).first();
  const actors = w.get(match, Match).roster.map((id, slot) => {
    const actorId = host.share(id, { kind: slot });
    w.setField(id, Member, "actor", actorId);
    w.add(id, Control);
    w.add(id, Pose);
    w.add(id, Action, { slot });
    return { id, actorId };
  });
  function shareFragment(id: EntityId) {
    const { x, y, z } = w.get(id, Transform3D);
    const { vx, vy, vz, fuse } = w.get(id, Frag);
    w.add(id, FragMotion, { x, y, z, vx, vy, vz, explosionTick: app.stepIndex + 1 + fuse });
    return host.share(id);
  }
  const fragments = w.query(Read(Frag));
  const newFragments: EntityId[] = [];
  const offFragments = host.onBeforeStep(() => {
    fragments.each((id) => {
      if (!w.has(id, FragMotion)) newFragments.push(id);
    });
    for (const id of newFragments) shareFragment(id);
    newFragments.length = 0;
  });
  const offOutcome = app.onStepEvent(ActionOutcome, (event) => {
    const { seat, controlGen, inputSeq, action, accepted, projectile } = event;
    const objectId = projectile === NULL_ENTITY ? 0 : shareFragment(projectile);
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
  w.add(match, PublicRound);
  host.share(match, { kind: entrants });
  const offRound = app.onAfterStep(
    () => {
      w.read(match, Round, (r) =>
        w.set(match, PublicRound, {
          stage: r.stage,
          ring: r.ring === "waiting" ? 0 : r.ring === "closing" ? 1 : 2,
          alive: r.alive,
          route: r.route,
          elapsed: r.elapsed,
          endTick: r.elapsed + r.countdown,
          x: r.centerX,
          z: r.centerZ,
          nextX: r.nextX,
          nextZ: r.nextZ,
          radius: r.radius,
          nextRadius: r.nextRadius,
        }),
      );
    },
    { committed: true },
  );
  const absent = new Set<number>();
  const retired = new Set<number>();
  const offSeats = room?.seats.onControlChange((event) => {
    if (!room.seats.roster()) return;
    if (event.kind === "released") absent.add(event.seat);
    else if (event.kind === "lost") absent.add(event.player.seat);
  });
  const offBefore = host.onBeforeStep(() => {
    const frozen = room?.seats.roster();
    if (!frozen) return;
    if (w.getField(match, Match, "phase") === "loading") {
      const ids = new Set(frozen.players.map((player) => player.playerId));
      const groups =
        parties?.().filter((group) => group.members.every((id) => ids.has(id))) ??
        frozen.players.map(({ playerId }) => ({ members: [playerId], mode: "solo" as const }));
      freezeRoster(w, match, roster(groups[0]!.mode, groups, frozen.players));
      for (const { seat, controlGen } of frozen.players)
        w.setField(actors[seat - 1]!.id, Control, "generation", controlGen);
    }
    const bindings = occupancy.bytes(w);
    bindings.fill(botSeat);
    for (const { seat } of frozen.players) {
      if (absent.has(seat) && world.authority.read(w, seat).input.kind !== "inactive")
        absent.delete(seat);
      if (!absent.has(seat)) bindings[seat - 1] = humanSeat;
    }
  });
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
      if (id === match) return "urgent";
      if (!w.isAlive(id)) return "hidden";
      if (w.has(id, FragMotion)) {
        const self = actors[seat - 1]!.id;
        const dx = w.getField(id, Transform3D, "x") - w.getField(self, Transform3D, "x");
        const dz = w.getField(id, Transform3D, "z") - w.getField(self, Transform3D, "z");
        return dx * dx + dz * dz <= sight * sight ? "urgent" : "hidden";
      }
      if (!w.getField(id, Soldier, "health")) return "hidden";
      const self = actors[seat - 1]!.id;
      const squad = w.getField(self, Member, "squad");
      if (squad && squad === w.getField(id, Member, "squad")) return "urgent";
      return w.read(self, Soldier, (actor) =>
        spotted(
          app.get(Physics3D),
          w.getField(self, Transform3D, "x"),
          w.getField(self, Transform3D, "z"),
          actor,
          w.getField(id, Transform3D, "x"),
          w.getField(id, Transform3D, "z"),
        ),
      )
        ? "near"
        : "hidden";
    },
    consume() {},
  });
  const offAfter = room
    ? app.onAfterStep(
        () => {
          const roster = room.seats.roster();
          if (!roster) return;
          for (const { seat } of roster.players) {
            if (absent.has(seat) || retired.has(seat)) continue;
            const id = actors[seat - 1]!.id;
            if ((!w.isAlive(id) || !w.getField(id, Soldier, "health")) && room.seats.retire(seat))
              retired.add(seat);
          }
        },
        { committed: true },
      )
    : undefined;
  const dispose = () => {
    offRound();
    offAfter?.();
    offBefore?.();
    offSeats?.();
    offFragments();
    offShot();
    offOutcome();
    unbind();
  };
  host.onClose(dispose);
  return dispose;
}
