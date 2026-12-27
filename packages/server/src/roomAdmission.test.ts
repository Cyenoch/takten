import { expect, test } from "bun:test";
import { buildApp, createApp } from "@takten/core";
import {
  defineNetMessage,
  joinWorld,
  MemoryNetwork,
  Networked,
  replicationPlugin,
  type PeerAuth,
} from "@takten/net";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { createRoomManager, type CreateRoomInput } from "./roomManager";
import { RoomAdmissionController, type AuthorizedGroup, type SeatChange } from "./roomAdmission";
import { createInitialRoomState, transitionRoom } from "./roomState";
import { createTicketAuthority } from "./tickets";
import { createInMemoryRoomTransport } from "./testing";

const ping = defineNetMessage("Ping", {});
const build = () =>
  createApp({ stepRate: 20 }).use(
    replicationPlugin({
      version: "auction",
      components: [],
      messages: [ping],
    }),
  );
const allocation = { build: "v1", region: "local", compatibility: "blue" };
const pair: AuthorizedGroup = {
  ...allocation,
  requestId: "pair",
  revision: 4,
  members: ["a", "b"],
};
const single = { ...pair, requestId: "single", members: ["c"] };
const fixture = Effect.fnUntraced(function* (input: CreateRoomInput, gracePeriodMs = 301) {
  const transport = createInMemoryRoomTransport(new MemoryNetwork({ lossy: false }));
  const manager = yield* createRoomManager({
    mode: "replication",
    stepRate: 20,
    maxPlayers: 2,
    maxSpectators: 1,
    gracePeriodMs,
    buildApp: build,
    transportFactory: () => transport,
  });
  const room = yield* manager.createRoom(input);
  const { roomId, host, seats } = room;
  const changes: SeatChange[] = [];
  const joins: number[] = [];
  const commands: number[] = [];
  seats.onControlChange((event) => {
    if ("player" in event && event.kind !== "lost")
      expect(host.players.some((entry) => entry.player === event.player.seat)).toBe(true);
    changes.push(event);
  });
  host.onEvent((event) => {
    if (event.type === "join") joins.push(event.player);
  });
  host.onMessage(ping, (_, from) => commands.push(from));
  const pump = () => transport.network.advance(0);
  const issue = (playerId: string, role: PeerAuth["role"] = "player", requestId?: string) =>
    manager.issueJoinTicket({ roomId, playerId, role, requestId });
  const accept = (token: string) => manager.acceptWsUpgrade(roomId, token);
  const reserve = Effect.fnUntraced(function* (
    playerId: string,
    role: PeerAuth["role"] = "player",
    requestId?: string,
  ) {
    const ticket = yield* issue(playerId, role, requestId);
    const result = accept(ticket.token);
    if (!result.ok) throw result.error;
    expect(accept(ticket.token).ok).toBe(false);
    return result.auth;
  });
  const join = Effect.fnUntraced(function* (
    auth: PeerAuth,
    edit?: (bytes: Uint8Array) => Uint8Array,
  ) {
    const { client, peer } = transport.prepareClient(auth);
    const local = yield* buildApp(build());
    const send = client.send.bind(client);
    if (edit) client.send = (to, bytes, reliable) => send(to, edit(bytes.slice()), reliable);
    const session = joinWorld(local, { clock: room.platform.clock, roomId, transport: client });
    pump();
    return { session, peer, local, client };
  });
  const start = manager.startRoom(roomId, input.ownerId);
  return {
    room,
    manager,
    transport,
    pump,
    issue,
    accept,
    reserve,
    join,
    start,
    changes,
    joins,
    commands,
  };
});

function run<E>(effect: Effect.Effect<void, E, import("effect").Scope.Scope>) {
  return Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(TestClock.layer())));
}

test("one pending claim per principal and role capacity until failed upgrade, close or deadline", () =>
  run(
    Effect.gen(function* () {
      const { room, manager, issue, accept, reserve, transport, pump, join } = yield* fixture({
        ownerId: "o",
        maxPlayers: 1,
      });
      const first = yield* reserve("a");
      const second = yield* reserve("a");
      expect(second.seat).toBe(first.seat);
      manager.releasePendingUpgrade(room.roomId, first);
      const other = yield* issue("b");
      expect(accept(other.token).ok).toBe(false);
      manager.releasePendingUpgrade(room.roomId, second);
      const absent = yield* reserve("b");
      const spec = transport.connectClient(yield* reserve("s", "spectator"));
      const another = yield* issue("t", "spectator");
      expect(accept(another.token).ok).toBe(false);
      spec.client.close();
      pump();
      transport.connectClient(yield* reserve("t", "spectator"));
      yield* TestClock.adjust("5000 millis");
      expect((yield* join(absent)).session.status).toBe("lost");
      expect(
        room.state.phase === "waiting" && room.state.seats.size + room.state.spectators.size,
      ).toBe(0);
      expect((yield* join(yield* reserve("u", "spectator"))).session.status).toBe("spectating");
      expect((yield* join(yield* reserve("a"))).session.player).toBe(1);
    }),
  ));

test("failed Hellos preserve the incumbent and live policy, followed by two replacements and role changes", () =>
  run(
    Effect.gen(function* () {
      const allowedPlayers = new Set(["a"]);
      const { room, join, reserve, changes, joins, pump, commands, issue, accept, manager } =
        yield* fixture({
          ownerId: "o",
          policy: { visibility: "private", allowedPlayers },
        });
      const old = yield* join(yield* reserve("a"));
      const forged = { playerId: "a", role: "player" as const, connectionGen: 100, seat: 1 };
      expect((yield* join(forged)).session.status).toBe("lost");
      const badFence = manager.tickets.issue({
        roomId: room.roomId,
        roomInstanceId: room.roomInstanceId,
        playerId: "a",
        role: "player",
        fenceEpoch: room.fenceEpoch,
        matchId: "other",
      });
      expect(accept(badFence.token).ok).toBe(false);
      for (const edit of [
        (b: Uint8Array) => {
          b[8] = b[8]! ^ 1;
          return b;
        },
        (b: Uint8Array) => {
          b[b.length - 1] = 2;
          return b;
        },
        (b: Uint8Array) => new Uint8Array([...b, 0]),
      ])
        expect((yield* join(yield* reserve("a"), edit)).session.status).toBe("lost");
      const banned = yield* reserve("a");
      allowedPlayers.clear();
      expect((yield* join(banned)).session.status).toBe("lost");
      allowedPlayers.add("a");
      expect(changes.map((c) => c.kind)).toEqual(["joined"]);
      old.session.send(ping, {});
      old.local.frame(0.05);
      pump();
      expect(commands).toEqual([1]);
      const delayed = yield* reserve("a");
      const current = yield* join(yield* reserve("a"));
      expect((yield* join(delayed)).session.status).toBe("lost");
      const next = yield* join(yield* reserve("a"));
      expect(current.session.status).toBe("lost");
      expect(next.session.player).toBe(1);
      expect(joins).toEqual([1]);
      expect(changes.map((e) => "player" in e && [e.kind, e.player.controlGen])).toEqual([
        ["joined", 1],
        ["replaced", 2],
        ["replaced", 3],
      ]);
      expect((yield* join(yield* reserve("a", "spectator"))).session.status).toBe("spectating");
      expect(room.state.phase === "waiting" && room.state.seats.size).toBe(0);
      expect((yield* join(yield* reserve("a"))).session.player).toBe(1);
      expect(room.state.phase === "waiting" && room.state.spectators.size).toBe(0);
      const ticket = yield* issue("a");
      const candidate = yield* reserve("a");
      yield* manager.kickPlayer(room.roomId, "o", "a");
      expect(accept(ticket.token).ok).toBe(false);
      expect((yield* join(candidate)).session.status).toBe("lost");
      expect(changes.filter((e) => e.kind === "released")).toHaveLength(2);
    }),
  ));

test("ready requires the current peer, content and owner, then freezes seats 1 and 32 once", () =>
  run(
    Effect.gen(function* () {
      const { manager, room, join, reserve, issue, accept, pump, start } = yield* fixture({
        ownerId: "o",
        start: "ready",
        minimumPlayers: 2,
        maxPlayers: 32,
      });
      for (const invalid of [
        { minimumPlayers: 0 },
        { minimumPlayers: 33 },
        { minimumPlayers: 1, autoStartAtPlayers: 1 },
      ]) {
        const input = { ownerId: "o", start: "ready", ...invalid } as CreateRoomInput;
        expect((yield* Effect.flip(manager.createRoom(input)))._tag).toBe("RoomCapacityError");
      }
      const first = yield* join(yield* reserve("a"));
      first.session.ready();
      pump();
      const wrong = yield* join(yield* reserve("wrong"), (b) => {
        if (b[0] === 7) b[b.length - 1] = b[b.length - 1]! ^ 1;
        return b;
      });
      wrong.session.ready();
      pump();
      expect(wrong.session.status).toBe("lost");
      yield* manager.kickPlayer(room.roomId, "o", "wrong");
      const pending = [];
      for (let i = 2; i <= 31; i++) pending.push(yield* reserve(String(i)));
      const last = yield* join(yield* reserve("z"));
      last.session.ready();
      pump();
      last.session.close();
      pump();
      expect((yield* Effect.flip(start))._tag).toBe("RoomCapacityError");
      const replacement = yield* join(yield* reserve("z"));
      expect((yield* Effect.flip(start))._tag).toBe("RoomCapacityError");
      replacement.session.ready();
      pump();
      const unused = yield* issue("a");
      expect((yield* Effect.flip(manager.startRoom(room.roomId, "z")))._tag).toBe(
        "RoomPolicyError",
      );
      yield* start;
      const roster = room.seats.roster()!;
      expect(roster.players.map((p) => p.seat)).toEqual([1, 32]);
      expect(roster.vacantSeats).toEqual(Array.from({ length: 30 }, (_, i) => i + 2));
      expect(room.host.players.map((p) => p.player)).toEqual([0, 1, 32]);
      expect(accept(unused.token).ok).toBe(false);
      expect((yield* join(pending[0]!)).session.status).toBe("lost");
      expect((yield* Effect.flip(issue("late")))._tag).toBe("RoomCapacityError");
      expect((yield* Effect.flip(start))._tag).toBe("InvalidRoomTransitionError");
      expect(room.seats.roster()).toBe(roster);
    }),
  ));

test("group and single compete atomically, share retry deadlines and release incomplete membership", () =>
  run(
    Effect.gen(function* () {
      const { manager, room, reserve, join, start, transport, pump, issue } = yield* fixture({
        ownerId: "o",
        start: "ready",
        minimumPlayers: 1,
        allocation,
      });
      const attempt = (request: AuthorizedGroup) => Effect.option(manager.reserveGroup(request));
      const [two, one, retry] = yield* Effect.all([attempt(pair), attempt(single), attempt(pair)], {
        concurrency: "unbounded",
      });
      expect(two._tag).toBe("Some");
      expect(one._tag).toBe("None");
      expect(retry).toEqual(two);
      yield* TestClock.adjust("30 millis");
      expect(yield* attempt(pair)).toEqual(two);
      for (const changes of [
        { members: ["a", "a"] },
        { members: ["a", "c"] },
        { build: "v2" },
        { compatibility: "red" },
        { revision: 5 },
      ])
        expect((yield* attempt({ ...pair, ...changes }))._tag).toBe("None");
      expect((yield* Effect.flip(issue("c", "player", "pair")))._tag).toBe("RoomCapacityError");
      const a = yield* join(yield* reserve("a", "player", "pair"));
      a.session.ready();
      pump();
      expect((yield* Effect.flip(start))._tag).toBe("RoomCapacityError");
      const b = yield* reserve("b", "player", "pair");
      transport.connectClient(b).client.close();
      pump();
      expect(a.session.status).toBe("lost");
      expect((yield* join(b)).session.status).toBe("lost");
      const solo = yield* manager.reserveGroup(single);
      expect(yield* manager.reserveGroup(single)).toEqual(solo);
      expect((yield* attempt(pair))._tag).toBe("None");
      expect(yield* manager.cancelGroup("single", 4)).toBe(true);
      yield* manager.reserveGroup({ ...pair, requestId: "new" });
      for (const id of ["a", "b"]) {
        const joined = yield* join(yield* reserve(id, "player", "new"));
        joined.session.ready();
        pump();
      }
      yield* start;
      expect(yield* manager.cancelGroup("new", 4)).toBe(false);
      expect(room.seats.roster()?.players.map((p) => p.playerId)).toEqual(["a", "b"]);
    }),
  ));

for (const [grace, start] of [
  [0, 0],
  [301, 0],
  [301, 0.5],
] as const)
  test(`grace ${grace} from ${start} ms releases once at the deadline`, () =>
    run(
      Effect.gen(function* () {
        const { room, changes, join, reserve, pump, transport } = yield* fixture(
          { ownerId: "o", maxPlayers: 1 },
          grace,
        );
        let hello: Uint8Array | undefined;
        const a = yield* join(yield* reserve("a"), (bytes) => {
          if (bytes[0] === 1) hello = bytes;
          return bytes;
        });
        // A 60 Hz room can process the disconnect between whole milliseconds.
        if (start) yield* TestClock.adjust(start);
        a.session.close();
        pump();
        if (grace) {
          yield* TestClock.adjust("300 millis");
          const resumed = yield* join(yield* reserve("a"));
          expect(resumed.session.player).toBe(1);
          resumed.session.close();
          pump();
          const late = yield* reserve("a");
          const { client } = transport.connectClient(late);
          yield* TestClock.adjust("301 millis");
          client.send(0, hello!, true);
          pump();
          expect(room.state.phase === "waiting" && room.state.seats.size).toBe(0);
        }
        expect(changes.filter((c) => c.kind === "released")).toHaveLength(1);
        expect((yield* join(yield* reserve("b"))).session.player).toBe(1);
        expect(room.host.players.map((p) => p.player)).toEqual([0, 1]);
      }),
    ));

test("a declined welcome loses the new generation and settlement fences an attached candidate", () =>
  run(
    Effect.gen(function* () {
      const { room, transport, join, reserve, changes, pump, start, manager } = yield* fixture({
        ownerId: "owner",
        start: "ready",
        minimumPlayers: 1,
      });
      const first = yield* join(yield* reserve("a"));
      first.session.ready();
      pump();
      yield* start;
      const original = transport.send;
      transport.send = () => "dropped";
      const failed = yield* join(yield* reserve("a"));
      transport.send = original;
      expect(failed.session.status).toBe("lost");
      expect(first.session.status).toBe("lost");
      expect(changes.map((e) => e.kind)).toEqual(["joined", "replaced", "lost"]);
      const live = yield* join(yield* reserve("a"));
      expect(live.session.player).toBe(1);
      const pending = yield* reserve("a");
      const { client } = transport.connectClient(pending);
      const next = yield* manager.issueJoinTicket({ roomId: room.roomId, playerId: "a" });
      room.finishMatch();
      expect(manager.acceptWsUpgrade(room.roomId, next.token).ok).toBe(false);
      expect(room.seats.activate(1)).toBe(false);
      client.close();
      pump();
      expect(changes.filter((event) => event.kind === "resumed")).toHaveLength(1);
      yield* TestClock.adjust("50 millis");
      expect((yield* room.closed).closeReason).toBe("match_ended");
    }),
  ));

test("group cancellation, expiry and admission failure leave unrelated places usable", () =>
  run(
    Effect.gen(function* () {
      const { room, manager, join, reserve, pump, start } = yield* fixture({
        ownerId: "o",
        allocation,
        start: "ready",
        minimumPlayers: 1,
        maxPlayers: 3,
      });
      yield* manager.reserveGroup(pair);
      yield* TestClock.adjust("29000 millis");
      yield* manager.reserveGroup(single);
      const c = yield* join(yield* reserve("c", "player", "single"));
      c.session.ready();
      pump();
      const a = yield* join(yield* reserve("a", "player", "pair"));
      a.session.ready();
      pump();
      const late = yield* reserve("b", "player", "pair");
      yield* TestClock.adjust("1000 millis");
      pump();
      expect(a.session.status).toBe("lost");
      expect((yield* join(late)).session.status).toBe("lost");
      expect(c.session.status).toBe("playing");
      yield* start;
      expect(room.seats.roster()?.players.map((player) => player.playerId)).toEqual(["c"]);
      expect(room.seats.roster()?.vacantSeats).toEqual([1, 2]);
    }),
  ));

test("a new owner generation fences both attached roles before Hello", () =>
  run(
    Effect.gen(function* () {
      const roomId = "handoff";
      const fence = {
        roomInstanceId: "instance",
        roomIncarnation: "incarnation",
        matchId: "match",
        ownerServerId: "first",
        ownerGen: 1n,
        fenceEpoch: 1n,
        allowUnboundV1Ticket: false,
      };
      const initialState = createInitialRoomState({
        roomId,
        firstSeat: 1,
        maxPlayers: 1,
        maxSpectators: 1,
        createdAtMs: 0,
        policy: { ownerId: "o", visibility: "public", allowSpectators: true },
      });
      const admission = new RoomAdmissionController({
        ticketOrder: "connectionGen",
        roomId,
        fence,
        initialState,
        initialNowMs: 0,
        now: () => 0,
        gracePeriodMs: 1000,
        startPolicy: {},
      });
      admission.state = yield* transitionRoom(initialState, { type: "ready", nowMs: 0 });
      const tickets = createTicketAuthority({ secret: crypto.randomUUID(), now: () => 0 });
      const candidates = (["player", "spectator"] as const).map((role, index) => {
        const issued = tickets.issue({ roomId, ...fence, playerId: role, role });
        const candidate = admission.admitTicketPayload(issued.payload, 0);
        if (!candidate.ok) throw candidate.error;
        const peer = index + 1;
        expect(admission.attach(candidate.auth, peer)).toBe(true);
        return { peer, auth: candidate.auth };
      });
      fence.ownerGen++;
      for (const { peer, auth } of candidates)
        expect(admission.promotePending(auth, peer)).toBeUndefined();
      expect(
        admission.state.phase === "waiting" &&
          admission.state.seats.size + admission.state.spectators.size,
      ).toBe(0);
    }),
  ));

test("declined first Welcome pairs the committed join with exactly one leave", () =>
  run(
    Effect.gen(function* () {
      const { room, transport, join, reserve, changes } = yield* fixture({ ownerId: "owner" }, 0);
      const events: string[] = [];
      room.host.onEvent((event) => {
        if (event.type === "join" || event.type === "leave")
          events.push(event.type + "/" + event.player);
      });
      transport.send = () => "dropped";
      const failed = yield* join(yield* reserve("a"));
      expect(failed.session.status).toBe("lost");
      expect(changes.map((change) => change.kind)).toEqual(["joined", "lost", "released"]);
      expect(events).toEqual(["join/1", "leave/1"]);
    }),
  ));

test("kicking a spectator frees the place before the delayed close arrives", () =>
  run(
    Effect.gen(function* () {
      const { room, manager, join, reserve, pump } = yield* fixture({ ownerId: "owner" });
      yield* join(yield* reserve("a", "spectator"));
      yield* manager.kickPlayer(room.roomId, "owner", "a");
      expect(room.state.phase === "waiting" && room.state.spectators.size).toBe(0);
      const next = yield* reserve("b", "spectator");
      pump();
      expect((yield* join(next)).session.status).toBe("spectating");
    }),
  ));

test("ready lobby accepts idle acknowledgments but holds gameplay until the roster freezes", () =>
  run(
    Effect.gen(function* () {
      const { room, join, reserve, pump, commands, start } = yield* fixture({
        ownerId: "o",
        start: "ready",
        minimumPlayers: 2,
      });
      const first = yield* join(yield* reserve("a"));
      first.session.ready();
      first.session.ready();
      first.session.send(ping, {});
      first.local.frame(0.05);
      pump();
      const id = room.host.share(room.app.world.spawn());
      for (let i = 0; i < 10; i++) {
        yield* TestClock.adjust("1 second");
        pump();
      }
      expect(first.session.status).toBe("playing");
      expect(first.session.entity(id)).toBeUndefined();
      expect(commands).toEqual([]);
      expect(room.app.stepIndex).toBe(0);
      expect((yield* Effect.flip(start))._tag).toBe("RoomCapacityError");
      const last = yield* join(yield* reserve("b"));
      last.session.ready();
      pump();
      yield* start;
      yield* TestClock.adjust("50 millis");
      pump();
      expect(room.app.stepIndex).toBe(1);
      expect(first.session.entity(id)).toBeDefined();
      first.session.send(ping, {});
      first.local.frame(0.05);
      pump();
      expect(commands).toEqual([1]);
    }),
  ));

test("repeating an old lobby acknowledgment cannot extend the delivery deadline", () =>
  run(
    Effect.gen(function* () {
      const { room, join, reserve, pump } = yield* fixture({
        ownerId: "o",
        start: "ready",
        minimumPlayers: 1,
      });
      let first: Uint8Array | undefined;
      const { session } = yield* join(yield* reserve("a"), (bytes) =>
        bytes[0] === 3 ? (first ??= bytes) : bytes,
      );
      session.ready();
      pump();
      for (let i = 0; i < 6; i++) {
        yield* TestClock.adjust("1 second");
        pump();
      }
      expect(session.status).toBe("playing");
      yield* TestClock.adjust("1 second");
      pump();
      expect(session.status).toBe("lost");
      expect(room.app.stepIndex).toBe(0);
    }),
  ));

test("host eviction retires one managed owner, competing claims and grants before seat reuse", () =>
  run(
    Effect.gen(function* () {
      const { room, join, reserve, issue, accept, pump, changes, transport } = yield* fixture({
        ownerId: "o",
        maxPlayers: 1,
      });
      const { host, app } = room;
      const current = yield* join(yield* reserve("a"));
      const actor = app.world.spawn();
      host.share(actor, { owner: 1 });
      const unused = yield* issue("a");
      const candidate = transport.connectClient(yield* reserve("a"));
      const rejected: string[] = [];
      candidate.client.onEvent((event) => {
        if (event.type === "close") rejected.push(event.reason);
      });
      const leaves: string[] = [];
      host.onEvent((event) => {
        if (event.type === "leave") {
          expect(room.state.phase === "waiting" && room.state.seats.size).toBe(0);
          expect(app.world.get(actor, Networked).owner).toBe(0);
          leaves.push(event.reason);
        }
      });
      host.kick(1, "rotated");
      expect(host.players.map((p) => p.player)).toEqual([0]);
      expect(host.releaseSeat(1)).toBe(false);
      expect(accept(unused.token).ok).toBe(false);
      expect((yield* join(yield* reserve("b"))).session.player).toBe(1);
      pump();
      expect(current.session.status).toBe("lost");
      expect(rejected).toEqual(["rotated"]);
      expect(host.releaseSeat(1, "retired")).toBe(true);
      expect(host.releaseSeat(1)).toBe(false);
      pump();
      expect(changes.map((e) => e.kind)).toEqual(["joined", "released", "joined", "released"]);
      expect(leaves).toEqual(["rotated", "retired"]);
    }),
  ));

test("releaseSeat clears pending and suspended reservations and finishes an empty drain", () =>
  run(
    Effect.gen(function* () {
      const { room, manager, join, reserve, issue, accept, changes, start, pump } = yield* fixture({
        ownerId: "o",
        maxPlayers: 1,
      });
      const stale = yield* issue("a");
      const pending = yield* reserve("a");
      expect(room.host.releaseSeat(1)).toBe(true);
      expect(accept(stale.token).ok).toBe(false);
      expect(room.host.releaseSeat(1)).toBe(false);
      expect((yield* join(pending)).session.status).toBe("lost");
      const old = yield* join(yield* reserve("b"));
      old.session.close();
      pump();
      const retry = yield* reserve("b");
      expect(room.host.releaseSeat(1)).toBe(true);
      expect((yield* join(retry)).session.status).toBe("lost");
      const live = yield* join(yield* reserve("c"));
      yield* start;
      yield* Effect.forkChild(manager.drain());
      yield* TestClock.adjust("1 millis");
      expect(room.state.phase).toBe("draining");
      room.host.kick(1, "leaving");
      pump();
      yield* TestClock.adjust("1 millis");
      expect(live.session.status).toBe("lost");
      expect(room.state.phase).toBe("closed");
      expect((yield* room.closed).closeReason).toBe("all_left");
      expect(changes.map((e) => e.kind)).toEqual([
        "joined",
        "lost",
        "released",
        "joined",
        "released",
      ]);
    }),
  ));

test("releasing a provisional player seat leaves the committed spectator watching", () =>
  run(
    Effect.gen(function* () {
      const { room, join, reserve, pump, changes } = yield* fixture({
        ownerId: "o",
        maxPlayers: 1,
      });
      const spectator = yield* join(yield* reserve("viewer", "spectator"));
      const pending = yield* reserve("viewer");
      expect(room.host.releaseSeat(1)).toBe(true);
      pump();
      expect(spectator.session.status).toBe("spectating");
      expect((yield* join(pending)).session.status).toBe("lost");
      expect(changes).toEqual([]);
      expect((yield* join(yield* reserve("a"))).session.player).toBe(1);
    }),
  ));

test("ready can carry the first delivery acknowledgment when an idle reply was dropped", () =>
  run(
    Effect.gen(function* () {
      const { join, reserve, pump, start } = yield* fixture({
        ownerId: "o",
        start: "ready",
        minimumPlayers: 1,
      });
      const { session, client } = yield* join(yield* reserve("a"));
      const send = client.send;
      client.send = () => "accepted";
      yield* TestClock.adjust("4 seconds");
      pump();
      client.send = send;
      session.ready();
      pump();
      yield* TestClock.adjust("2 seconds");
      pump();
      expect(session.status).toBe("playing");
      yield* start;
    }),
  ));

test("waiting state packets accept only the empty acknowledgment tail", () =>
  run(
    Effect.gen(function* () {
      const { room, join, reserve, pump } = yield* fixture({
        ownerId: "o",
        start: "ready",
        minimumPlayers: 1,
      });
      const nonempty = yield* join(yield* reserve("a"), (bytes) => {
        if (bytes[0] === 3) bytes[bytes.length - 1] = 1;
        return bytes;
      });
      const trailing = yield* join(yield* reserve("b"), (bytes) =>
        bytes[0] === 3 ? new Uint8Array([...bytes, 0]) : bytes,
      );
      yield* TestClock.adjust("1 second");
      pump();
      expect(nonempty.session.status).toBe("lost");
      expect(trailing.session.status).toBe("lost");
      expect(room.app.stepIndex).toBe(0);
    }),
  ));
