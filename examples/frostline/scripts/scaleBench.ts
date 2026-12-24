// bun examples/frostline/scripts/scaleBench.ts
import assert from "node:assert/strict";
import { fullGC } from "bun:jsc";
import { createTestGame } from "@takten/build/testing";
import { buildApp, createApp } from "@takten/core";
import { joinWorld, MemoryNetwork, Networked } from "@takten/net";
import { Physics3D } from "@takten/physics3d";
import { headlessPlatform } from "@takten/platform/headless";
import { createRecorder, ReplayPlayer } from "@takten/replay";
import { createBundledServer, createRoomManager } from "@takten/server";
import { createInMemoryRoomTransport, testSocketTransport } from "@takten/server/testing";
import { Clock, Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { buttons } from "../src/royale/control";
import { Match, Member } from "../src/royale/match";

// Install project imports and keep one probe alive for the shared Rapier heap after disposal.
const probe = await createTestGame(import.meta.dir, { record: false });
const { valleyRooms, replayConfig } = await import("../src/server/valley");
const { network, Body, ordersWire } = await import("../src/royale/network");
const steps = 300;
const hz = network.profile.stepRate;
const budget = 1000 / hz;
const now = () => Bun.nanoseconds() / 1e6;
const print = (line: string) => process.stdout.write(line + "\n");
function memory() {
  const { rss, heapUsed } = process.memoryUsage();
  return [rss, heapUsed, probe.app.get(Physics3D).queryStats().wasmBytes]
    .map((n) => (n / 1048576).toFixed(1))
    .join("/");
}
function summary(samples: number[]) {
  assert(samples.length);
  samples.sort((a, b) => a - b);
  return [
    samples.reduce((a, b) => a + b) / samples.length,
    ...[50, 95, 99, 100].map((p) => samples[Math.ceil((samples.length * p) / 100) - 1]!),
  ]
    .map((n) => n.toFixed(2))
    .join("/");
}
const run = Effect.fnUntraced(function* (count: number, mode: "memory" | "ws" | "loss" | "replay") {
  const clock = yield* Clock.Clock;
  // WebSocket-style ordered delivery: a lost segment delays all later packets on its lane.
  const wire =
    mode === "ws"
      ? undefined
      : createInMemoryRoomTransport(new MemoryNetwork({ lossy: false, seed: 42 }));
  const recorder = mode === "replay" ? createRecorder(replayConfig) : undefined;
  const ready = new Set<number>();
  const secret = Redacted.make(crypto.randomUUID());
  const options = yield* valleyRooms(secret, (seat) => ready.add(seat), undefined, recorder);
  const manager = yield* createRoomManager({
    ...options,
    rateLimit: { now: clock.currentTimeMillisUnsafe },
    transportFactory: wire ? () => wire : undefined,
  });
  const server = wire ? undefined : yield* createBundledServer({ rooms: manager });
  const room = yield* manager.createRoom({
    ownerId: "host",
    seed: 42,
    start: "ready",
    minimumPlayers: count,
  });
  const { app, host, roomId, transport } = room;
  yield* Effect.addFinalizer(() => manager.closeRoom(roomId).pipe(Effect.orDie, Effect.asVoid));
  const connect = Effect.fnUntraced(function* (playerId: string) {
    const { token } = yield* manager.issueJoinTicket({ roomId, playerId });
    if (server)
      return testSocketTransport(
        new WebSocket(server.wsUrl(roomId), ["ticket." + token, "takten.v1"]),
      );
    const admitted = manager.acceptWsUpgrade(roomId, token);
    if (!admitted.ok) throw admitted.error;
    return wire!.prepareClient(admitted.auth).client;
  });
  const clients = yield* Effect.forEach(
    Array.from({ length: count }, (_, i) => "p" + i),
    (playerId) =>
      Effect.gen(function* () {
        const local = yield* buildApp(
          createApp({ stepRate: hz, deterministic: false, rollback: false }).use(network.plugin),
        );
        const client = yield* connect(playerId);

        const session = joinWorld(local, { roomId, clock: room.platform.clock, transport: client });
        yield* Effect.addFinalizer(() => Effect.sync(() => session.close()));
        return {
          playerId,
          client,
          session,
          local,
          view: network.bindClient(session),
          pending: new Map<number, number>(),
          generation: 0,
        };
      }),
  );
  const pump = () => {
    wire?.network.advance(0);
    host.pumpPrediction();
    wire?.network.advance(0);
    for (const c of clients) c.local.frame(0);
    wire?.network.advance(0);
  };
  const io = Effect.promise(() => Bun.sleep(1));
  for (let i = 0; i < 500 && ready.size < count; i++) {
    if (server) yield* io;
    pump();
  }
  assert.equal(ready.size, count);
  yield* manager.startRoom(roomId, "host");
  // Sample 1 ms past deadlines so fractional TestClock sleeps have fired even after rounding.
  yield* TestClock.adjust(1);
  const times: number[] = [],
    acks: number[] = [];
  const egress = new Map<number, number>();
  let maxPacket = 0,
    snapshots = 0,
    queued = 0,
    submitted = 0;
  const send = transport.send.bind(transport);
  transport.send = (peer, bytes, reliable) => {
    const result = send(peer, bytes, reliable);
    if (result === "accepted" || result === "queued") {
      egress.set(peer, (egress.get(peer) ?? 0) + bytes.length);
      queued += Number(result === "queued");
      if (!reliable) {
        maxPacket = Math.max(maxPacket, bytes.length);
        snapshots++;
      }
    }
    return result;
  };
  // startLoop requests its next frame after commit and snapshot publication.
  let start = 0;
  room.platform.clock.onFrameEvent!((event) => {
    if (event.app !== app) return;
    if (event.kind === "callback") start = now();
    if (event.kind === "request") times.push(now() - start);
  });
  const command = ordersWire.substitute();
  const advance = Effect.fnUntraced(function* (measure: boolean) {
    const tick = app.stepIndex;
    for (const [i, c] of clients.entries()) {
      if (c.view.firstTick === undefined) continue;
      const frame = c.view.submit({
        ...command,
        moveX: i % 2 ? 90 : -90,
        moveZ: 90,
        dive: 255,
        yaw: i / 6 - 2.5,
        levels: tick === 210 ? buttons.jump : buttons.sprint,
      });
      if (c.generation !== frame.controlGen) {
        c.pending.clear();
        c.generation = frame.controlGen;
      }
      if (measure) {
        c.pending.set(frame.inputSeq, tick);
        submitted++;
      }
    }
    const dt = Math.ceil(((tick + 1) * 1000) / hz) - Math.ceil((tick * 1000) / hz);
    if (server) yield* io;
    wire?.network.advance(dt);
    yield* TestClock.adjust(dt);
    assert.equal(app.stepIndex, tick + 1);
    if (server) yield* io;
    wire?.network.advance(0);
    for (const c of clients) {
      c.local.frame(0);
      const ack = c.view.checkpoint();
      if (!ack || ack.controlGen !== c.generation) continue;
      for (const [seq, sent] of c.pending) {
        const age = ack.ackInputSeq - seq;
        if (age < 0) break;
        if (age < 32 && !(ack.skippedMask & (1 << age))) acks.push(app.stepIndex - sent);
        c.pending.delete(seq);
      }
    }
  });
  const warm = 420;
  for (let i = 0; i < warm; i++) yield* advance(false);
  assert.equal(room.seats.roster()?.players.length, count);
  const roster = app.world.get(app.world.query(Match).first(), Match).roster;
  const controller = (id: (typeof roster)[number]) => app.world.getField(id, Member, "controller");
  assert.equal(roster.filter((id) => controller(id) === "human").length, count);
  assert.equal(roster.filter((id) => controller(id) === "bot").length, 32 - count);
  if (wire && mode === "loss")
    wire.network.conditions = { ...wire.network.conditions, latency: 40, jitter: 20, loss: 0.02 };
  times.length = 0;
  egress.clear();
  maxPacket = snapshots = queued = 0;
  const epoch = now();
  for (let i = 0; i < steps; i++) {
    if (server) {
      const wait = epoch + i * budget - now();
      if (wait > 0) yield* Effect.promise(() => Bun.sleep(wait));
    }
    yield* advance(true);
  }
  const elapsed = now() - epoch;
  const during = memory();
  assert.equal(times.length, steps);
  assert.equal(egress.size, count);
  assert(maxPacket > 0 && maxPacket <= 2048);
  const rates = [...egress.values()].map((bytes) => (bytes * hz) / steps);
  const total = rates.reduce((a, b) => a + b);
  const perClient = [Math.min(...rates), total / count, Math.max(...rates)]
    .map((n) => n.toFixed(0))
    .join("/");
  const pace = summary(times);
  const over = times.filter((t) => t > budget).length;
  const packets = snapshots;
  const peak = maxPacket;
  assert.equal(room.timing.committed, warm + steps);
  const pressure = queued;
  for (let i = 0; i < 32 && clients.some((c) => c.pending.size); i++) yield* advance(false);
  if (mode !== "loss") {
    assert.equal(submitted, count * steps);
    assert.equal(acks.length, submitted);
    assert.equal(packets, (count * steps * network.profile.snapshotRate) / hz);
  }
  if (recorder) {
    const recording = recorder.recording();
    network.authority.verify(recording);
    const offline = yield* valleyRooms(secret);
    const replica = yield* offline
      .prepareApp({
        roomId,
        seed: room.seed,
        platform: room.platform,
        stepRate: hz,
        maxPlayers: 32,
      })
      .pipe(Effect.provide(headlessPlatform(offline.headless)));
    for (const [slot, actor] of replica.world
      .get(replica.world.query(Match).first(), Match)
      .roster.entries()) {
      replica.world.add(actor, Networked, { id: slot + 1, kind: slot });
      replica.world.add(actor, Body, { slot });
    }
    const player = new ReplayPlayer(replica, recording, replayConfig);
    try {
      while (player.step()) {}
      assert(player.atEnd && !player.divergence);
      assert.equal(replica.world.stateHash(), app.world.stateHash());
      print("Replay passed: " + recording.steps.length + " steps, hash " + app.world.stateHash());
    } finally {
      player.dispose();
    }
  }
  if (mode === "loss" && wire) {
    const c = clients[0]!;
    const prior = c.view.checkpoint()!;
    for (const peer of clients) assert.equal(peer.session.status, "playing");
    const seat = c.session.player!;
    const actor = roster[seat - 1]!;
    c.client.close();
    for (let i = 0; i < 60; i++) yield* advance(false);
    assert.equal(controller(actor), "bot");
    const began = wire.network.now;
    c.client = yield* connect(c.playerId);
    c.session.reconnect(c.client, { roomId });
    for (let i = 0; i < 120 && c.view.firstTick === undefined; i++) yield* advance(false);
    assert(c.view.firstTick !== undefined);
    assert.equal(c.session.player, seat);
    assert.equal(c.view.checkpoint()!.actorId, prior.actorId);
    assert(c.view.checkpoint()!.controlGen > prior.controlGen);
    assert.equal(controller(actor), "human");
    const recovered = wire.network.now - began;
    wire.network.conditions = { ...wire.network.conditions, latency: 0, jitter: 0, loss: 0 };
    for (let i = 0; i < 15; i++) yield* advance(false);
    c.client.close();
    wire.network.advance(0);
    assert(c.view.checkpoint()!.ackInputSeq > 0);
    const disconnected = clock.currentTimeMillisUnsafe();
    assert(room.state.phase === "running" && room.state.seats.get(seat)?.status === "disconnected");
    yield* TestClock.adjust(29999);
    assert(room.state.phase === "running" && room.state.seats.get(seat)?.status === "disconnected");
    assert.equal(controller(actor), "bot");
    yield* TestClock.adjust(1);
    assert.equal(clock.currentTimeMillisUnsafe() - disconnected, 30000);
    const late = yield* Effect.result(manager.issueJoinTicket({ roomId, playerId: c.playerId }));
    assert.equal(late._tag, "Failure");
    assert(!room.state.seats.has(seat));
    assert.equal(controller(actor), "bot");
    print("Reconnect " + recovered + " ms, bot retained at 30000 ms");
  }
  return [
    mode,
    count + "+" + (32 - count),
    pace,
    over,
    summary(acks),
    acks.length + "/" + submitted,
    perClient,
    (total / 1000).toFixed(2),
    peak,
    packets,
    pressure,
    elapsed.toFixed(0),
    during,
  ];
});
try {
  const rows = [];
  for (const mode of ["replay", "memory", "ws", "loss"] as const) {
    for (const count of mode === "replay" ? [1] : mode === "loss" ? [2] : [1, 2, 8, 16, 32]) {
      fullGC();
      const before = memory();
      const row = await Effect.runPromise(
        run(count, mode).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
      );
      fullGC();
      const after = memory();
      if (mode !== "replay") rows.push([...row, before, after]);
    }
  }
  print(
    "|Link|Peers+bots|Frame ms mean/50/95/99/max|Over|ACK ticks mean/50/95/99/max|ACK/sent|B/s/client min/avg/max|KB/s|Max delta B|Deltas|Queued|Wall ms|During MiB RSS/heap/WASM|Before|After|",
  );
  print("|---".repeat(15) + "|");
  for (const row of rows) print("|" + row.join("|") + "|");
} finally {
  await probe.close();
}
