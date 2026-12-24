import {
  NULL_ENTITY,
  bool,
  defineComponent,
  defineBinaryResource,
  eid,
  defineEvent,
  f64,
  fixedArray,
  i32,
  u16,
  u32,
  u8,
  type Cursor,
  type ReadonlyCursor,
} from "@takten/ecs";
import { NO_ASSET } from "@takten/assets";

export const MAX_PARAMETERS = 16;
/** Points of all blend spaces with a `fade` in one machine, together. */
export const MAX_FADING_POINTS = 16;

/** Crossfades that can overlap: the current clip or state and three that are still fading out. */
export const MAX_LAYERS = 4;
export const MAX_QUEUE = 4;

/** The newest layer is shown for the first time in the next step: at its start, with the cues it starts on. */
export const PENDING_START = 1;
/** Its time was set from outside: show it there without advancing and without cues. */
export const PENDING_SHOW = 2;

/**
 * Playback state of both components: a stack of layers, newest last. Each layer covers the ones below by as much as
 * it has faded in, so starting another crossfade in the middle of one does not make the pose jump.
 */
const playback = {
  /** Clip with the rest pose: what fields return to when the current clip does not animate them. */
  reset: u32(NO_ASSET),
  playing: bool(true),
  speed: f64(1),
  /** Layers in use. Everything from here on is written by the engine. */
  depth: u8(0),
  /** 0, `PENDING_START` or `PENDING_SHOW`. */
  pending: u8(0),
  /** The newest layer has reached its end or, if it loops, has just completed a round. */
  ended: bool(false),
  /** Clip handles in a player, state indices in a state machine. */
  source: fixedArray(u32(0), MAX_LAYERS),
  /** Ticks (thousandths of a step). */
  time: fixedArray(i32(0), MAX_LAYERS),
  rate: fixedArray(f64(1), MAX_LAYERS),
  /** Steps. */
  fadeLength: fixedArray(u16(0), MAX_LAYERS),
  fadeElapsed: fixedArray(u16(0), MAX_LAYERS),
  /** Index into `easeFns`. */
  fadeEase: fixedArray(u8(0), MAX_LAYERS),
  /** Steps of the fade from the fields in `AnimationCapture`; 0 when there is none. */
  captureLength: u16(0),
  captureElapsed: u16(0),
  captureEase: u8(0),
} as const;

export type LayerStack = Cursor<typeof playback>;
export type LayerView = ReadonlyCursor<typeof playback>;

/**
 * Plays clips on its entity and the `AnimationPart`s below it. Set `clip` to start one, at the latest when the
 * entity is created (autoplay), or use `play` for more control.
 */
export const AnimationPlayer = defineComponent(
  "AnimationPlayer",
  {
    /** Handle from `Animations.clip`; changing it crossfades to the new clip, 0 stops. */
    clip: u32(NO_ASSET),
    /** Seconds of crossfade when `clip` changes, for queued clips and for clips started by another clip. */
    fade: f64(0),
    /** Clips to play next, 0 for none. Written by `queueClip`. */
    queue: fixedArray(u32(NO_ASSET), MAX_QUEUE),
    ...playback,
  },
  { storage: "sparse", capacity: 1024 },
);

/** Chooses what to play by the states, transitions and parameters of a state machine asset. */
export const AnimationStateMachine = defineComponent(
  "AnimationStateMachine",
  {
    /** Handle from `Animations.machine`. */
    machine: u32(NO_ASSET),
    /** The machine the fields below belong to. */
    running: u32(NO_ASSET),
    /** Steps since the current state was entered. */
    stateSteps: u32(0),
    /** One more than the index of the transition that led to the current state; 0 if none did. */
    taken: u32(0),
    /** In the order of the sorted parameter names; switches are 0 and 1. Written by `machineParameters`. */
    parameters: fixedArray(f64(0), MAX_PARAMETERS),
    /** One more than the index of the state that `travel` is on its way to; 0 for none. */
    destination: u32(0),
    /** Weights of the points of blend spaces with a `fade`. */
    fading: fixedArray(f64(0), MAX_FADING_POINTS),
    ...playback,
  },
  { storage: "sparse", capacity: 1024 },
);

export const AnimationLayerState3D = defineComponent(
  "AnimationLayerState3D",
  {
    actor: eid(),
    base: u32(),
    layer: u16(),
    weight: f64(1),
    generation: u32(),
    crossing: u32(),
    baseCrossing: u32(),
  },
  { storage: "sparse", capacity: 128 },
);
export const AnimationBindings = defineBinaryResource("AnimationBindings", { generation: u32() });

/** Fields that one `capture` can fade from. */
export const MAX_CAPTURED = 64;

/** What the fields of an entity held when a clip or state with `capture` started. Removed after the fade. */
export const AnimationCapture = defineComponent(
  "AnimationCapture",
  {
    taken: bool(false),
    count: u8(0),
    /** `Channel.key` of each field. */
    keys: fixedArray(u32(0), MAX_CAPTURED),
    values: fixedArray(f64(0), MAX_CAPTURED),
  },
  { storage: "sparse", capacity: 256 },
);

/** One-shots that one entity can play at once. */
export const MAX_ONE_SHOTS = 3;

/**
 * Clips played once on top of whatever else animates the entity. Added by `playOneShot`, removed when the last one
 * ends. The slots in use come first, in the order the clips are applied: see `startOneShot`.
 */
export const AnimationOneShot = defineComponent(
  "AnimationOneShot",
  {
    /** 0 is a free slot. */
    clip: fixedArray(u32(NO_ASSET), MAX_ONE_SHOTS),
    /** 1 adds its changes to the pose below instead of replacing it. */
    additive: fixedArray(u8(0), MAX_ONE_SHOTS),
    priority: fixedArray(i32(0), MAX_ONE_SHOTS),
    speed: fixedArray(f64(0), MAX_ONE_SHOTS),
    /** Ticks. */
    time: fixedArray(i32(0), MAX_ONE_SHOTS),
    /** Higher started later. `elapsed` cannot tell for those that start in one step. */
    order: fixedArray(u32(0), MAX_ONE_SHOTS),
    /** Steps. */
    fadeIn: fixedArray(u16(0), MAX_ONE_SHOTS),
    fadeOut: fixedArray(u16(0), MAX_ONE_SHOTS),
    elapsed: fixedArray(u32(0), MAX_ONE_SHOTS),
    /** Steps until it is gone after `stopOneShot`; -1 while it plays. */
    left: fixedArray(i32(0), MAX_ONE_SHOTS),
    ended: fixedArray(u8(0), MAX_ONE_SHOTS),
  },
  { storage: "sparse", capacity: 1024 },
);

/** A clip that does not loop reached its end. `state` is "" unless a state machine played it. */
export const AnimationFinished = defineEvent(
  "AnimationFinished",
  () => ({ entity: NULL_ENTITY, clip: NO_ASSET, state: "" }),
  (ev) => {
    ev.entity = NULL_ENTITY;
    ev.clip = NO_ASSET;
    ev.state = "";
  },
);

/** A state machine went from one state to another. */
export const AnimationStateChanged = defineEvent(
  "AnimationStateChanged",
  () => ({ entity: NULL_ENTITY, from: "", to: "" }),
  (ev) => {
    ev.entity = NULL_ENTITY;
    ev.from = "";
    ev.to = "";
  },
);
