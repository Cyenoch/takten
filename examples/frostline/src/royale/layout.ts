import { Touchdown } from "./contact";
import { carrier, sites } from "@project/tables";
import { defineComponent, enumField, f64, u32 } from "@takten/ecs";
import { Action, Aim, Intent, Motion } from "./control";
import { Damage, DamageRecap, Outcome, Detonation } from "./events";
import { Inventory, Ordnance, Pickup, Shield, Weapon } from "./items";
import { Life, Match, Member, RecoveryRight, Ring, Squad } from "./match";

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
    Intent,
    Action,
    Aim,
    Inventory,
    Pickup,
    Weapon,
    Shield,
    Ordnance,
    RecoveryRight,
    DamageRecap,
  ],
  events: [Outcome, Damage, Detonation, Touchdown],
} as const;
