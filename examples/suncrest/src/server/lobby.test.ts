import { network as world, client } from "../royale/network";
import { admission } from "./admission";
import { valleyRooms } from "./valley";
import { createInMemoryRoomTransport } from "@takten/server/testing";
import { MemoryNetwork, joinWorld } from "@takten/net";
import { buildApp } from "@takten/core";
import { headlessPlatform } from "@takten/platform/headless";
import { createRoomManager, createBundledServer } from "@takten/server";
import { Clock, Effect, Redacted, Latch, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { expect, test } from "bun:test";
import { planRoster, roster, type Party } from "../royale/roster";
import { lobby } from "./lobby";

test("only a consented party queues and changes revoke both members' assignments", () => {
  const room = lobby();
  for (const id of ["a", "b", "c"]) room.add(id);
  const act = (id: string, kind: "ready" | "queue" | "cancel" | "leave" | "unready") =>
    room.change(id, { kind, revision: room.view(id, 10).revision }, 10);
  expect(act("a", "queue")).toBeTruthy();
  room.change("a", { kind: "select", mode: "duos" }, 0);
  room.change("a", { kind: "invite", guest: "b" }, 0);
  expect(room.change("c", { kind: "accept", leader: "a" }, 0)).toBeTruthy();
  act("a", "ready");
  room.change("b", { kind: "accept", leader: "a" }, 0);
  expect(room.view("a", 0).ready).toEqual([]);
  expect(room.change("a", { kind: "select", mode: "duos_no_fill" }, 0)).toBeTruthy();
  act("a", "ready");
  expect(act("a", "queue")).toBeTruthy();
  act("b", "ready");
  expect(act("b", "queue")).toBeTruthy();
  expect(act("a", "queue")).toBeUndefined();
  const old = room.request("a")!;
  expect(room.request("b")).toEqual(old);
  expect([10, 10010, 15009, 15010].map((now) => room.view("a", now).seconds)).toEqual([
    15, 5, 1, 0,
  ]);
  act("b", "leave");
  expect(room.request("a")).toBeUndefined();
  expect(room.queue()).toHaveLength(0);
  expect(room.change("a", { kind: "ready", revision: old.revision }, 0)).toBeTruthy();
  room.change("a", { kind: "select", mode: "duos_no_fill" }, 0);
  room.change("a", { kind: "select", mode: "solo" }, 0);
  act("a", "ready");
  act("a", "queue");
  const claim = room.request("a")!;
  expect(claim.mode).toBe("solo");
  act("a", "cancel");
  act("a", "ready");
  act("a", "queue");
  expect(room.request("a")!.requestId).not.toBe(claim.requestId);
  expect(room.queue()).toHaveLength(1);
  act("a", "unready");
  expect(room.deadline()).toBe(0);
});

test("squads follow party order through swapped seats, odd singles, No-Fill and full rosters", () => {
  const parties: Party[] = [
    { mode: "duos_no_fill", members: ["a"] },
    { mode: "duos", members: ["b", "c"] },
    { mode: "duos", members: ["d"] },
  ];
  const places = roster(
    "duos",
    parties,
    ["c", "d", "a", "b"].map((playerId, i) => ({ playerId, seat: i + 1 })),
  );
  expect(places[0]!.squad).toBe(places[3]!.squad);
  expect(places[1]!.squad).toBe(places[4]!.squad);
  expect(places.filter((p) => p.squad === places[2]!.squad)).toHaveLength(1);
  expect(places.filter((p) => !p.seat)).toHaveLength(28);
  expect(new Set(places.map((p) => p.squad)).size).toBe(17);
  const singles: Party[] = Array.from({ length: 32 }, (_, i) => ({
    members: [String(i)],
    mode: "duos",
  }));
  const full = roster(
    "duos",
    singles,
    singles.map((p, i) => ({ playerId: p.members[0]!, seat: 32 - i })),
  );
  expect(new Set(full.map((p) => p.squad)).size).toBe(16);
  expect(full.every((p) => p.seat)).toBe(true);
  const odd = [parties[0]!, ...singles.slice(0, 31)];
  expect(planRoster("duos", odd).deferred).toEqual([odd[31]!]);
  expect(() => roster("solo", [], [])).toThrow("Incomplete");
});

const setupLobby = Effect.fnUntraced(function* (gate?: {
  entered: Latch.Latch;
  resume: Latch.Latch;
}) {
  yield* TestClock.setTime(1000);
  const queue = admission(false, yield* Clock.Clock, world.fingerprint);
  const options = yield* valleyRooms(
    Redacted.make(crypto.randomUUID()),
    queue.ready,
    queue.parties,
  );
  const transport = createInMemoryRoomTransport(new MemoryNetwork({ lossy: false }));
  const rooms = yield* createRoomManager({ ...options, transportFactory: () => transport });
  const room = yield* rooms.createRoom({
    ownerId: "server",
    roomId: "valley",
    start: "ready",
    minimumPlayers: 1,
    allocation: queue.allocation,
  });
  const { apiLayer, start } = queue.bind(
    gate
      ? {
          ...rooms,
          cancelGroup: (id, revision) =>
            Effect.gen(function* () {
              yield* gate.entered.open;
              yield* gate.resume.await;
              return yield* rooms.cancelGroup(id, revision);
            }),
        }
      : rooms,
    room,
    () => server.wsUrl(room.roomId),
  );
  const server = yield* createBundledServer({ rooms, apiLayer });
  yield* Effect.forkScoped(start);
  const post = (path: string, data: unknown, token?: string) =>
    Effect.promise(() =>
      server.webHandler(
        new Request(server.url + "/api/" + path, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...(token && { Authorization: "Bearer " + token }),
          },
          body: JSON.stringify(data),
        }),
      ),
    );
  const guest = Effect.fnUntraced(function* () {
    const response = yield* post("session", {
      build: "dev",
      region: "cn",
      fingerprint: world.fingerprint,
    });
    const { playerId, token } = yield* Effect.promise(
      () => response.json() as Promise<{ playerId: string; token: string }>,
    );
    const command = Effect.fnUntraced(function* (data: import("../royale/lobby").LobbyCommand) {
      const result = yield* post("lobby", data, token);
      expect(result.status).toBe(200);
      return yield* Effect.promise(
        () => result.json() as Promise<import("../royale/lobby").LobbyView>,
      );
    });
    const claim = (requestId: string) => post("matches", { requestId }, token);
    const upgrade = Effect.fnUntraced(function* (requestId: string) {
      const result = yield* claim(requestId);
      expect(result.status).toBe(200);
      const { ticket } = yield* Effect.promise(() => result.json() as Promise<{ ticket: string }>);
      const admitted = rooms.acceptWsUpgrade(room.roomId, ticket);
      if (!admitted.ok) throw admitted.error;
      return admitted.auth;
    });
    return { playerId, command, claim, upgrade };
  });
  const connect = Effect.fnUntraced(function* (
    player: Effect.Success<ReturnType<typeof guest>>,
    requestId: string,
    defer = false,
  ) {
    const local = yield* buildApp(client(room.seed)).pipe(
      Effect.provide(headlessPlatform(options.headless)),
    );
    const session = joinWorld(local, {
      transport: transport.prepareClient(yield* player.upgrade(requestId)).client,
      clock: room.platform.clock,
      roomId: room.roomId,
    });
    world.bindClient(session);
    const finish = () => {
      transport.network.advance(0);
      room.host.pumpPrediction();
      transport.network.advance(0);
      local.frame(0);
      transport.network.advance(0);
      room.host.pumpPrediction();
    };
    if (!defer) finish();
    return { session, finish };
  });
  return { post, guest, connect, rooms, room, queue, world };
});
test("the guest API rejects stale builds, cancelled assignments and a window without ready connections", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { guest, post, world, room, queue } = yield* setupLobby();
      const revision = { build: "dev", region: "cn", fingerprint: world.fingerprint };
      expect((yield* post("session", { ...revision, build: "old" })).status).toBe(409);
      expect(
        (yield* post("session", { ...revision, fingerprint: world.fingerprint + "-changed" }))
          .status,
      ).toBe(409);
      const player = yield* guest();
      const enqueue = Effect.fnUntraced(function* () {
        const { revision } = yield* player.command({ kind: "status" });
        yield* player.command({ kind: "ready", revision });
        return yield* player.command({ kind: "queue", revision });
      });
      const entry = yield* enqueue();
      expect(entry.seconds).toBe(15);
      yield* player.command({ kind: "cancel", revision: entry.revision });
      expect((yield* player.claim(entry.requestId!)).status).toBe(409);
      yield* enqueue();
      yield* TestClock.adjust(15000);
      expect(room.state.phase).toBe("waiting");
      expect(queue.parties()).toHaveLength(0);
      expect(room.seats.roster()).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

test("an aborted Hello retires the whole Duos reservation before the queue deadline", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const { guest, connect, rooms, room, queue } = yield* setupLobby();
      const a = yield* guest();
      const b = yield* guest();
      yield* a.command({ kind: "select", mode: "duos" });
      yield* a.command({ kind: "invite", guest: b.playerId });
      yield* b.command({ kind: "accept", leader: a.playerId });
      const enqueue = Effect.fnUntraced(function* () {
        const { revision } = yield* a.command({ kind: "status" });
        yield* a.command({ kind: "ready", revision });
        yield* b.command({ kind: "ready", revision });
        const entry = yield* a.command({ kind: "queue", revision });
        expect((yield* b.command({ kind: "status" })).requestId).toBe(entry.requestId!);
        return entry.requestId!;
      });
      const cancelled = yield* enqueue();
      yield* b.command({
        kind: "cancel",
        revision: (yield* b.command({ kind: "status" })).revision,
      });
      expect((yield* a.claim(cancelled)).status).toBe(409);
      const expired = yield* enqueue();
      rooms.releasePendingUpgrade(room.roomId, yield* b.upgrade(expired));
      expect((yield* a.claim(expired)).status).toBe(409);
      const afterExpiry = yield* a.command({ kind: "status" });
      expect(afterExpiry.requestId).toBeUndefined();
      const waiting = yield* enqueue();
      const { session } = yield* connect(a, waiting);
      expect(session.player).toBe(1);
      yield* b.upgrade(waiting);
      yield* TestClock.adjust(5000);
      expect((yield* a.command({ kind: "status" })).reason).toBe("Party disconnected");
      expect(afterExpiry.reason).toBe("Reservation expired");
      expect(queue.parties()).toHaveLength(0);
      expect(yield* enqueue()).not.toBe(waiting);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

test("a cancellation in progress when seat 32 readies keeps the collection window open", async () => {
  await Effect.runPromise(
    Effect.gen(function* () {
      const entered = yield* Latch.make();
      const resume = yield* Latch.make();
      const { guest, connect, room, rooms } = yield* setupLobby({ entered, resume });
      const enqueue = Effect.fnUntraced(function* (defer = false) {
        const player = yield* guest();
        const { revision } = yield* player.command({ kind: "status" });
        yield* player.command({ kind: "ready", revision });
        const entry = yield* player.command({ kind: "queue", revision });
        const { finish } = yield* connect(player, entry.requestId!, defer);
        return { player, revision, finish };
      });
      const first = yield* enqueue();
      for (let i = 1; i < 31; i++) yield* enqueue();
      const last = yield* enqueue(true);
      expect(room.state.phase).toBe("waiting");
      const cancel = yield* Effect.forkScoped(
        first.player.command({ kind: "cancel", revision: first.revision }),
      );
      yield* Effect.raceFirst(entered.await, Fiber.join(cancel));
      // Deliver the last ready message while cancellation holds the allocation lock.
      last.finish();
      yield* TestClock.adjust(1);
      yield* resume.open;
      yield* Fiber.join(cancel);
      yield* TestClock.adjust(1);
      const final = room.state;
      const frozen = room.seats.roster();
      yield* rooms.closeRoom(room.roomId);
      expect(final.phase).toBe("waiting");
      expect(frozen).toBeUndefined();
      expect(final.phase === "waiting" && final.seats.size).toBe(31);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
}, 15000);
