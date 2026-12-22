import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, symlinkSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { runTest } from "@takten/core/testing";
import { LoopbackUrl } from "@takten/session/loopback";
import { Duration, Effect, Fiber, Layer, Queue, Redacted, Schema } from "effect";
import { TestClock } from "effect/testing";

import type { ShellMessage } from "../protocol";
import { configFiles } from "../toolchain/config";
import { startApp } from "./app";
import {
  ACTION_CLOSE_WINDOW,
  ACTION_OPEN_LAUNCHER,
  ACTION_VIEW_ZOOM_IN,
  ACTION_VIEW_ZOOM_OUT,
  ACTION_VIEW_ZOOM_RESET,
  buildApplicationMenu,
  formatCommandMenuAction,
  runEditorShell,
} from "./editorShell";
import { Native, type MenuItem } from "./native";
import { type Service, type ServiceReport } from "./service";
import { UsedPorts } from "./serviceWindow";
import {
  loadShellState,
  parseOpenUrlPath,
  resolveEditorServiceEntry,
  resolveInitialProjectPaths,
  resolveWindowFrame,
  type SavedFrame,
} from "./state";
import { fakeNative, type FakeNativeOptions, type FakeWindow } from "./testing/fakeNative";

const settled = Effect.repeat(Effect.yieldNow, { times: 250 });

const until = async (done: () => boolean, timeoutMs = 15_000) => {
  const end = Date.now() + timeoutMs;
  while (!done() && Date.now() < end) await Bun.sleep(2);
  expect(done()).toBe(true);
};

interface MockServiceHandle {
  readonly dir: string;
  readonly port: number;
  readonly reports: Queue.Queue<ServiceReport>;
  readonly sent: ShellMessage[];
  stop(): void;
}

function createMockServiceFactory(
  portAndTokenFor?: (dir: string, callIndex: number) => { port: number; token: string },
) {
  let nextPort = 6100;
  let calls = 0;
  const started: MockServiceHandle[] = [];
  const startProjectService = (dir: string) =>
    Effect.gen(function* () {
      const idx = calls++;
      const assigned = portAndTokenFor?.(dir, idx) ?? {
        port: nextPort++,
        token: `token-mock-service-${nextPort}`,
      };
      const reports = yield* Queue.unbounded<ServiceReport>();
      const sent: ShellMessage[] = [];
      const listeners: (() => void)[] = [];
      const handle: MockServiceHandle = {
        dir,
        port: assigned.port,
        reports,
        sent,
        stop: () => listeners.forEach((listener) => listener()),
      };
      started.push(handle);
      const service: Service = {
        session: {
          origin: `http://localhost:${assigned.port}`,
          token: Redacted.make(assigned.token, { label: "token" }),
        },
        reports,
        send: (msg) => {
          sent.push(msg);
        },
        onStopped: (listener) => {
          listeners.push(listener);
        },
      };
      return service;
    });
  return { started, startProjectService };
}

function flattenMenuActions(items: readonly MenuItem[]): string[] {
  const actions: string[] = [];
  for (const item of items) {
    if (item.type === "separator") continue;
    if (item.action) actions.push(item.action);
    if (item.submenu) actions.push(...flattenMenuActions(item.submenu));
  }
  return actions;
}

function flattenMenuRoles(items: readonly MenuItem[]): string[] {
  const roles: string[] = [];
  for (const item of items) {
    if (item.type === "separator") continue;
    if (item.role) roles.push(item.role);
    if (item.submenu) roles.push(...flattenMenuRoles(item.submenu));
  }
  return roles;
}

let tmpRoot: string;
beforeAll(async () => {
  tmpRoot = await mkdtemp(join(tmpdir(), "takten-desktop-shell-"));
});
afterAll(() => rm(tmpRoot, { recursive: true, force: true }));

async function makeProjectDir(name: string): Promise<string> {
  const dir = join(tmpRoot, name);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function runShellSession(
  nativeOptions: FakeNativeOptions,
  shellConfig: {
    readonly stateFile: string;
    readonly pendingOpenUrls?: string[];
    readonly initialPaths?: readonly string[];
    readonly saveTimeout?: Duration.Duration;
    readonly usedPorts?: Map<string, string>;
    readonly portAndTokenFor?: (dir: string, callIndex: number) => { port: number; token: string };
  },
  steps: (ctx: {
    readonly shell: ReturnType<typeof fakeNative>;
    readonly services: ReturnType<typeof createMockServiceFactory>;
    readonly emitOpenUrl: (url: string) => void;
  }) => Effect.Effect<void>,
) {
  const shell = fakeNative({
    ...nativeOptions,
    configDir: nativeOptions.configDir ?? dirname(shellConfig.stateFile),
  });
  const services = createMockServiceFactory(shellConfig.portAndTokenFor);
  let openUrlListener: ((url: string) => void) | null = null;
  const emitOpenUrl = (url: string) => openUrlListener?.(url);

  await runTest(
    Effect.gen(function* () {
      const fiber = yield* Effect.forkScoped(
        runEditorShell({
          pendingOpenUrls: shellConfig.pendingOpenUrls ?? [],
          onOpenUrl: (listener) => {
            openUrlListener = listener;
            return () => {
              if (openUrlListener === listener) openUrlListener = null;
            };
          },
          initialPaths: shellConfig.initialPaths ?? [],
          startProjectService: services.startProjectService,
          stateFile: shellConfig.stateFile,
          ...(shellConfig.saveTimeout !== undefined && { saveTimeout: shellConfig.saveTimeout }),
        }),
      );
      yield* settled;
      yield* steps({ shell, services, emitOpenUrl });
      yield* settled;
      yield* Fiber.interrupt(fiber);
    }).pipe(Effect.provideService(UsedPorts, shellConfig.usedPorts ?? new Map())),
    Layer.succeed(Native, shell.native),
  );
  return { shell, services };
}

test("main.ts registers cold-launch open-url synchronously before startApp and before any microtask tick", async () => {
  const mainEntry = join(import.meta.dir, "main.ts");
  const appModule = join(import.meta.dir, "app.ts");
  const harness = `
    const order = [];
    let microtaskFiredBeforeOpenUrl = false;
    let openUrlRegistered = false;
    let firstImportTickScheduled = false;
    let capturedColdUrl = null;
    let capturedPendingUrls = null;

    const scheduleMicrotaskProbe = () => {
      if (firstImportTickScheduled) return;
      firstImportTickScheduled = true;
      queueMicrotask(() => {
        if (!openUrlRegistered) microtaskFiredBeforeOpenUrl = true;
      });
    };

    Bun.plugin({
      name: "cold-launch-probe",
      setup(build) {
        build.onResolve({ filter: /^electrobun\\// }, (args) => ({
          path: args.path,
          namespace: "eb-cold-stub",
        }));
        build.onLoad({ filter: /.*/, namespace: "eb-cold-stub" }, (args) => {
          if (args.path === "electrobun/main/events") {
            return {
              loader: "js",
              contents: \`
                globalThis.__probeSchedule();
                export default {
                  on(name, listener) {
                    globalThis.__probeEventOn(name, listener);
                  },
                  off() {},
                };
              \`,
            };
          }
          return {
            loader: "js",
            contents: \`
              globalThis.__probeSchedule();
              export default {};
              export const setApplicationMenu = () => {};
              export class BrowserWindow {}
              export const isSupported = () => false;
              export const on = () => {};
              export const setMenu = () => {};
              export const setProgress = () => {};
              export const Screen = { getAllDisplays: () => [], getPrimaryDisplay: () => null };
              export const openFileDialog = async () => [];
              export const paths = { config: "/tmp" };
              export const quit = () => {};
              export const showItemInFolder = () => {};
              export const showMessageBox = async () => ({ response: 0 });
            \`,
          };
        });
        build.onLoad({ filter: /\\/app\\.ts$/ }, (args) => {
          if (args.path !== ${JSON.stringify(appModule)}) return undefined;
          return {
            loader: "js",
            contents: \`
              import { Context } from "effect";
              export class QuitChecks extends Context.Reference("@takten/desktop/QuitChecks", {
                defaultValue: () => new Set(),
              }) {}
              export function startApp(_native, _shell) {
                globalThis.__probeStartApp();
              }
            \`,
          };
        });
      },
    });

    globalThis.__probeSchedule = scheduleMicrotaskProbe;
    globalThis.__probeEventOn = (name, listener) => {
      order.push("events.on:" + name);
      if (name === "open-url") {
        openUrlRegistered = true;
        listener({ data: { url: "file:///tmp/cold-launch-project" } });
        capturedColdUrl = "file:///tmp/cold-launch-project";
      }
    };
    globalThis.__probeStartApp = () => {
      order.push("startApp");
    };

    await import(${JSON.stringify(mainEntry)});
    const state = await import(${JSON.stringify(join(import.meta.dir, "state.ts"))});
    capturedPendingUrls = [...state.coldLaunchOpenUrls];

    console.log(JSON.stringify({
      order,
      openUrlRegistered,
      microtaskFiredBeforeOpenUrl,
      capturedColdUrl,
      capturedPendingUrls,
    }));
  `;

  const proc = Bun.spawn([process.execPath, "-e", harness], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exitCode).toBe(0);

  const result = JSON.parse(stdout.trim()) as {
    readonly order: readonly string[];
    readonly openUrlRegistered: boolean;
    readonly microtaskFiredBeforeOpenUrl: boolean;
    readonly capturedColdUrl: string | null;
    readonly capturedPendingUrls: readonly string[];
  };
  expect(result.openUrlRegistered).toBe(true);
  expect(result.microtaskFiredBeforeOpenUrl).toBe(false);
  expect(result.order).toEqual(["events.on:open-url", "startApp"]);
  expect(result.capturedPendingUrls).toEqual(["file:///tmp/cold-launch-project"]);
});

test("trust gate blocks untrusted projects without reading inside them and remembers approved realpaths (including symlinks)", async () => {
  const projectDir = await makeProjectDir("trust-project");
  const symlinkDir = join(tmpRoot, "trust-project-link");
  symlinkSync(projectDir, symlinkDir);
  const stateFile = join(tmpRoot, "state-trust.json");

  // 1. Refusing trust never spawns a service, never writes into project, and does not persist trust.
  const refused = await runShellSession(
    { ask: () => false },
    { stateFile, initialPaths: [projectDir] },
    () => Effect.void,
  );
  expect(refused.shell.questions).toHaveLength(1);
  expect(refused.services.started).toHaveLength(0);
  expect(refused.shell.windows).toHaveLength(0);
  expect(await readdir(projectDir)).toEqual([]);
  expect(existsSync(stateFile)).toBe(false);

  // 2. Approving trust persists canonical realpath; opening via symlink reuses persisted trust with zero prompt.
  const approved = await runShellSession(
    { ask: () => true },
    { stateFile, initialPaths: [projectDir] },
    ({ shell }) =>
      Effect.sync(() => {
        expect(shell.windows).toHaveLength(1);
      }),
  );
  expect(approved.shell.questions).toHaveLength(1);
  expect(approved.services.started).toHaveLength(1);
  expect(await readdir(projectDir)).toEqual([]);

  const viaSymlink = await runShellSession(
    { ask: () => false },
    { stateFile, initialPaths: [symlinkDir] },
    ({ shell }) =>
      Effect.sync(() => {
        expect(shell.windows).toHaveLength(1);
      }),
  );
  expect(viaSymlink.shell.questions).toHaveLength(0);
  expect(viaSymlink.services.started).toHaveLength(1);
  expect(viaSymlink.services.started[0]!.dir).toBe(approved.services.started[0]!.dir);
}, 15_000);

test("open-url accepts only canonical file:// directories without query/fragment and falls back to folder picker on invalid values", async () => {
  const projectDir = await makeProjectDir("open-url-project");
  const regularFile = join(tmpRoot, "not-a-dir.txt");
  await Bun.write(regularFile, "hello");
  const validUrl = pathToFileURL(projectDir).href;

  expect(parseOpenUrlPath("https://example.com/project")).toBeNull();
  expect(parseOpenUrlPath("not a url")).toBeNull();
  expect(parseOpenUrlPath("file://remote-host/share")).toBeNull();
  expect(parseOpenUrlPath(`file:${projectDir}`)).toBeNull();
  expect(parseOpenUrlPath(`${validUrl}?from=finder`)).toBeNull();
  expect(parseOpenUrlPath(`${validUrl}#section`)).toBeNull();
  expect(parseOpenUrlPath(`${validUrl}?`)).toBeNull();
  expect(parseOpenUrlPath(`${validUrl}#`)).toBeNull();
  expect(parseOpenUrlPath(pathToFileURL(regularFile).href)).toBeNull();
  expect(parseOpenUrlPath(pathToFileURL(join(tmpRoot, "does-not-exist")).href)).toBeNull();
  expect(parseOpenUrlPath(validUrl)).not.toBeNull();

  // Valid buffered cold-launch open-url opens project directly without folder picker.
  const stateFile = join(tmpRoot, "state-open-url.json");
  const coldLaunch = await runShellSession(
    { ask: () => true },
    { stateFile, pendingOpenUrls: [validUrl] },
    ({ shell }) =>
      Effect.sync(() => {
        expect(shell.chooseDirectoryCalls).toBe(0);
        expect(shell.windows).toHaveLength(1);
      }),
  );
  expect(coldLaunch.services.started).toHaveLength(1);

  // Non-canonical `file:/...`, query/fragment URLs, and missing targets all fall back to folder picker.
  const fallback = await runShellSession(
    { ask: () => true, chooseDirectory: () => projectDir },
    {
      stateFile,
      pendingOpenUrls: [`file:${projectDir}`],
    },
    ({ shell, emitOpenUrl }) =>
      Effect.gen(function* () {
        expect(shell.chooseDirectoryCalls).toBe(1);
        expect(shell.windows).toHaveLength(1);
        emitOpenUrl(`${validUrl}?extra=1`);
        yield* settled;
        expect(shell.chooseDirectoryCalls).toBe(2);
        emitOpenUrl(`${validUrl}#frag`);
        yield* settled;
        expect(shell.chooseDirectoryCalls).toBe(3);
      }),
  );
  expect(fallback.services.started).toHaveLength(1);
});

test("will-close intercepts unsaved changes and ignores stale late Saved replies from earlier timed-out Save requests", async () => {
  const projectDir = await makeProjectDir("unsaved-project");
  const stateFile = join(tmpRoot, "state-unsaved.json");
  let nextChoice = 2; // Cancel

  await runShellSession(
    {
      ask: () => true,
      choose: (question) => {
        for (const button of question.buttons) {
          expect(button).not.toContain(",");
        }
        return nextChoice;
      },
    },
    { stateFile, initialPaths: [projectDir], saveTimeout: Duration.millis(80) },
    ({ shell, services }) =>
      Effect.gen(function* () {
        const win = shell.windows[0]!;
        const svc = services.started[0]!;

        Queue.offerUnsafe(svc.reports, { _tag: "Unsaved", unsaved: true });
        yield* settled;
        expect(win.title).toContain("•");

        // 1. Cancel (index 2): stays open, no Save sent
        nextChoice = 2;
        win.requestClose();
        yield* settled;
        expect(win.isOpen).toBe(true);
        expect(svc.sent).toEqual([]);

        // 2. Save (index 0, requestId 1), service replies complete: false -> stays open
        nextChoice = 0;
        win.requestClose();
        yield* settled;
        expect(svc.sent).toEqual([{ _tag: "Save", requestId: 1 }]);
        Queue.offerUnsafe(svc.reports, { _tag: "Saved", requestId: 1, complete: false });
        yield* settled;
        expect(win.isOpen).toBe(true);

        // 3. Save (index 0, requestId 2), times out with no reply -> stays open
        win.requestClose();
        yield* settled;
        expect(svc.sent.at(-1)).toEqual({ _tag: "Save", requestId: 2 });
        yield* TestClock.adjust("100 millis");
        yield* settled;
        expect(win.isOpen).toBe(true);

        // 4. User retries Save (requestId 3); late Saved for requestId 2 arrives -> MUST NOT close window!
        win.requestClose();
        yield* settled;
        expect(svc.sent.at(-1)).toEqual({ _tag: "Save", requestId: 3 });
        Queue.offerUnsafe(svc.reports, { _tag: "Saved", requestId: 2, complete: true });
        yield* settled;
        expect(win.isOpen).toBe(true);

        // 5. Matching Saved for requestId 3 arrives -> window closes cleanly
        Queue.offerUnsafe(svc.reports, { _tag: "Saved", requestId: 3, complete: true });
        yield* settled;
        expect(win.isOpen).toBe(false);
      }),
  );

  // 6. Don't Save (index 1): closes immediately without sending Save
  await runShellSession(
    { ask: () => true, choose: () => 1 },
    { stateFile, initialPaths: [projectDir] },
    ({ shell, services }) =>
      Effect.gen(function* () {
        const win = shell.windows[0]!;
        const svc = services.started[0]!;
        Queue.offerUnsafe(svc.reports, { _tag: "Unsaved", unsaved: true });
        yield* settled;
        win.requestClose();
        yield* settled;
        expect(svc.sent).toEqual([]);
        expect(win.isOpen).toBe(false);
      }),
  );
});

test("app quit (file:quit and OS before-quit) confirms unsaved windows before disposing runtime", async () => {
  const projectDir = await makeProjectDir("quit-unsaved-project");
  const stateFile = join(tmpRoot, "state-quit-unsaved.json");
  let nextChoice = 2; // Cancel

  const shell = fakeNative({
    platform: "darwin",
    configDir: tmpRoot,
    ask: () => true,
    choose: () => nextChoice,
  });
  const services = createMockServiceFactory();

  startApp(
    shell.native,
    runEditorShell({
      pendingOpenUrls: [],
      initialPaths: [projectDir],
      startProjectService: services.startProjectService,
      stateFile,
      saveTimeout: Duration.seconds(2),
    }),
  );

  await until(() => shell.windows.length === 1 && services.started.length === 1);
  const win = shell.windows[0]!;
  const svc = services.started[0]!;

  Queue.offerUnsafe(svc.reports, { _tag: "Unsaved", unsaved: true });
  await until(() => win.title.includes("•"));

  // 1. file:quit with Cancel keeps window and app alive.
  nextChoice = 2;
  shell.triggerMenu("file:quit");
  await until(() => shell.choices.length === 1);
  await Bun.sleep(20);
  expect(win.isOpen).toBe(true);
  expect(shell.exitCodes).toEqual([]);
  expect(svc.sent).toEqual([]);

  // 2. OS before-quit with Save that fails (complete: false) vetoes quit and keeps app running.
  nextChoice = 0;
  shell.triggerBeforeQuit();
  await until(() => svc.sent.length === 1);
  expect(svc.sent[0]).toEqual({ _tag: "Save", requestId: 1 });
  Queue.offerUnsafe(svc.reports, { _tag: "Saved", requestId: 1, complete: false });
  await Bun.sleep(30);
  expect(win.isOpen).toBe(true);
  expect(shell.exitCodes).toEqual([]);

  // 3. OS before-quit with Save that succeeds (complete: true) closes window and quits with exit code 0.
  shell.triggerBeforeQuit();
  await until(() => svc.sent.length === 2);
  expect(svc.sent[1]).toEqual({ _tag: "Save", requestId: 2 });
  Queue.offerUnsafe(svc.reports, { _tag: "Saved", requestId: 2, complete: true });
  await until(() => shell.exitCodes.length === 1);
  expect(win.isOpen).toBe(false);
  expect(shell.exitCodes).toEqual([0]);
});

test("multi-window app quit uses two-phase confirmation: if a later window cancels, earlier windows stay open", async () => {
  const projectA = await makeProjectDir("quit-multi-a");
  const projectB = await makeProjectDir("quit-multi-b");
  const stateFile = join(tmpRoot, "state-quit-multi.json");
  const choiceQueue: number[] = [];

  const shell = fakeNative({
    platform: "darwin",
    configDir: tmpRoot,
    ask: () => true,
    choose: () => choiceQueue.shift() ?? 2,
  });
  const services = createMockServiceFactory();

  startApp(
    shell.native,
    runEditorShell({
      pendingOpenUrls: [],
      initialPaths: [projectA, projectB],
      startProjectService: services.startProjectService,
      stateFile,
      saveTimeout: Duration.seconds(2),
    }),
  );

  await until(() => shell.windows.length === 2 && services.started.length === 2);
  const [winA, winB] = shell.windows as [FakeWindow, FakeWindow];
  const [svcA, svcB] = services.started as [MockServiceHandle, MockServiceHandle];

  Queue.offerUnsafe(svcA.reports, { _tag: "Unsaved", unsaved: true });
  Queue.offerUnsafe(svcB.reports, { _tag: "Unsaved", unsaved: true });
  await until(() => winA.title.includes("•") && winB.title.includes("•"));

  // Attempt 1: Window A chooses Don't Save (1), Window B chooses Cancel (2) -> BOTH windows stay open!
  choiceQueue.push(1, 2);
  shell.triggerBeforeQuit();
  await until(() => shell.choices.length === 2);
  await Bun.sleep(30);
  expect(winA.isOpen).toBe(true);
  expect(winB.isOpen).toBe(true);
  expect(shell.exitCodes).toEqual([]);

  // Window A must STILL intercept a direct close because its unsaved state was not discarded.
  choiceQueue.push(2); // Cancel
  winA.requestClose();
  await until(() => shell.choices.length === 3);
  await Bun.sleep(20);
  expect(winA.isOpen).toBe(true);

  // Attempt 2: Window A chooses Save (0, succeeds), Window B chooses Cancel (2) -> BOTH stay open!
  choiceQueue.push(0, 2);
  shell.triggerBeforeQuit();
  await until(() => svcA.sent.length === 1);
  expect(svcA.sent[0]).toEqual({ _tag: "Save", requestId: 1 });
  Queue.offerUnsafe(svcA.reports, { _tag: "Saved", requestId: 1, complete: true });
  await until(() => shell.choices.length === 5);
  await Bun.sleep(30);
  expect(winA.isOpen).toBe(true);
  expect(winB.isOpen).toBe(true);
  expect(shell.exitCodes).toEqual([]);

  // Attempt 3: Window A is now clean (no prompt), Window B chooses Don't Save (1) -> BOTH close and app quits 0!
  choiceQueue.push(1);
  shell.triggerBeforeQuit();
  await until(() => shell.exitCodes.length === 1);
  expect(winA.isOpen).toBe(false);
  expect(winB.isOpen).toBe(false);
  expect(shell.exitCodes).toEqual([0]);
});

test("multi-window app quit re-checks windows that become newly dirty while another window is confirming", async () => {
  const projectA = await makeProjectDir("quit-redirty-a");
  const projectB = await makeProjectDir("quit-redirty-b");
  const stateFile = join(tmpRoot, "state-quit-redirty.json");
  const choiceQueue: number[] = [];

  const shell = fakeNative({
    platform: "darwin",
    configDir: tmpRoot,
    ask: () => true,
    choose: () => choiceQueue.shift() ?? 2,
  });
  const services = createMockServiceFactory();

  startApp(
    shell.native,
    runEditorShell({
      pendingOpenUrls: [],
      initialPaths: [projectA, projectB],
      startProjectService: services.startProjectService,
      stateFile,
      saveTimeout: Duration.seconds(2),
    }),
  );

  await until(() => shell.windows.length === 2 && services.started.length === 2);
  const [winA, winB] = shell.windows as [FakeWindow, FakeWindow];
  const [svcA, svcB] = services.started as [MockServiceHandle, MockServiceHandle];

  // Window A starts clean; Window B is dirty.
  Queue.offerUnsafe(svcB.reports, { _tag: "Unsaved", unsaved: true });
  await until(() => winB.title.includes("•"));

  // Trigger quit: A passes cleanly (epoch 0), B chooses Save (0), and while B is saving, A becomes newly dirty!
  // Next prompt MUST be for A's new edit; choosing Cancel (2) keeps BOTH A and B open!
  choiceQueue.push(0, 2);
  shell.triggerBeforeQuit();
  await until(() => svcB.sent.length === 1);
  expect(svcB.sent[0]).toEqual({ _tag: "Save", requestId: 1 });

  // Window A becomes dirty while B's Save is in flight.
  Queue.offerUnsafe(svcA.reports, { _tag: "Unsaved", unsaved: true });
  await until(() => winA.title.includes("•"));

  // Now B finishes saving; quit must re-prompt for A instead of blindly closing A!
  Queue.offerUnsafe(svcB.reports, { _tag: "Saved", requestId: 1, complete: true });
  await until(() => shell.choices.length === 2);
  await Bun.sleep(30);
  expect(winA.isOpen).toBe(true);
  expect(winB.isOpen).toBe(true);
  expect(shell.exitCodes).toEqual([]);

  // Now quit again and approve A (Don't Save); B is clean -> both close and quit 0!
  choiceQueue.push(1);
  shell.triggerBeforeQuit();
  await until(() => shell.exitCodes.length === 1);
  expect(winA.isOpen).toBe(false);
  expect(winB.isOpen).toBe(false);
  expect(shell.exitCodes).toEqual([0]);
});

test("multi-window app quit re-prompts an already-dirty window if it receives a second edit while another window is confirming", async () => {
  const projectA = await makeProjectDir("quit-still-dirty-a");
  const projectB = await makeProjectDir("quit-still-dirty-b");
  const stateFile = join(tmpRoot, "state-quit-still-dirty.json");
  const choiceQueue: number[] = [];

  const shell = fakeNative({
    platform: "darwin",
    configDir: tmpRoot,
    ask: () => true,
    choose: () => choiceQueue.shift() ?? 2,
  });
  const services = createMockServiceFactory();

  startApp(
    shell.native,
    runEditorShell({
      pendingOpenUrls: [],
      initialPaths: [projectA, projectB],
      startProjectService: services.startProjectService,
      stateFile,
      saveTimeout: Duration.seconds(2),
    }),
  );

  await until(() => shell.windows.length === 2 && services.started.length === 2);
  const [winA, winB] = shell.windows as [FakeWindow, FakeWindow];
  const [svcA, svcB] = services.started as [MockServiceHandle, MockServiceHandle];

  // Both A and B start dirty at revision 1.
  Queue.offerUnsafe(svcA.reports, { _tag: "Unsaved", unsaved: true, revision: 1 });
  Queue.offerUnsafe(svcB.reports, { _tag: "Unsaved", unsaved: true, revision: 1 });
  await until(() => winA.title.includes("•") && winB.title.includes("•"));

  // Quit: A chooses Don't Save (1) for revision 1, B chooses Save (0); while B is saving,
  // A gets a second edit (revision 2, still unsaved: true!).
  // After B finishes saving, quit MUST re-prompt A; choosing Cancel (2) keeps BOTH open!
  choiceQueue.push(1, 0, 2);
  shell.triggerBeforeQuit();
  await until(() => svcB.sent.length === 1);
  expect(svcB.sent[0]).toEqual({ _tag: "Save", requestId: 1 });

  Queue.offerUnsafe(svcA.reports, { _tag: "Unsaved", unsaved: true, revision: 2 });
  await Bun.sleep(10);
  Queue.offerUnsafe(svcB.reports, { _tag: "Saved", requestId: 1, complete: true });

  await until(() => shell.choices.length === 3);
  await Bun.sleep(30);
  expect(winA.isOpen).toBe(true);
  expect(winB.isOpen).toBe(true);
  expect(shell.exitCodes).toEqual([]);

  // Next quit: A approves Don't Save (1) for revision 2, B is clean -> both close and quit 0!
  choiceQueue.push(1);
  shell.triggerBeforeQuit();
  await until(() => shell.exitCodes.length === 1);
  expect(winA.isOpen).toBe(false);
  expect(winB.isOpen).toBe(false);
  expect(shell.exitCodes).toEqual([0]);
});

test("window frame persists per project in user config dir and recenters when saved frame is off-screen", async () => {
  const projectDir = await makeProjectDir("frame-project");
  const stateFile = join(tmpRoot, "state-frame.json");
  const movedFrame: SavedFrame = { x: 240, y: 120, width: 1020, height: 700 };

  await runShellSession(
    { ask: () => true },
    { stateFile, initialPaths: [projectDir] },
    ({ shell }) =>
      Effect.gen(function* () {
        const win = shell.windows[0]!;
        win.place = movedFrame;
        win.requestClose();
        yield* settled;
      }),
  );

  // Nothing written inside project directory; frame persisted in user config state file.
  expect(await readdir(projectDir)).toEqual([]);
  const savedState = loadShellState(stateFile);
  const canonicalDir = savedState.trustedProjects[0]!;
  expect(savedState.windowFrames[canonicalDir]).toEqual(movedFrame);

  // Reopening on same display restores exact saved frame.
  await runShellSession(
    { ask: () => false },
    { stateFile, initialPaths: [projectDir] },
    ({ shell }) =>
      Effect.sync(() => {
        expect(shell.windows[0]!.options.frame).toEqual(movedFrame);
      }),
  );

  // Saved frame on a disconnected monitor falls back to centered primary display workArea.
  const primary = { x: 0, y: 25, width: 1440, height: 875 };
  const recentered = resolveWindowFrame(
    { x: 3200, y: 100, width: 1020, height: 700 },
    [primary],
    primary,
  );
  expect(recentered).toEqual({ x: 80, y: 63, width: 1280, height: 800 });

  // Reopening with a smaller/different display list where movedFrame is off-screen recenters automatically.
  const smallDisplay = { x: -1200, y: 0, width: 1000, height: 700 };
  await runShellSession(
    {
      ask: () => false,
      displays: () => [smallDisplay],
      primaryDisplay: () => smallDisplay,
    },
    { stateFile, initialPaths: [projectDir] },
    ({ shell }) =>
      Effect.sync(() => {
        expect(shell.windows[0]!.options.frame).toEqual({
          x: -1200,
          y: 0,
          width: 1000,
          height: 700,
        });
      }),
  );
});

test("native focus switches drive file:close to close the real foreground window, and reopening an external session reuses its live port safely", async () => {
  const projectA = await makeProjectDir("focus-project-a");
  const projectB = await makeProjectDir("focus-project-b");
  const stateFile = join(tmpRoot, "state-focus-and-external.json");
  const sharedUsedPorts = new Map<string, string>();

  // 1. Open A and B; switch native focus back to A -> file:close MUST close A (leaving B open).
  await runShellSession(
    { platform: "darwin", ask: () => true },
    { stateFile, initialPaths: [projectA, projectB], usedPorts: sharedUsedPorts },
    ({ shell }) =>
      Effect.gen(function* () {
        expect(shell.windows).toHaveLength(2);
        const [winA, winB] = shell.windows as [FakeWindow, FakeWindow];
        winA.simulateFocus();
        shell.triggerMenu("file:close");
        yield* settled;
        expect(winA.isOpen).toBe(false);
        expect(winB.isOpen).toBe(true);
      }),
  );

  // 2. Reopening the exact same live external session (same project, port, and token) succeeds,
  // while a different session claiming that same port is still rejected.
  const externalPort = 7331;
  const externalToken = "token-external-session-0001";
  const externalUsed = new Map<string, string>();
  await runShellSession(
    { platform: "darwin", ask: () => true },
    {
      stateFile,
      initialPaths: [projectA],
      usedPorts: externalUsed,
      portAndTokenFor: (_dir, callIndex) => {
        // Call 0: first open on externalPort with externalToken
        // Call 1: reopen same project with same live externalPort + externalToken (allowed!)
        // Call 2: different token on externalPort (rejected!), Call 3: fallback port 7332 (allowed!)
        if (callIndex <= 1) return { port: externalPort, token: externalToken };
        if (callIndex === 2) return { port: externalPort, token: "token-different-session-0002" };
        return { port: externalPort + 1, token: "token-different-session-0002" };
      },
    },
    ({ shell, emitOpenUrl }) =>
      Effect.gen(function* () {
        expect(shell.windows).toHaveLength(1);
        expect(
          shell.windows[0]!.calls.filter((c) => c.startsWith("load http://localhost:")).at(-1),
        ).toBe(`load http://localhost:${externalPort}/`);

        // Close window while external session remains alive, then reopen same project.
        shell.windows[0]!.requestClose();
        yield* settled;
        expect(shell.windows[0]!.isOpen).toBe(false);

        emitOpenUrl(pathToFileURL(projectA).href);
        yield* settled;
        expect(shell.windows).toHaveLength(2);
        expect(shell.windows[1]!.isOpen).toBe(true);
        expect(
          shell.windows[1]!.calls.filter((c) => c.startsWith("load http://localhost:")).at(-1),
        ).toBe(`load http://localhost:${externalPort}/`);

        // Opening a different project that returns the same port with a different token rejects that port.
        emitOpenUrl(pathToFileURL(projectB).href);
        yield* settled;
        expect(shell.windows).toHaveLength(3);
        expect(
          shell.windows[2]!.calls.filter((c) => c.startsWith("load http://localhost:")).at(-1),
        ).toBe(`load http://localhost:${externalPort + 1}/`);
      }),
  );
});

test("SwitchSession replaces a data-repair lockedWindow with a fresh window for the recovered workbench origin and token", async () => {
  const projectDir = await makeProjectDir("switch-session-project");
  const stateFile = join(tmpRoot, "state-switch.json");

  await runShellSession(
    { ask: () => true },
    { stateFile, initialPaths: [projectDir] },
    ({ shell, services }) =>
      Effect.gen(function* () {
        expect(shell.windows).toHaveLength(1);
        const repairWin = shell.windows[0]!;
        const svc = services.started[0]!;
        repairWin.place = { x: 180, y: 90, width: 980, height: 660 };

        const workbenchUrl = Schema.decodeUnknownSync(LoopbackUrl)("http://localhost:7440/");
        const workbenchToken = "token-recovered-workbench-1234";
        Queue.offerUnsafe(svc.reports, {
          _tag: "SwitchSession",
          url: workbenchUrl,
          token: Redacted.make(workbenchToken, { label: "token" }),
        });
        yield* settled;

        // Repair window is unloaded to about:blank and closed; fresh window opens at recovered workbench in same frame.
        expect(repairWin.isOpen).toBe(false);
        expect(repairWin.calls).toContain("rules ^* about:blank");
        expect(repairWin.calls).toContain("load about:blank");

        expect(shell.windows).toHaveLength(2);
        const workbenchWin = shell.windows[1]!;
        expect(workbenchWin.isOpen).toBe(true);
        expect(workbenchWin.options.frame).toEqual({ x: 180, y: 90, width: 980, height: 660 });
        expect(workbenchWin.calls[0]).toBe("load http://localhost:7440/");

        workbenchWin.navigate();
        expect(workbenchWin.scripts().join("\n")).toContain(workbenchToken);
        expect(repairWin.scripts().join("\n")).not.toContain(workbenchToken);
      }),
  );
});

test("editor desktop config declares macOS public.folder association and resolves packaged vs dev editor service entry", () => {
  const editorFiles = configFiles({
    kind: "editor",
    name: "EngineEditor",
    identifier: "dev.takten.editor",
    version: "0.1.0",
    entry: "src/shell/main.ts",
  });
  expect(editorFiles["electrobun.config.ts"]).toContain('"uti": "public.folder"');
  expect(editorFiles["electrobun.config.ts"]).toContain('"role": "Editor"');
  expect(editorFiles["electrobun.config.ts"]).toContain('"rank": "Alternate"');

  const gameFiles = configFiles({
    kind: "game",
    name: "SampleGame",
    identifier: "dev.takten.game",
    version: "0.1.0",
    entry: "src/main.ts",
  });
  expect(gameFiles["electrobun.config.ts"]).not.toContain("fileAssociations");

  // Packaged layout (`Resources/app/bun/index.js` -> adjacent `editor-service.js`)
  const packagedBase = "file:///Applications/Engine.app/Contents/Resources/app/bun/index.js";
  expect(
    resolveEditorServiceEntry(packagedBase, {
      exists: (p) => p.endsWith("/Resources/app/bun/editor-service.js"),
    }),
  ).toBe("/Applications/Engine.app/Contents/Resources/app/bun/editor-service.js");

  // Explicit env override takes precedence
  expect(
    resolveEditorServiceEntry(packagedBase, {
      envOverride: "/custom/editor-service.js",
      exists: (p) => p === "/custom/editor-service.js",
    }),
  ).toBe("/custom/editor-service.js");

  // Dev source layout resolves real `packages/tools/editor/src/service.ts`
  expect(resolveEditorServiceEntry(new URL("./main.ts", import.meta.url))).toMatch(
    /packages\/tools\/editor\/src\/service\.ts$/,
  );

  // Missing entrypoint fails explicitly with searched paths
  expect(() => resolveEditorServiceEntry(packagedBase, { exists: () => false })).toThrow(
    /editor service entrypoint not found/,
  );

  // Initial project paths combine non-flag CLI args with TAKTEN_PROJECT_DIR without duplicates.
  expect(
    resolveInitialProjectPaths(["bun", "index.js", "-psn_0_1234", "/games/alpha"], "/games/alpha"),
  ).toEqual(["/games/alpha"]);
  expect(resolveInitialProjectPaths(["bun", "index.js"], "/games/beta ")).toEqual(["/games/beta "]);
  expect(resolveInitialProjectPaths(["bun", "index.js", "-psn_0_1234"], "")).toEqual([]);
  expect(resolveInitialProjectPaths(["bun", "index.js", "-psn_0_1234"], "   ")).toEqual([]);
});

function findMenuItemByAction(
  items: readonly MenuItem[],
  action: string,
): Exclude<MenuItem, { readonly type: "separator" }> | undefined {
  for (const item of items) {
    if (item.type === "separator") continue;
    if (item.action === action) return item;
    if (item.submenu) {
      const nested = findMenuItemByAction(item.submenu, action);
      if (nested) return nested;
    }
  }
  return undefined;
}

test("menus, macOS Dock menu, SetMenu, page zoom, Cmd+W/Shift+W, reopen -> Launcher, and macOS quit on last window close", async () => {
  const projectA = await makeProjectDir("menu-project-a");
  const projectB = await makeProjectDir("menu-project-b");
  const stateFile = join(tmpRoot, "state-menu.json");

  // Verify buildApplicationMenu structure across macOS & Windows contexts.
  const editorMenuMac = buildApplicationMenu("darwin", [projectA], 1, {
    activeTarget: "editor",
    menuStates: {
      save: true,
      "edit.undo": true,
      "edit.redo": false,
      "navigate.back": true,
      "navigate.forward": false,
    },
  });
  expect(flattenMenuRoles(editorMenuMac)).toContain("showAll");
  // The app menu names the app, as macOS apps do.
  const appMenu = editorMenuMac[0];
  const appItems = appMenu !== undefined && appMenu.type !== "separator" ? appMenu.submenu : [];
  expect(
    (appItems ?? []).flatMap((item) =>
      item.type !== "separator" && ["about", "hide", "quit"].includes(item.role ?? "")
        ? [item.label]
        : [],
    ),
  ).toEqual(["About Takten", "Hide Takten", "Quit Takten"]);
  expect(flattenMenuRoles(editorMenuMac)).not.toContain("unhide");
  expect(flattenMenuRoles(editorMenuMac)).not.toContain("close");
  const loadingMenuMac = buildApplicationMenu("darwin", [projectA], 1, {
    activeTarget: "loading",
  });
  expect(flattenMenuRoles(loadingMenuMac)).not.toContain("close");
  expect(
    findMenuItemByAction(loadingMenuMac, formatCommandMenuAction("window.closeTabOrWindow"))
      ?.enabled,
  ).toBe(false);
  expect(findMenuItemByAction(editorMenuMac, formatCommandMenuAction("edit.undo"))).toMatchObject({
    label: "Undo",
    accelerator: "CmdOrCtrl+Z",
    enabled: true,
  });
  expect(findMenuItemByAction(editorMenuMac, formatCommandMenuAction("edit.redo"))).toMatchObject({
    label: "Redo",
    accelerator: "CmdOrCtrl+Shift+Z",
    enabled: false,
  });
  expect(
    findMenuItemByAction(editorMenuMac, formatCommandMenuAction("navigate.back")),
  ).toMatchObject({
    accelerator: "Ctrl+-",
    enabled: true,
  });
  expect(
    findMenuItemByAction(editorMenuMac, formatCommandMenuAction("navigate.forward")),
  ).toMatchObject({
    accelerator: "Ctrl+Shift+-",
    enabled: false,
  });
  expect(flattenMenuRoles(editorMenuMac)).not.toContain("close");
  expect(
    findMenuItemByAction(editorMenuMac, formatCommandMenuAction("window.closeTabOrWindow")),
  ).toMatchObject({
    label: "Close Tab",
    accelerator: "CmdOrCtrl+W",
    enabled: true,
  });
  expect(findMenuItemByAction(editorMenuMac, ACTION_CLOSE_WINDOW)).toMatchObject({
    label: "Close Window",
    accelerator: "CmdOrCtrl+Shift+W",
    enabled: true,
  });
  expect(findMenuItemByAction(editorMenuMac, ACTION_OPEN_LAUNCHER)).toMatchObject({
    label: "Project Launcher...",
    accelerator: "CmdOrCtrl+Shift+O",
  });
  expect(findMenuItemByAction(editorMenuMac, formatCommandMenuAction("palette"))).toMatchObject({
    label: "Command Palette...",
    accelerator: "CmdOrCtrl+K",
    enabled: true,
  });
  expect(findMenuItemByAction(editorMenuMac, ACTION_VIEW_ZOOM_IN)).toMatchObject({
    label: "Zoom In",
    accelerator: "Alt+CmdOrCtrl+=",
    enabled: true,
  });
  expect(findMenuItemByAction(editorMenuMac, ACTION_VIEW_ZOOM_OUT)).toMatchObject({
    label: "Zoom Out",
    accelerator: "Alt+CmdOrCtrl+-",
    enabled: true,
  });
  expect(findMenuItemByAction(editorMenuMac, ACTION_VIEW_ZOOM_RESET)).toMatchObject({
    label: "Reset Zoom",
    accelerator: "Alt+CmdOrCtrl+0",
    enabled: true,
  });
  expect(findMenuItemByAction(editorMenuMac, formatCommandMenuAction("play.toggle"))).toMatchObject(
    {
      label: "Play",
      accelerator: "CmdOrCtrl+Enter",
      enabled: true,
    },
  );
  const shortcutsItem = findMenuItemByAction(
    editorMenuMac,
    formatCommandMenuAction("help.shortcuts"),
  );
  expect(shortcutsItem).toMatchObject({
    label: "Keyboard Shortcuts",
    enabled: true,
  });
  expect(
    shortcutsItem && "accelerator" in shortcutsItem ? shortcutsItem.accelerator : undefined,
  ).toBeUndefined();

  const launcherMenuWin = buildApplicationMenu("win32", [projectA], 1, {
    activeTarget: "launcher",
  });
  expect(flattenMenuRoles(launcherMenuWin)).not.toContain("close");
  expect(flattenMenuRoles(launcherMenuWin)).toEqual(
    expect.arrayContaining(["undo", "redo", "cut", "copy", "paste", "selectAll"]),
  );
  expect(
    findMenuItemByAction(launcherMenuWin, formatCommandMenuAction("navigate.back")),
  ).toMatchObject({
    accelerator: "Alt+Left",
    enabled: false,
  });

  let pickedDir: string | null = projectB;
  const macSession = await runShellSession(
    {
      platform: "darwin",
      ask: () => true,
      chooseDirectory: () => pickedDir,
    },
    { stateFile, initialPaths: [projectA] },
    ({ shell, services }) =>
      Effect.gen(function* () {
        expect(shell.windows).toHaveLength(1);
        const editorWin = shell.windows[0]!;
        editorWin.emitHostMessage({ _tag: "WorkspaceReady" });
        yield* settled;
        expect(editorWin.isVisible()).toBe(true);
        const initialFocusCount = editorWin.focusedCount;
        const editorSvc = services.started[0]!;
        const appMenu = shell.applicationMenus.at(-1)!;
        const dockMenu = shell.dockMenus.at(-1)!;
        expect(flattenMenuRoles(appMenu)).toEqual(
          expect.arrayContaining(["showAll", "cut", "copy", "paste", "selectAll", "quit"]),
        );
        expect(flattenMenuRoles(appMenu)).not.toContain("unhide");
        expect(flattenMenuActions(appMenu)).toContain("open-recent:g2:i0");
        expect(flattenMenuActions(dockMenu)).toContain("open-recent:g2:i0");
        expect(flattenMenuActions(dockMenu)).toContain("file:open");

        // Dynamic SetMenu IPC updates Edit -> Undo / Redo and Go -> Back / Forward enabled states.
        Queue.offerUnsafe(editorSvc.reports, {
          _tag: "Action",
          action: {
            _tag: "SetMenu",
            items: [
              { command: "edit.undo", enabled: true },
              { command: "edit.redo", enabled: false },
              { command: "navigate.back", enabled: true },
              { command: "navigate.forward", enabled: true },
              { command: "save", enabled: true },
            ],
          },
        });
        yield* settled;
        const updatedMenu = shell.applicationMenus.at(-1)!;
        expect(
          findMenuItemByAction(updatedMenu, formatCommandMenuAction("edit.undo"))?.enabled,
        ).toBe(true);
        expect(
          findMenuItemByAction(updatedMenu, formatCommandMenuAction("edit.redo"))?.enabled,
        ).toBe(false);
        expect(
          findMenuItemByAction(updatedMenu, formatCommandMenuAction("navigate.back"))?.enabled,
        ).toBe(true);
        expect(
          findMenuItemByAction(updatedMenu, formatCommandMenuAction("navigate.forward"))?.enabled,
        ).toBe(true);

        // CmdOrCtrl+W routes window.closeTabOrWindow to the active editor service; Go/Edit commands route too.
        shell.triggerMenu(formatCommandMenuAction("window.closeTabOrWindow"));
        shell.triggerMenu(formatCommandMenuAction("navigate.back"));
        shell.triggerMenu(formatCommandMenuAction("edit.undo"));
        yield* settled;
        expect(editorSvc.sent).toEqual([
          { _tag: "MenuClicked", command: "window.closeTabOrWindow" },
          { _tag: "MenuClicked", command: "navigate.back" },
          { _tag: "MenuClicked", command: "edit.undo" },
        ]);

        // Page Zoom clamps cleanly to 0.5 .. 2.0 and resets to 1.
        for (let i = 0; i < 15; i++) shell.triggerMenu(ACTION_VIEW_ZOOM_IN);
        yield* settled;
        expect(editorWin.getPageZoom()).toBe(2.0);
        for (let i = 0; i < 20; i++) shell.triggerMenu(ACTION_VIEW_ZOOM_OUT);
        yield* settled;
        expect(editorWin.getPageZoom()).toBe(0.5);
        shell.triggerMenu(ACTION_VIEW_ZOOM_RESET);
        yield* settled;
        expect(editorWin.getPageZoom()).toBe(1);

        // Bare indices or stale generation g1 are strictly ignored; g2 focuses the existing window.
        shell.triggerMenu("recent:0");
        shell.triggerMenu("open-recent:g1:i0");
        yield* settled;
        expect(editorWin.focusedCount).toBe(initialFocusCount);

        shell.triggerMenu("open-recent:g2:i0");
        yield* settled;
        expect(services.started).toHaveLength(1);
        expect(editorWin.focusedCount).toBe(initialFocusCount + 1);

        // macOS reopen with an open window focuses it instead of popping folder dialog.
        const beforeCalls = shell.chooseDirectoryCalls;
        shell.triggerReopen();
        yield* settled;
        expect(shell.chooseDirectoryCalls).toBe(beforeCalls);
        expect(editorWin.focusedCount).toBe(initialFocusCount + 2);

        // Close last window on macOS (Cmd+Shift+W / file:close): quits cleanly!
        shell.triggerMenu(ACTION_CLOSE_WINDOW);
        yield* settled;
        expect(editorWin.isOpen).toBe(false);
        expect(shell.exitCodes).toEqual([0]);

        // macOS reopen when 0 windows remain opens Launcher (NEVER calls chooseDirectory!).
        shell.triggerReopen();
        yield* settled;
        expect(shell.chooseDirectoryCalls).toBe(0);
        expect(shell.windows).toHaveLength(2);
        expect(shell.windows[1]!.isOpen).toBe(true);
        // Active Launcher switches Edit -> Undo/Redo back to native OS roles.
        expect(flattenMenuRoles(shell.applicationMenus.at(-1)!)).toEqual(
          expect.arrayContaining(["undo", "redo"]),
        );

        // Closing Launcher when no editor windows remain on macOS also quits cleanly.
        shell.triggerMenu(ACTION_CLOSE_WINDOW);
        yield* settled;
        expect(shell.windows[1]!.isOpen).toBe(false);
        expect(shell.exitCodes).toEqual([0, 0]);
      }),
  );
  expect(macSession.shell.exitCodes).toEqual([0, 0]);

  // Fail-safe Cmd/Ctrl+W behavior: loading/unready Editor ignores window.closeTabOrWindow while Cmd/Ctrl+Shift+W closes,
  // and Launcher Cmd/Ctrl+W cleanly closes the Launcher window.
  await runShellSession(
    { platform: "darwin", ask: () => true, chooseDirectory: () => projectA },
    { stateFile, initialPaths: [] },
    ({ shell, services }) =>
      Effect.gen(function* () {
        // Starts with Launcher open -> Cmd/Ctrl+W closes Launcher cleanly (does NOT exit via close-tab bypass).
        expect(shell.windows).toHaveLength(1);
        const launcherWin = shell.windows[0]!;
        expect(launcherWin.isOpen).toBe(true);
        shell.triggerMenu(formatCommandMenuAction("window.closeTabOrWindow"));
        yield* settled;
        expect(launcherWin.isOpen).toBe(false);

        // Reopen Launcher, open project A, keep Editor window open BEFORE SetMenu sync completes.
        shell.triggerReopen();
        yield* settled;
        shell.triggerMenu("file:open");
        yield* settled;
        const editorWin = shell.windows.at(-1)!;
        expect(editorWin.isOpen).toBe(true);
        const sentBefore = services.started.at(-1)!.sent.length;

        // Before SetMenu arrives (menuSynced === false): Cmd/Ctrl+W fails safe — neither forwards close nor closes window!
        shell.triggerMenu(formatCommandMenuAction("window.closeTabOrWindow"));
        yield* settled;
        expect(editorWin.isOpen).toBe(true);
        expect(services.started.at(-1)!.sent).toHaveLength(sentBefore);

        // Explicit Cmd/Ctrl+Shift+W (ACTION_CLOSE_WINDOW) STILL closes the window even before SetMenu.
        shell.triggerMenu(ACTION_CLOSE_WINDOW);
        yield* settled;
        expect(editorWin.isOpen).toBe(false);
      }),
  );

  // Windows/Linux: closing the last window exits the app cleanly.
  pickedDir = null;
  const winSession = await runShellSession(
    { platform: "win32", ask: () => true },
    { stateFile, initialPaths: [projectA] },
    ({ shell }) =>
      Effect.gen(function* () {
        const win: FakeWindow = shell.windows[0]!;
        win.requestClose();
        yield* settled;
      }),
  );
  expect(winSession.shell.exitCodes).toEqual([0]);

  // Verify ACTION_OPEN_LAUNCHER still focuses/opens Launcher cleanly.
  expect(ACTION_OPEN_LAUNCHER).toBe("launcher:open");
});
