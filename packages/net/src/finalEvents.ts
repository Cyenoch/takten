import type { EventDef } from "@takten/ecs";
import { ROLLBACK_WINDOW, type App } from "@takten/core";

import { Net } from "./plugin";

export type FinalEventHandler<T> = (ev: Readonly<T>, step: number) => void;

interface Waiting {
  readonly step: number;
  readonly owner: object;
  readonly show: () => void;
}

/** Holds events back until no correction can take them away. */
export class FinalEvents {
  /** Where the final steps of the session end. Without a session no step ever runs again. */
  private finalStep: (() => number) | undefined;
  /** In the order of the steps. */
  private waiting: Waiting[] = [];
  /** The steps before this one were shown in this session. */
  private shownUntil = 0;

  constructor(private readonly app: App) {}

  begin(finalStep: () => number): void {
    this.finalStep = finalStep;
    this.waiting = [];
    this.shownUntil = 0;
  }

  /** What this machine has computed is now all there is. */
  end(): void {
    this.finalStep = undefined;
  }

  /** The World continues from a state of the host: what led to the old one is void. */
  clear(): void {
    this.waiting = [];
  }

  listen<T extends object>(def: EventDef<string, T>, fn: FinalEventHandler<T>): () => void {
    const owner = {};
    const off = this.app.onStepEvent(def, (pooled) => {
      const step = this.app.stepIndex;
      // A repair after a desync can run steps again that were final already.
      if (this.finalStep && step < this.shownUntil) return;
      const ev = { ...pooled };
      this.waiting.push({ step, owner, show: () => fn(ev, step) });
    });
    return () => {
      off();
      this.waiting = this.waiting.filter((w) => w.owner !== owner);
    };
  }

  /** What the step emitted when it ran before no longer happened. */
  beforeStep(): void {
    const step = this.app.stepIndex;
    while ((this.waiting.at(-1)?.step ?? -1) >= step) this.waiting.pop();
    // Without frames (a headless run) nobody takes the events.
    const isOld = (w: Waiting | undefined) => w !== undefined && w.step <= step - ROLLBACK_WINDOW;
    if (!this.finalStep && isOld(this.waiting[0])) {
      this.waiting = this.waiting.filter((w) => !isOld(w));
    }
  }

  deliver(): void {
    const end = Math.min(this.finalStep?.() ?? Infinity, this.app.stepIndex);
    this.shownUntil = Math.max(this.shownUntil, end);
    while ((this.waiting[0]?.step ?? Infinity) < end) this.waiting.shift()?.show();
  }
}

/**
 * Calls `fn` for each `def` event once its step is final: it happened on every machine, and no correction takes it back.
 * For what would be embarrassing to show by mistake, like the winner of a match. It comes about one round trip late, so
 * everything else uses `app.onceEvent`. Without a session every step is final at once.
 *
 * `ev` is a shallow copy that `fn` may keep. Calls come in the order of the steps, before the frame callbacks. A machine
 * that joins or comes back hears nothing of what happened before the state it got.
 */
export function onFinalEvent<T extends object>(
  app: App,
  def: EventDef<string, T>,
  fn: FinalEventHandler<T>,
): () => void {
  return app.get(Net).finalEvents.listen(def, fn);
}
