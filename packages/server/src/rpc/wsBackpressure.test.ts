import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { Effect, Exit, Schema } from "effect";
import { Rpc, RpcGroup, RpcSerialization } from "effect/rpc";

import {
  AdmissionRpc,
  type BunRpcSocketLike,
  type TaktenRpcServerHandle,
  createTaktenRpcServer,
} from "./index";

setDefaultTimeout(30_000);

const EchoRpc = Rpc.make("Echo", {
  payload: { value: Schema.String },
  success: Schema.String,
}).middleware(AdmissionRpc);
const Group = RpcGroup.make(EchoRpc);

interface ConnectionStats {
  pause: number;
  resume: number;
  close: number;
}

interface RealServerContext {
  readonly server: ReturnType<typeof Bun.serve>;
  readonly port: number;
  readonly rpcServer: TaktenRpcServerHandle;
  readonly handled: string[];
  readonly connections: ConnectionStats[];
}

interface JsonMessage {
  readonly _tag?: string;
  readonly requestId?: string | number;
  readonly exit?: { readonly _tag?: string; readonly value?: string };
}

interface BinaryMessage {
  readonly _tag?: string;
  readonly requestId?: string | number;
  readonly value?: string;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  label: string,
  probe: () => T | undefined | false,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await sleep(5);
  }
  throw new Error(`timeout waiting for ${label}`);
}

async function withRealServer<T>(
  options: {
    readonly format: "json" | "binary";
    readonly maxInboundBacklog: number;
    readonly closeOnPause?: boolean;
  },
  run: (context: RealServerContext) => Promise<T>,
): Promise<T> {
  const handled: string[] = [];
  const connections: ConnectionStats[] = [];
  const pendingModes: string[] = [];
  const proxies = new WeakMap<object, BunRpcSocketLike>();
  const statsByWs = new WeakMap<object, ConnectionStats>();
  const heldByWs = new WeakMap<object, { remaining: number; frames: Array<string | Uint8Array> }>();

  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const rpcServer = yield* createTaktenRpcServer(
          Group,
          Group.toLayer({
            Echo: ({ value }) =>
              Effect.sync(() => {
                handled.push(value);
                return value;
              }),
          }),
          {
            format: options.format,
            maxInboundBacklog: options.maxInboundBacklog,
          },
        );
        const server = Bun.serve({
          port: 0,
          hostname: "127.0.0.1",
          fetch(request, upgradeServer) {
            const url = new URL(request.url);
            if (url.pathname !== "/rpc") return new Response("not found", { status: 404 });
            pendingModes.push(url.searchParams.get("mode") ?? "normal");
            return (
              rpcServer.upgradeWebSocket(request, upgradeServer, "127.0.0.1") ??
              new Response("WebSocket upgrade failed", { status: 400 })
            );
          },
          websocket: {
            open(ws) {
              const mode = pendingModes.shift() ?? "normal";
              const stats: ConnectionStats = { pause: 0, resume: 0, close: 0 };
              connections.push(stats);
              statsByWs.set(ws, stats);
              if (mode === "holdTwo" || mode === "holdTwoThrowPong") {
                heldByWs.set(ws, { remaining: 2, frames: [] });
              }
              const proxy = new Proxy(ws as unknown as BunRpcSocketLike, {
                get(target, property) {
                  if (property === "send" && mode === "holdTwoThrowPong") {
                    return (data: string | Uint8Array) => {
                      if (typeof data === "string" && data.includes("Pong")) {
                        throw new Error("injected Pong send failure");
                      }
                      return (target as { send?: (data: string | Uint8Array) => unknown }).send?.(
                        data,
                      );
                    };
                  }
                  if (property === "pause") {
                    if (mode === "noPause") return undefined;
                    return () => {
                      stats.pause += 1;
                      (target as { pause?: () => void }).pause?.();
                      if (options.closeOnPause && mode === "closeOnPause" && stats.pause === 1) {
                        (target as { close?: (code?: number, reason?: string) => void }).close?.(
                          1011,
                          "paused-server-close",
                        );
                      }
                    };
                  }
                  if (property === "resume") {
                    if (mode === "noPause" || mode === "pauseOnly") return undefined;
                    return () => {
                      stats.resume += 1;
                      (target as { resume?: () => void }).resume?.();
                    };
                  }
                  const value = Reflect.get(target, property);
                  return typeof value === "function" ? value.bind(target) : value;
                },
              });
              proxies.set(ws, proxy);
              rpcServer.wsHandlers.open(proxy);
            },
            message(ws, message) {
              const proxy = proxies.get(ws);
              if (proxy === undefined) return;
              const raw =
                typeof message === "string"
                  ? message
                  : message instanceof Uint8Array
                    ? message
                    : new Uint8Array(message);
              const held = heldByWs.get(ws);
              if (held !== undefined && held.remaining > 0) {
                held.frames.push(raw);
                held.remaining -= 1;
                if (held.remaining === 0) {
                  for (const frame of held.frames.splice(0)) {
                    rpcServer.wsHandlers.message(proxy, frame);
                  }
                }
                return;
              }
              rpcServer.wsHandlers.message(proxy, raw);
            },
            close(ws, code, reason) {
              const stats = statsByWs.get(ws);
              if (stats !== undefined) stats.close += 1;
              const proxy = proxies.get(ws);
              if (proxy === undefined) return;
              rpcServer.wsHandlers.close(proxy, code, reason);
            },
          },
        });
        const port = server.port;
        if (port === undefined) throw new Error("expected a TCP port");
        try {
          return yield* Effect.promise(() =>
            run({ server, port, rpcServer, handled, connections }),
          );
        } finally {
          server.stop(true);
        }
      }),
    ),
  );
}

const jsonRequest = (id: number, value: string) => ({
  _tag: "Request",
  id,
  tag: "Echo",
  payload: { value },
  headers: [],
});

function connectJson(port: number, mode = "normal") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc?mode=${mode}`);
  const received: JsonMessage[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }), {
      once: true,
    });
  });
  ws.addEventListener("message", (event) => {
    const parsed = JSON.parse(String(event.data)) as JsonMessage | JsonMessage[];
    for (const message of Array.isArray(parsed) ? parsed : [parsed]) received.push(message);
  });
  const ready = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket open failed")), {
      once: true,
    });
  });
  return {
    ready,
    received,
    closed,
    send: (messages: readonly unknown[]) => ws.send(JSON.stringify(messages)),
    close: () => ws.close(),
  };
}

const binarySerialization = await Effect.runPromise(
  Effect.gen(function* () {
    return yield* RpcSerialization.RpcSerialization;
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary({ maxFrameSize: 1_048_576 }))),
);
const encodeEchoPayload = Schema.encodeSync(binarySerialization.codecFor(EchoRpc.payloadSchema));
const decodeEchoExit = Schema.decodeUnknownSync(
  binarySerialization.codecFor(Rpc.exitSchema(EchoRpc)),
);

function encodeBinaryFrame(messages: readonly unknown[]): Uint8Array<ArrayBuffer> {
  const parser = binarySerialization.makeUnsafe();
  const frame = parser.encode(messages);
  if (!(frame instanceof Uint8Array)) throw new Error("expected a binary RPC frame");
  const bytes = new Uint8Array(frame.byteLength);
  bytes.set(frame);
  return bytes;
}

function binaryRequest(id: number, value: string) {
  return {
    _tag: "Request",
    id,
    tag: "Echo",
    payload: encodeEchoPayload({ value }),
    headers: [],
  };
}

function encodeBinaryBatch(values: readonly string[], firstId = 1): Uint8Array<ArrayBuffer> {
  return encodeBinaryFrame(values.map((value, index) => binaryRequest(firstId + index, value)));
}

function connectBinary(port: number, mode = "normal") {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/rpc?mode=${mode}`);
  ws.binaryType = "arraybuffer";
  const parser = binarySerialization.makeUnsafe();
  const received: BinaryMessage[] = [];
  const closed = new Promise<{ code: number; reason: string }>((resolve) => {
    ws.addEventListener("close", (event) => resolve({ code: event.code, reason: event.reason }), {
      once: true,
    });
  });
  ws.addEventListener("message", (event) => {
    const data = event.data;
    const bytes =
      data instanceof ArrayBuffer
        ? new Uint8Array(data)
        : data instanceof Uint8Array
          ? data
          : new Uint8Array();
    for (const raw of parser.decode(bytes) as ReadonlyArray<{
      readonly _tag?: string;
      readonly requestId?: string | number;
      readonly exit?: unknown;
    }>) {
      let value: string | undefined;
      if (raw.exit !== undefined) {
        const exit = decodeEchoExit(raw.exit);
        value = Exit.isSuccess(exit) ? exit.value : undefined;
      }
      received.push({ _tag: raw._tag, requestId: raw.requestId, value });
    }
  });
  const ready = new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket open failed")), {
      once: true,
    });
  });
  return {
    ready,
    received,
    closed,
    send: (frame: Uint8Array<ArrayBuffer>) => ws.send(frame),
    close: () => ws.close(),
  };
}

async function waitForConnectionClosed(ctx: RealServerContext, index: number) {
  await waitFor("client close callback", () => (ctx.connections[index]?.close ?? 0) >= 1);
  await waitFor("connection budgets released", () => {
    const conn = ctx.rpcServer.connBudget.snapshot();
    const work = ctx.rpcServer.workBudget.snapshot();
    return conn.activeConnections === 0 && work.trackedClients === 0;
  });
  await waitFor("pending WebSocket cleanup", () => {
    const pending = (ctx.server as unknown as { readonly pendingWebSockets?: number })
      .pendingWebSockets;
    return pending === 0;
  });
}

describe("Bun RPC WebSocket inbound backpressure", () => {
  test("JSON batches pause, resume in order, reject oversized frames with 1009, and recover", async () => {
    await withRealServer(
      { format: "json", maxInboundBacklog: 8, closeOnPause: true },
      async (ctx) => {
        const client = connectJson(ctx.port);
        await client.ready;
        await waitFor("server connection", () => ctx.connections[0]);

        client.send(Array.from({ length: 8 }, (_, i) => jsonRequest(i + 1, `v${i + 1}`)));
        await waitFor("8 JSON responses", () => client.received.length >= 8);
        expect(client.received.map((message) => message.requestId)).toEqual([
          1, 2, 3, 4, 5, 6, 7, 8,
        ]);
        expect(client.received.map((message) => message.exit?.value)).toEqual([
          "v1",
          "v2",
          "v3",
          "v4",
          "v5",
          "v6",
          "v7",
          "v8",
        ]);
        expect(ctx.handled).toEqual(["v1", "v2", "v3", "v4", "v5", "v6", "v7", "v8"]);
        expect(ctx.connections[0]!.pause).toBeGreaterThanOrEqual(1);
        await waitFor("resume after draining", () => ctx.connections[0]!.resume >= 1);

        client.send(Array.from({ length: 9 }, (_, i) => jsonRequest(100 + i, `over${i}`)));
        const closed = await Promise.race([
          client.closed,
          sleep(5_000).then(() => {
            throw new Error("oversized JSON batch did not close the socket");
          }),
        ]);
        expect(closed.code).toBe(1009);
        expect(ctx.handled).toHaveLength(8);

        const quiet = connectJson(ctx.port, "noPause");
        await quiet.ready;
        quiet.send([jsonRequest(1, "quiet1"), jsonRequest(2, "quiet2")]);
        await waitFor("noPause responses", () => quiet.received.length >= 2);
        expect(quiet.received.map((message) => message.exit?.value)).toEqual(["quiet1", "quiet2"]);
        expect(ctx.connections[1]!.pause).toBe(0);
        expect(ctx.connections[1]!.resume).toBe(0);
        quiet.close();

        const closing = connectJson(ctx.port, "closeOnPause");
        await closing.ready;
        await waitFor("third server connection", () => ctx.connections[2]);
        closing.send(Array.from({ length: 8 }, (_, i) => jsonRequest(i + 1, `close${i}`)));
        const pausedClose = await Promise.race([
          closing.closed,
          sleep(5_000).then(() => {
            throw new Error("server close from pause callback did not reach the client");
          }),
        ]);
        expect(pausedClose.code).toBe(1011);
        await waitFor("paused connection cleanup", () => {
          const conn = ctx.rpcServer.connBudget.snapshot();
          const work = ctx.rpcServer.workBudget.snapshot();
          return conn.activeConnections === 0 && work.trackedClients === 0;
        });

        const after = connectJson(ctx.port);
        await after.ready;
        after.send([jsonRequest(1, "alive")]);
        await waitFor("post-close recovery", () => after.received.length >= 1);
        expect(after.received[0]!.exit?.value).toBe("alive");
        after.close();
      },
    );
  });

  test("individual JSON frames keep order under a burst and balance pause/resume", async () => {
    await withRealServer({ format: "json", maxInboundBacklog: 4 }, async (ctx) => {
      const client = connectJson(ctx.port);
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      const count = 60;
      for (let i = 1; i <= count; i++) {
        client.send([jsonRequest(i, `p${String(i).padStart(3, "0")}`)]);
      }
      await waitFor(`${count} responses`, () => client.received.length >= count);
      expect(client.received.map((message) => message.requestId)).toEqual(
        Array.from({ length: count }, (_, i) => i + 1),
      );
      expect(ctx.handled).toEqual(
        Array.from({ length: count }, (_, i) => `p${String(i + 1).padStart(3, "0")}`),
      );
      expect(ctx.connections[0]!.pause).toBeGreaterThanOrEqual(1);
      await waitFor("resume after burst", () => ctx.connections[0]!.resume >= 1);
      client.close();
    });
  });

  test("SchemaBinary multi-message frames enforce the message cap and recover cleanly", async () => {
    await withRealServer({ format: "binary", maxInboundBacklog: 8 }, async (ctx) => {
      const client = connectBinary(ctx.port);
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      client.send(encodeBinaryBatch(Array.from({ length: 8 }, (_, i) => `b${i + 1}`)));
      await waitFor("8 binary responses", () => client.received.length >= 8);
      expect(client.received.map((message) => message.requestId)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      expect(client.received.map((message) => message.value)).toEqual([
        "b1",
        "b2",
        "b3",
        "b4",
        "b5",
        "b6",
        "b7",
        "b8",
      ]);
      expect(ctx.handled).toEqual(["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"]);
      expect(ctx.connections[0]!.pause).toBeGreaterThanOrEqual(1);
      await waitFor("binary resume", () => ctx.connections[0]!.resume >= 1);

      client.send(
        encodeBinaryBatch(
          Array.from({ length: 9 }, (_, i) => `over${i}`),
          100,
        ),
      );
      const closed = await Promise.race([
        client.closed,
        sleep(5_000).then(() => {
          throw new Error("oversized SchemaBinary frame did not close the socket");
        }),
      ]);
      expect(closed.code).toBe(1009);
      expect(ctx.handled).toHaveLength(8);

      const after = connectBinary(ctx.port);
      await after.ready;
      after.send(encodeBinaryBatch(["after"]));
      await waitFor("binary recovery", () => after.received.length >= 1);
      expect(after.received[0]!.value).toBe("after");
      after.close();
    });
  });

  test("JSON all-Ping and mixed threshold frames stay live, continue with Echo, and close cleanly", async () => {
    await withRealServer({ format: "json", maxInboundBacklog: 8 }, async (ctx) => {
      const client = connectJson(ctx.port);
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      client.send(Array.from({ length: 8 }, () => ({ _tag: "Ping" })));
      await waitFor(
        "8 Pongs for all-Ping threshold frame",
        () => client.received.filter((message) => message._tag === "Pong").length >= 8,
      );
      expect(ctx.connections[0]!.pause).toBe(0);
      expect(ctx.connections[0]!.resume).toBe(0);

      client.send([jsonRequest(1, "after-all-pings")]);
      await waitFor("Echo after all-Ping threshold frame", () =>
        client.received.some((message) => message.requestId === 1),
      );
      expect(client.received.find((message) => message.requestId === 1)?.exit?.value).toBe(
        "after-all-pings",
      );

      client.send([
        ...Array.from({ length: 7 }, () => ({ _tag: "Ping" })),
        jsonRequest(2, "after-mixed"),
      ]);
      await waitFor(
        "mixed threshold frame reply",
        () =>
          client.received.filter((message) => message._tag === "Pong").length >= 15 &&
          client.received.some((message) => message.requestId === 2),
      );
      expect(client.received.find((message) => message.requestId === 2)?.exit?.value).toBe(
        "after-mixed",
      );
      expect(ctx.connections[0]!.pause).toBe(0);
      expect(ctx.connections[0]!.resume).toBe(0);

      client.send([jsonRequest(3, "before-close")]);
      await waitFor("Echo before close", () =>
        client.received.some((message) => message.requestId === 3),
      );
      expect(client.received.find((message) => message.requestId === 3)?.exit?.value).toBe(
        "before-close",
      );
      expect(ctx.handled).toEqual(["after-all-pings", "after-mixed", "before-close"]);

      client.close();
      await waitForConnectionClosed(ctx, 0);
    });
  });

  test("socket without resume is not paused at the high-water mark", async () => {
    await withRealServer({ format: "json", maxInboundBacklog: 8 }, async (ctx) => {
      const client = connectJson(ctx.port, "pauseOnly");
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      client.send(Array.from({ length: 8 }, (_, i) => jsonRequest(i + 1, `p${i + 1}`)));
      await waitFor(
        "8 responses without pause",
        () => client.received.filter((message) => message.requestId !== undefined).length >= 8,
      );
      expect(client.received.map((message) => message.exit?.value)).toEqual([
        "p1",
        "p2",
        "p3",
        "p4",
        "p5",
        "p6",
        "p7",
        "p8",
      ]);
      expect(ctx.connections[0]!.pause).toBe(0);
      expect(ctx.connections[0]!.resume).toBe(0);

      client.close();
      await waitForConnectionClosed(ctx, 0);
    });
  });

  test("Pong send failure after pause closes the socket explicitly", async () => {
    await withRealServer({ format: "json", maxInboundBacklog: 8 }, async (ctx) => {
      const client = connectJson(ctx.port, "holdTwoThrowPong");
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      client.send(Array.from({ length: 8 }, (_, i) => jsonRequest(i + 1, `f${i + 1}`)));
      client.send([{ _tag: "Ping" }]);

      const closed = await Promise.race([
        client.closed,
        sleep(5_000).then(() => {
          throw new Error("send failure after pause did not close the socket");
        }),
      ]);
      expect(closed.code).toBe(1011);
      expect(ctx.connections[0]!.pause).toBe(1);
      await waitForConnectionClosed(ctx, 0);
    });
  });

  test("JSON held backlog and mixed batch overshoot the soft high-water without stalling", async () => {
    await withRealServer({ format: "json", maxInboundBacklog: 8 }, async (ctx) => {
      const client = connectJson(ctx.port, "holdTwo");
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      client.send([1, 2, 3, 4, 5, 6].map((id) => jsonRequest(id, `pre${id}`)));
      client.send([
        jsonRequest(7, "mix7"),
        { _tag: "Ping" },
        jsonRequest(8, "mix8"),
        jsonRequest(9, "mix9"),
        { _tag: "Ping" },
        jsonRequest(10, "mix10"),
        jsonRequest(11, "mix11"),
        jsonRequest(12, "mix12"),
      ]);

      await waitFor(
        "12 ordered responses",
        () => client.received.filter((message) => message.requestId !== undefined).length >= 12,
      );
      const responses = client.received.filter((message) => message.requestId !== undefined);
      expect(responses.map((message) => message.requestId)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
      expect(responses.map((message) => message.exit?.value)).toEqual([
        "pre1",
        "pre2",
        "pre3",
        "pre4",
        "pre5",
        "pre6",
        "mix7",
        "mix8",
        "mix9",
        "mix10",
        "mix11",
        "mix12",
      ]);
      expect(client.received.filter((message) => message._tag === "Pong")).toHaveLength(2);
      expect(ctx.handled).toEqual([
        "pre1",
        "pre2",
        "pre3",
        "pre4",
        "pre5",
        "pre6",
        "mix7",
        "mix8",
        "mix9",
        "mix10",
        "mix11",
        "mix12",
      ]);
      expect(ctx.connections[0]!.pause).toBe(1);
      await waitFor("resume after backlog drains", () => ctx.connections[0]!.resume === 1);

      client.send([jsonRequest(13, "after-backlog")]);
      await waitFor("Echo after backlog", () =>
        client.received.some((message) => message.requestId === 13),
      );
      expect(client.received.find((message) => message.requestId === 13)?.exit?.value).toBe(
        "after-backlog",
      );

      client.close();
      await waitForConnectionClosed(ctx, 0);
    });
  });

  test("SchemaBinary all-Ping and mixed threshold frames stay live, continue with Echo, and close cleanly", async () => {
    await withRealServer({ format: "binary", maxInboundBacklog: 8 }, async (ctx) => {
      const client = connectBinary(ctx.port);
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      client.send(encodeBinaryFrame(Array.from({ length: 8 }, () => ({ _tag: "Ping" }))));
      await waitFor(
        "8 binary Pongs for all-Ping threshold frame",
        () => client.received.filter((message) => message._tag === "Pong").length >= 8,
      );
      expect(ctx.connections[0]!.pause).toBe(0);
      expect(ctx.connections[0]!.resume).toBe(0);

      client.send(encodeBinaryBatch(["after-all-pings"], 1));
      await waitFor("binary Echo after all-Ping threshold frame", () =>
        client.received.some((message) => message.requestId === 1),
      );
      expect(client.received.find((message) => message.requestId === 1)?.value).toBe(
        "after-all-pings",
      );

      client.send(
        encodeBinaryFrame([
          ...Array.from({ length: 7 }, () => ({ _tag: "Ping" })),
          binaryRequest(2, "after-mixed"),
        ]),
      );
      await waitFor(
        "binary mixed threshold frame reply",
        () =>
          client.received.filter((message) => message._tag === "Pong").length >= 15 &&
          client.received.some((message) => message.requestId === 2),
      );
      expect(client.received.find((message) => message.requestId === 2)?.value).toBe("after-mixed");
      expect(ctx.connections[0]!.pause).toBe(0);
      expect(ctx.connections[0]!.resume).toBe(0);

      client.send(encodeBinaryBatch(["before-close"], 3));
      await waitFor("binary Echo before close", () =>
        client.received.some((message) => message.requestId === 3),
      );
      expect(client.received.find((message) => message.requestId === 3)?.value).toBe(
        "before-close",
      );
      expect(ctx.handled).toEqual(["after-all-pings", "after-mixed", "before-close"]);

      client.close();
      await waitForConnectionClosed(ctx, 0);
    });
  });

  test("SchemaBinary held backlog and mixed batch overshoot the soft high-water without stalling", async () => {
    await withRealServer({ format: "binary", maxInboundBacklog: 8 }, async (ctx) => {
      const client = connectBinary(ctx.port, "holdTwo");
      await client.ready;
      await waitFor("server connection", () => ctx.connections[0]);

      client.send(encodeBinaryBatch(["pre1", "pre2", "pre3", "pre4", "pre5", "pre6"]));
      client.send(
        encodeBinaryFrame([
          binaryRequest(7, "mix7"),
          { _tag: "Ping" },
          binaryRequest(8, "mix8"),
          binaryRequest(9, "mix9"),
          { _tag: "Ping" },
          binaryRequest(10, "mix10"),
          binaryRequest(11, "mix11"),
          binaryRequest(12, "mix12"),
        ]),
      );

      await waitFor(
        "12 ordered binary responses",
        () => client.received.filter((message) => message.requestId !== undefined).length >= 12,
      );
      const responses = client.received.filter((message) => message.requestId !== undefined);
      expect(responses.map((message) => message.requestId)).toEqual([
        1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
      ]);
      expect(responses.map((message) => message.value)).toEqual([
        "pre1",
        "pre2",
        "pre3",
        "pre4",
        "pre5",
        "pre6",
        "mix7",
        "mix8",
        "mix9",
        "mix10",
        "mix11",
        "mix12",
      ]);
      expect(client.received.filter((message) => message._tag === "Pong")).toHaveLength(2);
      expect(ctx.handled).toEqual([
        "pre1",
        "pre2",
        "pre3",
        "pre4",
        "pre5",
        "pre6",
        "mix7",
        "mix8",
        "mix9",
        "mix10",
        "mix11",
        "mix12",
      ]);
      expect(ctx.connections[0]!.pause).toBe(1);
      await waitFor("binary resume after backlog drains", () => ctx.connections[0]!.resume === 1);

      client.send(encodeBinaryBatch(["after-backlog"], 13));
      await waitFor("binary Echo after backlog", () =>
        client.received.some((message) => message.requestId === 13),
      );
      expect(client.received.find((message) => message.requestId === 13)?.value).toBe(
        "after-backlog",
      );

      client.close();
      await waitForConnectionClosed(ctx, 0);
    });
  });
});
