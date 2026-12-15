import { afterEach, beforeEach, expect, test } from "bun:test";
import { configureLogging, ringSink, type RingSink } from "@takten/log";
import { Deferred, Duration, Effect, Queue, Redacted } from "effect";

import { startService } from "./service";

let records: RingSink;
beforeEach(() => {
  records = ringSink();
  configureLogging({ level: "info", sinks: [records] });
});
afterEach(() => configureLogging({ level: "warning" }));

const start = (behaviour: string, within?: Duration.Duration) =>
  startService(
    [process.execPath, "--no-install", `${import.meta.dir}/testing/service.ts`, behaviour],
    { cwd: import.meta.dir, ...(within && { within }) },
  );

const lives = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const ended = (pid: number) =>
  Effect.gen(function* () {
    while (lives(pid)) yield* Effect.sleep("10 millis");
  }).pipe(Effect.timeout("5 seconds"));

test("a service answers, and ends with its scope together with what it started", async () => {
  const helper = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* start("works");
      expect(service.session.origin).toBe("http://localhost:4310");
      expect(Redacted.value(service.session.token)).toBe("token-0123456789abcdef");
      const report = yield* Queue.take(service.reports);
      service.send({ _tag: "Save", requestId: 1 });
      expect(yield* Queue.take(service.reports)).toEqual({
        _tag: "Saved",
        requestId: 1,
        complete: true,
      });
      return report._tag === "Action" && report.action._tag === "SetTitle"
        ? Number(report.action.title)
        : Number.NaN;
    }).pipe(Effect.scoped),
  );
  expect(helper).toBeGreaterThan(0);
  await Effect.runPromise(ended(helper));
});

test("a service that ignores its closed channel is killed", async () => {
  const pid = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* start("stays");
      const report = yield* Queue.take(service.reports);
      const pid =
        report._tag === "Action" && report.action._tag === "SetTitle"
          ? Number(report.action.title)
          : Number.NaN;
      expect(pid).toBeGreaterThan(0);
      expect(lives(pid)).toBe(true);
      return pid;
    }).pipe(Effect.scoped),
  );
  expect(lives(pid)).toBe(false);
});

test("messages that are not in the protocol are refused and logged without the token", async () => {
  const reports = await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* start("rambles");
      expect(service.session.origin).toBe("http://localhost:4310");
      return yield* Queue.take(service.reports);
    }).pipe(Effect.scoped),
  );
  expect(reports).toEqual({ _tag: "Unsaved", unsaved: true });
  const warnings = records.records().filter(({ level }) => level === "warning");
  expect(warnings).toHaveLength(6);
  expect(JSON.stringify(warnings)).not.toContain("token-0123456789abcdef");
  const protocolRefusals = warnings
    .map(({ message }) => message.join(""))
    .filter((text) => text.includes("refused a message of the editor service"));
  expect(protocolRefusals).toHaveLength(5);
  expect(
    protocolRefusals.every(
      (text) => text === "refused a message of the editor service: invalid protocol message",
    ),
  ).toBe(true);
});

test("the shell knows at once that a service lost its session", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const service = yield* start("loses");
      const stopped = yield* Deferred.make<void>();
      service.onStopped(() => Deferred.doneUnsafe(stopped, Effect.void));
      yield* Deferred.await(stopped);
    }).pipe(Effect.scoped, Effect.timeout("10 seconds")),
  );
});

test("a service that ends or says nothing is an error that says so", async () => {
  const failed = await Effect.runPromise(Effect.flip(Effect.scoped(start("fails"))));
  expect(failed.message).toContain("did not start");
  const silent = await Effect.runPromise(
    Effect.flip(Effect.scoped(start("hangs", Duration.millis(500)))),
  );
  expect(silent.message).toContain("gave no address in 500ms");
});
