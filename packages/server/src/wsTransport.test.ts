import { describe, expect, test } from "bun:test";
import type { TransportEvent } from "@takten/net";

import {
  ServerWsTransport,
  WS_CLOSE_GOING_AWAY,
  WS_CLOSE_POLICY_VIOLATION,
  type ServerSocketLike,
} from "./wsTransport";

describe("@takten/server ServerWsTransport two-phase broadcastClose & isolation (R15-2)", () => {
  test("broadcastClose(1012) calls socket.close on 100% of active peers in Phase 1 before any disconnect listener runs, and isolates throwing listeners across peers and listeners", () => {
    const events: Array<string> = [];
    const transport = new ServerWsTransport("room-r15-2");

    const makeSock = (name: string, throwOnClose = false): ServerSocketLike => ({
      sendBinary: () => 0,
      getBufferedAmount: () => 0,
      close(code, reason) {
        events.push(`close:${name}:${code}:${reason}`);
        if (throwOnClose) {
          throw new Error(`socket already closed for ${name}`);
        }
      },
    });

    const p1 = transport.attachSocket(makeSock("p1"), {
      playerId: "p1",
      role: "player",
      connectionGen: 1,
    });
    const p2 = transport.attachSocket(makeSock("p2", true), {
      playerId: "p2",
      role: "player",
      connectionGen: 1,
    });
    const p3 = transport.attachSocket(makeSock("p3"), {
      playerId: "p3",
      role: "player",
      connectionGen: 1,
    });

    // Listener 1 throws on peer #1; Listener 2 MUST still run on peer #1 AND both must run on peers #2 and #3!
    transport.onEvent((ev: TransportEvent) => {
      if (ev.type === "disconnect") {
        events.push(`L1:${ev.peer}:${ev.reason}`);
        if (ev.peer === p1) {
          throw new Error("boom in listener 1 for peer 1");
        }
      }
    });
    transport.onEvent((ev: TransportEvent) => {
      if (ev.type === "disconnect") {
        events.push(`L2:${ev.peer}:${ev.reason}`);
      }
    });

    transport.broadcastClose(1012, "service restart");

    expect(events).toEqual([
      "close:p1:1012:service restart",
      "close:p2:1012:service restart",
      "close:p3:1012:service restart",
      `L1:${p1}:service restart`,
      `L2:${p1}:service restart`,
      `L1:${p2}:service restart`,
      `L2:${p2}:service restart`,
      `L1:${p3}:service restart`,
      `L2:${p3}:service restart`,
    ]);
    expect(transport.resolvePeerAuth(p1!)).toBeUndefined();
    expect(transport.resolvePeerAuth(p2!)).toBeUndefined();
    expect(transport.resolvePeerAuth(p3!)).toBeUndefined();
  });

  test("truncates UTF-8 close reasons without exceeding 120 bytes or splitting surrogate pairs", () => {
    const transport = new ServerWsTransport("room-utf8");
    const closedReasons: Array<string> = [];
    const sock: ServerSocketLike = {
      sendBinary: () => 0,
      getBufferedAmount: () => 0,
      close(_code, reason) {
        if (reason !== undefined) closedReasons.push(reason);
      },
    };
    transport.attachSocket(sock, { playerId: "p1", role: "player", connectionGen: 1 });
    const emojiFlood = "🥚".repeat(50); // 4 bytes each -> 200 bytes
    transport.broadcastClose(1012, emojiFlood);

    expect(closedReasons).toHaveLength(1);
    const reasonBytes = new TextEncoder().encode(closedReasons[0]!).byteLength;
    expect(reasonBytes).toBeLessThanOrEqual(120);
    // Must remain valid UTF-8 with intact surrogate pairs (multiple of 4 bytes)
    expect(reasonBytes % 4).toBe(0);
  });

  test("enforces rate limit and binary-only frames with 1008 Policy Violation and rejects post-close attach", () => {
    let nowMs = 1_000;
    const closed: Array<{ readonly code?: number; readonly reason?: string }> = [];
    const transport = new ServerWsTransport("room-policy", {
      messagesPerSecond: 10,
      burst: 2,
      now: () => nowMs,
    });
    const mkSock = (): ServerSocketLike => ({
      sendBinary: () => 0,
      getBufferedAmount: () => 0,
      close(code, reason) {
        closed.push({ code, reason });
      },
    });

    const s1 = mkSock();
    transport.attachSocket(s1, { playerId: "p1", role: "player", connectionGen: 1 });
    transport.handleMessage(s1, Uint8Array.of(1));
    transport.handleMessage(s1, Uint8Array.of(2));
    // 3rd burst message at same timestamp trips token bucket -> 1008
    transport.handleMessage(s1, Uint8Array.of(3));
    expect(closed.at(-1)?.code).toBe(WS_CLOSE_POLICY_VIOLATION);

    const s2 = mkSock();
    transport.attachSocket(s2, { playerId: "p2", role: "player", connectionGen: 1 });
    transport.handleMessage(s2, "unexpected text frame");
    expect(closed.at(-1)?.code).toBe(WS_CLOSE_POLICY_VIOLATION);

    transport.close("done");
    const s3 = mkSock();
    const attached = transport.attachSocket(s3, {
      playerId: "p3",
      role: "player",
      connectionGen: 1,
    });
    expect(attached).toBeUndefined();
    expect(closed.at(-1)?.code).toBe(WS_CLOSE_GOING_AWAY);
  });
});
