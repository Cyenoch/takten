import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import type { App } from "@takten/core";
import { Navigation3D } from "@takten/navigation/spatial";
import { Physics3D } from "@takten/physics3d";
import { createRoomManager } from "@takten/server";
import { Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { relayEntity } from "../state";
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
      expect(b.platform.clock.now()).toBe(0);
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
