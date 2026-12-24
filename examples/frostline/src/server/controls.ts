import { Senses3D } from "@takten/ai/spatial";
import type { App, Plugin } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { detAtan2, detCos, detHypot, detSin } from "@takten/math";
import { NavAgent3D, stopAgent3D } from "@takten/navigation/spatial";
import {
  CharacterMotor3D,
  claimMotor3D,
  driveMotor3D,
  Physics3D,
  releaseMotor3D,
} from "@takten/physics3d";
import { defineRecordedCommand } from "@takten/replay";
import type { ManagedRoomHandle } from "@takten/server";
import { Transform3D } from "@takten/transform";
import { world as network } from "../online";
import { Action, checkpoint, Pose } from "../prediction";
import { Member } from "../royale/match";
import { spotted } from "../sight";
import { entrants, guns, slots, Soldier, Tactics } from "../state";

// Stable slot order. A retained seat stays human and receives neutral commands during grace.
export const occupancy = defineRecordedCommand("RelayOccupancy", { byteLength: entrants });
const bot = 1;
const human = 2;
const remoteMotor = 4;

export function controller(app: App, id: EntityId) {
  const slot = app.world.getField(id, Member, "slot");
  return occupancy.bytes(app.world)[slot]
    ? app.world.getField(id, Member, "controller")
    : undefined;
}

export const roomControls: Plugin = {
  name: "relay.controls",
  build(b) {
    b.component(Member);
    b.system("input", "relay.controllers", ({ world }) => {
      const fighters = world.query(Member, Soldier, Read(CharacterMotor3D));
      return () => {
        const bindings = occupancy.bytes(world);
        fighters.each((id, member, soldier, motor) => {
          const selected = bindings[member.slot];
          if (!selected) return;
          if (selected === bot) {
            if (member.controller === "human") {
              releaseMotor3D(world, id, motor.generation);
              member.controller = "bot";
              member.seat = member.generation = 0;
              soldier.trigger = "ready";
            }
            if (!world.has(id, Tactics)) {
              world.commands.add(id, Tactics, {});
              world.commands.add(id, Senses3D, {
                footOffset: 0.84,
                sightRange: 13.4,
                sightAngle: 1.96,
                every: 5,
                memory: 118,
                hearAlongPaths: true,
              });
              world.commands.add(id, NavAgent3D, {
                drive: true,
                footOffset: 0.84,
                speed: 3.45,
                acceleration: 16,
                stopDistance: 0.3,
                turnRate: 0,
                horizon: 0.35,
              });
            }
            return;
          }
          const seat = member.slot + 1;
          const { controlGen, input } = network.authority.read(world, seat);
          let writer = motor.generation;
          if (member.controller !== "human" || member.generation !== controlGen) {
            if (world.has(id, NavAgent3D)) stopAgent3D(world, id);
            writer = claimMotor3D(world, id, remoteMotor);
            member.seat = seat;
            member.generation = controlGen;
            member.controller = "human";
          }
          const command =
            input.kind === "command"
              ? input.frame.command
              : input.kind === "substitute"
                ? input.held
                : undefined;
          soldier.trigger = command && command.buttons & 3 ? "held" : "ready";
          if (command) {
            soldier.aimX = detSin(command.aimYaw);
            soldier.aimZ = -detCos(command.aimYaw);
          }
          const x = command?.moveX ?? 0,
            z = command?.moveZ ?? 0;
          const scale = 6 / Math.max(127, detHypot(x, z));
          driveMotor3D(world, id, writer, { x: x * scale, z: z * scale });
        });
      };
    });
    b.system("postUpdate", "relay.publicPose", ({ world }) => {
      const actors = world.query(
        Read(Member),
        Read(Soldier),
        Read(Transform3D),
        Read(CharacterMotor3D),
      );
      return () =>
        actors.each((id, member, soldier, at, motor) => {
          world.set(id, Pose, {
            x: at.x,
            y: at.y,
            z: at.z,
            vx: motor.vx,
            vy: motor.vy,
            vz: motor.vz,
            yaw: yaw(soldier),
          });
          const phase = motorPhase(motor.phase);
          world.set(id, Action, {
            slot: member.slot,
            weapon: slots.indexOf(soldier.weapon) + 1,
            flags:
              Number(soldier.health > 0) |
              (member.controller === "bot" ? 16 : 0) |
              (phase === 1 ? 32 : 0) |
              (phase << 6),
          });
        });
    });
  },
};

function motorPhase(phase: string) {
  return ["placement", "supported", "rising", "falling"].indexOf(phase);
}

function yaw(actor: { aimX: number; aimZ: number }) {
  const angle = detAtan2(actor.aimX, -actor.aimZ);
  return angle < 0 ? angle + 2 * Math.PI : angle;
}

export function bindControllers(
  room: ManagedRoomHandle<"replication">,
  ids: readonly EntityId[],
  ready?: () => void,
) {
  const { app, host, seats } = room;
  const { world } = app;
  const physics = app.get(Physics3D);
  const actorIds = ids.map((id, slot) => {
    const actor = host.share(id, { kind: slot });
    world.add(id, Member, { actor, slot });
    world.add(id, Pose);
    world.add(id, Action, { slot });
    return actor;
  });
  const released = new Set<number>();
  const off = seats.onControlChange((event) => {
    if (event.kind === "released" && seats.roster()) released.add(event.seat);
  });
  const before = host.onBeforeStep(() => {
    const roster = seats.roster();
    if (!roster) return;
    const bindings = occupancy.bytes(world);
    bindings.fill(bot);
    for (const { seat } of roster.players) if (!released.has(seat)) bindings[seat - 1] = human;
  });
  function readSelf(seat: number) {
    const id = ids[seat - 1]!;
    const actorId = actorIds[seat - 1]!;
    const state = checkpoint.substitute();
    if (!world.isAlive(id)) return { actorId, state: { ...state, health: 0, flags: 0 } };
    const soldier = world.get(id, Soldier);
    const motor = world.get(id, CharacterMotor3D);
    const at = world.get(id, Transform3D);
    return {
      actorId,
      state: {
        ...state,
        x: at.x,
        y: at.y,
        z: at.z,
        vx: motor.vx,
        vy: motor.vy,
        vz: motor.vz,
        yaw: yaw(soldier),
        health: soldier.health,
        armor: soldier.armor,
        kills: soldier.kills,
        weapon: slots.indexOf(soldier.weapon) + 1,
        lastGun: guns.indexOf(soldier.lastGun) + 1,
        stock: slots.map((key) => soldier[key]),
        heat: soldier.heat,
        recoil: soldier.recoil,
        busy: soldier.busy,
        cooldown: soldier.cooldown,
        motorPhase: motorPhase(motor.phase),
        flags: (soldier.health ? 2 : 0) | Number(motor.phase === "supported"),
      },
    };
  }
  const unbind = network.bindHost(host, {
    ready,
    readSelf,
    result: readSelf,
    placed: () => physics.stepIndex !== undefined,
    priority(id, seat) {
      const self = ids[seat - 1]!;
      const at = world.get(self, Transform3D);
      const target = world.get(id, Transform3D);
      return spotted(physics, at.x, at.z, world.get(self, Soldier), target.x, target.z)
        ? "near"
        : "hidden";
    },
    consume() {},
  });
  const retired = new Set<number>();
  const after = app.onAfterStep(
    () => {
      const roster = seats.roster();
      if (!roster) return;
      for (const { seat } of roster.players) {
        if (released.has(seat) || retired.has(seat)) continue;
        const id = ids[seat - 1]!;
        if ((!world.isAlive(id) || !world.getField(id, Soldier, "health")) && seats.retire(seat))
          retired.add(seat);
      }
    },
    { committed: true },
  );
  return () => {
    after();
    before();
    off();
    unbind();
  };
}
