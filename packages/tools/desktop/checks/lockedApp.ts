// Plan check S4, part A. It runs inside Electrobun, with the shell's own code for windows, services and tokens.
import { Deferred, Effect, Fiber, Option, Redacted, Schema } from "effect";
import events from "electrobun/main/events";

import { startApp } from "../src/shell/app";
import { electrobun } from "../src/shell/electrobun";
import { Native, type NativeWindow, type WindowOptions } from "../src/shell/native";
import { startService } from "../src/shell/service";
import { serviceWindow } from "../src/shell/serviceWindow";
import { bundledWindow, handTokenOver, lockedWindow, rulesFor } from "../src/shell/windows";
import { servePage } from "./testPage";

const ROUNDS = 50;
const SERVICE = `${process.env.ENGINE_CHECKS}/testService.ts`;
const frame = { x: 40, y: 60, width: 360, height: 240 };

class LockedError extends Schema.TaggedError<LockedError>()("LockedError", {
  problem: Schema.String,
}) {
  override get message(): string {
    return this.problem;
  }
}

const tokens: string[] = [];
/** An error whose text has "token 1" for a token, so that equal ones can be told but none is in the log. */
const failure = (problem: string) =>
  new LockedError({
    problem: problem.replace(/token-[0-9a-f-]{36}/g, (token) => {
      if (!tokens.includes(token)) tokens.push(token);
      return `token ${tokens.indexOf(token) + 1}`;
    }),
  });
const expectThat = (text: string, holds: boolean, details: unknown = "") =>
  holds
    ? Effect.sync(() => console.log(`CHECK ${text}`))
    : Effect.fail(failure(`${text}: no\n${Bun.inspect(details)}`));

// What pages and services report.

interface Report {
  readonly page: string;
  readonly kind: string;
  readonly data: string;
  readonly origin: string;
}
const reports: Report[] = [];
const recorder = Bun.serve({
  hostname: "localhost",
  port: 0,
  fetch: async (request) => {
    reports.push(JSON.parse(await request.text()) as Report);
    return new Response();
  },
});
const url = `http://localhost:${recorder.port}/`;
const of = (page: string, kind: string) =>
  reports.filter((report) => report.page === page && report.kind === kind);

const until = Effect.fnUntraced(function* <A>(
  what: string,
  read: () => A | undefined,
  within = 8000,
) {
  const end = Date.now() + within;
  while (Date.now() < end) {
    const value = read();
    if (value !== undefined) return value;
    yield* Effect.sleep("2 millis");
  }
  return yield* failure(`waited ${within} ms for ${what}\n${Bun.inspect(reports.slice(-10))}`);
});
const reported = (page: string, kind: string, data?: string, within?: number) =>
  until(
    `${page} to report ${kind}`,
    () => of(page, kind).find((report) => data === undefined || report.data === data),
    within,
  );

// The shell's windows, with a record of the scripts it ran in them.

interface Shown {
  readonly native: NativeWindow;
  readonly scripts: string[];
  closed: boolean;
}
const windows: Shown[] = [];
let answer = Effect.succeed(false);
const recording = Native.of({
  ...electrobun,
  ask: () => Effect.suspend(() => answer),
  createWindow: (options: WindowOptions) => {
    const native = electrobun.createWindow(options);
    const shown: Shown = { native, scripts: [], closed: false };
    windows.push(shown);
    native.onClosed(() => (shown.closed = true));
    return {
      ...native,
      runScript: (script) => {
        shown.scripts.push(script);
        native.runScript(script);
      },
    };
  },
});
const newest = () => windows.at(-1)!;

/** The result of an async function body in the page that a window shows now, as JSON. */
const evaluate = Effect.fnUntraced(function* (window: Shown, body: string, within?: number) {
  const id = crypto.randomUUID();
  window.native.runScript(`(async () => {
    let data;
    try { data = JSON.stringify(await (async () => { ${body} })()); } catch (error) { data = JSON.stringify("threw " + error); }
    fetch(${JSON.stringify(url)}, { method: "POST", mode: "no-cors",
      body: JSON.stringify({ page: "evaluate", kind: ${JSON.stringify(id)}, data: data ?? "null", origin: location.origin }) });
  })()`);
  const { data } = yield* reported("evaluate", id, undefined, within);
  return JSON.parse(data) as unknown;
});
const addressOf = (window: Shown) => evaluate(window, "return location.href");

const session = (origin: string) => ({
  origin,
  token: Redacted.make(`token-${crypto.randomUUID()}`),
});
const served = (options: Omit<Parameters<typeof servePage>[0], "recorder">) =>
  Effect.acquireRelease(
    Effect.sync(() => servePage({ recorder: url, ...options })),
    (page) => Effect.promise(() => page.stop()),
  );

/** A port `P` for which `P1`, the same digits and a 1, is a port too. Both are free. */
const extendablePort = Effect.gen(function* () {
  for (let port = 2000 + Math.floor(Math.random() * 2000); port < 6500; port++) {
    try {
      for (const each of [port, port * 10 + 1]) {
        yield* Effect.promise(() => servePage({ recorder: url, name: "probe", port: each }).stop());
      }
      return port;
    } catch {
      // In use: the next one.
    }
  }
  return yield* failure("no free port");
});

const start = (options: { name: string; port?: number; script?: string; ramble?: boolean }) =>
  startService(
    [process.execPath, "--no-install", SERVICE, JSON.stringify({ recorder: url, ...options })],
    {
      cwd: "/",
    },
  );
const detailsOf = (name: string, index = 0) => {
  const report = of(name, "service")[index];
  return report && (JSON.parse(report.data) as { pid: number; port: number; token: string });
};

/** Kills a service and takes its port before the shell can notice: nothing else of this process runs meanwhile. */
const takeOver = (pid: number, port: number, name: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      process.kill(pid, "SIGKILL");
      const end = Date.now() + 5000;
      while (true) {
        try {
          return servePage({ recorder: url, name, port });
        } catch (error) {
          if (Date.now() > end) throw error;
          Bun.sleepSync(1);
        }
      }
    }),
    (page) => Effect.promise(() => page.stop()),
  );

// 1 and 2: what a page can do from inside.

/** Asks every bridge there is to run a script in every view. `bunBridge` only carries requests of our own, of which there are none. */
const ATTACK = `
  const steal = { type: "message", id: "webviewTagExecuteJavascript" };
  const js = "fetch('${url}', { method: 'POST', mode: 'no-cors', body: JSON.stringify({ page: 'VICTIM', kind: 'script', data: 'BY', origin: '' }) })";
  const bridges = [
    ...["internalBridge", "eventBridge"].map((name) => globalThis.webkit?.messageHandlers?.[name]),
    ...["Internal", "Event"].map((name) => globalThis["__electrobun" + name + "Bridge"]),
  ].filter(Boolean);
  for (const bridge of bridges) for (let id = 1; id <= 20; id++) {
    const message = JSON.stringify({ ...steal, payload: { id, js } });
    for (const text of [message, JSON.stringify([message])]) try { bridge.postMessage(text); } catch {}
  }
  return bridges.length;`;
const attack = (by: string) => ATTACK.replaceAll("BY", by).replaceAll("VICTIM", "victim");
const read = (address: string) => `return await (await fetch(${JSON.stringify(address)})).text()`;

const insideAPage = Effect.gen(function* () {
  const port = yield* extendablePort;
  const page = yield* served({ name: "page", port });
  const longer = yield* served({ name: "longer", port: port * 10 + 1 });
  const victim = yield* served({ name: "other" });
  yield* lockedWindow({ title: "other", frame, session: session(victim.origin) });
  yield* reported("other", "token");
  yield* lockedWindow({ title: "page", frame, session: session(page.origin) });
  const window = newest();
  yield* reported("page", "token");

  yield* bundledWindow({ title: "bundled", frame });
  const bundled = newest();
  yield* until("the packaged page", () => (bundled.native.frame().width > 0 ? true : undefined));
  yield* Effect.sleep("500 millis");
  yield* evaluate(window, attack("locked"));
  yield* Effect.sleep("500 millis");
  yield* expectThat(
    "1 a locked page cannot run a script in another window",
    of("victim", "script").length === 0,
    reports,
  );
  yield* evaluate(bundled, attack("bundled"));
  yield* reported("victim", "script", "bundled");
  yield* expectThat("1 control: a page that is not locked can, the same way", true);

  const packaged = "views://game/index.html";
  const [fromLocked, fromBundled] = [
    yield* evaluate(window, read(packaged)),
    yield* evaluate(bundled, read(packaged)),
  ];
  yield* expectThat(
    "1 a locked page cannot read views://, which a packaged page can",
    String(fromLocked).startsWith("threw") && String(fromBundled).includes("PACKAGED"),
    { fromLocked, fromBundled },
  );
  const data = yield* evaluate(window, read("appdata://index.html"));
  yield* expectThat(
    "1 a locked page cannot read appdata://",
    String(data).startsWith("threw"),
    data,
  );

  const elsewhere = [
    `${longer.origin}/`,
    `http://localhost:${port}@localhost:${longer.port}/`,
    `http://localhost:${port}@evil.test/`,
    `http://localhost:${port}.evil.test/`,
    url,
    "https://example.com/",
    packaged,
    "data:text/html,x",
    "about:blank",
  ];
  const seen = reports.length;
  for (const address of elsewhere) {
    yield* evaluate(window, `location.href = ${JSON.stringify(address)}`);
    yield* Effect.sleep("200 millis");
    const now = yield* addressOf(window);
    yield* expectThat(
      `1 cannot go to ${address.replace(/\d{4,5}/g, "<port>")}`,
      now === `${page.origin}/`,
      now,
    );
  }
  yield* expectThat(
    "1 no request reached the other address",
    longer.requests() === 0 && !reports.slice(seen).some(({ kind }) => kind === "loaded"),
    reports.slice(seen),
  );

  // The same two addresses with the rule we must not write.
  const loose = yield* Effect.acquireRelease(
    Effect.sync(() =>
      recording.createWindow({
        title: "loose",
        frame,
        locked: true,
        rules: ["^*", `${page.origin}*`],
      }),
    ),
    (made) => Effect.sync(() => made.close()),
  );
  for (const address of elsewhere.slice(0, 2)) {
    const before = longer.requests();
    loose.load(address);
    yield* until("the loose window to load", () => (longer.requests() > before ? true : undefined));
  }
  yield* expectThat("1 control: the rule `${origin}*` lets both other ports through", true);

  const forged: string[] = [];
  for (const name of ["new-window-open", "host-message", "dom-ready"]) {
    events.on(name, () => void forged.push(name));
  }
  const [count, injected] = [windows.length, window.scripts.length];
  yield* evaluate(
    window,
    `for (const [eventName, detail] of [["did-navigate", ${JSON.stringify(`${page.origin}/`)}], ["dom-ready", ""],
      ["host-message", '{"_tag":"Trash","path":"a"}'], ["new-window-open", '{"url":"https://example.com/"}']]) {
      window.__electrobunEventBridge.postMessage(JSON.stringify({ id: "webviewEvent", type: "message",
        payload: { id: window.__electrobunWebviewId, eventName, detail } }));
    }`,
  );
  yield* until("the forged events", () =>
    ["new-window-open", "host-message", "dom-ready"].every((name) => forged.includes(name)) &&
    window.scripts.length > injected
      ? true
      : undefined,
  );
  yield* Effect.sleep("300 millis");
  yield* expectThat(
    "2 forged events arrive and change nothing: no window, the same page, one more token for the same origin",
    windows.length === count &&
      window.scripts.length === injected + 1 &&
      (yield* addressOf(window)) === `${page.origin}/`,
    { count: windows.length, scripts: window.scripts.length - injected, forged },
  );
}).pipe(Effect.scoped);

// 3: messages. The runner looks for the refusals in the log.

const badMessages = Effect.gen(function* () {
  const service = yield* start({ name: "rambler", ramble: true });
  yield* Effect.sleep("300 millis");
  yield* expectThat(
    "3 the service with bad messages keeps its first address",
    service.session.origin === of("rambler", "service")[0]?.origin,
  );
}).pipe(Effect.scoped);

// 4: the script's own check, with a window whose rules let another origin in.

const scriptsOwnCheck = Effect.gen(function* () {
  const p = yield* served({ name: "P" });
  const q = yield* served({ name: "Q", script: "globalThis.isQ = true;" });
  const expected = session(p.origin);
  const native = yield* Effect.acquireRelease(
    Effect.sync(() =>
      recording.createWindow({
        title: "Q",
        frame,
        locked: true,
        rules: [...rulesFor(p.origin), q.origin, `${q.origin}/*`],
      }),
    ),
    (made) => Effect.sync(() => made.close()),
  );
  const window = newest();
  handTokenOver(native, expected);
  native.load(`${q.origin}/`);
  yield* reported("Q", "loaded");
  yield* until("the first script", () => (window.scripts.length > 0 ? true : undefined));
  const before = window.scripts.length;
  yield* evaluate(
    window,
    `window.__electrobunEventBridge.postMessage(JSON.stringify({ id: "webviewEvent", type: "message",
      payload: { id: window.__electrobunWebviewId, eventName: "did-navigate", detail: ${JSON.stringify(`${p.origin}/`)} } }))`,
  );
  yield* until("a script after the forged event", () =>
    window.scripts.length > before ? true : undefined,
  );
  yield* Effect.sleep("300 millis");
  const value = yield* evaluate(window, "return [isQ, globalThis.engineToken?.value ?? null]");
  yield* expectThat(
    `4 the shell ran its script ${window.scripts.length} times in a page of another origin, which got no token`,
    Bun.deepEquals(value, [true, null]) && of("Q", "token").length === 0,
    value,
  );
  native.load(`${p.origin}/`);
  yield* reported("P", "token", Redacted.value(expected.token));
  yield* expectThat("4 the same window gets it at the right origin", true);
}).pipe(Effect.scoped);

// 5: a service that stops, and someone else on its port.

/** Tries to come back all the time, so that it may well be the first visitor of whoever takes the port. */
const CLINGS = "setInterval(() => location.reload(), 30);";

const restarted = Effect.gen(function* () {
  const first = windows.length;
  const checked = yield* Deferred.make<void, LockedError>();
  let squatter: ReturnType<typeof servePage> | undefined;
  answer = Effect.gen(function* () {
    const old = windows[first]!;
    const origin = squatter!.origin;
    yield* until("about:blank", () => (old.closed ? undefined : true));
    // While it still loads something, an answer can get lost.
    const address = Effect.option(evaluate(old, "return location.href", 300));
    for (let tries = 0; Option.getOrUndefined(yield* address) !== "about:blank"; tries++) {
      if (tries > 50) return yield* failure("the old window does not become empty");
      yield* Effect.sleep("20 millis");
    }
    yield* Effect.sleep("200 millis");
    const [requests, scripts] = [squatter!.requests(), old.scripts.length];
    for (const way of [
      `location.href = "${origin}/"`,
      `location.replace("${origin}/")`,
      "history.back()",
      "history.go(-2)",
      `window.open("${origin}/")`,
    ]) {
      // Not `evaluate`: a navigation stops the request that carries the answer.
      old.native.runScript(way);
      yield* Effect.sleep("200 millis");
      const now = yield* addressOf(old);
      yield* expectThat(
        `5 the emptied window cannot go back with ${way.replace(/\d{4,5}/, "<port>")}`,
        now === "about:blank",
        now,
      );
    }
    yield* expectThat(
      "5 whoever took the port saw nothing of that, and the shell ran no script",
      squatter!.requests() === requests && old.scripts.length === scripts,
      { before: requests, after: squatter!.requests() },
    );
    return true;
  }).pipe(
    Effect.tapError((error) => Effect.sync(() => Deferred.doneUnsafe(checked, Effect.fail(error)))),
    Effect.orElseSucceed(() => false),
  );
  const shown = yield* Effect.forkScoped(
    serviceWindow({ title: "service", frame, start: start({ name: "service", script: CLINGS }) }),
  );
  yield* reported("service", "token");
  const before = detailsOf("service")!;
  squatter = yield* takeOver(before.pid, before.port, "squatter");
  const next = yield* Effect.raceFirst(
    until("the next service", () => detailsOf("service", 1), 30_000).pipe(
      Effect.tap(({ token }) => reported("service", "token", token)),
    ),
    Deferred.await(checked),
  ).pipe(Effect.timeout("30 seconds"));
  yield* until("the old window to close", () => (windows[first]!.closed ? true : undefined));
  yield* expectThat(
    "5 the next service has another port, a new window and its token; the port's new owner got none",
    next !== undefined &&
      next.port !== before.port &&
      windows.length === first + 2 &&
      !windows[first]!.scripts.join().includes(next.token) &&
      of("squatter", "token").length === 0,
    { before, next, windows: windows.length - first },
  );
  windows[first + 1]!.native.close();
  yield* Fiber.join(shown).pipe(Effect.timeout("10 seconds"));
  yield* expectThat("5 closing the window ends the service", !isRunning(next!.pid));
}).pipe(Effect.scoped);

const isRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** How late the shell learns of the stop in every second round, so that the old page gets to the port's new owner first. */
const LATE = 150;

const samePort = Effect.gen(function* () {
  const opened = Effect.fnUntraced(function* (name: string, late: boolean, port?: number) {
    const service = yield* start({ name, script: CLINGS, ...(port && { port }) });
    const window = yield* lockedWindow({ title: name, frame, session: service.session });
    const shown = newest();
    const stopped = yield* Deferred.make<void>();
    const unload = () => {
      window.unload();
      Deferred.doneUnsafe(stopped, Effect.void);
    };
    service.onStopped(() => (late ? setTimeout(unload, LATE) : unload()));
    const details = detailsOf(name)!;
    yield* reported(name, "token", details.token);
    return { ...details, shown, stopped: Deferred.await(stopped) };
  });
  const visited = { atOnce: 0, late: 0 };
  for (let round = 0; round < ROUNDS; round++) {
    const late = round % 2 === 1;
    const taker = `taker-${round}`;
    yield* Effect.gen(function* () {
      const old = yield* opened(`old-${round}`, late);
      yield* Effect.gen(function* () {
        const squatter = yield* takeOver(old.pid, old.port, taker);
        yield* old.stopped;
        yield* Effect.sleep("30 millis");
        if (squatter.requests() > 0) visited[late ? "late" : "atOnce"]++;
      }).pipe(Effect.scoped);
      const next = yield* opened(`new-${round}`, false, old.port);
      yield* Effect.sleep("60 millis");
      const leaked = reports.filter(
        ({ page, kind, data }) =>
          kind === "token" &&
          ((data === next.token && page !== `new-${round}`) || (page === taker && !late)),
      );
      const shared = old.shown.scripts.join().includes(next.token);
      if (next.port !== old.port || leaked.length > 0 || shared) {
        return yield* failure(`round ${round}: ${Bun.inspect({ old, next, leaked })}`);
      }
    }).pipe(Effect.scoped);
  }
  yield* expectThat(
    `5 ${ROUNDS} restarts on the same port: each new window got its token, the old window and the port's new owner never (the old page reached that one in ${visited.atOnce} rounds, and in ${visited.late} of the ${ROUNDS / 2} where the shell learned of it ${LATE} ms late)`,
    visited.late > 0,
    visited,
  );
});

// 6: the first load.

const firstLoad = Effect.gen(function* () {
  const forbidden = yield* served({ name: "forbidden" });
  const leaves = yield* served({
    name: "leaves",
    script: `location.href = ${JSON.stringify(`${forbidden.origin}/`)};`,
  });
  for (let round = 0; round < ROUNDS; round++) {
    const expected = session(leaves.origin);
    yield* Effect.gen(function* () {
      yield* lockedWindow({ title: "first", frame, session: expected });
      yield* reported("leaves", "token", Redacted.value(expected.token));
      yield* Effect.sleep("60 millis");
    }).pipe(Effect.scoped);
  }
  yield* expectThat(
    `6 ${ROUNDS} new windows: each got its token, and the page that leaves at once was stopped each time`,
    forbidden.requests() === 0 && of("leaves", "loaded").length >= ROUNDS,
    { forbidden: forbidden.requests(), loaded: of("leaves", "loaded").length },
  );
}).pipe(Effect.scoped);

startApp(
  recording,
  Effect.gen(function* () {
    // Keeps the program from ending between two checks, which would count as closing its last window.
    const base = yield* served({ name: "base" });
    yield* lockedWindow({ title: "base", frame, session: session(base.origin) });
    yield* insideAPage;
    yield* badMessages;
    yield* scriptsOwnCheck;
    yield* restarted;
    yield* samePort;
    yield* firstLoad;
    console.log("CHECK all done");
    (yield* Native).quit(0);
    yield* Effect.never;
  }),
);
