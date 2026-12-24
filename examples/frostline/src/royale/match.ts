import { defineComponent, eid, enumField, f64, fixedArray, u8, u16, u32 } from "@takten/ecs";

export const entrants = 32;
export const actorStorage = { storage: "sparse", capacity: entrants } as const;
export const modes = ["solo", "duos", "duos_no_fill"] as const;
export const ringRounds = 6;
// Bump for semantic changes even when field widths and enum symbols stay identical.
export const layoutRevision = "frostline/royale/3";
// Presentation and wire changes must not reroll an established map seed.
export const valleySeedRevision = "frostline/royale/2";

/** A single scene entity, independent of the lifetime of any roster member. */
export const Match = defineComponent(
  "RoyaleMatch",
  {
    id: u32(),
    seed: u32(),
    mode: enumField(modes),
    phase: enumField([
      "selecting",
      "party_ready",
      "queued",
      "allocated",
      "loading",
      "carrier",
      "active",
      "results",
    ]),
    phaseStart: u32(),
    roster: fixedArray(eid(), entrants),
    totalSquads: u8(),
    standing: u8(),
    alive: u8(),
    result: enumField(["pending", "champion", "draw"]),
    winner: eid(),
  },
  { storage: "sparse", capacity: 1, compatibility: layoutRevision },
);

export const Squad = defineComponent(
  "RoyaleSquad",
  {
    match: eid(),
    id: u8(),
    jumpmaster: eid(),
    status: enumField(["competing", "eliminated", "champion", "draw"]),
    placement: u8(),
    settledAt: u32(),
  },
  actorStorage,
);

/** Slot 0..31 indexes Match.roster. Network seats 1..32 exclude the dedicated host. */
export const Member = defineComponent(
  "RoyaleMember",
  {
    actor: u32(),
    slot: u8(),
    squad: eid(),
    entry: enumField(modes),
    seat: u8(),
    controller: enumField(["bot", "human", "observer", "retired"]),
    generation: u32(),
    kills: u16(),
    knocks: u16(),
    assists: u16(),
    revives: u16(),
    damage: u32(),
    survivalSteps: u32(),
  },
  actorStorage,
);

export const rescue = {
  revive: 300,
  recover: 360,
  reach: 2,
  bleedOut: 1200,
  protection: 120,
} as const;
export const Life = defineComponent(
  "RoyaleLife",
  {
    phase: enumField(["alive", "downed", "eliminated", "respawning"]),
    life: u32(1),
    segment: u32(),
    health: u8(100),
    downedHealth: u8(),
    downedBy: u32(),
    bleedOutAt: u32(),
    protectedUntil: u32(),
    slowedUntil: u32(),
    shieldRaised: enumField(["lowered", "raised"]),
  },
  actorStorage,
);

/** Attach to the box alongside its inventory. Emptying the inventory does not spend the right. */
export const RecoveryRight = defineComponent("RecoveryRight", {
  match: eid(),
  squad: eid(),
  victim: u32(),
  life: u32(),
  floor: u16(),
  state: enumField(["available", "spent", "revoked"]),
});

export const Ring = defineComponent(
  "RoyaleRing",
  {
    phase: enumField(["pending", "waiting", "closing", "final"]),
    round: u8(),
    until: u32(),
    nextPulse: u32(),
    centerX: f64(),
    centerZ: f64(),
    radius: f64(512 / Math.SQRT2),
    // End centres indexed by round - 1. Radii and timing are keyed by round in rings.csv.
    targetX: fixedArray(f64(), ringRounds),
    targetZ: fixedArray(f64(), ringRounds),
  },
  { storage: "sparse", capacity: 1 },
);
