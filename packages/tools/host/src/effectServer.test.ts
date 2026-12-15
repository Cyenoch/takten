import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Scope } from "effect";

import { acceptSocketUpgrade, ServerServiceKey } from "./index";
import { guardSocketOpenIfDisposed } from "./effectServer";

describe("effectServer Plan A (dual registries, dynamic subprotocol, async upgrade & Scope guards)", () => {
  test("allows HTTP route and WebSocket socket on the same path, and returns 426 for non-upgrade on socket-only path", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      const routeScope = yield* Scope.make();
      yield* serverService
        .route("/rpc", () => Response.json({ kind: "http-rpc" }), "http-rpc")
        .pipe(Scope.provide(routeScope));
      yield* serverService
        .socket<{ readonly sub: string }>(
          "/rpc",
          {
            upgrade: async (req) => {
              const proto = req.headers.get("sec-websocket-protocol");
              return acceptSocketUpgrade(
                { sub: proto ?? "none" },
                { protocol: proto ?? undefined },
              );
            },
            open: (sock) => sock.send(`ws-rpc:${sock.data.sub}`),
          },
          "ws-rpc",
        )
        .pipe(Scope.provide(routeScope));
      yield* serverService
        .socket<{ readonly room: string }>(
          "/rooms/*",
          {
            upgrade: (_req, path) => acceptSocketUpgrade({ room: path }),
            open: (sock) => sock.send(`room:${sock.data.room}`),
          },
          "ws-rooms",
        )
        .pipe(Scope.provide(routeScope));

      const httpRes = yield* Effect.promise(() => fetch(`${listening.url}rpc`, { method: "POST" }));
      expect(httpRes.status).toBe(200);
      expect(yield* Effect.promise(() => httpRes.json())).toEqual({ kind: "http-rpc" });

      const nonWsRoomRes = yield* Effect.promise(() => fetch(`${listening.url}rooms/alpha/ws`));
      expect(nonWsRoomRes.status).toBe(426);

      const wsRpcUrl = `${listening.url.replace("http://", "ws://")}rpc`;
      const rpcMsg = yield* Deferred.make<string>();
      const rpcProto = yield* Deferred.make<string>();
      const wsRpc = new WebSocket(wsRpcUrl, ["v2.bin"]);
      wsRpc.addEventListener("message", (ev) => {
        void Effect.runPromise(Deferred.succeed(rpcProto, wsRpc.protocol));
        void Effect.runPromise(Deferred.succeed(rpcMsg, String(ev.data)));
        wsRpc.close(1000, "done");
      });
      expect(yield* Deferred.await(rpcMsg).pipe(Effect.timeout("2 seconds"))).toBe("ws-rpc:v2.bin");
      expect(yield* Deferred.await(rpcProto).pipe(Effect.timeout("2 seconds"))).toBe("v2.bin");

      const wsRoomUrl = `${listening.url.replace("http://", "ws://")}rooms/alpha/ws`;
      const roomMsg = yield* Deferred.make<string>();
      const wsRoom = new WebSocket(wsRoomUrl);
      wsRoom.addEventListener("message", (ev) => {
        void Effect.runPromise(Deferred.succeed(roomMsg, String(ev.data)));
        wsRoom.close(1000, "done");
      });
      expect(yield* Deferred.await(roomMsg).pipe(Effect.timeout("2 seconds"))).toBe(
        "room:alpha/ws",
      );

      yield* Scope.close(routeScope, Exit.void);
      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("dynamic protocol undefined suppresses static handler.protocol and async upgrade can return Response", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      const wsScope = yield* Scope.make();
      yield* serverService
        .socket<{ readonly ok: boolean }>(
          "/auth-ws",
          {
            protocol: "static-proto",
            upgrade: async (req) => {
              const url = new URL(req.url);
              if (url.searchParams.get("bad") === "1") {
                return Response.json(
                  { _tag: "TicketError", detail: "bad ticket" },
                  { status: 401, headers: { "Cache-Control": "no-store" } },
                );
              }
              return acceptSocketUpgrade({ ok: true }, { protocol: undefined });
            },
            open: (sock) => sock.send("authed"),
          },
          "auth-ws",
        )
        .pipe(Scope.provide(wsScope));

      // Non-101 Response returned from async upgrade preserves status & JSON body.
      const rejected = yield* Effect.promise(() =>
        fetch(`${listening.url}auth-ws?bad=1`, {
          headers: {
            Upgrade: "websocket",
            Connection: "Upgrade",
            "Sec-WebSocket-Version": "13",
            "Sec-WebSocket-Key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
              "base64",
            ),
          },
        }),
      );
      expect(rejected.status).toBe(401);
      expect(yield* Effect.promise(() => rejected.json())).toEqual({
        _tag: "TicketError",
        detail: "bad ticket",
      });

      // Dynamic `protocol: undefined` suppresses static `handler.protocol`:
      // 1) When client proposes no subprotocol, server omits header (`ws.protocol === ""`).
      const gotMsg = yield* Deferred.make<string>();
      const gotProto = yield* Deferred.make<string>();
      const ws = new WebSocket(`${listening.url.replace("http://", "ws://")}auth-ws`);
      ws.addEventListener("message", (ev) => {
        void Effect.runPromise(Deferred.succeed(gotProto, ws.protocol));
        void Effect.runPromise(Deferred.succeed(gotMsg, String(ev.data)));
        ws.close(1000, "bye");
      });
      expect(yield* Deferred.await(gotMsg).pipe(Effect.timeout("2 seconds"))).toBe("authed");
      expect(yield* Deferred.await(gotProto).pipe(Effect.timeout("2 seconds"))).toBe("");

      // 2) When client proposes ["alpha", "beta"] and handler omits static `handler.protocol`,
      //    server does NOT force "static-proto".
      const gotProto2 = yield* Deferred.make<string>();
      const ws2 = new WebSocket(`${listening.url.replace("http://", "ws://")}auth-ws`, [
        "alpha",
        "beta",
      ]);
      ws2.addEventListener("open", () => {
        void Effect.runPromise(Deferred.succeed(gotProto2, ws2.protocol));
        ws2.close(1000, "bye");
      });
      expect(yield* Deferred.await(gotProto2).pipe(Effect.timeout("2 seconds"))).not.toBe(
        "static-proto",
      );

      yield* Scope.close(wsScope, Exit.void);
      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("aborts in-flight async upgrade on scope close and calls abortUpgrade without calling bunServer.upgrade or open", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      const entered = yield* Deferred.make<void>();
      const gate = Promise.withResolvers<void>();
      const abortedSignals: boolean[] = [];
      const abortedPayloads: Array<{ readonly id: string }> = [];
      let openCount = 0;

      const wsScope = yield* Scope.make();
      yield* serverService
        .socket<{ readonly id: string }>(
          "/slow-ws",
          {
            upgrade: async (_req, _path, signal) => {
              signal.addEventListener("abort", () => {
                abortedSignals.push(true);
              });
              void Effect.runPromise(Deferred.succeed(entered, undefined));
              await gate.promise;
              return acceptSocketUpgrade({ id: "upstream-conn-1" });
            },
            abortUpgrade: (data) => {
              abortedPayloads.push(data);
            },
            open: () => {
              openCount += 1;
            },
          },
          "slow-ws",
        )
        .pipe(Scope.provide(wsScope));

      const responsePromise = fetch(`${listening.url}slow-ws`, {
        headers: {
          Upgrade: "websocket",
          Connection: "Upgrade",
          "Sec-WebSocket-Version": "13",
          "Sec-WebSocket-Key": Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString(
            "base64",
          ),
        },
      });

      yield* Deferred.await(entered).pipe(Effect.timeout("2 seconds"));

      // Close route scope while async upgrade is still suspended.
      yield* Scope.close(wsScope, Exit.void);
      expect(abortedSignals).toEqual([true]);

      // Release upgrade latch after scope closed -> must call abortUpgrade, never open, and return 503.
      gate.resolve();
      const res = yield* Effect.promise(() => responsePromise);
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("1");
      expect(yield* Effect.promise(() => res.json())).toEqual({
        error: "route_reloading",
        retryAfterMs: 200,
      });
      expect(abortedPayloads).toEqual([{ id: "upstream-conn-1" }]);
      expect(openCount).toBe(0);

      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("calls abortUpgrade when bunServer.upgrade returns false and passes close code/reason", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      const abortedPayloads: Array<{ readonly token: string }> = [];
      const closedWith = yield* Deferred.make<{ readonly code: number; readonly reason: string }>();

      const wsScope = yield* Scope.make();
      yield* serverService
        .socket<{ readonly token: string }>(
          "/check-abort",
          {
            upgrade: () => acceptSocketUpgrade({ token: "pending-1" }),
            abortUpgrade: (data) => {
              abortedPayloads.push(data);
            },
            close: (_sock, code, reason) => {
              void Effect.runPromise(Deferred.succeed(closedWith, { code, reason }));
            },
          },
          "check-abort",
        )
        .pipe(Scope.provide(wsScope));

      // Missing Sec-WebSocket-Key makes bunServer.upgrade return false -> must call abortUpgrade and return 426.
      const badUpgrade = yield* Effect.promise(() =>
        fetch(`${listening.url}check-abort`, {
          headers: { Upgrade: "websocket", Connection: "Upgrade" },
        }),
      );
      expect(badUpgrade.status).toBe(426);
      expect(abortedPayloads).toEqual([{ token: "pending-1" }]);

      // Real client close propagates exact code & reason.
      const opened = yield* Deferred.make<void>();
      const ws = new WebSocket(`${listening.url.replace("http://", "ws://")}check-abort`);
      ws.addEventListener("open", () => {
        void Effect.runPromise(Deferred.succeed(opened, undefined));
        ws.close(4002, "leave-room");
      });
      yield* Deferred.await(opened).pipe(Effect.timeout("2 seconds"));
      expect(yield* Deferred.await(closedWith).pipe(Effect.timeout("2 seconds"))).toEqual({
        code: 4002,
        reason: "leave-room",
      });

      yield* Scope.close(wsScope, Exit.void);
      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("calls abortUpgrade once and returns 502 on invalid subprotocol without calling bunServer.upgrade", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      const aborted: string[] = [];
      let openCount = 0;

      const wsScope = yield* Scope.make();
      yield* serverService
        .socket<{ readonly tag: string }>(
          "/bad-proto",
          {
            upgrade: (req) => {
              const mode = new URL(req.url).searchParams.get("mode");
              return acceptSocketUpgrade(
                { tag: mode ?? "x" },
                { protocol: mode === "crlf" ? "v1\r\nX-Inject: 1" : "bad proto" },
              );
            },
            abortUpgrade: (data) => {
              aborted.push(data.tag);
            },
            open: () => {
              openCount += 1;
            },
          },
          "bad-proto",
        )
        .pipe(Scope.provide(wsScope));

      for (const mode of ["space", "crlf"]) {
        const res = yield* Effect.promise(() =>
          fetch(`${listening.url}bad-proto?mode=${mode}`, {
            headers: {
              Upgrade: "websocket",
              Connection: "Upgrade",
              "Sec-WebSocket-Version": "13",
              "Sec-WebSocket-Key": Buffer.from("0123456789abcdef").toString("base64"),
            },
          }),
        );
        expect(res.status).toBe(502);
      }
      expect(aborted).toEqual(["space", "crlf"]);
      expect(openCount).toBe(0);

      yield* Scope.close(wsScope, Exit.void);
      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("isolates socket scope finalizer errors so one throwing handler does not block closing remaining sockets or aborts", async () => {
    const program = Effect.gen(function* () {
      const serverService = yield* ServerServiceKey;
      const serverScope = yield* Scope.make();
      const listening = yield* serverService
        .listen({ port: 0, hostname: "127.0.0.1" })
        .pipe(Scope.provide(serverScope));

      const wsScope = yield* Scope.make();
      const firstOpened = yield* Deferred.make<void>();
      const secondClosed = yield* Deferred.make<number>();

      yield* serverService
        .socket<{ readonly index: number }>(
          "/iso/*",
          {
            upgrade: (_req, rest) => ({ index: Number(rest) }),
            close: (sock, code) => {
              if (sock.data.index === 1) {
                throw new Error("boom in close #1");
              }
              void Effect.runPromise(Deferred.succeed(secondClosed, code));
            },
          },
          "iso",
        )
        .pipe(Scope.provide(wsScope));

      const ws1 = new WebSocket(`${listening.url.replace("http://", "ws://")}iso/1`);
      ws1.addEventListener(
        "open",
        () => void Effect.runPromise(Deferred.succeed(firstOpened, undefined)),
      );
      yield* Deferred.await(firstOpened).pipe(Effect.timeout("2 seconds"));

      const secondOpened = yield* Deferred.make<void>();
      const ws2 = new WebSocket(`${listening.url.replace("http://", "ws://")}iso/2`);
      ws2.addEventListener(
        "open",
        () => void Effect.runPromise(Deferred.succeed(secondOpened, undefined)),
      );
      yield* Deferred.await(secondOpened).pipe(Effect.timeout("2 seconds"));

      yield* Scope.close(wsScope, Exit.void);
      expect(yield* Deferred.await(secondClosed).pipe(Effect.timeout("2 seconds"))).toBe(1001);

      ws1.close();
      ws2.close();
      yield* Scope.close(serverScope, Exit.void);
    }).pipe(Effect.provide(ServerServiceKey.layer));

    await Effect.runPromise(program);
  });

  test("Guard #4 runs abortUpgrade and closes peer with 1001 when route is disposed before open", () => {
    const aborted: string[] = [];
    const closes: Array<{
      readonly code: number | undefined;
      readonly reason: string | undefined;
    }> = [];
    const handled = guardSocketOpenIfDisposed({
      data: {
        route: {
          disposed: true,
          handler: {
            upgrade: () => ({ id: "x" }),
            abortUpgrade: (data) => aborted.push((data as { readonly id: string }).id),
          },
        },
        data: { id: "late-peer" },
      },
      close: (code, reason) => closes.push({ code, reason }),
    });
    expect(handled).toBe(true);
    expect(aborted).toEqual(["late-peer"]);
    expect(closes).toEqual([{ code: 1001, reason: "the plugin was unloaded" }]);
  });
});
