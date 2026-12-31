import type { App, FrameFactory } from "@takten/core";
import {
  defineComponent,
  f64,
  fixedArray,
  Read,
  type Cursor,
  type EntityId,
  type ReadonlyCursor,
  type World,
} from "@takten/ecs";

import { ModelAnimation3D } from "./components";

// Each anchor is in completed steps for gameplay, scaled seconds for presentation.
export const ModelClock3D = defineComponent("ModelClock3D", {
  start: fixedArray(f64(0), 2),
  local: fixedArray(f64(0), 2),
  speed: fixedArray(f64(0), 2),
  requested: fixedArray(f64(0), 2),
});

type Clock = Cursor<typeof ModelClock3D.schema>;
type ClockView = ReadonlyCursor<typeof ModelClock3D.schema>;

type DisplayTime =
  | { readonly source: "simulation"; epoch: number | undefined; restored: number }
  | { readonly source: "presentation"; seconds: number };

const displayTimes = new WeakMap<World, DisplayTime>();

function localTime(clock: ClockView, index: number, now: number, dt: number): number {
  const elapsed = Math.max(0, now - clock.start.get(index));
  return clock.local.get(index) + elapsed * dt * clock.speed.get(index);
}

function reanchor(
  clock: Clock,
  index: number,
  now: number,
  dt: number,
  seconds: number,
  speed: number,
  playing: boolean,
): void {
  const rate = playing ? speed : 0;
  const seek = seconds !== clock.requested.get(index);
  if (!seek && rate === clock.speed.get(index) && (playing || clock.local.get(index) === seconds))
    return;
  const local = seek || !playing ? seconds : localTime(clock, index, now, dt);
  clock.start.set(index, now);
  clock.local.set(index, local);
  clock.requested.set(index, seconds);
  clock.speed.set(index, rate);
}

function installClocks(app: App, world: World, time: DisplayTime) {
  displayTimes.set(world, time);
  const now = () => (time.source === "presentation" ? time.seconds : app.stepIndex);
  const dt = time.source === "presentation" ? 1 : app.stepDt;
  world.observe(
    ModelAnimation3D,
    {
      onAdd(w, entity, playback) {
        const start = now();
        const requested = [playback.seconds, playback.seconds2];
        w.add(entity, ModelClock3D, {
          start: [start, start],
          requested,
          local: requested,
          speed: [playback.playing ? playback.speed : 0, playback.playing2 ? playback.speed2 : 0],
        });
      },
      onRemove(w, entity) {
        w.remove(entity, ModelClock3D);
      },
    },
    { immediate: true },
  );
  const query = world.query(Read(ModelAnimation3D), ModelClock3D);
  const [playback, clock] = query.cursors;
  return () => {
    const start = now();
    for (let i = 0, count = query.count(); i < count; i++) {
      query.seek(i);
      reanchor(clock, 0, start, dt, playback.seconds, playback.speed, playback.playing);
      reanchor(clock, 1, start, dt, playback.seconds2, playback.speed2, playback.playing2);
    }
  };
}

export function simulationClocks(app: App) {
  const time: DisplayTime = {
    source: "simulation",
    epoch: undefined,
    restored: app.world.restoreCount,
  };
  const update = installClocks(app, app.world, time);
  // A resume resets the frame accumulator. Interpolate again once there is a new completed step.
  app.onExecutionPhaseChange(() => {
    time.epoch = undefined;
  });
  return () => {
    update();
    time.epoch = app.timelineEpoch;
    time.restored = app.world.restoreCount;
  };
}

export function presentationClocks(storage: "simulation" | "presentation"): FrameFactory {
  return (app) => {
    if (!app.hasPresentation && storage === "simulation") return () => {};
    if (!app.hasPresentation && !app.isEditorPreview) {
      throw new Error(
        "[graphics3D] presentation storage requires presentationEntities or an editor preview",
      );
    }
    const world = app.hasPresentation ? app.presentation : app.world;
    const time: DisplayTime = { source: "presentation", seconds: 0 };
    const update = installClocks(app, world, time);
    let pendingSeconds = 0;
    app.onTimelineSeek((steps) => {
      if (steps === 1 && app.executionPhase === "stepping_once") pendingSeconds += app.stepDt;
      else pendingSeconds = 0;
    });
    return ({ dt }) => {
      update();
      time.seconds += pendingSeconds + dt;
      pendingSeconds = 0;
    };
  };
}

export interface ModelSample3D {
  readonly clip: string;
  readonly seconds: number;
  readonly clip2: string;
  readonly seconds2: number;
  readonly weight: number;
}

export function modelClipTime(seconds: number, mode: "loop" | "clamp", duration: number): number {
  if (duration === 0) return 0;
  if (mode === "clamp") return Math.max(0, Math.min(duration, seconds));
  const remainder = seconds % duration;
  if (remainder === 0) return 0;
  return remainder < 0 ? remainder + duration : remainder;
}

/** Read the same absolute sample in every view. Missing playback or an empty first clip restores the authored pose. */
export function sampleModelAnimation3D(
  app: App,
  world: World,
  entity: EntityId,
  alpha: number,
  durationOf: (clip: string) => number | undefined,
): ModelSample3D | undefined {
  const time = displayTimes.get(world);
  if (!time || !world.has(entity, ModelAnimation3D)) return undefined;
  let now: number;
  let dt: number;
  if (time.source === "presentation") {
    now = time.seconds;
    dt = 1;
  } else {
    const current =
      app.executionPhase !== "playing" ||
      time.epoch !== app.timelineEpoch ||
      time.restored !== world.restoreCount;
    now = current ? app.stepIndex : app.stepIndex - 1 + alpha;
    dt = app.stepDt;
  }
  return world.read(entity, ModelAnimation3D, (playback) => {
    const { clip, clip2, weight } = playback;
    if (!clip) return undefined;
    if (weight < 0 || weight > 1 || !Number.isFinite(weight)) {
      throw new Error(`[graphics3D] entity ${entity} ModelAnimation3D.weight must be in [0, 1]`);
    }
    const duration = (field: "clip" | "clip2", name: string) => {
      const value = durationOf(name);
      if (value === undefined) {
        throw new Error(
          `[graphics3D] entity ${entity} ModelAnimation3D.${field}: unknown clip "${name}"`,
        );
      }
      return value;
    };
    return world.read(entity, ModelClock3D, (clock) => {
      const seconds = (index: number, playing: boolean, requested: number) =>
        playing && requested === clock.requested.get(index)
          ? localTime(clock, index, now, dt)
          : requested;
      return {
        clip,
        seconds: modelClipTime(
          seconds(0, playback.playing, playback.seconds),
          playback.mode,
          duration("clip", clip),
        ),
        clip2,
        seconds2: clip2
          ? modelClipTime(
              seconds(1, playback.playing2, playback.seconds2),
              playback.mode2,
              duration("clip2", clip2),
            )
          : 0,
        weight: clip2 ? weight : 0,
      };
    });
  });
}
