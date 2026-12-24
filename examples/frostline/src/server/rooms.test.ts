import { expect, test } from "bun:test";
import { documents, names } from "@project/documents";
import { createTestGame } from "@takten/build/testing";
import { buildApp, type App } from "@takten/core";
import { joinWorld, MemoryNetwork } from "@takten/net";
import { headlessPlatform } from "@takten/platform/headless";
import { enterScene, provideScenes } from "@takten/scene/runtime";
import { createInMemoryRoomTransport } from "@takten/server/testing";
import { Life, Match, Member } from "../royale/match";
import { Inventory } from "../royale/items";
import { addTransform3D, Transform3D } from "@takten/transform";
import { command, FragMotion } from "../prediction";
import { Navigation3D } from "@takten/navigation/spatial";
import { CharacterMotor3D, Physics3D } from "@takten/physics3d";
import { createRoomManager } from "@takten/server";
import { Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Frag, relay, relayEntity, Soldier } from "../state";
import { relayProjection } from "./projection";

async function offline(seed: number, steps: number) {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed,
    record: false,
  });
  try {
    game.platform.input.emit({ type: "keydown", code: "Enter" });
    const trace = [];
    for (let step = 0; step < steps; step++) {
      game.frame();
      trace.push(relayProjection(game.app));
    }
    return trace;
  } finally {
    await game.close();
  }
}

test("interleaved relay rooms follow their own offline traces across the other room's disposal", async () => {
  const first = await offline(42, 3);
  const second = await offline(77, 6);
  expect(first[2]).toMatchObject({
    step: 3,
    slots: 32,
    spawn: { status: "located" },
    cover: ["relay1", expect.closeTo(2.24)],
  });
  expect(first[2]!.hash).not.toBe(second[2]!.hash);
  // createTestGame has now linked the project documents for the development entry.
  const { relayRooms } = await import("./rooms");
  await Effect.runPromise(
    Effect.gen(function* () {
      const traces = new Map<App, ReturnType<typeof relayProjection>[]>();
      const options = yield* relayRooms(Redacted.make(crypto.randomUUID()), (app) => {
        const trace = traces.get(app) ?? [];
        trace.push(relayProjection(app));
        traces.set(app, trace);
      });
      const manager = yield* createRoomManager(options);
      const [a, b] = yield* Effect.all(
        [
          manager.createRoom({ roomId: "a", ownerId: "a", seed: 42 }),
          manager.createRoom({ roomId: "b", ownerId: "b", seed: 77 }),
        ],
        { concurrency: "unbounded" },
      );
      expect(a.app.world).not.toBe(b.app.world);
      expect(a.host).not.toBe(b.host);
      expect(a.platform).not.toBe(b.platform);
      expect(a.app.get(Navigation3D)).not.toBe(b.app.get(Navigation3D));
      const solverA = a.app.get(Physics3D);
      const solverB = b.app.get(Physics3D);
      expect(solverA).not.toBe(solverB);
      for (const room of [a, b]) {
        expect(room.app.stepIndex).toBe(0);
        expect(room.host.entity(1)).toBe(relayEntity(room.app.world, "player"));
        expect(room.host.entity(32)).toBeDefined();
        expect(room.host.entity(33)).toBe(room.app.world.query(Match).first());
        expect(room.platform.sockets).toHaveLength(0);
      }
      yield* manager.startRoom("a", "a");
      yield* TestClock.adjust("17 millis");
      expect(a.app.stepIndex).toBe(1);
      expect(b.app.stepIndex).toBe(0);
      yield* manager.startRoom("b", "b");
      yield* TestClock.adjust("34 millis");
      expect(traces.get(a.app)).toEqual(first);
      expect(traces.get(b.app)).toEqual(second.slice(0, 2));
      yield* manager.closeRoom("a");
      expect(() => solverA.stats()).toThrow(/disposed/);
      expect(manager.listRooms()).toHaveLength(1);
      const stopped = a.platform.clock.now();
      yield* TestClock.adjust("50 millis");
      expect(a.platform.clock.now()).toBe(stopped);
      expect(traces.get(a.app)).toHaveLength(3);
      expect(traces.get(b.app)).toEqual(second.slice(0, 5));
      yield* TestClock.adjust("17 millis");
      expect(traces.get(b.app)).toEqual(second);
      yield* manager.drain();
      expect(() => solverB.stats()).toThrow(/disposed/);
      expect(manager.listRooms()).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
}, 30000);

test("ready relay seats use their placed soldiers and one motor writer across bot takeover", async () => {
  const game = await createTestGame(import.meta.dir, {
    scene: "scenes/relay.scene",
    seed: 42,
    record: false,
  });
  await game.close();
  const { relayRooms } = await import("./rooms");
  const { client, world: network } = await import("../online");
  await Effect.runPromise(
    Effect.gen(function* () {
      const transport = createInMemoryRoomTransport(new MemoryNetwork({ lossy: false }));
      const options = yield* relayRooms(Redacted.make(crypto.randomUUID()));
      const manager = yield* createRoomManager({
        ...options,
        transportFactory: () => transport,
      });
      const room = yield* manager.createRoom({
        ownerId: "host",
        seed: 42,
        start: "ready",
        minimumPlayers: 2,
      });
      const { app, host, roomId } = room;
      const join = Effect.fnUntraced(function* (playerId: string) {
        const ticket = yield* manager.issueJoinTicket({ playerId, roomId });
        const admitted = manager.acceptWsUpgrade(roomId, ticket.token);
        if (!admitted.ok) throw admitted.error;
        const local = yield* buildApp(client(room.seed)).pipe(
          Effect.provide(headlessPlatform(options.headless)),
        );
        provideScenes(local, Object.values(documents), { names, resolveAsset: () => 0 });
        enterScene(local, relay);
        local.step();
        const wire = transport.prepareClient(admitted.auth).client;
        const packets: Uint8Array[] = [];
        const send = wire.send.bind(wire);
        wire.send = (peer, bytes, reliable) => {
          if (bytes[0] === 5) packets.push(bytes.slice());
          return send(peer, bytes, reliable);
        };
        const session = joinWorld(local, {
          transport: wire,
          clock: room.platform.clock,
          roomId,
        });
        const view = network.bindClient(session);
        return { local, session, view, wire, packets };
      });
      const one = yield* join("one");
      let two = yield* join("two");
      const pump = () => {
        transport.network.advance(0);
        host.pumpPrediction();
        transport.network.advance(0);
        one.local.frame(0);
        two.local.frame(0);
        transport.network.advance(0);
      };
      pump();
      pump();
      expect(two.view.checkpoint()).toBeUndefined();
      yield* manager.startRoom(roomId, "host");
      const second = host.entity(2)!;
      const ammo = app.world.getField(second, Soldier, "rifle");
      const move = { ...command.substitute(), moveX: 127, buttons: 3 };
      expect(() => two.view.submit(move, 0)).toThrow("start");
      yield* TestClock.adjust("17 millis");
      pump();
      expect(app.world.get(second, Member)).toMatchObject({
        seat: 2,
        slot: 1,
        generation: 1,
        controller: "human",
      });
      expect(app.world.get(host.entity(3)!, Member).controller).toBe("bot");
      expect(two.view.checkpoint()?.actorId).toBe(2);
      expect(two.view.firstTick).toBeUndefined();
      pump();
      const cues: string[] = [];
      two.view.onCue((cue) => cues.push(cue));
      const origin = two.view.firstTick!;
      expect(origin).toBeGreaterThan(app.stepIndex);
      expect(two.view.submit(move, app.stepIndex)).toMatchObject({ controlGen: 1, inputSeq: 1 });
      pump();
      const ack = two.view.checkpoint()!.ackInputSeq;
      expect(two.view.checkpoint()!.state.armor).not.toBe(17);
      app.world.setField(second, Soldier, "armor", 17);
      while (app.stepIndex < origin - 1) {
        yield* TestClock.adjust("17 millis");
        expect(app.world.getField(second, Soldier, "rifle")).toBe(ammo);
      }
      pump();
      expect(two.view.checkpoint()).toMatchObject({ ackInputSeq: ack, state: { armor: 17 } });
      expect(cues).toEqual(["fire"]);
      expect(two.view.state()!.armor).toBe(17);
      yield* TestClock.adjust("17 millis");
      expect(app.stepIndex).toBe(origin);
      expect(app.world.getField(second, Soldier, "rifle")).toBe(ammo - 1);
      expect(app.world.get(second, CharacterMotor3D)).toMatchObject({ desiredX: 4.65, owner: 4 });
      const stale = two.packets.at(-1)!;
      const w = app.world;
      const first = host.entity(1)!;
      w.query(Soldier).each((id, actor) => {
        if (id !== second && id !== first) actor.health = 0;
      });
      const squad = w.getField(second, Member, "squad");
      expect(
        (yield* Effect.result(manager.issueJoinTicket({ roomId, playerId: "late" })))._tag,
      ).toBe("Failure");
      two.session.close();
      one.session.close();
      pump();
      yield* TestClock.adjust("17 millis");
      expect(app.world.get(second, Member)).toMatchObject({
        controller: "bot",
        seat: 2,
        generation: 2,
      });
      expect(app.world.getField(second, Soldier, "trigger")).toBe("ready");
      yield* TestClock.adjust(29950);
      expect(app.stepIndex).toBeGreaterThan(1790);
      const shell = w.spawn();
      const { x, y, z } = w.get(second, Transform3D);
      addTransform3D(w, shell, { x, y: y + 1, z });
      w.add(shell, Frag, { owner: second, fuse: 45, vx: 4 });
      const deadline = app.stepIndex + 600;
      w.set(second, Life, { phase: "downed", bleedOutAt: deadline, downedHealth: 73 });
      w.set(second, Inventory, { revision: 9, backpack: "pack-4" });
      yield* TestClock.adjust(32);
      two = yield* join("two");
      pump();
      pump();
      pump();
      expect(two.view.checkpoint()).toMatchObject({
        actorId: 2,
        controlGen: 2,
        state: { kitRevision: 9, backpack: "pack-4", lifePhase: "downed", bleedOutAt: deadline },
      });
      expect(two.local.world.query(FragMotion).isEmpty()).toBe(false);
      expect(w.getField(second, Member, "controller")).toBe("bot");
      two.wire.send(0, stale, true);
      pump();
      yield* TestClock.adjust(1);
      expect(
        (yield* Effect.result(manager.issueJoinTicket({ roomId, playerId: "one" })))._tag,
      ).toBe("Failure");
      const remaining = w.getField(second, Soldier, "rifle");
      yield* TestClock.adjust(50);
      expect(w.get(second, Member)).toMatchObject({
        controller: "human",
        seat: 2,
        generation: 3,
        squad,
      });
      expect(w.getField(first, Member, "controller")).toBe("bot");
      expect(w.get(second, Life)).toMatchObject({ bleedOutAt: deadline, downedHealth: 73 });
      expect(w.getField(second, Soldier, "rifle")).toBe(remaining);
      expect(w.getField(shell, Frag, "owner")).toBe(second);
      expect(w.getField(shell, Transform3D, "x")).toBeGreaterThan(x);
      yield* manager.closeRoom(roomId);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
}, 30000);
