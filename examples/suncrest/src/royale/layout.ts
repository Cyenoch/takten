import { Footstep, Touchdown } from "./contact";
import { carrier, sites } from "@project/tables";
import { defineComponent, enumField, f64, shortString, u8, u32 } from "@takten/ecs";
import { Action, Aim, Intent, Motion, OperatorView } from "./control";
import { Damage, DamageRecap, Outcome, Detonation, ShotTracer } from "./events";
import { Inventory, Ordnance, Pickup, Shield, Weapon } from "./items";
import { actorStorage, Life, Match, Member, RecoveryRight, Ring, Squad } from "./match";

export const Deployment = defineComponent(
  "RoyaleDeployment",
  {
    route: enumField(["pending", ...[...carrier.ids].sort()]),
    hotZone: enumField(["pending", ...[...sites.ids].sort()]),
    startX: f64(),
    startZ: f64(),
    endX: f64(),
    endZ: f64(),
    altitude: f64(),
    departure: u32(),
    arrival: u32(),
  },
  { storage: "sparse", capacity: 1 },
);

export const Bot = defineComponent(
  "RoyaleBot",
  {
    mode: enumField([
      "idle",
      "flight",
      "scavenge",
      "fight",
      "investigate",
      "space",
      "evade",
      "rotate",
      "rescue",
      "heal",
    ]),
    planAt: u32(),
    launch: u32(),
    landingSite: enumField(["local", ...[...sites.ids].sort()]),
    landingX: f64(),
    landingZ: f64(),
    landingY: f64(),
  },
  actorStorage,
);

export const Source = defineComponent(
  "RoyaleSource",
  {
    key: shortString(40),
    kind: enumField(["weapon", "medicine", "floor", "bin", "package"]),
    state: enumField(["open", "sealed", "scheduled", "falling"]),
    round: u8(),
    floor: u8(),
    landing: u32(),
    openedAt: u32(),
  },
  { storage: "sparse", capacity: 96 },
);

/** Registration order is part of the shared Arena layout. Match owns its semantic revision. */
export const royaleLayout = {
  components: [
    Match,
    Deployment,
    Ring,
    Squad,
    Member,
    Life,
    Motion,
    OperatorView,
    Intent,
    Action,
    Aim,
    Inventory,
    Pickup,
    Source,
    Bot,
    Weapon,
    Shield,
    Ordnance,
    RecoveryRight,
    DamageRecap,
  ],
  events: [Outcome, Damage, Detonation, Touchdown, Footstep, ShotTracer],
} as const;
