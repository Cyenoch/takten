import { defineBinaryResource, f64, u32 } from "@takten/ecs";

/** Simulation time. Lives in the Arena so it is part of snapshots and the state hash. */
export const Time = defineBinaryResource("Time", {
  /** Steps completed before the current one. */
  step: u32(0),
  /** Fixed step length in seconds. */
  dt: f64(1 / 60),
  /** Simulated seconds at the start of the current step. */
  elapsed: f64(0),
});

/** Presentation-side frame data. Never readable from simulation systems. */
export interface FrameInfo {
  /** Seconds the game got since the previous frame, slowed down by `App.time`: 0 while it stands still. */
  readonly dt: number;
  /** Real seconds since the previous frame, for what goes on in slow motion and while the game is paused. */
  readonly realDt: number;
  /** How far between the last two simulation steps this frame is, in [0, 1). */
  readonly alpha: number;
  /** Simulation steps run during this frame. */
  readonly steps: number;
}
