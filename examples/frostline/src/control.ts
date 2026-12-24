import { Senses3D } from "@takten/ai/spatial";
import type { App, Plugin } from "@takten/core";
import {
  defineComponent,
  defineEvent,
  NULL_ENTITY,
  Read,
  u8,
  u32,
  type EntityId,
} from "@takten/ecs";
import { detAtan2, detSin, detCos } from "@takten/math";
import { NavAgent3D, stopAgent3D } from "@takten/navigation/spatial";
import type { AuthorityInputs } from "@takten/net";
import {
  CharacterMotor3D,
  claimMotor3D,
  driveMotor3D,
  Physics3D,
  releaseMotor3D,
} from "@takten/physics3d";
import { defineRecordedCommand } from "@takten/replay";
import { Transform3D } from "@takten/transform";
import {
  Action,
  FragMotion,
  Pose,
  phases,
  transition,
  type Command,
  type Self,
} from "./prediction";
import { releaseTick } from "./grenades";
import { resetControl } from "./royale/recovery";
import { Inventory, Weapon, Shield } from "./royale/items";
import { Life, Member, Squad } from "./royale/match";
import { entrants, Frag, Soldier, slots, guns, packs, Tactics, type Fighter } from "./state";

export const occupancy = defineRecordedCommand("RelayOccupancy", { byteLength: entrants });
export const botSeat = 1;
export const humanSeat = 2;
const remoteMotor = 4;

export function controller(app: App, id: EntityId) {
  if (!app.world.has(id, Member)) return undefined;
  const slot = app.world.getField(id, Member, "slot");
  return occupancy.bytes(app.world)[slot]
    ? app.world.getField(id, Member, "controller")
    : undefined;
}

export const Control = defineComponent("RelayControl", {
  generation: u32(),
  sequence: u32(),
  throwSeq: u32(),
  dashBuffer: u8(),
  fire: u8(),
  launch: u32(),
});
export const ActionOutcome = defineEvent("RelayActionOutcome", () => ({
  seat: 0,
  controlGen: 0,
  inputSeq: 0,
  action: 0,
  accepted: false,
  projectile: NULL_ENTITY as EntityId,
}));
const triggers = ["ready", "held", "blocked", "touchFire"] as const;

export function readActor(app: App, id: EntityId): Self {
  const w = app.world;
  const throwSeq = w.getField(id, Control, "throwSeq");
  const contact = app.get(Physics3D).character(id);
  const kit = w.get(id, Inventory);
  const life = w.get(id, Life);
  const squad = w.getField(id, Member, "squad");
  const protection = [kit.evo, kit.knockdown];
  return w.read(id, Soldier, (actor) => ({
    x: w.getField(id, Transform3D, "x"),
    y: w.getField(id, Transform3D, "y"),
    z: w.getField(id, Transform3D, "z"),
    vx: w.getField(id, CharacterMotor3D, "vx"),
    vy: w.getField(id, CharacterMotor3D, "vy"),
    vz: w.getField(id, CharacterMotor3D, "vz"),
    yaw: canonicalYaw(detAtan2(-actor.aimX, -actor.aimZ)),
    motorPhase: phases.indexOf(w.getField(id, CharacterMotor3D, "phase")),
    flags:
      Number(!!contact?.grounded) |
      (actor.health ? 2 : 0) |
      (throwSeq && actor.busy <= packs.grenade.duration - releaseTick ? 4 : 0),
    health: actor.health,
    armor: actor.armor,
    kills: actor.kills,
    weapon: slots.indexOf(actor.weapon) + 1,
    lastGun: guns.indexOf(actor.lastGun) + 1,
    stock: slots.map((slot) => actor[slot]),
    busy: actor.busy,
    cooldown: actor.cooldown,
    dash: actor.dash,
    dashWait: actor.dashWait,
    dashX: actor.dashX,
    dashZ: actor.dashZ,
    heat: actor.heat,
    recoil: actor.recoil,
    throwRange: actor.throwRange,
    activeThrowSeq: throwSeq,
    trigger: triggers.indexOf(actor.trigger),
    buffers: [w.getField(id, Control, "dashBuffer"), 0, 0],
    slot: actor.slot,
    squad: squad ? w.getField(squad, Squad, "id") : 0,
    life: life.life,
    lifePhase: life.phase,
    bleedOutAt: life.bleedOutAt,
    downedHealth: life.downedHealth,
    kitRevision: kit.revision,
    backpack: kit.backpack,
    helmet: kit.helmet,
    active: kit.active,
    items: kit.items,
    quantities: kit.quantities,
    guns: kit.guns.map((gun) => (gun ? w.getField(gun, Weapon, "gun") : "none")),
    loaded: kit.guns.map((gun) => (gun ? w.getField(gun, Weapon, "loaded") : 0)),
    protection: protection.map((shield) => (shield ? w.getField(shield, Shield, "item") : "none")),
    charges: protection.map((shield) => (shield ? w.getField(shield, Shield, "charge") : 0)),
  }));
}

export function canonicalYaw(angle: number) {
  const turn = 2 * Math.PI;
  return ((Math.round((angle * 65536) / turn) & 65535) * turn) / 65536;
}

function apply(actor: Fighter, next: Self) {
  actor.health = next.health;
  actor.armor = next.armor;
  actor.weapon = slots[next.weapon - 1]!;
  actor.lastGun = guns[next.lastGun - 1]!;
  actor.aimX = -detSin(next.yaw);
  actor.aimZ = -detCos(next.yaw);
  actor.throwRange = next.throwRange;
  actor.trigger = triggers[next.trigger]!;
  actor.busy = next.busy;
  actor.cooldown = next.cooldown;
  actor.heat = next.heat;
  actor.recoil = next.recoil;
  actor.dash = next.dash;
  actor.dashWait = next.dashWait;
  actor.dashX = next.dashX;
  actor.dashZ = next.dashZ;
  for (let i = 0; i < slots.length; i++) actor[slots[i]!] = next.stock[i]!;
}

export function controlPlugin(authority: AuthorityInputs<Command>): Plugin {
  return {
    name: "relay.controls",
    build(b) {
      b.component(Control).event(ActionOutcome);
      b.system("input", "relay.commands", (app) => {
        const w = app.world;
        const actors = w.query(Soldier, Control, Member, Read(CharacterMotor3D));
        function clear(id: EntityId, actor: Fighter) {
          resetControl(w, id);
          actor.trigger = "ready";
          actor.tracking = 0;
          if (w.getField(id, Control, "throwSeq")) actor.busy = 0;
          w.set(id, Control, { dashBuffer: 0, throwSeq: 0 });
        }
        return () => {
          const bindings = occupancy.bytes(w);
          actors.each((id, actor, control, member, motor) => {
            const seat = actor.slot + 1;
            const selected = bindings[member.slot];
            control.sequence = control.fire = control.launch = 0;
            if (selected === botSeat) {
              if (member.controller === "human") {
                releaseMotor3D(w, id, motor.generation);
                member.controller = "bot";
                member.generation++;
                control.generation = 0;
                clear(id, actor);
              }
              if (!w.has(id, Tactics)) {
                w.commands.add(id, Tactics, {});
                w.commands.add(id, Senses3D, {
                  footOffset: 0.84,
                  sightRange: 13.4,
                  sightAngle: 1.96,
                  every: 5,
                  memory: 118,
                  hearAlongPaths: true,
                });
                w.commands.add(id, NavAgent3D, {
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
            const { input, controlGen } = authority.read(w, seat);
            if (selected === humanSeat) {
              member.seat = seat;
              // Wire generations count connections. ECS generations also count bot handoffs and new lives.
              if (
                member.controller !== "human" ||
                (controlGen !== 0 && control.generation !== controlGen)
              )
                member.generation++;
              member.controller = "human";
            }
            if (!actor.health) {
              control.generation = controlGen;
              return;
            }
            if (!controlGen) {
              if (selected === humanSeat) {
                control.generation = 0;
                actor.trigger = "ready";
                if (motor.owner !== remoteMotor) {
                  if (w.has(id, NavAgent3D)) stopAgent3D(w, id);
                  const writer = claimMotor3D(w, id, remoteMotor);
                  driveMotor3D(w, id, writer, { x: 0, z: 0 });
                } else {
                  driveMotor3D(w, id, motor.generation, { x: 0, z: 0 });
                }
              }
              return;
            }
            if (control.generation !== controlGen || motor.owner !== remoteMotor) {
              if (w.has(id, NavAgent3D)) stopAgent3D(w, id);
              claimMotor3D(w, id, remoteMotor);
              control.generation = controlGen;
              clear(id, actor);
            }
            if (input.kind === "inactive") return;
            const frame =
              input.kind === "command"
                ? input.frame
                : {
                    command: input.held,
                    controlGen,
                    inputSeq: input.inputSeq,
                    viewTick: app.stepIndex,
                    viewFraction: 0,
                  };
            control.sequence = frame.inputSeq;
            const { next, x, z, dashing } = transition(readActor(app, id), frame, (cue, origin) => {
              if (cue === "fire") control.fire = 1;
              if (cue === "launch") control.launch = origin;
            });
            control.throwSeq = next.activeThrowSeq;
            control.dashBuffer = next.buffers[0]!;
            if (
              !driveMotor3D(w, id, w.getField(id, CharacterMotor3D, "generation"), {
                x,
                z,
                acceleration: dashing ? 0 : undefined,
              })
            )
              throw new Error("Relay lost motor ownership for seat " + seat);
            apply(actor, next);
            if (
              input.kind === "command" &&
              !control.fire &&
              ((frame.command.buttons & 2 && next.weapon <= guns.length) ||
                (next.weapon === 4 &&
                  frame.command.buttons & 98 &&
                  next.activeThrowSeq !== frame.inputSeq))
            ) {
              w.events.emit(ActionOutcome, (e) => {
                e.seat = seat;
                e.controlGen = controlGen;
                e.inputSeq = frame.inputSeq;
                e.action = next.weapon === 4 ? 2 : 1;
                e.accepted = false;
                e.projectile = NULL_ENTITY;
              });
            }
          });
        };
      });
      b.system("postUpdate", "relay.fragments", (app) => {
        const fragments = app.world.query(Read(Frag), Read(Transform3D), FragMotion);
        return () =>
          fragments.each((_, frag, at, motion) => {
            motion.x = at.x;
            motion.y = at.y;
            motion.z = at.z;
            motion.vx = frag.vx;
            motion.vy = frag.vy;
            motion.vz = frag.vz;
            motion.explosionTick = app.stepIndex + 1 + frag.fuse;
          });
      });
      b.system("postUpdate", "relay.public", (app) => {
        const w = app.world;
        const physics = app.get(Physics3D);
        const actors = w.query(
          Read(Soldier),
          Read(Transform3D),
          Read(CharacterMotor3D),
          Pose,
          Action,
        );
        return () =>
          actors.each((id, actor, at, motor, pose, action) => {
            pose.x = at.x;
            pose.y = at.y;
            pose.z = at.z;
            pose.vx = motor.vx;
            pose.vy = motor.vy;
            pose.vz = motor.vz;
            pose.yaw = canonicalYaw(detAtan2(-actor.aimX, -actor.aimZ));
            const squad = w.getField(id, Member, "squad");
            action.squad = squad ? w.getField(squad, Squad, "id") : 0;
            action.weapon = slots.indexOf(actor.weapon) + 1;
            action.flags =
              Number(actor.health > 0) |
              (actor.dash ? 2 : 0) |
              (w.getField(id, Member, "controller") === "bot" ? 16 : 0) |
              (Number(!!physics.character(id)?.grounded) << 5) |
              (phases.indexOf(motor.phase) << 6);
            action.phase = actor.busy
              ? actor.weapon === "grenade"
                ? 2
                : action.weapon <= guns.length
                  ? 1
                  : 3
              : 0;
          });
      });
    },
  };
}
