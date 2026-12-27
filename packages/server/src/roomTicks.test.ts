import { expect, test } from "bun:test";
import { buildApp, createApp, Time } from "@takten/core";
import {
  createHitHistory,
  defineNetMessage,
  joinWorld,
  MemoryNetwork,
  replicationPlugin,
} from "@takten/net";
import { Clock, Duration, Effect } from "effect";
import { TestClock } from "effect/testing";

import { createBundledServer } from "./bundled";
import { createRoomManager } from "./roomManager";
import { planWake } from "./roomTicks";
import { createInMemoryRoomTransport } from "./testing";

for (const [rate, first, second] of [
  [30, 33_333_334n, 66_666_667n],
  [60, 16_666_667n, 33_333_334n],
] as const) {
  test(rate + " Hz deadlines retain fractional time and charge only completed steps", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const epochNs = yield* Clock.monotonicTimeNanos;
        const running = { epochNs, executed: 0n };
        yield* TestClock.adjust(Duration.nanos(first - 1n));
        expect(planWake(running, yield* Clock.monotonicTimeNanos, rate)).toEqual({
          due: 0n,
          quota: 0,
          nextDeadlineNs: first,
        });
        yield* TestClock.adjust(Duration.nanos(1n));
        expect(planWake(running, yield* Clock.monotonicTimeNanos, rate).quota).toBe(1);
        running.executed++;
        expect(planWake(running, yield* Clock.monotonicTimeNanos, rate).nextDeadlineNs).toBe(
          second,
        );
        yield* TestClock.adjust(Duration.nanos(1_000_000_000n - first));
        expect(planWake(running, yield* Clock.monotonicTimeNanos, rate)).toEqual({
          due: BigInt(rate - 1),
          quota: 3,
          nextDeadlineNs: second,
        });
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );
}

const result = defineNetMessage("Result", { tick: Time.schema.step });
const builder = ({ seed, stepRate }: { seed: number; stepRate: number }) =>
  createApp({ seed, stepRate }).use(
    replicationPlugin({ version: "ticks", components: [], messages: [result] }),
  );

test("waiting rooms pump frames and start at the actual transition, including fractional resume", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const manager = yield* createRoomManager({
        mode: "replication",
        buildApp: builder,
        stepRate: 60,
      });
      const room = yield* manager.createRoom({ ownerId: "a" });
      const ticks: number[] = [];
      room.app.onAfterStep(() => ticks.push(room.app.stepIndex), { committed: true });
      yield* TestClock.adjust("105 millis");
      expect(room.platform.clock.now()).toBeGreaterThan(95);
      expect(room.app.stepIndex).toBe(0);
      yield* manager.startRoom(room.roomId, "a");
      yield* TestClock.adjust("16 millis");
      expect(ticks).toEqual([]);
      yield* TestClock.adjust("1 millis");
      expect(ticks).toEqual([1]);
      yield* TestClock.adjust("8 millis");
      room.app.setExecutionPhase("paused_idle");
      yield* TestClock.adjust("3 seconds");
      expect(ticks).toEqual([1]);
      room.app.setExecutionPhase("playing");
      yield* TestClock.adjust("8 millis");
      expect(ticks).toEqual([1]);
      yield* TestClock.adjust("1 millis");
      expect(ticks).toEqual([1, 2]);
      yield* manager.closeRoom(room.roomId);
      const stopped = room.platform.clock.now();
      yield* TestClock.adjust("1 second");
      expect(room.platform.clock.now()).toBe(stopped);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

// Keep timer delivery under TestClock control while a delayed event loop accumulates debt.
const harness = Effect.fnUntraced(function* (rate = 60, inputs: readonly number[] = []) {
  const clock = yield* Clock.Clock;
  let lag = 0n;
  const read = () => clock.monotonicTimeNanosUnsafe() + lag;
  const delayed: Clock.Clock = {
    ...clock,
    monotonicTimeNanosUnsafe: read,
    monotonicTimeNanos: Effect.sync(read),
  };
  const transport = createInMemoryRoomTransport(new MemoryNetwork({ lossy: false }));
  const frames: number[] = [];
  const durations: number[] = [];
  const snapshots: string[] = [];
  const manager = yield* createRoomManager({
    mode: "replication",
    stepRate: rate,
    worldOptions: { rate: 30 },
    buildApp: (context) =>
      builder(context)
        .system("update", "advance", () => (world, dt) => {
          const delta = inputs[world.resource(Time).step] ?? 0;
          for (let i = 0; i < delta; i++) world.rng.nextU32();
          durations.push(dt);
        })
        .frame("count", () => ({ steps }) => {
          frames.push(steps);
        }),
    transportFactory: (id) => (id === "test" ? transport : createInMemoryRoomTransport()),
    gracePeriodMs: 500,
    onDrainSnapshot: ({ reason }) =>
      Effect.sync(() => {
        snapshots.push(reason);
      }),
  }).pipe(Effect.provideService(Clock.Clock, delayed));
  const room = yield* manager.createRoom({ roomId: "test", ownerId: "a", seed: 42 });
  const { app, host, roomId } = room;
  const connect = Effect.fnUntraced(function* (playerId: string) {
    const ticket = yield* manager.issueJoinTicket({ roomId, playerId });
    const accepted = manager.acceptWsUpgrade(roomId, ticket.token);
    if (!accepted.ok) throw accepted.error;
    return transport.prepareClient(accepted.auth).client;
  });
  const client = yield* connect("a");
  const stream: string[] = [];
  const clientApp = yield* buildApp(builder({ seed: room.seed, stepRate: rate }));
  const session = joinWorld(clientApp, { clock: room.platform.clock, transport: client, roomId });
  session.onMessage(result, ({ tick }) => stream.push("result " + tick));
  client.onEvent((e) => {
    if (e.type === "message" && e.bytes[0] === 3) {
      const tick = new DataView(e.bytes.buffer, e.bytes.byteOffset).getUint32(1, true);
      stream.push(tick === 0xffff_ffff ? "probe" : "state " + tick);
    }
  });
  const pump = () => transport.network.advance(0);
  pump();
  expect(session.player).toBe(1);
  const history = createHitHistory(1);
  app.onAfterStep(() => host.send(result, { tick: app.stepIndex }));
  app.onAfterStep(() => history.record(app.stepIndex, []), { committed: true });
  return {
    app,
    clientApp,
    room,
    manager,
    host,
    session,
    history,
    stream,
    frames,
    durations,
    transport,
    snapshots,
    pump,
    connect,
    start: manager.startRoom(roomId, "a"),
    stall: (ms: number) => {
      lag += BigInt(ms) * 1_000_000n;
    },
  };
});

for (const outcome of ["complete", "terminal", "fault"]) {
  test("seven steps due, " + outcome, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const {
          room,
          app,
          manager,
          history,
          frames,
          stream,
          pump,
          stall,
          start,
          transport,
          snapshots,
        } = yield* harness();
        app.onAfterStep(() => {
          if (outcome === "terminal") room.finishMatch();
          if (outcome === "fault" && app.stepIndex === 2) throw new Error("step observer failed");
        });
        yield* start;
        yield* TestClock.adjust("1 millis");
        frames.length = 0;
        stall(100);
        yield* TestClock.adjust("16 millis");
        pump();
        if (outcome !== "complete") {
          const reason = outcome === "fault" ? "simulation_error" : "match_ended";
          expect((yield* room.closed).closeReason).toBe(reason);
          expect(room.timing.committed).toBe(1);
          expect(history.has(1)).toBe(true);
          expect(history.has(2)).toBe(false);
          expect(stream).toEqual(["result 1"]);
          expect(snapshots).toEqual(outcome === "fault" ? [] : ["match_ended"]);
          yield* TestClock.adjust("1 second");
          expect(transport.closedNotices).toHaveLength(1);
          return;
        }
        expect(frames).toEqual([3]);
        expect(room.timing.debt).toBe(4n);
        yield* TestClock.adjust("1 millis");
        expect(frames).toEqual([3, 3]);
        yield* TestClock.adjust("1 millis");
        pump();
        expect(frames).toEqual([3, 3, 1]);
        for (let i = 1; i <= 7; i++) expect(history.has(i)).toBe(true);
        expect(stream).toEqual([
          "result 1",
          "result 2",
          "result 3",
          "state 3",
          "result 4",
          "result 5",
          "result 6",
          "state 6",
          "result 7",
        ]);
        expect(room.host.snapshotStats).toMatchObject({ sent: 2, skipped: 1 });
        yield* TestClock.adjust("15 millis");
        pump();
        expect(stream.slice(-2)).toEqual(["result 8", "state 8"]);
        yield* manager.closeRoom(room.roomId);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
    ),
  );
}

test("waiting link answers idle timing, missing Hello and silence expire, and drain preserves the epoch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { room, host, manager, connect, session, stream, pump, start, app } = yield* harness();
      const pending = yield* connect("pending");
      const closed: string[] = [];
      pending.onEvent((e) => {
        if (e.type === "close") closed.push(e.reason);
      });
      const silent = yield* connect("silent");
      const idleApp = yield* buildApp(builder({ seed: room.seed, stepRate: 60 }));
      const silentSession = joinWorld(idleApp, { transport: silent, clock: room.platform.clock });
      host.share(app.world.spawn(), { kind: 1 });
      pump();
      // The link completed Hello but no further traffic can reach the host.
      silent.send = () => "accepted";
      for (let i = 1; i <= 10; i++) {
        yield* TestClock.adjust("1 second");
        pump();
        if (i === 1) expect(stream).toEqual(["probe"]);
        if (i === 4) expect(closed).toEqual([]);
        if (i === 5) {
          expect(closed).toEqual(["handshake timed out"]);
          expect(silentSession.status).toBe("lost");
        }
      }
      expect(session.status).toBe("playing");
      expect(session.entity(1)).toBeUndefined();
      expect(room.timing.debt).toBe(0n);
      expect(app.stepIndex).toBe(0);
      expect(room.state.phase === "waiting" && room.state.seats.size).toBe(1);
      yield* start;
      yield* TestClock.adjust("16 millis");
      expect(app.stepIndex).toBe(0);
      yield* Effect.forkChild(manager.drain());
      yield* TestClock.adjust("1 millis");
      expect(room.state.phase).toBe("draining");
      expect(app.stepIndex).toBe(1);
      yield* manager.closeRoom(room.roomId);
      pump();
      expect(session.status).toBe("lost");
      const end = room.platform.clock.now();
      yield* TestClock.adjust("10 seconds");
      expect(room.platform.clock.now()).toBe(end);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("periodic lobby messages keep delivery acknowledgements flowing while gameplay waits", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { app, clientApp, host, pump, session, stream } = yield* harness();
      for (let frame = 0; frame < 120; frame++) {
        if (frame % 10 === 0) host.send(result, { tick: frame });
        yield* TestClock.adjust("50 millis");
        pump();
        clientApp.frame(0.05);
        pump();
      }
      expect(session.status).toBe("playing");
      expect(stream).toContain("result 110");
      expect(stream.filter((entry) => entry === "probe")).toHaveLength(6);
      expect(app.stepIndex).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("six steps of debt block admission, yield to a second room and recover", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { manager, room, stall, start, app } = yield* harness();
      const peer = yield* manager.createRoom({ ownerId: "b" });
      const order: string[] = [];
      app.onAfterStep(() => order.push("a"));
      peer.app.onAfterStep(() => order.push("b"));
      yield* start;
      yield* manager.startRoom(peer.roomId, "b");
      yield* TestClock.adjust("1 millis");
      stall(99);
      expect(room.timing.debt).toBe(6n);
      const allocation = { region: "local", build: "demo", compatibility: "v1" };
      expect(manager.capacity(allocation)).toBe("full");
      expect((yield* Effect.flip(manager.createRoom({ ownerId: "c" })))._tag).toBe(
        "RoomCapacityError",
      );
      yield* TestClock.adjust("19 millis");
      expect(order.slice(0, 6).join("")).toMatch(/^(aaabbb|bbbaaa)$/);
      expect(room.timing.debt).toBe(0n);
      expect(peer.timing.debt).toBe(0n);
      expect(manager.capacity(allocation)).toBe("create");
      expect((yield* manager.createRoom({ ownerId: "c" })).state.phase).toBe("waiting");
      expect(manager.isDraining()).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("one continuous second of overload starts one drain", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { manager, room, stall, start, app, snapshots } = yield* harness();
      const server = yield* createBundledServer({ port: 0, rooms: manager });
      const waiting = yield* manager.createRoom({ ownerId: "b" });
      yield* start;
      yield* TestClock.adjust("1 millis");
      stall(150);
      yield* TestClock.adjust("16 millis");
      expect(room.timing.debt).toBeGreaterThanOrEqual(6n);
      stall(900);
      yield* TestClock.adjust("1 millis");
      expect(manager.isDraining()).toBe(false);
      stall(101);
      yield* TestClock.adjust("1 millis");
      expect(manager.isDraining()).toBe(true);
      expect(yield* manager.drainStarted).toBe("overload");
      expect(server.readiness.isReady()).toEqual({ ready: false, reason: "draining" });
      expect((yield* waiting.closed).closeReason).toBe("overload");
      expect((yield* Effect.flip(manager.createRoom({ ownerId: "c" })))._tag).toBe(
        "ServerDrainError",
      );
      expect(app.stepIndex).toBeGreaterThan(0);
      yield* manager.closeRoom(room.roomId);
      yield* server.drain();
      expect(server.readiness.lifecycle()).toBe("stopped");
      expect(snapshots).toEqual(["overload", "manual"]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("identical quota frames ignore display time and local pauses", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const projections: number[][] = [];
      const durations: number[][] = [];
      for (const first of [0, 12]) {
        const {
          app,
          room,
          manager,
          frames,
          stall,
          start,
          durations: fixed,
        } = yield* harness(60, [2, 1, 5, 1, 3, 2]);
        const trace: number[] = [];
        const seconds: number[] = [];
        app.onFrameStart((dt) => seconds.push(dt));
        app.onAfterStep(
          () => {
            trace.push(app.world.stateHash());
          },
          { committed: true },
        );
        if (first) app.time.hold(0);
        expect(() => app.setStepper(() => ({ steps: 1, alpha: 0 }))).toThrow(/stepper/);
        yield* TestClock.adjust("2 millis");
        yield* start;
        yield* TestClock.adjust("1 millis");
        stall(first);
        yield* TestClock.adjust("16 millis");
        stall(34);
        yield* TestClock.adjust(Duration.millis(17 - first));
        stall(17);
        yield* TestClock.adjust("16 millis");
        expect(frames).toEqual([0, 1, 3, 2]);
        expect(fixed).toEqual(Array(6).fill(1 / 60));
        projections.push(trace);
        durations.push(seconds);
        yield* manager.closeRoom(room.roomId);
      }
      expect(durations[0]).not.toEqual(durations[1]);
      expect(projections[0]).toHaveLength(6);
      expect(projections[0]).toEqual(projections[1]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("a congested client still receives committed results before the next state", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { start, room, stream, transport, pump } = yield* harness(30);
      transport.waitingBytes = () => 128 * 1024;
      yield* start;
      yield* TestClock.adjust("34 millis");
      pump();
      expect(stream).toEqual(["result 1"]);
      expect(room.host.snapshotStats).toMatchObject({ sent: 0, congested: 1 });
      transport.waitingBytes = () => 0;
      yield* TestClock.adjust("33 millis");
      pump();
      expect(stream).toEqual(["result 1", "result 2", "state 2"]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

test("automatic start samples the Hello time and idle waiting rooms release all wakes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const transport = createInMemoryRoomTransport();
      const manager = yield* createRoomManager({
        mode: "replication",
        buildApp: builder,
        stepRate: 30,
        idleTimeoutMs: 200,
        transportFactory: (id) => (id === "auto" ? transport : createInMemoryRoomTransport()),
      });
      const auto = yield* manager.createRoom({
        ownerId: "a",
        roomId: "auto",
        autoStartAtPlayers: 1,
      });
      const idle = yield* manager.createRoom({ ownerId: "b" });
      yield* TestClock.adjust("123 millis");
      const ticket = yield* manager.issueJoinTicket({ roomId: "auto", playerId: "a" });
      const accepted = manager.acceptWsUpgrade("auto", ticket.token);
      if (!accepted.ok) throw accepted.error;
      const { client } = transport.prepareClient(accepted.auth);
      const local = yield* buildApp(builder({ seed: auto.seed, stepRate: 30 }));
      transport.hostTransport.onEvent((event) => {
        if (event.type !== "connect") return;
        expect(auto.state.phase).toBe("waiting");
        expect(auto.state.phase === "waiting" && auto.state.seats.size).toBe(0);
      });
      joinWorld(local, { transport: client, clock: auto.platform.clock, roomId: "auto" });
      transport.network.advance(0);
      yield* TestClock.adjust("33 millis");
      expect(auto.app.stepIndex).toBe(0);
      yield* TestClock.adjust("1 millis");
      expect(auto.app.stepIndex).toBe(1);
      yield* TestClock.adjust("43 millis");
      expect((yield* idle.closed).closeReason).toBe("idle_timeout");
      yield* manager.closeRoom("auto");
      const pending = yield* TestClock.testClockWith((clock) =>
        Effect.succeed(clock.stateUnsafe().sleeps.length),
      );
      expect(pending).toBe(0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));
