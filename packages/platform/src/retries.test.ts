import { expect, test } from "bun:test";
import { runTest } from "@takten/core/testing";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { downloadError, statusError } from "./downloadError";
import { PlatformError } from "./errors";
import { Headless, headlessPlatform } from "./headless";
import { retryDownload } from "./retries";

const pass = (seconds: number) =>
  Effect.gen(function* () {
    for (let i = 0; i < seconds; i++) {
      yield* TestClock.adjust(Duration.seconds(1));
      yield* Effect.yieldNow;
    }
  });

const setup = (initialError: Error = downloadError("network", "no answer")) =>
  Effect.gen(function* () {
    const platform = yield* Headless;
    const file = { error: initialError as Error | undefined, attempts: 0, result: "" };
    const attempt = Effect.suspend(() => {
      file.attempts++;
      return file.error ? Effect.fail(file.error) : Effect.succeed("loaded");
    });
    const fiber = yield* retryDownload(attempt, { signals: platform }).pipe(
      Effect.tap((value) =>
        Effect.sync(() => {
          file.result = value;
        }),
      ),
      Effect.catch((reason: Error) =>
        Effect.sync(() => {
          file.result = reason.message;
        }),
      ),
      Effect.forkChild,
    );
    yield* Effect.yieldNow;
    return { platform, file, fiber };
  });

test("a lost network is tried again with growing pauses, and after a minute no more", () =>
  runTest(
    Effect.gen(function* () {
      const { file } = yield* setup();
      const attempts: number[] = [];
      for (let second = 0; second < 90; second++) {
        const before = file.attempts;
        yield* pass(1);
        if (file.attempts > before) attempts.push(second + 1);
        if (second === 58) expect(file.result).toBe("");
      }
      expect(attempts).toEqual([1, 3, 7, 15, 30, 60]);
      expect(file.result).toBe("no answer");
    }),
    headlessPlatform(),
  ));

test("when the device is online again the next attempt starts at once, with another minute ahead", () =>
  runTest(
    Effect.gen(function* () {
      const { file, platform } = yield* setup();
      yield* pass(31);
      expect(file.attempts).toBe(6);
      platform.goOnline();
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      expect(file.attempts).toBe(7);
      yield* pass(59);
      expect(file.result).toBe("");
      file.error = undefined;
      platform.goOnline();
      yield* pass(1);
      expect(file.result).toBe("loaded");
    }),
    headlessPlatform(),
  ));

test("nothing is tried in the background, and everything as soon as the player is back", () =>
  runTest(
    Effect.gen(function* () {
      const { file, platform } = yield* setup();
      platform.hide();
      yield* pass(300);
      platform.goOnline();
      yield* pass(1);
      expect(file.attempts).toBe(1);
      file.error = undefined;
      platform.show();
      yield* pass(1);
      expect(file.result).toBe("loaded");
    }),
    headlessPlatform(),
  ));

test.each([
  [new PlatformError({ detail: "expected a number" }), false],
  [statusError("GET a.json", 404), false],
  [statusError("GET a.json", 403), false],
  [downloadError("storage", "full"), false],
  [statusError("GET a.json", 429), true],
  [statusError("GET a.json", 503), true],
  [new PlatformError({ detail: "wrapped", cause: statusError("GET a.json", 500) }), true],
])("%s is tried again: %p", (error, again) =>
  runTest(
    Effect.gen(function* () {
      const { file } = yield* setup(error);
      yield* pass(5);
      expect(file.attempts > 1).toBe(again);
      expect(file.result).toBe(again ? "" : error.message);
    }),
    headlessPlatform(),
  ),
);

test("an interrupted load makes no further attempt", () =>
  runTest(
    Effect.gen(function* () {
      const { file, fiber } = yield* setup();
      yield* pass(1);
      yield* Fiber.interrupt(fiber);
      yield* pass(100);
      expect(file.attempts).toBe(2);
      expect(file.result).toBe("");
    }),
    headlessPlatform(),
  ));
