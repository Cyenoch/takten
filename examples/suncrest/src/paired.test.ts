import { expect, test } from "bun:test";
import { captureBuildInputs, startDevServer, type RoomDevStatus } from "@takten/build";
import { parseCsvTable, serializeCsvTable } from "@takten/tables/schema";
import { openWebView } from "@takten/tools-host";
import { Deferred, Effect, Scope, Exit } from "effect";
import { resolve } from "node:path";
import database from "./tables";

const root = resolve(import.meta.dir, "..");
const admissionMs = 45_000;
const recoveryMs = 30_000;

// A disconnected seat gets a bot. Keep the whole roster aboard for this recovery
// scenario so combat cannot retire a seat while its browser is still loading.
const boarding = Effect.promise(async () => {
  const file = "tables/carrier.csv";
  const { columnNames } = database.tables.carrier;
  const routes = parseCsvTable(await Bun.file(resolve(root, file)).text(), file, columnNames);
  const countdown = String(((admissionMs + recoveryMs) / 1000) * 60);
  const csv = serializeCsvTable(
    columnNames,
    routes.map(({ cells }) => ({ ...cells, countdown })),
  );
  return { source: "session" as const, revision: "boarding", files: { [file]: csv }, deleted: [] };
});

const startDevelopment = Effect.fnUntraced(function* (roomPeers?: 2) {
  const { host: tools } = yield* captureBuildInputs(root, roomPeers ? boarding : undefined);
  const dev = yield* startDevServer(tools, {
    port: 0,
    hostname: "127.0.0.1",
    watchEngine: false,
    noServices: true,
    roomPeers,
    onError(error) {
      throw error;
    },
  });
  return { dev, server: tools.server };
});

test("ordinary development acknowledges the proxy origin and serves the online lobby", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const { dev } = yield* startDevelopment();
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
  // Stay above the 660px stacking breakpoint while both views share the software renderer.
  await using page = await openWebView({ width: 680, height: 212 });
  async function launch(interrupt: boolean) {
    const scope = Scope.makeUnsafe();
    let navigationSettled: Promise<void> | undefined;
    try {
      const { dev, server } = await Effect.runPromise(Scope.provide(scope)(startDevelopment(2)));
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
      const admissionDeadline = performance.now() + admissionMs;
      try {
        const navigation = page.navigate(dev.url);
        navigationSettled = navigation.catch((error: unknown) => {
          Deferred.doneUnsafe(reached, Effect.fail(error));
        });
        snapshot = await Effect.runPromise(
          Deferred.await(reached).pipe(
            Effect.timeoutOrElse({
              duration: Math.max(1, admissionDeadline - performance.now()),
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
        // A cold first draw can cost a connection while the browser answers the
        // guard probe. Both original seats must still be playing after that probe.
        const livePair = async () => ({ guarded: await guarded(), ...room.status().peers });
        const playing = { guarded: true, A, B };
        await expect
          .poll(livePair, { timeout: Math.max(1, admissionDeadline - performance.now()) })
          .toMatchObject(playing);
        // Refuse resume at the HTTP boundary until the game sees the lost connection.
        // Removing this exact route exposes the ordinary proxy and its real ticket flow.
        const outage = Scope.makeUnsafe();
        const requested = Deferred.makeUnsafe<void>();
        const deadline = performance.now() + recoveryMs;
        try {
          Effect.runSync(
            server
              .route("/api/rooms/valley/resume", () => {
                Deferred.doneUnsafe(requested, Effect.void);
                return Response.json({ reason: "Temporarily unavailable" }, { status: 503 });
              })
              .pipe(Scope.provide(outage)),
          );
          expect(room.disconnectPeer(room.generation, "B").closed).toBe(true);
          await Effect.runPromise(Deferred.await(requested).pipe(Effect.timeout("10 seconds")));
          expect(room.status().peers.B).toMatchObject({ phase: "reconnecting", seat: B.seat });
          expect(await guarded()).toBe(false);
        } finally {
          await Effect.runPromise(Scope.close(outage, Exit.void));
        }
        // The client and server share a 30-second recovery window, including the outage.
        await expect
          .poll(livePair, { timeout: Math.max(1, deadline - performance.now()) })
          .toMatchObject(playing);
      }
      return room.generation;
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      await navigationSettled;
    }
  }
  const first = await launch(true);
  expect(await launch(false)).not.toBe(first);
}, 150_000);
