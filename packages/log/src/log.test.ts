import { afterEach, beforeEach, describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";
import { defineComponent, f32 } from "@takten/ecs";
import { createApp, type App } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";

import {
  batchSink,
  configureLogging,
  consoleSink,
  gameLogger,
  jsonLinesFormatter,
  logger,
  logPlugin,
  logStepsFrom,
  once,
  realtimeSink,
  ringSink,
  setLogLevel,
  type LogBatch,
  type LogRecord,
  type RingSink,
} from "./index";

let recent: RingSink;
beforeEach(() => {
  recent = ringSink();
  configureLogging({ level: "debug", sinks: [recent] });
});
afterEach(() => configureLogging({ level: "warning" }));

const text = (r: LogRecord) => r.message.join("");
const texts = () => recent.records().map(text);

describe("levels", () => {
  test("one category can be turned up and back while running, for loggers that already exist", () => {
    configureLogging({ level: "warning", sinks: [recent] });
    const audio = logger("audio");
    const assets = logger("assets");
    audio.debug("before");
    setLogLevel("engine.audio", "debug");
    audio.debug("audible");
    audio.getChild("mixer").debug("child");
    assets.debug("other category");
    setLogLevel("engine.audio", undefined);
    audio.debug("after");
    audio.warn("warning");
    expect(texts()).toEqual(["audible", "child", "warning"]);
  });
});

describe("simulation", () => {
  const Pos = defineComponent("LogTestPos", { x: f32(0) });

  /** Moves one entity by its random number and logs every step. */
  function movingApp(): App {
    const log = gameLogger("test", "motion");
    const app = buildTestApp(
      createApp({ seed: 3, rollback: true })
        .use(logPlugin)
        .use({
          name: "motion",
          build(b) {
            b.component(Pos).system("update", "move", ({ world }) => {
              return () => {
                const x = world.rng.nextFloat();
                log.debug("moved by {x}", { x });
                for (const e of entities)
                  world.setField(e, Pos, "x", world.getField(e, Pos, "x") + x);
              };
            });
          },
        }),
    );
    const entities = [app.world.spawn()];
    for (const e of entities) app.world.add(e, Pos);
    return app;
  }
  const steps = () => recent.records().map((r) => r.properties["step"]);

  test("a step that runs again after a restore is silent, new ones are not", () => {
    const app = movingApp();
    app.stepN(2);
    const snapshot = app.world.snapshot();
    app.stepN(2);
    app.world.restore(snapshot);
    app.stepN(3);
    expect(steps()).toEqual([0, 1, 2, 3, 4]);
    logger("test").info("outside a step");
    expect(steps().at(-1)).toBeUndefined();
  });

  test("the caller says from where on steps are new when the index cannot tell", () => {
    const app = movingApp();
    const start = app.world.snapshot();
    app.stepN(2);
    app.world.restore(start);
    logStepsFrom(app, 0);
    app.step();
    const next = movingApp();
    logStepsFrom(next, 2);
    next.stepN(3);
    expect(steps()).toEqual([0, 1, 0, 2]);
  });

  test("after a step that throws, records are no longer silent or tied to that step", () => {
    const log = logger("test");
    let broken = false;
    const app = buildTestApp(
      createApp({ rollback: true })
        .use(logPlugin)
        .system("update", "fragile", () => () => {
          if (broken) throw new Error("broken");
        }),
    );
    const start = app.world.snapshot();
    app.step();
    app.world.restore(start);
    broken = true;
    expect(() => app.step()).toThrow("broken");
    log.error("crashed");
    expect(recent.records().map((r) => [text(r), r.properties])).toEqual([["crashed", {}]]);
  });

  test("the state hash does not depend on logging", () => {
    const run = () => {
      const app = movingApp();
      app.stepN(20);
      return app.world.stateHash();
    };
    const logged = run();
    expect(recent.records().length).toBe(20);
    configureLogging({ level: null, sinks: [recent] });
    expect(run()).toBe(logged);
    expect(recent.records().length).toBe(20);
  });
});

describe("what sinks receive", () => {
  test("private fields are gone from properties, messages, nested objects and errors", () => {
    configureLogging({ level: "debug", sinks: [recent], redact: [/^address$/] });
    const cause = Object.assign(new Error("offline"), { accessToken: "s3cret" });
    const error = new Error("login failed", { cause: new AggregateError([cause], "all failed") });
    const user = { name: "Ann", email: "s3cret", devices: [{ session_key: "s3cret" }] };
    logger("net").error("{user.email} {user} {address}", { user, address: "s3cret", error });
    const [record] = recent.records();
    const sent = jsonLinesFormatter(record as LogRecord);
    expect(sent).not.toContain("s3cret");
    for (const kept of ["Ann", "all failed", "offline"]) expect(sent).toContain(kept);
    const copy = record?.properties["error"] as Error;
    expect(copy).toBeInstanceOf(Error);
    expect([copy.message, copy.stack]).toEqual([error.message, error.stack]);
    expect((copy.cause as AggregateError).errors[0].stack).toBe(cause.stack);
  });

  test("a failing sink is reported to the others without the private parts of the record", () => {
    const failing = () => {
      throw new Error("disk full");
    };
    configureLogging({ sinks: [failing, recent] });
    logger("net").warn("mail to {email}", { email: "s3cret" });
    const sent = recent.records().map(jsonLinesFormatter).join("");
    expect(sent).toContain("disk full");
    expect(sent).not.toContain("s3cret");
  });

  test("a record keeps the values from when it was written and leaves the originals alone", () => {
    const pooled = { hp: 3 };
    const ids = [1, 2].values();
    logger("test").info("hit", { pooled, ids });
    pooled.hp = 0;
    expect(recent.records()[0]?.properties["pooled"]).toEqual({ hp: 3 });
    expect([...ids]).toEqual([1, 2]);
  });

  test("repeated messages are limited per text and then counted", () => {
    const start = Date.now();
    setSystemTime(start);
    try {
      configureLogging({ level: "debug", sinks: [recent], repeatsPerSecond: 2 });
      const log = logger("test");
      for (let i = 0; i < 5; i++) log.warn("missing {name}", { name: "a" });
      log.warn("missing {name}", { name: "b" });
      expect(texts()).toEqual(["missing a", "missing a", "missing b"]);
      setSystemTime(start + 1000);
      log.warn("missing {name}", { name: "a" });
      expect(texts().slice(3)).toEqual(["(3 more times) missing a", "missing a"]);
    } finally {
      setSystemTime();
    }
  });

  test("once() is true one time per category and key", () => {
    const keys = [logger("a"), logger("a"), logger("b")].map((log) => once(log, "no-webp"));
    expect(keys).toEqual([true, false, true]);
  });
});

describe("sinks", () => {
  test("the ring keeps the newest records and tells subscribers", () => {
    const ring = ringSink(2);
    configureLogging({ sinks: [ring] });
    const heard: string[] = [];
    const stop = ring.subscribe((r) => heard.push(text(r)));
    for (const name of ["one", "two", "three"]) logger("test").warn(name);
    stop();
    logger("test").warn("four");
    expect(ring.records().map(text)).toEqual(["three", "four"]);
    expect(heard).toEqual(["one", "two", "three"]);
  });

  test("the batch sink keeps what could not be sent, up to its capacity, and counts the rest", async () => {
    let online = false;
    const sent: LogBatch[] = [];
    const batches = batchSink(
      async (batch) => {
        if (!online) throw new Error("offline");
        sent.push(batch);
      },
      { capacity: 3, batchSize: 2, intervalMs: 60_000 },
    );
    configureLogging({ sinks: [batches] });
    for (let i = 0; i < 5; i++) logger("test").warn(`w${i}`);
    await Bun.sleep(0);
    online = true;
    batches.flush();
    await Bun.sleep(0);
    batches.flush();
    await Bun.sleep(0);
    expect(sent.map((b) => [b.records.map(text), b.dropped])).toEqual([
      [["w2", "w3"], 2],
      [["w4"], 0],
    ]);
  });

  test("the realtime sink sends what is worth it after being offline, and never values it was not told to", async () => {
    let online = false;
    const lines: string[] = [];
    const manager = {
      warn: (line: string) => void lines.push(`W ${line}`),
      error: (line: string) => void lines.push(`E ${line}`),
    };
    const sink = realtimeSink(manager, {
      fields: ["step", "path", "error"],
      allowText: ({ category }) => category[1] === "assets",
      isOnline: () => online,
      capacity: 100,
      batchSize: 50,
      intervalMs: 60_000,
    });
    configureLogging({ level: "debug", sinks: [sink], repeatsPerSecond: 1e6 });
    configureLogging({ level: "debug", sinks: [sink], repeatsPerSecond: 1e6 });
    const codes = ["0a3fBz1w3Qp9Kd2cR7nT5xVy0b4LmE6s", "482913", "qwertyuiop"];
    const login = logger("login");
    for (let i = 0; i < 994; i++) logger("assets").warn("{path} is missing", { path: `${i}.png` });
    login.info("not worth it");
    for (const code of codes) {
      login.warn("the code {code} was refused", { code, step: 7 });
      // Built by hand, so nobody can tell the code from the text.
      login.error(`login failed for ${code}`, { error: new TypeError(`bad code ${code}`) });
    }
    await Bun.sleep(0);
    expect(lines).toEqual([]);

    online = true;
    sink.flush();
    await Bun.sleep(0);
    sink.flush();
    await Bun.sleep(0);
    expect(lines).toHaveLength(101);
    expect(lines[0]).toBe("W 900 records were dropped");
    expect(lines[1]).toBe("W engine.assets {path} is missing path=900.png");
    expect(lines.slice(-2)).toEqual(["W engine.login step=7", "E engine.login error=TypeError"]);
    for (const code of codes) expect(lines.join("\n")).not.toContain(code);
  });

  test("the console shows the text, the properties missing from it, and errors with their causes", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      configureLogging({ sinks: [consoleSink()] });
      const cause = new Error("offline");
      const error = new Error("404", { cause });
      logger("assets").warn("{path} is missing", { path: "a.png", tries: 2, error });
      const [line, rest, shown] = warn.mock.calls[0] ?? [];
      expect(line).toEndWith("[WRN] engine·assets: a.png is missing");
      expect(rest).toEqual({ tries: 2 });
      // Where the errors were created, not where the logger copied them.
      expect(shown).toContain(error.stack);
      expect(shown).toContain(cause.stack);
    } finally {
      warn.mockRestore();
    }
  });

  test("the console safely formats cyclic non-Error causes, bigint causes, and array rawMessage records", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const sink = consoleSink();
      configureLogging({ sinks: [sink] });

      const cyclic: Record<string, unknown> = { label: "loop" };
      cyclic.self = cyclic;
      const errWithCyclic = new Error("boom", { cause: cyclic });
      logger("assets").warn("failed", { error: errWithCyclic });

      const firstCall = warn.mock.calls[0] ?? [];
      const errText = String(firstCall.at(-1));
      expect(errText).toContain("Caused by:");
      expect(errText).toContain("[Circular]");

      // Direct sink call with bigint cause and readonly string[] rawMessage (template literal record).
      const errWithBigInt = new Error("big", { cause: { id: 42n } });
      sink({
        category: ["engine", "test"],
        level: "warning",
        timestamp: Date.now(),
        message: ["hello ", "world"],
        rawMessage: Object.assign(["hello ", "{foo}"], {
          raw: ["hello ", "{foo}"],
        }) as TemplateStringsArray,
        properties: { foo: 123, error: errWithBigInt },
      });
      const secondCall = warn.mock.calls[1] ?? [];
      expect(secondCall[1]).toEqual({ foo: 123 });
      expect(String(secondCall[2])).toContain("42n");
    } finally {
      warn.mockRestore();
    }
  });
});

test("a WeChat build that never configures logging starts on a bare host and prints warnings", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engine-log-"));
  try {
    await Bun.write(
      join(dir, "takten.json"),
      JSON.stringify({ name: "bare", entry: "src/main.ts" }),
    );
    await Bun.write(
      join(dir, "src/authoring.ts"),
      `import { ComponentRegistry } from "@takten/scene";
       export const registry = new ComponentRegistry();`,
    );
    await Bun.write(join(dir, "scenes/main.scene"), `{"entities":{}}`);
    await Bun.write(
      join(dir, "src/main.ts"),
      `import { logger } from "@takten/log";
       import { Effect } from "effect";
       const log = logger("audio");
       log.info("not shown");
       log.warn("no sound: {reason}", { reason: "muted" });
       log.error(new Error("broken"));
       export const inputs = [];
       export const configure = () => Effect.never;`,
    );
    const cli = join(import.meta.dir, "../../tools/cli/src/main.ts");
    const build = Bun.spawnSync([process.execPath, cli, "build", dir, "--target", "wechat"]);
    if (build.exitCode !== 0) throw new Error(build.stderr.toString());
    const code = await Bun.file(join(dir, "dist/wechat/game.js")).text();

    const runtime = await Bun.file(join(dir, "dist/wechat/subpackages/runtime/game.js")).text();
    const printed: unknown[][] = [];
    const print = (...args: unknown[]) => void printed.push(args);
    const wx = {
      loadSubpackage({ name, success }: { name: string; success(): void }) {
        expect(name).toBe("runtime");
        runInContext(runtime, host);
        success();
      },
    };
    const host = createContext(
      {
        console: { debug: print, info: print, warn: print, error: print },
        wx: new Proxy(wx, {
          get: (api, key) => Reflect.get(api, key) ?? (() => ({ now: () => 0 })),
        }),
      },
      { codeGeneration: { strings: false, wasm: false } },
    );
    runInContext("delete globalThis.WeakRef; delete globalThis.TextEncoder;", host);
    expect(runInContext("typeof WeakRef + typeof TextEncoder", host)).toBe("undefinedundefined");
    runInContext(code, host);
    expect(printed.map(([line]) => String(line).replace(/^\S+ /, ""))).toEqual([
      "[WRN] engine·audio: no sound: muted",
      "[ERR] engine·audio: broken",
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 60_000);
