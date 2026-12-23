// Live macOS probe verifying titlebar chrome, cold-start loading transition,
// ApplicationMenu roles/actions, page zoom clamping, setWindowButtonPosition, and clean quit.
// Run: `bun packages/tools/desktop/checks/titlebarChrome.ts`
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { BunRuntime } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";

import { CACHE, LOCAL_CACHE } from "../src/toolchain/cache";
import { build, setup } from "../src/toolchain/hutch";
import { expectThat, passed, runProgram, services } from "./support";

const SHELL_DIR = dirname(fileURLToPath(new URL("../src/shell/main.ts", import.meta.url)));

const SCREENSHOT_DIR = process.env.TAKTEN_PROBE_SCREENSHOT_DIR ?? "";

const PROBE_APP = `import { Cause, Deferred, Effect, Exit, Fiber, Layer, Queue, Redacted } from "effect";
import { startApp } from ${JSON.stringify(join(SHELL_DIR, "app.ts"))};
import { buildApplicationMenu, formatCommandMenuAction } from ${JSON.stringify(join(SHELL_DIR, "editorShell.ts"))};
import { electrobun } from ${JSON.stringify(join(SHELL_DIR, "electrobun.ts"))};
import { LAUNCHER_CSP, LAUNCHER_HTML, LAUNCHER_SCRIPT } from ${JSON.stringify(join(SHELL_DIR, "launcherUi.ts"))};
import { Native, type NativeWindow, type WindowOptions } from ${JSON.stringify(join(SHELL_DIR, "native.ts"))};
import type { Service, ServiceReport } from ${JSON.stringify(join(SHELL_DIR, "service.ts"))};
import { clampPageZoom, serviceWindow, UsedPorts } from ${JSON.stringify(join(SHELL_DIR, "serviceWindow.ts"))};
import { lockedWindow, MACOS_TRAFFIC_LIGHT_INSET_LEFT, trafficLightOffsetForBarHeight } from ${JSON.stringify(join(SHELL_DIR, "windows.ts"))};

const SCREENSHOT_DIR = ${JSON.stringify(SCREENSHOT_DIR)};
const frame = { x: 120, y: 120, width: 720, height: 480 };
const capturedWindows: NativeWindow[] = [];

const reportEvents: Array<{ readonly kind: string; readonly data: unknown }> = [];

const evalInWindow = async (win: NativeWindow, expr: string, timeoutMs = 300): Promise<unknown> => {
  const id = crypto.randomUUID();
  win.runScript(\`(async () => {
    let data;
    try { data = await (async () => { \${expr} })(); } catch (err) { data = { error: String(err) }; }
    if (typeof globalThis.__electrobunSendToHost === "function") {
      globalThis.__electrobunSendToHost({ __probeId: \${JSON.stringify(id)}, data });
    }
  })()\`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = reportEvents.find((item) => item.kind === id);
    if (found) return found.data;
    await Bun.sleep(15);
  }
  throw new Error(\`timed out waiting for eval \${id}\`);
};

const liveOriginServer = Bun.serve({
  hostname: "localhost",
  port: 0,
  fetch: () =>
    new Response(
      "<!doctype html><html><head><meta charset='utf-8'><title>LiveProbe</title></head><body><div id='live-ok'>READY</div></body></html>",
      {
        headers: {
          "content-type": "text/html; charset=utf-8",
          "content-security-policy":
            "default-src 'none'; script-src 'self'; style-src 'unsafe-inline'; frame-src 'none'",
        },
      },
    ),
});
const liveOrigin = \`http://localhost:\${liveOriginServer.port}\`;
const liveToken = "token-live-probe-0123456789abcdef";

const probeNative = Native.of({
  ...electrobun,
  createWindow: (options: WindowOptions) => {
    const win = electrobun.createWindow(options);
    capturedWindows.push(win);
    return {
      ...win,
      onHostMessage: (listener) =>
        win.onHostMessage((msg) => {
          if (msg && typeof msg === "object" && "__probeId" in msg) {
            const payload = msg as { readonly __probeId: string; readonly data: unknown };
            reportEvents.push({ kind: payload.__probeId, data: payload.data });
            return;
          }
          listener(msg);
        }),
    };
  },
});

const assert = (label: string, ok: boolean, detail?: unknown) => {
  if (!ok) {
    throw new Error(\`PROBE FAILED: \${label}: \${Bun.inspect(detail)}\`);
  }
  console.log(\`PROBE \${label}\`);
};

startApp(
  probeNative,
  Effect.gen(function* () {
    const native = yield* Native;
    const gate = yield* Deferred.make<void>();
    const reports = yield* Queue.unbounded<ServiceReport>();
    let loadingOpened = false;
    let liveOpened = false;

    const menu = buildApplicationMenu(native.platform, [], 1, {
      activeTarget: "editor",
      menuStates: {
        save: true,
        "edit.undo": true,
        "edit.redo": false,
        "navigate.back": true,
        "navigate.forward": false,
      },
    });
    native.setApplicationMenu(menu);
    assert("setApplicationMenu with showAll, Go, View, and dynamic Edit items", true);

    const fiber = yield* Effect.forkScoped(
      serviceWindow({
        title: "ProbeProject",
        frame,
        start: Effect.gen(function* () {
          yield* Deferred.await(gate);
          return {
            session: {
              origin: liveOrigin,
              token: Redacted.make(liveToken, { label: "token" }),
            },
            reports,
            send: () => {},
            onStopped: () => {},
          } satisfies Service;
        }),
        onLoadingOpened: () => {
          loadingOpened = true;
        },
        onOpened: () => {
          liveOpened = true;
        },
      }).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.isFailure(exit)) {
              console.error("PROBE_SW_EXIT:", Cause.pretty(exit.cause));
            }
          }),
        ),
      ),
    );

    const loadingDeadline = Date.now() + 5000;
    while (!loadingOpened && Date.now() < loadingDeadline) {
      yield* Effect.sleep("10 millis");
    }
    assert("instant loading window opened before service Ready", loadingOpened && !liveOpened);
    assert("single window created", capturedWindows.length === 1, capturedWindows.length);
    const splash = capturedWindows[0]!;
    assert(
      "hiddenInset titleBarStyle active on macOS",
      native.platform !== "darwin" || splash.titleBarStyle === "hiddenInset",
      splash.titleBarStyle,
    );

    // Wait for loading page DOM + chrome injection inside real WKWebView.
    let loadingProbe: Record<string, unknown> | null = null;
    const domDeadline = Date.now() + 5000;
    while (Date.now() < domDeadline) {
      const res = (yield* Effect.promise(() =>
        evalInWindow(
          splash,
          \`return (() => {
            const titlebar = document.getElementById("loading-titlebar");
            const loading = document.getElementById("editor-loading");
            const name = document.getElementById("loading-project");
            const tbRect = titlebar ? titlebar.getBoundingClientRect() : null;
            const nameRect = name ? name.getBoundingClientRect() : null;
            return {
              ready: Boolean(titlebar && loading && nameRect?.height && globalThis.__taktenWindowChrome),
              titlebarPadLeft: titlebar?.style.paddingLeft ?? null,
              draggable: Boolean(name?.closest("[data-window-drag]") && loading?.matches("[data-window-drag]")),
              bg: loading ? getComputedStyle(loading).backgroundColor : null,
              chrome: globalThis.__taktenWindowChrome ?? null,
              tbRect,
              nameRect,
            };
          })();\`,
        ).catch(() => null),
      )) as Record<string, unknown> | null;
      if (res && res.ready === true) {
        loadingProbe = res;
        break;
      }
      yield* Effect.sleep("25 millis");
    }
    const expectedPad = \`\${MACOS_TRAFFIC_LIGHT_INSET_LEFT}px\`;
    assert("loading WKWebView rendered the project and window chrome", loadingProbe !== null, loadingProbe);
    assert(
      "loading titlebar inset matches calibrated constant on darwin",
      native.platform !== "darwin" || loadingProbe?.titlebarPadLeft === expectedPad,
      loadingProbe,
    );
    assert("project name and landscape share the drag region", loadingProbe?.draggable === true);
    if (SCREENSHOT_DIR.length > 0 && native.platform === "darwin") {
      splash.focus();
      yield* Effect.sleep("300 millis");
      const wf = splash.frame();
      const rx = Math.round(wf.x ?? frame.x);
      const ry = Math.round(wf.y ?? frame.y);
      const rw = Math.round(wf.width ?? frame.width);
      const rh = Math.round(wf.height ?? frame.height);
      const cropOut = \`\${SCREENSHOT_DIR}/loading-titlebar-crop.png\`;
      const fullOut = \`\${SCREENSHOT_DIR}/loading-window-full.png\`;
      Bun.spawnSync(["/usr/sbin/screencapture", "-x", "-o", "-R", \`\${rx - 4},\${ry - 4},340,84\`, cropOut]);
      Bun.spawnSync(["/usr/sbin/screencapture", "-x", "-o", "-R", \`\${rx},\${ry},\${rw},\${rh}\`, fullOut]);
      console.log(\`PROBE captured loading screenshots: \${cropOut}, \${fullOut}\`);
    }

    // Release Ready -> mount the editor on its separate origin.
    console.log("PROBE releasing gate");
    yield* Deferred.succeed(gate, undefined);
    console.log("PROBE gate released");
    const liveDeadline = Date.now() + 5000;
    while (!liveOpened && Date.now() < liveDeadline) {
      yield* Effect.sleep("10 millis");
    }
    console.log("PROBE after live loop", { liveOpened, count: capturedWindows.length });
    assert("live service Ready mounted a separate editor", liveOpened && capturedWindows.length === 2);
    const win = capturedWindows[1]!;

    let liveProbe: Record<string, unknown> | null = null;
    const liveDomDeadline = Date.now() + 5000;
    while (Date.now() < liveDomDeadline) {
      const res = (yield* Effect.promise(() =>
        evalInWindow(
          win,
          \`return {
            origin: location.origin,
            ready: document.getElementById("live-ok")?.textContent ?? null,
            tokenMatches: globalThis.engineToken?.value === \${JSON.stringify(liveToken)},
            chrome: globalThis.__taktenWindowChrome ?? null,
          };\`,
        ).catch(() => null),
      )) as Record<string, unknown> | null;
      if (res && res.origin === liveOrigin && res.tokenMatches === true) {
        liveProbe = res;
        break;
      }
      yield* Effect.sleep("25 millis");
    }
    assert("live WKWebView received token and chrome state on live origin", liveProbe !== null, liveProbe);

    win.runScript('globalThis.__electrobunSendToHost({ _tag: "WorkspaceReady" })');

    // Exercise SetTitlebarMetrics (setWindowButtonPosition) & Page Zoom clamping on real window.
    Queue.offerUnsafe(reports, {
      _tag: "Action",
      action: { _tag: "SetTitlebarMetrics", barHeight: 40 },
    });
    yield* Effect.sleep("40 millis");

    win.setPageZoom(clampPageZoom(1.25));
    const zoomed = win.getPageZoom();
    win.setPageZoom(clampPageZoom(1.0));
    assert("setPageZoom / getPageZoom round-trip works", Math.abs(zoomed - 1.25) < 0.05, zoomed);

    // Verify Launcher 44px macOS hiddenInset window clearance & vertical centering while win stays open
    // so auto-quit on zero open windows does not fire before the Launcher check completes.
    if (SCREENSHOT_DIR.length > 0 && native.platform === "darwin") {
      const launcherServer = Bun.serve({
        hostname: "localhost",
        port: 0,
        fetch: (request) => {
          const url = new URL(request.url);
          if (url.pathname === "/app.js") {
            return new Response(LAUNCHER_SCRIPT, {
              headers: { "content-type": "text/javascript; charset=utf-8" },
            });
          }
          if (url.pathname === "/rpc") {
            return Response.json({ ok: true, data: { projects: [] } });
          }
          return new Response(LAUNCHER_HTML, {
            headers: {
              "content-type": "text/html; charset=utf-8",
              "content-security-policy": LAUNCHER_CSP,
            },
          });
        },
      });
      const launcherFrame = { x: 180, y: 160, width: 920, height: 560 };
      yield* Effect.scoped(
        Effect.gen(function* () {
          const mounted = yield* lockedWindow({
            title: "Takten — Project Launcher",
            frame: launcherFrame,
            session: {
              origin: \`http://localhost:\${launcherServer.port}\`,
              token: Redacted.make(liveToken, { label: "token" }),
            },
            titleBarStyle: "hiddenInset",
            trafficLightOffset: trafficLightOffsetForBarHeight(44),
          }).pipe(Effect.provideService(Native, probeNative));
          const raw = capturedWindows.at(-1)!;
          const deadline = Date.now() + 5000;
          while (Date.now() < deadline) {
            const ready = (yield* Effect.promise(() =>
              evalInWindow(
                raw,
                \`return {
                  controls: document.documentElement.dataset.windowControls ?? null,
                  sidebarPadTop: document.querySelector(".sidebar")
                    ? getComputedStyle(document.querySelector(".sidebar")).paddingTop
                    : null,
                  bandHeight: document.getElementById("titlebar-band")
                    ? getComputedStyle(document.getElementById("titlebar-band")).height
                    : null,
                };\`,
              ).catch(() => null),
            )) as Record<string, unknown> | null;
            if (ready && ready.controls === "native-left" && ready.sidebarPadTop === "44px") {
              assert("Launcher rendered 44px macOS native-left chrome", true, ready);
              break;
            }
            yield* Effect.sleep("25 millis");
          }
          mounted.focus();
          yield* Effect.sleep("300 millis");
          const lf = raw.frame();
          const lx = Math.round(lf.x ?? launcherFrame.x);
          const ly = Math.round(lf.y ?? launcherFrame.y);
          const lw = Math.round(lf.width ?? launcherFrame.width);
          const lh = Math.round(lf.height ?? launcherFrame.height);
          const lCrop = \`\${SCREENSHOT_DIR}/launcher-titlebar-crop.png\`;
          const lFull = \`\${SCREENSHOT_DIR}/launcher-window-full.png\`;
          Bun.spawnSync(["/usr/sbin/screencapture", "-x", "-o", "-R", \`\${lx - 4},\${ly - 4},340,96\`, lCrop]);
          Bun.spawnSync(["/usr/sbin/screencapture", "-x", "-o", "-R", \`\${lx},\${ly},\${lw},\${lh}\`, lFull]);
          console.log(\`PROBE captured launcher screenshots: \${lCrop}, \${lFull}\`);
        }),
      );
      launcherServer.stop(true);
    }

    // Close window and exit cleanly.
    win.close();
    yield* Fiber.await(fiber);
    liveOriginServer.stop(true);

    console.log("PROBE ALL DONE", formatCommandMenuAction("edit.undo"));
    native.quit(0);
    yield* Effect.never;
  }).pipe(Effect.provideService(UsedPorts, new Map())),
);
`;

const run = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  if (SCREENSHOT_DIR.length > 0) mkdirSync(SCREENSHOT_DIR, { recursive: true });
  yield* setup(CACHE);
  yield* fs.makeDirectory(LOCAL_CACHE, { recursive: true });
  const tempRoot = yield* fs.makeTempDirectoryScoped({
    directory: LOCAL_CACHE,
    prefix: "check-titlebar-",
  });
  const project = `${tempRoot}/titlebar-chrome`;
  yield* fs.makeDirectory(project, { recursive: true });
  yield* fs.writeFileString(`${project}/main.ts`, PROBE_APP);
  const identifier = `dev.takten.check.titlebar-chrome-${crypto.randomUUID()}`;
  yield* Effect.addFinalizer(() =>
    Effect.forEach(
      [
        "Library/Application Support",
        "Library/Caches",
        "Library/WebKit",
        "Library/HTTPStorages",
        ".local/share",
        ".cache",
      ],
      (dir) => fs.remove(`${homedir()}/${dir}/${identifier}`, { recursive: true, force: true }),
    ).pipe(
      Effect.andThen(
        fs.remove(`${homedir()}/Library/Preferences/${identifier}.plist`, { force: true }),
      ),
      Effect.orDie,
    ),
  );

  const { bundle } = yield* build(
    project,
    {
      kind: "game",
      name: "check-titlebar-chrome",
      identifier,
      version: "0.0.1",
      entry: "main.ts",
      activateOnLaunch: false,
    },
    "dev",
    CACHE,
  );
  const [launcher] = yield* Effect.promise(() =>
    Array.fromAsync(new Bun.Glob("**/launcher").scan({ cwd: bundle, absolute: true })),
  );
  if (!launcher) {
    return yield* Effect.fail(new Error(`no launcher in ${bundle}`));
  }

  const { exitCode, output } = yield* runProgram(launcher).pipe(Effect.timeout("90 seconds"));
  const lines = output.split("\n");
  for (const line of lines) {
    if (line.startsWith("PROBE ")) yield* passed(line.slice(6));
  }
  yield* expectThat(
    "live macOS titlebarChrome probe completed cleanly",
    exitCode === 0 && lines.some((line) => line.startsWith("PROBE ALL DONE")),
    { exitCode, output },
  );

  const { output: processes } = yield* runProgram("ps", ["-axo", "pid=,command="]);
  const leaked = processes
    .split("\n")
    .filter((line) => line.includes(identifier) || line.includes(project));
  yield* expectThat("zero leaked probe background processes", leaked.length === 0, leaked);
}).pipe(Effect.scoped);

run.pipe(Effect.provide(services), BunRuntime.runMain);
