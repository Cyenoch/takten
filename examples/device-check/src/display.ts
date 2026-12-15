import type { Plugin } from "@takten/core";
import type { PlatformApi } from "@takten/platform";
import { Context, Effect, FiberSet, Layer } from "effect";

/** Milliseconds. */
export interface FrameTimes {
  /** From one frame to the next. */
  readonly between: number[];
  /** What the game itself took of each. */
  readonly game: number[];
}

/** The frames of the display, for checks that go on over several. */
export interface DisplayApi {
  /** Resolves right after the next frame was drawn, while the canvas still has it. */
  drawn(): Promise<void>;
  /** The frames of that many seconds. */
  record(seconds: number): Promise<FrameTimes>;
  /** Runs an Effect within the App's scope as a Promise. */
  run<A, E>(effect: Effect.Effect<A, E>): Promise<A>;
}

export class Display extends Context.Service<Display, DisplayApi>()("@check/Display") {}

const AFTER_DRAWING = 2000;

export const displayPlugin = ({ clock }: Pick<PlatformApi, "clock">): Plugin => ({
  name: "check.display",
  build(b) {
    let waiting: (() => void)[] = [];
    const listeners = new Set<(between: number, game: number) => void>();
    let last = clock.now();
    b.frame(
      "check.display",
      (app) => {
        app.setProfiler(() => clock.now());
        return () => {
          const now = clock.now();
          // The time the game took is that of the frame before: this one has not ended.
          for (const listener of listeners) listener(now - last, app.lastFrameMs);
          last = now;
          const ready = waiting;
          waiting = [];
          for (const resolve of ready) resolve();
        };
      },
      AFTER_DRAWING,
    );
    b.provide(Display, {
      backend: "check",
      capabilities: { deterministic: false, rollback: false, presentationOnly: true },
      layer: Layer.effect(
        Display,
        Effect.gen(function* () {
          const runPromise = yield* FiberSet.makeRuntimePromise();
          const drawn = () => new Promise<void>((resolve) => waiting.push(resolve));
          return {
            drawn,
            async record(seconds) {
              const times: FrameTimes = { between: [], game: [] };
              const listener = (between: number, game: number) => {
                times.between.push(between);
                times.game.push(game);
              };
              listeners.add(listener);
              const end = clock.now() + seconds * 1000;
              while (clock.now() < end) await drawn();
              listeners.delete(listener);
              return times;
            },
            run: (effect) => runPromise(effect),
          };
        }),
      ),
    });
  },
});
