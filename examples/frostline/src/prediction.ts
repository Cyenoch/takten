import { createApp } from "@takten/core";
import { defineComponent, f64, fixedArray, i8, i16, u8, u16, u32 } from "@takten/ecs";
import { detHypot } from "@takten/math";
import {
  defineNetMessage,
  definePredictedWorld,
  fixedLayout,
  replicate,
  type InputFrame,
} from "@takten/net";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { entrants, guns, slots } from "./state";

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
const range = { origin: 2.5, scale: 255 / 9.5 };
const phases = ["placement", "supported", "rising", "falling"];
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
    ["buffers", fixedArray(u8(), 4)],
    ["activeThrowSeq", u32()],
    ["flags", u8(2), { flags: ["grounded", "alive", "released", "requireNeutral"] }],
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
  weapon: u8(1),
  flags: u8(),
  phase: u8(),
  startTick: u32(),
});
const Round = defineComponent("PublicRound", {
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
const FragMotion = defineComponent("FragMotion", { ...motion, explosionTick: u32() });
const Supply = defineComponent("PublicSupply", { ...position, kind: u8(1), dropped: u8() });
const pose = replicate(Pose, {
  fields: [...kinematic, ["yaw", u16(), { scale: turn }]],
  interpolate: { ...linear, yaw: "angle" },
});
const action = replicate(Action, {
  fields: [
    ["slot", u8(), { max: entrants - 1 }],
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
  replicate(Round, {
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

/** Both roles normalize the decoded axes, including the two extreme diagonals. */
export function advance(state: Self, frame: InputFrame<Command>, dt: number) {
  const { moveX, moveZ, aimYaw, throwRange } = frame.command;
  const speed = 6 / Math.max(127, detHypot(moveX, moveZ));
  const vx = moveX * speed,
    vz = moveZ * speed;
  return { ...state, vx, vz, x: state.x + vx * dt, z: state.z + vz * dt, yaw: aimYaw, throwRange };
}
export function spatialWorld(surface: string) {
  return definePredictedWorld<Command, Self, "fire">({
    version: "relay-1",
    simulation: [surface, rapier3dIdentity.sha256],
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
    model: () => ({
      distance: (from, to) => detHypot(detHypot(from.x - to.x, from.y - to.y), from.z - to.z),
      advance(state, frame, dt, emit) {
        if (frame.command.buttons & 2) emit("fire");
        return advance(state, frame, dt);
      },
    }),
  });
}

export function online(world: ReturnType<typeof spatialWorld>, seed = 1) {
  return createApp({
    seed,
    stepRate: world.profile.stepRate,
    deterministic: false,
    rollback: false,
  }).use(world.plugin);
}
