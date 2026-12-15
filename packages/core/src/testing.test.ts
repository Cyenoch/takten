import { expect, test } from "bun:test";
import { Context, Effect, Layer, Ref, Schedule } from "effect";
import { TestClock } from "effect/testing";

import { runTest } from "./testing";

class Saves extends Context.Service<Saves, { readonly count: Effect.Effect<number> }>()(
  "@takten/core/testing.test/Saves",
) {
  /** Saves every minute in the background. */
  static readonly layer = Layer.effect(
    Saves,
    Effect.gen(function* () {
      const saved = yield* Ref.make(0);
      const save = Ref.update(saved, (n) => n + 1);
      yield* Effect.forkScoped(Effect.repeat(Effect.delay(save, "1 minute"), Schedule.forever));
      return Saves.of({ count: Ref.get(saved) });
    }),
  );
}

test("time only passes when the test says so, for the effect and for what its services do in the background", async () => {
  const counts = await runTest(
    Effect.gen(function* () {
      const saves = yield* Saves;
      const before = yield* saves.count;
      yield* TestClock.adjust("3 minutes");
      return [before, yield* saves.count];
    }),
    Saves.layer,
  );
  expect(counts).toEqual([0, 3]);
});

test("the scope of the effect and its services are closed, also when it fails", async () => {
  const closed: string[] = [];
  const closes = (name: string) =>
    Effect.addFinalizer(() => Effect.sync(() => void closed.push(name)));
  const failing = Effect.andThen(closes("effect"), Effect.fail(new Error("no space left")));
  const run = runTest(failing, Layer.effectDiscard(closes("service")));
  await expect(run).rejects.toThrow("no space left");
  expect(closed).toEqual(["effect", "service"]);
});
