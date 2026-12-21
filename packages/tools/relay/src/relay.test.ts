import { afterEach, expect, test } from "bun:test";
import { hostGame, joinGame, relayTransport, type TransportEvent } from "@takten/net";
import { Frame } from "@takten/net/relay-protocol";
import { Effect, Exit, Scope } from "effect";

import { buildGame } from "../../../net/src/testGame";
import { startRelay, type Relay, type RelayLimits } from "./relay";
import { connectSocket } from "./testSocket";

let activeScope: Scope.Closeable | undefined;
let relay: Relay | undefined;

afterEach(async () => {
  if (activeScope) {
    await Effect.runPromise(Scope.close(activeScope, Exit.void));
    activeScope = undefined;
  }
  relay = undefined;
});

async function start(limits: Partial<RelayLimits> = {}) {
  activeScope = Scope.makeUnsafe();
  relay = await Effect.runPromise(
    startRelay({ port: 0, hostname: "localhost", limits }).pipe(Scope.provide(activeScope)),
  );
  return relay;
}

/** One end with everything that happened to it. */
async function connect(join?: string) {
  const events: TransportEvent[] = [];
  const room = Promise.withResolvers<string>();
  const { url } = relay as Relay;
  const scope = activeScope as Scope.Closeable;
  const transport = await Effect.runPromise(
    relayTransport(
      { connectSocket },
      { url, onRoom: room.resolve, ...(join !== undefined && { join }) },
    ).pipe(Scope.provide(scope)),
  );
  transport.onEvent((event) =>
    events.push(event.type === "message" ? { ...event, bytes: event.bytes.slice() } : event),
  );
  return { transport, events, code: room.promise };
}

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (condition()) return;
    await Bun.sleep(5);
  }
  throw new Error(`did not happen: ${what}`);
}

test("a host and its clients reach each other, but clients do not reach clients", async () => {
  await start();
  const host = await connect();
  const code = await host.code;
  const [a, b] = [await connect(code), await connect(code.toLowerCase())];
  await until(() => host.events.length === 2, "both connect");
  a.transport.send(0, Uint8Array.of(1, 2), true);
  await until(() => host.events.length === 3, "the host gets a message");
  const message = host.events[2] as Extract<TransportEvent, { type: "message" }>;
  expect([...message.bytes]).toEqual([1, 2]);
  host.transport.send(message.peer, Uint8Array.of(3), true);
  await until(() => a.events.length === 2, "the client gets the answer");
  expect(b.events).toEqual([{ type: "connect", peer: 0 }]);

  host.transport.disconnect(message.peer, "enough");
  await until(() => a.events.length === 3, "the client is gone");
  expect(a.events[2]).toEqual({ type: "close", reason: "enough" });
  await until(() => host.events.length === 4, "the host knows");
  expect(host.events[3]).toEqual({ type: "disconnect", peer: message.peer, reason: "enough" });

  b.transport.send(2, Uint8Array.of(9), true);
  await until(() => b.events.length === 2, "a client that addresses a client is removed");
  expect(b.events[1]).toMatchObject({ reason: expect.stringContaining("only talk to the host") });

  host.transport.close();
  await until(() => relay?.rooms === 0, "the room closes with its host");
});

test("codes cannot be tried without end, and traffic is limited", async () => {
  await start({ wrongCodesPerMinute: 3, messagesPerSecond: 10 });
  const host = await connect();
  const code = await host.code;
  const reasons: string[] = [];
  for (const attempt of ["AAAAAA", "BBBBBB", "CCCCCC", code]) {
    const { events } = await connect(attempt);
    await until(() => events.length === 1, "an answer");
    reasons.push((events[0] as { reason: string }).reason);
  }
  expect(reasons.map((r) => r.includes("no room"))).toEqual([true, true, true, false]);
  expect(reasons[3]).toContain("too many wrong codes");

  for (let i = 0; i < 200; i++) host.transport.send(1, Uint8Array.of(0), true);
  await until(() => host.events.length === 1, "the host is removed");
  expect(host.events[0]).toMatchObject({ reason: expect.stringContaining("too much traffic") });
});

test("one address cannot join again and again", async () => {
  await start({ joinsPerMinute: 2 });
  const host = await connect();
  const code = await host.code;
  for (let i = 0; i < 3; i++) {
    const { transport, events } = await connect(code);
    await until(() => events.length === 1, "an answer");
    if (i < 2) expect(events[0]).toEqual({ type: "connect", peer: 0 });
    else expect(events[0]).toMatchObject({ reason: expect.stringContaining("too often") });
    transport.close();
  }
});

test("HTTP query/upgrade validation rejects invalid requests and Scope close shuts down the relay cleanly", async () => {
  const started = await start();
  const httpBase = started.url.replace(/^ws/, "http");
  expect((await fetch(httpBase)).status).toBe(400);
  expect((await fetch(`${httpBase}?host`)).status).toBe(426);

  const host = await connect();
  await host.code;
  expect(started.rooms).toBe(1);

  // Closing the relay's Scope stops listening and disconnects active peers cleanly.
  const scopeToClose = activeScope!;
  activeScope = undefined;
  await Effect.runPromise(Scope.close(scopeToClose, Exit.void));
  await until(() => host.events.some((e) => e.type === "close"), "host closes with relay scope");
  expect(started.rooms).toBe(0);
});

test("enforces inbound websocket highWaterMark per connection", async () => {
  const started = await start({ inboundBufferBytes: 1024 });
  const ws = new WebSocket(`${started.url}?host`);
  const opened = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<{ readonly code: number; readonly reason: string }>();
  ws.addEventListener("open", () => opened.resolve());
  ws.addEventListener("close", (event) =>
    closed.resolve({ code: event.code, reason: event.reason }),
  );
  await opened.promise;
  await until(() => started.rooms === 1, "host opens a room");

  // A valid frame within inboundBufferBytes (1024 B) is accepted normally.
  const withinLimit = new Uint8Array(500);
  withinLimit[0] = Frame.data;
  ws.send(withinLimit);
  await Bun.sleep(20);
  expect(started.rooms).toBe(1);

  // A single frame larger than inboundBufferBytes (1024 B) but within bytesPerSecond and maxPayloadLength closes with 1008.
  const overLimit = new Uint8Array(2048);
  overLimit[0] = Frame.data;
  ws.send(overLimit);
  const closeEvent = await closed.promise;
  expect(closeEvent.code).toBe(1008);
  expect(closeEvent.reason).toBe("Inbound message buffer limit exceeded");
  await until(() => started.rooms === 0, "room closes after inbound overflow");
});

test("enforces connectionsPerAddress synchronously across concurrent upgrade bursts", async () => {
  const started = await start({ connectionsPerAddress: 2 });
  const sockets: WebSocket[] = [];
  const outcomes = await Promise.all(
    Array.from({ length: 6 }, () => {
      const ws = new WebSocket(`${started.url}?host`);
      sockets.push(ws);
      return new Promise<"open" | "error">((resolve) => {
        ws.addEventListener("open", () => resolve("open"), { once: true });
        ws.addEventListener("error", () => resolve("error"), { once: true });
        ws.addEventListener("close", () => resolve("error"), { once: true });
      });
    }),
  );

  const openedCount = outcomes.filter((o) => o === "open").length;
  expect(openedCount).toBeLessThanOrEqual(2);
  expect(openedCount).toBe(2);

  for (const ws of sockets) {
    ws.close();
  }
  await until(() => started.rooms === 0, "rooms close after sockets disconnect");
});

test("a game runs over the relay with equal states on both machines", async () => {
  const { url } = await start();
  const scope = activeScope as Scope.Closeable;
  const code = Promise.withResolvers<string>();
  const clock = performance;
  const hostApp = buildGame({ crowd: 500 }).app;
  const hostTransport = await Effect.runPromise(
    relayTransport({ connectSocket }, { url, onRoom: code.resolve }).pipe(Scope.provide(scope)),
  );
  const host = await Effect.runPromise(
    hostGame(hostApp, { clock, transport: hostTransport }).pipe(Scope.provide(scope)),
  );
  const join = await code.promise;
  const clientApp = buildGame({ crowd: 500 }).app;
  const clientTransport = await Effect.runPromise(
    relayTransport({ connectSocket }, { url, join }).pipe(Scope.provide(scope)),
  );
  const client = await Effect.runPromise(
    joinGame(clientApp, { clock, transport: clientTransport }).pipe(Scope.provide(scope)),
  );
  const hashes = [hostApp, clientApp].map((app) => {
    const byStep = new Map<number, number>();
    app.onAfterStep(() => byStep.set(app.stepIndex, app.world.stateHash()));
    return byStep;
  });
  let last = performance.now();
  const loop = setInterval(() => {
    const now = performance.now();
    for (const app of [hostApp, clientApp]) app.frame((now - last) / 1000);
    last = now;
  }, 8);
  try {
    await until(() => clientApp.stepIndex > 90 && client.status === "playing", "they play");
  } finally {
    clearInterval(loop);
  }
  expect(host.players.map((p) => p.seat)).toEqual([0, 1]);
  const settled = Math.min(hostApp.stepIndex, clientApp.stepIndex) - 30;
  expect(hashes[1]?.get(settled)).toBe(hashes[0]?.get(settled) as number);
  client.close();
  await until(() => host.players.length === 1, "the host sees it leave");
});

interface Result {
  readonly hashes: readonly (readonly [step: number, hash: number])[];
  readonly seats: readonly number[];
  readonly depths: Readonly<Record<number, number>>;
  readonly traffic: { readonly sent: number; readonly received: number };
  readonly seconds: number;
}

/** `RELAY_STEPS=3600 RELAY_SPEED=1` plays a whole minute in real time and prints what it took. */
const STEPS = Number(process.env.RELAY_STEPS ?? 900);
const SPEED = Number(process.env.RELAY_SPEED ?? 4);

test(
  "two processes play over the relay, also after one was offline for 2 seconds",
  async () => {
    // The game runs faster than real time, and so does its traffic.
    const { url } = await start({ messagesPerSecond: 10_000 });
    const player = (seed: number, room?: string) => {
      const found = {
        room: Promise.withResolvers<string>(),
        result: Promise.withResolvers<Result>(),
      };
      const args = [url, seed, STEPS, SPEED, ...(room === undefined ? [] : [room])].map(String);
      const child = Bun.spawn(["bun", `${import.meta.dir}/testPlayer.ts`, ...args], {
        stdout: "pipe",
        stderr: "inherit",
      });
      void (async () => {
        let text = "";
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) {
          text += decoder.decode(chunk, { stream: true });
          for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n")) {
            const line = text.slice(0, end);
            text = text.slice(end + 1);
            if (!line.startsWith("{")) continue;
            const message = JSON.parse(line) as { room?: string; result?: Result };
            if (message.room !== undefined) found.room.resolve(message.room);
            if (message.result) found.result.resolve(message.result);
          }
        }
      })();
      return { child, room: found.room.promise, result: found.result.promise };
    };
    const host = player(1);
    const client = player(2, await host.room);
    try {
      const [a, b] = await Promise.all([host.result, client.result]);
      expect(b.seats).toEqual([1, 1]);
      const ofHost = new Map(a.hashes);
      const common = b.hashes.filter(([step]) => ofHost.has(step));
      expect(common.length).toBeGreaterThan(STEPS * 0.5);
      expect(common.filter(([step, hash]) => ofHost.get(step) !== hash)).toEqual([]);
      if (process.env.RELAY_STEPS) {
        for (const { traffic, seconds, depths } of [a, b]) {
          console.log({
            kBPerSecond: [traffic.sent, traffic.received].map((n) => n / 1000 / seconds),
            depths,
          });
        }
      }
    } finally {
      host.child.kill();
      client.child.kill();
    }
  },
  (STEPS / 60 / SPEED) * 1000 + 20_000,
);
