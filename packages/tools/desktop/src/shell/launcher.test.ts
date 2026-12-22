import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { mkdir, mkdtemp, readdir, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { BunServices } from "@effect/platform-bun";
import { runTest } from "@takten/core/testing";
import { connectTcp, openWebView } from "@takten/tools-host";
import { tryAcquireLease } from "@takten/tools-host/lease";
import { Deferred, Effect, Fiber, FileSystem, Layer, Queue, Redacted, type Scope } from "effect";
import { FetchHttpClient, HttpClient, HttpClientError } from "effect/http";

import type { ShellMessage } from "../protocol";
import { digestArchive, DownloadError, fetchArchive, unpackArchive } from "../toolchain/archives";
import { CACHE } from "../toolchain/cache";
import { toolchain, type Archive } from "../toolchain/digests";
import { unpackDevkit } from "../toolchain/devkit";
import { DigestError, sha256 } from "../toolchain/files";
import {
  ACTION_CLOSE_WINDOW,
  ACTION_OPEN_LAUNCHER,
  ACTION_RECENT_PREFIX,
  buildApplicationMenu,
  formatRecentMenuAction,
  parseRecentMenuAction,
  runEditorShell,
} from "./editorShell";
import { type ExclusivePublishFn } from "./launcherService";
import { LAUNCHER_CSP } from "./launcherUi";
import { LAUNCHER_WINDOW_TITLE, MAX_LAUNCHER_RPC_BYTES } from "./launcherWindow";
import {
  bindElectrobunMenuEvents,
  bindElectrobunWindowBridge,
  LOADED_WEBVIEW_EVENTS,
  Native,
  revealDirectoryOnPlatform,
  revealProjectPathOnPlatform,
  validateRevealDirectoryPath,
  validateRevealProjectPath,
  type ElectrobunEventBus,
  type Frame,
  type MenuItem,
} from "./native";
import { startService, type Service, ServiceError, type ServiceReport } from "./service";
import { UsedPorts } from "./serviceWindow";
import {
  mutateLauncherStateLocked,
  readLauncherState,
  resolveCliNewProjectEntry,
  resolveEditorServiceEntry,
  revokeTrustedProject,
  upsertLauncherProject,
  withTrustedProject,
  writeLauncherState,
  EMPTY_SHELL_STATE,
} from "./state";
import { fakeNative, type FakeNativeOptions, type FakeWindow } from "./testing/fakeNative";

const settled = Effect.repeat(Effect.yieldNow, { times: 250 });

let tmpRoot: string;

beforeAll(async () => {
  const raw = await mkdtemp(join(tmpdir(), "takten-desktop-launcher-"));
  tmpRoot = realpathSync(raw);
});

afterAll(() => rm(tmpRoot, { recursive: true, force: true }));

async function makeTaktenProject(relName: string, displayName = relName): Promise<string> {
  const dir = join(tmpRoot, relName);
  await mkdir(dir, { recursive: true });
  await Bun.write(join(dir, "takten.json"), `${JSON.stringify({ name: displayName }, null, 2)}\n`);
  return realpathSync(dir);
}

function createMockEditorServices() {
  let nextPort = 7800;
  const started: Array<{
    readonly dir: string;
    readonly port: number;
    readonly reports: Queue.Queue<ServiceReport>;
    readonly sent: ShellMessage[];
    readonly stop: () => void;
  }> = [];

  const startProjectService = (dir: string) =>
    Effect.gen(function* () {
      const port = nextPort++;
      const reports = yield* Queue.unbounded<ServiceReport>();
      const sent: ShellMessage[] = [];
      const stopListeners: Array<() => void> = [];
      started.push({
        dir,
        port,
        reports,
        sent,
        stop: () => stopListeners.forEach((fn) => fn()),
      });
      const service: Service = {
        session: {
          origin: `http://localhost:${port}`,
          token: Redacted.make(`token-editor-svc-${port}`, { label: "token" }),
        },
        reports,
        send: (msg) => void sent.push(msg),
        onStopped: (listener) => void stopListeners.push(listener),
      };
      return service;
    });

  return { started, startProjectService };
}

function extractLauncherOriginAndToken(win: FakeWindow): { origin: string; token: string } {
  const loadCall = win.calls.find((c) => c.startsWith("load http://localhost:"));
  if (!loadCall) throw new Error(`expected lockedWindow load call, got: ${win.calls.join(", ")}`);
  const origin = new URL(loadCall.slice("load ".length)).origin;
  win.navigate();
  const script = win.scripts().at(-1);
  if (!script) throw new Error("expected token handover script after navigate()");
  const page: { engineToken?: { value?: string } } = {};
  new Function("location", "globalThis", script)({ origin }, page);
  const token = page.engineToken?.value;
  if (!token) throw new Error("token was not delivered to matching origin");
  return { origin, token };
}

async function postLauncherRpc(
  origin: string,
  token: string,
  body: unknown,
  overrides: {
    readonly originHeader?: string | null;
    readonly hostHeader?: string;
    readonly authHeader?: string | null;
    readonly rawBody?: string;
  } = {},
) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  const originHeader = overrides.originHeader === undefined ? origin : overrides.originHeader;
  if (originHeader !== null) headers.Origin = originHeader;
  if (overrides.hostHeader !== undefined) headers.Host = overrides.hostHeader;
  const authHeader = overrides.authHeader === undefined ? `Bearer ${token}` : overrides.authHeader;
  if (authHeader !== null) headers.Authorization = authHeader;

  const response = await fetch(`${origin}/rpc`, {
    method: "POST",
    headers,
    body: overrides.rawBody ?? JSON.stringify(body),
  });
  const json = (await response.json()) as {
    readonly ok: boolean;
    readonly data?: any;
    readonly error?: {
      readonly code: string;
      readonly message: string;
      readonly publishedPath?: string;
      readonly preservedOnDisk?: boolean;
      readonly underlyingProblem?: string;
    };
  };
  return { status: response.status, body: json };
}

function findMenuItemByAction(items: readonly MenuItem[], action: string): MenuItem | undefined {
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

async function withRunningShell(
  nativeOpts: FakeNativeOptions,
  shellOpts: {
    readonly stateFile: string;
    readonly stateDir?: string | null;
    readonly initialPaths?: readonly string[];
    readonly pendingOpenUrls?: string[];
    readonly beforeCommitCreate?: (targetDir: string) => Promise<void> | void;
    readonly exclusivePublish?: ExclusivePublishFn;
    readonly startProjectService?: (
      canonicalDir: string,
    ) => Effect.Effect<Service, ServiceError, Scope.Scope>;
    readonly usedPorts?: Map<string, string>;
    readonly launcherBodyReadTimeoutMs?: number;
    readonly launcherMaxPendingRpcs?: number;
    readonly launcherIdleTimeoutSeconds?: number;
    readonly liveClock?: boolean;
  },
  body: (ctx: {
    readonly shell: ReturnType<typeof fakeNative>;
    readonly services: ReturnType<typeof createMockEditorServices>;
    readonly emitOpenUrl: (url: string) => void;
  }) => Promise<void>,
) {
  const shell = fakeNative({
    ...nativeOpts,
    configDir: nativeOpts.configDir ?? dirname(shellOpts.stateFile),
  });
  const services = createMockEditorServices();
  let openUrlListener: ((url: string) => void) | null = null;
  const emitOpenUrl = (url: string) => openUrlListener?.(url);

  const program = Effect.gen(function* () {
    const fiber = yield* Effect.forkScoped(
      runEditorShell({
        pendingOpenUrls: shellOpts.pendingOpenUrls ?? [],
        onOpenUrl: (listener) => {
          openUrlListener = listener;
          return () => {
            if (openUrlListener === listener) openUrlListener = null;
          };
        },
        initialPaths: shellOpts.initialPaths ?? [],
        startProjectService: shellOpts.startProjectService ?? services.startProjectService,
        stateFile: shellOpts.stateFile,
        ...(shellOpts.stateDir !== undefined && {
          stateDir: shellOpts.stateDir,
        }),
        ...(shellOpts.beforeCommitCreate !== undefined && {
          beforeCommitCreate: shellOpts.beforeCommitCreate,
        }),
        ...(shellOpts.exclusivePublish !== undefined && {
          exclusivePublish: shellOpts.exclusivePublish,
        }),
        ...(shellOpts.launcherBodyReadTimeoutMs !== undefined && {
          launcherBodyReadTimeoutMs: shellOpts.launcherBodyReadTimeoutMs,
        }),
        ...(shellOpts.launcherMaxPendingRpcs !== undefined && {
          launcherMaxPendingRpcs: shellOpts.launcherMaxPendingRpcs,
        }),
        ...(shellOpts.launcherIdleTimeoutSeconds !== undefined && {
          launcherIdleTimeoutSeconds: shellOpts.launcherIdleTimeoutSeconds,
        }),
      }),
    );
    yield* settled;
    yield* Effect.promise(() => body({ shell, services, emitOpenUrl })).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          yield* settled;
          yield* Fiber.interrupt(fiber);
        }),
      ),
    );
  }).pipe(Effect.provideService(UsedPorts, shellOpts.usedPorts ?? new Map()));

  const nativeLayer = Layer.succeed(Native, shell.native);
  if (shellOpts.liveClock) {
    await Effect.runPromise(Effect.scoped(program.pipe(Effect.provide(nativeLayer))));
  } else {
    await runTest(program, nativeLayer);
  }
  return { shell, services };
}

test("no-arg cold start opens sandboxed Launcher window with strict CSP, and ApplicationMenu opens or focuses Launcher without accelerator collision", async () => {
  const menu = buildApplicationMenu("darwin", []);
  const launcherItem = findMenuItemByAction(menu, ACTION_OPEN_LAUNCHER);
  expect(launcherItem).toBeDefined();
  expect(launcherItem).toMatchObject({
    label: "Project Launcher...",
    action: "launcher:open",
  });
  expect(launcherItem && "accelerator" in launcherItem ? launcherItem.accelerator : undefined).toBe(
    "CmdOrCtrl+Shift+O",
  );
  const allAccelerators: string[] = [];
  const collectAccelerators = (items: ReturnType<typeof buildApplicationMenu>): void => {
    for (const item of items) {
      if ("accelerator" in item && typeof item.accelerator === "string") {
        allAccelerators.push(item.accelerator);
      }
      if ("submenu" in item && Array.isArray(item.submenu)) {
        collectAccelerators(item.submenu);
      }
    }
  };
  collectAccelerators(menu);
  expect(new Set(allAccelerators).size).toBe(allAccelerators.length);

  const stateFile = join(tmpRoot, "state-cold-launcher.json");
  await withRunningShell({ platform: "darwin" }, { stateFile }, async ({ shell, services }) => {
    // Cold start with no args opens Launcher without popping directory picker or starting services.
    expect(shell.chooseDirectoryCalls).toBe(0);
    expect(services.started).toHaveLength(0);
    expect(shell.windows).toHaveLength(1);

    const launcherWin = shell.windows[0]!;
    expect(launcherWin.title).toBe(LAUNCHER_WINDOW_TITLE);
    expect(launcherWin.options.locked).toBe(true);

    const { origin } = extractLauncherOriginAndToken(launcherWin);
    expect(launcherWin.options.rules).toEqual(["^*", origin, `${origin}/*`]);

    // Verify served HTML & external script enforce strict CSP with zero inline scripts and render the Scheme A brand mark.
    const htmlRes = await fetch(`${origin}/`);
    expect(htmlRes.status).toBe(200);
    const cspHeader = htmlRes.headers.get("content-security-policy");
    expect(cspHeader).toBe(LAUNCHER_CSP);
    expect(cspHeader).toContain("img-src 'self' data:");
    const htmlText = await htmlRes.text();
    expect(htmlText).toContain("All Projects");
    expect(htmlText).toContain("Pinned");
    expect(htmlText).toContain("New Project");
    expect(htmlText).toContain('<script src="/app.js"></script>');
    expect(htmlText).toContain('<link rel="icon" href="data:image/svg+xml,');
    expect(htmlText).not.toContain('href="data:,"');
    expect(htmlText).toContain(
      '<svg class="brand-mark" viewBox="0 0 20 20" fill="none" aria-hidden="true">',
    );
    expect(htmlText).toContain('opacity="0.72"');
    expect(htmlText).not.toContain('d="M7 10h6M10 7v6"');

    const jsRes = await fetch(`${origin}/app.js`);
    expect(jsRes.status).toBe(200);
    const jsSource = await jsRes.text();
    expect(jsSource).toContain("ListProjects");
    expect(() => new Bun.Transpiler({ loader: "js" }).transformSync(jsSource)).not.toThrow();

    // Triggering menu launcher:open while open focuses the existing Launcher window instead of opening a second.
    shell.triggerMenu(ACTION_OPEN_LAUNCHER);
    await Bun.sleep(15);
    expect(shell.windows).toHaveLength(1);
    expect(launcherWin.focusedCount).toBe(1);

    // Closing Launcher and triggering launcher:open re-opens a fresh Launcher window.
    launcherWin.requestClose();
    await Bun.sleep(15);
    expect(launcherWin.isOpen).toBe(false);

    shell.triggerMenu(ACTION_OPEN_LAUNCHER);
    await Bun.sleep(15);
    expect(shell.windows).toHaveLength(2);
    expect(shell.windows[1]!.isOpen).toBe(true);
    expect(shell.windows[1]!.title).toBe(LAUNCHER_WINDOW_TITLE);
  });

  // On Windows/Linux, closing the Launcher when no editor windows are open exits with code 0.
  const winStateFile = join(tmpRoot, "state-win-launcher-close.json");
  const winSession = await withRunningShell(
    { platform: "win32" },
    { stateFile: winStateFile },
    async ({ shell }) => {
      expect(shell.windows).toHaveLength(1);
      shell.windows[0]!.requestClose();
      await Bun.sleep(15);
    },
  );
  expect(winSession.shell.exitCodes).toEqual([0]);
});

test("Launcher /rpc enforces Origin, Host, Bearer token, body cap, narrow Schema allowlist, and directory approval boundaries", async () => {
  const stateFile = join(tmpRoot, "state-rpc-security.json");
  const unapprovedDir = await makeTaktenProject("unapproved-game");

  await withRunningShell({}, { stateFile }, async ({ shell }) => {
    const launcherWin = shell.windows[0]!;
    const { origin, token } = extractLauncherOriginAndToken(launcherWin);

    // 0. Spoofed DNS-rebinding Host header -> 403
    expect(
      (
        await postLauncherRpc(
          origin,
          token,
          { _tag: "ListProjects" },
          { hostHeader: "evil.example" },
        )
      ).status,
    ).toBe(403);

    // 1. Missing or wrong Origin -> 403
    expect(
      (await postLauncherRpc(origin, token, { _tag: "ListProjects" }, { originHeader: null }))
        .status,
    ).toBe(403);
    expect(
      (
        await postLauncherRpc(
          origin,
          token,
          { _tag: "ListProjects" },
          { originHeader: "http://evil.example" },
        )
      ).status,
    ).toBe(403);

    // 2. Missing or wrong Bearer token -> 401
    expect(
      (await postLauncherRpc(origin, token, { _tag: "ListProjects" }, { authHeader: null })).status,
    ).toBe(401);
    expect(
      (
        await postLauncherRpc(
          origin,
          token,
          { _tag: "ListProjects" },
          { authHeader: "Bearer wrong-token" },
        )
      ).status,
    ).toBe(401);

    // 3. Oversized payload -> 413
    const hugeRaw = JSON.stringify({
      _tag: "ListProjects",
      pad: "a".repeat(MAX_LAUNCHER_RPC_BYTES + 512),
    });
    expect((await postLauncherRpc(origin, token, null, { rawBody: hugeRaw })).status).toBe(413);

    // 4. Disallowed actions (command exec, file write, external link) & excess fields -> 400 without token leak
    for (const forbidden of [
      { _tag: "RunCommand", command: "touch /tmp/pwned" },
      { _tag: "OpenLink", url: "https://evil.example" },
      { _tag: "Trash", path: unapprovedDir },
      { _tag: "ListProjects", injected: token },
    ]) {
      const res = await postLauncherRpc(origin, token, forbidden);
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).not.toContain(token);
    }

    // 5. Webview supplying an arbitrary directory NOT chosen via PickDirectory -> 422 UnapprovedDirectory
    const scanUnapproved = await postLauncherRpc(origin, token, {
      _tag: "ScanDirectory",
      directory: tmpRoot,
    });
    expect(scanUnapproved.status).toBe(422);
    expect(scanUnapproved.body.error?.code).toBe("UnapprovedDirectory");

    const importUnapproved = await postLauncherRpc(origin, token, {
      _tag: "ImportProject",
      directory: unapprovedDir,
    });
    expect(importUnapproved.status).toBe(422);
    expect(importUnapproved.body.error?.code).toBe("UnapprovedDirectory");

    const createUnapproved = await postLauncherRpc(origin, token, {
      _tag: "CreateProject",
      parentDir: tmpRoot,
      name: "rogue-project",
      openAfterCreate: false,
    });
    expect(createUnapproved.status).toBe(422);
    expect(createUnapproved.body.error?.code).toBe("UnapprovedDirectory");

    // 6. Unregistered project path on OpenProject / RevealInFolder -> 422 ProjectNotFound
    const openUnregistered = await postLauncherRpc(origin, token, {
      _tag: "OpenProject",
      canonicalDir: unapprovedDir,
    });
    expect(openUnregistered.status).toBe(422);
    expect(openUnregistered.body.error?.code).toBe("ProjectNotFound");

    const revealUnregistered = await postLauncherRpc(origin, token, {
      _tag: "RevealInFolder",
      canonicalDir: unapprovedDir,
    });
    expect(revealUnregistered.status).toBe(422);
    expect(revealUnregistered.body.error?.code).toBe("ProjectNotFound");
  });
});

test("end-to-end Launcher project lifecycle: CLI createProject, scan/import, pin/tags/alias, trust gate, single-window focus, revoke trust, missing rebind, and remove", async () => {
  const stateFile = join(tmpRoot, "state-e2e-lifecycle.json");
  const createParent = join(tmpRoot, "created-projects");
  await mkdir(createParent, { recursive: true });

  const scanWorkspace = join(tmpRoot, "scan-workspace");
  const scannedGame = await makeTaktenProject("scan-workspace/nebula", "Nebula Quest");

  let nextPickedDir: string | null = createParent;
  let approveTrust = false;

  await withRunningShell(
    {
      platform: "darwin",
      chooseDirectory: () => nextPickedDir,
      ask: () => approveTrust,
    },
    { stateFile },
    async ({ shell, services }) => {
      const launcherWin = shell.windows[0]!;
      const { origin, token } = extractLauncherOriginAndToken(launcherWin);

      // 1. PickDirectory + CreateProject reuses real @takten/cli createProject; refusing trust keeps service stopped.
      const picked = await postLauncherRpc(origin, token, {
        _tag: "PickDirectory",
        purpose: "create",
      });
      expect(picked.status).toBe(200);
      expect(picked.body.data.directory).toBe(realpathSync(createParent));

      approveTrust = false;
      const created = await postLauncherRpc(origin, token, {
        _tag: "CreateProject",
        parentDir: picked.body.data.directory,
        name: "star-runner",
        template: "blank",
        openAfterCreate: true,
      });
      expect(created.status).toBe(200);
      const starRunnerDir = join(realpathSync(createParent), "star-runner");
      expect(created.body.data.createdDir).toBe(starRunnerDir);
      expect(created.body.data.openOutcome).toBe("cancelled");
      expect(services.started).toHaveLength(0);
      expect(shell.questions).toHaveLength(1);

      // Verify @takten/cli createProject generated real project files on disk.
      expect(JSON.parse(await Bun.file(join(starRunnerDir, "takten.json")).text())).toEqual({
        name: "star-runner",
        startScene: { id: "main" },
      });
      expect(existsSync(join(starRunnerDir, "prefabs", "player.prefab"))).toBe(true);
      expect(existsSync(join(starRunnerDir, "scenes", "main.scene"))).toBe(true);
      expect(existsSync(join(starRunnerDir, "src", "main.ts"))).toBe(true);
      expect(existsSync(join(starRunnerDir, "src", "main.test.ts"))).toBe(true);

      // Unknown template is explicitly rejected.
      const badTpl = await postLauncherRpc(origin, token, {
        _tag: "CreateProject",
        parentDir: picked.body.data.directory,
        name: "bad-tpl",
        template: "nonexistent-template",
        openAfterCreate: false,
      });
      expect(badTpl.status).toBe(422);
      expect(badTpl.body.error?.code).toBe("InvalidTemplate");

      // 2. ScanDirectory discovers Nebula Quest without trusting or executing it.
      nextPickedDir = scanWorkspace;
      const scanned = await postLauncherRpc(origin, token, { _tag: "ScanDirectory" });
      expect(scanned.status).toBe(200);
      expect(scanned.body.data.discoveredCount).toBe(1);
      expect(scanned.body.data.addedCount).toBe(1);
      expect(services.started).toHaveLength(0);

      // 3. Pin, Tags, Alias, and RevealInFolder on star-runner.
      await postLauncherRpc(origin, token, { _tag: "TogglePin", canonicalDir: starRunnerDir });
      await postLauncherRpc(origin, token, {
        _tag: "SetTags",
        canonicalDir: starRunnerDir,
        tags: ["arcade", "2d"],
      });
      const aliased = await postLauncherRpc(origin, token, {
        _tag: "SetAlias",
        canonicalDir: starRunnerDir,
        alias: "Star Runner",
      });
      const starView = aliased.body.data.projects.find(
        (p: { canonicalDir: string }) => p.canonicalDir === starRunnerDir,
      );
      expect(starView).toMatchObject({
        name: "star-runner",
        alias: "Star Runner",
        pinned: true,
        tags: ["arcade", "2d"],
        trusted: false,
        open: false,
      });

      const revealed = await postLauncherRpc(origin, token, {
        _tag: "RevealInFolder",
        canonicalDir: starRunnerDir,
      });
      expect(revealed.status).toBe(200);
      expect(shell.revealedPaths).toEqual([starRunnerDir]);

      // 4. Approve trust and open star-runner -> opens 1 editor window; second OpenProject focuses existing window!
      approveTrust = true;
      const openedFirst = await postLauncherRpc(origin, token, {
        _tag: "OpenProject",
        canonicalDir: starRunnerDir,
      });
      expect(openedFirst.status).toBe(200);
      expect(openedFirst.body.data.outcome).toBe("opened");
      await Bun.sleep(15);
      expect(services.started).toHaveLength(1);
      expect(shell.windows).toHaveLength(2);
      const editorWin = shell.windows[1]!;
      expect(editorWin.isOpen).toBe(true);
      expect(editorWin.isVisible()).toBe(false);
      editorWin.emitHostMessage({ _tag: "WorkspaceReady" });
      await Effect.runPromise(settled);
      expect(editorWin.isVisible()).toBe(true);
      const priorFocus = editorWin.focusedCount;

      const openedSecond = await postLauncherRpc(origin, token, {
        _tag: "OpenProject",
        canonicalDir: starRunnerDir,
      });
      expect(openedSecond.status).toBe(200);
      expect(openedSecond.body.data.outcome).toBe("focused");
      expect(services.started).toHaveLength(1);
      expect(shell.windows).toHaveLength(2);
      expect(editorWin.focusedCount).toBe(priorFocus + 1);

      // Closing Launcher window leaves the opened project editor window running!
      launcherWin.requestClose();
      await Bun.sleep(15);
      expect(launcherWin.isOpen).toBe(false);
      expect(editorWin.isOpen).toBe(true);

      // Re-open Launcher via menu, close editor window, revoke trust, then re-open project -> prompts trust gate again!
      shell.triggerMenu(ACTION_OPEN_LAUNCHER);
      await Bun.sleep(15);
      const launcherWin2 = shell.windows[2]!;
      const session2 = extractLauncherOriginAndToken(launcherWin2);

      editorWin.requestClose();
      await Bun.sleep(15);
      expect(editorWin.isOpen).toBe(false);

      const revoked = await postLauncherRpc(session2.origin, session2.token, {
        _tag: "RevokeTrust",
        canonicalDir: starRunnerDir,
      });
      expect(revoked.status).toBe(200);
      expect(
        revoked.body.data.projects.find(
          (p: { canonicalDir: string }) => p.canonicalDir === starRunnerDir,
        )?.trusted,
      ).toBe(false);

      const questionsBefore = shell.questions.length;
      approveTrust = false;
      const afterRevoke = await postLauncherRpc(session2.origin, session2.token, {
        _tag: "OpenProject",
        canonicalDir: starRunnerDir,
      });
      expect(afterRevoke.body.data.outcome).toBe("cancelled");
      expect(shell.questions.length).toBe(questionsBefore + 1);
      expect(services.started).toHaveLength(1);

      // 5. Move scannedGame on disk -> flagged directory_missing -> RebindMissingProject -> RemoveFromList preserves disk!
      const movedNebula = join(tmpRoot, "nebula-relocated");
      await rename(scannedGame, movedNebula);

      const listedMissing = await postLauncherRpc(session2.origin, session2.token, {
        _tag: "ListProjects",
      });
      expect(
        listedMissing.body.data.projects.find(
          (p: { canonicalDir: string }) => p.canonicalDir === scannedGame,
        )?.health,
      ).toBe("directory_missing");

      nextPickedDir = movedNebula;
      const rebound = await postLauncherRpc(session2.origin, session2.token, {
        _tag: "RebindMissingProject",
        canonicalDir: scannedGame,
      });
      expect(rebound.status).toBe(200);
      const canonicalMoved = realpathSync(movedNebula);
      expect(rebound.body.data.reboundDir).toBe(canonicalMoved);
      expect(
        rebound.body.data.projects.find(
          (p: { canonicalDir: string }) => p.canonicalDir === canonicalMoved,
        )?.health,
      ).toBe("ok");

      const removed = await postLauncherRpc(session2.origin, session2.token, {
        _tag: "RemoveFromList",
        canonicalDir: canonicalMoved,
      });
      expect(removed.status).toBe(200);
      expect(
        removed.body.data.projects.some(
          (p: { canonicalDir: string }) => p.canonicalDir === canonicalMoved,
        ),
      ).toBe(false);
      // Removing from list never deletes project files on disk.
      expect(existsSync(join(canonicalMoved, "takten.json"))).toBe(true);
    },
  );

  // Persisted state in user config dir retains pinned star-runner and zero writes into star-runner's folder beyond createProject.
  const persisted = await Effect.runPromise(readLauncherState(stateFile));
  expect(persisted.projects.map((p) => p.canonicalDir)).toEqual([
    join(realpathSync(createParent), "star-runner"),
  ]);
  expect(await readdir(join(realpathSync(createParent), "star-runner"))).not.toContain(
    "state.json",
  );
});

test("revealInFolder validates canonical directories and spawns xdg-open directly without a shell on Linux", async () => {
  const trickyNameDir = await makeTaktenProject("tricky-$(touch pwned)");
  const symlinkDir = join(tmpRoot, "reveal-symlink");
  symlinkSync(trickyNameDir, symlinkDir);
  const plainFile = join(tmpRoot, "plain.txt");
  await Bun.write(plainFile, "hi");

  // Rejects relative paths, NUL/control characters, missing paths, files, and symlinks.
  for (const invalid of [
    "",
    "relative/dir",
    `${trickyNameDir}/../outside`,
    `${trickyNameDir}\0evil`,
    `${trickyNameDir}\nevil`,
    join(tmpRoot, "missing-folder"),
    plainFile,
    symlinkDir,
  ]) {
    const failed = await Effect.runPromise(Effect.flip(validateRevealDirectoryPath(invalid)));
    expect(failed._tag).toBe("RevealPathError");
  }

  // Linux never calls showItemInFolder (which wraps system("xdg-open ...")); passes argv directly.
  const spawnedArgv: Array<readonly string[]> = [];
  let showItemCalls = 0;
  await Effect.runPromise(
    revealDirectoryOnPlatform("linux", trickyNameDir, {
      showItemInFolder: () => {
        showItemCalls++;
      },
      spawnArgv: (argv) => {
        spawnedArgv.push(argv);
      },
    }),
  );
  expect(showItemCalls).toBe(0);
  expect(spawnedArgv).toEqual([["xdg-open", trickyNameDir]]);

  // macOS/Windows call native FFI showItemInFolder with verified canonical path.
  const shownPaths: string[] = [];
  await Effect.runPromise(
    revealDirectoryOnPlatform("darwin", trickyNameDir, {
      showItemInFolder: (p) => shownPaths.push(p),
    }),
  );
  expect(shownPaths).toEqual([trickyNameDir]);

  // Verify resolveCliNewProjectEntry resolves packaged editor-service.js layout as well as dev layout.
  expect(resolveCliNewProjectEntry(new URL("./main.ts", import.meta.url))).toMatch(
    /packages\/tools\/cli\/src\/newProject\.ts$/,
  );
  const fakePackagedBase = "file:///Applications/Takten.app/Contents/Resources/app/bun/index.js";
  expect(
    resolveCliNewProjectEntry(fakePackagedBase, {
      exists: (p) =>
        p.endsWith("/Resources/app/bun/editor-service.js") ||
        p === "/opt/takten/packages/tools/cli/src/newProject.ts",
      readText: () =>
        'import { startEditorServiceMain } from "/opt/takten/packages/tools/editor/src/service.ts";\n',
    }),
  ).toBe("/opt/takten/packages/tools/cli/src/newProject.ts");
});

test("scoped single-use directory grants reject cross-purpose reuse and unapproved probes, and createProject blocks async TOCTOU symlink replacement", async () => {
  const stateFile = join(tmpRoot, "state-grants-and-toctou.json");
  const parentDir = join(tmpRoot, "toctou-parent");
  const victimDir = join(tmpRoot, "toctou-victim");
  await mkdir(parentDir, { recursive: true });
  await mkdir(victimDir, { recursive: true });

  let nextPicked: string | null = parentDir;
  let plantSymlinkRace = false;

  await withRunningShell(
    {
      platform: "darwin",
      chooseDirectory: () => nextPicked,
    },
    {
      stateFile,
      beforeCommitCreate: (targetDir) => {
        if (plantSymlinkRace) {
          symlinkSync(victimDir, targetDir);
        }
      },
    },
    async ({ shell }) => {
      const { origin, token } = extractLauncherOriginAndToken(shell.windows[0]!);

      // 1. Grant issued for purpose="scan" cannot be reused for CreateProject or ImportProject.
      const scanPick = await postLauncherRpc(origin, token, {
        _tag: "PickDirectory",
        purpose: "scan",
      });
      expect(scanPick.status).toBe(200);
      const grantedDir = scanPick.body.data.directory as string;

      const crossPurposeCreate = await postLauncherRpc(origin, token, {
        _tag: "CreateProject",
        parentDir: grantedDir,
        name: "cross-purpose-blocked",
        openAfterCreate: false,
      });
      expect(crossPurposeCreate.status).toBe(422);
      expect(crossPurposeCreate.body.error?.code).toBe("UnapprovedDirectory");

      const crossPurposeImport = await postLauncherRpc(origin, token, {
        _tag: "ImportProject",
        directory: grantedDir,
      });
      expect(crossPurposeImport.status).toBe(422);
      expect(crossPurposeImport.body.error?.code).toBe("UnapprovedDirectory");

      // 2. Grant issued for purpose="create" is single-use: second CreateProject reusing it is rejected.
      const createPick = await postLauncherRpc(origin, token, {
        _tag: "PickDirectory",
        purpose: "create",
      });
      expect(createPick.status).toBe(200);

      const firstCreate = await postLauncherRpc(origin, token, {
        _tag: "CreateProject",
        parentDir: createPick.body.data.directory,
        name: "once-only-game",
        openAfterCreate: false,
      });
      expect(firstCreate.status).toBe(200);

      const reusedCreate = await postLauncherRpc(origin, token, {
        _tag: "CreateProject",
        parentDir: createPick.body.data.directory,
        name: "second-reuse-blocked",
        openAfterCreate: false,
      });
      expect(reusedCreate.status).toBe(422);
      expect(reusedCreate.body.error?.code).toBe("UnapprovedDirectory");

      // 3. TOCTOU race: symlink planted at targetDir while async CLI createProject is running is rejected,
      // leaving victimDir untouched and cleaning up staging directories.
      const toctouPick = await postLauncherRpc(origin, token, {
        _tag: "PickDirectory",
        purpose: "create",
      });
      plantSymlinkRace = true;
      const racedCreate = await postLauncherRpc(origin, token, {
        _tag: "CreateProject",
        parentDir: toctouPick.body.data.directory,
        name: "raced-symlink-target",
        openAfterCreate: false,
      });
      expect(racedCreate.status).toBe(422);
      expect(racedCreate.body.error?.code).toBe("TargetNotEmpty");
      expect(await readdir(victimDir)).toEqual([]);
      const parentEntries = await readdir(parentDir);
      expect(parentEntries.filter((name) => name.startsWith(".takten-stage-"))).toEqual([]);

      // 4. Directory-object-bound grant: replacing the picked folder with a brand-new real folder
      //    at the exact same path (different (dev, ino)) before CreateProject is strictly rejected!
      const swapParent = join(tmpRoot, "grant-inode-swap-parent");
      await mkdir(swapParent, { recursive: true });
      nextPicked = swapParent;
      plantSymlinkRace = false;

      const swapPick = await postLauncherRpc(origin, token, {
        _tag: "PickDirectory",
        purpose: "create",
      });
      expect(swapPick.status).toBe(200);

      if (process.platform === "win32") {
        // Win32 pins granted directories WITHOUT `FILE_SHARE_DELETE`, so moving `swapParent` while pinned is blocked by NTFS:
        expect(() => renameSync(swapParent, join(tmpRoot, "grant-inode-swap-moved"))).toThrow();
      } else {
        // Replace swapParent with a brand-new real directory (new inode at identical canonical path).
        await rename(swapParent, join(tmpRoot, "grant-inode-swap-moved"));
        await mkdir(swapParent, { recursive: true });

        const afterSwapCreate = await postLauncherRpc(origin, token, {
          _tag: "CreateProject",
          parentDir: swapPick.body.data.directory,
          name: "inode-mismatch-blocked",
          openAfterCreate: false,
        });
        expect(afterSwapCreate.status).toBe(422);
        expect(afterSwapCreate.body.error?.code).toBe("UnapprovedDirectory");
      }
    },
  );

  // 5. Unsupported exclusive atomic publish NEVER falls back to non-exclusive lstat + rename!
  const unsupportedConfigDir = join(tmpRoot, "unsupported-publish-config");
  await mkdir(unsupportedConfigDir, { recursive: true, mode: 0o700 });
  const unsupportedParent = join(tmpRoot, "unsupported-publish-parent");
  await mkdir(unsupportedParent, { recursive: true });

  await withRunningShell(
    {
      platform: "darwin",
      configDir: unsupportedConfigDir,
      chooseDirectory: () => unsupportedParent,
    },
    {
      stateFile: join(unsupportedConfigDir, "state.json"),
      exclusivePublish: () => ({
        status: "unsupported",
        reason: "simulated filesystem without RENAME_EXCL",
      }),
    },
    async ({ shell }) => {
      const { origin, token } = extractLauncherOriginAndToken(shell.windows[0]!);
      const picked = await postLauncherRpc(origin, token, {
        _tag: "PickDirectory",
        purpose: "create",
      });
      const failedPublish = await postLauncherRpc(origin, token, {
        _tag: "CreateProject",
        parentDir: picked.body.data.directory,
        name: "never-non-exclusive",
        openAfterCreate: false,
      });
      expect(failedPublish.status).toBe(422);
      expect(failedPublish.body.error?.code).toBe("CreateFailed");
      expect(failedPublish.body.error?.message).toContain(
        "does not support exclusive atomic directory publish",
      );
      expect(existsSync(join(unsupportedParent, "never-non-exclusive"))).toBe(false);
      const unsupportedEntries = await readdir(unsupportedParent);
      expect(unsupportedEntries).toEqual([]);
      const stagedRuns = await readdir(join(unsupportedConfigDir, "staging"));
      expect(stagedRuns).toEqual([]);
    },
  );
});

test("Close Window targets the focused splash after switching away from another editor", async () => {
  const projectA = await makeTaktenProject("focus-a");
  const projectB = await makeTaktenProject("focus-b");
  await withRunningShell(
    { platform: "darwin", ask: () => true },
    { stateFile: join(tmpRoot, "focus.json"), initialPaths: [projectA, projectB] },
    async ({ shell }) => {
      const editorA = shell.windows[0]!;
      editorA.navigate();
      editorA.emitHostMessage({ _tag: "WorkspaceReady" });
      await Effect.runPromise(settled);
      editorA.simulateFocus();
      shell.splashes[1]!.simulateFocus();
      shell.triggerMenu(ACTION_CLOSE_WINDOW);
      await Effect.runPromise(settled);
      expect(editorA.isOpen).toBe(true);
      expect(editorA.isVisible()).toBe(true);
      expect(shell.windows[1]!.isOpen).toBe(false);
      expect(shell.splashes[1]!.isOpen).toBe(false);
    },
  );
});

test("Restart replaces a crashed editor and keeps the focused project active", async () => {
  const project = await makeTaktenProject("restart-active");
  const other = await makeTaktenProject("restart-other");
  await withRunningShell(
    { platform: "darwin", ask: () => true },
    { stateFile: join(tmpRoot, "restart.json"), initialPaths: [project, other] },
    async ({ shell, services }) => {
      const original = shell.windows[0]!;
      original.navigate();
      original.emitHostMessage({ _tag: "WorkspaceReady" });
      await Effect.runPromise(settled);
      original.simulateFocus();
      services.started[0]!.stop();
      await Effect.runPromise(settled);
      expect(shell.questions.at(-1)).toBe("The editor service stopped");
      expect(shell.splashes).toHaveLength(3);
      expect(shell.splashes[2]!.isOpen).toBe(true);
      expect(services.started.map((service) => service.dir)).toEqual([project, other, project]);
      expect(original.isOpen).toBe(false);
      const replacement = shell.windows[2]!;
      shell.triggerReopen();
      await Effect.runPromise(settled);
      expect(shell.splashes[2]!.focusedCount).toBeGreaterThan(0);
      replacement.navigate();
      replacement.emitHostMessage({ _tag: "WorkspaceReady" });
      await Effect.runPromise(settled);
      expect(replacement.isVisible()).toBe(true);
      expect(shell.splashes[2]!.isOpen).toBe(false);
    },
  );
});

test("revoking trust immediately terminates active editor windows and blocks serviceWindow restart bypass (including external multi-instance revocation)", async () => {
  const configDir = join(tmpRoot, "revoke-bypass-config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const stateFile = join(configDir, "state.json");
  const projA = await makeTaktenProject("revoke-live-a", "Revoke Live A");
  const projB = await makeTaktenProject("revoke-live-b", "Revoke Live B");

  await withRunningShell(
    {
      platform: "darwin",
      configDir,
      // Always click "Trust & Open" / "Restart" if asked — serviceWindow MUST NOT even allow restart once untrusted!
      ask: () => true,
    },
    { stateFile, initialPaths: [projA, projB] },
    async ({ shell, services }) => {
      expect(services.started).toHaveLength(2);
      expect(shell.windows).toHaveLength(2);
      const [winA, winB] = shell.windows as [FakeWindow, FakeWindow];
      const [svcA] = services.started;

      // Open Launcher so we can invoke RevokeTrust on live open projB.
      shell.triggerMenu(ACTION_OPEN_LAUNCHER);
      await Bun.sleep(15);
      expect(shell.windows).toHaveLength(3);
      const launcherWin = shell.windows[2]!;
      const { origin, token } = extractLauncherOriginAndToken(launcherWin);

      // 1. Revoking trust on projB immediately unloads & closes its live editor window.
      const revokedB = await postLauncherRpc(origin, token, {
        _tag: "RevokeTrust",
        canonicalDir: projB,
      });
      expect(revokedB.status).toBe(200);
      await Bun.sleep(15);
      expect(winB.isOpen).toBe(false);
      expect(winB.calls).toContain("rules ^* about:blank");
      expect(winB.calls).toContain("load about:blank");
      const viewB = revokedB.body.data.projects.find(
        (p: { canonicalDir: string }) => p.canonicalDir === projB,
      );
      expect(viewB).toMatchObject({ trusted: false, open: false });

      // 2. External instance revokes projA on disk while winA/svcA is still running; then svcA stops/crashes.
      // Even though ask() returns true ("Restart"), serviceWindow checks live disk trust, blocks restart, and closes winA!
      await Effect.runPromise(
        mutateLauncherStateLocked(stateFile, (disk) => revokeTrustedProject(disk, projA), {
          allowedConfigRoot: configDir,
        }),
      );
      const startedBeforeCrash = services.started.length;
      svcA!.stop();
      await Bun.sleep(25);

      expect(services.started).toHaveLength(startedBeforeCrash);
      expect(winA.isOpen).toBe(false);

      // 3. Closing Launcher saves launcherFrame via delta merge without resurrecting revoked trust on projA or projB.
      launcherWin.place = { x: 140, y: 90, width: 980, height: 660 };
      launcherWin.requestClose();
      await Bun.sleep(20);

      const persisted = await Effect.runPromise(
        readLauncherState(stateFile, { allowedConfigRoot: configDir }),
      );
      expect(persisted.trustedProjects).toEqual([]);
      expect(persisted.launcherFrame).toEqual({ x: 140, y: 90, width: 980, height: 660 });
    },
  );
});

async function sendRawHttpRequest(
  port: number,
  chunks: readonly string[],
  delayBetweenChunksMs = 0,
): Promise<{ readonly status: number; readonly raw: string }> {
  const socket = await connectTcp({ host: "localhost", port });
  return new Promise((resolve, reject) => {
    let raw = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      socket.destroy();
      const firstLine = raw.split("\r\n", 1)[0] ?? "";
      const match = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(firstLine);
      resolve({ status: match ? Number(match[1]) : 0, raw });
    };

    socket.setEncoding("utf8");
    socket.on("data", (part: string) => {
      raw += part;
      // Once full HTTP response headers + JSON body arrive (or server closes), parse status.
      const headerEnd = raw.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        const headerBlock = raw.slice(0, headerEnd);
        const lenMatch = /content-length:\s*(\d+)/i.exec(headerBlock);
        if (lenMatch) {
          const bodyBytes = Buffer.byteLength(raw.slice(headerEnd + 4), "utf8");
          if (bodyBytes >= Number(lenMatch[1])) {
            finish();
          }
        }
      }
    });
    socket.on("end", finish);
    socket.on("close", finish);
    socket.on("error", (err) => {
      if (raw.length > 0) finish();
      else if (!settled) {
        settled = true;
        reject(err);
      }
    });

    (async () => {
      for (let i = 0; i < chunks.length; i++) {
        if (settled || socket.destroyed) return;
        socket.write(chunks[i]!);
        if (delayBetweenChunksMs > 0 && i < chunks.length - 1) {
          await Bun.sleep(delayBetweenChunksMs);
        }
      }
    })().catch(() => {});
  });
}

test("Loopback /rpc enforces chunked body byte cap, stalled chunked read timeout, bounded RPC concurrency, and duplicate Host/Origin/Authorization rejection", async () => {
  const stateFile = join(tmpRoot, "state-http-hardening.json");

  await withRunningShell(
    { platform: "darwin" },
    {
      stateFile,
      launcherBodyReadTimeoutMs: 120,
      launcherMaxPendingRpcs: 3,
      launcherIdleTimeoutSeconds: 2,
    },
    async ({ shell }) => {
      const { origin, token } = extractLauncherOriginAndToken(shell.windows[0]!);
      const port = Number(new URL(origin).port);
      const host = `localhost:${port}`;

      // 1. Valid chunked request succeeds (200).
      const validBody = JSON.stringify({ _tag: "ListProjects" });
      const validChunk = `${Buffer.byteLength(validBody).toString(16)}\r\n${validBody}\r\n0\r\n\r\n`;
      const okChunked = await sendRawHttpRequest(port, [
        `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${validChunk}`,
      ]);
      expect(okChunked.status).toBe(200);

      // 2. Oversized chunked request (> 64 KiB without Content-Length) -> 413 PayloadTooLarge.
      const thirtySixKb = "x".repeat(36 * 1024);
      const chunkHex = Buffer.byteLength(thirtySixKb).toString(16);
      const oversizeChunked = await sendRawHttpRequest(port, [
        `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${token}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`,
        `${chunkHex}\r\n${thirtySixKb}\r\n`,
        `${chunkHex}\r\n${thirtySixKb}\r\n0\r\n\r\n`,
      ]);
      expect(oversizeChunked.status).toBe(413);

      // 3. Stalled mid-chunked body -> 408 RequestTimeout within bodyReadTimeoutMs.
      const partialPayload = '{"_tag":"List';
      const stalledChunked = await sendRawHttpRequest(
        port,
        [
          `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${token}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${partialPayload.length.toString(16)}\r\n${partialPayload}\r\n`,
          // Wait past 120ms bodyReadTimeoutMs without sending terminating 0\r\n\r\n!
          "",
        ],
        260,
      );
      expect(stalledChunked.status).toBe(408);

      // 4. Duplicate Authorization headers (even with two identical valid tokens) -> 401.
      const dupAuth = await sendRawHttpRequest(port, [
        `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${token}\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${Buffer.byteLength(validBody)}\r\nConnection: close\r\n\r\n${validBody}`,
      ]);
      expect(dupAuth.status).toBe(401);

      // 5. Duplicate Origin headers -> 403.
      for (const secondOrigin of [origin, "http://evil.example"]) {
        const dupOrigin = await sendRawHttpRequest(port, [
          `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nOrigin: ${secondOrigin}\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${Buffer.byteLength(validBody)}\r\nConnection: close\r\n\r\n${validBody}`,
        ]);
        expect(dupOrigin.status).toBe(403);
      }

      // 6. Duplicate Host headers -> strictly rejected (400 at HTTP parser or 403 at host guard, never 200).
      for (const secondHost of [host, "evil.example"]) {
        const dupHost = await sendRawHttpRequest(port, [
          `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nHost: ${secondHost}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${Buffer.byteLength(validBody)}\r\nConnection: close\r\n\r\n${validBody}`,
        ]);
        expect([400, 403]).toContain(dupHost.status);
      }

      // 7. Conflicting Content-Length + Transfer-Encoding -> rejected (400).
      const smuggling = await sendRawHttpRequest(port, [
        `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${token}\r\nContent-Length: ${Buffer.byteLength(validBody)}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${validChunk}`,
      ]);
      expect(smuggling.status).toBe(400);

      // 8. Bounded concurrency cap (maxPendingRpcs = 3): 3 slow in-flight chunked requests saturate slots,
      // causing the 4th concurrent /rpc call to immediately return 429 TooManyRequests!
      const slowRequests = Array.from({ length: 3 }, () =>
        sendRawHttpRequest(
          port,
          [
            `POST /rpc HTTP/1.1\r\nHost: ${host}\r\nOrigin: ${origin}\r\nAuthorization: Bearer ${token}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n${partialPayload.length.toString(16)}\r\n${partialPayload}\r\n`,
            "",
          ],
          220,
        ),
      );
      await Bun.sleep(35);
      const overflowRes = await postLauncherRpc(origin, token, { _tag: "ListProjects" });
      expect(overflowRes.status).toBe(429);
      expect(overflowRes.body.error?.code).toBe("TooManyRequests");

      await Promise.all(slowRequests);
      // Once the timed-out requests drain, normal /rpc succeeds again.
      const recovered = await postLauncherRpc(origin, token, { _tag: "ListProjects" });
      expect(recovered.status).toBe(200);
    },
  );
});

test("real WebView renders Launcher tabs and enforces [hidden] display:none across panel transitions", async () => {
  const stateFile = join(tmpRoot, "state-real-webview.json");
  const seededGame = await makeTaktenProject("webview-alpha", "WebView Alpha");

  await withRunningShell(
    {
      platform: "darwin",
      chooseDirectory: () => seededGame,
    },
    { stateFile },
    async ({ shell }) => {
      const launcherWin = shell.windows[0]!;
      const { origin, token } = extractLauncherOriginAndToken(launcherWin);

      // Import a project so the list view renders real rows.
      const imported = await postLauncherRpc(origin, token, { _tag: "ImportProject" });
      expect(imported.status).toBe(200);

      const view = await openWebView({ width: 960, height: 640 });
      try {
        await view.navigate(`${origin}/`);
        // Deliver the session token using the exact lockedWindow handover script.
        const handoverScript = launcherWin.scripts().at(-1)!;
        await view.evaluate(`(() => { ${handoverScript}\n})()`);

        // Wait until initial ListProjects RPC populates #count-all === "1".
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const countText = await view.evaluate(
            `document.getElementById("count-all")?.textContent ?? ""`,
          );
          if (countText === "1") break;
          await Bun.sleep(20);
        }

        const initialDisplays = (await view.evaluate(`({
          countAll: document.getElementById("count-all")?.textContent,
          bannerHidden: document.getElementById("banner")?.hidden,
          bannerDisplay: getComputedStyle(document.getElementById("banner")).display,
          toolbarHidden: document.getElementById("list-toolbar")?.hidden,
          toolbarDisplay: getComputedStyle(document.getElementById("list-toolbar")).display,
          listHidden: document.getElementById("project-list")?.hidden,
          listDisplay: getComputedStyle(document.getElementById("project-list")).display,
          createHidden: document.getElementById("create-view")?.hidden,
          createDisplay: getComputedStyle(document.getElementById("create-view")).display,
          firstRowTitle: document.querySelector(".project-title")?.textContent ?? "",
        })`)) as Record<string, unknown>;

        expect(initialDisplays).toEqual({
          countAll: "1",
          bannerHidden: true,
          bannerDisplay: "none",
          toolbarHidden: false,
          toolbarDisplay: "flex",
          listHidden: false,
          listDisplay: "flex",
          createHidden: true,
          createDisplay: "none",
          firstRowTitle: "WebView Alpha",
        });

        // Switch to "New Project" view via the single primary header CTA: #list-toolbar and #project-list hide, #create-toolbar and #create-view show!
        await view.evaluate(`document.getElementById("btn-goto-create").click()`);
        const createTabDisplays = (await view.evaluate(`({
          toolbarHidden: document.getElementById("list-toolbar")?.hidden,
          toolbarDisplay: getComputedStyle(document.getElementById("list-toolbar")).display,
          createToolbarDisplay: getComputedStyle(document.getElementById("create-toolbar")).display,
          listHidden: document.getElementById("project-list")?.hidden,
          listDisplay: getComputedStyle(document.getElementById("project-list")).display,
          createHidden: document.getElementById("create-view")?.hidden,
          createDisplay: getComputedStyle(document.getElementById("create-view")).display,
          sidebarHasCreateNav: Boolean(document.querySelector('[data-nav="create"]')),
        })`)) as Record<string, unknown>;

        expect(createTabDisplays).toEqual({
          toolbarHidden: true,
          toolbarDisplay: "none",
          createToolbarDisplay: "flex",
          listHidden: true,
          listDisplay: "none",
          createHidden: false,
          createDisplay: "flex",
          sidebarHasCreateNav: false,
        });

        // Switch to "Pinned" tab: #create-view returns to display: none, empty state renders cleanly!
        await view.evaluate(`document.querySelector('[data-nav="pinned"]').click()`);
        const pinnedTabDisplays = (await view.evaluate(`({
          toolbarDisplay: getComputedStyle(document.getElementById("list-toolbar")).display,
          listDisplay: getComputedStyle(document.getElementById("project-list")).display,
          createDisplay: getComputedStyle(document.getElementById("create-view")).display,
          emptyTitle: document.querySelector(".empty-title")?.textContent ?? "",
          modalDisplay: getComputedStyle(document.getElementById("revoke-modal")).display,
        })`)) as Record<string, unknown>;

        expect(pinnedTabDisplays).toEqual({
          toolbarDisplay: "flex",
          listDisplay: "flex",
          createDisplay: "none",
          emptyTitle: "No pinned projects",
          modalDisplay: "none",
        });

        // Verify trust indicator updates and revoke confirmation modal opens from the `···` overflow popover menu!
        await Effect.runPromise(
          mutateLauncherStateLocked(stateFile, (disk) => withTrustedProject(disk, seededGame), {
            allowedConfigRoot: dirname(stateFile),
          }),
        );
        await view.evaluate(`document.querySelector('[data-nav="all"]').click()`);
        await view.evaluate(`window.dispatchEvent(new Event("focus"))`);
        const waitTrustedDeadline = Date.now() + 10_000;
        while (Date.now() < waitTrustedDeadline) {
          const trusted = await view.evaluate(
            `document.querySelector(".trust-indicator")?.getAttribute("data-trusted") === "true"`,
          );
          if (trusted) break;
          await Bun.sleep(15);
        }

        await view.evaluate(`document.querySelector(".more-btn").click()`);
        expect(await view.evaluate(`Boolean(document.querySelector(".revoke-trust-btn"))`)).toBe(
          true,
        );
        await view.evaluate(`document.querySelector(".revoke-trust-btn").click()`);
        const modalShown = (await view.evaluate(`({
          modalDisplay: getComputedStyle(document.getElementById("revoke-modal")).display,
          modalText: document.getElementById("revoke-modal-body")?.textContent ?? "",
        })`)) as { modalDisplay: string; modalText: string };
        expect(modalShown.modalDisplay).toBe("flex");
        expect(modalShown.modalText).toContain("immediately close");
        expect(modalShown.modalText).toContain("discard unsaved changes");

        // Cancel keeps modal hidden and preserves trust; Confirm revokes trust!
        await view.evaluate(`document.getElementById("revoke-cancel").click()`);
        expect(
          await view.evaluate(`getComputedStyle(document.getElementById("revoke-modal")).display`),
        ).toBe("none");

        await view.evaluate(`document.querySelector(".more-btn").click()`);
        await view.evaluate(`document.querySelector(".revoke-trust-btn").click()`);
        await view.evaluate(`document.getElementById("revoke-confirm").click()`);
        const waitUntrustedDeadline = Date.now() + 10_000;
        while (Date.now() < waitUntrustedDeadline) {
          const untrusted = await view.evaluate(
            `document.querySelector(".trust-indicator")?.getAttribute("data-trusted") === "false"`,
          );
          if (untrusted) break;
          await Bun.sleep(15);
        }
        await view.evaluate(`document.querySelector(".more-btn").click()`);
        expect(await view.evaluate(`Boolean(document.querySelector(".revoke-trust-btn"))`)).toBe(
          false,
        );
      } finally {
        view.close();
      }
    },
  );
}, 20_000);

test("RevokeTrust awaits full service process exit, blocks per-retry port restart bypass, and coalesces concurrent double-opens", async () => {
  // 1. RevokeTrust awaits async service finalizer completion + stopping state serializes concurrent re-open;
  //    AND concurrent double-open while disk state lock is held spawns ONLY 1 service and 1 window!
  const configDir = join(tmpRoot, "await-stop-and-coalesce-config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const stateFile = join(configDir, "state.json");
  const projSlowStop = await makeTaktenProject("slow-stop-game", "Slow Stop Game");
  const projRaceOpen = await makeTaktenProject("race-open-game", "Race Open Game");

  // Seed both projects as trusted & registered so OpenProject goes straight into openTrustedProject.
  let initialState = EMPTY_SHELL_STATE;
  initialState = withTrustedProject(initialState, projSlowStop);
  initialState = withTrustedProject(initialState, projRaceOpen);
  await Effect.runPromise(
    writeLauncherState(stateFile, initialState, { allowedConfigRoot: configDir }),
  );

  let slowServiceRunning = false;
  let slowServiceFullyExited = false;
  let raceOpenSpawnCount = 0;
  let nextPort = 8200;
  let approvePrompt = false;

  await withRunningShell(
    {
      platform: "darwin",
      configDir,
      ask: () => approvePrompt,
    },
    {
      stateFile,
      startProjectService: (dir) =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const port = nextPort++;
            if (dir === projSlowStop) {
              slowServiceRunning = true;
              slowServiceFullyExited = false;
            }
            if (dir === projRaceOpen) {
              raceOpenSpawnCount++;
            }
            const reports = yield* Queue.unbounded<ServiceReport>();
            const svc: Service = {
              session: {
                origin: `http://localhost:${port}`,
                token: Redacted.make(`token-svc-${port}`, { label: "token" }),
              },
              reports,
              send: () => {},
              onStopped: () => {},
            };
            return svc;
          }),
          () =>
            dir === projSlowStop
              ? Effect.promise(async () => {
                  await Bun.sleep(70);
                  slowServiceRunning = false;
                  slowServiceFullyExited = true;
                })
              : Effect.void,
        ),
    },
    async ({ shell }) => {
      const { origin, token } = extractLauncherOriginAndToken(shell.windows[0]!);

      // Register both projects via ListProjects/OpenProject.
      await Effect.runPromise(
        mutateLauncherStateLocked(
          stateFile,
          (disk) => ({
            ...disk,
            recentProjects: [projSlowStop, projRaceOpen],
          }),
          { allowedConfigRoot: configDir },
        ),
      );

      // Part A: Open projSlowStop, then fire RevokeTrust + concurrent OpenProject during the 70ms stopping window.
      const openedSlow = await postLauncherRpc(origin, token, {
        _tag: "OpenProject",
        canonicalDir: projSlowStop,
      });
      expect(openedSlow.body.data.outcome).toBe("opened");
      await Bun.sleep(15);
      expect(slowServiceRunning).toBe(true);
      expect(slowServiceFullyExited).toBe(false);

      approvePrompt = false;
      const revokePromise = postLauncherRpc(origin, token, {
        _tag: "RevokeTrust",
        canonicalDir: projSlowStop,
      });
      await Bun.sleep(15);
      // While projSlowStop is in `stopping` state (70ms teardown still running), concurrent OpenProject waits and then hits trust prompt!
      const reopenDuringStopping = postLauncherRpc(origin, token, {
        _tag: "OpenProject",
        canonicalDir: projSlowStop,
      });

      const revokedRes = await revokePromise;
      // At the exact moment RevokeTrust resolves, the child service finalizer MUST have completely exited!
      expect(revokedRes.status).toBe(200);
      expect(slowServiceFullyExited).toBe(true);
      expect(slowServiceRunning).toBe(false);

      const reopenRes = await reopenDuringStopping;
      expect(reopenRes.body.data.outcome).toBe("cancelled");

      // Part B: Hold OS flock on state.json.lock for 60ms while firing TWO concurrent OpenProject calls on projRaceOpen!
      const heldLease = await Effect.runPromise(
        tryAcquireLease(`${stateFile}.lock`, { create: true }),
      );
      expect(heldLease).toBeDefined();

      const concurrentOpens = Promise.all([
        postLauncherRpc(origin, token, { _tag: "OpenProject", canonicalDir: projRaceOpen }),
        postLauncherRpc(origin, token, { _tag: "OpenProject", canonicalDir: projRaceOpen }),
      ]);
      // Give both RPC fibers time to enter openTrustedProject while blocked on state.json.lock.
      await Bun.sleep(45);
      await Effect.runPromise(heldLease!.release);

      const [open1, open2] = await concurrentOpens;
      const outcomes = [open1.body.data.outcome, open2.body.data.outcome].sort();
      expect(outcomes).toEqual(["focused", "opened"]);
      expect(raceOpenSpawnCount).toBe(1);
    },
  );

  // 2. Per-retry trust re-verification inside serviceWindow startOnAllowedPort:
  //    Attempt 0 collides with an already-used port; before Attempt 1 runs, trust is revoked on disk -> startup aborts!
  const retryConfigDir = join(tmpRoot, "per-retry-trust-config");
  await mkdir(retryConfigDir, { recursive: true, mode: 0o700 });
  const retryStateFile = join(retryConfigDir, "state.json");
  const retryGame = await makeTaktenProject("retry-port-game", "Retry Port Game");
  await Effect.runPromise(
    writeLauncherState(retryStateFile, withTrustedProject(EMPTY_SHELL_STATE, retryGame), {
      allowedConfigRoot: retryConfigDir,
    }),
  );

  const sharedPorts = new Map<string, string>([["8300", "other-project\0other-token"]]);
  let retryAttempt = 0;

  await withRunningShell(
    {
      platform: "darwin",
      configDir: retryConfigDir,
      ask: () => true,
    },
    {
      stateFile: retryStateFile,
      initialPaths: [retryGame],
      usedPorts: sharedPorts,
      startProjectService: () =>
        Effect.acquireRelease(
          Effect.gen(function* () {
            const currentAttempt = retryAttempt++;
            const assignedPort = currentAttempt === 0 ? 8300 : 8301;
            const reports = yield* Queue.unbounded<ServiceReport>();
            return {
              attempt: currentAttempt,
              service: {
                session: {
                  origin: `http://localhost:${assignedPort}`,
                  token: Redacted.make(`token-retry-${assignedPort}`, { label: "token" }),
                },
                reports,
                send: () => {},
                onStopped: () => {},
              } satisfies Service,
            };
          }),
          ({ attempt }) =>
            attempt === 0
              ? // Port 8300 collided, so Attempt 0's scope closes right before Attempt 1 begins;
                // revoke trust here so Attempt 1's pre-attempt `ensureTrusted` check aborts before spawning!
                mutateLauncherStateLocked(
                  retryStateFile,
                  (disk) => revokeTrustedProject(disk, retryGame),
                  { allowedConfigRoot: retryConfigDir },
                ).pipe(Effect.asVoid, Effect.orDie)
              : Effect.void,
        ).pipe(Effect.map(({ service }) => service)),
    },
    async ({ shell }) => {
      await Bun.sleep(25);
      // Attempt 0 detected revoked trust immediately and aborted BEFORE spawning Attempt 1 or loading any service URL!
      expect(retryAttempt).toBe(1);
      expect(shell.windows).toHaveLength(0);
      expect(shell.splashes).toHaveLength(1);
      expect(shell.splashes[0]!.isOpen).toBe(false);
      expect(
        shell.splashes[0]!.calls.some((call) => call.includes("8300") || call.includes("8301")),
      ).toBe(false);
    },
  );
});

test("external state.json recentProjects changes synchronously rebuild ApplicationMenu and DockMenu labels and route clicks by atomic snapshot", async () => {
  const menuConfigDir = join(tmpRoot, "r4-menu-snapshot-config");
  await mkdir(menuConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(menuConfigDir, 0o700);
  const stateFile = join(menuConfigDir, "state.json");
  const stateOpts = { allowedConfigRoot: menuConfigDir };

  const projAlpha = await makeTaktenProject("r4-menu-alpha", "Menu Alpha");
  const projBeta = await makeTaktenProject("r4-menu-beta", "Menu Beta");
  const projGamma = await makeTaktenProject("r4-menu-gamma", "Menu Gamma");

  let initial = EMPTY_SHELL_STATE;
  // Seed recent order: [projAlpha, projBeta] (upsert Beta first, then Alpha with touchRecent so Alpha is index 0).
  initial = upsertLauncherProject(withTrustedProject(initial, projBeta), {
    canonicalDir: projBeta,
    name: "Menu Beta",
    source: "opened",
    touchRecent: true,
  });
  initial = upsertLauncherProject(withTrustedProject(initial, projAlpha), {
    canonicalDir: projAlpha,
    name: "Menu Alpha",
    source: "opened",
    touchRecent: true,
  });
  await Effect.runPromise(writeLauncherState(stateFile, initial, stateOpts));

  await withRunningShell(
    {
      platform: "darwin",
      configDir: menuConfigDir,
      ask: () => true,
    },
    {
      stateFile,
      liveClock: true,
    },
    async ({ shell, services }) => {
      const readRecentLabelsFromAppMenu = (): string[] => {
        const latestMenu = shell.applicationMenus.at(-1) ?? [];
        const fileMenu = latestMenu.find((m) => m.type !== "separator" && m.label === "File");
        const recentMenu =
          fileMenu?.type !== "separator"
            ? fileMenu?.submenu?.find((m) => m.type !== "separator" && m.label === "Open Recent")
            : undefined;
        return (recentMenu?.type !== "separator" ? (recentMenu?.submenu ?? []) : [])
          .filter(
            (item): item is Extract<MenuItem, { readonly type?: "normal" }> =>
              item.type !== "separator",
          )
          .map((item) => item.label ?? "");
      };

      const readRecentLabelsFromDockMenu = (): string[] => {
        const latestDock = shell.dockMenus.at(-1) ?? [];
        return latestDock
          .filter(
            (item): item is Extract<MenuItem, { readonly type?: "normal" }> =>
              item.type !== "separator" && (item.action ?? "").startsWith(ACTION_RECENT_PREFIX),
          )
          .map((item) => item.label ?? "");
      };

      expect(readRecentLabelsFromAppMenu()[0]).toContain("r4-menu-alpha");
      expect(readRecentLabelsFromAppMenu()[1]).toContain("r4-menu-beta");
      expect(readRecentLabelsFromDockMenu()[0]).toContain("r4-menu-alpha");

      // Externally rewrite `state.json` (simulating another desktop instance promoting `projGamma` to index 0
      // and removing `projAlpha` from recentProjects)!
      let externalNext = EMPTY_SHELL_STATE;
      externalNext = upsertLauncherProject(withTrustedProject(externalNext, projBeta), {
        canonicalDir: projBeta,
        name: "Menu Beta",
        source: "opened",
        touchRecent: true,
      });
      externalNext = upsertLauncherProject(withTrustedProject(externalNext, projGamma), {
        canonicalDir: projGamma,
        name: "Menu Gamma",
        source: "opened",
        touchRecent: true,
      });
      await Effect.runPromise(writeLauncherState(stateFile, externalNext, stateOpts));

      // Trigger live state read via Launcher `/rpc` `ListProjects` -> MUST synchronously rebuild native menus!
      const launcherWin = shell.windows[0]!;
      const { origin, token } = extractLauncherOriginAndToken(launcherWin);
      const listRes = await postLauncherRpc(origin, token, { _tag: "ListProjects" });
      expect(listRes.status).toBe(200);

      expect(readRecentLabelsFromAppMenu()).toHaveLength(2);
      expect(readRecentLabelsFromAppMenu()[0]).toContain("r4-menu-gamma");
      expect(readRecentLabelsFromAppMenu()[1]).toContain("r4-menu-beta");
      expect(readRecentLabelsFromDockMenu()[0]).toContain("r4-menu-gamma");
      expect(readRecentLabelsFromDockMenu()[1]).toContain("r4-menu-beta");

      // Stale generation `g1` (`open-recent:g1:i0`) and bare legacy `"recent:0"` MUST be rejected with 0 opens!
      shell.triggerMenu("recent:0");
      shell.triggerMenu("open-recent:g1:i0");
      shell.triggerMenu("open-recent:0");
      await Bun.sleep(40);
      expect(services.started).toHaveLength(0);

      // Clicking generation `g2` (`open-recent:g2:i0`) MUST open `projGamma` (matching the refreshed menu label)!
      shell.triggerMenu("open-recent:g2:i0");
      const openDeadline = Date.now() + 10_000;
      while (services.started.length === 0 && Date.now() < openDeadline) {
        await Bun.sleep(10);
      }
      expect(services.started.map((s) => s.dir)).toEqual([projGamma]);
    },
  );
});

test("real 2-process Bun.spawn cross-instance trust revocation automatically stops active service and closes editor window in running peer instance", async () => {
  const peerConfigDir = join(tmpRoot, "r3-cross-instance-revoke-config");
  await mkdir(peerConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(peerConfigDir, 0o700);
  const stateFile = join(peerConfigDir, "state.json");
  const stateOpts = { allowedConfigRoot: peerConfigDir };

  const peerProject = await makeTaktenProject("r3-peer-live-game", "Peer Live Game");
  await Effect.runPromise(
    writeLauncherState(
      stateFile,
      upsertLauncherProject(withTrustedProject(EMPTY_SHELL_STATE, peerProject), {
        canonicalDir: peerProject,
        name: "Peer Live Game",
        source: "opened",
        touchRecent: true,
      }),
      stateOpts,
    ),
  );

  const isPidAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  const hostStatusFile = join(peerConfigDir, ".host-status.json");
  const revokerStatusFile = join(peerConfigDir, ".revoker-status.json");
  const workerScript = join(import.meta.dir, "testing", "shellInstanceWorker.ts");

  const readJsonIfReady = (filePath: string): Record<string, any> | null => {
    if (!existsSync(filePath)) return null;
    try {
      return JSON.parse(readFileSync(filePath, "utf8")) as Record<string, any>;
    } catch {
      return null;
    }
  };

  // Process A: opens `peerProject`, starts real child service + process-group helper, and keeps session running.
  const procA = Bun.spawn(
    [
      process.execPath,
      "--no-install",
      workerScript,
      "host-active",
      peerConfigDir,
      stateFile,
      peerProject,
      hostStatusFile,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    let openedInfo: Record<string, any> | null = null;
    const bootDeadline = Date.now() + 15_000;
    while (Date.now() < bootDeadline) {
      const status = readJsonIfReady(hostStatusFile);
      if (status?.phase === "opened" && typeof status.helperPid === "number") {
        openedInfo = status;
        break;
      }
      await Bun.sleep(15);
    }
    expect(openedInfo).not.toBeNull();
    const helperPid = openedInfo!.helperPid as number;
    expect(helperPid).toBeGreaterThan(0);
    expect(isPidAlive(helperPid)).toBe(true);
    expect(openedInfo!.windowCount).toBe(1);

    // Process B: separate OS process revokes trust on shared `state.json` under OS `flock`.
    const procB = Bun.spawn(
      [
        process.execPath,
        "--no-install",
        workerScript,
        "revoker",
        peerConfigDir,
        stateFile,
        peerProject,
        revokerStatusFile,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const [codeB, stderrB] = await Promise.all([procB.exited, new Response(procB.stderr).text()]);
    expect({ codeB, stderrB }).toEqual({ codeB: 0, stderrB: "" });

    // Process A must automatically detect the external revocation, unload & close its window,
    // kill & reap its child service process group, and exit cleanly without restart prompts!
    const [codeA, stderrA] = await Promise.all([procA.exited, new Response(procA.stderr).text()]);
    expect(codeA).toBe(0);
    expect(stderrA).not.toContain("Unhandled");

    const finalStatus = readJsonIfReady(hostStatusFile);
    expect(finalStatus?.phase).toBe("revoked_stopped");
    expect(finalStatus?.openWindowCount).toBe(0);
    expect(finalStatus?.asks).toEqual([]);
    expect(finalStatus?.calls).toContain("rules ^* about:blank");
    expect(finalStatus?.calls).toContain("load about:blank");

    const reapDeadline = Date.now() + 10_000;
    while (isPidAlive(helperPid) && Date.now() < reapDeadline) {
      await Bun.sleep(10);
    }
    expect(isPidAlive(helperPid)).toBe(false);
  } finally {
    procA.kill();
  }
}, 30_000);

test("interrupting openProject during disk lock or window/service init releases opening slot and reaps half-started resources, and Menu + Launcher RPC concurrent opens coalesce", async () => {
  const configDir = join(tmpRoot, "r3-interrupt-and-menu-coalesce-config");
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  const stateFile = join(configDir, "state.json");
  const stateOpts = { allowedConfigRoot: configDir };

  const gameLockInterrupt = await makeTaktenProject("r3-lock-interrupt-game", "Lock Interrupt");
  const gameInitInterrupt = await makeTaktenProject("r3-init-interrupt-game", "Init Interrupt");
  const gameCrossEntry = await makeTaktenProject("r3-menu-rpc-coalesce-game", "Cross Entry");

  let seeded = EMPTY_SHELL_STATE;
  for (const dir of [gameLockInterrupt, gameInitInterrupt, gameCrossEntry]) {
    seeded = upsertLauncherProject(withTrustedProject(seeded, dir), {
      canonicalDir: dir,
      source: "opened",
      touchRecent: true,
    });
  }
  await Effect.runPromise(writeLauncherState(stateFile, seeded, stateOpts));

  let nextPort = 8600;
  let blockInitGameStartup = true;
  let initGameEnteredStartup = false;
  let halfStartedServiceReaped = false;
  let crossEntryStartCount = 0;

  await withRunningShell(
    {
      platform: "darwin",
      configDir,
      ask: () => true,
    },
    {
      stateFile,
      liveClock: true,
      startProjectService: (dir) =>
        Effect.gen(function* () {
          const startedBlocked = dir === gameInitInterrupt && blockInitGameStartup;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              if (startedBlocked) {
                halfStartedServiceReaped = true;
              }
            }),
          );
          if (startedBlocked) {
            initGameEnteredStartup = true;
            const never = yield* Deferred.make<void>();
            yield* Deferred.await(never);
          }
          if (dir === gameCrossEntry) {
            crossEntryStartCount++;
            yield* Effect.sleep("40 millis");
          }
          const port = nextPort++;
          const reports = yield* Queue.unbounded<ServiceReport>();
          return {
            session: {
              origin: `http://localhost:${port}`,
              token: Redacted.make(`token-r3-${port}`, { label: "token" }),
            },
            reports,
            send: () => {},
            onStopped: () => {},
          } satisfies Service;
        }),
    },
    async ({ shell }) => {
      const launcherWin1 = shell.windows[0]!;
      const { origin: origin1, token: token1 } = extractLauncherOriginAndToken(launcherWin1);

      // 1A. Interrupt `openProject` while waiting on disk `state.json.lock` by closing the Launcher window!
      const lockPath = `${stateFile}.lock`;
      const heldLease = await Effect.runPromise(tryAcquireLease(lockPath, { create: true }));
      expect(heldLease).not.toBeNull();

      const interruptedLockRpc = postLauncherRpc(origin1, token1, {
        _tag: "OpenProject",
        canonicalDir: gameLockInterrupt,
      }).catch(() => null);

      await Bun.sleep(25);
      // Closing Launcher window interrupts its scoped RPC fiber while `openTrustedProject` holds `openingSlot`!
      launcherWin1.close();
      const interruptedReply1 = await interruptedLockRpc;
      expect(interruptedReply1 === null || interruptedReply1.status === 503).toBe(true);
      await Effect.runPromise(heldLease!.release);

      // Re-open Launcher via native menu once `launcherWin1` finishes teardown, then immediately open `gameLockInterrupt` -> MUST NOT deadlock!
      const reopenDeadline = Date.now() + 10_000;
      while (
        !shell.windows.some((w) => w.isOpen && w.title === LAUNCHER_WINDOW_TITLE) &&
        Date.now() < reopenDeadline
      ) {
        shell.triggerMenu(ACTION_OPEN_LAUNCHER);
        await Bun.sleep(15);
      }
      const launcherWin2 = shell.windows.find(
        (w) => w.isOpen && w.title === LAUNCHER_WINDOW_TITLE,
      )!;
      expect(launcherWin2).toBeDefined();
      const { origin: origin2, token: token2 } = extractLauncherOriginAndToken(launcherWin2);

      const retryAfterLockInterrupt = await postLauncherRpc(origin2, token2, {
        _tag: "OpenProject",
        canonicalDir: gameLockInterrupt,
      });
      expect(retryAfterLockInterrupt.status).toBe(200);
      expect(retryAfterLockInterrupt.body.data.outcome).toBe("opened");

      // 1B. Interrupt `openProject` during window/service startup (`startProjectService` half-started) ->
      //     reaps half-started resource, clears `openingSlot`, and immediate retry succeeds!
      const interruptedInitRpc = postLauncherRpc(origin2, token2, {
        _tag: "OpenProject",
        canonicalDir: gameInitInterrupt,
      }).catch(() => null);

      const enterStartupDeadline = Date.now() + 10_000;
      while (!initGameEnteredStartup && Date.now() < enterStartupDeadline) {
        await Bun.sleep(10);
      }
      expect(initGameEnteredStartup).toBe(true);

      // Close `launcherWin2` to interrupt the in-flight RPC fiber while `serviceWindow` is mid-startup!
      launcherWin2.close();
      await interruptedInitRpc;

      const reapInitDeadline = Date.now() + 10_000;
      while (!halfStartedServiceReaped && Date.now() < reapInitDeadline) {
        await Bun.sleep(10);
      }
      expect(halfStartedServiceReaped).toBe(true);

      // Unblock `gameInitInterrupt` and verify opening it right away succeeds cleanly!
      blockInitGameStartup = false;
      const reopenDeadline2 = Date.now() + 10_000;
      while (
        !shell.windows.some((w) => w.isOpen && w.title === LAUNCHER_WINDOW_TITLE) &&
        Date.now() < reopenDeadline2
      ) {
        shell.triggerMenu(ACTION_OPEN_LAUNCHER);
        await Bun.sleep(15);
      }
      const launcherWin3 = shell.windows.find(
        (w) => w.isOpen && w.title === LAUNCHER_WINDOW_TITLE,
      )!;
      const { origin: origin3, token: token3 } = extractLauncherOriginAndToken(launcherWin3);

      const retryAfterInitInterrupt = await postLauncherRpc(origin3, token3, {
        _tag: "OpenProject",
        canonicalDir: gameInitInterrupt,
      });
      expect(retryAfterInitInterrupt.status).toBe(200);
      expect(retryAfterInitInterrupt.body.data.outcome).toBe("opened");

      // 2. Cross-entry concurrent open: Native Menu (`open-recent:g<N>:i<idx>`) + Launcher `/rpc` (`OpenProject`)
      //    fired simultaneously for `gameCrossEntry` coalesce onto 1 single service and 1 single window!
      const liveState = await Effect.runPromise(readLauncherState(stateFile, stateOpts));
      const recentIdx = liveState.recentProjects.indexOf(gameCrossEntry);
      expect(recentIdx).toBeGreaterThanOrEqual(0);

      const latestAppMenu = shell.applicationMenus.at(-1) ?? [];
      const fileSub = latestAppMenu.find((m) => m.type !== "separator" && m.label === "File");
      const recentSub =
        fileSub?.type !== "separator"
          ? fileSub?.submenu?.find((m) => m.type !== "separator" && m.label === "Open Recent")
          : undefined;
      const liveRecentItem =
        recentSub?.type !== "separator" ? recentSub?.submenu?.[recentIdx] : undefined;
      const liveRecentAction =
        liveRecentItem && liveRecentItem.type !== "separator" ? liveRecentItem.action : undefined;
      expect(liveRecentAction).toMatch(/^open-recent:g[1-9]\d*:i\d+$/);

      shell.triggerMenu(liveRecentAction!);
      const rpcConcurrent = await postLauncherRpc(origin3, token3, {
        _tag: "OpenProject",
        canonicalDir: gameCrossEntry,
      });
      expect(rpcConcurrent.status).toBe(200);
      expect(["opened", "focused"]).toContain(rpcConcurrent.body.data.outcome);
      await Bun.sleep(60);

      expect(crossEntryStartCount).toBe(1);
      const openCrossWindows = shell.windows.filter(
        (w) => w.isOpen && w.title === "r3-menu-rpc-coalesce-game",
      );
      expect(openCrossWindows).toHaveLength(1);
    },
  );
}, 15_000);

/**
 * Resolves `api/` from `cacheHintDir` if already unpacked, or unpacks strictly inside an isolated
 * `mkdtemp` directory (copying `${cacheHintDir}/archives/*.tar.gz` -> `${tempDir}/archives/*.tar.gz`)
 * with `try / finally { rmSync(...) }` armed on the VERY FIRST line after `mkdtemp` so early throws
 * never leak temp directories and never write into `node_modules/.cache` or the repository worktree.
 */
async function withIsolatedDevkitApiDir<A>(
  cacheHintDir: string,
  run: (devkitApiDir: string) => Promise<A>,
  options: {
    readonly httpLayer?: Layer.Layer<HttpClient.HttpClient>;
    readonly coreArchive?: Archive;
    readonly onTempDirCreated?: (tempDir: string) => void;
  } = {},
): Promise<A> {
  const preUnpackedApiDir = resolve(cacheHintDir, "api");
  if (
    options.coreArchive === undefined &&
    existsSync(join(preUnpackedApiDir, "preload/.generated/compiled.ts"))
  ) {
    return run(preUnpackedApiDir);
  }

  const tempDevkitCacheDir = await mkdtemp(join(tmpdir(), "takten-test-devkit-"));
  try {
    options.onTempDirCreated?.(tempDevkitCacheDir);
    const srcArchivesDir = join(cacheHintDir, "archives");
    if (existsSync(srcArchivesDir)) {
      const dstArchivesDir = join(tempDevkitCacheDir, "archives");
      await mkdir(dstArchivesDir, { recursive: true, mode: 0o700 });
      for (const entry of await readdir(srcArchivesDir)) {
        if (entry.endsWith(".tar.gz")) {
          copyFileSync(join(srcArchivesDir, entry), join(dstArchivesDir, entry));
        }
      }
    }
    const unpackEffect =
      options.coreArchive === undefined
        ? unpackDevkit(tempDevkitCacheDir)
        : Effect.scoped(
            Effect.gen(function* () {
              const fs = yield* FileSystem.FileSystem;
              const bytes = yield* fetchArchive(options.coreArchive!, tempDevkitCacheDir);
              yield* digestArchive(bytes);
              const temporary = yield* fs.makeTempDirectoryScoped({
                directory: tempDevkitCacheDir,
                prefix: "devkit-",
              });
              yield* unpackArchive(bytes, temporary, ["api/**"]);
              const target = join(tempDevkitCacheDir, "api");
              yield* fs.remove(target, { recursive: true, force: true });
              yield* fs.rename(join(temporary, "api"), target);
            }),
          );
    await Effect.runPromise(
      unpackEffect.pipe(
        Effect.provide(Layer.merge(BunServices.layer, options.httpLayer ?? FetchHttpClient.layer)),
      ),
    );
    return await run(join(tempDevkitCacheDir, "api"));
  } finally {
    rmSync(tempDevkitCacheDir, { recursive: true, force: true });
  }
}

test("real editor + Launcher WebViews traverse Electrobun's real eventBridge/preload/events/bindElectrobunWindowBridge chain end-to-end", async () => {
  // Load the SHA-256-verified unpacked Electrobun 2.0.8 SDK modules (`preloadScriptSandboxed`,
  //    `parseWebviewEventBridgeMessage`, and `electrobunEventEmitter` = `electrobun/main/events`).
  //    Note: This test exercises the real Electrobun SDK JS chain across two real WebKit `Bun.WebView`s,
  //    using loopback HTTP in place of native `libNativeWrapper` `WKScriptMessageHandler` / `BrowserWindow`
  //    OS window-server transport.
  await withIsolatedDevkitApiDir(resolve(CACHE), async (devkitApiDir) => {
    const [
      { preloadScriptSandboxed },
      { parseWebviewEventBridgeMessage },
      { electrobunEventEmitter },
    ] = (await Promise.all([
      import(pathToFileURL(join(devkitApiDir, "preload/.generated/compiled.ts")).href),
      import(pathToFileURL(join(devkitApiDir, "sdks/main/proc/eventBridge.ts")).href),
      import(pathToFileURL(join(devkitApiDir, "sdks/main/events/eventEmitter.ts")).href),
    ])) as [
      { readonly preloadScriptSandboxed: string },
      {
        readonly parseWebviewEventBridgeMessage: (
          sourceId: number,
          rawMessage: string,
        ) => { readonly id: number; readonly eventName: string; readonly detail: string } | null;
      },
      {
        readonly electrobunEventEmitter: ElectrobunEventBus & {
          emitEvent(event: unknown, specifier?: number | string): void;
          events: {
            app: { applicationMenuClicked(data: { action: string }): unknown };
            window: { close(data: { id: number }): unknown; focus(data: { id: number }): unknown };
            webview: {
              didCommitNavigation(data: { detail: string }): unknown;
              didNavigate(data: { detail: string }): unknown;
              hostMessage(data: { detail: unknown }): unknown;
            };
          };
        };
      },
    ];

    interface RealBridgedWindowRecord {
      readonly windowId: number;
      readonly viewId: number;
      title: string;
      frame: Frame;
      minimized: boolean;
      visible: boolean;
      readonly platformOps: string[];
      readonly webViewReady: Promise<Bun.WebView>;
      chain: Promise<void>;
      evaluate: <T = unknown>(scriptExpr: string) => Promise<T>;
      closeWebView: () => void;
    }

    const bridgedWindows: RealBridgedWindowRecord[] = [];
    const allWindows: RealBridgedWindowRecord[] = [];
    // Stands in ONLY for native `WKScriptMessageHandler` (`eventBridgeHandler` in `proc/native.ts:3595`),
    // feeding raw strings from `Bun.WebView` straight into Electrobun's real `parseWebviewEventBridgeMessage`
    // + `electrobunEventEmitter` without relaxing the editor page's strict `connect-src 'self'` CSP.
    const deliverNativeBridgeMessage = (viewId: number, rawMessage: string) => {
      const parsed = parseWebviewEventBridgeMessage(viewId, rawMessage.trim());
      if (parsed !== null && parsed.eventName === "host-message") {
        let detail: unknown = parsed.detail;
        try {
          detail = JSON.parse(parsed.detail);
        } catch {
          // Matches Electrobun `proc/native.ts:3521` string fallback.
        }
        const ev = electrobunEventEmitter.events.webview.hostMessage({ detail });
        electrobunEventEmitter.emitEvent(ev);
        electrobunEventEmitter.emitEvent(ev, parsed.id);
      }
    };
    const drainBridgeOutbox = async (rec: RealBridgedWindowRecord) => {
      const messages = await rec
        .evaluate<string[]>(
          `Array.isArray(window.__electrobunBridgeOutbox) ? window.__electrobunBridgeOutbox.splice(0) : []`,
        )
        .catch(() => [] as string[]);
      for (const raw of messages) {
        deliverNativeBridgeMessage(rec.viewId, raw);
      }
    };

    try {
      const cliEntry = resolveCliNewProjectEntry(new URL("./main.ts", import.meta.url));
      const cliMod = (await import(pathToFileURL(cliEntry).href)) as {
        createProject: (dir: string, template: string) => Promise<string>;
      };
      const realLinuxGame = join(tmpRoot, "real-linux-editor-project");
      await cliMod.createProject(realLinuxGame, "blank");
      const canonicalRealGame = realpathSync(realLinuxGame);

      const linuxConfigDir = join(tmpRoot, "linux-real-editor-config");
      await mkdir(linuxConfigDir, { recursive: true, mode: 0o700 });
      const stateFile = join(linuxConfigDir, "state.json");
      const editorServiceEntry = resolveEditorServiceEntry(new URL("./main.ts", import.meta.url));

      let nextWinId = 700;
      let nextViewId = 900;

      const realBridgedNative = Native.of({
        platform: "linux",
        createWindow: ({ title, frame, startup }) => {
          const windowId = ++nextWinId;
          const viewId = ++nextViewId;
          let closed = false;
          const webViewReady = openWebView({ width: frame.width, height: frame.height });
          const record: RealBridgedWindowRecord = {
            windowId,
            viewId,
            title,
            frame,
            minimized: false,
            visible: startup !== "hidden",
            platformOps: [],
            webViewReady,
            chain: Promise.resolve(),
            evaluate: () => Promise.reject(new Error("uninitialized")),
            closeWebView: () => {
              if (closed) return;
              closed = true;
              record.chain = record.chain.then(async () => (await webViewReady).close());
            },
          };
          allWindows.push(record);
          if (startup !== "splash") bridgedWindows.push(record);

          const evalSerial = <T = unknown>(scriptExpr: string): Promise<T> => {
            const next = record.chain.then(async () => {
              const v = await webViewReady;
              if (closed) throw new Error("webview closed");
              return (await v.evaluate(scriptExpr)) as T;
            });
            record.chain = next.then(
              () => {},
              (err) => {
                record.platformOps.push(`error:${String(err)}`);
              },
            );
            return next;
          };

          record.evaluate = evalSerial;

          const enqueue = (task: (v: Bun.WebView) => Promise<void>) => {
            record.chain = record.chain
              .then(async () => {
                const v = await webViewReady;
                if (closed) return;
                await task(v);
              })
              .catch((err) => {
                record.platformOps.push(`error:${String(err)}`);
              });
          };
          const windowHandle = {
            id: windowId,
            isMinimized: () => record.minimized,
            unminimize: () => {
              record.minimized = false;
              record.platformOps.push("unminimize");
            },
            isVisible: () => record.visible,
            showInactive: () => {
              record.visible = true;
              record.platformOps.push("showInactive");
            },
            show: () => {
              record.visible = true;
              record.platformOps.push("show");
            },
            activate: () => {
              record.platformOps.push("activate");
            },
            setTitle: (nextTitle: string) => {
              record.title = nextTitle;
            },
            isFullScreen: () => false,
            isMaximized: () => false,
            minimize: () => {
              record.minimized = true;
              record.platformOps.push("minimize");
            },
            maximize: () => {},
            unmaximize: () => {},
            setWindowButtonPosition: () => {},
            setPageZoom: () => {},
            getPageZoom: () => 1,
            requestClose: () => {
              windowHandle.close();
            },
            getFrame: () => record.frame,
            close: () => {
              record.closeWebView();
              const closeEv = electrobunEventEmitter.events.window.close({ id: windowId });
              electrobunEventEmitter.emitEvent(closeEv, windowId);
            },
          };

          const viewHandle = {
            id: viewId,
            loadURL: (url: string) => {
              enqueue(async (v) => {
                await v.navigate(url);
                if (url !== "about:blank") {
                  // Install `__electrobunWebviewId` + `__electrobunEventBridge` + Electrobun's REAL `preloadScriptSandboxed`!
                  await v.evaluate(`(() => {
                    const outbox = [];
                    window.__electrobunBridgeOutbox = outbox;
                    window.__electrobunWindowId = ${windowId};
                    window.__electrobunWebviewId = ${viewId};
                    window.__electrobunEventBridge = {
                      postMessage: (raw) => {
                        outbox.push(String(raw));
                      },
                    };
                    ${preloadScriptSandboxed}
                  })()`);
                }
                const commitEv = electrobunEventEmitter.events.webview.didCommitNavigation({
                  detail: url,
                });
                electrobunEventEmitter.emitEvent(commitEv, viewId);
                const navEv = electrobunEventEmitter.events.webview.didNavigate({ detail: url });
                electrobunEventEmitter.emitEvent(navEv, viewId);
              });
            },
            setNavigationRules: () => {},
            executeJavascript: (script: string) => {
              enqueue(async (v) => {
                await v.evaluate(`(() => {\n${script}\n})()`);
              });
            },
            on: (eventName: (typeof LOADED_WEBVIEW_EVENTS)[number], listener: () => void) => {
              electrobunEventEmitter.on(`${eventName}-${viewId}`, listener);
            },
          };

          return bindElectrobunWindowBridge(
            electrobunEventEmitter,
            windowHandle,
            viewHandle,
            frame,
          );
        },
        ask: () => Effect.succeed(true),
        choose: () => Effect.succeed(0),
        chooseDirectory: () => Effect.succeed(null),
        revealInFolder: (dir) =>
          revealDirectoryOnPlatform("linux", dir, {
            showItemInFolder: () => {},
            spawnArgv: () => {},
          }),
        revealProjectPathOnPlatform: () => Effect.void,
        setApplicationMenu: () => {},
        setDockMenu: () => {},
        setDockProgress: () => {},
        onMenuAction: (listener) =>
          bindElectrobunMenuEvents(electrobunEventEmitter, () => () => {}, listener),
        onReopen: () => () => {},
        displays: () => [{ x: 0, y: 0, width: 1440, height: 900 }],
        primaryDisplay: () => ({ x: 0, y: 0, width: 1440, height: 900 }),
        configDir: () => linuxConfigDir,
        onBeforeQuit: () => {},
        quit: () => {},
      });

      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const shellFiber = yield* Effect.forkScoped(
              runEditorShell({
                pendingOpenUrls: [],
                initialPaths: [canonicalRealGame],
                stateFile,
                startProjectService: (projectDir) =>
                  startService([process.execPath, "--no-install", editorServiceEntry, projectDir], {
                    cwd: projectDir,
                  }),
              }),
            );

            yield* Effect.promise(async () => {
              // Wait for real `@takten/editor` child service + real Editor WebView + real token/shortcut injection
              // (skipping the transient `" — Opening"` loading page, which also receives `handTokenOver` before transition).
              const bootDeadline = Date.now() + 25_000;
              while (bridgedWindows.length === 0 && Date.now() < bootDeadline) {
                await Bun.sleep(25);
              }
              expect(bridgedWindows).toHaveLength(1);
              const editorRecord = bridgedWindows[0]!;
              await editorRecord.webViewReady;
              const shortcutInstalledDeadline = Date.now() + 15_000;
              let shortcutReady = false;
              while (Date.now() < shortcutInstalledDeadline) {
                shortcutReady = await editorRecord.evaluate<boolean>(
                  `Boolean(document.title && !document.title.endsWith(" — Opening") && globalThis.__taktenLauncherShortcutInstalled && typeof globalThis.__electrobunSendToHost === "function" && globalThis.engineToken?.value)`,
                );
                if (shortcutReady) break;
                await Bun.sleep(20);
              }
              expect(shortcutReady).toBe(true);

              // 3. Hostile/forged payloads sent via real `__electrobunSendToHost` -> `preloadScriptSandboxed` ->
              //    `parseWebviewEventBridgeMessage` -> `electrobunEventEmitter` -> `bindElectrobunWindowBridge` ->
              //    `lockedWindow` (`decodeLockedPageHostMessage`) MUST be strictly ignored!
              await editorRecord.evaluate(`(() => {
                window.__electrobunSendToHost({ _tag: "OpenProject", path: "/etc" });
                window.__electrobunSendToHost({ _tag: "OpenLauncher", extra: 1 });
                window.__electrobunSendToHost("OpenLauncher");
              })()`);
              // Preload posts from a timer, so keep draining through the settle window.
              const forgedSettleDeadline = Date.now() + 40;
              while (Date.now() < forgedSettleDeadline) {
                await drainBridgeOutbox(editorRecord);
                await Bun.sleep(10);
              }
              expect(bridgedWindows).toHaveLength(1);

              // 4a. `Ctrl+Shift+P` must NOT hijack Command Palette / open the Launcher.
              const shiftPPrevented = await editorRecord.evaluate<boolean>(`(() => {
                const ev = new KeyboardEvent("keydown", {
                  key: "P",
                  code: "KeyP",
                  ctrlKey: true,
                  shiftKey: true,
                  bubbles: true,
                  cancelable: true,
                });
                window.dispatchEvent(ev);
                return ev.defaultPrevented;
              })()`);
              expect(shiftPPrevented).toBe(false);
              await drainBridgeOutbox(editorRecord);
              expect(bridgedWindows).toHaveLength(1);

              // 4b. Press `Ctrl+Shift+O` inside the REAL editor page DOM -> automatically traverses the real
              //     Electrobun bridge chain and mounts a SECOND real WebKit `Bun.WebView` for the Launcher!
              const prevented = await editorRecord.evaluate<boolean>(`(() => {
                const ev = new KeyboardEvent("keydown", {
                  key: "O",
                  code: "KeyO",
                  ctrlKey: true,
                  shiftKey: true,
                  bubbles: true,
                  cancelable: true,
                });
                window.dispatchEvent(ev);
                return ev.defaultPrevented;
              })()`);
              expect(prevented).toBe(true);
              await drainBridgeOutbox(editorRecord);

              const launcherOpenDeadline = Date.now() + 15_000;
              while (bridgedWindows.length < 2 && Date.now() < launcherOpenDeadline) {
                // Preload delivers host messages from a timer, so keep draining while waiting.
                await drainBridgeOutbox(editorRecord);
                if (bridgedWindows.length < 2) await Bun.sleep(20);
              }
              expect(bridgedWindows).toHaveLength(2);
              const launcherRecord = bridgedWindows[1]!;
              expect(launcherRecord.title).toBe(LAUNCHER_WINDOW_TITLE);

              // 5. Verify the second real WebView (`launcherRecord`) received its real token via `did-navigate` ->
              //    `bindElectrobunWindowBridge` -> `lockedWindow` -> `executeJavascript`, rendered project cards,
              //    and executes a real `TogglePin` command through `launcherWindow.ts` `/rpc`!
              await launcherRecord.webViewReady;
              const cardsReadyDeadline = Date.now() + 15_000;
              let pinCount = 0;
              while (Date.now() < cardsReadyDeadline) {
                pinCount = await launcherRecord.evaluate<number>(
                  `document.querySelectorAll(".pin-btn").length`,
                );
                if (pinCount > 0) break;
                await Bun.sleep(25);
              }
              expect(pinCount).toBe(1);
              await launcherRecord.evaluate(`document.querySelector(".pin-btn").click()`);

              const pinPersistedDeadline = Date.now() + 10_000;
              while (Date.now() < pinPersistedDeadline) {
                const disk = await Effect.runPromise(
                  readLauncherState(stateFile, { allowedConfigRoot: linuxConfigDir }),
                );
                if (disk.projects.find((p) => p.canonicalDir === canonicalRealGame)?.pinned) {
                  break;
                }
                await Bun.sleep(20);
              }
              const afterPinDisk = await Effect.runPromise(
                readLauncherState(stateFile, { allowedConfigRoot: linuxConfigDir }),
              );
              expect(
                afterPinDisk.projects.find((p) => p.canonicalDir === canonicalRealGame)?.pinned,
              ).toBe(true);

              // 6. Minimize & hide Launcher window, then emit a real `application-menu-clicked` event on
              //    `electrobunEventEmitter` -> `bindElectrobunMenuEvents` -> `editorShell` ->
              //    `bindElectrobunWindowBridge.focus()` -> `restoreAndFocusPlatformWindow` (`unminimize -> show -> activate`)!
              launcherRecord.minimized = true;
              launcherRecord.visible = false;
              launcherRecord.platformOps.length = 0;

              const appMenuEv = electrobunEventEmitter.events.app.applicationMenuClicked({
                action: ACTION_OPEN_LAUNCHER,
              });
              electrobunEventEmitter.emitEvent(appMenuEv);
              await Bun.sleep(40);

              expect(launcherRecord.minimized).toBe(false);
              expect(launcherRecord.visible).toBe(true);
              expect(launcherRecord.platformOps).toEqual(["unminimize", "show", "activate"]);
            }).pipe(Effect.ensuring(Fiber.interrupt(shellFiber)));
          }).pipe(
            Effect.provideService(UsedPorts, new Map()),
            Effect.provide(Layer.succeed(Native, realBridgedNative)),
          ),
        ),
      );
    } finally {
      for (const rec of allWindows) {
        rec.closeWebView();
      }
      await Promise.all(allWindows.map((record) => record.chain));
    }
  });
}, 45_000);

test("ApplicationMenu and DockMenu encode monotonic menu generation inside action strings and reject dataless or stale generation N events after advancing to N+1", async () => {
  expect(formatRecentMenuAction(1, 0)).toBe("open-recent:g1:i0");
  expect(formatRecentMenuAction(3, 9)).toBe("open-recent:g3:i9");
  expect(parseRecentMenuAction("open-recent:g2:i0")).toEqual({ generation: 2, index: 0 });
  expect(parseRecentMenuAction("recent:0")).toBeNull();
  expect(parseRecentMenuAction("open-recent:0")).toBeNull();
  expect(parseRecentMenuAction("open-recent:g0:i0")).toBeNull();
  expect(parseRecentMenuAction("open-recent:g01:i0")).toBeNull();
  expect(parseRecentMenuAction("open-recent:g1:i00")).toBeNull();
  expect(parseRecentMenuAction("open-recent:g1:i-1")).toBeNull();
  expect(parseRecentMenuAction("open-recent:g1:i0:extra")).toBeNull();

  const projGenN = await makeTaktenProject("r5-gen-n-wrong", "Gen N Wrong");
  const projGenNext = await makeTaktenProject("r5-gen-n1-right", "Gen N+1 Right");

  const menuConfigDir = join(tmpRoot, "r5-menu-generation-config");
  await mkdir(menuConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(menuConfigDir, 0o700);
  const stateFile = join(menuConfigDir, "state.json");
  const stateOpts = { allowedConfigRoot: menuConfigDir };

  // Seed generation 1 (`N = 1`) with `projGenN` at index 0.
  await Effect.runPromise(
    writeLauncherState(
      stateFile,
      upsertLauncherProject(withTrustedProject(EMPTY_SHELL_STATE, projGenN), {
        canonicalDir: projGenN,
        name: "Gen N Wrong",
        source: "opened",
        touchRecent: true,
      }),
      stateOpts,
    ),
  );

  // Wire a real Electrobun-style event bus + dock subscriber so we can deliver raw native events
  // including `event.data === undefined` and stale `g1` events!
  const appMenuHandlers = new Set<(...args: any[]) => void>();
  let dockHandler: ((event: { data?: { action?: unknown } } | undefined) => void) | null = null;
  const bus: ElectrobunEventBus = {
    on: (name, fn) => {
      if (name === "application-menu-clicked") appMenuHandlers.add(fn);
    },
    once: () => {},
    off: (name, fn) => {
      if (name === "application-menu-clicked") appMenuHandlers.delete(fn);
    },
  };

  const baseFake = fakeNative({
    platform: "darwin",
    configDir: menuConfigDir,
    ask: () => true,
  });
  const customNative = Native.of({
    ...baseFake.native,
    onMenuAction: (listener) =>
      bindElectrobunMenuEvents(
        bus,
        (_eventName, handler) => {
          dockHandler = handler;
          return () => {
            if (dockHandler === handler) dockHandler = null;
          };
        },
        listener,
      ),
  });

  const services = createMockEditorServices();
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(
          runEditorShell({
            pendingOpenUrls: [],
            initialPaths: [],
            stateFile,
            startProjectService: services.startProjectService,
          }),
        );

        yield* Effect.promise(async () => {
          const bootDeadline = Date.now() + 10_000;
          while (baseFake.windows.length === 0 && Date.now() < bootDeadline) {
            await Bun.sleep(10);
          }
          baseFake.windows[0]!.navigate();
          await Bun.sleep(20);

          // Generation 1 (`N = 1`) is installed in both ApplicationMenu and DockMenu.
          const gen1DockAction = baseFake.dockMenus
            .at(-1)
            ?.find((m) => m.type !== "separator" && m.action?.startsWith(ACTION_RECENT_PREFIX));
          expect(
            gen1DockAction && gen1DockAction.type !== "separator" && gen1DockAction.action,
          ).toBe("open-recent:g1:i0");

          // Advance state to generation 2 (`N+1 = 2`) with `projGenNext` at index 0!
          await Effect.runPromise(
            writeLauncherState(
              stateFile,
              upsertLauncherProject(withTrustedProject(EMPTY_SHELL_STATE, projGenNext), {
                canonicalDir: projGenNext,
                name: "Gen N+1 Right",
                source: "opened",
                touchRecent: true,
              }),
              stateOpts,
            ),
          );
          const { origin, token } = extractLauncherOriginAndToken(baseFake.windows[0]!);
          const syncRes = await postLauncherRpc(origin, token, { _tag: "ListProjects" });
          expect(syncRes.status).toBe(200);

          const gen2DockAction = baseFake.dockMenus
            .at(-1)
            ?.find((m) => m.type !== "separator" && m.action?.startsWith(ACTION_RECENT_PREFIX));
          expect(
            gen2DockAction && gen2DockAction.type !== "separator" && gen2DockAction.action,
          ).toBe("open-recent:g2:i0");

          // Deliver dataless (`event.data === undefined`), `undefined`, bare index, and stale generation `N = 1` events:
          for (const h of appMenuHandlers) {
            h(undefined);
            h({});
            h({ data: undefined });
            h({ data: { action: undefined } });
            h({ data: { action: "recent:0" } });
            h({ data: { action: "open-recent:g1:i0" } });
          }
          dockHandler?.(undefined);
          dockHandler?.({ data: undefined });
          dockHandler?.({ data: { action: "open-recent:g1:i0" } });
          await Bun.sleep(60);

          // ZERO services opened — stale generation N NEVER fell back to index 0 of generation N+1!
          expect(services.started).toHaveLength(0);

          // Deliver generation `N+1 = 2` event -> opens `projGenNext`!
          for (const h of appMenuHandlers) {
            h({ data: { action: "open-recent:g2:i0" } });
          }
          const openDeadline = Date.now() + 10_000;
          while (services.started.length === 0 && Date.now() < openDeadline) {
            await Bun.sleep(10);
          }
          expect(services.started.map((s) => s.dir)).toEqual([projGenNext]);
        }).pipe(Effect.ensuring(Fiber.interrupt(fiber)));
      }).pipe(
        Effect.provideService(UsedPorts, new Map()),
        Effect.provide(Layer.succeed(Native, customNative)),
      ),
    ),
  );
});

test("preemptive normal reads and writes after external trust revocation never suppress live session teardown", async () => {
  const preemptConfigDir = join(tmpRoot, "r6-preemptive-read-revoke-config");
  await mkdir(preemptConfigDir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") chmodSync(preemptConfigDir, 0o700);
  const stateFile = join(preemptConfigDir, "state.json");
  const stateOpts = { allowedConfigRoot: preemptConfigDir };

  const projActive = await makeTaktenProject("r6-preempt-active-game", "Preempt Active Game");
  const projBystander = await makeTaktenProject("r6-preempt-bystander-game", "Preempt Bystander");

  let seeded = EMPTY_SHELL_STATE;
  seeded = upsertLauncherProject(withTrustedProject(seeded, projActive), {
    canonicalDir: projActive,
    name: "Preempt Active Game",
    source: "opened",
    touchRecent: true,
  });
  seeded = upsertLauncherProject(withTrustedProject(seeded, projBystander), {
    canonicalDir: projBystander,
    name: "Preempt Bystander",
    source: "opened",
    touchRecent: true,
  });
  await Effect.runPromise(writeLauncherState(stateFile, seeded, stateOpts));

  const services = createMockEditorServices();
  const shell = fakeNative({
    platform: "darwin",
    configDir: preemptConfigDir,
    ask: () => true,
  });

  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const fiber = yield* Effect.forkScoped(
          runEditorShell({
            pendingOpenUrls: [],
            initialPaths: [projActive],
            stateFile,
            startProjectService: services.startProjectService,
            // Long poll interval (1500ms) so the timer does NOT fire during our preemptive read/write!
            trustWatchIntervalMs: 1_500,
          }),
        );

        yield* Effect.promise(async () => {
          const openDeadline = Date.now() + 10_000;
          while (services.started.length === 0 && Date.now() < openDeadline) {
            await Bun.sleep(10);
          }
          expect(services.started).toHaveLength(1);
          const editorWin1 = shell.windows[0]!;
          expect(editorWin1.isOpen).toBe(true);

          // Open Launcher window so we can issue preemptive normal reads & writes!
          shell.triggerMenu(ACTION_OPEN_LAUNCHER);
          const launcherDeadline = Date.now() + 10_000;
          while (shell.windows.length < 2 && Date.now() < launcherDeadline) {
            await Bun.sleep(10);
          }
          const launcherWin = shell.windows[1]!;
          const { origin, token } = extractLauncherOriginAndToken(launcherWin);

          // 1. Sub-case A: External instance revokes `projActive` on disk; BEFORE any 1500ms poll tick fires,
          //    issue a normal `ListProjects` read AND a normal `TogglePin` write on `projBystander`!
          const afterExternalRevoke = revokeTrustedProject(seeded, projActive);
          await Effect.runPromise(writeLauncherState(stateFile, afterExternalRevoke, stateOpts));

          const preemptiveRead = await postLauncherRpc(origin, token, { _tag: "ListProjects" });
          expect(preemptiveRead.status).toBe(200);
          const preemptiveWrite = await postLauncherRpc(origin, token, {
            _tag: "TogglePin",
            canonicalDir: projBystander,
          });
          expect(preemptiveWrite.status).toBe(200);

          // `projActive`'s editor window MUST be torn down immediately without waiting 1500ms and NEVER skipped!
          const revokeDeadline1 = Date.now() + 1_200;
          while (editorWin1.isOpen && Date.now() < revokeDeadline1) {
            await Bun.sleep(10);
          }
          expect(editorWin1.isOpen).toBe(false);

          // 2. Sub-case B: Reopen `projBystander` (still trusted), externally revoke `projBystander`,
          //    perform a raw external `readLauncherState` before the poll tick, and verify `reconciledStateStamp`
          //    was NOT advanced by earlier writes so the poll tick STILL tears down `projBystander`!
          const openBystander = await postLauncherRpc(origin, token, {
            _tag: "OpenProject",
            canonicalDir: projBystander,
          });
          expect(openBystander.status).toBe(200);
          const editorWin2 = shell.windows.find(
            (w) => w.isOpen && w.title === "r6-preempt-bystander-game",
          )!;
          expect(editorWin2.isOpen).toBe(true);

          const currentDisk = await Effect.runPromise(readLauncherState(stateFile, stateOpts));
          await Effect.runPromise(
            writeLauncherState(
              stateFile,
              revokeTrustedProject(currentDisk, projBystander),
              stateOpts,
            ),
          );
          // Raw external read before timer fires:
          await Effect.runPromise(readLauncherState(stateFile, stateOpts));

          const revokeDeadline2 = Date.now() + 8_000;
          while (editorWin2.isOpen && Date.now() < revokeDeadline2) {
            await Bun.sleep(20);
          }
          expect(editorWin2.isOpen).toBe(false);
        }).pipe(Effect.ensuring(Fiber.interrupt(fiber)));
      }).pipe(
        Effect.provideService(UsedPorts, new Map()),
        Effect.provide(Layer.succeed(Native, shell.native)),
      ),
    ),
  );
});

test("cold-cache unpackDevkit helper enforces archives/ layout, surfaces DownloadError, DigestError, and real corrupt tar.gz unpack failures, and cleans up mkdtemp via rmSync without touching worktree cache", async () => {
  const worktreeCacheApiDir = join(resolve(CACHE), "api");
  const apiExistedBefore = existsSync(worktreeCacheApiDir);

  const offlineHttpLayer = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            description: "offline cold-cache test transport",
          }),
        }),
      ),
    ),
  );

  // 0. Exception thrown on the VERY FIRST statement after `mkdtemp` (`onTempDirCreated`) MUST still delete `tempDir` via `rmSync`!
  let tempDirOnImmediateThrow = "";
  let immediateThrowErr: unknown;
  try {
    await withIsolatedDevkitApiDir(
      join(tmpRoot, "r6-cold-immediate-throw"),
      async () => "unreachable",
      {
        httpLayer: offlineHttpLayer,
        onTempDirCreated: (dir) => {
          tempDirOnImmediateThrow = dir;
          throw new Error("immediate post-mkdtemp hook failure");
        },
      },
    );
  } catch (err) {
    immediateThrowErr = err;
  }
  expect((immediateThrowErr as Error)?.message).toBe("immediate post-mkdtemp hook failure");
  expect(tempDirOnImmediateThrow.length).toBeGreaterThan(0);
  expect(existsSync(tempDirOnImmediateThrow)).toBe(false);

  // 1. Cold cache with missing `archives/` + offline network -> rejects with `DownloadError` AND removes `mkdtemp`!
  const emptyColdHint = join(tmpRoot, "r5-cold-cache-empty");
  let tempDirOnMissing = "";
  let missingArchiveErr: unknown;
  try {
    await withIsolatedDevkitApiDir(emptyColdHint, async () => "unreachable", {
      httpLayer: offlineHttpLayer,
      onTempDirCreated: (dir) => {
        tempDirOnMissing = dir;
      },
    });
  } catch (err) {
    missingArchiveErr = err;
  }
  expect(missingArchiveErr).toBeInstanceOf(DownloadError);
  expect(tempDirOnMissing.length).toBeGreaterThan(0);
  expect(existsSync(tempDirOnMissing)).toBe(false);
  expect(existsSync(emptyColdHint)).toBe(false);

  // 2. Cold cache with mismatched SHA-256 inside `archives/<core>.tar.gz` -> rejects with `DigestError` AND removes `mkdtemp`!
  const recordedCore = await Effect.runPromise(toolchain).then((t) => t.core);
  const coreArchiveFile = recordedCore.url.slice(recordedCore.url.lastIndexOf("/") + 1);
  const corruptColdHint = join(tmpRoot, "r5-cold-cache-corrupt");
  await mkdir(join(corruptColdHint, "archives"), { recursive: true, mode: 0o700 });
  await Bun.write(join(corruptColdHint, "archives", coreArchiveFile), "corrupt-tarball-bytes");

  let tempDirOnCorrupt = "";
  let corruptArchiveErr: unknown;
  try {
    await withIsolatedDevkitApiDir(corruptColdHint, async () => "unreachable", {
      httpLayer: offlineHttpLayer,
      onTempDirCreated: (dir) => {
        tempDirOnCorrupt = dir;
      },
    });
  } catch (err) {
    corruptArchiveErr = err;
  }
  expect(corruptArchiveErr).toBeInstanceOf(DigestError);
  expect(tempDirOnCorrupt.length).toBeGreaterThan(0);
  expect(existsSync(tempDirOnCorrupt)).toBe(false);
  expect(existsSync(join(corruptColdHint, "api"))).toBe(false);

  // 3. ACTUAL archive decompression/extraction failure (NOT stopped at download or SHA-256 digest!):
  //    Construct BOTH (a) a truncated gzip `.tar.gz` stream AND (b) a valid gzip wrapping corrupt tar headers,
  //    with matching outer `Archive` `sha256` + `bytes` so `fetchArchive` SUCCEEDS and `Bun.Archive` fails inside
  //    `digestArchive` / `unpackArchive`, cleaning up `tempDevkitCacheDir` completely via `rmSync`!
  const validSynthTarGz = await new Bun.Archive(
    {
      "api/preload/.generated/compiled.ts": 'export const preloadScriptSandboxed = "/*ok*/";\n',
    },
    { compress: "gzip" },
  ).bytes();
  const truncatedGzipBytes = validSynthTarGz.subarray(
    0,
    Math.max(12, validSynthTarGz.byteLength - 8),
  );
  const invalidTarInsideGzipBytes = Bun.gzipSync(Buffer.alloc(1024, 0xff));

  for (const [idx, badBytes] of [truncatedGzipBytes, invalidTarInsideGzipBytes].entries()) {
    const fileName = `corrupt-extract-${idx}.tar.gz`;
    const badArchive: Archive = {
      url: `https://github.com/blackboardsh/electrobun/releases/download/v2.0.8/${fileName}`,
      bytes: badBytes.byteLength,
      sha256: sha256(badBytes),
    };

    // Direct `unpackArchive` extraction into `mkdtemp` MUST fail during decompression/extraction AND clean up:
    const directExtractTmp = await mkdtemp(join(tmpdir(), "takten-direct-unpack-fail-"));
    let directExtractErr: unknown = null;
    try {
      await Effect.runPromise(unpackArchive(badBytes, directExtractTmp, ["api/**"]));
    } catch (err) {
      directExtractErr = err;
    } finally {
      rmSync(directExtractTmp, { recursive: true, force: true });
    }
    expect(directExtractErr).toBeInstanceOf(Error);
    expect(directExtractErr).not.toBeInstanceOf(DownloadError);
    expect(directExtractErr).not.toBeInstanceOf(DigestError);
    expect(existsSync(directExtractTmp)).toBe(false);

    // End-to-end `withIsolatedDevkitApiDir` with matching outer SHA-256 passes `fetchArchive` and fails in unpack!
    const badUnpackHint = join(tmpRoot, `r6-cold-unpack-fail-${idx}`);
    await mkdir(join(badUnpackHint, "archives"), { recursive: true, mode: 0o700 });
    await Bun.write(join(badUnpackHint, "archives", fileName), badBytes);

    let tempDirOnUnpackFail = "";
    let pipelineUnpackErr: unknown = null;
    try {
      await withIsolatedDevkitApiDir(badUnpackHint, async () => "unreachable", {
        httpLayer: offlineHttpLayer,
        coreArchive: badArchive,
        onTempDirCreated: (dir) => {
          tempDirOnUnpackFail = dir;
        },
      });
    } catch (err) {
      pipelineUnpackErr = err;
    }
    expect(pipelineUnpackErr).toBeInstanceOf(Error);
    expect(pipelineUnpackErr).not.toBeInstanceOf(DownloadError);
    expect(pipelineUnpackErr).not.toBeInstanceOf(DigestError);
    expect(tempDirOnUnpackFail.length).toBeGreaterThan(0);
    expect(existsSync(tempDirOnUnpackFail)).toBe(false);
    expect(existsSync(join(badUnpackHint, "api"))).toBe(false);
  }

  // 4. Unconditional cold-cache valid `archives/*.tar.gz` unpack + post-unpack callback throw cleanup!
  const synthArchiveName = "valid-synth-core.tar.gz";
  const synthArchive: Archive = {
    url: `https://github.com/blackboardsh/electrobun/releases/download/v2.0.8/${synthArchiveName}`,
    bytes: validSynthTarGz.byteLength,
    sha256: sha256(validSynthTarGz),
  };
  const synthSeededHint = join(tmpRoot, "r6-cold-cache-valid-synth");
  await mkdir(join(synthSeededHint, "archives"), { recursive: true, mode: 0o700 });
  await Bun.write(join(synthSeededHint, "archives", synthArchiveName), validSynthTarGz);

  let tempDirOnSynth = "";
  let unpackedCompiledExists = false;
  let callbackErr: unknown;
  try {
    await withIsolatedDevkitApiDir(
      synthSeededHint,
      async (unpackedApiDir) => {
        unpackedCompiledExists = existsSync(join(unpackedApiDir, "preload/.generated/compiled.ts"));
        throw new Error("simulated early setup exception after unpack");
      },
      {
        httpLayer: offlineHttpLayer,
        coreArchive: synthArchive,
        onTempDirCreated: (dir) => {
          tempDirOnSynth = dir;
        },
      },
    );
  } catch (err) {
    callbackErr = err;
  }
  expect(unpackedCompiledExists).toBe(true);
  expect((callbackErr as Error)?.message).toBe("simulated early setup exception after unpack");
  expect(tempDirOnSynth.length).toBeGreaterThan(0);
  expect(existsSync(tempDirOnSynth)).toBe(false);
  expect(existsSync(join(synthSeededHint, "api"))).toBe(false);
  expect(existsSync(worktreeCacheApiDir)).toBe(apiExistedBefore);
});

test("revealProjectPathOnPlatform validates per-segment lstat(bigint), rejects symlinks/traversal/.git/.takten, and spawns xdg-open directly on Linux", async () => {
  const projRoot = await makeTaktenProject("reveal-rel-$(touch pwned)");
  await mkdir(join(projRoot, "assets"), { recursive: true });
  await mkdir(join(projRoot, ".git"), { recursive: true });
  await mkdir(join(projRoot, ".takten"), { recursive: true });
  const assetFile = join(projRoot, "assets", "hero.png");
  await Bun.write(assetFile, "png");
  await Bun.write(join(projRoot, ".git", "config"), "[core]");
  await Bun.write(join(projRoot, ".takten", "session.json"), "{}");

  const outsideDir = join(tmpRoot, "reveal-outside-target");
  await mkdir(outsideDir, { recursive: true });
  const outsideFile = join(outsideDir, "secret.txt");
  await Bun.write(outsideFile, "secret");

  // Symlinked file and symlinked directory inside project.
  const fileSymlink = join(projRoot, "assets", "escape.png");
  symlinkSync(outsideFile, fileSymlink);
  const dirSymlink = join(projRoot, "linked-dir");
  symlinkSync(outsideDir, dirSymlink);
  // Symlinked project root itself.
  const projSymlink = join(tmpRoot, "reveal-proj-symlink");
  symlinkSync(projRoot, projSymlink);

  const rejectedRelPaths = [
    "",
    ".",
    "..",
    "assets/../takten.json",
    "assets//hero.png",
    "assets/",
    "/etc/hosts",
    "assets\\hero.png",
    "C:hero.png",
    "assets:stream",
    "assets/hero\0.png",
    "assets/hero\n.png",
    "assets/hero\x1b.png",
    ".git",
    ".GIT",
    ".git/config",
    ".takten",
    ".TAKTEN",
    ".takten/session.json",
    "assets/.takten",
    "assets/missing.png",
    "assets/hero.png/child",
    "assets/escape.png",
    "linked-dir/secret.txt",
    "linked-dir",
  ];

  for (const rel of rejectedRelPaths) {
    const failed = await Effect.runPromise(Effect.flip(validateRevealProjectPath(projRoot, rel)));
    expect(failed._tag).toBe("RevealPathError");
  }

  // Rejects symlinked projectDir and relative projectDir.
  expect(
    (
      await Effect.runPromise(
        Effect.flip(validateRevealProjectPath(projSymlink, "assets/hero.png")),
      )
    )._tag,
  ).toBe("RevealPathError");
  expect(
    (
      await Effect.runPromise(
        Effect.flip(validateRevealProjectPath("relative/proj", "assets/hero.png")),
      )
    )._tag,
  ).toBe("RevealPathError");

  // Linux spawns xdg-open directly via argv (parent directory for files, directory itself for folders) without shell interpolation.
  const linuxArgv: Array<readonly string[]> = [];
  let showItemCalls = 0;
  await Effect.runPromise(
    revealProjectPathOnPlatform("linux", projRoot, "assets/hero.png", {
      showItemInFolder: () => {
        showItemCalls++;
      },
      spawnArgv: (argv) => void linuxArgv.push(argv),
    }),
  );
  await Effect.runPromise(
    revealProjectPathOnPlatform("linux", projRoot, "assets", {
      showItemInFolder: () => {
        showItemCalls++;
      },
      spawnArgv: (argv) => void linuxArgv.push(argv),
    }),
  );
  expect(showItemCalls).toBe(0);
  expect(linuxArgv).toEqual([
    ["xdg-open", join(projRoot, "assets")],
    ["xdg-open", join(projRoot, "assets")],
  ]);

  // macOS & Windows delegate verified canonical target to showItemInFolder.
  const darwinRevealed: string[] = [];
  await Effect.runPromise(
    revealProjectPathOnPlatform("darwin", projRoot, "assets/hero.png", {
      showItemInFolder: (p) => void darwinRevealed.push(p),
    }),
  );
  expect(darwinRevealed).toEqual([assetFile]);
});

test("Launcher caches lastNormalFrame only when !isFullScreen && !isMaximized so closing in fullscreen/maximized preserves normal bounds", async () => {
  const initialNormal = { x: 120, y: 140, width: 960, height: 640 };
  const resizedNormal = { x: 220, y: 180, width: 1040, height: 700 };
  const fullScreenBounds = { x: 0, y: 0, width: 1920, height: 1080 };
  const maximizedBounds = { x: 0, y: 25, width: 1440, height: 875 };

  // Case 1: Enter fullScreen and close -> saved launcherFrame stays resizedNormal.
  const fsStateFile = join(tmpRoot, "state-launcher-fs-frame.json");
  await Effect.runPromise(
    writeLauncherState(
      fsStateFile,
      { ...EMPTY_SHELL_STATE, launcherFrame: initialNormal },
      { allowedConfigRoot: tmpRoot },
    ),
  );
  await withRunningShell({ platform: "darwin" }, { stateFile: fsStateFile }, async ({ shell }) => {
    const win = shell.windows[0]!;
    expect(win.frame()).toEqual(initialNormal);
    win.place = resizedNormal;
    win.simulateResize();
    win.place = fullScreenBounds;
    win.setFullScreen(true);
    win.requestClose();
    await Bun.sleep(20);
  });
  const savedAfterFs = await Effect.runPromise(
    readLauncherState(fsStateFile, { allowedConfigRoot: tmpRoot }),
  );
  expect(savedAfterFs.launcherFrame).toEqual(resizedNormal);

  // Case 2: Maximize and close -> saved launcherFrame stays resizedNormal.
  const maxStateFile = join(tmpRoot, "state-launcher-max-frame.json");
  await Effect.runPromise(
    writeLauncherState(
      maxStateFile,
      { ...EMPTY_SHELL_STATE, launcherFrame: initialNormal },
      { allowedConfigRoot: tmpRoot },
    ),
  );
  await withRunningShell({ platform: "win32" }, { stateFile: maxStateFile }, async ({ shell }) => {
    const win = shell.windows[0]!;
    win.place = resizedNormal;
    win.simulateResize();
    win.place = maximizedBounds;
    win.maximize();
    win.requestClose();
    await Bun.sleep(20);
  });
  const savedAfterMax = await Effect.runPromise(
    readLauncherState(maxStateFile, { allowedConfigRoot: tmpRoot }),
  );
  expect(savedAfterMax.launcherFrame).toEqual(resizedNormal);
});

test("real WebView Launcher renders macOS native-left 44px chrome, drag protection, fullscreen collapse, and focus dimming", async () => {
  const stateFile = join(tmpRoot, "state-launcher-chrome-darwin.json");
  await withRunningShell({ platform: "darwin" }, { stateFile }, async ({ shell }) => {
    const launcherWin = shell.windows[0]!;
    expect(launcherWin.options.titleBarStyle).toBe("hiddenInset");
    expect(launcherWin.options.trafficLightOffset).toEqual({ x: 14, y: 15 });
    expect(launcherWin.titleBarStyle).toBe("hiddenInset");

    const { origin } = extractLauncherOriginAndToken(launcherWin);
    const view = await openWebView({ width: 960, height: 640 });
    try {
      await view.navigate(`${origin}/`);
      const bootstrapScript = launcherWin.scripts().at(-1)!;
      await view.evaluate(`(() => {
        window.__testSentHost = [];
        window.__electrobunSendToHost = (msg) => window.__testSentHost.push(msg);
        ${bootstrapScript}
      })()`);

      const waitCss = async (expr: string) => {
        const deadline = Date.now() + 10_000;
        while (Date.now() < deadline) {
          if (await view.evaluate(expr)) return;
          await Bun.sleep(15);
        }
      };

      await waitCss(`getComputedStyle(document.querySelector(".sidebar")).paddingTop === "44px"`);

      const initial = (await view.evaluate(`({
        controls: document.documentElement.dataset.windowControls,
        focused: document.documentElement.dataset.windowFocused,
        sidebarPadTop: getComputedStyle(document.querySelector(".sidebar")).paddingTop,
        winControlsHidden: document.getElementById("window-controls").hidden,
        winControlsDisplay: getComputedStyle(document.getElementById("window-controls")).display,
        toolbarDrag: document.getElementById("list-toolbar").hasAttribute("data-window-drag"),
        searchNoDrag: document.getElementById("search-input").hasAttribute("data-window-no-drag"),
        scanNoDrag: document.getElementById("btn-scan").hasAttribute("data-window-no-drag"),
        createBtnNoDrag: document.getElementById("btn-goto-create").hasAttribute("data-window-no-drag"),
        chromeState: globalThis.__taktenWindowChrome,
      })`)) as Record<string, unknown>;

      expect(initial).toMatchObject({
        controls: "native-left",
        focused: "true",
        sidebarPadTop: "44px",
        winControlsHidden: true,
        winControlsDisplay: "none",
        toolbarDrag: true,
        searchNoDrag: true,
        scanNoDrag: true,
        createBtnNoDrag: true,
        chromeState: {
          desktop: true,
          platform: "darwin",
          titleBarStyle: "hiddenInset",
          windowControls: "native-left",
          focused: true,
          fullScreen: false,
          maximized: false,
          trafficLightInsetLeft: 86,
        },
      });

      // Clicking interactive toolbar button does NOT trigger StartWindowDrag; clicking blank toolbar area DOES.
      await view.evaluate(`(() => {
        const dispatchMouse = (el, type, detail = 1) =>
          el.dispatchEvent(new MouseEvent(type, { bubbles: true, button: 0, detail }));
        dispatchMouse(document.getElementById("btn-goto-create"), "mousedown", 1);
        dispatchMouse(document.getElementById("btn-goto-create"), "mouseup", 1);
        window.__dragCountAfterControl = window.__testSentHost.length;
        dispatchMouse(document.getElementById("list-toolbar"), "mousedown", 2);
        dispatchMouse(document.getElementById("list-toolbar"), "mouseup", 2);
      })()`);

      const dragResult = (await view.evaluate(`({
        afterControl: window.__dragCountAfterControl,
        sent: window.__testSentHost,
      })`)) as { afterControl: number; sent: Array<Record<string, unknown>> };
      expect(dragResult.afterControl).toBe(0);
      expect(dragResult.sent).toHaveLength(2);
      expect(dragResult.sent[0]).toMatchObject({ _tag: "StartWindowDrag", clickCount: 2 });
      expect(dragResult.sent[1]).toEqual({ _tag: "StopWindowDrag" });

      // Fullscreen update collapses sidebar top padding to 14px and switches to native-titlebar.
      launcherWin.setFullScreen(true);
      await view.evaluate(`(() => { ${launcherWin.scripts().at(-1)!} })()`);
      await waitCss(`getComputedStyle(document.querySelector(".sidebar")).paddingTop === "14px"`);
      expect(
        await view.evaluate(`({
          controls: document.documentElement.dataset.windowControls,
          sidebarPadTop: getComputedStyle(document.querySelector(".sidebar")).paddingTop,
        })`),
      ).toEqual({ controls: "native-titlebar", sidebarPadTop: "14px" });

      // Blur softens chrome opacity to 0.68, focus restores to 1.
      launcherWin.setFullScreen(false);
      launcherWin.simulateBlur();
      await view.evaluate(`(() => { ${launcherWin.scripts().at(-1)!} })()`);
      await waitCss(`getComputedStyle(document.getElementById("list-toolbar")).opacity === "0.68"`);
      expect(
        await view.evaluate(`({
          focused: document.documentElement.dataset.windowFocused,
          toolbarOpacity: getComputedStyle(document.getElementById("list-toolbar")).opacity,
        })`),
      ).toEqual({ focused: "false", toolbarOpacity: "0.68" });
    } finally {
      view.close();
    }
  });
}, 20_000);

test("real WebView Launcher renders Windows custom-right Fluent caption buttons, Create-tab persistence, maximize sync, and control actions", async () => {
  const stateFile = join(tmpRoot, "state-launcher-chrome-win32.json");
  await withRunningShell({ platform: "win32" }, { stateFile }, async ({ shell }) => {
    const launcherWin = shell.windows[0]!;
    expect(launcherWin.options.titleBarStyle).toBe("hiddenInset");
    expect(launcherWin.titleBarStyle).toBe("hiddenInset");

    const { origin } = extractLauncherOriginAndToken(launcherWin);
    const view = await openWebView({ width: 960, height: 640 });
    try {
      await view.navigate(`${origin}/`);
      const bootstrapScript = launcherWin.scripts().at(-1)!;
      await view.evaluate(`(() => {
        window.__testSentHost = [];
        window.__electrobunSendToHost = (msg) => window.__testSentHost.push(msg);
        ${bootstrapScript}
      })()`);

      const winChrome = (await view.evaluate(`({
        controls: document.documentElement.dataset.windowControls,
        sidebarPadTop: getComputedStyle(document.querySelector(".sidebar")).paddingTop,
        winControlsHidden: document.getElementById("window-controls").hidden,
        winControlsDisplay: getComputedStyle(document.getElementById("window-controls")).display,
        maxLabel: document.getElementById("btn-win-maximize").getAttribute("aria-label"),
        closeStyleRulePresent: Array.from(document.styleSheets[0]?.cssRules ?? [])
          .some((r) => String(r.cssText).includes(".win-ctl-close:hover") && (String(r.cssText).includes("196, 43, 28") || String(r.cssText).includes("#c42b1c"))),
      })`)) as Record<string, unknown>;

      expect(winChrome).toEqual({
        controls: "custom-right",
        sidebarPadTop: "14px",
        winControlsHidden: false,
        winControlsDisplay: "flex",
        maxLabel: "Maximize",
        closeStyleRulePresent: true,
      });

      // On Create view, #list-toolbar hides while #create-toolbar and #window-controls remain visible at top-right.
      await view.evaluate(`document.getElementById("btn-goto-create").click()`);
      expect(
        await view.evaluate(`({
          toolbarDisplay: getComputedStyle(document.getElementById("list-toolbar")).display,
          createToolbarDisplay: getComputedStyle(document.getElementById("create-toolbar")).display,
          winControlsDisplay: getComputedStyle(document.getElementById("window-controls")).display,
          titlebarBandHidden: document.getElementById("titlebar-band").hidden,
        })`),
      ).toEqual({
        toolbarDisplay: "none",
        createToolbarDisplay: "flex",
        winControlsDisplay: "flex",
        titlebarBandHidden: false,
      });

      // Clicking Fluent caption buttons calls __taktenWindowControl -> host messages.
      await view.evaluate(`(() => {
        document.getElementById("btn-win-minimize").click();
        document.getElementById("btn-win-maximize").click();
        document.getElementById("btn-win-close").click();
      })()`);
      expect(await view.evaluate(`window.__testSentHost`)).toEqual([
        { _tag: "WindowMinimize" },
        { _tag: "WindowToggleMaximize" },
        { _tag: "WindowClose" },
      ]);

      // Maximized chrome state updates button label & dataset.maximized.
      launcherWin.maximize();
      await view.evaluate(`(() => { ${launcherWin.scripts().at(-1)!} })()`);
      expect(
        await view.evaluate(`({
          maximized: document.documentElement.dataset.windowMaximized,
          btnMaximized: document.getElementById("btn-win-maximize").dataset.maximized,
          maxLabel: document.getElementById("btn-win-maximize").getAttribute("aria-label"),
        })`),
      ).toEqual({
        maximized: "true",
        btnMaximized: "true",
        maxLabel: "Restore",
      });
    } finally {
      view.close();
    }
  });
}, 20_000);

test("Launcher redesigned cards show immediate <16ms optimistic opening feedback, sync Dock progress, and clear cleanly on open error", async () => {
  const stateFile = join(tmpRoot, "state-launcher-optimistic-open.json");
  const projA = await makeTaktenProject("sample-game", "sample-game");
  const projB = await makeTaktenProject("starlight", "Starlight");

  const openStarted = Deferred.makeUnsafe<void>();
  const allowOpenFinish = Deferred.makeUnsafe<void>();
  let shouldFailOpen = false;

  const baseServices = createMockEditorServices();
  const slowStartProjectService = (dir: string) =>
    Effect.gen(function* () {
      Deferred.doneUnsafe(openStarted, Effect.void);
      yield* Deferred.await(allowOpenFinish);
      if (shouldFailOpen) {
        return yield* new ServiceError({ problem: "mock editor startup failed" });
      }
      return yield* baseServices.startProjectService(dir);
    });

  await withRunningShell(
    { platform: "darwin", ask: () => true },
    { stateFile, startProjectService: slowStartProjectService },
    async ({ shell }) => {
      const launcherWin = shell.windows[0]!;
      const { origin, token } = extractLauncherOriginAndToken(launcherWin);

      // Register both projects on disk cleanly.
      await Effect.runPromise(
        mutateLauncherStateLocked(
          stateFile,
          (disk) =>
            upsertLauncherProject(
              upsertLauncherProject(withTrustedProject(disk, projA), {
                canonicalDir: projA,
                name: "sample-game",
                lastOpenedAt: Date.now() - 60_000,
                source: "imported",
              }),
              {
                canonicalDir: projB,
                name: "Starlight",
                lastOpenedAt: Date.now(),
                source: "imported",
              },
            ),
          { allowedConfigRoot: dirname(stateFile) },
        ),
      );
      await postLauncherRpc(origin, token, { _tag: "SetTags", canonicalDir: projA, tags: ["2d"] });

      const view = await openWebView({ width: 1000, height: 640 });
      try {
        await view.navigate(`${origin}/`);
        await view.evaluate(`(() => { ${launcherWin.scripts().at(-1)!} })()`);

        const waitUntil = async (expr: string) => {
          const deadline = Date.now() + 15_000;
          while (Date.now() < deadline) {
            if (await view.evaluate(expr)) return;
            await Bun.sleep(15);
          }
          throw new Error("timed out waiting for: " + expr);
        };

        await waitUntil(`document.querySelectorAll(".project-card").length === 2`);

        // Verify quiet anti-slop hierarchy: monochrome SVG project icons, borderless sidebar tag rows,
        // no monogram letter squares, no quick-start bar, no shortcut hint chips, no floating Alias / + Tag buttons.
        const uiStructure = (await view.evaluate(`({
          iconSvgCount: document.querySelectorAll(".project-icon svg").length,
          monogramCount: document.querySelectorAll(".project-monogram").length,
          hasQuickStartStrip: Boolean(document.getElementById("quick-start-strip")),
          hasShortcutHints: Boolean(document.querySelector(".shortcut-hints")),
          tagFilterHidden: document.getElementById("tag-filter-section").hidden,
          sidebarTagRows: Array.from(document.querySelectorAll(".tag-nav-btn")).map((el) => el.textContent),
          hasFloatingAliasBtn: Array.from(document.querySelectorAll(".project-card button")).some((b) => b.textContent === "Alias"),
          hasFloatingAddTagBtn: Array.from(document.querySelectorAll(".project-card button")).some((b) => b.textContent === "+ Tag"),
        })`)) as Record<string, unknown>;
        expect(uiStructure).toEqual({
          iconSvgCount: 2,
          monogramCount: 0,
          hasQuickStartStrip: false,
          hasShortcutHints: false,
          tagFilterHidden: false,
          sidebarTagRows: ["#2d1"],
          hasFloatingAliasBtn: false,
          hasFloatingAddTagBtn: false,
        });

        // Keyboard navigation: ArrowDown selects second card, ArrowUp selects first, Cmd+K focuses search, Escape clears.
        await view.evaluate(`(() => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
        })()`);
        expect(
          await view.evaluate(
            `document.querySelectorAll(".project-card")[1]?.getAttribute("data-selected")`,
          ),
        ).toBe("true");

        await view.evaluate(`(() => {
          window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }));
        })()`);
        expect(await view.evaluate(`document.activeElement?.id`)).toBe("search-input");

        // Overflow menu on untrusted card [0] omits Revoke Trust; on trusted card [1] includes Revoke Trust, and closes on Escape.
        await view.evaluate(`document.querySelectorAll(".more-btn")[0].click()`);
        expect(await view.evaluate(`document.getElementById("card-overflow-menu").hidden`)).toBe(
          false,
        );
        expect(
          await view.evaluate(
            `Array.from(document.querySelectorAll("#card-overflow-menu [role='menuitem']")).map((el) => el.textContent)`,
          ),
        ).toEqual(["Reveal in Finder", "Set Alias", "Manage Tags", "Remove from List"]);

        await view.evaluate(`document.querySelectorAll(".more-btn")[1].click()`);
        expect(
          await view.evaluate(
            `Array.from(document.querySelectorAll("#card-overflow-menu [role='menuitem']")).map((el) => el.textContent)`,
          ),
        ).toEqual([
          "Reveal in Finder",
          "Set Alias",
          "Manage Tags",
          "Revoke Trust",
          "Remove from List",
        ]);
        await view.evaluate(
          `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
        );
        expect(await view.evaluate(`document.getElementById("card-overflow-menu").hidden`)).toBe(
          true,
        );

        // Optimistic <16ms opening state immediately switches button to spinner + Opening… and blocks duplicate click.
        const immediateState = (await view.evaluate(`(() => {
          const btn = document.querySelectorAll(".open-btn")[0];
          const t0 = performance.now();
          btn.click();
          const dt = performance.now() - t0;
          const card = document.querySelectorAll(".project-card")[0];
          const liveBtn = card.querySelector(".open-btn");
          return {
            dt,
            openingAttr: card.getAttribute("data-opening"),
            hasProgressBar: Boolean(card.querySelector(".card-progress-bar")),
            hasSpinner: Boolean(liveBtn.querySelector(".spinner")),
            btnText: liveBtn.textContent,
            btnDisabled: liveBtn.disabled,
          };
        })()`)) as {
          dt: number;
          openingAttr: string;
          hasProgressBar: boolean;
          hasSpinner: boolean;
          btnText: string;
          btnDisabled: boolean;
        };

        expect(immediateState.dt).toBeLessThan(16);
        expect(immediateState.openingAttr).toBe("true");
        expect(immediateState.hasProgressBar).toBe(true);
        expect(immediateState.hasSpinner).toBe(true);
        expect(immediateState.btnText).toContain("Opening…");
        expect(immediateState.btnDisabled).toBe(true);

        // Wait until launcherWindow has started OpenProject & set dock progress.
        await Effect.runPromise(Deferred.await(openStarted));
        expect(shell.dockProgresses).toContain(0.35);

        // Simulate failure when open settles -> clears opening state and resets dock progress to null.
        shouldFailOpen = true;
        Deferred.doneUnsafe(allowOpenFinish, Effect.void);
        await waitUntil(
          `document.querySelectorAll(".project-card")[0]?.getAttribute("data-opening") === "false"`,
        );
        expect(shell.dockProgresses.at(-1)).toBeNull();
        expect(await view.evaluate(`document.querySelectorAll(".open-btn")[0]?.disabled`)).toBe(
          false,
        );

        // Removing takten.json before clicking Open surfaces MissingTaktenConfig banner and clears opening + dock progress.
        await rm(join(projB, "takten.json"), { force: true });
        await view.evaluate(`document.querySelectorAll(".open-btn")[0].click()`);
        await waitUntil(`!document.getElementById("banner").hidden`);
        expect(await view.evaluate(`document.getElementById("banner").className`)).toContain(
          "banner-error",
        );
        expect(await view.evaluate(`document.getElementById("banner-text").textContent`)).toContain(
          "takten.json",
        );
        expect(
          await view.evaluate(
            `document.querySelectorAll(".project-card")[0]?.getAttribute("data-opening")`,
          ),
        ).toBe("false");
        expect(shell.dockProgresses.at(-1)).toBeNull();
      } finally {
        Deferred.doneUnsafe(allowOpenFinish, Effect.void);
        view.close();
      }
    },
  );
}, 20_000);

test("Launcher refreshNormalFrame ignores 0x0 and non-finite frames so valid normal bounds persist", async () => {
  const initialNormal = { x: 100, y: 120, width: 960, height: 640 };
  const resizedNormal = { x: 180, y: 150, width: 1020, height: 680 };
  const stateFile = join(tmpRoot, "state-launcher-zero-frame.json");

  await Effect.runPromise(
    writeLauncherState(
      stateFile,
      { ...EMPTY_SHELL_STATE, launcherFrame: initialNormal },
      { allowedConfigRoot: tmpRoot },
    ),
  );
  await withRunningShell({ platform: "win32" }, { stateFile }, async ({ shell }) => {
    const win = shell.windows[0]!;
    win.place = resizedNormal;
    win.simulateResize();

    // Simulate minimized / teardown 0x0 frame and non-finite coordinates while not fullscreen/maximized.
    win.place = { x: 0, y: 0, width: 0, height: 0 };
    win.simulateResize();
    win.place = { x: Number.NaN, y: 0, width: 800, height: 600 };
    win.requestClose();
    await Bun.sleep(20);
  });

  const saved = await Effect.runPromise(
    readLauncherState(stateFile, { allowedConfigRoot: tmpRoot }),
  );
  expect(saved.launcherFrame).toEqual(resizedNormal);
});

test("WebView Launcher protects inline tag removal on mousedown and blocks Cmd+K/F/N hijack in modals and editable inputs", async () => {
  const stateFile = join(tmpRoot, "state-launcher-r1-regressions.json");
  const proj = await makeTaktenProject("r1-game", "R1 Game");

  await withRunningShell({ platform: "darwin" }, { stateFile }, async ({ shell }) => {
    const launcherWin = shell.windows[0]!;
    const { origin, token } = extractLauncherOriginAndToken(launcherWin);

    await Effect.runPromise(
      mutateLauncherStateLocked(
        stateFile,
        (disk) =>
          upsertLauncherProject(withTrustedProject(disk, proj), {
            canonicalDir: proj,
            name: "R1 Game",
            lastOpenedAt: Date.now(),
            source: "imported",
          }),
        { allowedConfigRoot: dirname(stateFile) },
      ),
    );
    await postLauncherRpc(origin, token, {
      _tag: "SetTags",
      canonicalDir: proj,
      tags: ["2d", "puzzle"],
    });

    const view = await openWebView({ width: 1000, height: 640 });
    try {
      await view.navigate(`${origin}/`);
      await view.evaluate(`(() => { ${launcherWin.scripts().at(-1)!} })()`);

      const waitUntil = async (expr: string) => {
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          if (await view.evaluate(expr)) return;
          await Bun.sleep(15);
        }
        throw new Error("timed out waiting for: " + expr);
      };

      await waitUntil(`document.querySelectorAll(".project-card").length === 1`);

      // Must-Fix #1: Opening Manage Tags auto-focuses tagInput; clicking × keeps tagInput focused via mousedown preventDefault and removes the tag via RPC.
      await view.evaluate(`document.querySelector(".more-btn").click()`);
      await view.evaluate(`(() => {
        const items = Array.from(document.querySelectorAll("#card-overflow-menu [role='menuitem']"));
        items.find((el) => el.textContent === "Manage Tags").click();
      })()`);
      await waitUntil(`document.querySelector(".inline-edit-row .inline-input") !== null`);
      await waitUntil(
        `document.activeElement === document.querySelector(".inline-edit-row .inline-input")`,
      );

      const pointerOutcome = (await view.evaluate(`(() => {
        const input = document.querySelector(".inline-edit-row .inline-input");
        const removeBtn = document.querySelector(".inline-edit-row .tag-remove");
        const md = new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 });
        removeBtn.dispatchEvent(md);
        const stayedFocused = document.activeElement === input;
        removeBtn.click();
        return { defaultPrevented: md.defaultPrevented, stayedFocused };
      })()`)) as { defaultPrevented: boolean; stayedFocused: boolean };
      expect(pointerOutcome).toEqual({ defaultPrevented: true, stayedFocused: true });

      await waitUntil(`document.querySelectorAll(".row-title-line .tag-label").length === 1`);
      expect(
        await view.evaluate(`document.querySelector(".row-title-line .tag-label")?.textContent`),
      ).toBe("puzzle");

      // Must-Fix #2 (Part A): While focused inside inline tag input, Cmd+K / Cmd+F / Cmd+N are ignored and do not hijack focus or switch tabs.
      await waitUntil(`document.querySelector(".inline-edit-row .inline-input") !== null`);
      const inlineShortcutState = (await view.evaluate(`(() => {
        const input = document.querySelector(".inline-edit-row .inline-input");
        input.focus();
        for (const key of ["k", "f", "n"]) {
          window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
        }
        return {
          createHidden: document.getElementById("create-view").hidden,
          stillInInlineTagInput: document.activeElement === input,
        };
      })()`)) as { createHidden: boolean; stillInInlineTagInput: boolean };
      expect(inlineShortcutState).toEqual({ createHidden: true, stillInInlineTagInput: true });
      await view.evaluate(
        `document.querySelector(".inline-edit-row .inline-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await waitUntil(`document.querySelector(".inline-edit-row") === null`);

      // Must-Fix #2 (Part B): Inside inline alias input, Cmd+K / Cmd+F / Cmd+N are ignored.
      await view.evaluate(`document.querySelector(".more-btn").click()`);
      await view.evaluate(`(() => {
        const items = Array.from(document.querySelectorAll("#card-overflow-menu [role='menuitem']"));
        items.find((el) => el.textContent === "Set Alias").click();
      })()`);
      await waitUntil(`document.querySelector(".row-title-line .inline-input") !== null`);
      const aliasShortcutState = (await view.evaluate(`(() => {
        const input = document.querySelector(".row-title-line .inline-input");
        input.focus();
        for (const key of ["k", "f", "n"]) {
          window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
        }
        return {
          createHidden: document.getElementById("create-view").hidden,
          stillInAliasInput: document.activeElement === input,
        };
      })()`)) as { createHidden: boolean; stillInAliasInput: boolean };
      expect(aliasShortcutState).toEqual({ createHidden: true, stillInAliasInput: true });
      await view.evaluate(
        `document.querySelector(".row-title-line .inline-input").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`,
      );
      await waitUntil(`document.querySelector(".row-title-line .inline-input") === null`);

      // Must-Fix #2 (Part C): Focused inside #sort-select ignores Cmd+K / Cmd+F / Cmd+N.
      const selectShortcutState = (await view.evaluate(`(() => {
        const sel = document.getElementById("sort-select");
        sel.focus();
        for (const key of ["k", "f", "n"]) {
          window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
        }
        return {
          createHidden: document.getElementById("create-view").hidden,
          stillInSelect: document.activeElement === sel,
        };
      })()`)) as { createHidden: boolean; stillInSelect: boolean };
      expect(selectShortcutState).toEqual({ createHidden: true, stillInSelect: true });

      // Must-Fix #2 (Part D): Focused inside #create-name ignores Cmd+K / Cmd+F / Cmd+N;
      // closing #create-view via ← Back / Cancel / sidebar tab switch blurs hidden #create-name so Cmd+K / Cmd+N / Arrow / Enter work immediately.
      for (const closeSelector of [
        "#btn-back-list",
        "#btn-create-cancel",
        '[data-nav="all"]',
      ] as const) {
        await view.evaluate(`document.getElementById("btn-goto-create").click()`);
        await waitUntil(`!document.getElementById("create-view").hidden`);
        const createInputState = (await view.evaluate(`(() => {
          const nameEl = document.getElementById("create-name");
          nameEl.focus();
          for (const key of ["k", "f", "n"]) {
            window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
          }
          return {
            createHidden: document.getElementById("create-view").hidden,
            stillInCreateName: document.activeElement === nameEl,
          };
        })()`)) as { createHidden: boolean; stillInCreateName: boolean };
        expect(createInputState).toEqual({ createHidden: false, stillInCreateName: true });

        await view.evaluate(`document.querySelector(${JSON.stringify(closeSelector)}).click()`);
        await waitUntil(`document.getElementById("create-view").hidden`);
        expect(
          await view.evaluate(
            `document.getElementById("create-view").contains(document.activeElement)`,
          ),
        ).toBe(false);

        // Cmd+N immediately re-opens Create view after closing via each exit path.
        await view.evaluate(
          `window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true, cancelable: true }))`,
        );
        expect(await view.evaluate(`document.getElementById("create-view").hidden`)).toBe(false);
        await view.evaluate(`document.getElementById("btn-back-list").click()`);
        await waitUntil(`document.getElementById("create-view").hidden`);
      }

      // Add a second project to verify ArrowDown / ArrowUp / Enter work immediately after closing #create-view.
      const proj2 = await makeTaktenProject("r2-game", "R2 Game");
      await Effect.runPromise(
        mutateLauncherStateLocked(
          stateFile,
          (disk) =>
            upsertLauncherProject(withTrustedProject(disk, proj2), {
              canonicalDir: proj2,
              name: "R2 Game",
              lastOpenedAt: Date.now() - 60_000,
              source: "imported",
            }),
          { allowedConfigRoot: dirname(stateFile) },
        ),
      );
      await view.evaluate(`window.dispatchEvent(new Event("focus"))`);
      await waitUntil(`document.querySelectorAll(".project-card").length === 2`);

      await view.evaluate(`document.getElementById("btn-goto-create").click()`);
      await waitUntil(`!document.getElementById("create-view").hidden`);
      await view.evaluate(`document.getElementById("create-name").focus()`);
      await view.evaluate(`document.getElementById("btn-create-cancel").click()`);
      await waitUntil(`document.getElementById("create-view").hidden`);

      await view.evaluate(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }))`,
      );
      expect(
        await view.evaluate(
          `document.querySelectorAll(".project-card")[1]?.getAttribute("data-selected")`,
        ),
      ).toBe("true");
      await view.evaluate(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }))`,
      );
      expect(
        await view.evaluate(
          `document.querySelectorAll(".project-card")[0]?.getAttribute("data-selected")`,
        ),
      ).toBe("true");

      // Must-Fix #2 (Part E): With #card-overflow-menu open, Cmd+K closes the overflow menu when focusing #search-input.
      await view.evaluate(`document.querySelector(".more-btn").click()`);
      expect(await view.evaluate(`document.getElementById("card-overflow-menu").hidden`)).toBe(
        false,
      );
      await view.evaluate(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }))`,
      );
      expect(
        await view.evaluate(`({
          menuHidden: document.getElementById("card-overflow-menu").hidden,
          activeId: document.activeElement?.id,
        })`),
      ).toEqual({ menuHidden: true, activeId: "search-input" });

      // Blur search input, open #revoke-modal, verify Cmd+K / Cmd+F / Cmd+N are ignored while open,
      // then close #revoke-modal and verify Cmd+K, Cmd+N, and Enter work normally afterward.
      await view.evaluate(`document.getElementById("search-input").blur()`);
      await view.evaluate(`document.querySelector(".more-btn").click()`);
      await view.evaluate(`document.querySelector(".revoke-trust-btn").click()`);
      await waitUntil(`!document.getElementById("revoke-modal").hidden`);
      const modalShortcutState = (await view.evaluate(`(() => {
        for (const key of ["k", "f", "n"]) {
          window.dispatchEvent(new KeyboardEvent("keydown", { key, metaKey: true, bubbles: true, cancelable: true }));
        }
        return {
          modalHidden: document.getElementById("revoke-modal").hidden,
          createHidden: document.getElementById("create-view").hidden,
          searchFocused: document.activeElement === document.getElementById("search-input"),
        };
      })()`)) as { modalHidden: boolean; createHidden: boolean; searchFocused: boolean };
      expect(modalShortcutState).toEqual({
        modalHidden: false,
        createHidden: true,
        searchFocused: false,
      });

      await view.evaluate(`document.getElementById("revoke-cancel").click()`);
      await waitUntil(`document.getElementById("revoke-modal").hidden`);
      expect(
        await view.evaluate(
          `document.getElementById("revoke-modal").contains(document.activeElement)`,
        ),
      ).toBe(false);

      // Cmd+N, Cmd+K, and Enter all work immediately after dismissing #revoke-modal.
      await view.evaluate(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "n", metaKey: true, bubbles: true, cancelable: true }))`,
      );
      expect(await view.evaluate(`document.getElementById("create-view").hidden`)).toBe(false);
      await view.evaluate(`document.getElementById("btn-back-list").click()`);
      await waitUntil(`document.getElementById("create-view").hidden`);

      await view.evaluate(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", metaKey: true, bubbles: true, cancelable: true }))`,
      );
      expect(await view.evaluate(`document.activeElement?.id`)).toBe("search-input");
      await view.evaluate(`document.getElementById("search-input").blur()`);

      await view.evaluate(
        `window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))`,
      );
      expect(
        await view.evaluate(
          `document.querySelectorAll(".project-card")[0]?.getAttribute("data-opening")`,
        ),
      ).toBe("true");
      await waitUntil(
        `document.querySelectorAll(".project-card")[0]?.getAttribute("data-opening") === "false"`,
      );

      // Verify WebKit/browser user-select rules: chrome/cards/paths disallow selection; real inputs & error banners opt in.
      const selectionRules = (await view.evaluate(`(() => {
        const cardStyle = getComputedStyle(document.querySelector(".project-card"));
        const titleStyle = getComputedStyle(document.querySelector(".project-title"));
        const pathStyle = getComputedStyle(document.querySelector(".project-path"));
        const btnStyle = getComputedStyle(document.getElementById("btn-goto-create"));
        const countStyle = getComputedStyle(document.querySelector(".nav-count"));
        const searchStyle = getComputedStyle(document.getElementById("search-input"));
        const banner = document.getElementById("banner");
        const bannerText = document.getElementById("banner-text");
        const prevBannerClass = banner.className;
        banner.className = "banner banner-error";
        const bannerErrorText = getComputedStyle(bannerText).webkitUserSelect || getComputedStyle(bannerText).userSelect;
        banner.className = prevBannerClass;
        return {
          body: getComputedStyle(document.body).webkitUserSelect || getComputedStyle(document.body).userSelect,
          card: cardStyle.webkitUserSelect || cardStyle.userSelect,
          title: titleStyle.webkitUserSelect || titleStyle.userSelect,
          path: pathStyle.webkitUserSelect || pathStyle.userSelect,
          btn: btnStyle.webkitUserSelect || btnStyle.userSelect,
          count: countStyle.webkitUserSelect || countStyle.userSelect,
          searchInput: searchStyle.webkitUserSelect || searchStyle.userSelect,
          bannerText: bannerErrorText,
        };
      })()`)) as Record<string, string>;
      expect(selectionRules).toEqual({
        body: "none",
        card: "none",
        title: "none",
        path: "none",
        btn: "none",
        count: "none",
        searchInput: "text",
        bannerText: "text",
      });
    } finally {
      view.close();
    }
  });
}, 20_000);
