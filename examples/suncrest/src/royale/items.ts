import {
  ammo,
  attachments,
  backpacks,
  evo,
  healing,
  helmets,
  knockdown,
  ordnance,
  weapons,
} from "@project/tables";
import { defineComponent, eid, enumField, f32, f64, fixedArray, u8, u16, u32 } from "@takten/ecs";

import { entrants } from "./match";

// Keep the Arena symbol order independent of authoring row order. Zero is the empty slot.
const fitting = enumField(["none", ...[...attachments.ids].sort()]);
const stackIds = [...ammo.ids, ...healing.ids, ...ordnance.ids, ...attachments.ids].sort();
const packIds = backpacks.ids.filter((id) => id !== "none").sort();
export const weaponSlots = 2;
export const gridSlots = 16;

/** Ground loot or a container slot. Stateful equipment points to its own entity. */
export const Pickup = defineComponent("RoyalePickup", {
  source: eid(),
  slot: u8(),
  floor: u16(),
  revision: u32(),
  item: enumField([
    "none",
    ...[
      ...stackIds,
      ...helmets.ids,
      ...packIds,
      ...evo.ids,
      ...knockdown.ids,
      ...weapons.ids,
    ].sort(),
  ]),
  instance: eid(),
  quantity: u8(),
});

/** An inventory can move intact from an operator to their box. Stack reserves live only in the grid. */
export const Inventory = defineComponent(
  "RoyaleInventory",
  {
    revision: u32(),
    guns: fixedArray(eid(), weaponSlots),
    active: enumField(["holstered", "primary", "secondary"]),
    backpack: enumField(["none", ...packIds]),
    helmet: enumField(["none", ...[...helmets.ids].sort()]),
    evo: eid(),
    knockdown: eid(),
    items: fixedArray(enumField(["none", ...stackIds]), gridSlots),
    quantities: fixedArray(u8(), gridSlots),
    lastHeal: enumField(["none", ...[...healing.ids].sort()]),
    lastThrow: enumField(["none", ...[...ordnance.ids].sort()]),
  },
  { storage: "sparse", capacity: 128 },
);

export const Weapon = defineComponent("RoyaleWeapon", {
  gun: enumField(["none", ...[...weapons.ids].sort()]),
  loaded: u8(),
  nextShot: u32(),
  heat: f32(),
  recoilX: f32(),
  recoilY: f32(),
  magazine: fitting,
  // SMG lasers and barrel stabilizers occupy the same mount.
  barrel: fitting,
  stock: fitting,
  bolt: fitting,
  optic: fitting,
});
export const Shield = defineComponent("RoyaleShield", {
  item: enumField(["none", ...[...evo.ids, ...knockdown.ids].sort()]),
  charge: u16(),
  progress: u32(),
});

/** Owner identity survives elimination, as does the stuck offset until the host life ends. */
export const Ordnance = defineComponent(
  "RoyaleOrdnance",
  {
    item: enumField(["none", ...[...ordnance.ids].sort()]),
    actor: u32(),
    match: u32(),
    generation: u32(),
    squad: eid(),
    life: u32(),
    sequence: u32(),
    phase: enumField(["flying", "stuck", "burning"]),
    vx: f64(),
    vy: f64(),
    vz: f64(),
    host: eid(),
    hostLife: u32(),
    offsetX: f64(),
    offsetY: f64(),
    offsetZ: f64(),
    floor: u16(),
    expiresAt: u32(),
    nextPulse: u32(),
  },
  { storage: "sparse", capacity: entrants * gridSlots },
);
