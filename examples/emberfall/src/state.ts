import {
  bool,
  defineBinaryResource,
  defineComponent,
  defineEvent,
  defineTag,
  f64,
  u8,
  u32,
  type EntityId,
} from "@takten/ecs";

export const Phase = { ready: 0, hunt: 1, escape: 2, lost: 3, dawn: 4 } as const;
export const Watch = defineBinaryResource("Watch", {
  phase: u8(Phase.ready),
  elapsed: u32(),
  fires: u8(),
  charged: bool(false),
});

export const Keeper = defineComponent("Keeper", {
  health: u8(5),
  faceX: f64(0),
  faceY: f64(-1),
  safe: u8(),
  dash: u8(),
  dashWait: u8(),
  pulseWait: u8(),
});
export const Altar = defineComponent("Altar", { lit: bool(false) });
export const Ember = defineTag("Ember");
export const Gate = defineTag("Gate");
export const Flame = defineTag("Flame");
export const Warning = defineTag("Warning");
export const Species = { moth: 0, warden: 1 } as const;
export const Attack = { pursue: 0, windup: 1, recover: 2 } as const;
export const Enemy = defineComponent("Enemy", {
  kind: u8(Species.moth),
  health: u8(2),
  attack: u8(Attack.pursue),
  left: u8(),
});

export const Impact = defineEvent("Impact", () => ({
  entity: 0 as EntityId,
  x: 0,
  y: 0,
  damage: 0,
  fatal: false,
  keeper: false,
}));
