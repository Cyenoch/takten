import { expect, test } from "bun:test";
import { documents, names } from "@project/documents";
import { createTestGame } from "@takten/build/testing";
import { buildApp, type App } from "@takten/core";
import { joinWorld, MemoryNetwork } from "@takten/net";
import { headlessPlatform } from "@takten/platform/headless";
import { enterScene, provideScenes } from "@takten/scene/runtime";
import { createInMemoryRoomTransport } from "@takten/server/testing";
import { Member } from "../royale/match";
import { command } from "../prediction";
import { Navigation3D } from "@takten/navigation/spatial";
import { CharacterMotor3D, Physics3D } from "@takten/physics3d";
import { createRoomManager } from "@takten/server";
import { Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { relay, relayEntity, Soldier } from "../state";
import { relayProjection } from "./projection";

async function offline(seed: number, steps: number) {
  const game = await createTestGame(import.meta.dir, { seed, record: false });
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
        expect(room.host.entity(33)).toBeUndefined();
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

test("ready relay seats use their placed soldiers and one motor writer until grace ends", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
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
        gracePeriodMs: 100,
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
        const session = joinWorld(local, {
          transport: transport.prepareClient(admitted.auth).client,
          clock: room.platform.clock,
          roomId,
        });
        const view = network.bindClient(session);
        return { local, session, view };
      });
      const one = yield* join("one");
      const two = yield* join("two");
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
        controller: "human",
      });
      expect(app.world.get(host.entity(3)!, Member).controller).toBe("bot");
      expect(two.view.checkpoint()?.actorId).toBe(2);
      expect(two.view.firstTick).toBeUndefined();
      pump();
      const origin = two.view.firstTick!;
      expect(origin).toBeGreaterThan(app.stepIndex);
      expect(two.view.submit(move, app.stepIndex)).toMatchObject({ controlGen: 1, inputSeq: 1 });
      pump();
      while (app.stepIndex < origin - 1) {
        yield* TestClock.adjust("17 millis");
        expect(app.world.getField(second, Soldier, "rifle")).toBe(ammo);
      }
      yield* TestClock.adjust("17 millis");
      expect(app.stepIndex).toBe(origin);
      expect(app.world.getField(second, Soldier, "rifle")).toBe(ammo - 1);
      expect(app.world.get(second, CharacterMotor3D)).toMatchObject({ desiredX: 4.65, owner: 4 });
      two.session.close();
      pump();
      yield* TestClock.adjust("17 millis");
      expect(app.world.get(second, Member)).toMatchObject({ controller: "human", generation: 0 });
      expect(app.world.getField(second, Soldier, "trigger")).toBe("ready");
      yield* TestClock.adjust("100 millis");
      expect(app.world.get(second, Member)).toMatchObject({ controller: "bot", seat: 0 });
      expect(host.players.map((player) => player.player)).toEqual([0, 1]);
      yield* manager.closeRoom(roomId);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
}, 30000);
