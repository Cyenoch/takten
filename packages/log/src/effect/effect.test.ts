import { afterEach, beforeEach, expect, test } from "bun:test";
import { runTest } from "@takten/core/testing";
import { Cause, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { configureLogging, ringSink, setLogLevel, type LogRecord, type RingSink } from "../index";
import { logLayer, traceRing } from "./index";

let recent: RingSink;
beforeEach(() => {
  recent = ringSink();
  configureLogging({ level: "warning", sinks: [recent] });
});
afterEach(() => configureLogging({ level: "warning" }));

const text = (record: LogRecord) => record.message.map(String).join("");
const only = (): LogRecord => {
  const [record, ...more] = recent.records();
  if (!record || more.length > 0) throw new Error(`${recent.records().length} records`);
  return record;
};

test("a record has the category, level, message, annotations and span of the effect that wrote it", async () => {
  const load = Effect.fn("Assets.load")(function* (path: string) {
    yield* Effect.annotateLogsScoped({ category: "assets" });
    yield* Effect.logWarning("{path} is missing").pipe(
      Effect.annotateLogs({ path, token: "s3cret" }),
    );
  });
  await runTest(load("egg.png"), logLayer);
  const { category, level, properties } = only();
  expect([category, level, text(only())]).toEqual([
    ["engine", "assets"],
    "warning",
    "egg.png is missing",
  ]);
  expect(properties).toEqual({ span: "Assets.load", path: "egg.png", token: "[redacted]" });
});

test("only the levels of @takten/log decide what is written", async () => {
  const debug = Effect.logDebug("decoded").pipe(Effect.annotateLogs({ category: "audio" }));
  await runTest(debug, logLayer);
  expect(recent.records()).toEqual([]);
  setLogLevel("engine.audio", "debug");
  await runTest(debug, logLayer);
  expect([only().level, text(only())]).toEqual(["debug", "decoded"]);
});

test("braces that name no annotation stay as they are, and values keep their fields", async () => {
  await runTest(
    Effect.logWarning('the answer was {"ok":false}', { code: 7, password: "s3cret" }),
    logLayer,
  );
  expect(text(only())).toStartWith('the answer was {"ok":false} ');
  expect(only().properties).toEqual({ value: { code: 7, password: "[redacted]" } });
});

test("a text is written exactly as it is, whatever braces it has", async () => {
  const path = "a.png";
  const written = [
    ["unexpected } here", "unexpected } here"],
    ["}} and }", "}} and }"],
    ["{ open", "{ open"],
    ["{{path}} }", "{a.png} }"],
    ["{path}}", "a.png}"],
    ["{gone} {}", "{gone} {}"],
  ] as const;
  for (const [message] of written) {
    await runTest(Effect.logWarning(message).pipe(Effect.annotateLogs({ path })), logLayer);
  }
  expect(recent.records().map(text)).toEqual(written.map(([, expected]) => expected));
  recent.clear();
  await runTest(Effect.logWarning("a } before", 7), logLayer);
  expect(text(only())).toBe("a } before 7");
});

test("annotations keep their names next to errors, values and spans", async () => {
  const failure = Cause.fail(new TypeError("offline"));
  await runTest(
    Effect.logError("failed", new RangeError("too big"), 7, failure).pipe(
      Effect.annotateLogs({ error: "keep-me", value: "me too", span: "wide", category: 3 }),
      Effect.withSpan("Assets.load"),
    ),
    logLayer,
  );
  expect(only().category).toEqual(["engine", "effect"]);
  expect(only().properties).toMatchObject({
    error: "keep-me",
    error2: { message: "too big" },
    error3: { message: "offline" },
    value: "me too",
    value2: 7,
    span: "wide",
    span2: "Assets.load",
    category: 3,
  });
});

test("the level of a category and of the one above it apply to a dotted category", async () => {
  const debug = Effect.logDebug("queued").pipe(Effect.annotateLogs({ category: "assets.loader" }));
  for (const category of ["engine.assets.loader", "engine.assets"]) {
    configureLogging({ level: "warning", sinks: [recent] });
    await runTest(debug, logLayer);
    expect(recent.records()).toEqual([]);
    setLogLevel(category, "debug");
    await runTest(debug, logLayer);
    expect(only().category).toEqual(["engine", "assets", "loader"]);
    recent.clear();
  }
});

test("every error of a cause arrives with its own fields", async () => {
  const offline = Object.assign(new TypeError("offline"), { path: "a.png" });
  const cause = Cause.combine(Cause.fail(offline), Cause.die(new RangeError("too big")));
  await runTest(Effect.logError("loading failed", cause), logLayer);
  expect([only().level, text(only())]).toEqual(["error", "loading failed"]);
  expect(only().properties).toMatchObject({
    error: { name: "TypeError", message: "offline", path: "a.png" },
    error2: { name: "RangeError", message: "too big" },
  });
});

test("the trace ring keeps the last spans that ended: how long they took and how they went", async () => {
  const ring = traceRing(3);
  const span = (name: string, effect: Effect.Effect<unknown, Error>) =>
    effect.pipe(Effect.withSpan(name, { attributes: { path: `${name}.png` } }), Effect.exit);
  await runTest(
    Effect.gen(function* () {
      yield* span("dropped", Effect.void);
      yield* span("broken", Effect.fail(new Error("404")));
      const slow = yield* Effect.forkChild(span("slow", Effect.sleep("2 seconds")));
      const stopped = yield* Effect.forkChild(span("stopped", Effect.never));
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(slow);
      yield* Fiber.interrupt(stopped);
    }),
    ring.layer,
  );
  expect(ring.records()).toEqual([
    { name: "broken", start: 0, ms: 0, outcome: "failed", attributes: { path: "broken.png" } },
    { name: "slow", start: 0, ms: 2000, outcome: "done", attributes: { path: "slow.png" } },
    {
      name: "stopped",
      start: 0,
      ms: 5000,
      outcome: "interrupted",
      attributes: { path: "stopped.png" },
    },
  ]);
});

test("the trace ring stays empty in production builds, because nothing in it is redacted", async () => {
  const before = process.env.NODE_ENV;
  process.env.NODE_ENV = "production";
  try {
    const ring = traceRing();
    await runTest(Effect.withSpan(Effect.void, "login"), ring.layer);
    expect(ring.records()).toEqual([]);
  } finally {
    process.env.NODE_ENV = before;
  }
});
