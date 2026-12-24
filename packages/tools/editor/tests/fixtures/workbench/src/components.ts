import {
  bool,
  defineBinaryResource,
  defineComponent,
  defineEvent,
  defineTag,
  f64,
  u32,
  u8,
  type EntityId,
} from "@takten/ecs";

export const StrikePhase = { none: 0, swing: 1, hits: 2, recover: 3 } as const;

export const Hero = defineComponent("Hero", {
  /** Unit vector: where it looks and strikes. */
  faceX: f64(1),
  faceY: f64(0),
  strike: u8(StrikePhase.none),
  /** Steps since the dash began, 0 when there is none. */
  dash: u8(0),
  /** Steps until the next dash. */
  dashWait: u8(0),
});

/** Whatever can be hit. For the hero, `hp` is the flame. */
export const Vital = defineComponent("Vital", {
  hp: u8(2),
  max: u8(2),
  /** Steps in which nothing hurts it. */
  safe: u8(0),
  /** Being knocked away, units per second. */
  pushX: f64(0),
  pushY: f64(0),
  /** Share of a push it takes. */
  light: f64(1),
  /** Last strike that hit it, so that one strike hits once. */
  hitBy: u32(0),
});

export const FoeKind = { moth: 0, snuffer: 1 } as const;
export const FoePhase = { free: 0, windup: 1, attack: 2, rest: 3 } as const;

export const Foe = defineComponent("Foe", {
  kind: u8(FoeKind.moth),
  phase: u8(FoePhase.free),
  /** Steps left in the phase. */
  left: u8(0),
  aimX: f64(0),
  aimY: f64(0),
});

/** Walks between its place and this one until it knows of something better. */
export const Beat = defineComponent("Beat", {
  toX: f64(0),
  toY: f64(0),
  homeX: f64(0),
  homeY: f64(0),
  /** Whether the place it came from is known, and whether it is on its way back. */
  known: bool(false),
  back: bool(false),
});

/** Burns from the start if the light next to it is enabled. Scenes say nothing here. */
export const Lamp = defineComponent("Lamp", {
  lit: bool(false),
  /** 0 to 1, follows `lit`. */
  glow: f64(0),
  /** Of the light while the lamp burns, as the scene has it. */
  energy: f64(0),
});

/** Opens when every lamp of the room burns, and leads to the next one. */
export const Gate = defineComponent("Gate", { open: bool(false) });

/** Next to an `AmbientLight2D`: its energy in the dark, and at dawn. */
export const Dark = defineComponent("Dark", { energy: f64(1), dawn: f64(3) });

/** The part of a body that is turned around to look left. */
export const Rig = defineTag("Rig");

/** The crescent that a strike draws, turned to where it goes. */
export const Slash = defineTag("Slash");

export const Stage = { title: 0, playing: 1, fallen: 2, won: 3 } as const;

export const Run = defineBinaryResource("Run", {
  stage: u8(Stage.title),
  /** Index in `ROOMS`. */
  room: u8(0),
  /** The flame the hero brings into the next room; 0 is a full one. */
  flame: u8(0),
  lamps: u8(0),
  lit: u8(0),
  /** Steps played since the run began, without menus. */
  steps: u32(0),
  /** Whether it began in the first room: only such a run counts as a time. */
  whole: bool(false),
  /** Steps in this stage. */
  since: u32(0),
  /** Counts strikes, see `Vital.hitBy`. */
  strikes: u32(0),
  /** `currentScene().switches` of the room that was set up last. */
  entered: u32(0),
});

/** Sent by the clip of the strike when the lantern begins and stops to hit. */
export const StrikeHits = defineEvent("StrikeHits", () => ({ entity: 0 as EntityId, on: false }));

const at = () => ({ entity: 0 as EntityId, x: 0, y: 0, dx: 0, dy: 0 });
export const FoeHit = defineEvent("FoeHit", () => ({ ...at(), dead: false, heavy: false }));
export const HeroHurt = defineEvent("HeroHurt", () => ({ ...at(), dead: false }));
export const LampLit = defineEvent("LampLit", at);
export const LampOut = defineEvent("LampOut", at);
export const Slam = defineEvent("Slam", at);
export const GateOpened = defineEvent("GateOpened", at);
