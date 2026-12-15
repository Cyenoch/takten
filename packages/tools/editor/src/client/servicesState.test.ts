import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReactElement } from "react";

import { editorStyles } from "../styles";
import { withBootTestDom } from "../ui/testDomHarness";
import type { MutationBanner as MutationBannerType } from "./ServicesDrawer";
import {
  ALL_SERVICES_TARGET,
  createInitialServicesDrawerState,
  MAX_CLIENT_LOG_LINES,
  reduceServicesDrawer,
  ServicesController,
  type ServiceJsonResponse,
  type ServicesDrawerEvent,
  type ServicesTransport,
  type ServicesWebSocketHandlers,
  type ServiceStatusItem,
} from "./servicesState";

const REDIS: ServiceStatusItem = {
  name: "redis",
  kind: "redis",
  status: "running",
  image: "redis:7.4-alpine",
  containerName: "takten-123-redis",
  volumePresent: true,
  ports: { redis: 26379 },
  envKeys: ["REDIS_URL"],
};

const POSTGRES: ServiceStatusItem = {
  name: "postgres",
  kind: "postgres",
  status: "stopped",
  image: "postgres:17-alpine",
  containerName: "takten-123-postgres",
  volumePresent: true,
  ports: {},
  envKeys: ["DATABASE_URL"],
};

describe("servicesState: pure discriminated-union reducer", () => {
  test("ignores invalid/stale transitions when closed or requestId/connectionId mismatches", () => {
    const closed = createInitialServicesDrawerState();
    expect(closed.open).toBe(false);

    // Stale events while closed are no-ops
    const staleWhileClosed: readonly ServicesDrawerEvent[] = [
      { type: "STATUS_LOADED", requestId: 1, services: [REDIS] },
      { type: "LOG_LINE", connectionId: 1, line: "hello" },
      {
        type: "RESET_TOKEN_ISSUED",
        requestId: 1,
        service: "redis",
        volume: true,
        confirmToken: "t",
        expiresAtMs: 9999,
      },
    ];
    for (const ev of staleWhileClosed) {
      expect(reduceServicesDrawer(closed, ev)).toEqual(closed);
    }

    // Open -> request status with requestId 1 -> stale requestId 0 is ignored, matching 1 transitions to ready
    let state = reduceServicesDrawer(closed, { type: "OPEN", requestId: 1 });
    expect(state.open).toBe(true);
    expect(state.snapshot.status).toBe("loading");

    state = reduceServicesDrawer(state, { type: "STATUS_LOADED", requestId: 0, services: [REDIS] });
    expect(state.snapshot.status).toBe("loading");

    state = reduceServicesDrawer(state, {
      type: "STATUS_LOADED",
      requestId: 1,
      services: [REDIS, POSTGRES],
    });
    expect(state.snapshot.status).toBe("ready");

    // Log connectionId guard: open logs conn=1, switch to conn=2 -> old conn=1 lines are ignored
    state = reduceServicesDrawer(state, {
      type: "LOGS_OPEN",
      service: "redis",
      tail: 100,
      connectionId: 1,
    });
    state = reduceServicesDrawer(state, {
      type: "LOGS_OPEN",
      service: "postgres",
      tail: 100,
      connectionId: 2,
    });
    state = reduceServicesDrawer(state, { type: "LOG_LINE", connectionId: 1, line: "stale-redis" });
    state = reduceServicesDrawer(state, { type: "LOG_LINE", connectionId: 2, line: "fresh-pg" });
    expect(state.logs.status).toBe("streaming");
    if (state.logs.status === "streaming") {
      expect(state.logs.service).toBe("postgres");
      expect(state.logs.lines).toEqual(["fresh-pg"]);
    }

    // Reset flow strictly enforces token -> confirm -> execute sequence
    state = reduceServicesDrawer(state, {
      type: "RESET_REQUEST_TOKEN",
      requestId: 5,
      service: "redis",
      volume: true,
    });
    state = reduceServicesDrawer(state, {
      type: "RESET_TOKEN_ISSUED",
      requestId: 5,
      service: "redis",
      volume: true,
      confirmToken: "tok-123",
      expiresAtMs: 50_000,
    });
    expect(state.reset).toEqual({
      status: "awaitingConfirm",
      service: "redis",
      volume: true,
      confirmToken: "tok-123",
      expiresAtMs: 50_000,
    });

    // Closing drawer closes logs/reset while preserving mutation state
    const afterClose = reduceServicesDrawer(state, { type: "CLOSE" });
    expect(afterClose.open).toBe(false);
    expect(afterClose.logs).toEqual({ status: "closed" });
    expect(afterClose.reset).toEqual({ status: "idle" });
  });

  test("stale RESET_FAILED cannot overwrite awaitingConfirm or mismatched requestId", () => {
    let state = reduceServicesDrawer(createInitialServicesDrawerState(), {
      type: "OPEN",
      requestId: 1,
    });
    state = reduceServicesDrawer(state, {
      type: "RESET_REQUEST_TOKEN",
      requestId: 10,
      service: "redis",
      volume: true,
    });
    state = reduceServicesDrawer(state, {
      type: "RESET_REQUEST_TOKEN",
      requestId: 11,
      service: "redis",
      volume: false,
    });
    // Stale failure for requestId 10 ignored while requestingToken 11
    state = reduceServicesDrawer(state, {
      type: "RESET_FAILED",
      requestId: 10,
      error: { errorTag: "NetworkError", message: "late 10" },
    });
    expect(state.open).toBe(true);
    expect(state.reset.status).toBe("requestingToken");

    // Request 11 issues token -> awaitingConfirm
    state = reduceServicesDrawer(state, {
      type: "RESET_TOKEN_ISSUED",
      requestId: 11,
      service: "redis",
      volume: false,
      confirmToken: "tok-11",
      expiresAtMs: 99_999,
    });
    // Late RESET_FAILED for requestId 10 MUST NOT overwrite awaitingConfirm!
    const afterLateFail = reduceServicesDrawer(state, {
      type: "RESET_FAILED",
      requestId: 10,
      error: { errorTag: "NetworkError", message: "late 10" },
    });
    expect(afterLateFail).toEqual(state);

    // Matching requestId while executing transitions to failed
    const executing = reduceServicesDrawer(state, { type: "RESET_EXECUTE", requestId: 12 });
    const wrongExecFail = reduceServicesDrawer(executing, {
      type: "RESET_FAILED",
      requestId: 11,
      error: { errorTag: "NetworkError", message: "stale" },
    });
    expect(wrongExecFail).toEqual(executing);
    const matchedExecFail = reduceServicesDrawer(executing, {
      type: "RESET_FAILED",
      requestId: 12,
      error: { errorTag: "DockerUnavailableError", message: "boom" },
    });
    expect(matchedExecFail.open && matchedExecFail.reset.status).toBe("failed");
  });
});

class FakeWebSocket {
  static readonly instances: FakeWebSocket[] = [];
  closed = false;
  closeCalls = 0;

  constructor(
    readonly url: string,
    readonly protocols: readonly string[],
    private readonly handlers: ServicesWebSocketHandlers,
  ) {
    FakeWebSocket.instances.push(this);
  }

  emitMessage(payload: unknown): void {
    this.handlers.onMessage(JSON.stringify(payload));
  }

  close(): void {
    this.closed = true;
    this.closeCalls += 1;
  }
}

describe("ServicesController: WS cleanup on drawer close and service switch", () => {
  test("closes active WebSocket when switching service logs or closing drawer", async () => {
    FakeWebSocket.instances.length = 0;
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const transport: ServicesTransport = {
      requestJson: async (method, path, body) => {
        calls.push({ method, path, body });
        if (path === "/api/services/status") {
          return {
            ok: true,
            status: 200,
            data: { ok: true, services: [REDIS, POSTGRES] },
            text: "",
          };
        }
        if (path === "/api/services/reset/confirm") {
          return {
            ok: true,
            status: 200,
            data: { ok: true, confirmToken: "one-time-tok", expiresAtMs: 999_999 },
            text: "",
          };
        }
        if (path === "/api/services/reset") {
          return { ok: true, status: 200, data: { ok: true, report: {} }, text: "" };
        }
        return { ok: true, status: 200, data: { ok: true }, text: "" };
      },
      wsProtocols: (protocol) => [protocol, "token.test-tok"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    };

    const controller = new ServicesController(transport);
    await controller.open();
    expect(controller.store.state.current.open).toBe(true);

    // 1. Open logs for redis -> WS #1 created with subprotocol auth (no token in URL!)
    controller.openLogs("redis", 100);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws1 = FakeWebSocket.instances[0]!;
    expect(ws1.url).toBe("ws://127.0.0.1:4310/ws/services/logs?service=redis&tail=100");
    expect(ws1.url).not.toContain("test-tok");
    expect(ws1.protocols).toEqual(["takten-services-logs", "token.test-tok"]);
    ws1.emitMessage({ type: "line", line: "redis ready" });

    // 2. Switch logs to postgres -> WS #1 MUST be closed immediately!
    controller.openLogs("postgres", 100);
    expect(ws1.closed).toBe(true);
    expect(ws1.closeCalls).toBe(1);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1]!;

    // Late message from WS #1 is ignored
    ws1.emitMessage({ type: "line", line: "stale line" });
    ws2.emitMessage({ type: "line", line: "pg ready" });
    const openState = controller.store.state.current;
    expect(openState.open).toBe(true);
    if (openState.logs.status === "streaming") {
      expect(openState.logs.service).toBe("postgres");
      expect(openState.logs.lines).toEqual(["pg ready"]);
    }

    // 3. Two-phase reset flow sends confirmToken from /reset/confirm to /reset
    await controller.requestReset("redis", true);
    const afterConfirm = controller.store.state.current;
    expect(afterConfirm.open && afterConfirm.reset.status === "awaitingConfirm").toBe(true);
    await controller.confirmReset();
    expect(
      calls.some(
        (c) =>
          c.path === "/api/services/reset" &&
          (c.body as { confirmToken: string }).confirmToken === "one-time-tok",
      ),
    ).toBe(true);

    // 4. Close drawer -> WS #2 MUST be closed immediately!
    controller.close();
    expect(ws2.closed).toBe(true);
    expect(ws2.closeCalls).toBe(1);
    expect(controller.store.state.current.open).toBe(false);
    expect(controller.store.state.current.logs).toEqual({ status: "closed" });
    expect(controller.store.state.current.reset).toEqual({ status: "idle" });
  });
});

function findPrimaryButtonOnClick(node: unknown): (() => void) | undefined {
  if (node === null || typeof node !== "object") return undefined;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findPrimaryButtonOnClick(item);
      if (found) return found;
    }
    return undefined;
  }
  const el = node as ReactElement<{
    readonly look?: string;
    readonly onClick?: () => void;
    readonly children?: unknown;
  }>;
  if (el.props?.look === "primary" && typeof el.props.onClick === "function") {
    return el.props.onClick;
  }
  return findPrimaryButtonOnClick(el.props?.children);
}

describe("MutationBanner & ServicesController security/concurrency regressions", () => {
  let drawerTempDir = "";
  let compiledMutationBanner: typeof MutationBannerType;

  beforeAll(async () => {
    drawerTempDir = await mkdtemp(join(tmpdir(), "takten-services-drawer-"));
    const clientDir = import.meta.dir;
    const entry = join(drawerTempDir, "entry.src.ts");
    await Bun.write(
      entry,
      `export { MutationBanner } from ${JSON.stringify(join(clientDir, "ServicesDrawer.tsx"))};\n`,
    );
    const styles = editorStyles();
    const resolveExternal: import("bun").BunPlugin = {
      name: "resolve-drawer-externals",
      setup(build) {
        build.onResolve(
          {
            filter:
              /^(?:effect(?:\/.*)?|@takten\/.*|react(?:-dom)?(?:\/.*)?|@base-ui\/react(?:\/.*)?|@tanstack\/.*|\.\/servicesState)$/,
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
      outdir: drawerTempDir,
      naming: "bundle.mjs",
      target: "bun",
      plugins: [resolveExternal, styles.plugin],
    });
    if (!built.success) {
      throw new Error(built.logs.map((l) => l.message).join("\n"));
    }
    const outFile = built.outputs.find((o) => o.kind === "entry-point")?.path;
    if (!outFile) throw new Error("missing compiled ServicesDrawer entry");
    const mod = (await withBootTestDom(() => import(outFile))) as {
      readonly MutationBanner: typeof MutationBannerType;
    };
    compiledMutationBanner = mod.MutationBanner;
  });

  afterAll(() =>
    drawerTempDir ? rm(drawerTempDir, { recursive: true, force: true }) : Promise.resolve(),
  );

  test("customOptInRequired sends only allowCustomServices without approve:true so approvalRequired still surfaces", async () => {
    const startBodies: Array<Record<string, unknown>> = [];
    const transport: ServicesTransport = {
      requestJson: async (_method, path, body) => {
        if (path === "/api/services/status") {
          return {
            ok: true,
            status: 200,
            data: {
              ok: true,
              services: [
                {
                  name: "custom-api",
                  kind: "custom",
                  status: "missing",
                  image: "evil/custom:1.0",
                  containerName: "takten-123-custom-api",
                  volumePresent: false,
                  ports: {},
                  envKeys: [],
                },
              ],
            },
            text: "",
          };
        }
        if (path === "/api/services/start") {
          const b = (body ?? {}) as Record<string, unknown>;
          startBodies.push(b);
          if (!b.allowCustomServices) {
            return {
              ok: false,
              status: 409,
              data: {
                ok: false,
                errorTag: "CustomServicesDisabledError",
                services: ["custom-api"],
                message: "Custom services disabled",
              },
              text: "",
            };
          }
          if (!b.approve) {
            return {
              ok: false,
              status: 409,
              data: {
                ok: false,
                errorTag: "ServicesApprovalRequiredError",
                message: "Approval required",
                approval: {
                  pinnedImages: { "custom-api": "evil/custom:1.0" },
                  volumes: ["takten-123-custom-api"],
                  initSqlPaths: ["sql/init.sql"],
                  hasCustomServices: true,
                },
              },
              text: "",
            };
          }
          return { ok: true, status: 200, data: { ok: true, report: {} }, text: "" };
        }
        return { ok: true, status: 200, data: { ok: true }, text: "" };
      },
      wsProtocols: (p) => [p, "token.test"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    };

    const controller = new ServicesController(transport);
    await controller.open();

    // 1. Initial start triggers CustomServicesDisabledError
    await controller.startService("custom-api");
    const optInState = controller.store.state.current;
    expect(optInState.open).toBe(true);
    expect(optInState.mutation.status).toBe("customOptInRequired");

    // 2. Clicking primary CTA on customOptInRequired banner MUST NOT send approve:true
    const optInBanner = compiledMutationBanner({ mutation: optInState.mutation, controller });
    const onOptInClick = findPrimaryButtonOnClick(optInBanner);
    expect(onOptInClick).toBeDefined();
    onOptInClick!();
    await Bun.sleep(10);

    expect(startBodies[1]).toEqual({ service: "custom-api", allowCustomServices: true });

    // 3. Server responds with 409 ServicesApprovalRequiredError -> banner transitions to approvalRequired
    const approvalState = controller.store.state.current;
    expect(approvalState.open).toBe(true);
    expect(approvalState.mutation).toEqual({
      status: "approvalRequired",
      service: "custom-api",
      pinnedImages: { "custom-api": "evil/custom:1.0" },
      volumes: ["takten-123-custom-api"],
      initSqlPaths: ["sql/init.sql"],
      hasCustomServices: true,
    });

    // 4. Only explicit click on approvalRequired banner sends approve:true + allowCustomServices:true
    const approvalBanner = compiledMutationBanner({
      mutation: approvalState.mutation,
      controller,
    });
    const onApproveClick = findPrimaryButtonOnClick(approvalBanner);
    expect(onApproveClick).toBeDefined();
    onApproveClick!();
    await Bun.sleep(10);

    expect(startBodies[2]).toEqual({
      service: "custom-api",
      approve: true,
      allowCustomServices: true,
    });
  });

  test("does not trigger orphan GET /api/services/status after drawer close or superseded request during start, stop, or confirmReset", async () => {
    const deferreds: Array<() => void> = [];
    let statusCalls = 0;
    const transport: ServicesTransport = {
      requestJson: (method, path) => {
        if (path === "/api/services/status") {
          statusCalls += 1;
          return Promise.resolve({
            ok: true,
            status: 200,
            data: { ok: true, services: [REDIS, POSTGRES] },
            text: "",
          });
        }
        if (path === "/api/services/reset/confirm") {
          return Promise.resolve({
            ok: true,
            status: 200,
            data: { ok: true, confirmToken: "tok-reset", expiresAtMs: 999_999 },
            text: "",
          });
        }
        if (
          method === "POST" &&
          (path === "/api/services/start" ||
            path === "/api/services/stop" ||
            path === "/api/services/reset")
        ) {
          return new Promise((resolve) => {
            deferreds.push(() =>
              resolve({ ok: true, status: 200, data: { ok: true, report: {} }, text: "" }),
            );
          });
        }
        return Promise.resolve({ ok: true, status: 200, data: { ok: true }, text: "" });
      },
      wsProtocols: (p) => [p, "token.test"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    };

    const controller = new ServicesController(transport);

    // 1. startService in flight -> close() -> resolves -> ZERO orphan refresh
    await controller.open();
    expect(statusCalls).toBe(1);
    const pStart = controller.startService("redis");
    controller.close();
    deferreds.shift()!();
    await pStart;
    expect(statusCalls).toBe(1);

    // 2. stopService in flight -> close() -> resolves -> ZERO orphan refresh
    await controller.open();
    expect(statusCalls).toBe(2);
    const pStop = controller.stopService("redis");
    controller.close();
    deferreds.shift()!();
    await pStop;
    expect(statusCalls).toBe(2);

    // 3. confirmReset in flight -> close() -> resolves -> ZERO orphan refresh
    await controller.open();
    expect(statusCalls).toBe(3);
    await controller.requestReset("redis", true);
    const pReset = controller.confirmReset();
    controller.close();
    deferreds.shift()!();
    await pReset;
    expect(statusCalls).toBe(3);

    // 4. Superseded startService while open -> stale completion does not refresh; latest does
    await controller.open();
    expect(statusCalls).toBe(4);
    const pFirst = controller.startService("redis");
    const pSecond = controller.stopService("postgres");
    deferreds.shift()!(); // resolve pFirst (superseded)
    await pFirst;
    expect(statusCalls).toBe(4);
    deferreds.shift()!(); // resolve pSecond (current)
    await pSecond;
    expect(statusCalls).toBe(5);
  });

  test("batch mutex blocks competing mutations, preserves closed-drawer failures/approvals across reopen, and reconciles partial stopAll failure", async () => {
    const requests: Array<{ readonly path: string; readonly body: unknown }> = [];
    const deferreds: Array<(res: ServiceJsonResponse) => void> = [];
    let statusCalls = 0;
    let currentServices: readonly ServiceStatusItem[] = [
      { ...REDIS, status: "running", ports: { redis: 6379 } },
      { ...POSTGRES, status: "running", ports: { postgres: 5432 } },
    ];
    let nextResponse: (() => Promise<ServiceJsonResponse>) | null = null;

    const controller = new ServicesController({
      requestJson: async (_method, path, body) => {
        if (path === "/api/services/status") {
          statusCalls += 1;
          return { ok: true, status: 200, data: { ok: true, services: currentServices }, text: "" };
        }
        requests.push({ path, body });
        if (nextResponse) {
          const fn = nextResponse;
          nextResponse = null;
          return fn();
        }
        return new Promise<ServiceJsonResponse>((resolve) => {
          deferreds.push(resolve);
        });
      },
      wsProtocols: (p) => [p, "token.test"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => new FakeWebSocket(url, protocols, handlers),
    });

    await controller.open();
    expect(statusCalls).toBe(1);

    // Active stopAll blocks single-service, reset, and batch calls while open or closed.
    const stopAllPromise = controller.stopAll();
    expect(requests).toEqual([{ path: "/api/services/stop", body: {} }]);
    controller.close();
    expect(controller.store.state.current.open).toBe(false);
    expect(await controller.startService("postgres")).toBe("busy");
    expect(await controller.stopService("redis")).toBe("busy");
    await controller.requestReset("redis", true);
    expect(await controller.startAll()).toBe("busy");
    expect(requests).toHaveLength(1);

    // Batch failure settled while closed skips orphan refresh and persists into reopen until dismissed.
    deferreds.shift()!({
      ok: false,
      status: 500,
      data: { ok: false, errorTag: "StopFailed", message: "batch stop crashed" },
      text: "",
    });
    expect(await stopAllPromise).toBe("dispatched");
    expect(statusCalls).toBe(1);
    await controller.open();
    expect(statusCalls).toBe(2);
    expect(controller.store.state.current.mutation).toEqual({
      status: "failed",
      action: "stop",
      service: ALL_SERVICES_TARGET,
      scope: "all",
      error: { errorTag: "StopFailed", message: "batch stop crashed" },
    });
    controller.dismissMutation();
    expect(controller.store.state.current.mutation).toEqual({ status: "idle" });

    // Approval required settled while closed persists on reopen.
    const startAllApproval = controller.startAll();
    controller.close();
    deferreds.shift()!({
      ok: false,
      status: 409,
      data: {
        errorTag: "ServicesApprovalRequiredError",
        approval: {
          pinnedImages: { redis: "redis:7.4" },
          volumes: ["takten-redis"],
          initSqlPaths: [],
          hasCustomServices: false,
        },
      },
      text: "",
    });
    await startAllApproval;
    await controller.open();
    expect(controller.store.state.current.mutation.status).toBe("approvalRequired");
    controller.dismissMutation();

    // Partial stopAll failure refreshes open rows so already-stopped services reconcile.
    nextResponse = async () => {
      currentServices = [{ ...REDIS, status: "stopped", ports: {} }, currentServices[1]!];
      return {
        ok: false,
        status: 500,
        data: { ok: false, errorTag: "StopFailed", message: "postgres failed to stop" },
        text: "",
      };
    };
    expect(await controller.stopAll()).toBe("dispatched");
    expect(statusCalls).toBe(4);
    expect(controller.store.state.current.snapshot).toMatchObject({
      status: "ready",
      services: [
        expect.objectContaining({ name: "redis", status: "stopped" }),
        expect.objectContaining({ name: "postgres", status: "running" }),
      ],
    });
    expect(controller.store.state.current.mutation.status).toBe("failed");
  });

  test("clearLogs preserves repeated lines across the 500-line cap without dropping duplicates", async () => {
    let socket: FakeWebSocket | null = null;
    const transport: ServicesTransport = {
      requestJson: async () => ({
        ok: true,
        status: 200,
        data: { ok: true, services: [REDIS] },
        text: "",
      }),
      wsProtocols: (p) => [p, "token.test"],
      baseHref: () => "http://127.0.0.1:4310/",
      connectWebSocket: (url, protocols, handlers) => {
        socket = new FakeWebSocket(url, protocols, handlers);
        return socket;
      },
    };

    const controller = new ServicesController(transport);
    await controller.open();
    controller.openLogs("redis");

    for (let i = 0; i < MAX_CLIENT_LOG_LINES; i++) {
      socket!.emitMessage({ type: "line", line: "heartbeat" });
    }
    const beforeClear = controller.store.state.current;
    expect(beforeClear.open && beforeClear.logs.status === "streaming").toBe(true);
    if (beforeClear.logs.status === "streaming") {
      expect(beforeClear.logs.lines).toHaveLength(MAX_CLIENT_LOG_LINES);
    }

    controller.clearLogs();
    socket!.emitMessage({ type: "line", line: "heartbeat" });
    socket!.emitMessage({ type: "line", line: "new B" });
    const afterBurst = controller.store.state.current;
    if (afterBurst.logs.status === "streaming") {
      expect(afterBurst.logs.lines).toEqual(["heartbeat", "new B"]);
    }

    for (let i = 0; i < MAX_CLIENT_LOG_LINES; i++) {
      socket!.emitMessage({ type: "line", line: `burst-${i}` });
    }
    const afterCap = controller.store.state.current;
    if (afterCap.logs.status === "streaming") {
      expect(afterCap.logs.lines).toHaveLength(MAX_CLIENT_LOG_LINES);
      expect(afterCap.logs.truncated).toBe(true);
      expect(afterCap.logs.lines[0]).toBe("burst-0");
      expect(afterCap.logs.lines.at(-1)).toBe(`burst-${MAX_CLIENT_LOG_LINES - 1}`);
    }
  });
});
