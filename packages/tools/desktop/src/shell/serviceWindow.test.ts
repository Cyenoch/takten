import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runTest } from "@takten/core/testing";
import { LoopbackUrl } from "@takten/session/loopback";
import { Deferred, Effect, Fiber, Layer, Queue, Redacted, Schema } from "effect";

import { TestClock } from "effect/testing";

import { Native, type Frame } from "./native";
import { ServiceError, type Service, type ServiceReport } from "./service";
import {
  clampPageZoom,
  serviceWindow,
  type ServiceWindowHandle,
  trafficLightOffsetForBarHeight,
  UsedPorts,
} from "./serviceWindow";
import { fakeNative, type FakeWindow } from "./testing/fakeNative";

const frame = { x: 10, y: 20, width: 800, height: 600 };

/** Services on the given ports, one after the other; `undefined` is one that does not start. */
function services(ports: readonly (number | undefined)[]) {
  const running = new Map<number, () => void>();
  let started = 0;
  const start = Effect.gen(function* () {
    const port = ports[started++];
    if (port === undefined) return yield* new ServiceError({ problem: "no" });
    const listeners: (() => void)[] = [];
    const service: Service = {
      session: { origin: `http://localhost:${port}`, token: Redacted.make(`token-${started}`) },
      reports: yield* Queue.unbounded<ServiceReport>(),
      send: () => {},
      onStopped: (listener) => void listeners.push(listener),
    };
    running.set(port, () => listeners.forEach((listener) => listener()));
    yield* Effect.addFinalizer(() => Effect.sync(() => running.delete(port)));
    return service;
  });
  return { start, running, stop: (port: number) => running.get(port)!() };
}

const settled = Effect.repeat(Effect.yieldNow, { times: 200 });

/** Runs `steps` next to the window, then closes whatever is open, and says what was asked and left. */
async function play(
  ports: readonly (number | undefined)[],
  answer: (windows: readonly FakeWindow[]) => boolean,
  steps: (windows: readonly FakeWindow[], set: ReturnType<typeof services>) => Effect.Effect<void>,
) {
  const shell = fakeNative(answer);
  const set = services(ports);
  await runTest(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkScoped(
        serviceWindow({ title: "Editor", frame, start: set.start }),
      );
      yield* settled;
      yield* steps(shell.windows, set);
      yield* settled;
      for (const window of shell.windows) window.close();
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, shell.native),
  );
  expect(set.running.size).toBe(0);
  expect(shell.windows.filter((window) => window.isOpen)).toEqual([]);
  return { ...shell, scriptOf: (index: number) => shell.windows[index]!.scripts().join() };
}

test("the page of a stopped service is gone before the user is asked anything", async () => {
  let atQuestion: string[] = [];
  const { questions } = await play(
    [5001],
    ([window]) => {
      atQuestion = [...window!.calls];
      return false;
    },
    (_, { stop }) => Effect.sync(() => stop(5001)),
  );
  expect(questions).toHaveLength(1);
  expect(atQuestion.slice(-2)).toEqual(["rules ^* about:blank", "load about:blank"]);
});

test("a new service gets a new window in the place of the old one, and only that window gets its token", async () => {
  const { windows, scriptOf } = await play(
    [5001, 5002],
    () => true,
    (windows, { stop }) =>
      Effect.gen(function* () {
        windows[0]!.navigate();
        windows[0]!.place = { x: 300, y: 40, width: 500, height: 400 };
        stop(5001);
        yield* settled;
        expect(windows.map((window) => window.isOpen)).toEqual([false, true]);
        for (const window of windows) window.navigate();
      }),
  );
  expect(windows[1]!.options.frame).toEqual({ x: 300, y: 40, width: 500, height: 400 });
  expect(scriptOf(0)).not.toContain("token-2");
  expect(scriptOf(1)).toContain("token-2");
});

test("a service on a port that was used before is ended and started again", async () => {
  const { windows } = await play(
    [5001, 5001, 5001, 5002],
    () => true,
    (_, { stop, running }) =>
      Effect.gen(function* () {
        stop(5001);
        yield* settled;
        expect([...running.keys()]).toEqual([5002]);
      }),
  );
  expect(
    windows.map(({ calls }) =>
      calls.filter((call) => call.startsWith("load http://localhost:")).at(-1),
    ),
  ).toEqual(["load http://localhost:5001/", "load http://localhost:5002/"]);
});

test("when the new service does not start, the user is asked again", async () => {
  const { questions, windows, splashes } = await play(
    [5001, undefined, 5002],
    () => true,
    (_, { stop }) => Effect.sync(() => stop(5001)),
  );
  expect(questions).toHaveLength(2);
  expect(splashes).toHaveLength(3);
  expect(splashes.every((win) => !win.isOpen)).toBe(true);
  expect(windows).toHaveLength(2);
  expect(windows[1]!.calls.some((call) => call === "load http://localhost:5002/")).toBe(true);
});

test("a second window does not get a port that another window's service had", async () => {
  const shell = fakeNative();
  const first = services([5001]);
  const second = services([5001, 5002]);
  await runTest(
    Effect.gen(function* () {
      yield* Effect.forkScoped(serviceWindow({ title: "A", frame, start: first.start }));
      yield* settled;
      shell.windows[0]!.close();
      yield* settled;
      yield* Effect.forkScoped(serviceWindow({ title: "B", frame, start: second.start }));
      yield* settled;
      expect([...second.running.keys()]).toEqual([5002]);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, shell.native),
  );
});

test("a compact splash stays visible until the hidden workspace reports its first render", async () => {
  const shell = fakeNative({ platform: "darwin" });
  const gate = Deferred.makeUnsafe<void>();
  let loadingCount = 0;
  let openedCount = 0;

  await runTest(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "project-folder",
          projectName: "Game <test> & Co.",
          frame,
          start: Effect.gen(function* () {
            yield* Deferred.await(gate);
            return {
              session: {
                origin: "http://localhost:5099",
                token: Redacted.make("token-live-5099-0123456789"),
              },
              reports: yield* Queue.unbounded<ServiceReport>(),
              send: () => {},
              onStopped: () => {},
            } satisfies Service;
          }),
          onLoadingOpened: () => {
            loadingCount++;
          },
          onOpened: () => {
            openedCount++;
          },
        }),
      );
      yield* settled;

      // Loading window is immediately mounted and visible while service is still booting.
      expect(loadingCount).toBe(1);
      expect(openedCount).toBe(0);
      expect(shell.splashes).toHaveLength(1);
      const win = shell.splashes[0]!;
      expect(win.place).toEqual({ x: 150, y: 160, width: 520, height: 320 });
      expect(win.isOpen).toBe(true);
      expect(win.options.locked).toBe(true);
      expect(win.options.titleBarStyle).toBe("hiddenInset");
      expect(win.options.trafficLightOffset).toEqual({ x: 14, y: 11 });

      const loadingLoad = win.calls.find((call) => call.startsWith("load http://localhost:"));
      expect(loadingLoad).toBeDefined();
      const loadingUrl = loadingLoad!.slice("load ".length);
      const htmlRes = yield* Effect.promise(() => fetch(loadingUrl));
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-security-policy")).toContain("script-src 'self'");
      expect(htmlRes.headers.get("content-security-policy")).toContain("frame-src 'none'");
      const html = yield* Effect.promise(() => htmlRes.text());
      expect(html).toContain("<h1>Takten</h1>");
      expect(html).toContain("<title>Game &lt;test&gt; &amp; Co. — Opening</title>");
      expect(html).toContain('dir="auto">Game &lt;test&gt; &amp; Co.</p>');
      expect(html).not.toContain("<test>");
      expect(html).toContain('role="status">Opening project…');
      expect(html).toContain("prefers-reduced-motion");
      expect(html).toContain("prefers-color-scheme");
      expect(html).toContain('data-window-drag=""');
      expect(html).toContain('aria-label="Window controls"');
      expect(html).toContain('<script src="/loading.js"></script>');

      const jsRes = yield* Effect.promise(() => fetch(new URL("/loading.js", loadingUrl)));
      expect(jsRes.status).toBe(200);
      const js = yield* Effect.promise(() => jsRes.text());
      expect(js).not.toContain("innerHTML");
      expect(js).toContain("takten:window-chrome");

      // Only the workspace may reveal itself.
      Deferred.doneUnsafe(gate, Effect.void);
      yield* settled;

      expect(openedCount).toBe(1);
      expect(shell.windows).toHaveLength(1);
      const editor = shell.windows[0]!;
      expect(editor.place).toEqual(frame);
      expect(editor.isVisible()).toBe(false);
      expect(editor.calls).toContain("load http://localhost:5099/");
      win.emitHostMessage({ _tag: "WorkspaceReady" });
      yield* settled;
      expect(editor.isVisible()).toBe(false);
      editor.navigate();
      expect(editor.scripts().at(-1)).toContain("token-live-5099-0123456789");
      editor.emitHostMessage({ _tag: "WorkspaceReady" });
      yield* settled;
      expect(editor.isVisible()).toBe(true);
      expect(win.isOpen).toBe(false);
      editor.close();
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, shell.native),
  );
});

for (const state of ["minimized", "background", "slow"] as const) {
  test(`a ${state} splash hands off without forcing focus`, async () => {
    const shell = fakeNative({ platform: "darwin" });
    const set = services([5099]);
    await runTest(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(
          serviceWindow({ title: "Editor", frame, start: set.start }),
        );
        yield* settled;
        const splash = shell.splashes[0]!;
        const editor = shell.windows[0]!;
        if (state === "slow") {
          yield* TestClock.adjust("16 seconds");
          expect(editor.isVisible()).toBe(false);
          expect(splash.isOpen).toBe(true);
          splash.emitHostMessage({ _tag: "ShowWorkspace" });
        } else {
          if (state === "minimized") splash.minimize();
          else splash.simulateBlur();
          editor.emitHostMessage({ _tag: "WorkspaceReady" });
        }
        yield* settled;
        expect(splash.isOpen).toBe(false);
        expect(editor.isVisible()).toBe(true);
        expect(editor.isMinimized()).toBe(state === "minimized");
        expect(editor.focusedCount).toBe(state === "slow" ? 1 : 0);
        editor.close();
        yield* Fiber.join(fiber);
      }).pipe(Effect.provideService(UsedPorts, new Map())),
      Layer.succeed(Native, shell.native),
    );
  });
}

test("closing the splash cancels a hidden workspace and releases its service", async () => {
  const shell = fakeNative({ platform: "darwin" });
  const set = services([5099]);
  await runTest(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkScoped(
        serviceWindow({ title: "Editor", frame, start: set.start }),
      );
      yield* settled;
      const editor = shell.windows[0]!;
      expect(editor.isVisible()).toBe(false);
      shell.splashes[0]!.requestClose();
      yield* Fiber.join(fiber);
      expect(editor.isOpen).toBe(false);
      expect(shell.splashes[0]!.isOpen).toBe(false);
      expect(set.running.size).toBe(0);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, shell.native),
  );
});

test("closing loading window early or failing startup interrupts boot and resets Dock progress", async () => {
  // 1. User closes loading window while child service is booting.
  const closeShell = fakeNative({ platform: "darwin" });
  let serviceInterrupted = false;
  let openedCalled = false;

  await runTest(
    Effect.gen(function* () {
      closeShell.native.setDockProgress(0.35);
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "EarlyClose",
          frame,
          start: Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                serviceInterrupted = true;
              }),
            ),
          ),
          onOpened: () => {
            openedCalled = true;
          },
        }),
      );
      yield* settled;
      expect(closeShell.splashes).toHaveLength(1);
      closeShell.splashes[0]!.requestClose();
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, closeShell.native),
  );
  expect(serviceInterrupted).toBe(true);
  expect(openedCalled).toBe(false);
  expect(closeShell.questions).toHaveLength(0);
  expect(closeShell.dockProgresses.at(-1)).toBeNull();

  // 2. Startup failure during cold start closes loading window and resets Dock progress.
  const failShell = fakeNative({ platform: "darwin" });
  await runTest(
    Effect.gen(function* () {
      failShell.native.setDockProgress(0.35);
      const exit = yield* Effect.exit(
        serviceWindow({
          title: "BootFail",
          frame,
          start: Effect.fail(new ServiceError({ problem: "boom" })),
        }),
      );
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, failShell.native),
  );
  expect(failShell.splashes).toHaveLength(1);
  expect(failShell.splashes[0]!.isOpen).toBe(false);
  expect(failShell.dockProgresses.at(-1)).toBeNull();
});

test("serviceWindow handles Reveal, SetMenu, SetTitlebarMetrics, SetProgress, and ignores fullscreen/maximized/0x0 bounds", async () => {
  const tmpDir = realpathSync(mkdtempSync(join(tmpdir(), "takten-svc-win-")));
  try {
    mkdirSync(join(tmpDir, "src"));
    writeFileSync(join(tmpDir, "src", "main.ts"), "export {};\n");

    const shell = fakeNative({ platform: "darwin" });
    const reports = Queue.make<ServiceReport>();
    const savedFrames: Frame[] = [];
    const menuUpdates: Array<Readonly<Record<string, boolean>>> = [];

    expect(clampPageZoom(0.2)).toBe(0.5);
    expect(clampPageZoom(2.8)).toBe(2.0);
    expect(clampPageZoom(Number.NaN)).toBe(1);
    expect(trafficLightOffsetForBarHeight(36)).toEqual({ x: 14, y: 11 });
    expect(trafficLightOffsetForBarHeight(40)).toEqual({ x: 14, y: 13 });
    expect(trafficLightOffsetForBarHeight(44)).toEqual({ x: 14, y: 15 });

    await runTest(
      Effect.gen(function* () {
        const q = yield* reports;
        const fiber = yield* Effect.forkScoped(
          serviceWindow({
            title: "IpcGame",
            frame,
            projectDir: tmpDir,
            projectKey: tmpDir,
            start: Effect.succeed({
              session: {
                origin: "http://localhost:5050",
                token: Redacted.make("token-ipc-5050-0123456789"),
              },
              reports: q,
              send: () => {},
              onStopped: () => {},
            } satisfies Service),
            onMenuChange: (states) => menuUpdates.push(states),
            onFrameSave: (finalFrame) => {
              savedFrames.push(finalFrame);
            },
          }),
        );
        yield* settled;

        const win = shell.windows[0]!;
        const validNormal: Frame = { x: 120, y: 80, width: 1100, height: 720 };
        win.place = validNormal;
        win.simulateResize();

        // SetTitlebarMetrics updates macOS window button position (unless fullscreen).
        Queue.offerUnsafe(q, {
          _tag: "Action",
          action: { _tag: "SetTitlebarMetrics", barHeight: 40 },
        });
        yield* settled;
        expect(win.windowButtonPosition).toEqual({ x: 14, y: 13 });

        // SetMenu forwards command enablement.
        Queue.offerUnsafe(q, {
          _tag: "Action",
          action: {
            _tag: "SetMenu",
            items: [
              { command: "save", enabled: true },
              { command: "edit.undo", enabled: true },
              { command: "edit.redo", enabled: false },
            ],
          },
        });
        yield* settled;
        expect(menuUpdates.at(-1)).toEqual({
          save: true,
          "edit.undo": true,
          "edit.redo": false,
        });

        // Reveal validates project-relative path and invokes platform reveal; invalid .git path logs warning without crashing.
        Queue.offerUnsafe(q, {
          _tag: "Action",
          action: { _tag: "Reveal", path: "src/main.ts" },
        });
        Queue.offerUnsafe(q, {
          _tag: "Action",
          action: { _tag: "Reveal", path: ".git/config" },
        });
        yield* settled;
        expect(shell.revealedPaths).toEqual([join(tmpDir, "src", "main.ts")]);

        // SetProgress forwards to Dock progress.
        Queue.offerUnsafe(q, {
          _tag: "Action",
          action: { _tag: "SetProgress", value: 0.65 },
        });
        yield* settled;
        expect(shell.dockProgresses).toContain(0.65);

        // Fullscreen / maximized / 0x0 frames MUST NOT overwrite `validNormal`.
        win.place = { x: 0, y: 0, width: 1440, height: 900 };
        win.setFullScreen(true);
        win.place = { x: 0, y: 0, width: 0, height: 0 };
        win.requestClose();
        yield* Fiber.join(fiber);
      }).pipe(Effect.provideService(UsedPorts, new Map())),
      Layer.succeed(Native, shell.native),
    );

    expect(savedFrames).toEqual([{ x: 120, y: 80, width: 1100, height: 720 }]);
    expect(shell.dockProgresses.at(-1)).toBeNull();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("quitting the app keeps where the editor window was", async () => {
  const shell = fakeNative({ platform: "darwin" });
  const savedFrames: Frame[] = [];
  await runTest(
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<ServiceReport>();
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "QuitGame",
          frame,
          start: Effect.succeed({
            session: {
              origin: "http://localhost:5060",
              token: Redacted.make("token-quit-0123456789abcdef0123456789abcdef"),
            },
            reports,
            send: () => {},
            onStopped: () => {},
          } satisfies Service),
          onFrameSave: (finalFrame) => {
            savedFrames.push(finalFrame);
          },
        }),
      );
      yield* settled;
      const win = shell.windows[0]!;
      win.place = { x: 300, y: 200, width: 1320, height: 780 };
      win.simulateResize();

      // Quitting releases everything the app opened, which interrupts the window.
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, shell.native),
  );

  expect(savedFrames).toEqual([{ x: 300, y: 200, width: 1320, height: 780 }]);
});

test("the hidden workspace owns its focus and sends chrome updates only to its own origin", async () => {
  // 1. Blur during Loading -> transition to Live -> focus Live window -> StartWindowDrag succeeds.
  const darwinFocusShell = fakeNative({ platform: "darwin" });
  await runTest(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const reports = yield* Queue.unbounded<ServiceReport>();
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "DragAfterFocus",
          frame,
          start: Effect.gen(function* () {
            yield* Deferred.await(gate);
            return {
              session: {
                origin: "http://localhost:5201",
                token: Redacted.make("token-live-5201-0123456789"),
              },
              reports,
              send: () => {},
              onStopped: () => {},
            } satisfies Service;
          }),
        }),
      );
      yield* settled;

      const splash = darwinFocusShell.splashes[0]!;
      splash.navigate();
      splash.simulateBlur();

      Deferred.doneUnsafe(gate, Effect.void);
      yield* settled;
      const win = darwinFocusShell.windows[0]!;
      win.navigate();

      // Still blurred right after transition -> drag must be refused.
      win.emitHostMessage({ _tag: "StartWindowDrag", mouseDownTimestamp: 1, clickCount: 1 });
      expect(win.dragCalls).toHaveLength(0);

      // Re-focus Live window -> drag succeeds.
      win.simulateFocus();
      win.emitHostMessage({ _tag: "StartWindowDrag", mouseDownTimestamp: 2, clickCount: 1 });
      expect(win.dragCalls).toEqual([{ mouseDownTimestamp: 2, clickCount: 1 }]);

      win.close();
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, darwinFocusShell.native),
  );

  // 2. Focus during Loading -> transition to Live -> blur Live window -> StartWindowDrag is refused.
  const darwinBlurShell = fakeNative({ platform: "darwin" });
  await runTest(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const reports = yield* Queue.unbounded<ServiceReport>();
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "DragAfterBlur",
          frame,
          start: Effect.gen(function* () {
            yield* Deferred.await(gate);
            return {
              session: {
                origin: "http://localhost:5202",
                token: Redacted.make("token-live-5202-0123456789"),
              },
              reports,
              send: () => {},
              onStopped: () => {},
            } satisfies Service;
          }),
        }),
      );
      yield* settled;

      const splash = darwinBlurShell.splashes[0]!;
      splash.navigate();

      Deferred.doneUnsafe(gate, Effect.void);
      yield* settled;
      const win = darwinBlurShell.windows[0]!;
      win.navigate();

      win.simulateBlur();
      win.emitHostMessage({ _tag: "StartWindowDrag", mouseDownTimestamp: 3, clickCount: 1 });
      expect(win.dragCalls).toHaveLength(0);

      win.close();
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, darwinBlurShell.native),
  );

  // 3. Windows custom-right WindowToggleMaximize after transition pushes updated chrome script to the Live origin.
  const winChromeShell = fakeNative({ platform: "win32" });
  await runTest(
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const reports = yield* Queue.unbounded<ServiceReport>();
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "WinMaximizeLive",
          frame,
          start: Effect.gen(function* () {
            yield* Deferred.await(gate);
            return {
              session: {
                origin: "http://localhost:5203",
                token: Redacted.make("token-live-5203-0123456789"),
              },
              reports,
              send: () => {},
              onStopped: () => {},
            } satisfies Service;
          }),
        }),
      );
      yield* settled;

      const splash = winChromeShell.splashes[0]!;
      const loadingUrl = splash.calls
        .find((call) => call.startsWith("load http://localhost:"))!
        .slice("load ".length);
      const loadingOrigin = new URL(loadingUrl).origin;
      splash.navigate();

      Deferred.doneUnsafe(gate, Effect.void);
      yield* settled;
      const win = winChromeShell.windows[0]!;
      win.navigate();

      const beforeScriptCount = win.scripts().length;
      win.emitHostMessage({ _tag: "WindowToggleMaximize" });

      const newScripts = win.scripts().slice(beforeScriptCount);
      expect(newScripts.length).toBeGreaterThanOrEqual(1);
      const latestChromeScript = newScripts.at(-1)!;
      expect(latestChromeScript).toContain(JSON.stringify("http://localhost:5203"));
      expect(latestChromeScript).not.toContain(JSON.stringify(loadingOrigin));
      expect(latestChromeScript).toContain('"maximized":true');

      win.close();
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, winChromeShell.native),
  );
});

test("restarting after an unsaved service crash keeps old session close immediate and blocks sendMenuCommand", async () => {
  const sentCommands: string[] = [];
  let handle1: ServiceWindowHandle | undefined;
  let stop1: (() => void) | undefined;

  const shell = fakeNative({
    ask: () => true,
    choose: () => 2,
  });

  await runTest(
    Effect.gen(function* () {
      const restartGate = yield* Deferred.make<void>();
      const reports1 = yield* Queue.unbounded<ServiceReport>();
      let attempt = 0;

      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "UnsavedRestart",
          frame,
          onOpened: (handle) => {
            if (handle1 === undefined) handle1 = handle;
          },
          start: Effect.gen(function* () {
            attempt++;
            if (attempt === 1) {
              return {
                session: { origin: "http://localhost:5301", token: Redacted.make("token-5301") },
                reports: reports1,
                send: (cmd) => {
                  if (cmd._tag === "MenuClicked") sentCommands.push(cmd.command);
                },
                onStopped: (listener) => {
                  stop1 = listener;
                },
              } satisfies Service;
            }
            yield* Deferred.await(restartGate);
            return yield* new ServiceError({ problem: "cancelled before boot" });
          }),
        }),
      );
      yield* settled;

      Queue.offerUnsafe(reports1, { _tag: "Unsaved", unsaved: true, revision: 1 });
      yield* settled;

      stop1!();
      yield* settled;

      // Restart attempt 2 is now booting in-flight while the unloaded old window remains open.
      expect(attempt).toBe(2);
      expect(shell.splashes[1]!.isOpen).toBe(true);
      expect(shell.windows).toHaveLength(1);

      handle1!.sendMenuCommand("edit.undo");
      expect(sentCommands).toEqual([]);

      shell.windows[0]!.requestClose();
      yield* settled;

      expect(shell.choices).toEqual([]);
      expect(shell.windows[0]!.isOpen).toBe(false);
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, shell.native),
  );
});

test("SwitchSession is ignored while confirmClose is saving unsaved changes", async () => {
  const usedPorts = new Map<string, string>();
  const saveRequests: number[] = [];

  const shell = fakeNative({
    choose: () => 0,
  });

  await runTest(
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<ServiceReport>();
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "SwitchDuringSave",
          frame,
          start: Effect.succeed({
            session: { origin: "http://localhost:5311", token: Redacted.make("token-5311") },
            reports,
            send: (cmd) => {
              if (cmd._tag === "Save") saveRequests.push(cmd.requestId);
            },
            onStopped: () => {},
          } satisfies Service),
        }),
      );
      yield* settled;

      Queue.offerUnsafe(reports, { _tag: "Unsaved", unsaved: true, revision: 1 });
      yield* settled;

      // Enter `saving` phase via requestClose -> choose("Save") -> awaiting Saved reply.
      shell.windows[0]!.requestClose();
      yield* settled;
      expect(saveRequests).toEqual([1]);
      expect(shell.windows[0]!.isOpen).toBe(true);

      Queue.offerUnsafe(reports, {
        _tag: "SwitchSession",
        url: Schema.decodeUnknownSync(LoopbackUrl)("http://localhost:5312/"),
        token: Redacted.make("token-5312"),
      });
      yield* settled;

      expect(shell.windows).toHaveLength(1);
      expect(usedPorts.has("5312")).toBe(false);
      expect(shell.windows[0]!.calls).not.toContain("load about:blank");

      Queue.offerUnsafe(reports, { _tag: "Saved", requestId: 1, complete: true });
      yield* Fiber.join(fiber);
      expect(shell.windows[0]!.isOpen).toBe(false);
    }).pipe(Effect.provideService(UsedPorts, usedPorts)),
    Layer.succeed(Native, shell.native),
  );
});

test("SwitchSession failure leaves original window intact instead of stranding an unloaded about:blank window", async () => {
  const shell = fakeNative();
  const baseCreateWindow = shell.native.createWindow;
  let createCount = 0;
  const flakyNative = Native.of({
    ...shell.native,
    createWindow: (opts) => {
      if (opts.startup === "splash") return baseCreateWindow(opts);
      createCount += 1;
      if (createCount === 2) {
        throw new Error("simulated window creation failure");
      }
      return baseCreateWindow(opts);
    },
  });

  const usedPorts = new Map<string, string>();
  await runTest(
    Effect.gen(function* () {
      const reports = yield* Queue.unbounded<ServiceReport>();
      const fiber = yield* Effect.forkScoped(
        serviceWindow({
          title: "SwitchFailure",
          frame,
          start: Effect.succeed({
            session: { origin: "http://localhost:5321", token: Redacted.make("token-5321") },
            reports,
            send: () => {},
            onStopped: () => {},
          } satisfies Service),
        }),
      );
      yield* settled;

      expect(shell.windows).toHaveLength(1);
      const originalWindow = shell.windows[0]!;
      expect(originalWindow.isOpen).toBe(true);

      Queue.offerUnsafe(reports, {
        _tag: "SwitchSession",
        url: Schema.decodeUnknownSync(LoopbackUrl)("http://localhost:5322/"),
        token: Redacted.make("token-5322"),
      });
      yield* settled;

      // Mount failed before unloading originalWindow: original window stays loaded and never stranded at about:blank.
      expect(originalWindow.isOpen).toBe(true);
      expect(originalWindow.calls).not.toContain("load about:blank");

      originalWindow.close();
      yield* Fiber.join(fiber);
    }).pipe(Effect.provideService(UsedPorts, usedPorts)),
    Layer.succeed(Native, flakyNative),
  );
});

test("coordinated setDockProgress prevents a failing/closing boot window from clobbering another active window's progress", async () => {
  const shell = fakeNative({ platform: "darwin" });
  const activeProgress = new Map<string, number>();
  const setOwnedProgress = (owner: string, progress: number | null) => {
    if (progress === null) {
      if (!activeProgress.has(owner)) {
        if (activeProgress.size === 0) shell.native.setDockProgress(null);
        return;
      }
      activeProgress.delete(owner);
      let latest: number | null = null;
      for (const value of activeProgress.values()) latest = value;
      shell.native.setDockProgress(latest);
      return;
    }
    activeProgress.delete(owner);
    activeProgress.set(owner, progress);
    shell.native.setDockProgress(progress);
  };

  await runTest(
    Effect.gen(function* () {
      // Window A owns active dock progress 0.65.
      setOwnedProgress("project-a", 0.65);
      expect(shell.dockProgresses).toEqual([0.65]);

      // Window B fails during boot: its teardown MUST NOT clear Window A's 0.65 progress.
      const exit = yield* Effect.exit(
        serviceWindow({
          title: "BootFailB",
          frame,
          projectKey: "project-b",
          setDockProgress: (p) => setOwnedProgress("project-b", p),
          start: Effect.fail(new ServiceError({ problem: "boom" })),
        }),
      );
      expect(exit._tag).toBe("Failure");
      expect(shell.dockProgresses).toEqual([0.65]);

      // Clearing Window A resets OS dock progress to null.
      setOwnedProgress("project-a", null);
      expect(shell.dockProgresses).toEqual([0.65, null]);
    }).pipe(Effect.provideService(UsedPorts, new Map())),
    Layer.succeed(Native, shell.native),
  );
});
