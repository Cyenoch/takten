import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { logLayer } from "@takten/log/effect";
import { ComponentRegistry } from "@takten/scene";
import { createLspCodeReferenceGuard } from "@takten/session";
import type { ClientState, SessionClient } from "@takten/session/client";
import {
  ProjectLsp,
  hashSourceText,
  makeLifecycleSnapshot,
  type TsCodeRefSnapshot,
} from "@takten/tools-host/lsp";
import { Effect, Layer } from "effect";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import { editorStyles } from "../../styles";
import { withBootTestDom } from "../../ui/testDomHarness";
import type { EditableProject } from "../../project";
import {
  codeDiagnostics as codeDiagnosticsType,
  followCodeDiagnostics as followCodeDiagnosticsType,
  liveCodeReferences as liveCodeReferencesType,
  type CodeDiagnosticsState,
} from "../codeIntel";
import type { EditorProvider as EditorProviderType } from "../hooks";
import type { EditorService } from "../editor";
import type { ServiceClient } from "../service";
import {
  createInitialServicesDrawerState,
  ServicesController,
  type ServiceStatusItem,
  type ServicesTransport,
} from "../servicesState";
import { Store } from "../store";
import type {
  TasksBadge as TasksBadgeType,
  TasksIndicator as TasksIndicatorType,
  TasksPanel as TasksPanelType,
} from "./panel";
import {
  bindServicesTasks,
  mapCodeBuildTask,
  mapCodeReferencesTask,
  mapContentStateTask,
  mapServicesTasks,
  mapSessionTask,
} from "./sources";
import type { bindEditorTasks as BindEditorTasksType } from "./sources";
import { TasksStore } from "./store";

interface CompiledTasksBundle {
  readonly TasksPanel: typeof TasksPanelType;
  readonly TasksBadge: typeof TasksBadgeType;
  readonly TasksIndicator: typeof TasksIndicatorType;
  readonly EditorService: typeof EditorService;
  readonly EditorProvider: typeof EditorProviderType;
  readonly bindEditorTasks: typeof BindEditorTasksType;
  readonly followCodeDiagnostics: typeof followCodeDiagnosticsType;
  readonly liveCodeReferences: typeof liveCodeReferencesType;
  readonly codeDiagnostics: typeof codeDiagnosticsType;
  readonly Store: typeof Store;
}

let compiledDir = "";
let compiled: CompiledTasksBundle;

beforeAll(async () => {
  compiledDir = await mkdtemp(join(tmpdir(), "takten-tasks-ui-"));
  const tasksDir = import.meta.dir;
  const clientDir = dirname(tasksDir);
  const entry = join(compiledDir, "entry.src.ts");
  await Bun.write(
    entry,
    `
export { TasksPanel, TasksBadge, TasksIndicator } from ${JSON.stringify(join(tasksDir, "panel.tsx"))};
export { bindEditorTasks } from ${JSON.stringify(join(tasksDir, "sources.ts"))};
export { codeDiagnostics, followCodeDiagnostics, liveCodeReferences } from ${JSON.stringify(join(clientDir, "codeIntel.ts"))};
export { EditorService } from ${JSON.stringify(join(clientDir, "editor.ts"))};
export { EditorProvider } from ${JSON.stringify(join(clientDir, "hooks.ts"))};
export { Store } from ${JSON.stringify(join(clientDir, "store.ts"))};
`,
  );
  const styles = editorStyles();
  const resolveExternal: import("bun").BunPlugin = {
    name: "resolve-tasks-ui-externals",
    setup(build) {
      build.onResolve(
        {
          filter:
            /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*)$/,
        },
        (args) => ({
          path: Bun.resolveSync(args.path, clientDir),
          external: true,
        }),
      );
    },
  };
  const built = await Bun.build({
    entrypoints: [entry],
    outdir: compiledDir,
    naming: "bundle.mjs",
    target: "bun",
    plugins: [resolveExternal, styles.plugin],
  });
  if (!built.success) {
    throw new Error(built.logs.map((l) => l.message).join("\n"));
  }
  const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
  if (!outFile) throw new Error("missing compiled tasks UI bundle");
  compiled = (await withBootTestDom(() => import(outFile))) as CompiledTasksBundle;
});

afterAll(() =>
  compiledDir ? rm(compiledDir, { recursive: true, force: true }) : Promise.resolve(),
);

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(overrides: Partial<TsCodeRefSnapshot> = {}): TsCodeRefSnapshot {
  return {
    status: "complete",
    revision: 1,
    epoch: 1,
    fileHashes: {},
    messagesCoverage: "complete",
    tablesCoverage: {},
    sites: [],
    unknownReasons: [],
    missingMessageKeys: [],
    ...overrides,
  };
}

function makeStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key) => map.get(key) ?? null,
    key: (index) => [...map.keys()][index] ?? null,
    removeItem: (key) => void map.delete(key),
    setItem: (key, value) => void map.set(key, value),
  };
}

function makeEditorHarness(
  options: {
    readonly requestJson?: ServiceClient["requestJson"];
    readonly contentGet?: () => Promise<unknown>;
    readonly services?: readonly string[];
  } = {},
) {
  const connectionStore = new Store<ClientState>({
    connection: "open",
    source: "user:test",
    documents: new Map(),
    assets: [],
    data: new Map(),
    startScene: "scenes/main.scene",
    assetsFolder: "assets",
    catalog: {
      commands: [],
      definitions: {},
      components: {},
      presets: [],
    },
    status: {
      unsaved: [],
      conflicts: [],
      diskProblems: [],
      canUndo: false,
      canRedo: false,
      undoLabel: null,
      redoLabel: null,
      depth: 0,
      revision: 0,
      busy: null,
    },
    history: [],
  });
  const connection = Object.assign(connectionStore, {
    ready: async () => {
      if (connectionStore.state.connection !== "open") {
        throw new Error("not open");
      }
    },
  }) as unknown as SessionClient & Store<ClientState>;

  const project: EditableProject = {
    name: "test-project",
    assetsFolder: "assets/",
    startScene: "scenes/main.scene",
    codeHash: "hash",
    viewSize: { width: 640, height: 360 },
    playedByCode: [],
    services: options.services ? [...options.services] : [],
    registry: new ComponentRegistry(),
    dataKinds: [],
    commands: new Set(),
    animationEvents: [],
    generatedFiles: [],
    game: {
      inputs: [],
      configure: () => Effect.die("unused"),
    },
  };

  const service = {
    get: options.contentGet ?? (() => Promise.resolve({})),
    post: () => Promise.resolve({}),
    requestJson:
      options.requestJson ?? (async () => ({ ok: true, status: 200, data: null, text: "" })),
    wsProtocols: (p: string) => [p, "token.test"] as [string, string],
  } as unknown as ServiceClient;

  // Dynamic import of EditorService isn't needed when testing store/sources directly,
  // except bindEditorTasks expects EditorService shape; instantiate real EditorService via lazy import.
  return { connectionStore, connection, project, service };
}

describe("TasksStore state machine and concurrency guards", () => {
  test("tracks one-off jobs through running -> succeeded (with duration) and failed, and clears only completed jobs", async () => {
    let clock = 1000;
    const store = new TasksStore(() => clock);
    store.setReactiveTasks([
      {
        id: "sys-ok",
        title: "System sync",
        status: { kind: "succeeded", finishedAt: 900, detail: "Healthy" },
        canRetry: false,
      },
    ]);

    const job1 = deferred<void>();
    const p1 = store.runJob({ id: "job-1", title: "Export atlas", run: () => job1.promise });
    expect(store.state.runningCount).toBe(1);
    expect(store.state.tasks.find((t) => t.id === "job-1")?.status).toEqual({
      kind: "running",
      startedAt: 1000,
    });

    clock = 1250;
    job1.resolve();
    await p1;

    expect(store.state.runningCount).toBe(0);
    expect(store.state.completedJobCount).toBe(1);
    expect(store.state.tasks.find((t) => t.id === "job-1")?.status).toEqual({
      kind: "succeeded",
      finishedAt: 1250,
      durationMs: 250,
    });

    const job2 = deferred<void>();
    const p2 = store.runJob({ id: "job-2", title: "Build assets", run: () => job2.promise });
    clock = 1400;
    job2.reject(new Error("Disk write failed"));
    await p2;

    expect(store.state.failedCount).toBe(1);
    expect(store.state.tasks.find((t) => t.id === "job-2")?.status).toEqual({
      kind: "failed",
      failedAt: 1400,
      error: "Disk write failed",
    });

    // clearCompleted drops succeeded one-off job-1, keeps failed job-2 and reactive sys-ok
    store.clearCompleted();
    expect(store.state.tasks.map((t) => t.id)).toEqual(["job-2", "sys-ok"]);
    expect(store.state.completedJobCount).toBe(0);
  });

  test("ignores duplicate retry clicks while running and drops stale completions from superseded attempts", async () => {
    let clock = 5000;
    const store = new TasksStore(() => clock);
    const attempt1 = deferred<void>();
    const attempt2 = deferred<void>();
    let calls = 0;

    store.setReactiveTasks([
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "stale", updatedAt: 4900, reason: "Sync stalled" },
        canRetry: true,
        retry: async () => {
          calls++;
          if (calls === 1) return attempt1.promise;
          return attempt2.promise;
        },
      },
    ]);

    const first = store.retry("code-references");
    const duplicate = store.retry("code-references");
    expect(await duplicate).toBe(false);
    expect(calls).toBe(1);
    expect(store.state.tasks[0]?.status.kind).toBe("running");
    expect(store.state.tasks[0]?.attempt).toBe(1);

    // Suppose reactive state changes underneath and emits a new spec, or job supersedes attempt1
    // First test retry error preserving real failure:
    clock = 5100;
    attempt1.reject(new Error("LSP service temporarily unavailable"));
    expect(await first).toBe(false);
    expect(store.state.tasks[0]?.status).toEqual({
      kind: "failed",
      failedAt: 5100,
      error: "LSP service temporarily unavailable",
    });

    // Now test stale async completion across superseded one-off job attempts:
    const jobA = deferred<void>();
    const jobB = deferred<void>();
    let jobCall = 0;
    const runA = store.runJob({
      id: "reindex",
      title: "Rebuild index",
      run: () => (++jobCall === 1 ? jobA.promise : jobB.promise),
    });
    const runB = store.runJob({
      id: "reindex",
      title: "Rebuild index",
      run: () => (++jobCall === 1 ? jobA.promise : jobB.promise),
    });

    clock = 5200;
    jobB.resolve();
    await runB;
    expect(store.state.tasks.find((t) => t.id === "reindex")?.status).toEqual({
      kind: "succeeded",
      finishedAt: 5200,
      durationMs: 100,
    });

    // Late rejection from superseded attempt A MUST NOT overwrite attempt B's succeeded result!
    clock = 5900;
    jobA.reject(new Error("stale failure from attempt A"));
    await runA;
    expect(store.state.tasks.find((t) => t.id === "reindex")?.status).toEqual({
      kind: "succeeded",
      finishedAt: 5200,
      durationMs: 100,
    });

    // Late resolution from attempt 2 on reactive retry when retry fails keeps failed until new reactive state
    const second = store.retry("code-references");
    clock = 6000;
    attempt2.resolve();
    expect(await second).toBe(true);
    expect(store.state.tasks.find((t) => t.id === "code-references")?.status.kind).toBe("stale");

    // Once reactive source transitions to complete, status clears to succeeded
    store.setReactiveTasks([
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "succeeded", finishedAt: 6100, detail: "r2" },
        canRetry: false,
      },
    ]);
    expect(store.state.tasks.find((t) => t.id === "code-references")?.status).toEqual({
      kind: "succeeded",
      finishedAt: 6100,
      detail: "r2",
    });
  });

  test("preserves reactive failed retry error across unrelated syncs until underlying status changes", async () => {
    let clock = 100;
    const store = new TasksStore(() => clock);
    const makeSpec = (reason: string) => ({
      id: "code-references",
      title: "Code References Sync",
      status: { kind: "stale" as const, updatedAt: 90, reason },
      canRetry: true,
      retry: async () => {
        throw new Error("503 Service Unavailable");
      },
    });

    store.setReactiveGroup("core", [makeSpec("LSP stale")]);
    clock = 200;
    expect(await store.retry("code-references")).toBe(false);
    expect(store.state.tasks[0]?.status).toEqual({
      kind: "failed",
      failedAt: 200,
      error: "503 Service Unavailable",
    });

    // Re-syncing with the exact same stale signature must keep the explicit retry error visible
    store.setReactiveGroup("core", [makeSpec("LSP stale")]);
    expect(store.state.tasks[0]?.status).toEqual({
      kind: "failed",
      failedAt: 200,
      error: "503 Service Unavailable",
    });

    // Advancing to a genuinely new snapshot clears the old retry failure
    store.setReactiveGroup("core", [
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "succeeded", finishedAt: 300, detail: "Resolved 4 usages · r3" },
        canRetry: false,
      },
    ]);
    expect(store.state.tasks[0]?.status).toEqual({
      kind: "succeeded",
      finishedAt: 300,
      detail: "Resolved 4 usages · r3",
    });
  });

  test("reactive task self-healing or removal during in-flight retry prevents stale failure from masking healthy state", async () => {
    let clock = 1000;
    const store = new TasksStore(() => clock);
    const inFlight = deferred<void>();
    store.setReactiveGroup("core", [
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "stale", updatedAt: 900, reason: "sync batch in progress" },
        canRetry: true,
        retry: () => inFlight.promise,
      },
    ]);

    const retrying = store.retry("code-references");
    expect(store.state.tasks[0]?.status.kind).toBe("running");

    // Underlying subsystem self-heals via WS before retry settles
    store.setReactiveGroup("core", [
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "succeeded", finishedAt: 1100, detail: "Resolved 3 usages · r2" },
        canRetry: false,
      },
    ]);
    expect(store.state.tasks[0]?.status).toEqual({
      kind: "succeeded",
      finishedAt: 1100,
      detail: "Resolved 3 usages · r2",
    });

    // Stale retry rejects afterwards: MUST NOT overwrite self-healed `succeeded` with `failed`
    clock = 1200;
    inFlight.reject(new Error("stale timeout"));
    expect(await retrying).toBe(false);
    expect(store.state.tasks[0]?.status).toEqual({
      kind: "succeeded",
      finishedAt: 1100,
      detail: "Resolved 3 usages · r2",
    });

    // Removal during in-flight retry must not leave an orphan failed overlay when retry rejects
    const svcInFlight = deferred<void>();
    store.setReactiveGroup("services", [
      {
        id: "service:redis",
        title: "Service · redis",
        status: { kind: "failed", failedAt: 1300, error: "stopped" },
        canRetry: true,
        retry: () => svcInFlight.promise,
      },
    ]);
    const svcRetry = store.retry("service:redis");
    store.setReactiveGroup("services", []);
    svcInFlight.reject(new Error("closed while retrying"));
    expect(await svcRetry).toBe(false);

    // Re-registering the service later surfaces its fresh status, not the orphaned stale failure
    store.setReactiveGroup("services", [
      {
        id: "service:redis",
        title: "Service · redis",
        status: { kind: "succeeded", finishedAt: 1400, detail: "Running" },
        canRetry: false,
      },
    ]);
    expect(store.state.tasks.find((t) => t.id === "service:redis")?.status).toEqual({
      kind: "succeeded",
      finishedAt: 1400,
      detail: "Running",
    });
  });
});

describe("Subsystem mappers for TsCodeRefSnapshot, ContentLoadState, CodeBuild, Session, and Services", () => {
  const readyDiag: CodeDiagnosticsState = { diagnostics: [], status: "ready", reason: null };

  test("maps TsCodeRefSnapshot variants (null/starting, null/unavailable, stale, unknown-code with unknownReasons, complete, unavailable)", () => {
    const retry = async () => {};

    expect(
      mapCodeReferencesTask(
        null,
        { diagnostics: [], status: "starting", reason: null },
        retry,
        () => 10,
      ).status,
    ).toEqual({
      kind: "running",
      startedAt: 10,
      detail: "Starting TypeScript language service",
    });

    const nullUnavailable = mapCodeReferencesTask(
      null,
      { diagnostics: [], status: "unavailable", reason: "tsc binary missing" },
      retry,
      () => 20,
    );
    expect(nullUnavailable.status).toEqual({
      kind: "failed",
      failedAt: 20,
      error: "tsc binary missing",
    });
    expect(nullUnavailable.canRetry).toBe(true);

    const scanningTask = mapCodeReferencesTask(
      makeLifecycleSnapshot("stale", 4, 1, [], "arbitrary non-english reason", "scanning"),
      readyDiag,
      retry,
      () => 25,
    );
    expect(scanningTask.status).toEqual({
      kind: "running",
      startedAt: 25,
      detail: "Scanning code references · r4",
    });
    expect(scanningTask.canRetry).toBe(false);

    const cancelledTask = mapCodeReferencesTask(
      makeLifecycleSnapshot("stale", 4, 1, [], "Scanning code references", "idle"),
      readyDiag,
      retry,
      () => 28,
    );
    expect(cancelledTask.status).toEqual({
      kind: "stale",
      updatedAt: 28,
      reason: "Scanning code references",
      detail: "r4",
    });
    expect(cancelledTask.canRetry).toBe(true);

    const staleTask = mapCodeReferencesTask(
      makeSnapshot({
        status: "stale",
        activity: "queued",
        revision: 4,
        messagesCoverage: "stale",
        reason: "sync batch in progress",
      }),
      readyDiag,
      retry,
      () => 30,
    );
    expect(staleTask.status).toEqual({
      kind: "stale",
      updatedAt: 30,
      reason: "sync batch in progress",
      detail: "r4",
    });
    expect(staleTask.canRetry).toBe(true);

    const unknownTask = mapCodeReferencesTask(
      makeSnapshot({
        status: "unknown-code",
        messagesCoverage: "unknown-code",
        unknownReasons: [
          {
            scope: "messages",
            kind: "unclosed-expression",
            message: "dynamic key lookup",
            file: "src/hud.ts",
            location: { file: "src/hud.ts", line: 12, column: 5 },
          },
        ],
      }),
      readyDiag,
      retry,
      () => 40,
    );
    expect(unknownTask.status).toEqual({
      kind: "succeeded",
      finishedAt: 40,
      detail:
        "Resolved 0 usages · partial coverage (1 dynamic or unresolved) · r1\nsrc/hud.ts:12: dynamic key lookup",
    });
    expect(unknownTask.canRetry).toBe(false);

    const unavailableTask = mapCodeReferencesTask(
      makeSnapshot({
        status: "unavailable",
        messagesCoverage: "unavailable",
        reason: "tsc crashed",
      }),
      readyDiag,
      retry,
      () => 50,
    );
    expect(unavailableTask.status).toEqual({
      kind: "failed",
      failedAt: 50,
      error: "tsc crashed",
      detail: "r1",
    });
    expect(unavailableTask.canRetry).toBe(true);

    const completeTask = mapCodeReferencesTask(
      makeSnapshot({
        status: "complete",
        revision: 7,
        messagesCoverage: "complete",
        tablesCoverage: { weapons: { rows: "complete", columns: "complete" } },
        sites: [
          {
            target: { kind: "message", key: "hud.eggs" },
            confidence: "confirmed",
            location: { file: "src/hud.ts", line: 3, column: 2 },
            startOffset: 10,
            endOffset: 20,
          },
        ],
      }),
      readyDiag,
      retry,
      () => 60,
    );
    expect(completeTask.status).toEqual({
      kind: "succeeded",
      finishedAt: 60,
      detail: "Resolved 1 usage · r7",
    });
    expect(completeTask.canRetry).toBe(false);
  });

  test("maps ContentLoadState, shell code/pendingReload, Session connection, and ServicesDrawerState", () => {
    expect(
      mapContentStateTask(
        { status: "pending" },
        async () => {},
        () => 1,
      ).status.kind,
    ).toBe("running");
    const errContent = mapContentStateTask(
      { status: "error", error: "HTTP 500" },
      async () => {},
      () => 2,
    );
    expect(errContent.status).toEqual({ kind: "failed", failedAt: 2, error: "HTTP 500" });
    expect(errContent.canRetry).toBe(true);

    expect(
      mapCodeBuildTask(
        null,
        false,
        async () => {},
        () => 3,
      ).status.kind,
    ).toBe("succeeded");
    expect(
      mapCodeBuildTask(
        { error: "TS2304: Cannot find name 'foo'" },
        false,
        async () => {},
        () => 4,
      ).status,
    ).toEqual({
      kind: "failed",
      failedAt: 4,
      error: "TS2304: Cannot find name 'foo'",
    });
    expect(
      mapCodeBuildTask(
        null,
        true,
        async () => {},
        () => 5,
      ).status.kind,
    ).toBe("stale");

    expect(
      mapSessionTask(
        "connecting",
        async () => {},
        () => 6,
      ).status.kind,
    ).toBe("running");
    expect(
      mapSessionTask(
        "open",
        async () => {},
        () => 7,
      ).status.kind,
    ).toBe("succeeded");
    expect(
      mapSessionTask(
        "lost",
        async () => {},
        () => 8,
      ).status.kind,
    ).toBe("failed");
    expect(
      mapSessionTask(
        "refused",
        async () => {},
        () => 9,
      ).status.kind,
    ).toBe("failed");

    const svcActions = {
      refresh: async () => {},
      startService: async () => {},
      stopService: async () => {},
      requestReset: async () => {},
    };
    expect(mapServicesTasks(createInitialServicesDrawerState(), svcActions, () => 10)).toEqual([]);

    const runningItem: ServiceStatusItem = {
      name: "redis",
      kind: "redis",
      status: "running",
      image: "redis:7.4",
      containerName: "c1",
      volumePresent: true,
      ports: { redis: 6379 },
      envKeys: [],
    };
    const tamperedItem: ServiceStatusItem = {
      name: "postgres",
      kind: "postgres",
      status: "tampered",
      image: "postgres:17",
      containerName: "c2",
      volumePresent: true,
      ports: {},
      envKeys: [],
      reason: "container labels modified externally",
    };
    const mappedServices = mapServicesTasks(
      {
        open: true,
        snapshot: { status: "ready", services: [runningItem, tamperedItem] },
        mutation: { status: "idle" },
        logs: { status: "closed" },
        reset: { status: "idle" },
      },
      svcActions,
      () => 11,
    );
    expect(mappedServices).toHaveLength(2);
    expect(mappedServices[0]?.status).toEqual({
      kind: "succeeded",
      finishedAt: 11,
      detail: "Running · redis:6379",
    });
    expect(mappedServices[1]?.status).toEqual({
      kind: "failed",
      failedAt: 11,
      error: "container labels modified externally",
    });
    expect(mappedServices[1]?.canRetry).toBe(true);
  });
});

describe("EditorService & ServicesController integration", () => {
  let prevLocalStorage: unknown;
  let prevSessionStorage: unknown;
  let prevWindow: unknown;

  beforeEach(() => {
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;
    prevWindow = (globalThis as Record<string, unknown>).window;
    Object.assign(globalThis, {
      localStorage: makeStorage(),
      sessionStorage: makeStorage(),
      window: {
        innerWidth: 1280,
        innerHeight: 720,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
  });

  afterEach(() => {
    const restore = (key: string, value: unknown) => {
      if (value === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.assign(globalThis, { [key]: value });
    };
    restore("localStorage", prevLocalStorage);
    restore("sessionStorage", prevSessionStorage);
    restore("window", prevWindow);
  });

  test("bindEditorTasks wires real retry actions for code-references, content-state, and code-build", async () => {
    let resyncAttempt = 0;
    let rebuildAttempt = 0;
    let contentAttempt = 0;

    const requestJson = (async (method: "GET" | "POST", path: string) => {
      if (method === "POST" && path === "/api/content/references/resync") {
        resyncAttempt++;
        if (resyncAttempt === 1) {
          return { ok: false, status: 503, data: null, text: "LSP restarting" };
        }
        return {
          ok: true,
          status: 200,
          data: makeSnapshot({ status: "complete", revision: 9 }),
          text: "",
        };
      }
      if (method === "POST" && path === "/_editor/code/rebuild") {
        rebuildAttempt++;
        return { ok: true, status: 200, data: { ok: true }, text: "" };
      }
      return { ok: true, status: 200, data: null, text: "" };
    }) as ServiceClient["requestJson"];

    const harness = makeEditorHarness({
      requestJson,
      contentGet: async () => {
        contentAttempt++;
        throw new Error("content gateway timeout");
      },
    });

    const editor = new compiled.EditorService({
      connection: harness.connection,
      project: harness.project,
      service: harness.service,
    });
    const shell = new compiled.Store<{ readonly code: { readonly error: string | null } | null }>({
      code: { error: "SyntaxError in src/main.ts" },
    });
    const diagnostics = new compiled.Store<CodeDiagnosticsState>({
      diagnostics: [],
      status: "ready",
      reason: null,
    });

    const stop = compiled.bindEditorTasks(editor.tasks, { editor, shell, diagnostics });
    try {
      editor.codeRefSnapshot.set({
        current: makeSnapshot({ status: "stale", reason: "waiting for scan" }),
      });

      // 1. Failed code-references resync enters failed with real server message
      expect(await editor.tasks.retry("code-references")).toBe(false);
      expect(
        editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status,
      ).toMatchObject({
        kind: "failed",
        error: "LSP restarting",
      });

      // 2. Second retry succeeds, updates editor.codeRefSnapshot, and resolves to succeeded
      expect(await editor.tasks.retry("code-references")).toBe(true);
      expect(editor.codeRefSnapshot.state.current?.revision).toBe(9);
      expect(
        editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status,
      ).toMatchObject({
        kind: "succeeded",
        detail: "Resolved 0 usages · r9",
      });

      // 3. content-state retry surfaces real error instead of pretending success
      await editor.refreshContentState();
      expect(editor.tasks.state.tasks.find((t) => t.id === "content-state")?.status).toMatchObject({
        kind: "failed",
        error: "content gateway timeout",
      });
      expect(await editor.tasks.retry("content-state")).toBe(false);
      expect(contentAttempt).toBe(2);

      // 4. code-build retry posts to /_editor/code/rebuild
      expect(await editor.tasks.retry("code-build")).toBe(true);
      expect(rebuildAttempt).toBe(1);
    } finally {
      stop();
    }
  });

  test("retrySession recovers from lost state when connection reopens, and fails explicitly on 403/refused", async () => {
    let aliveStatus = 204;
    const harness = makeEditorHarness({
      requestJson: async (method, path) => {
        if (method === "GET" && path === "/_session/alive") {
          return {
            ok: aliveStatus === 204,
            status: aliveStatus,
            data: null,
            text: aliveStatus === 403 ? "expired" : "",
          };
        }
        return { ok: true, status: 200, data: null, text: "" };
      },
    });
    const editor = new compiled.EditorService({
      connection: harness.connection,
      project: harness.project,
      service: harness.service,
    });
    const shell = new compiled.Store<{ readonly code: { readonly error: string | null } | null }>({
      code: null,
    });
    const diagnostics = new compiled.Store<CodeDiagnosticsState>({
      diagnostics: [],
      status: "ready",
      reason: null,
    });

    const stop = compiled.bindEditorTasks(editor.tasks, { editor, shell, diagnostics });
    try {
      // 1. lost -> alive 204 -> SessionClient reconnects to open
      harness.connectionStore.set({ connection: "lost" });
      const retryPromise = editor.tasks.retry("session");
      await Promise.resolve();
      harness.connectionStore.set({ connection: "open" });
      expect(await retryPromise).toBe(true);
      expect(editor.tasks.state.tasks.find((t) => t.id === "session")?.status.kind).toBe(
        "succeeded",
      );

      // 2. lost -> connection transitions to refused while waiting
      harness.connectionStore.set({ connection: "lost" });
      const refusedPromise = editor.tasks.retry("session");
      await Promise.resolve();
      harness.connectionStore.set({ connection: "refused" });
      expect(await refusedPromise).toBe(false);
      expect(editor.tasks.state.tasks.find((t) => t.id === "session")?.status).toMatchObject({
        kind: "failed",
        error: "Session link expired; open the new link printed by takten editor",
      });

      // 3. lost -> /_session/alive returns 403
      aliveStatus = 403;
      harness.connectionStore.set({ connection: "lost" });
      expect(await editor.tasks.retry("session")).toBe(false);
      expect(editor.tasks.state.tasks.find((t) => t.id === "session")?.status).toMatchObject({
        kind: "failed",
        error: "Session link expired; open the new link printed by takten editor",
      });
    } finally {
      stop();
    }
  });

  test("resyncCodeReferences rejects malformed payloads and drops out-of-order older (epoch, revision) responses", async () => {
    const httpRes = deferred<{
      ok: boolean;
      status: number;
      data: unknown;
      text: string;
    }>();
    let mode: "malformed" | "deferred" = "malformed";

    const harness = makeEditorHarness({
      requestJson: (async (method: "GET" | "POST", path: string) => {
        if (method === "POST" && path === "/api/content/references/resync") {
          if (mode === "malformed") {
            return {
              ok: true,
              status: 200,
              data: { status: "complete", revision: 1 }, // missing epoch/tablesCoverage/unknownReasons/sites
              text: "",
            };
          }
          return httpRes.promise;
        }
        return { ok: true, status: 200, data: null, text: "" };
      }) as ServiceClient["requestJson"],
    });
    const editor = new compiled.EditorService({
      connection: harness.connection,
      project: harness.project,
      service: harness.service,
    });
    const shell = new compiled.Store<{ readonly code: { readonly error: string | null } | null }>({
      code: null,
    });
    const diagnostics = new compiled.Store<CodeDiagnosticsState>({
      diagnostics: [],
      status: "ready",
      reason: null,
    });

    const stop = compiled.bindEditorTasks(editor.tasks, { editor, shell, diagnostics });
    try {
      editor.codeRefSnapshot.set({
        current: makeSnapshot({ status: "stale", epoch: 1, revision: 2, reason: "stale" }),
      });

      // 1. Malformed payload fails explicitly with schema validation error
      expect(await editor.tasks.retry("code-references")).toBe(false);
      expect(
        editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status,
      ).toMatchObject({
        kind: "failed",
        error: "Server returned an invalid code references snapshot",
      });

      // 2. Out-of-order HTTP response (epoch 1, rev 2) must not overwrite newer WS push (epoch 1, rev 5)
      mode = "deferred";
      const retryPromise = editor.tasks.retry("code-references");
      const newerSnapshot = makeSnapshot({ status: "complete", epoch: 1, revision: 5 });
      editor.codeRefSnapshot.set({ current: newerSnapshot });
      httpRes.resolve({
        ok: true,
        status: 200,
        data: makeSnapshot({ status: "stale", epoch: 1, revision: 2, reason: "late stale" }),
        text: "",
      });
      await retryPromise;
      expect(editor.codeRefSnapshot.state.current?.revision).toBe(5);
      expect(editor.codeRefSnapshot.state.current?.status).toBe("complete");

      // 3. Same-revision out-of-order HTTP response (`publicationSeq: 4`, status: complete) MUST NOT
      //    overwrite a newer WS push at the same `(epoch, revision)` (`publicationSeq: 5`, scanning),
      //    nor a newer WS failure (`publicationSeq: 7`, unavailable) against delayed HTTP (`publicationSeq: 6`).
      const sameRevHttp1 = deferred<{ ok: boolean; status: number; data: unknown; text: string }>();
      let activeHttpRes = sameRevHttp1;
      harness.service.requestJson = (async (method: "GET" | "POST", path: string) => {
        if (method === "POST" && path === "/api/content/references/resync") {
          return activeHttpRes.promise;
        }
        return { ok: true, status: 200, data: null, text: "" };
      }) as ServiceClient["requestJson"];

      editor.codeRefSnapshot.set({
        current: makeSnapshot({
          status: "stale",
          activity: "idle",
          epoch: 1,
          revision: 5,
          publicationSeq: 3,
          reason: "stale",
        }),
      });
      const sameRevRetry1 = editor.tasks.retry("code-references");
      editor.codeRefSnapshot.set({
        current: makeSnapshot({
          status: "stale",
          activity: "scanning",
          epoch: 1,
          revision: 5,
          publicationSeq: 5,
          reason: "Scanning code references",
        }),
      });
      sameRevHttp1.resolve({
        ok: true,
        status: 200,
        data: makeSnapshot({
          status: "complete",
          activity: "idle",
          epoch: 1,
          revision: 5,
          publicationSeq: 4,
        }),
        text: "",
      });
      await sameRevRetry1;
      expect(editor.codeRefSnapshot.state.current?.publicationSeq).toBe(5);
      expect(editor.codeRefSnapshot.state.current?.status).toBe("stale");
      expect(editor.codeRefSnapshot.state.current?.activity).toBe("scanning");
      expect(editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status.kind).toBe(
        "running",
      );

      // Delayed complete (`publicationSeq: 6`) must also yield to newer WS unavailable (`publicationSeq: 7`).
      const sameRevHttp2 = deferred<{ ok: boolean; status: number; data: unknown; text: string }>();
      activeHttpRes = sameRevHttp2;
      editor.codeRefSnapshot.set({
        current: makeSnapshot({
          status: "stale",
          activity: "idle",
          epoch: 1,
          revision: 5,
          publicationSeq: 5,
          reason: "retry cancelled",
        }),
      });
      const sameRevRetry2 = editor.tasks.retry("code-references");
      editor.codeRefSnapshot.set({
        current: makeSnapshot({
          status: "unavailable",
          activity: "idle",
          epoch: 1,
          revision: 5,
          publicationSeq: 7,
          reason: "LSP crashed",
        }),
      });
      sameRevHttp2.resolve({
        ok: true,
        status: 200,
        data: makeSnapshot({
          status: "complete",
          activity: "idle",
          epoch: 1,
          revision: 5,
          publicationSeq: 6,
        }),
        text: "",
      });
      await sameRevRetry2;
      expect(editor.codeRefSnapshot.state.current?.publicationSeq).toBe(7);
      expect(editor.codeRefSnapshot.state.current?.status).toBe("unavailable");
      expect(editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status.kind).toBe(
        "failed",
      );
    } finally {
      compiled.liveCodeReferences.set({ snapshot: null });
      stop();
    }
  });

  test("shared client publication ordering prevents older WebSocket frames and older HTTP resyncs from overwriting newer state", async () => {
    const sockets: Array<{
      onmessage: ((ev: { data: string }) => void) | null;
      onclose: (() => void) | null;
      close: () => void;
    }> = [];
    const origWebSocket = globalThis.WebSocket;
    const origLocation = globalThis.location;
    class StubWebSocket {
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: (() => void) | null = null;
      close(): void {}
      constructor() {
        sockets.push(this);
      }
    }
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = StubWebSocket;
    (globalThis as unknown as { location: unknown }).location = { href: "http://127.0.0.1:4100/" };

    let nextHttpPromise: Promise<{ ok: boolean; status: number; data: unknown; text: string }> =
      Promise.resolve({
        ok: true,
        status: 200,
        data: makeSnapshot({
          status: "complete",
          activity: "idle",
          epoch: 2,
          revision: 1,
          publicationSeq: 4,
        }),
        text: "",
      });
    const harness = makeEditorHarness({
      requestJson: (async (method: "GET" | "POST", path: string) => {
        if (method === "POST" && path === "/api/content/references/resync") {
          return nextHttpPromise;
        }
        return { ok: true, status: 200, data: null, text: "" };
      }) as ServiceClient["requestJson"],
    });
    const editor = new compiled.EditorService({
      connection: harness.connection,
      project: harness.project,
      service: harness.service,
    });
    const shell = new compiled.Store<{ readonly code: { readonly error: string | null } | null }>({
      code: null,
    });

    compiled.liveCodeReferences.set({ snapshot: null });
    const unsubMirror = compiled.liveCodeReferences.subscribe(() => {
      if (compiled.liveCodeReferences.state.snapshot !== null) {
        editor.codeRefSnapshot.set({ current: compiled.liveCodeReferences.state.snapshot });
      }
    });
    const stopWs = compiled.followCodeDiagnostics("test-token");
    const stopTasks = compiled.bindEditorTasks(editor.tasks, {
      editor,
      shell,
      diagnostics: compiled.codeDiagnostics,
    });
    try {
      const ws = sockets[0];
      expect(ws).toBeDefined();

      // Seed retryable stale state (`seq: 2`), mirror browser WebSocket + store initialization.
      ws!.onmessage?.({
        data: JSON.stringify({
          diagnostics: [],
          status: "ready",
          codeReferences: makeSnapshot({
            status: "stale",
            activity: "idle",
            epoch: 2,
            revision: 1,
            publicationSeq: 2,
            reason: "awaiting scan",
          }),
        }),
      });
      expect(editor.tasks.state.tasks.find((t) => t.id === "code-references")?.canRetry).toBe(true);

      // Arrival order 1: HTTP resync resolves first (`publicationSeq: 4`, complete), then an older
      // WebSocket frame (`publicationSeq: 3`, scanning) arrives late and MUST be ignored.
      expect(await editor.tasks.retry("code-references")).toBe(true);
      expect(compiled.liveCodeReferences.state.snapshot?.publicationSeq).toBe(4);
      expect(editor.codeRefSnapshot.state.current?.status).toBe("complete");

      ws!.onmessage?.({
        data: JSON.stringify({
          diagnostics: [],
          status: "ready",
          codeReferences: makeSnapshot({
            status: "stale",
            activity: "scanning",
            epoch: 2,
            revision: 1,
            publicationSeq: 3,
            reason: "Scanning code references",
          }),
        }),
      });
      expect(compiled.liveCodeReferences.state.snapshot?.publicationSeq).toBe(4);
      expect(compiled.liveCodeReferences.state.snapshot?.status).toBe("complete");
      expect(editor.codeRefSnapshot.state.current?.publicationSeq).toBe(4);
      expect(editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status.kind).toBe(
        "succeeded",
      );

      // Arrival order 2: Transition to newer retryable stale state (`seq: 5`), start HTTP resync
      // (`seq: 6`, complete), receive a newer WebSocket frame (`seq: 7`, scanning) while in flight,
      // and verify the delayed HTTP (`seq: 6`) response MUST NOT overwrite WS (`seq: 7`).
      ws!.onmessage?.({
        data: JSON.stringify({
          diagnostics: [],
          status: "ready",
          codeReferences: makeSnapshot({
            status: "stale",
            activity: "idle",
            epoch: 2,
            revision: 1,
            publicationSeq: 5,
            reason: "file modified",
          }),
        }),
      });
      const delayedHttp = deferred<{ ok: boolean; status: number; data: unknown; text: string }>();
      nextHttpPromise = delayedHttp.promise;
      const inFlightRetry = editor.tasks.retry("code-references");
      ws!.onmessage?.({
        data: JSON.stringify({
          diagnostics: [],
          status: "ready",
          codeReferences: makeSnapshot({
            status: "stale",
            activity: "scanning",
            epoch: 2,
            revision: 1,
            publicationSeq: 7,
            reason: "Scanning code references",
          }),
        }),
      });
      expect(compiled.liveCodeReferences.state.snapshot?.publicationSeq).toBe(7);
      expect(editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status.kind).toBe(
        "running",
      );

      delayedHttp.resolve({
        ok: true,
        status: 200,
        data: makeSnapshot({
          status: "complete",
          activity: "idle",
          epoch: 2,
          revision: 1,
          publicationSeq: 6,
        }),
        text: "",
      });
      await inFlightRetry;
      expect(compiled.liveCodeReferences.state.snapshot?.publicationSeq).toBe(7);
      expect(compiled.liveCodeReferences.state.snapshot?.activity).toBe("scanning");
      expect(editor.codeRefSnapshot.state.current?.publicationSeq).toBe(7);
      expect(editor.tasks.state.tasks.find((t) => t.id === "code-references")?.status.kind).toBe(
        "running",
      );
    } finally {
      stopTasks();
      stopWs();
      unsubMirror();
      compiled.liveCodeReferences.set({ snapshot: null });
      (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWebSocket;
      (globalThis as unknown as { location: unknown }).location = origLocation;
    }
  });

  test("bindServicesTasks isolates concurrent service retries and maps approval/reset states cleanly", async () => {
    const startCalls: string[] = [];
    const resetCalls: Array<{ readonly service: string; readonly volume: boolean }> = [];
    let activeStartCount = 0;
    let maxConcurrentStarts = 0;
    const redisDeferred = deferred<{ ok: boolean; status: number; data: unknown; text: string }>();

    const transport: ServicesTransport = {
      requestJson: async (_method, path, body) => {
        if (path === "/api/services/status") {
          return {
            ok: true,
            status: 200,
            data: {
              services: [
                {
                  name: "redis",
                  kind: "redis",
                  status: "stopped",
                  image: "redis:7.4",
                  containerName: "r1",
                  volumePresent: true,
                  ports: {},
                  envKeys: [],
                },
                {
                  name: "postgres",
                  kind: "postgres",
                  status: "stopped",
                  image: "postgres:17",
                  containerName: "p1",
                  volumePresent: true,
                  ports: { postgres: 5432 },
                  envKeys: [],
                },
              ],
            },
            text: "",
          };
        }
        if (path === "/api/services/start") {
          const svc = (body as { service: string }).service;
          startCalls.push(svc);
          activeStartCount++;
          maxConcurrentStarts = Math.max(maxConcurrentStarts, activeStartCount);
          try {
            if (svc === "redis") {
              return await redisDeferred.promise;
            }
            return { ok: true, status: 200, data: { ok: true }, text: "" };
          } finally {
            activeStartCount--;
          }
        }
        if (path === "/api/services/reset/confirm") {
          const req = body as { service: string; volume: boolean };
          resetCalls.push(req);
          return {
            ok: true,
            status: 200,
            data: { confirmToken: "tok", expiresAtMs: 99999 },
            text: "",
          };
        }
        return { ok: true, status: 200, data: {}, text: "" };
      },
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: () => ({ close: () => {} }),
    };

    const controller = new ServicesController(transport);
    const store = new TasksStore();
    const stop = bindServicesTasks(store, controller);

    try {
      await controller.open();

      // Concurrent retries on redis (fails) and postgres (succeeds) must run serially and isolate errors
      const redisRetry = store.retry("service:redis");
      const pgRetry = store.retry("service:postgres");
      redisDeferred.resolve({
        ok: false,
        status: 500,
        data: { errorTag: "DockerError", message: "redis pull failed" },
        text: "redis pull failed",
      });
      const [redisOk, pgOk] = await Promise.all([redisRetry, pgRetry]);
      expect(redisOk).toBe(false);
      expect(pgOk).toBe(true);
      expect(maxConcurrentStarts).toBe(1);
      expect(startCalls).toEqual(["redis", "postgres"]);
      expect(store.state.tasks.find((t) => t.id === "service:redis")?.status).toMatchObject({
        kind: "failed",
        error: "redis pull failed",
      });
      expect(store.state.tasks.find((t) => t.id === "service:postgres")?.status).toMatchObject({
        kind: "stale", // status endpoint returned "stopped" in stub, NOT tainted by redis error
      });

      // Verify approvalRequired disables retry and reset.failed invokes requestReset
      const approvalMapped = mapServicesTasks(
        {
          open: true,
          snapshot: {
            status: "ready",
            services: [
              {
                name: "redis",
                kind: "redis",
                status: "stopped",
                image: "redis:7.4",
                containerName: "r1",
                volumePresent: true,
                ports: {},
                envKeys: [],
              },
            ],
          },
          mutation: {
            status: "approvalRequired",
            service: "redis",
            pinnedImages: { redis: "redis:7.4" },
            volumes: [],
            initSqlPaths: [],
            hasCustomServices: false,
          },
          logs: { status: "closed" },
          reset: { status: "idle" },
        },
        {
          refresh: async () => {},
          startService: async () => {},
          stopService: async () => {},
          requestReset: async () => {},
        },
      );
      expect(approvalMapped[0]?.canRetry).toBe(false);
      expect(approvalMapped[0]?.status).toMatchObject({
        kind: "stale",
        reason: "Approve image and volumes in the Services drawer",
      });

      controller.store.set({
        current: {
          open: true,
          snapshot: {
            status: "ready",
            services: [
              {
                name: "redis",
                kind: "redis",
                status: "stopped",
                image: "redis:7.4",
                containerName: "r1",
                volumePresent: true,
                ports: {},
                envKeys: [],
              },
            ],
          },
          mutation: { status: "idle" },
          logs: { status: "closed" },
          reset: {
            status: "failed",
            service: "redis",
            volume: false,
            error: { errorTag: "ResetError", message: "token failed" },
          },
        },
      });
      expect(await store.retry("service:redis")).toBe(true);
      expect(resetCalls).toEqual([{ service: "redis", volume: false }]);
    } finally {
      stop();
      controller.dispose();
    }
  });

  test("bindServicesTasks surfaces service failure and invokes ServicesController.startService on retry", async () => {
    const startCalls: string[] = [];
    let currentStatus: ServiceStatusItem["status"] = "tampered";
    const transport: ServicesTransport = {
      requestJson: async (_method, path, body) => {
        if (path === "/api/services/status") {
          return {
            ok: true,
            status: 200,
            data: {
              services: [
                {
                  name: "postgres",
                  kind: "postgres",
                  status: currentStatus,
                  image: "postgres:17",
                  containerName: "pg",
                  volumePresent: true,
                  ports: { postgres: 5432 },
                  envKeys: [],
                  ...(currentStatus === "tampered" ? { reason: "container exited" } : {}),
                },
              ],
            },
            text: "",
          };
        }
        if (path === "/api/services/start") {
          startCalls.push((body as { service: string }).service);
          currentStatus = "running";
          return { ok: true, status: 200, data: { ok: true }, text: "" };
        }
        return { ok: true, status: 200, data: {}, text: "" };
      },
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: () => ({ close: () => {} }),
    };

    const controller = new ServicesController(transport);
    const store = new TasksStore();
    const stop = bindServicesTasks(store, controller);

    try {
      await controller.open();
      expect(store.state.tasks.find((t) => t.id === "service:postgres")?.status).toMatchObject({
        kind: "failed",
        error: "container exited",
      });

      expect(await store.retry("service:postgres")).toBe(true);
      expect(startCalls).toEqual(["postgres"]);
      expect(store.state.tasks.find((t) => t.id === "service:postgres")?.status).toMatchObject({
        kind: "succeeded",
        detail: "Running · postgres:5432",
      });
    } finally {
      stop();
      controller.dispose();
    }
  });

  test("R2-1: startAll disables per-service retry in Tasks and rejects racing retry clicks without dropping retainedErrors or issuing extra HTTP calls", async () => {
    let startCalls = 0;
    let statusAttempt = 0;
    let resolveDeferredStatus:
      ((value: { ok: boolean; status: number; data: unknown; text: string }) => void) | null = null;
    let resolveDeferredBatch:
      ((value: { ok: boolean; status: number; data: unknown; text: string }) => void) | null = null;
    let failRedisStart = true;

    const servicesSnapshot: readonly ServiceStatusItem[] = [
      {
        name: "redis",
        kind: "redis",
        status: "stopped",
        image: "redis:7.4",
        containerName: "rd",
        volumePresent: false,
        ports: { redis: 6379 },
        envKeys: [],
      },
      {
        name: "postgres",
        kind: "postgres",
        status: "config_drifted",
        image: "postgres:17",
        containerName: "pg",
        volumePresent: true,
        ports: { postgres: 5432 },
        envKeys: [],
        reason: "env changed",
      },
      {
        name: "rustfs",
        kind: "rustfs",
        status: "tampered",
        image: "rustfs/rustfs:latest",
        containerName: "rf",
        volumePresent: true,
        ports: {},
        envKeys: [],
        reason: "custom label",
      },
    ];

    const transport: ServicesTransport = {
      requestJson: (_method, path) => {
        if (path === "/api/services/status") {
          statusAttempt += 1;
          if (statusAttempt === 2) {
            return Promise.resolve({
              ok: false,
              status: 503,
              data: { errorTag: "StatusUnavailable", message: "daemon reloading" },
              text: "",
            });
          }
          if (statusAttempt === 3) {
            return new Promise((resolve) => {
              resolveDeferredStatus = resolve;
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            data: { services: servicesSnapshot },
            text: "",
          });
        }
        if (path === "/api/services/start") {
          startCalls += 1;
          if (failRedisStart) {
            failRedisStart = false;
            return Promise.resolve({
              ok: false,
              status: 500,
              data: { errorTag: "StartFailed", message: "Redis failed to start" },
              text: "",
            });
          }
          return new Promise((resolve) => {
            resolveDeferredBatch = resolve;
          });
        }
        return Promise.resolve({ ok: true, status: 200, data: {}, text: "" });
      },
      wsProtocols: (p) => [p, "tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: () => ({ close: () => {} }),
    };

    const controller = new ServicesController(transport);
    const store = new TasksStore();
    const stop = bindServicesTasks(store, controller);

    try {
      await controller.open();

      // Seed retainedErrors for redis with an initial failed start, then dismiss the drawer banner
      // so Tasks displays the retained error independently.
      expect(await store.retry("service:redis")).toBe(false);
      expect(startCalls).toBe(1);
      controller.dismissMutation();
      expect(store.state.tasks.find((t) => t.id === "service:redis")?.status).toMatchObject({
        kind: "failed",
        error: "Redis failed to start",
      });
      expect(store.state.tasks.find((t) => t.id === "service:redis")?.canRetry).toBe(true);

      // Trigger a failed status refresh so services:status is retryable alongside previous services,
      // then start an in-flight status retry followed by a queued racing retry of service:redis.
      await controller.refresh();
      const statusRetry = store.retry("services:status");
      await Promise.resolve();
      const racingRedisRetry = store.retry("service:redis");

      // While status refresh is pending in enqueueMutation, startAll acquires batch ownership synchronously.
      const batchPromise = controller.startAll();
      expect(startCalls).toBe(2);

      // Every service task must now have canRetry: false (covering retainedError, config_drifted, tampered).
      for (const id of ["service:redis", "service:postgres", "service:rustfs"]) {
        const task = store.state.tasks.find((t) => t.id === id);
        expect(task?.canRetry).toBe(false);
      }
      expect(await store.retry("service:redis")).toBe(false);
      expect(startCalls).toBe(2);

      // Let the in-flight status retry finish so the queued racingRedisRetry executes actions.startService("redis")
      // while startAll is still pending; it MUST return false without issuing HTTP calls or hiding retainedErrors.
      resolveDeferredStatus!({
        ok: true,
        status: 200,
        data: { services: servicesSnapshot },
        text: "",
      });
      expect(await statusRetry).toBe(true);
      expect(await racingRedisRetry).toBe(false);
      expect(startCalls).toBe(2);
      expect(store.state.tasks.find((t) => t.id === "service:redis")?.status).toMatchObject({
        kind: "failed",
        error: "Redis failed to start",
      });
      expect(store.state.tasks.find((t) => t.id === "service:redis")?.canRetry).toBe(false);

      // Even after the batch fails and settles, service:redis keeps the exact original error and becomes retryable again.
      resolveDeferredBatch!({
        ok: false,
        status: 500,
        data: { errorTag: "BatchFailed", message: "batch failed" },
        text: "",
      });
      await batchPromise;
      expect(store.state.tasks.find((t) => t.id === "service:redis")?.status).toMatchObject({
        kind: "failed",
        error: "Redis failed to start",
      });
      expect(store.state.tasks.find((t) => t.id === "service:redis")?.canRetry).toBe(true);
    } finally {
      stop();
      controller.dispose();
    }
  });
});

describe("TasksPanel, TasksBadge, and TasksIndicator UI", () => {
  let prevLocalStorage: unknown;
  let prevSessionStorage: unknown;
  let prevWindow: unknown;

  beforeEach(() => {
    prevLocalStorage = (globalThis as Record<string, unknown>).localStorage;
    prevSessionStorage = (globalThis as Record<string, unknown>).sessionStorage;
    prevWindow = (globalThis as Record<string, unknown>).window;
    Object.assign(globalThis, {
      localStorage: makeStorage(),
      sessionStorage: makeStorage(),
      window: {
        innerWidth: 1280,
        innerHeight: 720,
        addEventListener: () => {},
        removeEventListener: () => {},
      },
    });
  });

  afterEach(() => {
    const restore = (key: string, value: unknown) => {
      if (value === undefined) Reflect.deleteProperty(globalThis, key);
      else Object.assign(globalThis, { [key]: value });
    };
    restore("localStorage", prevLocalStorage);
    restore("sessionStorage", prevSessionStorage);
    restore("window", prevWindow);
  });

  test("renders indicator, badge, retry button only on retryable non-running rows, and clearCompleted only when completed jobs exist", async () => {
    const harness = makeEditorHarness();
    const editor = new compiled.EditorService({
      connection: harness.connection,
      project: harness.project,
      service: harness.service,
    });

    // Idle state: indicator renders minimal quiet button without failure/stale text, badge is empty
    editor.tasks.setReactiveTasks([
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "succeeded", finishedAt: 1000, detail: "Resolved 2 usages · r1" },
        canRetry: false,
      },
    ]);
    const idleIndicator = renderToStaticMarkup(
      createElement(
        compiled.EditorProvider,
        { value: editor },
        createElement(compiled.TasksIndicator),
      ),
    );
    expect(idleIndicator).toContain("Background Tasks (all clear)");
    const idleBadge = renderToStaticMarkup(
      createElement(compiled.EditorProvider, { value: editor }, createElement(compiled.TasksBadge)),
    );
    expect(idleBadge).toBe("");

    // Running state: indicator displays the running task title
    editor.tasks.setReactiveTasks([
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "running", startedAt: 1000, detail: "Scanning" },
        canRetry: false,
      },
    ]);
    const runningIndicator = renderToStaticMarkup(
      createElement(
        compiled.EditorProvider,
        { value: editor },
        createElement(compiled.TasksIndicator),
      ),
    );
    expect(runningIndicator).toContain("Code References Sync");

    // Mixed state: failed + stale + completed job -> shows error priority in indicator/badge, retry button, and clearCompleted
    const done = deferred<void>();
    const jobDone = editor.tasks.runJob({
      id: "job-done",
      title: "Generate assets",
      run: () => done.promise,
    });
    done.resolve();
    await jobDone;

    editor.tasks.setReactiveTasks([
      {
        id: "code-references",
        title: "Code References Sync",
        status: { kind: "stale", updatedAt: 1000, reason: "Code references syncing" },
        canRetry: true,
        retry: async () => {},
      },
      {
        id: "content-state",
        title: "Project Content Snapshot",
        status: { kind: "failed", failedAt: 1000, error: "Unable to connect to server" },
        canRetry: true,
        retry: async () => {},
      },
    ]);

    const failedIndicator = renderToStaticMarkup(
      createElement(
        compiled.EditorProvider,
        { value: editor },
        createElement(compiled.TasksIndicator),
      ),
    );
    expect(failedIndicator).toContain("1 failed");

    const failedBadge = renderToStaticMarkup(
      createElement(compiled.EditorProvider, { value: editor }, createElement(compiled.TasksBadge)),
    );
    expect(failedBadge).toContain(">1<");

    const panelHtml = renderToStaticMarkup(
      createElement(compiled.EditorProvider, { value: editor }, createElement(compiled.TasksPanel)),
    );
    expect(panelHtml).toContain("Clear Completed");
    expect(panelHtml).toContain("Code References Sync");
    expect(panelHtml).toContain("Project Content Snapshot");
    expect(panelHtml).toContain("Unable to connect to server");
    expect(panelHtml).toContain("Retry");
  });

  test("createLspCodeReferenceGuard enforces fresh unknownReasons and site protection against disk state", () => {
    const dir = mkdtempSync(join(tmpdir(), "takten-real-guard-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "lib"), { recursive: true });
      const mainSrc = `export const run = () => true;\n`;
      const helperJs = `export function readHidden() { return "weapon.fork.name"; }\n`;
      const helperDts = `export declare function readHidden(): string;\n`;
      const tsconfigText = JSON.stringify({ include: ["src", "lib"] }, null, 2) + "\n";
      const taktenJsonText = JSON.stringify({ entry: "src/main.ts" }, null, 2) + "\n";
      writeFileSync(join(dir, "src/main.ts"), mainSrc);
      writeFileSync(join(dir, "lib/helper.mjs"), helperJs);
      writeFileSync(join(dir, "lib/helper.d.mts"), helperDts);
      writeFileSync(join(dir, "tsconfig.json"), tsconfigText);
      writeFileSync(join(dir, "takten.json"), taktenJsonText);

      const fileHashes: Record<string, string> = {
        "lib/helper.d.mts": hashSourceText(helperDts),
        "lib/helper.mjs": hashSourceText(helperJs),
        "src/main.ts": hashSourceText(mainSrc),
        "takten.json": hashSourceText(taktenJsonText),
        "tsconfig.json": hashSourceText(tsconfigText),
      };

      let snapshot: TsCodeRefSnapshot = makeSnapshot({
        status: "unknown-code",
        epoch: 1,
        revision: 1,
        publicationSeq: 1,
        fileHashes,
        messagesCoverage: "unknown-code",
        unknownReasons: [
          {
            scope: "messages",
            kind: "js-file",
            file: "lib/helper.mjs",
            message: "Unscanned runtime JavaScript file lib/helper.mjs",
          },
        ],
      });

      const guard = createLspCodeReferenceGuard({
        projectRoot: dir,
        getSnapshot: () => snapshot,
      });

      const blockedUnknown = guard.checkCodeReferences({
        targets: [{ kind: "message", key: "weapon.fork.name" }],
      });
      expect(blockedUnknown.ok).toBe(false);
      expect(blockedUnknown.reason).toContain('coverage is "unknown-code"');
      expect(blockedUnknown.reason).toContain("lib/helper.mjs");

      // Complete snapshot allows removing unreferenced key and blocks referenced key.
      snapshot = makeSnapshot({
        status: "complete",
        epoch: 1,
        revision: 2,
        publicationSeq: 2,
        fileHashes,
        messagesCoverage: "complete",
        sites: [
          {
            target: { kind: "message", key: "weapon.fork.name" },
            confidence: "confirmed",
            location: { file: "src/main.ts", line: 1, column: 1 },
            startOffset: 0,
            endOffset: 1,
          },
        ],
      });
      expect(
        guard.checkCodeReferences({ targets: [{ kind: "message", key: "weapon.unused" }] }).ok,
      ).toBe(true);
      const blockedSite = guard.checkCodeReferences({
        targets: [{ kind: "message", key: "weapon.fork.name" }],
      });
      expect(blockedSite.ok).toBe(false);
      expect(blockedSite.reason).toContain("src/main.ts:L1:1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  async function withRealGuardProject(
    files: Record<string, string>,
    fn: (ctx: {
      snap: TsCodeRefSnapshot;
      guard: ReturnType<typeof createLspCodeReferenceGuard>;
    }) => Promise<void> | void,
  ) {
    const dir = mkdtempSync(join(tmpdir(), "takten-lsp-guard-ast-"));
    try {
      mkdirSync(join(dir, "src"), { recursive: true });
      mkdirSync(join(dir, "lib"), { recursive: true });
      mkdirSync(join(dir, ".takten"), { recursive: true });
      mkdirSync(join(dir, "messages"), { recursive: true });
      writeFileSync(
        join(dir, "package.json"),
        JSON.stringify({ name: "guard-ast-fixture", private: true }, null, 2) + "\n",
      );
      writeFileSync(
        join(dir, "takten.json"),
        JSON.stringify({ entry: "src/main.ts" }, null, 2) + "\n",
      );
      writeFileSync(
        join(dir, "messages/en.messages"),
        `[weapon.fork.name]\n"Fork"\n\n[weapon.unused.name]\n"Unused"\n`,
      );
      writeFileSync(
        join(dir, ".takten/core.ts"),
        `export interface ServiceTag<S> { readonly _s?: S }\nexport interface App { get<S>(tag: ServiceTag<S>): S }\n`,
      );
      writeFileSync(
        join(dir, ".takten/text.ts"),
        `import type { ServiceTag } from "./core";\nexport interface TextApi { message(key: string): string }\nexport declare const Text: ServiceTag<TextApi>;\n`,
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify(
          {
            compilerOptions: {
              target: "ES2023",
              lib: ["ES2023", "DOM"],
              module: "ESNext",
              moduleResolution: "Bundler",
              strict: true,
              noEmit: true,
              skipLibCheck: true,
              types: [],
              paths: {
                "@takten/core": ["./.takten/core.ts"],
                "@takten/text": ["./.takten/text.ts"],
              },
            },
            include: ["src", ".takten/*.ts"],
          },
          null,
          2,
        ) + "\n",
      );
      for (const [relPath, content] of Object.entries(files)) {
        writeFileSync(join(dir, relPath), content);
      }

      const lspLayer = ProjectLsp.layer({ projectRoot: dir }).pipe(Layer.provide(logLayer));
      const snap = await Effect.runPromise(
        Effect.gen(function* () {
          const lsp = yield* ProjectLsp;
          return yield* lsp.scanCodeReferences({
            messageKeys: ["weapon.fork.name", "weapon.unused.name"],
          });
        }).pipe(Effect.provide(lspLayer), Effect.scoped),
      );
      const guard = createLspCodeReferenceGuard({
        projectRoot: dir,
        getSnapshot: () => snap,
      });
      await fn({ snap, guard });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  const NODE_MODULE_DECL = `declare module "node:module" {
  export function createRequire(filename: string | URL): (id: string) => unknown;
}\n`;
  const PROCESS_DECL = `declare const process: {
  readonly env: Record<string, string | undefined>;
  getBuiltinModule(id: string): { createRequire(filename: string | URL): (id: string) => unknown };
};\n`;
  const HELPER_CJS = `exports.readKey = (t) => t.message("weapon.fork.name");\n`;
  const UNUSED_CJS = `exports.readKey = (t) => t.message("weapon.unused.name");\n`;

  test.each([
    [
      "default-initializer arguments escape",
      "method-escape" as const,
      undefined,
      {
        "src/main.ts": `import type { App } from "@takten/core";
import { Text, type TextApi } from "@takten/text";
export function readViaDefault(_api: TextApi, x: TextApi = arguments[0]): string {
  return x.message("weapon.fork.name");
}
export const run = (app: App) => readViaDefault(app.get(Text));\n`,
      },
    ],
    [
      "semicolon-free type import before require",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/main.ts": `import type { App } from "@takten/core"
declare function require(id: string): { readKey(t: unknown): string }
const helper = require("../lib/helper.cjs")
export const run = (app: App) => helper.readKey(app)\n`,
      },
    ],
    [
      "import.meta.require",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/main.ts": `import type { App } from "@takten/core";
export const run = (app: App) =>
  (import.meta as unknown as { require(id: string): { readKey(t: App): string } })
    .require("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "aliased import.meta.require",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/main.ts": `import type { App } from "@takten/core";
const req = (import.meta as unknown as { require(id: string): { readKey(t: App): string } }).require;
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "aliased node:module createRequire",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/node-module.d.ts": NODE_MODULE_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
import { createRequire as makeReq } from "node:module";
const req = makeReq(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "re-exported createRequire",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/node-module.d.ts": NODE_MODULE_DECL,
        "src/reexporter.ts": `export { createRequire } from "node:module";\n`,
        "src/main.ts": `import type { App } from "@takten/core";
import { createRequire as makeReq } from "./reexporter";
const req = makeReq(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "destructured process.getBuiltinModule",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
const { getBuiltinModule } = process;
const req = getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "const globalThis.process alias",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
const root = globalThis as unknown as { process: typeof process };
const req = root.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "reassigned globalThis.process alias",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
let root: { process: typeof process };
root = globalThis as unknown as { process: typeof process };
const req = root.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "default-param globalThis destructuring",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
function load({ process: p }: { process: typeof process } = globalThis as unknown as { process: typeof process }) {
  return p.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
}
export const run = (app: App) => load()("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "default-exported globalThis across modules",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/root.ts": `export default globalThis as unknown as { process: typeof process };\n`,
        "src/main.ts": `import type { App } from "@takten/core";
import root from "./root";
const req = root.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "comma-expression globalThis.process",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
const req = (0, globalThis as unknown as { process: typeof process }).process
  .getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "globalThis.globalThis passed to helper",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
function load(g: { process: typeof process }) {
  return g.process.getBuiltinModule("node:module").createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
}
export const run = (app: App) =>
  load(globalThis.globalThis as unknown as { process: typeof process })("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
    [
      "string-literal namespace reexport of node:module",
      "js-file" as const,
      "lib/helper.cjs",
      {
        "lib/helper.cjs": HELPER_CJS,
        "src/node-module.d.ts": NODE_MODULE_DECL,
        "src/reexporter.ts": `export * as "mod-ns" from "node:module";\n`,
        "src/main.ts": `import type { App } from "@takten/core";
import { "mod-ns" as m } from "./reexporter";
const req = m.createRequire(import.meta.url) as unknown as (id: string) => { readKey(t: App): string };
export const run = (app: App) => req("../lib/helper.cjs").readKey(app);\n`,
      },
    ],
  ])(
    "createLspCodeReferenceGuard refuses deletion for %s",
    async (_label, reasonKind, reasonFile, files) => {
      await withRealGuardProject(files, ({ snap, guard }) => {
        expect(snap.status).toBe("unknown-code");
        expect(snap.messagesCoverage).toBe("unknown-code");
        expect(
          snap.unknownReasons.some(
            (r) => r.kind === reasonKind && (reasonFile === undefined || r.file === reasonFile),
          ),
        ).toBe(true);
        const decision = guard.checkCodeReferences({
          targets: [{ kind: "message", key: "weapon.unused.name" }],
        });
        expect(decision.ok).toBe(false);
        expect(decision.reason).toContain('coverage is "unknown-code"');
        if (reasonFile !== undefined) expect(decision.reason).toContain(reasonFile);
      });
    },
  );

  test.each([
    [
      "import.meta.url and new Function alongside unused .cjs",
      {
        "lib/unused.cjs": UNUSED_CJS,
        "src/main.ts": `import type { App } from "@takten/core";
import { Text } from "@takten/text";
const metaUrl = import.meta.url;
const fn = new Function("a", "return a") as (a: number) => number;
export const run = (app: App) =>
  metaUrl.length + fn(1) > 0 ? app.get(Text).message("weapon.fork.name") : "";\n`,
      },
    ],
    [
      "process.env access alongside unused .cjs",
      {
        "lib/unused.cjs": UNUSED_CJS,
        "src/process.d.ts": PROCESS_DECL,
        "src/main.ts": `import type { App } from "@takten/core";
import { Text } from "@takten/text";
const { env } = process;
const mode = env.NODE_ENV ?? process.env.NODE_ENV ?? "";
export const run = (app: App) =>
  mode.length >= 0 ? app.get(Text).message("weapon.fork.name") : "";\n`,
      },
    ],
    [
      "benign globalThis and safe local string-literal reexport",
      {
        "lib/unused.cjs": UNUSED_CJS,
        "src/local.ts": `export const safeVal = 1;\n`,
        "src/reexport-safe.ts": `export * as "safe-ns" from "./local";\n`,
        "src/main.ts": `import type { App } from "@takten/core";
import { Text } from "@takten/text";
import { "safe-ns" as safeNs } from "./reexport-safe";
const hasGlobal = typeof globalThis !== "undefined";
const { setTimeout: st } = globalThis;
const t1 = globalThis.setTimeout(() => {}, 0);
const t2 = globalThis.globalThis.setTimeout(() => {}, 0);
Object.assign(globalThis, { __testFlag: 1 });
Reflect.deleteProperty(globalThis, "__testFlag");
export const run = (app: App) =>
  hasGlobal && st !== undefined && t1 !== undefined && t2 !== undefined && safeNs.safeVal > 0
    ? app.get(Text).message("weapon.fork.name")
    : "";\n`,
      },
    ],
  ])(
    "createLspCodeReferenceGuard allows safe unreferenced deletion for %s",
    async (_label, files) => {
      await withRealGuardProject(files, ({ snap, guard }) => {
        expect(snap.status).toBe("complete");
        expect(snap.messagesCoverage).toBe("complete");
        expect(snap.unknownReasons).toEqual([]);
        expect(
          guard.checkCodeReferences({ targets: [{ kind: "message", key: "weapon.unused.name" }] })
            .ok,
        ).toBe(true);
        expect(
          guard.checkCodeReferences({ targets: [{ kind: "message", key: "weapon.fork.name" }] }).ok,
        ).toBe(false);
      });
    },
  );

  test("C-06: uncreated/never-started optional Docker services never emit stale warnings and top-bar stale indicator does not duplicate count", () => {
    const mapped = mapServicesTasks(
      {
        open: true,
        snapshot: {
          status: "ready",
          services: [
            {
              name: "postgres",
              kind: "postgres",
              status: "missing",
              image: "postgres:17",
              containerName: "pg",
              volumePresent: false,
              ports: {},
              envKeys: [],
            },
            {
              name: "redis",
              kind: "redis",
              status: "stopped",
              image: "redis:7.4",
              containerName: "rd",
              volumePresent: false,
              ports: {},
              envKeys: [],
            },
            {
              name: "rustfs",
              kind: "rustfs",
              status: "missing",
              image: "rustfs/rustfs:latest",
              containerName: "rf",
              volumePresent: false,
              ports: {},
              envKeys: [],
            },
          ],
        },
        mutation: { status: "idle" },
        logs: { status: "closed" },
        reset: { status: "idle" },
      },
      {
        refresh: async () => {},
        startService: async () => {},
        stopService: async () => {},
        requestReset: async () => {},
      },
    );

    const store = new TasksStore();
    store.setReactiveGroup("services", mapped);
    expect(store.state.staleCount).toBe(0);
    expect(store.state.failedCount).toBe(0);

    // Real config drift still emits stale once without duplicated "[1]" badge in TasksIndicator.
    store.setReactiveTasks([
      {
        id: "service:postgres",
        title: "Service · postgres",
        status: { kind: "stale", updatedAt: 100, reason: "Config changed" },
        canRetry: true,
      },
    ]);
    const editor = {
      tasks: store,
      showPanel: () => {},
      document: { kind: "none" },
      project: { name: "Demo", startScene: "scenes/main.scene" },
      connection: { state: { status: { unsaved: [] } } },
    } as never;
    const html = renderToStaticMarkup(
      createElement(
        compiled.EditorProvider,
        { value: editor },
        createElement(compiled.TasksIndicator),
      ),
    );
    expect(html).toContain("1 stale");
    expect(html).not.toContain(">1<");
  });
});
