import {
  bool,
  defineComponent,
  defineEvent,
  eid,
  enumField,
  f64,
  NULL_ENTITY,
  u8,
  u16,
  u32,
  type Cursor,
  type World,
} from "@takten/ecs";
import { detSin } from "@takten/math";
import { currentSceneContext } from "@takten/scene/runtime";
import type { ShotReason } from "./hits";
import { entrants } from "./royale/match";

export const relay = "scenes/relay.scene";
export { entrants };
export const mapSize = 320;
export const openingRadius = mapSize / Math.SQRT2;
export const pitch = 0.87;
export const foreshortening = detSin(pitch);
export const sight = 15;
export const weapons = {
  rifle: { magazine: 30, reload: 77, interval: 6, range: 23, damage: 24, pellets: 1 },
  scatter: { magazine: 6, reload: 98, interval: 38, range: 11, damage: 18, pellets: 8 },
  marksman: { magazine: 8, reload: 105, interval: 32, range: 31, damage: 84, pellets: 1 },
} as const;
export const guns = ["rifle", "scatter", "marksman"] as const;
export const supplies = ["grenade", "medic", "plate"] as const;
export const slots = [...guns, ...supplies] as const;
export type Gun = (typeof guns)[number];
export type Item = (typeof supplies)[number];
export type Equipment = (typeof slots)[number];
export const isGun = (item: Equipment): item is Gun => item in weapons;
export const packs = {
  grenade: { limit: 4, duration: 36 },
  medic: { limit: 3, duration: 96 },
  plate: { limit: 4, duration: 72 },
} as const;
export const duration = (item: Equipment) =>
  isGun(item) ? weapons[item].reload : packs[item].duration;
export const viewHeight = 16;
/** Presentation-only user preferences (never read by deterministic simulation). */
export const visualPrefs = { cameraShake: true };
const state = { authoring: { role: "state" } } as const;
const steps = u32(0, state);
const value = f64(0, state);

export const Round = defineComponent(
  "Round",
  {
    phase: enumField(["menu", "active", "defeat", "victory"], "menu", state),
    elapsed: steps,
    heading: value,
    turnTo: value,
    turnTicks: u8(0, state),
    finished: steps,
    alive: u8(entrants, state),
    stage: u8(0, state),
    route: u8(0, state),
    centerX: value,
    centerZ: value,
    radius: f64(openingRadius, state),
    nextX: value,
    nextZ: value,
    nextRadius: value,
    countdown: steps,
    ring: enumField(["waiting", "closing", "final"], "waiting", state),
    lastKill: steps,
    // Every slot can deal damage, including slot zero with its own grenade.
    eliminatedBy: u8(entrants, state),
    hit: steps,
    hitAt: steps,
    hitKind: enumField(["normal", "broken", "killed"], "normal", state),
    hitSlot: u8(0, state),
    hitPoints: u16(0, state),
    hitX: value,
    hitZ: value,
    armorBreak: steps,
    pickup: steps,
    item: enumField(supplies, "medic", state),
    pickupKind: enumField(
      ["restored", "stowed", "dropped", "full", "unneeded", "empty"],
      "restored",
      state,
    ),
    damage: steps,
    shots: steps,
  },
  { storage: "sparse", slotOrder: true, capacity: 1 },
);
export type Match = Cursor<typeof Round.schema>;

export const Soldier = defineComponent(
  "Soldier",
  {
    slot: u8(),
    health: u8(100, state),
    armor: u8(50, state),
    kills: u8(0, state),
    weapon: enumField(slots, "rifle", state),
    lastGun: enumField(guns, "rifle", state),
    rifle: u8(weapons.rifle.magazine, state),
    scatter: u8(weapons.scatter.magazine, state),
    marksman: u8(weapons.marksman.magazine, state),
    grenade: u8(2, state),
    medic: u8(1, state),
    plate: u8(1, state),
    busy: u16(0, state),
    trigger: enumField(["ready", "held", "blocked", "touchFire"], "ready", state),
    throwRange: f64(8, state),
    cooldown: u16(0, state),
    heat: value,
    recoil: value,
    pointerAim: bool(true, state),
    aimX: value,
    aimZ: f64(-1, state),
    tracking: u8(0, state),
    dash: u8(0, state),
    dashX: value,
    dashZ: value,
    dashWait: u16(0, state),
    hurt: steps,
    sourceX: value,
    sourceZ: value,
    stride: value,
  },
  { storage: "sparse", slotOrder: true, capacity: entrants },
);
export type Fighter = Cursor<typeof Soldier.schema>;

export const Tactics = defineComponent(
  "Tactics",
  {
    target: eid(NULL_ENTITY, state),
    react: steps,
    burst: u8(0, state),
    plan: steps,
    rotating: bool(false, state),
    aimError: value,
  },
  { storage: "sparse", slotOrder: true, capacity: entrants },
);
export const Supply = defineComponent("Supply", {
  kind: enumField(supplies),
  dropped: bool(false, state),
});
export const fuseTicks = 78;
export const Frag = defineComponent("Frag", {
  owner: eid(NULL_ENTITY),
  vx: f64(),
  vy: f64(),
  vz: f64(),
  fuse: u8(fuseTicks),
});
/** Attach to the collider returned by CharacterMotor3D.support. Untagged Relay terrain is snow. */
export const AcousticFloor = defineComponent("AcousticFloor", {
  material: enumField(["snow", "ice", "metal", "wood"]),
  indoor: bool(),
});
export const Footstep = defineEvent("Footstep", () => ({
  actor: NULL_ENTITY,
  support: NULL_ENTITY,
  x: 0,
  y: 0,
  z: 0,
  weight: 0,
}));
export const Detonated = defineEvent("Detonated", () => ({ id: NULL_ENTITY, x: 0, y: 0, z: 0 }));
export const Eliminated = defineEvent("Eliminated", () => ({ victim: NULL_ENTITY, x: 0, z: 0 }));
export const Collected = defineEvent("Collected", () => ({ item: NULL_ENTITY, x: 0, z: 0 }));
export const Hit = defineEvent("Hit", () => ({
  victim: NULL_ENTITY,
  x: 0,
  z: 0,
  damage: 0,
  kind: "normal" as "normal" | "broken" | "killed",
}));
export const Shot = defineEvent("Shot", () => ({
  owner: NULL_ENTITY,
  weapon: "rifle" as Gun,
  y: 0,
  hitTick: 0,
  hitFraction: 0,
  hitReason: "server" as ShotReason,
  coverRevision: 0,
  pellet: 0,
  x: 0,
  z: 0,
  endX: 0,
  endZ: 0,
  distance: 0,
  victim: NULL_ENTITY,
  lethal: false,
  armorBroken: false,
  wall: false,
  heavy: false,
  precision: false,
  damage: 0,
}));

export function relayEntity(world: World, name: "player" | "snow" | "listener") {
  const id = currentSceneContext(world)?.instance?.entities.get(name);
  if (id === undefined) throw new Error(relay + " requires " + name);
  return id;
}
