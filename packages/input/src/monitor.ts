import type { App } from "@takten/core";
import type { RawInputEvent } from "@takten/platform";

import type { Actions } from "./actions";
import { LiveInput, type Sampler } from "./live";
import { readInput } from "./reader";

export interface ActionReport {
  readonly action: string;
  /** Number of an axis, length of a vector or delta, strength of a trigger, 1 for a pressed button or a gesture that is going on or just happened. */
  readonly value: number;
  /** The bindings that move it now, `"touch"` for an on-screen control. Empty for gestures and in a replay. */
  readonly by: readonly string[];
  /** Values of the last steps, oldest first; 0 for steps that have not run. */
  readonly timeline: readonly number[];
}

export interface InputMonitor {
  /** The last events of the devices, newest last, with the step that samples them. */
  readonly events: readonly { readonly step: number; readonly event: RawInputEvent }[];
  readonly actions: readonly ActionReport[];
  /** One line per action, then the last 8 events with their steps, for a debug overlay. */
  text(): string;
  /** Ends it. */
  stop(): void;
}

/** Watches the input of a player for debugging. */
export function monitorInput(
  app: App,
  actions: Actions,
  options: { readonly player?: number; readonly steps?: number; readonly events?: number } = {},
): InputMonitor {
  const { player = 0, steps = 60, events: most = 40 } = options;
  const sampler = app.get(LiveInput) as Sampler;
  const input = readInput(app, actions, player);
  const names = Object.keys(actions.defs);
  const events: { step: number; event: RawInputEvent }[] = [];
  // By step number, so that a step that runs again after a rollback replaces what it wrote.
  const ring = names.map(() => new Float32Array(steps));
  let last = -1;

  const valueOf = (name: string): number => {
    const kind = actions.defs[name]?.kind;
    if (kind === "axis") return input.axis(name as never);
    if (kind === "vector") {
      const { x, y } = input.vector(name as never);
      return Math.sqrt(x * x + y * y);
    }
    if (kind === "delta") {
      const { x, y } = input.delta(name as never);
      return Math.sqrt(x * x + y * y);
    }
    if (actions.layout.strengths.has(name)) return input.strength(name as never);
    return Number(input.pressed(name as never) || input.justPressed(name as never));
  };
  const unwatch = sampler.watch((event) => {
    events.push({ step: app.stepIndex, event });
    if (events.length > most) events.shift();
  });
  const unsubscribe = app.onAfterStep(() => {
    last = app.stepIndex - 1;
    ring.forEach((values, i) => {
      values[last % steps] = valueOf(names[i] as string);
    });
  });

  const report = (): ActionReport[] =>
    names.map((action, i) => ({
      action,
      value: valueOf(action),
      by: sampler.triggers(action, player),
      timeline: Array.from({ length: steps }, (_, n) => {
        const step = last - steps + 1 + n;
        return step < 0 ? 0 : (ring[i]?.[step % steps] as number);
      }),
    }));
  const BARS = "·▁▂▃▄▅▆▇█";
  return {
    events,
    get actions() {
      return report();
    },
    text() {
      const width = Math.max(...names.map((name) => name.length));
      const lines = report().map(({ action, value, by, timeline }) => {
        const bars = timeline.map((v) => BARS[Math.ceil(Math.min(1, Math.abs(v)) * 8)]).join("");
        return `${action.padEnd(width)} ${value.toFixed(2).padStart(5)} ${bars} ${by.join(", ")}`;
      });
      return [
        ...lines,
        ...events.slice(-8).map((e) => `${e.step} ${JSON.stringify(e.event)}`),
      ].join("\n");
    },
    stop() {
      unwatch();
      unsubscribe();
    },
  };
}
