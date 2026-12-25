import { createApp } from "@takten/core";
import { collisionInputs } from "@project/documents";
import {
  bool,
  defineComponent,
  enumField,
  f32,
  f64,
  fixedArray,
  i8,
  i16,
  u8,
  u16,
  u32,
} from "@takten/ecs";
import { detHypot } from "@takten/math";
import { defineNetMessage, definePredictedWorld, fixedLayout, replicate } from "@takten/net";
import { rapier3dIdentity } from "@takten/physics3d-rapier/identity";
import { Action, Motion, buttons } from "./control";
import { evo } from "@project/tables";
import { Inventory, Pickup, Shield, Weapon } from "./items";
import { Deployment } from "./layout";
import { entrants, layoutRevision, Life, Match, Ring, Squad } from "./match";
import { valleyScene } from "./valley";

export const nearbySlots = 8;
export const panelBit = 2048;
export const ordersWire = fixedLayout([
  ["moveX", i8(), { min: -127, hold: "movement" }],
  ["moveZ", i8(), { min: -127, hold: "movement" }],
  ["yaw", i16(), { scale: 32767 / Math.PI, hold: "facing" }],
  ["tilt", i8(), { min: -90, max: 90, hold: "facing" }],
  ["levels", u16(), { max: 4095 }],
  ["lurch", u8(), { max: 16 }],
  ["dive", u8()],
  ["zoom", u8(), { max: 8 }],
  ["heal", u8(), { max: 16 }],
  ["flags", u8(), { max: 7 }],
]);
export type WireOrder = Parameters<typeof ordersWire.encode>[0];
export const selfLayout = fixedLayout([
  ["x", f64()],
  ["y", f64()],
  ["z", f64()],
  ["vx", f32()],
  ["vy", f32()],
  ["vz", f32()],
  ["yaw", f32()],
  ["slot", u8()],
  ["squad", u8()],
  ["life", u32()],
  ["phase", Life.schema.phase],
  ["health", u8()],
  ["downedHealth", u8()],
  ["bleedOutAt", u32()],
  ["motion", Motion.schema.phase],
  ["since", u32()],
  ["bank", f32()],
  ["surface", Motion.schema.surface],
  ["stride", f32()],
  ["landedAt", u32()],
  ["charge", fixedArray(u16(), 2)],
  ["shields", fixedArray(Shield.schema.item, 2)],
  ["revision", u32()],
  ["items", Inventory.schema.items],
  ["quantities", Inventory.schema.quantities],
  ["backpack", Inventory.schema.backpack],
  ["helmet", Inventory.schema.helmet],
  ["active", Inventory.schema.active],
  ["guns", fixedArray(Weapon.schema.gun, 2)],
  ["loaded", fixedArray(u8(), 2)],
  ["optic", fixedArray(Weapon.schema.optic, 2)],
  ["stock", fixedArray(Weapon.schema.stock, 2)],
  ["bolt", fixedArray(Weapon.schema.bolt, 2)],
  ["barrel", fixedArray(Weapon.schema.barrel, 2)],
  ["magazine", fixedArray(Weapon.schema.magazine, 2)],
  ["loot", fixedArray(Pickup.schema.item, nearbySlots)],
  ["amount", fixedArray(u8(), nearbySlots)],
  ["lootX", fixedArray(i16(), nearbySlots)],
  ["lootY", fixedArray(i16(), nearbySlots)],
  ["lootZ", fixedArray(i16(), nearbySlots)],
  ["action", Action.schema.kind],
  ["start", u32()],
  ["completeAt", u32()],
  ["ads", bool()],
  ["blend", f32()],
  ["zoom", u8(1)],
  ["height", f32(24)],
  ["reach", f32(24)],
  ["cone", f32(120)],
  ["spread", f32()],
  ["aimX", f32()],
  ["aimY", f32()],
  ["aimZ", f32()],
  ["pitch", f32()],
  ["recoilPitch", f32()],
  ["recoilYaw", f32()],
  ["placement", u8()],
  ["status", Squad.schema.status],
  ["stats", fixedArray(u32(), 14)],
  ["squads", u8()],
  ["alive", u8()],
  ["standing", u8()],
  ["tick", u32()],
  ["match", u32()],
  ["mode", Match.schema.mode],
  ["stage", Match.schema.phase],
  ["seed", u32()],
  ["departure", u32()],
  ["hotZone", Deployment.schema.hotZone],
  ["round", u8()],
  ["ring", Ring.schema.phase],
  ["until", u32()],
  ["cx", f32()],
  ["cz", f32()],
  ["radius", f32()],
  ["forecastX", f32()],
  ["forecastZ", f32()],
]);
export type SelfView = Parameters<typeof selfLayout.encode>[0];
export const Body = defineComponent("ValleyPose", {
  x: f64(),
  y: f64(),
  z: f64(),
  vx: f64(),
  vy: f64(),
  vz: f64(),
  yaw: f64(),
  flags: u8(),
  slot: u8(),
  squad: u8(),
  motion: Motion.schema.phase,
  bank: f32(),
  stride: f32(),
  surface: Motion.schema.surface,
  gun: Weapon.schema.gun,
});
const cm = { scale: 100 };
const pose = replicate(Body, {
  fields: [
    ["x", i16(), cm],
    ["y", i16(), cm],
    ["z", i16(), cm],
    ["vx", i16(), cm],
    ["vy", i16(), cm],
    ["vz", i16(), cm],
    ["yaw", i16(), { scale: 10000 }],
    ["flags", u8()],
    ["slot", u8()],
    ["squad", u8()],
    ["motion", Motion.schema.phase],
    ["bank", i8(), { scale: 127 }],
    ["stride", u8(), { scale: 255 }],
    ["surface", Motion.schema.surface],
    ["gun", Weapon.schema.gun],
  ],
  interpolate: {
    x: "linear",
    y: "linear",
    z: "linear",
    vx: "linear",
    vy: "linear",
    vz: "linear",
    yaw: "angle",
  },
});
// Application events use network actor numbers. Local entity and support handles never cross the wire.
const identity = { match: u32(), actor: u32(), life: u32(), generation: u32(), sequence: u32() };
export const combatCue = defineNetMessage("ValleyCombat", {
  ...identity,
  kind: enumField(["shot", "reload", "knock", "elimination", "revive", "respawn"]),
  weapon: Weapon.schema.gun,
  empty: bool(),
  target: u32(),
  targetLife: u32(),
});
export const stepCue = defineNetMessage("ValleyStep", {
  slot: u8(),
  tag: u16(),
  surface: Motion.schema.surface,
  weight: f32(),
});
export const blastCue = defineNetMessage("ValleyBlast", {
  ...identity,
  item: Inventory.schema.lastThrow,
  x: f32(),
  y: f32(),
  z: f32(),
});
export const confirmedHit = defineNetMessage("ValleyConfirmedHit", {
  match: u32(),
  actor: u32(),
  generation: u32(),
  sequence: u32(),
  target: u32(),
  targetLife: u32(),
  damage: u16(),
  head: bool(),
  shield: u16(),
  shieldBroken: bool(),
  knocked: bool(),
  zone: enumField(["body", "head", "limb"]),
  surface: enumField(["flesh", "shield"]),
  x: f32(),
  y: f32(),
  z: f32(),
});
export const hitCue = defineNetMessage("ValleyHit", {
  ...identity,
  victim: u32(),
  victimLife: u32(),
  pellet: u8(),
  head: bool(),
  health: u16(),
  shield: u16(),
  shieldBroken: bool(),
  knocked: bool(),
  dirX: f32(),
  dirY: f32(),
  dirZ: f32(),
  level: enumField(["none", ...[...evo.ids].sort()]),
});
export const network = definePredictedWorld<WireOrder, SelfView, "fire">({
  version: "valley-3",
  simulation: [layoutRevision, collisionInputs[valleyScene]!, rapier3dIdentity.sha256],
  stepRate: 60,
  snapshotRate: 30,
  command: ordersWire,
  self: selfLayout,
  components: [pose],
  events: [combatCue, stepCue, blastCue, hitCue, confirmedHit],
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
    phase: [pose, "flags", 3],
    grounded: [pose, "flags", 4],
  },
  model: () => ({
    distance: (a, b) => detHypot(detHypot(a.x - b.x, a.z - b.z), a.y - b.y),
    advance(state, { command }, dt) {
      if (state.phase === "eliminated" || state.status !== "competing") return state;
      const next = { ...state, tick: state.tick + 1 };
      if (
        state.motion === "aboard" ||
        state.motion === "descending" ||
        state.motion === "braking"
      ) {
        next.x += state.vx * dt;
        next.y += state.vy * dt;
        next.z += state.vz * dt;
      } else {
        next.yaw = command.yaw;
        const speed =
          state.phase === "downed"
            ? 1.2
            : command.levels & buttons.sprint
              ? state.active === "holstered"
                ? 9
                : 7.5
              : 6.4;
        const scale = speed / Math.max(127, detHypot(command.moveX, command.moveZ));
        next.x += command.moveX * scale * dt;
        next.z += command.moveZ * scale * dt;
      }
      return next;
    },
  }),
});
export type ValleyClient = ReturnType<typeof network.bindClient>;

export const remotePlayers = entrants;
export const client = (seed = 1) =>
  createApp({
    maxEntities: 4096,
    seed,
    stepRate: network.profile.stepRate,
    deterministic: false,
    rollback: false,
  }).use(network.plugin);
export const host = (seed = 1) => client(seed).use(network.authority.plugin);
