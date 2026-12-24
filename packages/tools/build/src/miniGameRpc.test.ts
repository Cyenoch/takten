import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, mkdir, rm, symlink } from "node:fs/promises";
import { SourceMap } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createHostEffect, ENGINE_ROOT, type Target } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import {
  BuildServiceKey,
  buildTools,
  bundleCode,
  findDirectClientRpcReferences,
  gameEntry,
  serverLeakCheck,
  stripUtf8Prelude,
  UTF8_PRELUDE_START,
} from "./index";
import { toolsEffect } from "./engineResolver";
import { packageMiniGame } from "./miniGame";
import type { BuildOutput } from "./build";

setDefaultTimeout(60_000);

let temp = "";
const scopes: Scope.Closeable[] = [];

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-minigame-rpc-test-"));
});

afterAll(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
  if (temp) {
    await rm(temp, { recursive: true, force: true });
  }
});

const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
export const registry = new ComponentRegistry();
`;

async function createTestProject(
  name: string,
  files: Readonly<Record<string, string>>,
  extraConfig: Record<string, unknown> = {},
) {
  const root = join(temp, name);
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name, ...extraConfig }, null, 2));
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(join(root, "src/authoring.ts"), AUTHORING);
  for (const [rel, content] of Object.entries(files)) {
    await Bun.write(join(root, rel), content);
  }
  const scope = Scope.makeUnsafe();
  scopes.push(scope);
  const loaded = await Effect.runPromise(
    Effect.gen(function* () {
      const host = yield* createHostEffect();
      yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
      const project = yield* host.project.open(root);
      const build = yield* host.service(BuildServiceKey);
      return { host, project, build };
    }).pipe(Scope.provide(scope)),
  );
  return {
    root: loaded.project.root,
    project: loaded.project,
    build: {
      stage: (target: Target, dir: string) => Effect.runPromise(loaded.build.stage(target, dir)),
      run: (target: Target, out?: string) => Effect.runPromise(loaded.build.run(target, out)),
      generate: () => Effect.runPromise(loaded.build.generate()),
    },
  };
}

const CLIENT_RPC_MAIN = `import { createApp } from "@takten/core";
import {
  createManagedRpcClient,
  createSingleFlightTokenManager,
  layerSplitTokenAuthClientMiddleware,
} from "@takten/api-client/rpc";
import { Platform } from "@takten/platform";
import { Context, Deferred, Effect, Exit, Layer, Schedule, Schema, Stream } from "effect";
import { Rpc, RpcGroup, RpcMiddleware, RpcSchema } from "effect/rpc";

export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {
  reason: Schema.Literals(["missing", "malformed", "expired", "revoked"]),
}) {}

export class DomainError extends Schema.TaggedError<DomainError>()("DomainError", {
  code: Schema.String,
}) {}

export class CurrentPlayer extends Context.Service<CurrentPlayer, string>()("@test/CurrentPlayer") {}

export class AuthRpc extends RpcMiddleware.Service<AuthRpc, { provides: CurrentPlayer }>()(
  "@test/AuthRpc",
  { error: Unauthorized, requiredForClient: true },
) {}

const EchoRpc = Rpc.make("Echo", {
  payload: { message: Schema.String },
  success: Schema.Struct({ echoed: Schema.String, player: Schema.String }),
  error: DomainError,
}).middleware(AuthRpc);

const TickStreamRpc = Rpc.make("TickStream", {
  payload: { count: Schema.Int },
  success: RpcSchema.Stream(Schema.Int, Schema.Never),
}).middleware(AuthRpc);

export const TestRpcs = RpcGroup.make(EchoRpc, TickStreamRpc);

export const inputs = [];

export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    (globalThis as Record<string, unknown>).__taktenRunRpcMatrix = async (opts: {
      readonly format: "json" | "binary";
      readonly control: {
        readonly setFailConnects: (n: number) => void;
        readonly dropActiveSockets: () => void;
        readonly setExpiredTokens: (tokens: readonly string[]) => void;
        readonly getCounts: () => { readonly wsConnects: number; readonly httpRequests: number };
      };
    }) => {
      const protocolName = opts.format === "binary" ? "takten-rpc.v1.bin" : "takten-rpc.v1.json";
      let tokens = {
        accessToken: "valid-tok-0",
        refreshToken: "refresh-tok-1",
        accessExpiresAtMs: Date.now() + 60_000,
      };
      opts.control.setExpiredTokens([]);
      let refreshCount = 0;
      let degradedCallbackCount = 0;
      const manager = createSingleFlightTokenManager<Unauthorized>({
        getTokens: Effect.sync(() => tokens),
        setTokens: (next) =>
          Effect.sync(() => {
            tokens = next;
          }),
        refreshSession: (rt) =>
          Effect.sync(() => {
            refreshCount += 1;
            return {
              accessToken: \`fresh-tok-\${refreshCount}-from-\${rt}\`,
              refreshToken: \`refresh-tok-\${refreshCount + 1}\`,
              accessExpiresAtMs: Date.now() + 60_000,
            };
          }),
      });
      const authLayer = layerSplitTokenAuthClientMiddleware(AuthRpc, manager);
      const result = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const degraded = yield* Deferred.make<void>();
            const handle = yield* createManagedRpcClient(TestRpcs, {
              wsUrl: "wss://mock.takten.local/rpc",
              httpUrl: "https://mock.takten.local/rpc",
              maxConsecutiveOpenFailures: 2,
              tokenManager: manager,
              onDegradeToHttp: (count) => {
                degradedCallbackCount = count;
                if (count >= 2) {
                  Deferred.doneUnsafe(degraded, Exit.void);
                }
              },
              wsOptions: {
                format: opts.format,
                protocols: [protocolName],
                expectedProtocol: protocolName,
                openTimeout: 500,
                pingInterval: "60 seconds",
                pingTimeout: "60 seconds",
                retryTransientErrors: true,
                retryPolicy: Schedule.spaced("10 millis"),
              },
            }).pipe(Effect.provide(Context.merge(Context.make(Platform, platform), yield* Layer.build(authLayer))));

            // 1. Initial unary call succeeds, then server marks access token expired -> reactive RefreshSession -> retry succeeds with 4-byte emoji
            const initialUnary = yield* handle.client.Echo({ message: "init" });
            opts.control.setExpiredTokens(["valid-tok-0"]);
            const unary = yield* handle.client.Echo({ message: "破壳:\u{1F95A}" });
            const modeAfterUnary = handle.getMode();

            // 2. Typed DomainError round-trip
            const typedErrExit = yield* Effect.exit(
              handle.client.Echo({ message: "__trigger_domain_error__" }),
            );
            const typedErrTag =
              Exit.isFailure(typedErrExit) && typedErrExit.cause.reasons[0]?._tag === "Fail"
                ? (typedErrExit.cause.reasons[0].error as { readonly _tag?: string; readonly code?: string })
                : undefined;

            // 3. Stream push
            const ticks = yield* Stream.runCollect(handle.client.TickStream({ count: 3 }));

            // 4. Disconnect and reconnect
            opts.control.dropActiveSockets();
            yield* Effect.sleep("50 millis");
            const afterReconnect = yield* handle.client.Echo({ message: "reconnected-\u{1F95A}" });
            const countsAfterReconnect = opts.control.getCounts();

            // 5. Real consecutive WS handshake failures trigger automatic HTTP unary fallback via wx/tt.request (no manual degradeToHttpNow)
            opts.control.setFailConnects(10);
            opts.control.dropActiveSockets();
            yield* Deferred.await(degraded).pipe(Effect.timeout("1 second"));
            const httpUnary = yield* handle.client.Echo({ message: "http-fallback-\u{1F95A}" });
            const modeAfterDegrade = handle.getMode();
            const httpStreamExit = yield* Effect.exit(
              Stream.runCollect(handle.client.TickStream({ count: 2 })),
            );
            const finalCounts = opts.control.getCounts();

            return {
              initialUnary,
              unary,
              modeAfterUnary,
              refreshCount,
              typedErrTag,
              ticks: Array.from(ticks),
              afterReconnect,
              wsConnectsAtReconnect: countsAfterReconnect.wsConnects,
              degradedCallbackCount,
              modeAfterDegrade,
              httpUnary,
              httpRequestsAfterFallback: finalCounts.httpRequests,
              httpStreamFailed: Exit.isFailure(httpStreamExit),
            };
          }).pipe(Effect.provideService(Platform, platform)),
        ),
      );
      return result;
    };
    return createApp(options);
  });
`;

function createSandboxRunnerSource(effectDir: string): string {
  return `
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const DOM_GLOBALS = [
  "fetch",
  "URL",
  "URLSearchParams",
  "FormData",
  "ReadableStream",
  "WritableStream",
  "TransformStream",
  "Request",
  "Response",
  "Headers",
  "WebSocket",
  "EventSource",
  "Blob",
  "File",
] as const;

const WIPED_GLOBALS = [...DOM_GLOBALS, "AbortController", "TextEncoder", "TextDecoder"] as const;

for (const key of WIPED_GLOBALS) {
  Object.defineProperty(globalThis, key, {
    value: undefined,
    writable: true,
    configurable: true,
  });
}

const beforeGlobals = Object.fromEntries(WIPED_GLOBALS.map((k) => [k, typeof (globalThis as Record<string, unknown>)[k]]));

const [gameJsPath, hostKey, format] = process.argv.slice(2);
if (!gameJsPath || !hostKey || !format) {
  throw new Error("usage: runner <gameJsPath> <wx|tt> <json|binary>");
}

let failConnectsRemaining = 0;
let wsConnectCount = 0;
let httpRequestCount = 0;
let expiredTokens = new Set<string>();
const activeSockets = new Set<{ close: (code?: number, reason?: string) => void }>();

let serverHandlersPromise: Promise<{
  readonly handleSocketConnect: (opts: { url: string; protocols?: string[]; fail?: (err: { errMsg: string }) => void }) => any;
  readonly handleHttpRequest: (opts: any) => any;
}> | undefined;

const noop = () => {};
const canvas = {
  width: 300,
  height: 150,
  getContext: () => new Proxy({}, { get: () => noop }),
};
const view = { windowWidth: 800, windowHeight: 400, pixelRatio: 2 };
const hostApi = new Proxy(
  {
    env: { USER_DATA_PATH: hostKey === "wx" ? "wxfile://usr" : "ttfile://user" },
    getPerformance: () => performance,
    getWindowInfo: () => view,
    getSystemInfoSync: () => view,
    getMenuButtonBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    getMenuButtonLayout: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }),
    getAppBaseInfo: () => ({ language: "zh_CN" }),
    createCanvas: () => canvas,
    loadSubpackage({ name, success }) {
      (0, eval)(readFileSync(join(dirname(gameJsPath), "subpackages", name, "game.js"), "utf8"));
      success();
    },
    showLoading: noop,
    hideLoading: noop,
    showModal: noop,
    connectSocket: (opts: any) => serverHandlersPromise!.then(() => undefined) && syncSocketConnect(opts),
    request: (opts: any) => syncHttpRequest(opts),
  },
  {
    get(target, prop) {
      if (prop in target) return Reflect.get(target, prop);
      return noop;
    },
  },
);

let syncSocketConnect: (opts: any) => any = () => {
  throw new Error("server bridge not initialized");
};
let syncHttpRequest: (opts: any) => any = () => {
  throw new Error("server bridge not initialized");
};

(globalThis as Record<string, unknown>)[hostKey] = hostApi;
Object.assign(globalThis, {
  requestAnimationFrame: (cb: (ts: number) => void) => Number(setTimeout(() => cb(performance.now()), 1)),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

// Evaluate the real built mini-game bundle while TextEncoder/TextDecoder/AbortController and 14 DOM globals are all undefined.
const gameCode = readFileSync(gameJsPath, "utf8");
(0, eval)(gameCode);

// Verify UTF-8 Prelude installed standard codecs with fatal:true, stream:true, and 4-byte Emoji round-trip.
const enc = new TextEncoder();
const decFatal = new TextDecoder("utf-8", { fatal: true });
let fatalThrewTypeError = false;
try {
  decFatal.decode(new Uint8Array([0xff]));
} catch (err) {
  fatalThrewTypeError = err instanceof TypeError;
}
const emojiBytes = enc.encode("Takten:\u{1F95A}:ok");
const streamDec = new TextDecoder("utf-8", { fatal: true });
let streamed = "";
for (let i = 0; i < emojiBytes.length; i += 1) {
  streamed += streamDec.decode(emojiBytes.subarray(i, i + 1), { stream: true });
}
streamed += streamDec.decode();

// Load Effect RPC server dynamically AFTER game.js executed to verify Prelude alone protected module eval.
const { Context, Deferred, Effect, Exit, Layer, Queue, Schema, Scope, Stream } = await import(${JSON.stringify(join(effectDir, "dist/index.js"))});
const { Rpc, RpcGroup, RpcMiddleware, RpcSchema, RpcSerialization, RpcServer } = await import(${JSON.stringify(join(effectDir, "dist/rpc/index.js"))});

class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {
  reason: Schema.Literals(["missing", "malformed", "expired", "revoked"]),
}) {}
class DomainError extends Schema.TaggedError<DomainError>()("DomainError", {
  code: Schema.String,
}) {}
class CurrentPlayer extends Context.Service<CurrentPlayer, string>()("@test/CurrentPlayer") {}
class AuthRpc extends RpcMiddleware.Service<AuthRpc, { provides: CurrentPlayer }>()(
  "@test/AuthRpc",
  { error: Unauthorized, requiredForClient: true },
) {}

const EchoRpc = Rpc.make("Echo", {
  payload: { message: Schema.String },
  success: Schema.Struct({ echoed: Schema.String, player: Schema.String }),
  error: DomainError,
}).middleware(AuthRpc);
const TickStreamRpc = Rpc.make("TickStream", {
  payload: { count: Schema.Int },
  success: RpcSchema.Stream(Schema.Int, Schema.Never),
}).middleware(AuthRpc);
const TestRpcs = RpcGroup.make(EchoRpc, TickStreamRpc);

const handlersLayer = TestRpcs.toLayer(
  TestRpcs.of({
    Echo: ({ message }) =>
      Effect.gen(function* () {
        if (message === "__trigger_domain_error__") {
          return yield* Effect.fail(new DomainError({ code: "ERR_TEST" }));
        }
        const player = yield* CurrentPlayer;
        return { echoed: message, player };
      }),
    TickStream: ({ count }) =>
      Stream.unwrap(
        Effect.gen(function* () {
          yield* CurrentPlayer;
          return Stream.range(1, count);
        }),
      ),
  }),
).pipe(
  Layer.provideMerge(
    Layer.succeed(AuthRpc, (effect, { headers }) =>
      Effect.gen(function* () {
        const auth = headers["authorization"];
        if (!auth || !auth.startsWith("Bearer ")) {
          return yield* Effect.fail(new Unauthorized({ reason: "missing" }));
        }
        const tok = auth.slice("Bearer ".length);
        if (expiredTokens.has(tok)) {
          return yield* Effect.fail(new Unauthorized({ reason: "expired" }));
        }
        return yield* Effect.provideService(effect, CurrentPlayer, "player-1");
      }),
    ),
  ),
);

const serLayer =
  format === "binary"
    ? RpcSerialization.layerSchemaBinary({ maxFrameSize: 1_048_576 })
    : RpcSerialization.layerJson;

syncSocketConnect = (opts) => {
  let onOpenCb: ((res: any) => void) | undefined;
  let onMessageCb: ((res: any) => void) | undefined;
  let onCloseCb: ((res: any) => void) | undefined;
  let onErrorCb: ((err: any) => void) | undefined;
  let closed = false;
  let inboundQueue: any;
  let connScope: any;

  const task = {
    onOpen: (cb: any) => { onOpenCb = cb; },
    onMessage: (cb: any) => { onMessageCb = cb; },
    onClose: (cb: any) => { onCloseCb = cb; },
    onError: (cb: any) => { onErrorCb = cb; },
    send: ({ data, fail }: any) => {
      if (closed) {
        fail?.({ errMsg: "closed" });
        return;
      }
      if (inboundQueue) {
        Queue.offerUnsafe(
          inboundQueue,
          typeof data === "string"
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        );
      }
    },
    close: ({ code = 1000, reason = "" }: any = {}) => {
      if (closed) return;
      closed = true;
      activeSockets.delete(task);
      if (connScope) void Effect.runPromise(Scope.close(connScope, { _tag: "Success", value: undefined } as any));
      queueMicrotask(() => onCloseCb?.({ code, reason }));
    },
  };

  if (failConnectsRemaining > 0) {
    failConnectsRemaining -= 1;
    queueMicrotask(() => {
      closed = true;
      onErrorCb?.({ errMsg: "connect fail" });
      onCloseCb?.({ code: 1006, reason: "connect fail" });
    });
    return task;
  }

  wsConnectCount += 1;
  activeSockets.add(task);
  const proto = opts.protocols?.[0] ?? (format === "binary" ? "takten-rpc.v1.bin" : "takten-rpc.v1.json");

  void Effect.runPromise(
    Effect.gen(function* () {
      connScope = Scope.makeUnsafe();
      const serverProto = yield* Scope.provide(
        Effect.gen(function* () {
          const serialization = yield* RpcSerialization.RpcSerialization;
          const parser = serialization.makeUnsafe();
          inboundQueue = yield* Queue.unbounded<any>();
          return yield* RpcServer.Protocol.make(
            Effect.fnUntraced(function* (writeRequest) {
              yield* Effect.gen(function* () {
                while (true) {
                  const raw = yield* Queue.take(inboundQueue);
                  const msgs = parser.decode(raw) as ReadonlyArray<any>;
                  for (const msg of msgs) {
                    if (msg._tag === "Ping") {
                      const pong = parser.encode({ _tag: "Pong" });
                      if (pong !== undefined && !closed) {
                        onMessageCb?.({
                          data: typeof pong === "string" ? pong : pong.slice().buffer,
                        });
                      }
                      continue;
                    }
                    yield* writeRequest(1, msg);
                  }
                }
              }).pipe(Effect.forkScoped);
              return {
                disconnects: yield* Queue.unbounded<number>(),
                send: (_clientId, response) =>
                  Effect.sync(() => {
                    if (closed) return;
                    const out = parser.encode(response);
                    if (out !== undefined) {
                      onMessageCb?.({
                        data: typeof out === "string" ? out : out.slice().buffer,
                      });
                    }
                  }),
                end: () => Effect.void,
                clientIds: Effect.succeed(new Set([1])),
                initialMessage: Effect.succeedNone,
                supportsAck: true,
                supportsTransferables: false,
                supportsSpanPropagation: true,
                supportsNotifications: true,
                codecFor: serialization.codecFor,
              };
            }),
          );
        }).pipe(Effect.provide(serLayer)),
        connScope,
      );
      yield* RpcServer.make(TestRpcs).pipe(
        Effect.provide(Layer.merge(handlersLayer, Layer.succeed(RpcServer.Protocol, serverProto))),
        Effect.forkIn(connScope, { startImmediately: true }),
      );
      queueMicrotask(() => {
        if (!closed) onOpenCb?.({ header: { "Sec-WebSocket-Protocol": proto } });
      });
    }),
  ).catch((err) => {
    console.error("SYNC_SOCK_ERR:", err);
    onErrorCb?.({ errMsg: String(err) });
  });

  return task;
};

syncHttpRequest = (opts) => {
  httpRequestCount += 1;
  void Effect.runPromise(
    Effect.gen(function* () {
      const scope = Scope.makeUnsafe();
      try {
        const serialization = RpcSerialization.json;
        const parser = serialization.makeUnsafe();
        const responses: any[] = [];
        const exitReceived = yield* Deferred.make<void>();
        const reqs = parser.decode(opts.data) as ReadonlyArray<any>;
        const serverProto = yield* Scope.provide(
          RpcServer.Protocol.make(
            Effect.fnUntraced(function* (writeRequest) {
              for (const req of reqs) yield* writeRequest(1, req);
              return {
                disconnects: yield* Queue.unbounded<number>(),
                send: (_id, res) =>
                  Effect.sync(() => {
                    responses.push(res);
                    if (res._tag === "Exit") {
                      Deferred.doneUnsafe(exitReceived, Exit.void);
                    }
                  }),
                end: () => Effect.void,
                clientIds: Effect.succeed(new Set([1])),
                initialMessage: Effect.succeedNone,
                supportsAck: false,
                supportsTransferables: false,
                supportsSpanPropagation: true,
                supportsNotifications: false,
                codecFor: serialization.codecFor,
              };
            }),
          ),
          scope,
        );
        yield* RpcServer.make(TestRpcs).pipe(
          Effect.provide(Layer.merge(handlersLayer, Layer.succeed(RpcServer.Protocol, serverProto))),
          Effect.forkIn(scope, { startImmediately: true }),
        );
        yield* Deferred.await(exitReceived);
        const encoded = parser.encode(responses);
        opts.success?.({ statusCode: 200, data: encoded, header: {} });
      } finally {
        yield* Scope.close(scope, { _tag: "Success", value: undefined } as any);
      }
    }),
  );
  return { abort: noop };
};

serverHandlersPromise = Promise.resolve({
  handleSocketConnect: syncSocketConnect,
  handleHttpRequest: syncHttpRequest,
});

const runMatrix = (globalThis as Record<string, unknown>).__taktenRunRpcMatrix as (opts: any) => Promise<any>;
let matrixResult: any;
try {
  matrixResult = await runMatrix({
    format,
    control: {
      setFailConnects: (n: number) => { failConnectsRemaining = n; },
      dropActiveSockets: () => {
        for (const s of [...activeSockets]) s.close({ code: 1006, reason: "dropped" });
      },
      setExpiredTokens: (list: readonly string[]) => { expiredTokens = new Set(list); },
      getCounts: () => ({ wsConnects: wsConnectCount, httpRequests: httpRequestCount }),
    },
  });
} catch (err: any) {
  console.error("MATRIX_ERR:", err?.message ?? String(err), JSON.stringify(err));
  process.exit(2);
}

const afterDomGlobals = Object.fromEntries(DOM_GLOBALS.map((k) => [k, typeof (globalThis as Record<string, unknown>)[k]]));

console.log(JSON.stringify({
  beforeGlobals,
  afterDomGlobals,
  codecChecks: {
    fatalThrewTypeError,
    streamed,
    roundTripMatch: streamed === "Takten:\u{1F95A}:ok",
  },
  matrixResult,
}));
process.exit(0);
`;
}

describe("mini-game UTF-8 prelude & RPC sandbox", () => {
  test("injects zero-DOM UTF-8 prelude before Socket/RpcSerialization and passes full json/binary RPC matrix in 15-DOM-global + no-codec subprocess sandbox", async () => {
    const ctx = await createTestProject("minigame-rpc-matrix", {
      "src/main.ts": CLIENT_RPC_MAIN,
    });
    const effectDir = realpathSync(
      dirname(Bun.resolveSync("effect/package.json", import.meta.dir)),
    );
    const runnerPath = join(temp, "sandbox-runner.ts");
    await Bun.write(runnerPath, createSandboxRunnerSource(effectDir));

    for (const [target, hostKey] of [
      ["wechat", "wx"],
      ["douyin", "tt"],
    ] as const) {
      const staged = await ctx.build.stage(target, join(temp, `stage-${target}`));
      expect(
        staged.problems.filter((p) => p.code === "server-leak" || p.code === "client-rpc-gate"),
      ).toEqual([]);

      const gameJsPath = join(staged.dir, "game.js");
      const gameJs = await Bun.file(gameJsPath).text();
      expect(gameJs.startsWith(`${UTF8_PRELUDE_START}\n`)).toBe(true);

      for (const format of ["json", "binary"] as const) {
        const proc = Bun.spawn(["bun", runnerPath, gameJsPath, hostKey, format], {
          cwd: process.cwd(),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        const parsed = JSON.parse(stdout.trim());

        for (const value of Object.values(parsed.beforeGlobals)) {
          expect(value).toBe("undefined");
        }
        for (const value of Object.values(parsed.afterDomGlobals)) {
          expect(value).toBe("undefined");
        }
        expect(parsed.codecChecks).toEqual({
          fatalThrewTypeError: true,
          streamed: "Takten:\u{1F95A}:ok",
          roundTripMatch: true,
        });
        expect(parsed.matrixResult).toEqual({
          initialUnary: { echoed: "init", player: "player-1" },
          unary: { echoed: "破壳:\u{1F95A}", player: "player-1" },
          modeAfterUnary: "ws",
          refreshCount: 1,
          typedErrTag: { _tag: "DomainError", code: "ERR_TEST" },
          ticks: [1, 2, 3],
          afterReconnect: { echoed: "reconnected-\u{1F95A}", player: "player-1" },
          wsConnectsAtReconnect: 2,
          degradedCallbackCount: 2,
          modeAfterDegrade: "http_fallback",
          httpUnary: { echoed: "http-fallback-\u{1F95A}", player: "player-1" },
          httpRequestsAfterFallback: 1,
          httpStreamFailed: true,
        });
      }
    }
  });

  test("negative control: prelude-stripped bundle throws TypeError at module top-level without TextEncoder, and direct RpcClient.layerProtocolHttp / Socket.makeWebSocket fail in sandbox", async () => {
    const ctx = await createTestProject("minigame-negative-controls", {
      "src/main.ts": `import { createManagedRpcClient } from "@takten/api-client/rpc";
export const keep = createManagedRpcClient;
`,
    });

    // Build a control bundle from the same RPC module WITHOUT mini-game Prelude (`MINI_GAME_GLOBALS` / `utf8Prelude`).
    const noPreludeRes = await Bun.build({
      entrypoints: [join(ctx.root, "src/no-prelude.ts")],
      files: {
        [join(ctx.root, "src/no-prelude.ts")]: `import { RpcSerialization } from "effect/rpc";
import { Socket } from "effect/socket";
export const keep = [RpcSerialization.layerSchemaBinary, Socket.make];
`,
      },
      target: "browser",
      format: "iife",
      minify: true,
      plugins: [toolsEffect()],
      define: { "process.env.NODE_ENV": '"production"' },
    });
    expect(noPreludeRes.success).toBe(true);
    const noPreludeCode = await noPreludeRes.outputs[0]!.text();
    const noPreludePath = join(temp, "no-prelude.js");
    await Bun.write(noPreludePath, noPreludeCode);

    // Also verify `stripUtf8Prelude` cleanly removes the injected prelude banner from built `game.js`.
    const stagedWechat = await ctx.build.stage("wechat", join(temp, "neg-wechat"));
    const builtGameJs = await Bun.file(join(stagedWechat.dir, "game.js")).text();
    expect(builtGameJs.startsWith(`${UTF8_PRELUDE_START}\n`)).toBe(true);
    expect(stripUtf8Prelude(builtGameJs).startsWith(`${UTF8_PRELUDE_START}\n`)).toBe(false);

    // Control bundle calling `RpcClient.layerProtocolHttp` directly (bypassing static gate).
    const directHttpRes = await Bun.build({
      entrypoints: [join(ctx.root, "src/direct-http.ts")],
      files: {
        [join(ctx.root, "src/direct-http.ts")]: `import { Effect, Layer, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { Rpc, RpcClient, RpcGroup, RpcSerialization } from "effect/rpc";
const Ping = Rpc.make("Ping", { payload: {}, success: Schema.String });
const Group = RpcGroup.make(Ping);
(globalThis as any).__runDirectHttp = () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(Group);
        return yield* client.Ping({});
      }).pipe(
        Effect.provide(
          RpcClient.layerProtocolHttp({ url: "https://mock.takten.local/rpc" }).pipe(
            Layer.provide(FetchHttpClient.layer),
            Layer.provide(RpcSerialization.layerJson),
          ),
        ),
      ),
    ),
  );
`,
      },
      target: "browser",
      format: "iife",
      minify: true,
      plugins: [toolsEffect()],
      define: { "process.env.NODE_ENV": '"production"' },
    });
    expect(directHttpRes.success).toBe(true);
    const directHttpPath = join(temp, "direct-http.js");
    await Bun.write(directHttpPath, await directHttpRes.outputs[0]!.text());

    // Control bundle calling `Socket.makeWebSocket` directly (bypassing static gate).
    const directWsRes = await Bun.build({
      entrypoints: [join(ctx.root, "src/direct-ws.ts")],
      files: {
        [join(ctx.root, "src/direct-ws.ts")]: `import { Effect } from "effect";
import { Socket } from "effect/socket";
(globalThis as any).__runDirectWs = () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sock = yield* Socket.makeWebSocket("wss://mock.takten.local/rpc");
        yield* sock.reader;
      }).pipe(Effect.provide(Socket.layerWebSocketConstructorGlobal)),
    ),
  );
`,
      },
      target: "browser",
      format: "iife",
      minify: true,
      plugins: [toolsEffect()],
      define: { "process.env.NODE_ENV": '"production"' },
    });
    expect(directWsRes.success).toBe(true);
    const directWsPath = join(temp, "direct-ws.js");
    await Bun.write(directWsPath, await directWsRes.outputs[0]!.text());

    const negRunnerPath = join(temp, "neg-runner.ts");
    await Bun.write(
      negRunnerPath,
      `import { readFileSync } from "node:fs";
const WIPED = [
  "fetch", "URL", "URLSearchParams", "FormData",
  "ReadableStream", "WritableStream", "TransformStream",
  "Request", "Response", "Headers", "WebSocket", "EventSource",
  "Blob", "File", "AbortController", "TextEncoder", "TextDecoder",
];
for (const key of WIPED) {
  Object.defineProperty(globalThis, key, { value: undefined, writable: true, configurable: true });
}
const [mode, filePath] = process.argv.slice(2);
const code = readFileSync(filePath!, "utf8");
const extractCauseMessage = (err: any): string => {
  const parts: string[] = [];
  let cur = err;
  for (let depth = 0; depth < 6 && cur !== undefined && cur !== null; depth += 1) {
    if (typeof cur.message === "string" && cur.message.length > 0) parts.push(cur.message);
    if (cur.reason !== undefined) {
      if (typeof cur.reason?.message === "string" && cur.reason.message.length > 0) {
        parts.push(cur.reason.message);
      }
      if (cur.reason?.cause !== undefined) {
        cur = cur.reason.cause;
        continue;
      }
    }
    cur = cur.cause;
  }
  return parts.join(" | ") || String(err);
};
if (mode === "no-prelude") {
  try {
    (0, eval)(code);
    console.log(JSON.stringify({ threw: false }));
  } catch (err: any) {
    console.log(JSON.stringify({ threw: true, name: err?.name, isTypeError: err instanceof TypeError, message: extractCauseMessage(err) }));
  }
} else if (mode === "direct-http") {
  // Give TextEncoder/TextDecoder only so module top-level passes and the missing AbortController/fetch/URL failure triggers.
  Object.defineProperty(globalThis, "TextEncoder", { value: class { encode(s = "") { return new Uint8Array([...s].map(c => c.charCodeAt(0))); } }, writable: true, configurable: true });
  Object.defineProperty(globalThis, "TextDecoder", { value: class { decode() { return ""; } }, writable: true, configurable: true });
  (0, eval)(code);
  try {
    await (globalThis as any).__runDirectHttp();
    console.log(JSON.stringify({ failed: false }));
  } catch (err: any) {
    console.log(JSON.stringify({ failed: true, message: extractCauseMessage(err) }));
  }
} else if (mode === "direct-ws") {
  Object.defineProperty(globalThis, "TextEncoder", { value: class { encode(s = "") { return new Uint8Array([...s].map(c => c.charCodeAt(0))); } }, writable: true, configurable: true });
  Object.defineProperty(globalThis, "TextDecoder", { value: class { decode() { return ""; } }, writable: true, configurable: true });
  (0, eval)(code);
  try {
    await (globalThis as any).__runDirectWs();
    console.log(JSON.stringify({ failed: false }));
  } catch (err: any) {
    console.log(JSON.stringify({ failed: true, message: extractCauseMessage(err) }));
  }
}
`,
    );

    const runNeg = async (mode: string, filePath: string) => {
      const proc = Bun.spawn(["bun", negRunnerPath, mode, filePath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
      return JSON.parse(stdout.trim());
    };

    const noPreludeOut = await runNeg("no-prelude", noPreludePath);
    expect(noPreludeOut.threw).toBe(true);
    expect(noPreludeOut.isTypeError).toBe(true);
    expect(noPreludeOut.message).toMatch(/TextEncoder/i);

    const directHttpOut = await runNeg("direct-http", directHttpPath);
    expect(directHttpOut.failed).toBe(true);
    expect(directHttpOut.message).toMatch(/AbortController|fetch|URL|Headers|Request/i);

    const directWsOut = await runNeg("direct-ws", directWsPath);
    expect(directWsOut.failed).toBe(true);
    expect(directWsOut.message).toMatch(/WebSocket/i);
  });

  test("preserves existing native TextEncoder/TextDecoder and keeps V3 source map line numbers aligned after prelude injection", async () => {
    const markerLineCode = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
// line 4
export const marker = () => "V3_ALIGNED_MARKER";
export const configure = (options) => Effect.succeed(createApp(options));
`;
    const ctx = await createTestProject(
      "v3-sourcemap-align",
      {
        "src/main.ts": markerLineCode,
        "src/screen.ts": `export function startScreen() {
  return () => globalThis.screenMarker = "ROOT_ALIGNED_MARKER";
}`,
        "src/play.ts": `export const subMarker = () => "SUBPKG_MARKER";\n`,
      },
      {
        startScreen: { use: "./src/screen.ts" },
        plugins: [
          {
            use: "@takten/build/subpackages",
            config: { entries: { play: "src/play.ts" } },
          },
        ],
      },
    );

    for (const target of ["wechat", "douyin"] as const) {
      const staged = await ctx.build.stage(target, join(temp, `v3-${target}`));
      expect(staged.problems).toEqual([]);
      const gameJs = await Bun.file(join(staged.dir, "game.js")).text();
      expect(gameJs.startsWith(`${UTF8_PRELUDE_START}\n`)).toBe(true);

      for (const [file, marker, source, line] of [
        ["game.js", "ROOT_ALIGNED_MARKER", "src/screen.ts", 2],
        ["subpackages/runtime/game.js", "V3_ALIGNED_MARKER", "src/main.ts", 5],
      ] as const) {
        const code = await Bun.file(join(staged.dir, file)).text();
        const offset = code.indexOf(marker);
        expect(offset).toBeGreaterThan(0);
        const before = code.slice(0, offset).split("\n");
        const entry = new SourceMap(JSON.parse(staged.sourceMaps[file]!)).findEntry(
          before.length - 1,
          before.at(-1)!.length,
        );
        expect("originalSource" in entry && realpathSync(resolve(entry.originalSource))).toBe(
          realpathSync(join(ctx.root, source)),
        );
        expect("originalLine" in entry && entry.originalLine + 1).toBe(line);
      }
    }

    // Native TextEncoder/TextDecoder are preserved when already provided by the host.
    const nativePreserved = Bun.spawn(
      [
        "bun",
        "-e",
        `import { ensureUtf8TextCodecGlobal } from ${JSON.stringify(join(import.meta.dir, "utf8Prelude.ts"))};
const origEnc = globalThis.TextEncoder;
const origDec = globalThis.TextDecoder;
ensureUtf8TextCodecGlobal();
console.log(JSON.stringify({ sameEnc: globalThis.TextEncoder === origEnc, sameDec: globalThis.TextDecoder === origDec }));
`,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    const out = JSON.parse(await new Response(nativePreserved.stdout).text());
    expect(out).toEqual({ sameEnc: true, sameDec: true });
  });

  // One project for all of them, and a test for each import: a build takes about a second, and there are sixty.
  describe("code of the server and of the tools that a client build must not hold", () => {
    const cleanMain = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`;
    let ctx: Awaited<ReturnType<typeof createTestProject>>;
    let baseModules: ReadonlyMap<string, string>;
    const leaksThrough = async (code: string) => {
      await Bun.write(join(ctx.root, "src/leaky-case.ts"), code);
      await Bun.write(
        join(ctx.root, "src/main.ts"),
        `import { keep } from "./leaky-case";\nexport const leakRef = keep;\n${cleanMain}`,
      );
    };
    beforeAll(async () => {
      ctx = await createTestProject(
        "server-leak-audit",
        {
          "src/main.ts": cleanMain,
          "src/server/main.ts": `export const serverSecret = "SERVER_SECRET_ENTRY";\n`,
          "src/server/helper.ts": `export const serverHelper = () => "SERVER_HELPER";\n`,
          "backend/api.ts": `export const backendApi = () => "BACKEND_API";\n`,
          ".takten/migrations.gen.ts": `export const migrations = [];\n`,
          ".takten/services.ts": `export const services = {};\n`,
        },
        {
          server: { entry: "backend/api.ts" },
        },
      );

      baseModules = (await ctx.build.generate()).modules ?? new Map();
    });

    test("bundle.ts retains external edges in Bundle.imports", async () => {
      // Direct check on `bundleCode`: `external` edge (`node:fs`) MUST be preserved in `Bundle.imports`.
      await Bun.write(
        join(ctx.root, "src/leaky.ts"),
        `import { existsSync } from "node:fs";\nexport const hasFile = (p: string) => existsSync(p);\n`,
      );
      await Bun.write(
        join(ctx.root, "src/main.ts"),
        `import { hasFile } from "./leaky";\nexport const keep = hasFile;\n${cleanMain}`,
      );
      const nodeBundle = await bundleCode(
        ctx.project,
        "web",
        gameEntry(ctx.project, "web", { files: {}, regions: {} }),
      );
      const leakyReal = realpathSync(join(ctx.root, "src/leaky.ts"));
      expect(nodeBundle.imports.get(leakyReal)?.get("node:fs")).toBe("node:fs");

      // Also verify plugin-marked `external` edge (`bun:sqlite`) is preserved in `Bundle.imports`.
      const bunExtPlugin: Bun.BunPlugin = {
        name: "test-external-bun",
        setup(build) {
          build.onResolve({ filter: /^bun(?::.*)?$/ }, ({ path }) => ({ path, external: true }));
        },
      };
      await Bun.write(
        join(ctx.root, "src/bunLeaky.ts"),
        `import { Database } from "bun:sqlite";\nexport const openDb = () => new Database(":memory:");\n`,
      );
      await Bun.write(
        join(ctx.root, "src/main.ts"),
        `import { openDb } from "./bunLeaky";\nexport const keep = openDb;\n${cleanMain}`,
      );
      const bunExtBundle = await bundleCode(
        ctx.project,
        "wechat",
        gameEntry(ctx.project, "wechat", { files: {}, regions: {} }),
        { plugins: [bunExtPlugin] },
      );
      const bunLeakyReal = realpathSync(join(ctx.root, "src/bunLeaky.ts"));
      expect(bunExtBundle.imports.get(bunLeakyReal)?.get("bun:sqlite")).toBe("bun:sqlite");
    });

    test("a symlink to the server's code or to a platform of Bun is followed", async () => {
      const symlinkCtx = await createTestProject("server-leak-symlink", {
        "src/main.ts": cleanMain,
      });
      await Bun.write(join(symlinkCtx.root, "node_modules/.keep"), "");
      await symlink(
        join(ENGINE_ROOT, "server/src"),
        join(symlinkCtx.root, "node_modules/sneaky-server"),
        "dir",
      );
      await mkdir(join(symlinkCtx.root, "node_modules/@effect"), { recursive: true });
      await symlink(
        dirname(
          realpathSync(Bun.resolveSync("@effect/platform-bun/package.json", import.meta.dir)),
        ),
        join(symlinkCtx.root, "node_modules/@effect/platform-bun"),
        "dir",
      );
      await symlinkCtx.build.generate();
      for (const [label, code, matchRe, expectThrow] of [
        [
          "symlinked @takten/server",
          `import * as u64 from "sneaky-server/u64Codec"; export const leakRef = u64;`,
          /@takten\/server|server/,
          false,
        ],
        [
          "@effect/platform-bun",
          `import * as bunPlat from "@effect/platform-bun"; export const leakRef = bunPlat;`,
          /@effect\/platform-bun|bun/i,
          true,
        ],
      ] as const) {
        await Bun.write(join(symlinkCtx.root, "src/main.ts"), `${code}\n${cleanMain}`);
        for (const target of ["web", "wechat", "douyin"] as const satisfies readonly Target[]) {
          if (expectThrow) {
            await expect(
              symlinkCtx.build.stage(target, join(temp, `symlink-${label}-${target}`)),
            ).rejects.toThrow(matchRe);
          } else {
            const staged = await symlinkCtx.build.stage(
              target,
              join(temp, `symlink-${label}-${target}`),
            );
            const leakProblems = staged.problems.filter((p) => p.code === "server-leak");
            expect(leakProblems.length).toBeGreaterThan(0);
            expect(leakProblems.map((p) => p.message).join("\n")).toMatch(matchRe);
          }
        }
      }
    });

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly code: string;
      readonly expectBundleThrow?: boolean;
      readonly expectText: RegExp;
    }> = [
      {
        label: "node:* external edge",
        code: `import { existsSync } from "node:fs"; export const keep = existsSync;`,
        expectText: /src\/leaky-case\.ts.*node:fs/,
      },
      {
        label: "node:path virtual browser shim",
        code: `import { join as pathJoin } from "node:path"; export const keep = pathJoin;`,
        expectText: /src\/leaky-case\.ts.*node:path/,
      },
      {
        label: "bare Node builtin path (Bun virtual node:path shim)",
        code: `import { join as pathJoin } from "path"; export const keep = pathJoin;`,
        expectText: /src\/leaky-case\.ts.*path/,
      },
      {
        label: "node:os virtual browser shim",
        code: `import { platform as osPlatform } from "node:os"; export const keep = osPlatform;`,
        expectText: /src\/leaky-case\.ts.*node:os/,
      },
      {
        label: "bare Node builtin os (Bun virtual node:os shim)",
        code: `import { platform as osPlatform } from "os"; export const keep = osPlatform;`,
        expectText: /src\/leaky-case\.ts.*os/,
      },
      {
        label: "bare Node builtin fs",
        code: `import { readFileSync } from "fs"; export const keep = readFileSync;`,
        expectText: /src\/leaky-case\.ts.*fs/,
      },
      {
        label: "bare Node builtin fs/promises",
        code: `import * as fsp from "fs/promises"; export const keep = fsp;`,
        expectText: /src\/leaky-case\.ts.*fs\/promises/,
      },
      {
        label: "default src/server directory",
        code: `import { serverHelper } from "./server/helper"; export const keep = serverHelper;`,
        expectText: /src\/leaky-case\.ts.*server/,
      },
      {
        label: "configured server entry directory",
        code: `import { backendApi } from "../backend/api"; export const keep = backendApi;`,
        expectText: /src\/leaky-case\.ts.*(?:backend|server)/,
      },
      {
        label: ".takten/migrations.gen.ts",
        code: `import { migrations } from "../.takten/migrations.gen.ts"; export const keep = migrations;`,
        expectBundleThrow: true,
        expectText: /migrations\.gen/,
      },
      {
        label: ".takten/services.ts",
        code: `import { services } from "../.takten/services.ts"; export const keep = services;`,
        expectBundleThrow: true,
        expectText: /services/,
      },
      {
        label: "@takten/server",
        code: `import * as srv from "@takten/server"; export const keep = srv;`,
        expectBundleThrow: true,
        expectText: /@takten\/server/,
      },
      {
        label: "@takten/server/rpc",
        code: `import * as srvRpc from "@takten/server/rpc"; export const keep = srvRpc;`,
        expectBundleThrow: true,
        expectText: /@takten\/server/,
      },
      {
        label: "effect/sql",
        code: `import { SqlClient } from "effect/sql"; export const keep = SqlClient;`,
        expectText: /effect\/sql|\/sql\//,
      },
      {
        label: "effect/sql/SqlClient",
        code: `import * as SqlClient from "effect/sql/SqlClient"; export const keep = SqlClient;`,
        expectText: /effect\/sql|\/sql\//,
      },
      {
        label: "effect/persistence/Redis",
        code: `import * as Redis from "effect/persistence/Redis"; export const keep = Redis;`,
        expectText: /Redis|persistence/,
      },
      {
        label: "bun:sqlite",
        code: `import { Database } from "bun:sqlite"; export const keep = Database;`,
        expectBundleThrow: true,
        expectText: /bun:sqlite/,
      },
      {
        label: "bun",
        code: `import * as bunMod from "bun"; export const keep = bunMod;`,
        expectBundleThrow: true,
        expectText: /"bun"|bun/,
      },
    ];

    test.each(cases)("$label is found in a build for every client target", async (c) => {
      await leaksThrough(c.code);
      const noAssets = { files: {}, regions: {} };
      for (const target of ["web", "wechat", "douyin"] as const satisfies readonly Target[]) {
        const source = gameEntry(ctx.project, target, noAssets);
        if (c.expectBundleThrow) {
          await expect(
            bundleCode(ctx.project, target, source, { modules: baseModules }),
          ).rejects.toThrow(c.expectText);
        } else {
          const bundled = await bundleCode(ctx.project, target, source, { modules: baseModules });
          const leakProblems = serverLeakCheck({
            project: ctx.project,
            target,
            dir: join(temp, `leak-${target}`),
            files: [],
            generatedFiles: {},
            modules: bundled.modules,
            inputs: bundled.inputs,
            imports: bundled.imports,
            sourceMaps: {},
            scenes: {},
            namedByData: [],
            release: false,
            render: { webGPU: undefined, unused: undefined, withoutWgsl: [] },
            configured: {
              failure: undefined,
              pixiRender: [],
              defineShader: [],
              wechatServices: [],
              douyinServices: [],
            },
          });
          expect(leakProblems.length).toBeGreaterThan(0);
          expect(
            leakProblems.map((p) => (typeof p === "string" ? p : p.message)).join("\n"),
          ).toMatch(c.expectText);
        }
      }
    });

    test("a build that holds such code is not run", async () => {
      const c = cases[0]!;
      await leaksThrough(c.code);
      for (const target of ["web", "wechat", "douyin"] as const satisfies readonly Target[]) {
        await expect(ctx.build.run(target, join(temp, `leak-run-${target}`))).rejects.toThrow(
          c.expectText,
        );
      }
    });

    test("a module of the project's own node_modules with the name of a Node builtin is allowed", async () => {
      // Bare module resolved to real `<project>/node_modules/events/index.js` is allowed.
      const polyfillCtx = await createTestProject("polyfill-unit-events", {
        "node_modules/events/package.json": JSON.stringify({ name: "events", main: "index.js" }),
        "node_modules/events/index.js": `export class EventEmitter { on() {} }\n`,
        "src/main.ts": `import { EventEmitter } from "events";\nexport const emitter = new EventEmitter();\n${cleanMain}`,
      });
      const polyfillEntry = realpathSync(join(polyfillCtx.root, "src/main.ts"));
      const polyfillResolved = realpathSync(join(polyfillCtx.root, "node_modules/events/index.js"));
      const polyfillUnitOutput: BuildOutput = {
        project: polyfillCtx.project,
        target: "wechat",
        dir: join(temp, "polyfill-unit-out"),
        files: [],
        generatedFiles: {},
        modules: [polyfillEntry, polyfillResolved],
        inputs: [polyfillEntry, polyfillResolved],
        imports: new Map([[polyfillEntry, new Map([["events", polyfillResolved]])]]),
        sourceMaps: {},
        scenes: {},
        namedByData: [],
        release: false,
        render: { webGPU: undefined, unused: undefined, withoutWgsl: [] },
        configured: {
          failure: undefined,
          pixiRender: [],
          defineShader: [],
          wechatServices: [],
          douyinServices: [],
        },
      };
      expect(serverLeakCheck(polyfillUnitOutput)).toEqual([]);
    });

    test("a bare builtin that Bun turns into its browser shim is found", async () => {
      // Bare `"events"` hijacked by Bun browser target to virtual `"node:events"` shim MUST fail `server-leak`.
      await leaksThrough(
        `import { EventEmitter } from "events";\nexport const keep = new EventEmitter();\n`,
      );
      const hijackedEventsStaged = await ctx.build.stage(
        "wechat",
        join(temp, "hijacked-events-wechat"),
      );
      const hijackedEventsProblems = hijackedEventsStaged.problems.filter(
        (p) => p.code === "server-leak",
      );
      expect(hijackedEventsProblems.length).toBeGreaterThan(0);
      expect(hijackedEventsProblems.map((p) => p.message).join("\n")).toMatch(
        /src\/leaky-case\.ts.*(?:events|node:events)/,
      );
    });

    test("a build that is started inside the folder of the tools finds it all the same", async () => {
      // CWD inside ENGINE_ROOT/tools/build must NOT misclassify virtual `node:path` as "belongs to the tools".
      await leaksThrough(`import * as pathMod from "node:path";\nexport const keep = pathMod;\n`);
      const prevCwd = process.cwd();
      try {
        process.chdir(join(ENGINE_ROOT, "tools/build"));
        const toolsCwdBundle = await bundleCode(
          ctx.project,
          "wechat",
          gameEntry(ctx.project, "wechat", { files: {}, regions: {} }),
        );
        const leakyCaseReal = realpathSync(join(ctx.root, "src/leaky-case.ts"));
        expect(toolsCwdBundle.imports.get(leakyCaseReal)?.get("node:path")).toBe("node:path");
        expect(toolsCwdBundle.modules).toContain("node:path");
        expect(toolsCwdBundle.inputs).toContain("node:path");

        const toolsCwdStaged = await ctx.build.stage("wechat", join(temp, "tools-cwd-wechat"));
        const toolsCwdLeaks = toolsCwdStaged.problems.filter((p) => p.code === "server-leak");
        expect(toolsCwdLeaks.length).toBeGreaterThan(0);
        expect(toolsCwdLeaks.map((p) => p.message).join("\n")).toMatch(
          /src\/leaky-case\.ts.*node:path/,
        );
      } finally {
        process.chdir(prevCwd);
      }
    });

    test("an import of types only builds for every client target", async () => {
      await Bun.write(
        join(ctx.root, "src/leaky-case.ts"),
        `import type { RoomManager } from "@takten/server";
export type SafeServerType = RoomManager;
export const keep = "CLEAN";
`,
      );
      await Bun.write(
        join(ctx.root, "src/main.ts"),
        `import { keep, type SafeServerType } from "./leaky-case";
export type { SafeServerType };
export const cleanMarker = keep;
${cleanMain}`,
      );
      for (const target of ["web", "wechat", "douyin"] as const) {
        const report = await ctx.build.run(target, join(temp, `clean-${target}`));
        expect(report.warnings.filter((w) => w.severity === "error")).toEqual([]);
        expect(existsSync(report.outDir)).toBe(true);
      }
    });
  });

  test("clientRpcGate rejects direct RpcClient HTTP and Socket WebSocket APIs with exact file/line while allowing comments and string literals", async () => {
    // 1. Direct lexical check: comments, strings, templates, regexes, and `import type` produce zero false positives.
    const safeSource = `// Do not call RpcClient.layerProtocolHttp or Socket.makeWebSocket directly.
/*
 * Multi-line comment mentioning RpcClient.makeProtocolHttp and Socket.layerWebSocketConstructorGlobal
 */
import type { RpcClient as RpcType } from "effect/rpc";
import type { layerProtocolHttp as TypeOnlyHttp } from "effect/rpc/RpcClient";
import type * as TypeOnlySock from "effect/socket/Socket";
export type { layerProtocolHttp as ReexportedTypeHttp } from "effect/rpc/RpcClient";
export type * from "effect/socket/Socket";
import { type RpcClient as InlineTypeRpc, RpcGroup } from "effect/rpc";
export { type makeWebSocket } from "effect/socket/Socket";
const hint1 = "RpcClient.layerProtocolHttp";
const hint2 = 'RpcClient.makeProtocolHttp';
const hint3 = \`Socket.makeWebSocket and \${"Socket.layerWebSocketConstructorGlobal"}\`;
const re = /RpcClient\\.layerProtocolHttp|Socket\\.makeWebSocket/;
export type Keep = [RpcType, typeof TypeOnlyHttp, typeof TypeOnlySock, typeof InlineTypeRpc];
export { RpcGroup, hint1, hint2, hint3, re };
`;
    expect(findDirectClientRpcReferences(safeSource)).toEqual([]);

    // 2. Direct lexical check: catches all 4 forbidden APIs plus R1 bypass variants (a)-(e).
    const badSource = `import { RpcClient } from "effect/rpc";
import { Socket } from "effect/socket";
const a = RpcClient.layerProtocolHttp({ url: "/rpc" });
const b = RpcClient.makeProtocolHttp;
const c = Socket.makeWebSocket("wss://example.com");
const d = Socket.layerWebSocketConstructorGlobal;
export { a, b, c, d };
`;
    expect(findDirectClientRpcReferences(badSource)).toEqual([
      { symbol: "RpcClient.layerProtocolHttp", line: 3 },
      { symbol: "RpcClient.makeProtocolHttp", line: 4 },
      { symbol: "Socket.makeWebSocket", line: 5 },
      { symbol: "Socket.layerWebSocketConstructorGlobal", line: 6 },
    ]);

    const bypassVariants: ReadonlyArray<readonly [string, string, RegExp]> = [
      [
        "(a1) re-export named layerProtocolHttp",
        `export { layerProtocolHttp } from "effect/rpc/RpcClient";`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(a2) re-export named makeWebSocket",
        `export { makeWebSocket } from "effect/socket/Socket";`,
        /Socket\.makeWebSocket/,
      ],
      ["(a3) re-export star RpcClient", `export * from "effect/rpc/RpcClient";`, /RpcClient/],
      [
        "(a4) re-export namespace Socket",
        `export * as DirectSock from "effect/socket/Socket";`,
        /Socket/,
      ],
      [
        "(b1) dynamic import effect/rpc/RpcClient",
        `export const load = async () => await import("effect/rpc/RpcClient");`,
        /RpcClient/,
      ],
      [
        "(b2) dynamic import effect/socket/Socket",
        `export const load = async () => await import("effect/socket/Socket");`,
        /Socket/,
      ],
      [
        "(b3) dynamic import effect/rpc barrel member",
        `export const load = async () => (await import("effect/rpc")).RpcClient.layerProtocolHttp({ url: "/rpc" });`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(b4) dynamic import effect/socket barrel destructure",
        `export const load = async () => { const { Socket } = await import("effect/socket"); return Socket.makeWebSocket("wss://x"); };`,
        /Socket\.makeWebSocket/,
      ],
      [
        "(c1) barrel chained destructure",
        `import * as Rpc from "effect/rpc";\nconst { layerProtocolHttp } = Rpc.RpcClient;\nexport { layerProtocolHttp };`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(c2) barrel destructured alias",
        `import * as Rpc from "effect/rpc";\nconst { RpcClient: C } = Rpc;\nexport const p = C.layerProtocolHttp({ url: "/rpc" });`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(d) semicolon-free side-effect import before RpcClient",
        `import "./side"\nimport * as RC from "effect/rpc/RpcClient"\nexport const p = RC.layerProtocolHttp({ url: "/rpc" })`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(e1) optional bracket access",
        `import { RpcClient } from "effect/rpc";\nexport const p = RpcClient?.["layerProtocolHttp"];`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(e2) no-interpolation template property",
        `import { RpcClient } from "effect/rpc";\nexport const p = RpcClient[\`layerProtocolHttp\`];`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(e3) string-keyed destructuring",
        `import { RpcClient } from "effect/rpc";\nconst { "layerProtocolHttp": fn } = RpcClient;\nexport { fn };`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(e4) destructuring with TS type annotation",
        `import { RpcClient } from "effect/rpc";\nconst { layerProtocolHttp }: typeof RpcClient = RpcClient;\nexport { layerProtocolHttp };`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(e5) nested barrel destructuring",
        `import * as Rpc from "effect/rpc";\nconst { RpcClient: { layerProtocolHttp } } = Rpc;\nexport { layerProtocolHttp };`,
        /RpcClient\.layerProtocolHttp/,
      ],
      [
        "(e6) satisfies / as wrapped barrel access",
        `import * as Rpc from "effect/rpc";\nexport const p = (Rpc as typeof Rpc).RpcClient.makeProtocolHttp;`,
        /RpcClient\.makeProtocolHttp/,
      ],
    ];
    for (const [label, snippet, pattern] of bypassVariants) {
      const hits = findDirectClientRpcReferences(snippet);
      expect(hits.length, label).toBeGreaterThan(0);
      expect(hits.map((h) => h.symbol).join("\n"), label).toMatch(pattern);
    }

    // 3. Full build integration: comments/strings pass; forbidden usage fails with file, line, and @takten/api-client + @takten/platform fix.
    const ctx = await createTestProject(
      "client-rpc-gate-build",
      {
        "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
        "src/rpcHint.ts": safeSource,
        "src/server/main.ts": `import { Socket } from "effect/socket";
export const serverWs = Socket.makeWebSocket("ws://127.0.0.1:9999");
`,
        "node_modules/fake-pkg/index.js": `export const ignored = "Socket.makeWebSocket";
const x = { makeWebSocket: () => {} };
export const call = () => x.makeWebSocket();
`,
      },
      {
        server: { entry: "src/server/main.ts" },
      },
    );

    const safeReport = await ctx.build.run("wechat", join(temp, "rpc-gate-safe-out"));
    expect(existsSync(join(safeReport.outDir, "game.js"))).toBe(true);

    await Bun.write(
      join(ctx.root, "src/badClientRpc.ts"),
      `import { RpcClient } from "effect/rpc";
import { Socket } from "effect/socket";
// line 3 comment
export const badHttp = RpcClient.layerProtocolHttp({ url: "/rpc" });
export const badWs = Socket.makeWebSocket("wss://example.com");
`,
    );
    await Bun.write(
      join(ctx.root, "src/main.ts"),
      `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { badHttp, badWs } from "./badClientRpc";
export const inputs = [];
export const keepBad = [badHttp, badWs];
export const configure = (options) => Effect.succeed(createApp(options));
`,
    );

    for (const target of ["web", "wechat", "douyin"] as const) {
      const staged = await ctx.build.stage(target, join(temp, `rpc-gate-bad-${target}`));
      const gateProblems = staged.problems.filter((p) => p.code === "client-rpc-gate");
      expect(gateProblems).toHaveLength(2);
      expect(gateProblems[0]).toMatchObject({
        code: "client-rpc-gate",
        severity: "error",
        file: "src/badClientRpc.ts",
        line: 4,
      });
      expect(gateProblems[0]!.message).toContain("RpcClient.layerProtocolHttp");
      expect(gateProblems[0]!.message).toContain("@takten/api-client");
      expect(gateProblems[0]!.message).toContain("@takten/platform");
      expect(gateProblems[1]).toMatchObject({
        code: "client-rpc-gate",
        severity: "error",
        file: "src/badClientRpc.ts",
        line: 5,
      });
      expect(gateProblems[1]!.message).toContain("Socket.makeWebSocket");
      await expect(ctx.build.run(target, join(temp, `rpc-gate-run-${target}`))).rejects.toThrow(
        /src\/badClientRpc\.ts:4/,
      );
    }

    // 4. Real build.stage("wechat") rejects re-export bypasses end-to-end.
    await Bun.write(
      join(ctx.root, "src/badClientRpc.ts"),
      `export { layerProtocolHttp } from "effect/rpc/RpcClient";\nexport * as DirectSock from "effect/socket/Socket";\n`,
    );
    await Bun.write(
      join(ctx.root, "src/main.ts"),
      `import { createApp } from "@takten/core";
import { Effect } from "effect";
import { layerProtocolHttp, DirectSock } from "./badClientRpc";
export const inputs = [];
export const keepBad = [layerProtocolHttp, DirectSock];
export const configure = (options) => Effect.succeed(createApp(options));
`,
    );
    const reexportStaged = await ctx.build.stage("wechat", join(temp, "rpc-gate-reexport-wechat"));
    const reexportProblems = reexportStaged.problems.filter((p) => p.code === "client-rpc-gate");
    expect(reexportProblems.length).toBeGreaterThanOrEqual(2);
    expect(reexportProblems.map((p) => p.message).join("\n")).toContain("src/badClientRpc.ts");
  });

  test("packageMiniGame injects UTF-8 prelude at the top of game.js even when called directly", async () => {
    const ctx = await createTestProject("direct-package-minigame", {
      "src/main.ts": `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
    });
    await ctx.build.generate();
    const outDir = join(temp, "direct-pkg-out");
    await Bun.write(join(outDir, ".keep"), "");
    const packaged = await packageMiniGame(
      ctx.project,
      "wechat",
      outDir,
      { files: {}, regions: {} },
      { previousAppid: undefined },
    );
    const code = await Bun.file(join(outDir, "game.js")).text();
    expect(code.startsWith(`${UTF8_PRELUDE_START}\n`)).toBe(true);
    expect(packaged.sourceMaps["game.js"]).toBeDefined();
  });
});
