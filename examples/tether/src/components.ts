import {
  defineBinaryResource,
  defineComponent,
  defineEvent,
  defineRelation,
  f64,
  i32,
  u32,
  u8,
} from "@takten/ecs";

export const LIVES = 3;

/** The round body a player steers. */
export const Puck = defineComponent("Puck", {
  seat: u8(0),
  lives: u8(LIVES),
  /** Steps during which it cannot be hurt again. */
  safe: i32(0),
});

/** What a player hits with. It hangs on the puck of the same seat. */
export const Weight = defineComponent("Weight", { seat: u8(0) });

/** On every body of a player. */
export const Motion = defineComponent("Motion", {
  /** Velocity before the physics of this step: afterwards the collision has already changed it. */
  vx: f64(0),
  vy: f64(0),
});

/** The line between puck and weight. */
export const Rope = defineComponent("Rope", { seat: u8(0) });
/** From every entity of a round to the puck of its seat, so that removing the puck removes them all. */
export const BelongsTo = defineRelation("BelongsTo", { onDeleteTarget: "cascade" });

export const Mode = { Menu: 0, Local: 1, Online: 2 } as const;
export const Phase = {
  /** Not everyone is here; everything stands still. */
  Waiting: 0,
  Countdown: 1,
  Fight: 2,
  RoundOver: 3,
  MatchOver: 4,
} as const;
export const NOBODY = 255;

export const Match = defineBinaryResource("Match", {
  mode: u8(Mode.Menu),
  phase: u8(Phase.Waiting),
  /** What goes on when everyone is back. */
  interrupted: u8(Phase.Waiting),
  /** Steps left in a countdown or after a round. */
  timer: i32(0),
  /** 0 before the first one. */
  round: u32(0),
  score0: u8(0),
  score1: u8(0),
  /** Of the last round or the match; `NOBODY` for a draw. */
  winner: u8(NOBODY),
  /** Seats that want a rematch, one bit each. */
  rematch: u8(0),
});

/** A weight hit the other player's puck hard enough. */
export const Hit = defineEvent("Hit", () => ({ seat: 0, lives: 0, dx: 0, dy: 0, power: 0 }));

/** Also ends the match if it was the last win needed. The result is in `Match`. */
export const RoundEnd = defineEvent("RoundEnd", () => ({}));
