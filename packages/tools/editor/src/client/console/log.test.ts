import { AssetLoadError } from "@takten/assets";
import { configureLogging, gameLogger, logger } from "@takten/log";
import { afterEach, expect, test } from "bun:test";

import { canJumpToStep, ConsoleLog, messageOf, pruneExpanded, rawMessageOf, textOf } from "./log";

afterEach(() => configureLogging({ level: "warning" }));

test("a play log step is clickable only in the same run while it has not been replaced", () => {
  const consoleLog = new ConsoleLog();
  consoleLog.configure();
  consoleLog.playing = true;
  const log = gameLogger("test");

  log.info("early", { step: 10 });
  log.info("before rewind", { step: 40 });
  log.info("at rewind", { step: 50 });
  log.info("after rewind", { step: 80 });
  consoleLog.flush();

  const range = { first: 0, end: 100 };
  const initial = consoleLog.state.state.entries;
  expect(initial.map((e) => canJumpToStep(e, range))).toEqual([11, 41, 51, 81]);
  // Stopped: nothing is clickable.
  expect(initial.map((e) => canJumpToStep(e, null))).toEqual([null, null, null, null]);
  // Outside the recording range (e.g. joined late at step 20).
  expect(initial.map((e) => canJumpToStep(e, { first: 20, end: 100 }))).toEqual([null, 41, 51, 81]);

  // Rewind to step 50 and continue: steps >= 50 from the old branch are invalidated forever.
  consoleLog.rewinds(50);
  const afterRewind = consoleLog.state.state.entries;
  // Even after the new recording grows past step 80 again, old step 50 and 80 stay unclickable.
  expect(afterRewind.map((e) => canJumpToStep(e, { first: 0, end: 120 }))).toEqual([
    11,
    41,
    null,
    null,
  ]);

  // A new entry logged at step 50 in the new branch is distinct and clickable.
  log.info("after rewind", { step: 80 });
  consoleLog.flush();
  const withNew = consoleLog.state.state.entries;
  expect(withNew).toHaveLength(5);
  expect(canJumpToStep(withNew[3]!, { first: 0, end: 120 })).toBeNull();
  expect(canJumpToStep(withNew[4]!, { first: 0, end: 120 })).toBe(81);

  // Starting a new run marks all entries of the previous run as past.
  consoleLog.restarts("play");
  const restarted = consoleLog.state.state.entries;
  expect(restarted.map((e) => canJumpToStep(e, { first: 0, end: 120 }))).toEqual([
    null,
    null,
    null,
    null,
    null,
  ]);
});

test("edit view logs with a step property cannot jump the running game", () => {
  const consoleLog = new ConsoleLog();
  consoleLog.configure();
  consoleLog.playing = false;
  const log = gameLogger("test");
  log.info("from edit", { step: 5 });
  consoleLog.flush();

  const [entry] = consoleLog.state.state.entries;
  expect(entry?.place).toBe("edit");
  expect(canJumpToStep(entry!, { first: 0, end: 100 })).toBeNull();
});

test("the step that threw leads to the state before it", () => {
  const consoleLog = new ConsoleLog();
  consoleLog.configure();
  consoleLog.playing = true;
  gameLogger("test").error("broken", { step: 30 });
  consoleLog.flush();

  const [entry] = consoleLog.state.state.entries;
  expect(canJumpToStep(entry!, { first: 0, end: 30 })).toBe(30);
});

test("burst logs are batched into one update after the wait window", async () => {
  const consoleLog = new ConsoleLog();
  consoleLog.configure();
  const log = gameLogger("burst");
  let notifications = 0;
  const stop = consoleLog.state.subscribe(() => {
    notifications++;
  });
  for (let i = 0; i < 20; i++) {
    log.info("entry {n}", { n: i });
  }
  // Buffered before the batch window elapses.
  expect(notifications).toBe(0);
  await Bun.sleep(150);
  stop();
  expect(notifications).toBe(1);
  expect(consoleLog.state.state.entries).toHaveLength(20);
});

test("steady per-frame logging flushes without starving and stays bounded to capacity", async () => {
  const consoleLog = new ConsoleLog();
  consoleLog.configure();
  const log = gameLogger("steady");
  let notifications = 0;
  const stop = consoleLog.state.subscribe(() => {
    notifications++;
  });

  // Log every 20ms (< 100ms batch window) for 260ms: must still flush during steady logging.
  for (let i = 0; i < 13; i++) {
    log.info("tick {n}", { n: i });
    await Bun.sleep(20);
  }
  const seenWhileLogging = consoleLog.state.state.entries.length;
  const noticesWhileLogging = notifications;
  await Bun.sleep(140);
  stop();

  expect(noticesWhileLogging).toBeGreaterThanOrEqual(2);
  expect(seenWhileLogging).toBeGreaterThan(0);
  expect(consoleLog.state.state.entries).toHaveLength(13);

  // Synchronous burst of 15,000 entries stays bounded to CAPACITY even before the first flush.
  consoleLog.clear();
  const origInfo = console.info;
  console.info = () => {};
  try {
    for (let i = 0; i < 15_000; i++) {
      log.info("flood {n}", { n: i });
    }
  } finally {
    console.info = origInfo;
  }
  expect(consoleLog.pendingCount).toBeLessThanOrEqual(10_000);
  consoleLog.flush();
  expect(consoleLog.state.state.entries).toHaveLength(10_000);
  expect(consoleLog.state.state.entries[0]?.record.properties["n"]).toBe(5_000);
  expect(consoleLog.state.state.entries.at(-1)?.record.properties["n"]).toBe(14_999);
});

test("expanded console ids are pruned as older entries age out", () => {
  const entries = [{ id: 10 }, { id: 11 }, { id: 12 }];
  const initial = new Set([10, 12]);
  // Nothing aged out -> same Set reference kept.
  expect(pruneExpanded(initial, entries)).toBe(initial);

  // Entry 10 aged out -> pruned while surviving id 12 remains expanded.
  const pruned = pruneExpanded(initial, [{ id: 11 }, { id: 12 }, { id: 13 }]);
  expect([...pruned]).toEqual([12]);
});

test("console message formatting renders AssetLoadError and falls back to error properties instead of literal undefined", () => {
  const consoleLog = new ConsoleLog();
  consoleLog.configure();
  const log = logger("assets");
  const error = new AssetLoadError({
    kind: "texture",
    path: "sprites/hero.png",
    failures: [
      {
        handle: 1,
        kind: "texture",
        path: "sprites/hero.png",
        reason: "404",
      },
    ],
  });

  // Standard LogTape template form used by assets registry.
  log.error("{error}", { error });
  // Direct Error argument form where LogTape leaves `message` as `[undefined]` for getter-based errors.
  log.error(error);
  consoleLog.flush();

  const entries = consoleLog.state.state.entries;
  expect(entries).toHaveLength(2);
  for (const entry of entries) {
    const raw = rawMessageOf(entry.record);
    const display = messageOf(entry.record);
    expect(raw).not.toBe("undefined");
    expect(raw).toContain('[assets] texture "sprites/hero.png" failed to load: 404');
    expect(display).not.toBe("undefined");
    expect(display).toContain("sprites/hero.png");
  }

  // Static-prefix template with `{error.message}` resolves prototype-getter error messages cleanly.
  consoleLog.clear();
  log.error("load failed: {error.message}", { error });
  consoleLog.flush();
  expect(rawMessageOf(consoleLog.state.state.entries[0]!.record)).toBe(
    'load failed: [assets] texture "sprites/hero.png" failed to load: 404',
  );
});

test("textOf handles circular references, throwing toJSON/proxies, primitives, and shared siblings safely", () => {
  const circular: { a: number; self?: unknown } = { a: 1 };
  circular.self = circular;
  expect(textOf(circular)).toBe('{"a":1,"self":"[Circular]"}');

  const shared = { k: 2 };
  expect(textOf({ first: shared, second: shared })).toBe('{"first":{"k":2},"second":{"k":2}}');

  const badToJson = {
    toJSON() {
      throw new Error("toJSON boom");
    },
    toString() {
      return "fallback-string";
    },
  };
  expect(textOf(badToJson)).toBe("fallback-string");

  const hostileProxy = new Proxy(
    {},
    {
      get() {
        throw new Error("proxy trap");
      },
    },
  );
  expect(textOf(hostileProxy)).toBe("[Unserializable]");
  expect(textOf(null)).toBe("null");
  expect(textOf(undefined)).toBe("undefined");
  expect(textOf(42n)).toBe("42n");
  expect(textOf(new Error("boom"))).toBe("Error: boom");
  expect(textOf("plain")).toBe("plain");
});

test("two distinct Schema.TaggedErrors logged from the same stack are not collapsed by repeats()", () => {
  const consoleLog = new ConsoleLog();
  consoleLog.configure();
  const log = logger("assets");
  const emit = (path: string, reason: string) => {
    const err = new AssetLoadError({
      kind: "texture",
      path,
      failures: [{ handle: 1, kind: "texture", path, reason }],
    });
    log.error(err);
  };

  for (const [path, reason] of [
    ["a.png", "404"],
    ["b.png", "500"],
    ["b.png", "500"],
  ] as const) {
    emit(path, reason);
  }
  consoleLog.flush();

  const entries = consoleLog.state.state.entries;
  expect(entries).toHaveLength(2);
  expect(entries[0]?.count).toBe(1);
  expect(rawMessageOf(entries[0]!.record)).toContain('"a.png"');
  expect(entries[1]?.count).toBe(2);
  expect(rawMessageOf(entries[1]!.record)).toContain('"b.png"');
});
