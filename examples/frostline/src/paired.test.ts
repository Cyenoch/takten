import { expect, test } from "bun:test";
import { buildTools, startDevServer } from "@takten/build";
import { createHostEffect, openWebView } from "@takten/tools-host";
import { Effect, Scope, Exit } from "effect";
import { resolve } from "node:path";

test("paired development interrupts a load and starts a new generation with two authenticated peers", async () => {
  await using page = await openWebView({ width: 1280, height: 720 });
  async function launch(interrupt: boolean) {
    const scope = Scope.makeUnsafe();
    try {
      const dev = await Effect.runPromise(
        Effect.gen(function* () {
          const tools = yield* createHostEffect();
          yield* tools.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* tools.project.open(resolve(import.meta.dir, ".."));
          return yield* startDevServer(tools, {
            port: 0,
            hostname: "127.0.0.1",
            watchEngine: false,
            noServices: true,
            roomPeers: 2,
            onError: (error) => {
              throw error;
            },
          });
        }).pipe(Scope.provide(scope)),
      );
      const room = dev.roomDev!;
      await page.navigate(dev.url);
      const phase = interrupt ? "loading" : "playing";
      await expect
        .poll(() => room.status().peers, { timeout: 45000, interval: 100 })
        .toMatchObject({ A: { phase }, B: { phase } });
      const { A, B } = room.status().peers;
      if (!("seat" in A && "seat" in B)) throw new Error("Missing player identities");
      expect(A.seat).not.toBe(B.seat);
      expect(A.roomId).toBe(B.roomId);
      if (!interrupt) {
        expect(room.disconnectPeer(room.generation, "B").closed).toBe(true);
        await expect
          .poll(() => room.status().peers.B.phase, { timeout: 3000, interval: 10 })
          .toBe("reconnecting");
        await expect
          .poll(() => room.status().peers.B, { timeout: 10000 })
          .toMatchObject({ phase: "playing", seat: B.seat });
      }
      return room.generation;
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  }
  const first = await launch(true);
  expect(await launch(false)).not.toBe(first);
}, 120000);
