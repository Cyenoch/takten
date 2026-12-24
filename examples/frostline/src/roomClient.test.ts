import { Platform } from "@takten/platform";
import { UiApi, type InspectedNode } from "@takten/ui";
import { createInMemoryRoomTransport, webHandlerToHttpSend } from "@takten/server/testing";
import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Assets } from "@takten/assets";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { CameraRig3D } from "@takten/camera";
import { Render } from "@takten/render";
import { sampleTransform3D } from "@takten/transform";
import { createBundledServer, createRoomManager } from "@takten/server";
import { Clock, Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";

for (const rtt of [20, 50, 100, 120])
  test(
    "authenticated 30 and 120 Hz relay clients predict the bound actor and play a tap once at " +
      rtt +
      " ms RTT",
    async () => {
      const { relayRooms } = await import("./server/rooms");
      const { configureRelayRoom } = await import("./main");
      const { createInMemoryRoomTransport } = await import("@takten/server/testing");
      const { MemoryNetwork } = await import("@takten/net");
      const network = new MemoryNetwork({ lossy: false, latency: rtt / 2 });
      const transport = createInMemoryRoomTransport(network);
      const games: Awaited<ReturnType<typeof createTestGame>>[] = [];
      try {
        await Effect.runPromise(
          Effect.gen(function* () {
            const options = yield* relayRooms(Redacted.make(crypto.randomUUID()));
            const manager = yield* createRoomManager({
              ...options,
              transportFactory: () => transport,
            });
            const roomId = "paired";
            yield* manager.createRoom({ roomId, ownerId: "owner", seed: 42 });
            const views: import("./roomClient").RelayClient[] = [];
            for (const playerId of ["a", "b"]) {
              const ticket = yield* manager.issueJoinTicket({ roomId, playerId });
              const admitted = manager.acceptWsUpgrade(roomId, ticket.token);
              if (!admitted.ok) throw admitted.error;
              const { client } = transport.prepareClient(admitted.auth);
              const configure = configureRelayRoom(
                { roomId, transport: client, clock: { now: () => network.now } },
                (view) => views.push(view),
              );
              const game = yield* Effect.promise(() =>
                createTestGame(import.meta.dir, {
                  scene: "scenes/relay.scene",
                  record: false,
                  seed: 42,
                  configure,
                }),
              );
              games.push(game);
            }
            yield* manager.startRoom(roomId, "owner");
            const cues = [0, 0],
              results = [0, 0];
            const throws: number[][] = [[], []];
            const launches: number[][] = [[], []];
            for (const [i, view] of views.entries()) {
              view.onCue((cue, frame) => {
                if (cue === "throw") throws[i]!.push(frame.inputSeq);
                if (cue === "fire") cues[i] = cues[i]! + 1;
              });
              view.onResult((cue, status, frame, objectId) => {
                if (cue === "throw" && status === "accepted") {
                  expect(objectId).toBeGreaterThan(0);
                  launches[i]!.push(frame.inputSeq);
                }
                if (cue === "fire" && status === "accepted") results[i] = results[i]! + 1;
              });
            }
            const corrections: number[] = [];
            const depths: number[][] = [[], []];
            const late = [0, 0];
            const measured = [0, 0];
            const pellets = [0, 0];
            const pad = (pressed: boolean) => ({
              index: 0,
              axes: [0, 0, 0, 0],
              buttons: Array.from({ length: 8 }, (_, i) => ({
                pressed: pressed && i === 7,
                value: Number(pressed && i === 7),
              })),
            });
            const lifecycle = rtt === 50 || rtt === 100;
            const end = lifecycle ? 352 : 280;
            const depthStart = lifecycle ? 96 : 160;
            const depthEnd = lifecycle ? 200 : 280;
            for (let frame = 1; frame <= end; frame++) {
              network.advance(1000 / 120);
              yield* TestClock.adjust(
                Math.floor((frame * 1000) / 120) - Math.floor(((frame - 1) * 1000) / 120),
              );
              for (const [i, game] of games.entries()) {
                if (i === 0 && frame % 4) continue;
                if (frame === 64 && rtt === 20) {
                  game.platform.input.emit({ type: "keydown", code: "Digit2" });
                  game.platform.input.emit({ type: "keyup", code: "Digit2" });
                }
                if (frame === 96) {
                  game.platform.input.emit({ type: "keydown", code: "Space" });
                  game.platform.input.emit({ type: "keyup", code: "Space" });
                  game.platform.input.emit({ type: "keydown", code: "KeyD" });
                }
                if (frame === 112) {
                  game.platform.input.emit({ type: "keyup", code: "KeyD" });
                  game.platform.input.emit({ type: "keydown", code: "Digit4" });
                  game.platform.input.emit({ type: "keyup", code: "Digit4" });
                }
                if (frame === 116)
                  game.platform.input.emit({ type: "keydown", code: "ArrowRight" });
                if (frame === 128) game.platform.input.emit({ type: "keyup", code: "ArrowRight" });
                if (frame === 120) {
                  game.platform.input.emit({ type: "keydown", code: "Space" });
                  game.platform.input.emit({ type: "keyup", code: "Space" });
                }
                if (lifecycle) {
                  if (frame === 204 || frame === 216) {
                    game.platform.input.emit({ type: "keydown", code: "KeyP" });
                    game.platform.input.emit({ type: "keyup", code: "KeyP" });
                  }
                  if (frame === 208 || frame === 236 || frame === 324)
                    game.platform.input.setGamepads([pad(true)]);
                  if (frame === 228) game.platform.input.setGamepads([]);
                  if (frame === 248) game.platform.hide();
                  if (frame === 252) game.platform.show();
                  if (frame === 312 || frame === 328) game.platform.input.setGamepads([pad(false)]);
                }
                game.app.frame(i === 0 ? 1 / 30 : 1 / 120);
                if (lifecycle && (frame === 224 || frame === 244 || frame === 308))
                  expect(cues[i]).toBe(1);
                if (lifecycle && frame === 324) {
                  expect(views[i]!.state()!.health).toBeGreaterThan(0);
                  expect(cues[i]).toBe(2);
                }
                if (frame === 96) expect(cues[i]).toBe(1);
                if (rtt === 20 && frame > 96 && frame <= 120) {
                  const tracer = game.app.get(Assets).texture("tracer.png");
                  let count = 0;
                  game.app.presentation
                    .query(Primitive3D, Surface3D)
                    .each((_, primitive, surface) => {
                      if (primitive.visible && surface.texture === tracer) count++;
                    });
                  pellets[i] = Math.max(pellets[i]!, count);
                }
                if (frame === 108 || frame === 308) {
                  const view = game.app.get(Render).displayedViews[0];
                  if (view?.kind !== "3d") throw new Error("missing displayed relay view");
                  const shown = game.app.presentation;
                  expect(view.cameraWorld).toBe(shown);
                  const root = shown.getField(view.camera, CameraRig3D, "subject");
                  const basis = sampleTransform3D(shown, root, 1);
                  expect(view.pose.m03).toBeCloseTo(basis.m03, 6);
                  expect(view.pose.m23 - view.pose.m22 * 42).toBeCloseTo(basis.m23, 6);
                }
                const stats = views[i]!.stats();
                if (frame > depthStart && frame <= depthEnd) depths[i]!.push(stats.inputDepth);
                if (stats.lateFraction) late[i] = late[i]! + 1;
                if (frame > 96 && frame <= 200 && measured[i] !== stats.corrections) {
                  measured[i] = stats.corrections;
                  corrections.push(stats.correctionMetres);
                }
              }
            }
            for (const [i, q] of depths.entries()) {
              q.sort((a, b) => a - b);
              const median = q[Math.floor(q.length / 2)]!;
              expect(median).toBeGreaterThanOrEqual(1);
              expect(median).toBeLessThanOrEqual(2);
              expect(late[i]).toBe(0);
            }
            corrections.sort((a, b) => a - b);
            expect(corrections[Math.floor(0.95 * corrections.length)]!).toBeLessThanOrEqual(0.03);
            expect(corrections[Math.floor(0.99 * corrections.length)]!).toBeLessThanOrEqual(0.1);
            expect(views.map((v) => v.checkpoint()?.actorId)).toEqual([1, 2]);
            expect(cues).toEqual(lifecycle ? [2, 2] : [1, 1]);
            expect(results).toEqual(cues);
            if (rtt === 20) expect(pellets).toEqual([8, 8]);
            expect(throws.map((actions) => actions.length)).toEqual([1, 1]);
            expect(launches).toEqual(throws);
            expect(views.map((v) => v.state()?.slot)).toEqual([0, 1]);
            for (const view of views) {
              expect(view.stats().rttMs).toBeGreaterThan(0);
              expect(view.checkpoint()?.controlGen).toBe(lifecycle ? 2 : 1);
              expect(view.stats().correctionMetres).toBeLessThan(0.03);
            }
            yield* manager.closeRoom(roomId);
          }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
        );
      } finally {
        for (const game of games) await game.close();
      }
    },
    30000,
  );

test("a disconnected queued client sees the cancellation and can ready and queue again", async () => {
  const { configure } = await import("./main");
  const { admission } = await import("./server/admission");
  const { relayRooms } = await import("./server/rooms");
  await Effect.runPromise(
    Effect.gen(function* () {
      const queue = admission(true, yield* Clock.Clock);
      const transport = createInMemoryRoomTransport();
      const options = yield* relayRooms(
        Redacted.make(crypto.randomUUID()),
        undefined,
        queue.ready,
        queue.parties,
      );
      const rooms = yield* createRoomManager({ ...options, transportFactory: () => transport });
      const room = yield* rooms.createRoom({
        ownerId: "server",
        roomId: "relay",
        start: "ready",
        minimumPlayers: 2,
        allocation: queue.allocation,
      });
      const { apiLayer, start } = queue.bind(rooms, room, () => server.wsUrl(room.roomId));
      const server = yield* createBundledServer({ rooms, apiLayer });
      yield* Effect.forkScoped(start);
      const httpSend = webHandlerToHttpSend(server.webHandler);
      yield* Effect.promise(async () => {
        const game = await createTestGame(import.meta.dir, {
          scene: "scenes/relay.scene",
          record: false,
          configure: (options, start) =>
            Effect.gen(function* () {
              const platform = yield* Platform;
              return yield* configure(options, start, { options: "paired" }).pipe(
                Effect.provideService(
                  Platform,
                  Object.assign(Object.create(platform) as typeof platform, {
                    httpSend: (request: Parameters<typeof httpSend>[0]) =>
                      httpSend({ ...request, url: server.url + request.url }),
                  }),
                ),
              );
            }),
        });
        try {
          const { app, platform } = game;
          const ui = app.get(UiApi);
          function find(node: InspectedNode, label: string): InspectedNode | undefined {
            if (node.label === label || node.text === label) return node;
            for (const child of node.children) {
              const found = find(child, label);
              if (found) return found;
            }
            return undefined;
          }
          const waitFor = async (label: string) => {
            await expect
              .poll(
                () => {
                  game.frame();
                  return !!find(ui.inspect(), label);
                },
                { timeout: 3000 },
              )
              .toBe(true);
            return find(ui.inspect(), label)!;
          };
          await expect.poll(() => platform.sockets.length).toBe(1);
          const socket = platform.sockets[0]!;
          const prior = queue.parties()[0]!;
          const admitted = rooms.acceptWsUpgrade(
            room.roomId,
            socket.protocols[0]!.slice("ticket.".length),
          );
          if (!admitted.ok) throw admitted.error;
          const { client } = transport.prepareClient(admitted.auth);
          client.onEvent((event) => {
            if (event.type === "message") socket.send(event.bytes);
            if (event.type === "disconnect") socket.close();
          });
          socket.accept("takten.v1");
          function pump() {
            game.frame();
            for (const bytes of socket.received.splice(0)) {
              if (typeof bytes === "string") throw new Error("Expected binary frame");
              client.send(0, bytes, true);
            }
            transport.network.advance(0);
            room.host.pumpPrediction();
            transport.network.advance(0);
          }
          pump();
          pump();
          expect(room.host.players.map((p) => p.player)).toEqual([0, 1]);
          client.disconnect(0, "interrupted load");
          pump();
          pump();
          await waitFor("Party disconnected");
          for (const label of ["Ready", "Queue"]) {
            const { rect } = await waitFor(label);
            const { scale } = ui.viewport();
            for (const type of ["pointerdown", "pointerup"] as const) {
              platform.input.emit({
                type,
                pointerType: "touch",
                id: 10,
                x: (rect.x + rect.width / 2) * scale,
                y: (rect.y + rect.height / 2) * scale,
                buttons: type === "pointerdown" ? 1 : 0,
              });
              game.frame();
            }
            if (label === "Ready") await waitFor("Unready");
          }
          await expect.poll(() => platform.sockets.length).toBe(2);
          expect(queue.parties()[0]!.requestId).not.toBe(prior.requestId);
        } finally {
          await game.close();
        }
      });
    }).pipe(Effect.scoped),
  );
}, 15000);
