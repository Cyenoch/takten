import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { hostGame, joinGame, MemoryNetwork } from "@takten/net";
import { Effect } from "effect";
import { Tide, Diver, Phase } from "../src/game";

test("two peers recover their seats and agree after late fire and a broken connection", async () => {
  const a = await createTestGame(import.meta.dir, { seed: 42, record: false });
  const b = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const network = new MemoryNetwork({ latency: 50, lossy: false });
          const clock = { now: () => network.now };
          const host = yield* hostGame(a.app, {
            transport: network.host(),
            clock,
            minPlayers: 2,
            inputDelay: 0,
          });
          const wire = network.join();
          const client = yield* joinGame(b.app, { transport: wire, clock, inputDelay: 0 });
          function tick(n: number) {
            for (let i = 0; i < n; i++) {
              network.advance(1000 / 60);
              a.frame();
              b.frame();
            }
          }
          tick(100);
          expect(client.status).toBe("playing");
          a.hold("fire");
          b.hold("fire");
          a.hold("swap");
          a.hold("move.up");
          b.hold("move.up");
          tick(76);
          a.hold("move.up", false);
          b.hold("move.up", false);
          a.hold("swap", false);
          tick(59);
          a.hold("move.down");
          b.hold("move.down");
          tick(41);
          a.hold("move.down", false);
          b.hold("move.down", false);
          tick(96);
          a.hold("move.left");
          b.hold("move.right");
          tick(37);
          a.hold("move.left", false);
          b.hold("move.right", false);
          tick(26);
          expect(host.stats.rollbacks).toBeGreaterThan(0);
          wire.close();
          tick(15);
          expect(client.status).toBe("lost");
          const replacement = network.join();
          client.reconnect(replacement);
          tick(580);
          expect(client.status).toBe("playing");
          expect(client.seat).toBe(1);
          const results = [a, b].map((g) => {
            const tide = g.app.world.resource(Tide);
            return {
              phase: tide.phase,
              pearls: tide.pearls,
              blocks: tide.blocks,
              crew: g.entities(Diver).map((id) => g.app.world.get(id, Diver)),
            };
          });
          expect(results[0]).toEqual(results[1]);
          expect(results[0]?.phase).toBe(Phase.Won);
          expect(results[0]?.pearls).toBe(34);
          expect(results[0]?.blocks).toBeGreaterThan(0);
          a.hold("fire", false);
          b.hold("fire", false);
          a.hold("retry");
          tick(10);
          a.hold("retry", false);
          b.hold("swap");
          tick(35);
          b.hold("swap", false);
          replacement.close();
          tick(20);
          expect(client.status).toBe("lost");
          client.reconnect(network.join());
          tick(1400);
          expect(client.status).toBe("playing");
          for (const g of [a, b]) {
            expect(g.app.world.resource(Tide).phase).toBe(Phase.Lost);
            expect(g.app.world.resource(Tide).pearls).toBe(0);
          }
        }),
      ),
    );
  } finally {
    await a.close();
    await b.close();
  }
}, 20000);
