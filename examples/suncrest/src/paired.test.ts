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

type Scenario = "loading" | "recovery";

const pairedInputs = (scenario: Scenario) =>
  Effect.promise(async () => {
    const project = await Bun.file(resolve(root, "takten.json")).json();
    const files: Record<string, string> = {};
    if (scenario === "loading") {
      // Keep the server in the lobby until both WebGL clients have reported their seats.
      project.server.entry = "src/server/testing/loading.ts";
    } else {
      // Give the two real-time peers and server the CPU on software GL hosts.
      // Hardware runs exercise the ordinary renderer through recovery as well.
      if (process.env.LIBGL_ALWAYS_SOFTWARE === "1") project.entry = "src/testing/recovery.ts";
      files["tables/carrier.csv"] = await boarding();
    }
    files["takten.json"] = JSON.stringify(project);
    return { source: "session" as const, revision: scenario, files, deleted: [] };
  });

// A bot takes over a lost seat. Keep it aboard throughout admission and recovery.
async function boarding() {
  const file = "tables/carrier.csv";
  const { columnNames } = database.tables.carrier;
  const routes = parseCsvTable(await Bun.file(resolve(root, file)).text(), file, columnNames);
  const countdown = String(((admissionMs + recoveryMs) / 1000) * 60);
  return serializeCsvTable(
    columnNames,
    routes.map(({ cells }) => ({ ...cells, countdown })),
  );
}

const startDevelopment = Effect.fnUntraced(function* (scenario?: Scenario) {
  const { host: tools } = yield* captureBuildInputs(root, scenario && pairedInputs(scenario));
  const dev = yield* startDevServer(tools, {
    port: 0,
    hostname: "127.0.0.1",
    watchEngine: false,
    noServices: true,
    roomPeers: scenario && 2,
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
  async function launch(scenario: Scenario) {
    const interrupt = scenario === "loading";
    const scope = Scope.makeUnsafe();
    let navigationSettled: Promise<void> | undefined;
    try {
      const { dev, server } = await Effect.runPromise(
        Scope.provide(scope)(startDevelopment(scenario)),
      );
      const room = dev.roomDev!;
      const phase = interrupt ? "loading" : "playing";
      // Subscribe before navigating so a failed generation is always observed.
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
      if (interrupt) {
        // Sample inside the frame, before the browser discards the WebGL drawing buffer.
        const renderedPeers = () =>
          page.evaluate(`Promise.all(["A", "B"].map(async label => {
            const peer = document.getElementById("frame-" + label).contentWindow;
            const canvas = peer.document.querySelector("#game canvas");
            if (!peer.engineHot || !canvas) return null;
            await new Promise(resolve => peer.requestAnimationFrame(resolve));
            const copy = document.createElement("canvas");
            copy.width = 32;
            copy.height = 18;
            const ctx = copy.getContext("2d");
            ctx.drawImage(canvas, 0, 0, copy.width, copy.height);
            const pixels = ctx.getImageData(0, 0, copy.width, copy.height);
            if (new Set(new Uint32Array(pixels.data.buffer)).size < 2) return null;
            const gl = canvas.getContext("webgl2");
            return gl && !gl.isContextLost() ? label : null;
          }))`);
        await expect
          .poll(renderedPeers, { timeout: Math.max(1, admissionDeadline - performance.now()) })
          .toEqual(["A", "B"]);
        expect(room.status().peers).toEqual(snapshot);
      } else {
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
  const first = await launch("loading");
  expect(await launch("recovery")).not.toBe(first);
}, 150_000);
