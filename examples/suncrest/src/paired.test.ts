import { expect, test } from "bun:test";
import { buildTools, startDevServer, type RoomDevStatus } from "@takten/build";
import { createHostEffect, openWebView } from "@takten/tools-host";
import { Deferred, Effect, Scope, Exit } from "effect";
import { resolve } from "node:path";

const startDevelopment = Effect.fnUntraced(function* (roomPeers?: 2) {
  const tools = yield* createHostEffect();
  yield* tools.host.loadAll(buildTools.map((plugin) => ({ plugin })));
  yield* tools.project.open(resolve(import.meta.dir, ".."));
  return yield* startDevServer(tools, {
    port: 0,
    hostname: "127.0.0.1",
    watchEngine: false,
    noServices: true,
    roomPeers,
    onError(error) {
      throw error;
    },
  });
});

test("ordinary development acknowledges the proxy origin and serves the online lobby", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const dev = yield* startDevelopment();
        const response = yield* Effect.promise(() =>
          fetch(new URL("/api/session", dev.url), {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ build: "dev", region: "cn", fingerprint: "obsolete" }),
          }),
        );
        expect(response.status).toBe(409);
        expect(yield* Effect.promise(() => response.json())).toEqual({
          reason: "Incompatible build or region",
        });
      }),
    ),
  );
}, 45000);

test("paired development interrupts a load and starts a new generation with two authenticated peers", async () => {
  // Keep both clients side by side while software rendering shares the CPU with the room.
  await using page = await openWebView({ width: 720, height: 256 });
  async function launch(interrupt: boolean) {
    const scope = Scope.makeUnsafe();
    let navigationSettled: Promise<void> | undefined;
    try {
      const dev = await Effect.runPromise(Scope.provide(scope)(startDevelopment(2)));
      const room = dev.roomDev!;
      const phase = interrupt ? "loading" : "playing";
      // Subscribe before navigation: both clients can mount and pass `loading` before `navigate` settles.
      const reached = Deferred.makeUnsafe<RoomDevStatus["peers"], unknown>();
      const unsubscribe = room.subscribe((lifecycle, { peers }) => {
        if (lifecycle === "failed" || lifecycle === "ended") {
          const error = new Error(`Paired room ${lifecycle}: ${JSON.stringify(peers)}`);
          Deferred.doneUnsafe(reached, Effect.fail(error));
        } else if (peers.A.phase === phase && peers.B.phase === phase) {
          Deferred.doneUnsafe(reached, Effect.succeed(peers));
        }
      });
      let snapshot: RoomDevStatus["peers"];
      try {
        const navigation = page.navigate(dev.url);
        navigationSettled = navigation.catch((error: unknown) => {
          Deferred.doneUnsafe(reached, Effect.fail(error));
        });
        snapshot = await Effect.runPromise(
          Deferred.await(reached).pipe(
            Effect.timeoutOrElse({
              duration: "45 seconds",
              orElse: () => {
                const { A, B } = room.status().peers;
                return Effect.fail(
                  new Error(`Timed out waiting for ${phase} (A: ${A.phase}, B: ${B.phase})`),
                );
              },
            }),
          ),
        );
        if (!interrupt) await navigation;
      } finally {
        unsubscribe();
      }
      const { A, B } = snapshot;
      expect({ A, B }).toMatchObject({ A: { phase }, B: { phase } });
      if (!("seat" in A && "seat" in B)) throw new Error("Missing player identities");
      expect(A.seat).not.toBe(B.seat);
      expect(A.roomId).toBe(B.roomId);
      if (!interrupt) {
        const guarded = () =>
          page.evaluate(`(() => {
            const peer = document.getElementById("frame-B").contentWindow;
            return !peer.dispatchEvent(new peer.Event("beforeunload", { cancelable: true }));
          })()`);
        await expect.poll(guarded, { timeout: 5000 }).toBe(true);
        // Hold the resume request until the disconnected tab has processed the loss.
        // The previous checkpoint still reports a competing squad throughout this gap.
        await page.evaluate(`(() => {
          const peer = document.getElementById("frame-B").contentWindow;
          const send = peer.fetch.bind(peer);
          peer.fetch = async (url, init) => {
            if (String(url).endsWith("/resume")) {
              await new Promise(resolve => { peer.resumeNow = resolve; });
              peer.fetch = send;
            }
            return send(url, init);
          };
        })()`);
        expect(room.disconnectPeer(room.generation, "B").closed).toBe(true);
        await expect
          .poll(() => room.status().peers.B.phase, { timeout: 3000, interval: 10 })
          .toBe("reconnecting");
        await expect
          .poll(
            () =>
              page.evaluate(
                'typeof document.getElementById("frame-B").contentWindow.resumeNow === "function"',
              ),
            { timeout: 5000 },
          )
          .toBe(true);
        expect(await guarded()).toBe(false);
        await page.evaluate('document.getElementById("frame-B").contentWindow.resumeNow()');
        await expect
          .poll(() => room.status().peers.B, { timeout: 10000 })
          .toMatchObject({ phase: "playing", seat: B.seat });
        await expect.poll(guarded, { timeout: 5000 }).toBe(true);
      }
      return room.generation;
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await navigationSettled;
    }
  }
  const first = await launch(true);
  expect(await launch(false)).not.toBe(first);
}, 120000);
