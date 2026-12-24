import { ordnance, weapons } from "@project/tables";
import { defineComponent, defineEvent, enumField, u16, u32 } from "@takten/ecs";
import { hitZones } from "./control";

const causes = ["storm", "bleed_out", ...[...weapons.ids, ...ordnance.ids].sort()] as const;
const zones = ["none", ...hitZones] as const;

/** One aggregate per life, counterpart, direction, cause and zone. Stored outside prediction. */
export const DamageRecap = defineComponent("DamageRecap", {
  actor: u32(),
  life: u32(),
  other: u32(),
  direction: enumField(["incoming", "outgoing"]),
  cause: enumField(causes),
  zone: enumField(zones),
  hits: u16(),
  damage: u32(),
  lastStep: u32(),
});

export const Outcome = defineEvent("RoyaleOutcome", () => ({
  match: 0,
  actor: 0,
  life: 0,
  generation: 0,
  sequence: 0,
  step: 0,
  kind: "shot" as
    | "shot"
    | "throw"
    | "transfer"
    | "reload"
    | "heal"
    | "knock"
    | "elimination"
    | "revive"
    | "respawn"
    | "settle",
  target: 0,
  targetLife: 0,
  revision: 0,
}));
export const Damage = defineEvent("RoyaleDamage", () => ({
  match: 0,
  actor: 0,
  life: 0,
  generation: 0,
  sequence: 0,
  step: 0,
  victim: 0,
  victimLife: 0,
  pellet: 0,
  cause: "storm" as (typeof causes)[number],
  zone: "none" as (typeof zones)[number],
  health: 0,
  shield: 0,
  knockdown: 0,
}));
