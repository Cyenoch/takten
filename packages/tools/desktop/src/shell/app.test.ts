import { afterEach, expect, test } from "bun:test";
import { configureLogging } from "@takten/log";
import { Deferred, Effect } from "effect";

import { startApp } from "./app";
import { Native } from "./native";
import { fakeNative } from "./testing/fakeNative";

afterEach(() => configureLogging({ level: "warning" }));

const until = async (done: () => boolean) => {
  const end = Date.now() + 15_000;
  while (!done() && Date.now() < end) await Bun.sleep(1);
  expect(done()).toBe(true);
};

test("the program ends only after everything it opened is released, however often it is asked to", async () => {
  const { native, exitCodes } = fakeNative();
  const released = Deferred.makeUnsafe<void>();
  let opened = false;
  startApp(
    native,
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Deferred.await(released));
      opened = true;
      yield* Effect.never;
    }),
  );
  await until(() => opened);
  native.quit(0);
  native.quit(0);
  await Bun.sleep(20);
  expect(exitCodes).toEqual([]);
  Deferred.doneUnsafe(released, Effect.void);
  await until(() => exitCodes.length > 0);
  expect(exitCodes).toEqual([0]);
});

test("a program that fails ends the process with exit code 1", async () => {
  const { native, exitCodes } = fakeNative();
  startApp(native, Effect.fail("no window"));
  await until(() => exitCodes.length > 0);
  expect(exitCodes).toEqual([1]);
});

test("an app-initiated quit runs cleanup and preserves a nonzero exit code", async () => {
  const { native, exitCodes } = fakeNative();
  const released = Deferred.makeUnsafe<void>();
  let requested = false;
  startApp(
    native,
    Effect.gen(function* () {
      const appNative = yield* Native;
      yield* Effect.addFinalizer(() => Deferred.await(released));
      appNative.quit(17);
      // A second quit while releasing (whether from app or OS) must not overwrite the exit code.
      appNative.quit(0);
      native.quit(0);
      requested = true;
      yield* Effect.never;
    }),
  );
  await until(() => requested);
  await Bun.sleep(20);
  expect(exitCodes).toEqual([]);
  Deferred.doneUnsafe(released, Effect.void);
  await until(() => exitCodes.length > 0);
  expect(exitCodes).toEqual([17]);
});
