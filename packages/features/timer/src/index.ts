import { defineComponent, defineEvent, f64, i32, u32, type EntityId } from "@takten/ecs";
import type { App, Plugin } from "@takten/core";

/**
 * Fires `TimerFired` after `first` seconds, and with `repeat` again every `interval` seconds.
 * A timer that has finished is removed from its entity. Use `startTimer` to start one again.
 */
export const Timer = defineComponent("Timer", {
  /** Seconds until it fires for the first time. */
  first: f64(0),
  /** Seconds between two firings, at least one simulation step. */
  interval: f64(0),
  /** How often it fires after the first time; -1 is for ever. */
  repeat: i32(0),
  /** Passed on with `TimerFired`. */
  tag: u32(0),
  /** Everything from here on is written by the engine. The first step that counts, -1 until then. */
  startStep: i32(-1),
  /** How often it has fired. */
  fired: u32(0),
});

/** Destroys its entity when `remaining` reaches 0 (bullets, effects, pickups). */
export const Lifetime = defineComponent("Lifetime", { remaining: f64(0) });

export const TimerFired = defineEvent("TimerFired", () => ({ entity: 0 as EntityId, tag: 0 }));

/** Less than this part of a step is a rounding error. */
const ROUNDING = 1e-6;

function checkInterval(interval: number, stepDt: number, where: string): void {
  if (interval >= stepDt * (1 - ROUNDING)) return;
  throw new Error(
    `[timer] ${where}: the interval of ${interval} s is shorter than one step of ${stepDt} s, and a timer fires once a step at most; use a longer one and do more each time`,
  );
}

/**
 * Timers fire in the `preUpdate` phase, before gameplay systems read `TimerFired`.
 * Timers and lifetimes that end in the same step are handled in slot order, so the result is deterministic.
 */
export function timerPlugin(): Plugin {
  return {
    name: "timer",
    build(b) {
      b.component(Timer, Lifetime).event(TimerFired);
      b.system("preUpdate", "timer.tick", (app) => {
        const world = app.world;
        const timers = world.query(Timer);
        const lifetimes = world.query(Lifetime);
        return (_w, dt) => {
          const step = app.stepIndex;
          timers.each((e, t) => {
            if (t.startStep < 0) {
              // Scenes add timers without `startTimer`.
              if (t.repeat !== 0) checkInterval(t.interval, dt, `entity ${e}`);
              t.startStep = step;
            }
            // Always from the start, so that an interval of 6.6 steps does not drift.
            const steps = Math.ceil((t.first + t.fired * t.interval) / dt - ROUNDING);
            if (step < t.startStep + steps - 1) return;
            const tag = t.tag;
            world.events.emit(TimerFired, (ev) => {
              ev.entity = e;
              ev.tag = tag;
            });
            if (t.repeat >= 0 && t.fired >= t.repeat) world.commands.remove(e, Timer);
            else t.fired += 1;
          });
          lifetimes.each((e, l) => {
            l.remaining -= dt;
            if (l.remaining <= 1e-9) world.commands.destroy(e);
          });
        };
      });
    },
  };
}

/**
 * Starts the timer of `entity`, also if it has one that runs. `repeat`: extra firings after the first; -1 repeats
 * forever. `interval`: seconds between them, `seconds` by default.
 */
export function startTimer(
  app: App,
  entity: EntityId,
  seconds: number,
  options: { repeat?: number; interval?: number; tag?: number } = {},
): void {
  if (!(seconds > 0)) throw new Error(`startTimer: seconds must be > 0, got ${seconds}`);
  const { repeat = 0, interval = seconds, tag = 0 } = options;
  if (repeat !== 0) checkInterval(interval, app.stepDt, `entity ${entity}`);
  app.world.add(entity, Timer, {
    first: seconds,
    interval,
    repeat,
    tag,
    startStep: -1,
    fired: 0,
  });
}
