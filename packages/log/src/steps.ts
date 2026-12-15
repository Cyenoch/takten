import type { App, Plugin } from "@takten/core";

/** Per App, the first step whose records have not been written yet. */
const nextStep = new WeakMap<App, number>();

let running: number | undefined;
let muted = false;

/**
 * Adds the step index to every record written during a step, as the property `step`. A step that runs again
 * after the World was restored (rollback, seeking) is recognized by its index and stays silent.
 * Add it before other plugins, so that their step hooks are covered too.
 */
export const logPlugin: Plugin = {
  name: "log",
  build(b) {
    b.beforeStep("log.step", (app) => {
      app.onStepEnd(() => {
        // A step that threw did not advance the index, and logs again when it is retried.
        nextStep.set(app, Math.max(nextStep.get(app) ?? 0, app.stepIndex));
        running = undefined;
        muted = false;
      });
      return () => {
        // Kept, because the App's index moves on before the callbacks that follow a step.
        running = app.stepIndex;
        muted = running < (nextStep.get(app) ?? 0);
      };
    });
  },
};

/**
 * Steps of `app` before `step` stay silent, the others are written. Needed where the index alone cannot tell:
 * - a new App is fast-forwarded to where an old one was: `logStepsFrom(next, old.stepIndex)`
 * - play continues differently from an earlier step: `logStepsFrom(app, app.stepIndex)`
 * - an App only runs along for comparison: `logStepsFrom(reference, Infinity)`
 */
export function logStepsFrom(app: App, step: number): void {
  nextStep.set(app, step);
}

/** @internal */
export function isMuted(): boolean {
  return muted;
}

/** @internal The step being simulated, if any. */
export function currentStep(): number | undefined {
  return running;
}
