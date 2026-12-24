import { createApp, type AppOptions } from "@takten/core";
import {
  type EntityId,
  Read,
  defineComponent,
  f64,
  fixedArray,
  i8,
  i16,
  u8,
  u16,
  u32,
} from "@takten/ecs";
import { detAtan2, detCos, detSin, detHypot } from "@takten/math";
import {
  defineNetMessage,
  definePredictedWorld,
  fixedLayout,
  replicate,
  type InputFrame,
} from "@takten/net";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { Physics3D, type StaticMotor3D } from "@takten/physics3d";
import { entrants, guns, slots, packs, weapons, Soldier } from "./state";
import { Inventory, Weapon, Shield } from "./royale/items";
import { Life, layoutRevision } from "./royale/match";
import { releaseTick } from "./grenades";

const buttons = [
  "fireHeld",
  "firePressed",
  "dash",
  "reload",
  "swap",
  "use",
  "throwReleased",
  "take",
  "drop",
  "inspect",
  "touchFire",
];
const turn = 65536 / (2 * Math.PI);
/** Rounding either side of north must wrap into the same unsigned wire cell. */
export function yaw(actor: { aimX: number; aimZ: number }) {
  const angle = detAtan2(actor.aimX, -actor.aimZ);
  const positive = angle < 0 ? angle + 2 * Math.PI : angle;
  return Math.round(positive * turn) === 65536 ? 0 : positive;
}
const range = { origin: 2.5, scale: 255 / 9.5 };
export const phases = ["placement", "supported", "rising", "falling"] as const;
const equipment = { codes: slots, min: 1 };
export const command = fixedLayout([
  ["moveX", i8(), { min: -127, hold: "movement" }],
  ["moveZ", i8(), { min: -127, hold: "movement" }],
  ["aimYaw", u16(), { scale: turn, hold: "facing" }],
  ["buttons", u16(), { flags: buttons }],
  ["equip", u8(), { codes: ["none", ...slots] }],
  ["throwRange", u8(2.5), range],
  ["lootId", u32()],
]);
export const checkpoint = fixedLayout(
  [
    ["x", f64()],
    ["y", f64()],
    ["z", f64()],
    ["vx", f64()],
    ["vy", f64()],
    ["vz", f64()],
    ["heat", f64()],
    ["recoil", f64()],
    ["dashX", f64()],
    ["dashZ", f64()],
    ["yaw", u16(), { scale: turn }],
    ["throwRange", u8(2.5), range],
    ["health", u8(100), { max: 100 }],
    ["armor", u8()],
    ["kills", u8()],
    ["weapon", u8(1), equipment],
    ["lastGun", u8(1), { codes: guns, min: 1 }],
    ["stock", fixedArray(u8(), slots.length)],
    ["busy", u16()],
    ["cooldown", u16()],
    ["dashWait", u16()],
    ["dash", u8()],
    ["trigger", u8(), { codes: ["ready", "held", "blocked", "touchFire"] }],
    ["motorPhase", u8(), { codes: phases }],
    ["buffers", fixedArray(u8(), 3)],
    ["slot", u8(), { max: entrants - 1 }],
    ["activeThrowSeq", u32()],
    ["flags", u8(2), { flags: ["grounded", "alive", "released", "requireNeutral"] }],
    ["squad", u8()],
    ["life", Life.schema.life],
    ["lifePhase", Life.schema.phase],
    ["bleedOutAt", Life.schema.bleedOutAt],
    ["downedHealth", Life.schema.downedHealth],
    ["kitRevision", Inventory.schema.revision],
    ["backpack", Inventory.schema.backpack],
    ["helmet", Inventory.schema.helmet],
    ["active", Inventory.schema.active],
    ["items", Inventory.schema.items],
    ["quantities", Inventory.schema.quantities],
    ["guns", fixedArray(Weapon.schema.gun, 2)],
    ["loaded", fixedArray(Weapon.schema.loaded, 2)],
    ["protection", fixedArray(Shield.schema.item, 2)],
    ["charges", fixedArray(Shield.schema.charge, 2)],
  ],
  {
    version: "alive-iff-positive-health-v1",
    invalidField: (state) => (!!(state.flags & 2) === state.health > 0 ? undefined : "flags"),
  },
);
export type Command = Parameters<typeof command.encode>[0];
export type Self = Parameters<typeof checkpoint.encode>[0];

const position = { x: f64(), y: f64(), z: f64() };
const motion = { ...position, vx: f64(), vy: f64(), vz: f64() };
const cm = { scale: 100 };
const xyz = [
  ["x", i16(), cm],
  ["y", i16(), cm],
  ["z", i16(), cm],
] as const;
const kinematic = [...xyz, ["vx", i16(), cm], ["vy", i16(), cm], ["vz", i16(), cm]] as const;
const linear = {
  x: "linear",
  y: "linear",
  z: "linear",
  vx: "linear",
  vy: "linear",
  vz: "linear",
} as const;
export const Pose = defineComponent("PublicPose", { ...motion, yaw: f64() });
export const Action = defineComponent("PublicAction", {
  slot: u8(),
  squad: u8(),
  weapon: u8(1),
  flags: u8(),
  phase: u8(),
  startTick: u32(),
});
export const PublicRound = defineComponent("PublicRound", {
  stage: u8(),
  ring: u8(),
  alive: u8(),
  route: u8(),
  elapsed: u32(),
  endTick: u32(),
  x: f64(),
  z: f64(),
  nextX: f64(),
  nextZ: f64(),
  radius: f64(),
  nextRadius: f64(),
});
export const FragMotion = defineComponent("FragMotion", { ...motion, explosionTick: u32() });
const Supply = defineComponent("PublicSupply", { ...position, kind: u8(1), dropped: u8() });
const pose = replicate(Pose, {
  fields: [...kinematic, ["yaw", u16(), { scale: turn }]],
  interpolate: { ...linear, yaw: "angle" },
});
const action = replicate(Action, {
  fields: [
    ["slot", u8(), { max: entrants - 1 }],
    ["squad", u8()],
    ["weapon", u8(), equipment],
    [
      "flags",
      u8(),
      { flags: ["alive", "dash", "hurt", "trigger", "bot", "grounded", "phaseLow", "phaseHigh"] },
    ],
    ["phase", u8(), { codes: ["idle", "reload", "throw", "use"] }],
    ["startTick", u32()],
  ],
});
export const components = [
  pose,
  action,
  replicate(PublicRound, {
    fields: [
      ["stage", u8()],
      ["ring", u8(), { codes: ["waiting", "closing", "final"] }],
      ["alive", u8()],
      ["route", u8()],
      ["elapsed", u32()],
      ["endTick", u32()],
      ["x", i16(), cm],
      ["z", i16(), cm],
      ["nextX", i16(), cm],
      ["nextZ", i16(), cm],
      ["radius", u16(), cm],
      ["nextRadius", u16(), cm],
    ],
  }),
  replicate(FragMotion, { fields: [...kinematic, ["explosionTick", u32()]], interpolate: linear }),
  replicate(Supply, { fields: [...xyz, ["kind", u8(), equipment], ["dropped", u8(), { max: 1 }]] }),
];
const coordinates = { x: i16(), y: i16(), z: i16() };
const projectile = { projectileId: u32(), ...coordinates };
export const events = [
  defineNetMessage(
    "ActionResult",
    { action: u8(), result: u8(), reason: u8(), objectId: u32() },
    { disposition: "action" },
  ),
  defineNetMessage("Fired", {
    weapon: u8(),
    ...coordinates,
    yaw: u16(),
    spreadSeed: u32(),
    heat: u16(),
  }),
  defineNetMessage("Impact", {
    victimId: u32(),
    pellet: u8(),
    ...coordinates,
    damage: u16(),
    flags: u8(),
  }),
  defineNetMessage("Eliminated", { victimId: u32(), cause: u8(), alive: u8() }),
  defineNetMessage("Loot", { itemId: u32(), kind: u8(), outcome: u8() }),
  defineNetMessage("Ring", { stage: u8(), ring: u8(), endTick: u32() }),
  defineNetMessage("Launched", projectile),
  defineNetMessage("Detonated", projectile),
  defineNetMessage("MatchEnd", {
    winnerSlot: u8(),
    rank: u8(),
    kills: u8(),
    damage: u32(),
    reason: u8(),
  }),
  defineNetMessage("SoundCue", { kind: u8(), bearing: u8(), distanceBand: u8() }),
  defineNetMessage("Wounded", { direction: u8(), damage: u16(), flags: u8() }),
] as const;

export type Cue = "fire" | "throw";
type Emit = (cue: Cue | "launch", origin: number) => void;
const silent = () => {};

/** Pure command transition shared by the host motor writer and client replay. */
export function transition(state: Self, frame: InputFrame<Command>, emit: Emit = silent) {
  const { buttons, moveX, moveZ, aimYaw, equip, throwRange } = frame.command;
  const next = { ...state };
  next.cooldown = Math.max(0, state.cooldown - 1);
  next.dashWait = Math.max(0, state.dashWait - 1);
  next.recoil = Math.max(0, state.recoil - 0.165);
  next.heat = Math.max(0, state.heat - 0.018);
  const locked = state.activeThrowSeq !== 0;
  if (!locked) {
    next.yaw = aimYaw;
    next.throwRange = throwRange;
    let selected = equip;
    if (!selected && buttons & 16) {
      selected = state.weapon;
      do selected = (selected % slots.length) + 1;
      while (selected > guns.length && !state.stock[selected - 1]);
    }
    if (
      selected &&
      selected !== state.weapon &&
      (selected <= guns.length || state.stock[selected - 1])
    ) {
      next.weapon = selected;
      if (selected <= guns.length) next.lastGun = selected;
      next.busy = 0;
      next.cooldown = Math.max(10, next.cooldown);
      next.recoil = next.heat = 0;
    }
  }
  const gun = guns[next.weapon - 1];
  const blocked = state.trigger === 2 && !!(buttons & 3);
  const firing = !blocked && !!(buttons & 3) && (!gun || state.stock[next.weapon - 1]! > 0);
  next.trigger = blocked ? 2 : firing ? (buttons & 1024 ? 3 : 1) : 0;
  const dash = buttons & 4 ? 8 : Math.max(0, state.buffers[0]! - 1);
  next.buffers = [dash, state.buffers[1]!, state.buffers[2]!];
  if (dash && !next.dashWait && !locked) {
    next.buffers[0] = 0;
    if (!gun) next.busy = 0;
    const length = detHypot(moveX, moveZ);
    next.dashX = length ? moveX / length : -detSin(next.yaw);
    next.dashZ = length ? moveZ / length : -detCos(next.yaw);
    next.dash = 12;
    next.dashWait = 112;
  }
  const item = slots[next.weapon - 1];
  if (!next.busy && !next.dash && !gun && next.stock[next.weapon - 1] && !blocked && buttons & 98) {
    if (item === "grenade") {
      next.activeThrowSeq = frame.inputSeq;
      next.busy = packs.grenade.duration;
      emit("throw", frame.inputSeq);
    } else if (item === "medic" && next.health < 100) next.busy = packs.medic.duration;
    else if (item === "plate" && next.armor < 75) next.busy = packs.plate.duration;
  }
  const dashing = next.dash > 0;
  const speed =
    (next.busy ? (gun ? 4.1 : 3.2) : firing ? 4.65 : 6) / Math.max(127, detHypot(moveX, moveZ));
  const x = dashing ? 14 * next.dashX : moveX * speed;
  const z = dashing ? 14 * next.dashZ : moveZ * speed;
  if (dashing) next.dash--;
  if (next.busy) {
    next.busy--;
    if (next.activeThrowSeq && next.busy === packs.grenade.duration - releaseTick) {
      next.stock = next.stock.slice();
      next.stock[3] = next.stock[3]! - 1;
      next.flags |= 4;
      emit("launch", next.activeThrowSeq);
    }
    if (!next.busy) {
      if (gun) {
        next.stock = next.stock.slice();
        next.stock[next.weapon - 1] = weapons[gun].magazine;
      } else {
        if ((item === "medic" && next.health < 100) || (item === "plate" && next.armor < 75)) {
          next.stock = next.stock.slice();
          next.stock[next.weapon - 1] = next.stock[next.weapon - 1]! - 1;
          if (item === "medic") next.health = Math.min(100, next.health + 45);
          else next.armor = Math.min(75, next.armor + 45);
        }
        next.trigger = 2;
        next.cooldown = Math.max(10, next.cooldown);
        next.activeThrowSeq = 0;
        next.flags &= ~4;
        next.weapon = next.lastGun;
      }
    }
  } else if (gun) {
    const ammo = next.stock[next.weapon - 1]!;
    if (!ammo || (buttons & 8 && ammo < weapons[gun].magazine)) next.busy = weapons[gun].reload;
    else if (firing && !next.cooldown) {
      next.stock = next.stock.slice();
      next.stock[next.weapon - 1] = ammo - 1;
      next.cooldown = weapons[gun].interval;
      next.recoil = gun === "scatter" ? 1.6 : gun === "marksman" ? 1.4 : 1;
      next.heat = Math.min(1, next.heat + 0.24);
      emit("fire", frame.inputSeq);
    }
  }
  return { next, x, z, dashing };
}

function advance(
  state: Self,
  frame: InputFrame<Command>,
  dt: number,
  emit: Emit,
  motor: StaticMotor3D,
  template: ReturnType<StaticMotor3D["checkpoint"]>,
) {
  const { next, x, z, dashing } = transition(state, frame, emit);
  // The relay has one upright capsule profile, with jumping and resizing disabled.
  const moved = motor.advance(
    {
      ...template,
      center: state,
      velocity: { x: state.vx, y: state.vy, z: state.vz },
      phase: phases[state.motorPhase]!,
      grounded: !!(state.flags & 1),
    },
    x,
    z,
    dashing ? 0 : motor.acceleration,
    dt,
  );
  next.x = moved.center.x;
  next.y = moved.center.y;
  next.z = moved.center.z;
  next.vx = moved.velocity.x;
  next.vy = moved.velocity.y;
  next.vz = moved.velocity.z;
  next.motorPhase = phases.indexOf(moved.phase);
  next.flags = (next.flags & ~1) | Number(moved.grounded);
  return next;
}
export function spatialWorld(surface: string) {
  return definePredictedWorld<Command, Self, Cue>({
    version: "royale-3",
    simulation: [layoutRevision, surface, rapier3dIdentity.sha256],
    stepRate: 60,
    snapshotRate: 30,
    command,
    self: checkpoint,
    components,
    events,
    remoteMotion: {
      center: [
        [pose, "x"],
        [pose, "y"],
        [pose, "z"],
      ],
      velocity: [
        [pose, "vx"],
        [pose, "vy"],
        [pose, "vz"],
      ],
      yaw: [pose, "yaw"],
      phase: [action, "flags", 0xc0],
      grounded: [action, "flags", 0x20],
    },
    model: (app) => {
      const physics = app.get(Physics3D);
      const capsules: EntityId[] = [];
      app.world.query(Read(Soldier)).each((id, actor) => {
        capsules[actor.slot] = id;
      });
      let binding: StaticMotor3D | undefined;
      let profile: ReturnType<StaticMotor3D["checkpoint"]>;
      return {
        distance: (from, to) => detHypot(detHypot(from.x - to.x, from.y - to.y), from.z - to.z),
        advance(state, frame, dt, emit) {
          const capsule = capsules[state.slot];
          if (capsule === undefined) throw new Error("Relay has no capsule for slot " + state.slot);
          const motor = physics.staticMotor(capsule);
          if (motor !== binding) {
            profile = motor.checkpoint();
            binding = motor;
          }
          return advance(
            state,
            frame,
            dt,
            (cue, origin) => {
              if (cue !== "launch") emit(cue, origin);
            },
            motor,
            profile,
          );
        },
      };
    },
  });
}

export function online(world: ReturnType<typeof spatialWorld>, seed = 1, options: AppOptions = {}) {
  return createApp({
    ...options,
    seed,
    stepRate: world.profile.stepRate,
    deterministic: false,
    rollback: false,
  }).use(world.plugin);
}
