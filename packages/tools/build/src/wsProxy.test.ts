import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import net from "node:net";
import type { EffectSocket } from "@takten/tools-host";

import { RoomDevController } from "./roomDev";
import { upgradeUpstreamWebSocket, WsUpstreamBridge } from "./wsProxy";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    await fn();
  }
});

function buildServerFrame(
  opcode: number,
  payload: Uint8Array,
  options: { readonly fin?: boolean; readonly mask?: Uint8Array } = {},
): Buffer {
  const finBit = options.fin === false ? 0x00 : 0x80;
  const maskedBit = options.mask ? 0x80 : 0x00;
  const len = payload.byteLength;
  const header: number[] = [finBit | (opcode & 0x0f)];
  if (len < 126) {
    header.push(maskedBit | len);
  } else if (len <= 0xffff) {
    header.push(maskedBit | 126, (len >> 8) & 0xff, len & 0xff);
  } else {
    const ext = Buffer.allocUnsafe(9);
    ext[0] = maskedBit | 127;
    ext.writeBigUInt64BE(BigInt(len), 1);
    const out = Buffer.concat([Buffer.from(header), ext, payload]);
    return out;
  }
  const headBuf = Buffer.from(header);
  if (!options.mask) {
    return Buffer.concat([headBuf, payload]);
  }
  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i++) {
    maskedPayload[i] = payload[i]! ^ options.mask[i & 3]!;
  }
  return Buffer.concat([headBuf, options.mask, maskedPayload]);
}

function decodeClientMaskedFrame(raw: Buffer):
  | {
      readonly fin: boolean;
      readonly opcode: number;
      readonly payload: Buffer;
    }
  | undefined {
  if (raw.byteLength < 2) return undefined;
  const b0 = raw[0]!;
  const b1 = raw[1]!;
  const masked = (b1 & 0x80) !== 0;
  let len = b1 & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (raw.byteLength < 4) return undefined;
    len = raw.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (raw.byteLength < 10) return undefined;
    len = Number(raw.readBigUInt64BE(2));
    offset = 10;
  }
  const need = offset + (masked ? 4 : 0) + len;
  if (raw.byteLength < need) return undefined;
  let payload = raw.subarray(offset + (masked ? 4 : 0), need);
  if (masked) {
    const mask = raw.subarray(offset, offset + 4);
    const out = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      out[i] = payload[i]! ^ mask[i & 3]!;
    }
    payload = out;
  }
  return { fin: (b0 & 0x80) !== 0, opcode: b0 & 0x0f, payload };
}

async function makeSocketPair(): Promise<{
  readonly clientSide: net.Socket;
  readonly serverSide: net.Socket;
}> {
  const server = net.createServer();
  await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
  cleanups.push(() => {
    server.close();
  });
  const port = (server.address() as net.AddressInfo).port;
  const connPromise = new Promise<net.Socket>((res) => server.once("connection", res));
  const clientSide = net.connect(port, "127.0.0.1");
  const serverSide = await connPromise;
  cleanups.push(() => {
    clientSide.destroy();
    serverSide.destroy();
  });
  return { clientSide, serverSide };
}

function attachCollector(bridge: WsUpstreamBridge) {
  const messages: Array<string | Uint8Array> = [];
  const closes: Array<{ readonly code: number | undefined; readonly reason: string | undefined }> =
    [];
  const fakeSocket: EffectSocket<WsUpstreamBridge> = {
    data: bridge,
    send: (msg) => {
      messages.push(msg);
    },
    close: (code, reason) => {
      closes.push({ code, reason });
    },
  };
  bridge.attachClient(fakeSocket);
  return { messages, closes };
}

async function connectPeer(
  room: RoomDevController,
  peer: "A" | "B",
  identity: { subjectId: string; seat: number; roomId?: string; roomIncarnation?: string },
  id = crypto.randomUUID(),
) {
  const { clientSide } = await makeSocketPair();
  const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () =>
    room.unregisterPeerBridge(peer, bridge),
  );
  const { closes } = attachCollector(bridge);
  const admission = { roomId: "match", roomIncarnation: "same", ...identity };
  const accepted = room.registerPeerBridge(room.generation, peer, bridge, id, admission);
  const report = {
    generation: room.generation,
    round: room.round,
    peer,
    connectionId: id,
    roomIncarnation: admission.roomIncarnation,
  };
  return { bridge, report, accepted, closes };
}

test("a paired rematch waits for both players and both bridge closures, with revocable consent", async () => {
  const room = new RoomDevController();
  room.setPublicOrigin("http://127.0.0.1:3100");
  room.activateGeneration(room.generation);
  cleanups.push(() => room.dispose());
  const a = await connectPeer(room, "A", { subjectId: "alice", seat: 0 });
  const b = await connectPeer(room, "B", { subjectId: "bob", seat: 1 });
  for (const [seat, { report }] of [a, b].entries()) {
    const evidence = { ...report, seat, protocol: "takten.v1", baselineInstalled: true };
    for (const phase of ["loading", "ready", "playing"] as const) {
      expect(
        room.reportPeerStatus({ ...evidence, phase, startMapped: phase === "playing" }).ok,
      ).toBe(true);
    }
  }
  a.bridge.closeFromDisconnect();
  expect(room.status().peers.A.phase).toBe("reconnecting");
  expect(
    room.reportPeerStatus({ ...a.report, connectionId: "obsolete", phase: "settled" }).ok,
  ).toBe(false);
  expect(room.reportPeerStatus({ ...a.report, phase: "settled", roomIncarnation: "old" }).ok).toBe(
    false,
  );
  for (const evidence of [
    { seat: 1 },
    { roomId: "another" },
    { protocol: "wrong" },
    { subjectId: "bob" },
  ]) {
    expect(room.reportPeerStatus({ ...a.report, phase: "settled", ...evidence }).ok).toBe(false);
  }
  const vote = { phase: "waiting", requestId: 1, pool: "duel" } as const;
  expect(room.reportPeerStatus({ ...a.report, ...vote }).ok).toBe(false);
  expect(room.reportPeerStatus({ ...a.report, phase: "settled" }).ok).toBe(true);
  expect(room.reportPeerStatus({ ...a.report, ...vote }).ok).toBe(true);
  expect(room.status().peers).toMatchObject({ A: { phase: "waiting" }, B: { phase: "playing" } });
  const lateResume = await connectPeer(room, "A", { subjectId: "alice", seat: 0 });
  expect(lateResume.accepted).toBe(false);
  expect(room.activeBridgeCount()).toBe(1);
  const withdraw = { ...a.report, phase: "withdrawn", requestId: 1 } as const;
  expect(room.reportPeerStatus(withdraw).ok).toBe(true);
  expect(room.reportPeerStatus({ ...a.report, ...vote }).ok).toBe(false);
  expect(room.reportPeerStatus({ ...b.report, phase: "settled" }).ok).toBe(true);
  expect(room.reportPeerStatus({ ...b.report, ...vote }).ok).toBe(true);
  expect(room.status().peers).toMatchObject({ A: { phase: "settled" }, B: { phase: "waiting" } });
  expect(room.reportPeerStatus({ ...a.report, ...vote, requestId: 2 }).ok).toBe(true);
  expect(room.reportPeerStatus(withdraw).ok).toBe(false);
  expect(room.reportPeerStatus({ ...a.report, phase: "settled" }).ok).toBe(true);
  expect(room.status().round).toBe(1);
  expect(b.bridge.isOpen).toBe(true);
  b.bridge.closeFromDisconnect();
  expect(room.status()).toMatchObject({
    generation: a.report.generation,
    round: 2,
    peers: { A: { phase: "connecting" }, B: { phase: "connecting" } },
  });
  expect(room.reportPeerStatus(withdraw).ok).toBe(false);
  expect(
    room.reportPeerStatus({ generation: room.generation, round: 1, peer: "B", phase: "failed" }).ok,
  ).toBe(false);
  const next = await connectPeer(room, "A", {
    subjectId: "alice",
    seat: 1,
    roomIncarnation: "next",
  });
  expect(next.accepted).toBe(true);
  const second = await connectPeer(room, "B", {
    subjectId: "bob",
    seat: 0,
    roomIncarnation: "next",
  });
  expect(second.accepted).toBe(true);
  room.unregisterPeerBridge("A", a.bridge);
  expect(room.activeBridgeCount()).toBe(2);
  expect(
    room.reportPeerStatus({
      ...next.report,
      phase: "playing",
      seat: 1,
      protocol: "takten.v1",
      baselineInstalled: true,
      startMapped: true,
    }).ok,
  ).toBe(false);
  expect(room.status().peers.A.phase).toBe("admitting");
});

test("different pools decline both requests and a new matching pair can proceed", async () => {
  const room = new RoomDevController();
  room.setPublicOrigin("http://127.0.0.1:3100");
  room.activateGeneration(room.generation);
  cleanups.push(() => room.dispose());
  const a = await connectPeer(room, "A", { subjectId: "alice", seat: 0 });
  const b = await connectPeer(room, "B", { subjectId: "bob", seat: 1 });
  for (const { bridge, report } of [a, b]) {
    bridge.closeFromDisconnect();
    expect(room.reportPeerStatus({ ...report, phase: "settled" }).ok).toBe(true);
  }
  const first = { ...a.report, phase: "waiting", pool: "pair/α", requestId: 12 } as const;
  const second = { ...b.report, phase: "waiting", pool: "pair/β", requestId: 4 } as const;
  expect(room.reportPeerStatus({ ...a.report, phase: "waiting", requestId: 12 }).ok).toBe(false);
  expect(room.reportPeerStatus(first).ok).toBe(true);
  expect(room.reportPeerStatus({ ...first, requestId: 13, pool: second.pool }).ok).toBe(false);
  expect(room.reportPeerStatus(second).ok).toBe(true);
  expect(room.status()).toMatchObject({
    round: 1,
    peers: { A: { phase: "settled" }, B: { phase: "settled" } },
  });
  expect(JSON.stringify(room.status())).not.toContain("pair/");
  expect(room.reportPeerStatus({ ...first, requestId: 13, pool: second.pool }).ok).toBe(true);
  expect(room.reportPeerStatus(second).ok).toBe(false);
  expect(room.reportPeerStatus({ ...a.report, phase: "withdrawn", requestId: 12 }).ok).toBe(false);
  expect(room.round).toBe(1);
  expect(room.reportPeerStatus({ ...second, requestId: 5 }).ok).toBe(true);
  expect(room.round).toBe(2);
});

test("a confirmed cancellation frees a provisional seat for either player in the same round", async () => {
  const room = new RoomDevController();
  room.setPublicOrigin("http://127.0.0.1:3100");
  room.activateGeneration(room.generation);
  cleanups.push(() => room.dispose());
  const a = await connectPeer(room, "A", { subjectId: "alice", seat: 0 });
  const cancel = { ...a.report, phase: "cancelled" } as const;
  expect(
    room.reportPeerStatus({ ...a.report, phase: "loading", seat: 0, protocol: "takten.v1" }).ok,
  ).toBe(true);
  for (const wrong of [
    { connectionId: "obsolete" },
    { roomIncarnation: "elsewhere" },
    { subjectId: "bob" },
    { protocol: "wrong" },
    { seat: 1 },
    { round: 2 },
  ]) {
    expect(room.reportPeerStatus({ ...cancel, ...wrong }).ok).toBe(false);
  }
  expect(a.bridge.isOpen).toBe(true);
  a.bridge.closeFromDisconnect();
  expect(room.status().peers.A.phase).toBe("reconnecting");
  expect(room.reportPeerStatus(cancel).ok).toBe(true);
  expect(room.status().peers.A).toEqual({ phase: "authenticated" });
  const b = await connectPeer(room, "B", { subjectId: "bob", seat: 0 });
  const queued = await connectPeer(room, "A", { subjectId: "alice", seat: 1 });
  expect(b.accepted && queued.accepted).toBe(true);
  expect(room.reportPeerStatus(cancel).ok).toBe(false);
  expect(room.activeBridgeCount()).toBe(2);
  expect(room.reportPeerStatus({ ...queued.report, phase: "cancelled" }).ok).toBe(true);
  expect(queued.bridge.isOpen).toBe(false);
  expect(b.bridge.isOpen).toBe(true);
  expect(room.round).toBe(1);
  expect((await connectPeer(room, "A", { subjectId: "stranger", seat: 1 })).accepted).toBe(false);
  expect(room.lifecycle).toBe("failed");
});

function openPairedRoom() {
  const room = new RoomDevController();
  room.setPublicOrigin("http://127.0.0.1:3100");
  room.activateGeneration(room.generation);
  cleanups.push(() => room.dispose());
  return room;
}

test("a refused reconnect can release its provisional seat without reviving the old socket", async () => {
  const room = openPairedRoom();
  const player = { subjectId: "alice", seat: 0 };
  const first = await connectPeer(room, "A", player);
  expect(
    room.reportPeerStatus({ ...first.report, phase: "loading", seat: 0, protocol: "takten.v1" }).ok,
  ).toBe(true);
  first.bridge.closeFromDisconnect();
  const next = await connectPeer(room, "B", { subjectId: "bob", seat: 0 });
  const retry = { ...first.report, connectionId: crypto.randomUUID() };
  expect(room.reportPeerStatus({ ...retry, phase: "admitting" }).ok).toBe(true);
  expect(room.status().peers.A).toMatchObject({ phase: "reconnecting", seat: 0 });
  expect(room.reportPeerStatus({ ...first.report, phase: "admitting" }).ok).toBe(false);
  expect(room.reportPeerStatus({ ...first.report, phase: "cancelled" }).ok).toBe(false);
  expect(room.reportPeerStatus({ ...retry, phase: "cancelled" }).ok).toBe(true);
  expect(await next.accepted).toBe(true);
  expect((await connectPeer(room, "A", player, retry.connectionId)).accepted).toBe(false);
  expect(room.activeBridgeCount("B")).toBe(1);
});

test("a reconnected bridge can close before the view observes open, in either registration order", async () => {
  for (const reportFirst of [true, false]) {
    const room = openPairedRoom();
    const player = { subjectId: "alice", seat: 0 };
    const first = await connectPeer(room, "A", player);
    first.bridge.closeFromDisconnect();
    const retry = {
      ...first.report,
      connectionId: crypto.randomUUID(),
      phase: "admitting",
    } as const;
    if (reportFirst) expect(room.reportPeerStatus(retry).ok).toBe(true);
    const second = await connectPeer(room, "A", player, retry.connectionId);
    expect(second.accepted).toBe(true);
    if (!reportFirst) expect(room.reportPeerStatus(retry).ok).toBe(true);
    expect(room.reportPeerStatus({ ...retry, connectionId: crypto.randomUUID() }).ok).toBe(false);
    second.bridge.closeFromDisconnect();
    expect(room.reportPeerStatus({ ...first.report, phase: "settled" }).ok).toBe(false);
    expect(room.reportPeerStatus({ ...retry, phase: "settled" }).ok).toBe(true);
    expect(
      room.reportPeerStatus({ ...retry, phase: "waiting", requestId: 1, pool: "duel" }).ok,
    ).toBe(true);
    expect(room.status().peers.A).toMatchObject({ phase: "waiting", seat: 0 });
  }
});

test("a reassigned seat waits for the previous reservation's exact cancellation", async () => {
  const room = openPairedRoom();
  const a = await connectPeer(room, "A", { subjectId: "alice", seat: 1 });
  const b = await connectPeer(room, "B", { subjectId: "bob", seat: 2 });
  const cancelA = { ...a.report, phase: "cancelled" } as const;
  const cancelB = { ...b.report, phase: "cancelled" } as const;
  expect(
    room.reportPeerStatus({ ...a.report, phase: "loading", seat: 1, protocol: "takten.v1" }).ok,
  ).toBe(true);
  expect(room.reportPeerStatus(cancelB).ok).toBe(true);
  a.bridge.closeFromDisconnect();
  const next = await connectPeer(room, "B", { subjectId: "bob", seat: 1 });
  expect(room.lifecycle).toBe("ready");
  expect(room.reportPeerStatus({ ...next.report, phase: "admitting" }).ok).toBe(true);
  expect(room.status().peers).toMatchObject({
    A: { phase: "reconnecting", seat: 1 },
    B: { phase: "admitting" },
  });
  for (const stale of [
    cancelB,
    { ...cancelA, roomIncarnation: "other" },
    { ...cancelA, roomId: "other" },
    { ...cancelA, connectionId: "previous" },
    { ...cancelA, generation: "previous" },
    { ...cancelA, round: 2 },
    { ...cancelA, seat: 2 },
    { ...cancelA, subjectId: "bob" },
    { ...cancelA, protocol: "wrong" },
  ]) {
    expect(room.reportPeerStatus(stale).ok).toBe(false);
    expect(room.activeBridgeCount()).toBe(0);
  }
  expect(room.reportPeerStatus(cancelA).ok).toBe(true);
  expect(await next.accepted).toBe(true);
  expect(room.activeBridgeCount("B")).toBe(1);
  const retry = await connectPeer(room, "A", { subjectId: "alice", seat: 2 });
  expect(retry.accepted).toBe(true);
  for (const old of [a, b]) {
    room.unregisterPeerBridge(old.report.peer, old.bridge);
    expect(room.reportPeerStatus({ ...old.report, phase: "cancelled" }).ok).toBe(false);
  }
  for (const [seat, player] of [
    [1, next],
    [2, retry],
  ] as const) {
    const evidence = { ...player.report, seat, protocol: "takten.v1", baselineInstalled: true };
    for (const phase of ["loading", "ready", "playing"] as const)
      expect(room.reportPeerStatus({ ...evidence, phase, startMapped: true }).ok).toBe(true);
  }
  expect(room.activeBridgeCount()).toBe(2);
  expect(room.round).toBe(1);
});

test("a disconnected reservation can still recover or settle while another upgrade waits", async () => {
  for (const decision of ["recover", "settle", "withdraw", "restart"] as const) {
    const room = openPairedRoom();
    const holder = { subjectId: "alice", seat: 1 };
    const a = await connectPeer(room, "A", holder);
    a.bridge.closeFromDisconnect();
    const b = await connectPeer(room, "B", { subjectId: "bob", seat: 1 });
    expect(room.activeBridgeCount()).toBe(0);
    const cancel = { ...b.report, phase: "cancelled" } as const;
    expect(room.reportPeerStatus({ ...cancel, roomIncarnation: "different" }).ok).toBe(false);
    expect(room.reportPeerStatus({ ...b.report, phase: "settled" }).ok).toBe(false);
    if (decision === "settle") {
      expect(room.reportPeerStatus({ ...a.report, phase: "settled" }).ok).toBe(true);
      expect(room.status().peers.A.phase).toBe("settled");
    } else if (decision === "restart") {
      room.activateGeneration(room.beginGeneration());
    } else {
      if (decision === "withdraw") expect(room.reportPeerStatus(cancel).ok).toBe(true);
      const resumed = await connectPeer(room, "A", holder);
      expect(resumed.accepted).toBe(true);
      expect(resumed.bridge.isOpen).toBe(true);
    }
    expect(await b.accepted).toBe(false);
    expect(b.bridge.isOpen).toBe(false);
    expect(room.reportPeerStatus({ ...a.report, phase: "cancelled" }).ok).toBe(false);
    expect(room.activeBridgeCount("B")).toBe(0);
    expect(room.lifecycle).toBe("ready");
  }
});

test("a closed bridge cannot excuse a different room, duplicate subject or locked seat", async () => {
  for (const { locked, ...conflict } of [
    { locked: false, roomId: "other" },
    { locked: false, roomIncarnation: "other" },
    { locked: false, subjectId: "alice" },
    { locked: true },
  ]) {
    const room = openPairedRoom();
    const a = await connectPeer(room, "A", { subjectId: "alice", seat: 1 });
    if (locked) {
      const evidence = { ...a.report, seat: 1, protocol: "takten.v1", baselineInstalled: true };
      for (const phase of ["loading", "ready"] as const) {
        expect(room.reportPeerStatus({ ...evidence, phase }).ok).toBe(true);
      }
    }
    a.bridge.closeFromDisconnect();
    const b = await connectPeer(room, "B", { subjectId: "bob", seat: 1, ...conflict });
    expect(b.accepted).toBe(false);
    expect(b.bridge.isOpen).toBe(false);
    expect(room.lifecycle).toBe("failed");
  }
});

test("two simultaneous attempts cannot both wait for the same reservation", async () => {
  const room = openPairedRoom();
  const a = await connectPeer(room, "A", { subjectId: "alice", seat: 1 });
  a.bridge.closeFromDisconnect();
  const replacement = { subjectId: "bob", seat: 1 };
  const first = await connectPeer(room, "B", replacement);
  const second = await connectPeer(room, "B", replacement);
  expect(second.accepted).toBe(false);
  expect(await first.accepted).toBe(false);
  expect(first.bridge.isOpen || second.bridge.isOpen).toBe(false);
  expect(room.lifecycle).toBe("failed");
});

test("the upgrade deadline, client abort and upstream close discard only the waiting bridge", async () => {
  for (const stop of ["timeout", "abort", "drop"] as const) {
    const room = openPairedRoom();
    const a = await connectPeer(room, "A", { subjectId: "alice", seat: 1 });
    a.bridge.closeFromDisconnect();
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(request, server) {
        return server.upgrade(request) ? undefined : new Response(null, { status: 426 });
      },
      websocket: { message() {} },
    });
    cleanups.push(() => server.stop(true));
    const abort = new AbortController();
    const started = Promise.withResolvers<void>();
    const id = crypto.randomUUID();
    const result = upgradeUpstreamWebSocket({
      request: new Request("http://localhost/rooms/match/ws"),
      upstreamOrigin: server.url.origin,
      signal: AbortSignal.any([room.signal, abort.signal]),
      isStale: () => !room.isAdmissionReady("B", id),
      timeoutMs: stop === "timeout" ? 250 : 3000,
      registerBridge(bridge) {
        started.resolve();
        return room.registerPeerBridge(room.generation, "B", bridge, id, {
          subjectId: "bob",
          roomId: "match",
          roomIncarnation: "same",
          seat: 1,
        });
      },
      unregisterBridge: (bridge) => room.unregisterPeerBridge("B", bridge),
    });
    await started.promise;
    expect(room.activeBridgeCount()).toBe(0);
    if (stop === "abort") abort.abort();
    if (stop === "drop") await server.stop(true);
    const outcome = await result;
    expect(outcome).toBeInstanceOf(Response);
    expect((outcome as Response).status).toBe(stop === "abort" ? 503 : 502);
    expect(room.reportPeerStatus({ ...a.report, phase: "cancelled" }).ok).toBe(true);
    expect(room.activeBridgeCount()).toBe(0);
    expect((await connectPeer(room, "B", { subjectId: "bob", seat: 1 })).accepted).toBe(true);
  }
});

test("a cancelled handshake cannot take a seat or invalidate a later connection", async () => {
  const room = new RoomDevController();
  room.setPublicOrigin("http://127.0.0.1:3100");
  room.activateGeneration(room.generation);
  cleanups.push(() => room.dispose());
  const start = {
    generation: room.generation,
    round: room.round,
    peer: "A",
    phase: "admitting",
    connectionId: crypto.randomUUID(),
  } as const;
  const cancel = { ...start, phase: "cancelled", roomIncarnation: "same" } as const;
  const player = { subjectId: "alice", seat: 0 };
  expect(room.reportPeerStatus(cancel).ok).toBe(false);
  expect(room.reportPeerStatus(start).ok).toBe(true);
  expect(room.reportPeerStatus({ ...cancel, connectionId: "obsolete" }).ok).toBe(false);
  expect(room.reportPeerStatus(cancel).ok).toBe(true);
  expect(room.reportPeerStatus(start).ok).toBe(false);
  expect(room.status().peers.A.phase).toBe("authenticated");
  const retry = { ...start, connectionId: crypto.randomUUID() };
  expect(room.reportPeerStatus(retry).ok).toBe(true);
  const registered = await connectPeer(room, "A", player, retry.connectionId);
  expect(registered.accepted).toBe(true);
  expect(room.reportPeerStatus(cancel).ok).toBe(false);
  expect(room.reportPeerStatus({ ...registered.report, phase: "cancelled" }).ok).toBe(true);
  expect(registered.bridge.isOpen).toBe(false);
  const next = await connectPeer(room, "A", { ...player, seat: 1 });
  expect(next.accepted).toBe(true);
  for (const { connectionId } of [start, retry]) {
    expect((await connectPeer(room, "A", player, connectionId)).accepted).toBe(false);
    expect(next.bridge.isOpen).toBe(true);
  }
  expect(room.lifecycle).toBe("ready");
});

test("a live roster stays bound after a disconnect and through a replacement handshake", async () => {
  const room = new RoomDevController();
  room.setPublicOrigin("http://127.0.0.1:3100");
  room.activateGeneration(room.generation);
  cleanups.push(() => room.dispose());
  const player = { subjectId: "alice", seat: 0 };
  const a = await connectPeer(room, "A", player);
  const b = await connectPeer(room, "B", { subjectId: "bob", seat: 1 });
  for (const phase of ["loading", "ready", "playing"] as const) {
    expect(
      room.reportPeerStatus({
        ...a.report,
        phase,
        seat: 0,
        protocol: "takten.v1",
        baselineInstalled: true,
        startMapped: true,
      }).ok,
    ).toBe(true);
    if (phase === "ready")
      expect(room.reportPeerStatus({ ...b.report, phase: "cancelled" }).ok).toBe(false);
  }
  a.bridge.closeFromDisconnect();
  expect(room.reportPeerStatus({ ...a.report, phase: "cancelled" }).ok).toBe(false);
  const resumed = await connectPeer(room, "A", player);
  expect(resumed.accepted).toBe(true);
  expect(room.reportPeerStatus({ ...resumed.report, phase: "cancelled" }).ok).toBe(false);
  expect(room.activeBridgeCount()).toBe(2);
  resumed.bridge.closeFromDisconnect();
  expect((await connectPeer(room, "A", { ...player, seat: 2 })).accepted).toBe(false);
  expect(room.lifecycle).toBe("failed");
});

test("a new round rejects a replaced player or a retired room incarnation", async () => {
  for (const conflict of [{ subjectId: "stranger" }, { roomIncarnation: "same" }]) {
    const room = new RoomDevController();
    room.setPublicOrigin("http://127.0.0.1:3100");
    room.activateGeneration(room.generation);
    cleanups.push(() => room.dispose());
    for (const peer of ["A", "B"] as const) {
      const { report, bridge } = await connectPeer(room, peer, {
        subjectId: peer,
        seat: peer === "A" ? 0 : 1,
      });
      bridge.closeFromDisconnect();
      expect(room.reportPeerStatus({ ...report, phase: "settled" }).ok).toBe(true);
      expect(
        room.reportPeerStatus({ ...report, phase: "waiting", requestId: 1, pool: "duel" }).ok,
      ).toBe(true);
    }
    expect(room.round).toBe(2);
    const result = await connectPeer(room, "A", {
      subjectId: "A",
      seat: 1,
      roomIncarnation: "next",
      ...conflict,
    });
    expect(result.accepted).toBe(false);
    expect(room.lifecycle).toBe("failed");
  }
});

test("conflicting authenticated admissions close both bridges and invalidate pending work", async () => {
  for (const conflict of [
    { subjectId: "alice" },
    { roomId: "elsewhere" },
    { roomIncarnation: "other" },
    { seat: 0 },
  ]) {
    const room = new RoomDevController();
    room.setPublicOrigin("http://127.0.0.1:3100");
    const { generation, signal } = room;
    room.activateGeneration(generation);
    const a = await connectPeer(room, "A", { subjectId: "alice", seat: 0 });
    expect(a.accepted).toBe(true);
    const report = {
      ...a.report,
      seat: 0,
      protocol: "takten.v1",
    } as const;
    expect(
      room.reportPeerStatus({
        ...report,
        phase: "playing",
        baselineInstalled: true,
        startMapped: true,
      }).ok,
    ).toBe(false);
    expect(room.reportPeerStatus({ ...report, phase: "loading" }).ok).toBe(true);
    expect(room.reportPeerStatus({ ...report, phase: "ready", baselineInstalled: false }).ok).toBe(
      false,
    );
    const b = await connectPeer(room, "B", { subjectId: "bob", seat: 1, ...conflict });
    expect(b.accepted).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(a.closes).toHaveLength(1);
    expect(b.closes).toHaveLength(1);
    expect(room.status().peers).toMatchObject({ A: { phase: "failed" }, B: { phase: "failed" } });
    expect(room.reportPeerStatus({ ...report, phase: "ready", baselineInstalled: true }).ok).toBe(
      false,
    );
    room.dispose();
  }
});

describe("WsUpstreamBridge RFC 6455 codec & backpressure", () => {
  test("handles fragmented continuation frames, coalesced multi-frame chunks, 1-byte trickle, and ping->masked pong", async () => {
    const { clientSide, serverSide } = await makeSocketPair();
    const receivedFromClient: Buffer[] = [];
    serverSide.on("data", (d) => receivedFromClient.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));

    const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
    const { messages, closes } = attachCollector(bridge);

    const frag1 = buildServerFrame(0x1, Buffer.from("hel", "utf8"), { fin: false });
    const pingInMiddle = buildServerFrame(0x9, Buffer.from("hi", "utf8"));
    const frag2 = buildServerFrame(0x0, Buffer.from("lo", "utf8"), { fin: true });
    const full2 = buildServerFrame(0x1, Buffer.from("world", "utf8"));
    const combined = Buffer.concat([frag1, pingInMiddle, frag2, full2]);

    // Trickle 1 byte per write for first fragment, then send rest coalesced.
    for (let i = 0; i < frag1.byteLength; i++) {
      serverSide.write(combined.subarray(i, i + 1));
    }
    serverSide.write(combined.subarray(frag1.byteLength));

    await expect
      .poll(() => messages, { interval: 5, timeout: 5_000, message: "fragmented WS messages" })
      .toEqual(["hello", "world"]);
    expect(closes).toEqual([]);
    await expect
      .poll(() => decodeClientMaskedFrame(Buffer.concat(receivedFromClient)), {
        interval: 5,
        timeout: 5_000,
        message: "masked pong frame",
      })
      .toBeDefined();

    const echoed = Buffer.concat(receivedFromClient);
    const pong = decodeClientMaskedFrame(echoed);
    expect(pong).toBeDefined();
    expect(pong!.opcode).toBe(0x0a);
    expect(pong!.payload.toString("utf8")).toBe("hi");
  });

  test("handles Close frames: 0B empty, 1B->1002, bad UTF-8->1007, invalid wire code->1002", async () => {
    // 1) 0-byte close payload -> closes without fabricating 1000
    {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      serverSide.write(buildServerFrame(0x8, Buffer.alloc(0)));
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: "0-byte close" })
        .toEqual([{ code: undefined, reason: undefined }]);
    }

    // 2) 1-byte close payload -> 1002
    {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      serverSide.write(buildServerFrame(0x8, Buffer.from([0x03])));
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: "1-byte close" })
        .toEqual([{ code: 1002, reason: expect.any(String) }]);
    }

    // 3) Invalid UTF-8 in close reason -> 1007
    {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      const badClose = Buffer.from([0x03, 0xe8, 0xff, 0xfe]);
      serverSide.write(buildServerFrame(0x8, badClose));
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: "bad UTF-8 close" })
        .toEqual([{ code: 1007, reason: expect.any(String) }]);
    }

    // 4) Reserved wire close code (1005 / 999 / 5000) -> 1002
    for (const badCode of [999, 1004, 1005, 1006, 1015, 5000]) {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      const buf = Buffer.allocUnsafe(2);
      buf.writeUInt16BE(badCode, 0);
      serverSide.write(buildServerFrame(0x8, buf));
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: `bad close code ${badCode}` })
        .toEqual([{ code: 1002, reason: expect.any(String) }]);
    }
  });

  test("rejects upstream masked frame (1002), reserved control opcodes 0xB..0xF (1002), and 64-bit MSB length (1002) vs >16MiB (1009)", async () => {
    // Upstream masked frame -> 1002
    {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      serverSide.write(
        buildServerFrame(0x1, Buffer.from("hi"), { mask: Buffer.from([1, 2, 3, 4]) }),
      );
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: "masked upstream frame" })
        .toEqual([{ code: 1002, reason: expect.any(String) }]);
    }

    // Reserved control opcode 0xB -> 1002
    {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      serverSide.write(buildServerFrame(0x0b, Buffer.alloc(0)));
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: "reserved opcode 0xB" })
        .toEqual([{ code: 1002, reason: expect.any(String) }]);
    }

    // 127 length with MSB bit 63 set -> 1002
    {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      const msbFrame = Buffer.alloc(10);
      msbFrame[0] = 0x82;
      msbFrame[1] = 127;
      msbFrame.writeBigUInt64BE(1n << 63n, 2);
      serverSide.write(msbFrame);
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: "MSB length frame" })
        .toEqual([{ code: 1002, reason: expect.any(String) }]);
    }

    // 127 length > 16 MiB without MSB -> 1009
    {
      const { clientSide, serverSide } = await makeSocketPair();
      const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
      const { closes } = attachCollector(bridge);
      const bigFrame = Buffer.alloc(10);
      bigFrame[0] = 0x82;
      bigFrame[1] = 127;
      bigFrame.writeBigUInt64BE(BigInt(16 * 1024 * 1024 + 1), 2);
      serverSide.write(bigFrame);
      await expect
        .poll(() => closes, { interval: 5, timeout: 5_000, message: ">16 MiB frame" })
        .toEqual([{ code: 1009, reason: expect.any(String) }]);
    }
  });

  test("truncates >123-byte multibyte UTF-8 close reason cleanly and flushes close frame before destroying raw socket", async () => {
    const { clientSide, serverSide } = await makeSocketPair();
    const serverSeen: Buffer[] = [];
    serverSide.on("data", (d) => serverSeen.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));

    const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
    attachCollector(bridge);

    // 45 * 3 = 135 bytes of valid UTF-8 CJK characters; must truncate at <= 123 bytes without invalid tail sequences.
    const longUtf8Reason = "测".repeat(45);
    bridge.closeFromClient(1000, longUtf8Reason);

    await expect
      .poll(() => decodeClientMaskedFrame(Buffer.concat(serverSeen)), {
        interval: 5,
        timeout: 5_000,
        message: "client close frame",
      })
      .toBeDefined();
    const frame = decodeClientMaskedFrame(Buffer.concat(serverSeen));
    expect(frame).toBeDefined();
    expect(frame!.opcode).toBe(0x8);
    expect(frame!.payload.readUInt16BE(0)).toBe(1000);
    const reasonBytes = frame!.payload.subarray(2);
    expect(reasonBytes.byteLength).toBeLessThanOrEqual(123);
    expect(reasonBytes.byteLength).toBe(123); // 41 * 3 bytes
    const decoded = new TextDecoder("utf-8", { fatal: true }).decode(reasonBytes);
    expect(decoded).toBe("测".repeat(41));
  });

  test("enforces client->upstream write backpressure limit (> 16 MiB queued -> 1009)", async () => {
    const { clientSide, serverSide } = await makeSocketPair();
    serverSide.pause();
    const bridge = new WsUpstreamBridge(clientSide, Buffer.alloc(0), () => {});
    const { closes } = attachCollector(bridge);

    // Stub writableLength just over 16 MiB threshold to test deterministic OOM guard without allocating GBs.
    Object.defineProperty(clientSide, "writableLength", {
      value: 16 * 1024 * 1024 + 1,
      configurable: true,
    });
    bridge.sendToUpstream("hello");

    expect(closes).toEqual([{ code: 1009, reason: expect.any(String) }]);
  });
});

describe("upgradeUpstreamWebSocket protocol & passthrough edge cases", () => {
  test("preserves non-101 response when destroy emits synchronous error and returns null body for 204", async () => {
    for (const status of [401, 204]) {
      const server = net.createServer((sock) => {
        sock.once("data", () => {
          if (status === 401) {
            const body = JSON.stringify({ error: "expired" });
            sock.write(
              `HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nRetry-After: 5\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
            );
          } else {
            sock.end("HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n");
          }
        });
      });
      await new Promise<void>((res) => server.listen(0, "127.0.0.1", () => res()));
      cleanups.push(() => {
        server.close();
      });
      const port = (server.address() as net.AddressInfo).port;

      const out = await upgradeUpstreamWebSocket({
        request: new Request(`http://localhost/rooms/alpha/ws`),
        upstreamOrigin: `http://127.0.0.1:${port}`,
        isStale: () => false,
        signal: new AbortController().signal,
        registerBridge: () => true,
        unregisterBridge: () => {},
      });
      expect(out).toBeInstanceOf(Response);
      const res = out as Response;
      expect(res.status).toBe(status);
      if (status === 401) {
        expect(res.headers.get("Retry-After")).toBe("5");
        expect(await res.json()).toEqual({ error: "expired" });
      } else {
        expect(await res.text()).toBe("");
      }
    }
  });

  test("rejects non-token Sec-WebSocket-Protocol headers from upstream or client with 502 and connects over IPv6 [::1]", async () => {
    // 1) Upstream returns invalid subprotocol containing space
    const badProtoServer = net.createServer((sock) => {
      sock.once("data", (buf) => {
        const text = buf.toString("utf8");
        const keyLine = text
          .split("\r\n")
          .find((l) => l.toLowerCase().startsWith("sec-websocket-key:"));
        const key = keyLine!.split(":")[1]!.trim();
        const accept = createHash("sha1")
          .update(key + WS_MAGIC_GUID)
          .digest("base64");
        sock.write(
          `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: bad proto\r\n\r\n`,
        );
      });
    });
    await new Promise<void>((res) => badProtoServer.listen(0, "127.0.0.1", () => res()));
    cleanups.push(() => {
      badProtoServer.close();
    });
    const badPort = (badProtoServer.address() as net.AddressInfo).port;

    const badRes = await upgradeUpstreamWebSocket({
      request: new Request("http://localhost/rpc", {
        headers: { "Sec-WebSocket-Protocol": "v1.bin" },
      }),
      upstreamOrigin: `http://127.0.0.1:${badPort}`,
      isStale: () => false,
      signal: new AbortController().signal,
      registerBridge: () => true,
      unregisterBridge: () => {},
    });
    expect(badRes).toBeInstanceOf(Response);
    expect((badRes as Response).status).toBe(502);

    // Client-supplied non-token Sec-WebSocket-Protocol also rejected with 502 without dialing upstream
    const clientBadRes = await upgradeUpstreamWebSocket({
      request: new Request("http://localhost/rpc", {
        headers: { "Sec-WebSocket-Protocol": "bad proto" },
      }),
      upstreamOrigin: `http://127.0.0.1:${badPort}`,
      isStale: () => false,
      signal: new AbortController().signal,
      registerBridge: () => true,
      unregisterBridge: () => {},
    });
    expect(clientBadRes).toBeInstanceOf(Response);
    expect((clientBadRes as Response).status).toBe(502);

    // 2) Real IPv6 [::1] WS handshake
    const v6Server = Bun.serve({
      hostname: "::1",
      port: 0,
      fetch(req, srv) {
        if (srv.upgrade(req)) return undefined;
        return new Response("Expected ws", { status: 426 });
      },
      websocket: {
        open(ws) {
          ws.send("v6-hello");
        },
        message() {},
      },
    });
    cleanups.push(() => v6Server.stop(true));

    const v6Out = await upgradeUpstreamWebSocket({
      request: new Request("http://[::1]/rooms/v6/ws"),
      upstreamOrigin: `http://[::1]:${v6Server.port}`,
      isStale: () => false,
      signal: new AbortController().signal,
      registerBridge: () => true,
      unregisterBridge: () => {},
    });
    expect(v6Out).not.toBeInstanceOf(Response);
    const bridge = (v6Out as { readonly data: WsUpstreamBridge }).data;
    const { messages } = attachCollector(bridge);
    await expect
      .poll(() => messages, { interval: 5, timeout: 5_000, message: "IPv6 hello message" })
      .toEqual(["v6-hello"]);
    bridge.destroy();
  });
});
