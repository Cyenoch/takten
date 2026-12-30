import { Animations } from "@takten/animation";
import { expect, test } from "bun:test";
import { createTestGame, type GameRun } from "@takten/build/testing";
import { Platform, type PlatformStorage } from "@takten/platform";
import { createRoomManager, createBundledServer } from "@takten/server";
import { createInMemoryRoomTransport, webHandlerToHttpSend } from "@takten/server/testing";
import { Clock, Effect, Redacted } from "effect";
import { TestClock } from "effect/testing";
import { Networked } from "@takten/net";
import { Camera3D, CameraRig3D } from "@takten/camera";
import { Cutaway3D, Interior3D, VisibilityRange3D } from "@takten/graphics3d";
import { provideScenes } from "@takten/scene/runtime";
import { Render } from "@takten/render";
import { UiApi, type InspectedNode } from "@takten/ui";
import { Match, Member, Life } from "./match";
import { Motion, Intent } from "./control";

test(
  "a frozen seat survives an early disconnect, app restart and transient upgrade failure",
  () => exerciseRejoin(false),
  30_000,
);

test(
  "an expired seat before the first baseline explains the failure and offers a return to the lobby",
  () => exerciseRejoin(true),
  30_000,
);

async function exerciseRejoin(expireFirst: boolean) {
  const seedGame = await createTestGame(import.meta.dir, { record: false });
  await seedGame.close();
  const { configure } = await import("../main");
  const { network } = await import("./network");
  const { valleyRooms } = await import("../server/valley");
  const { admission } = await import("../server/admission");
  const { sessionKey } = await import("./onlineLobby");
  const { Inventory } = await import("./items");
  expect(sessionKey(true, "/_engine/room-dev/peer/A")).not.toBe(
    sessionKey(true, "/_engine/room-dev/peer/B"),
  );
  expect(sessionKey(true, "/", "?peer=A")).not.toBe(sessionKey(true, "/", "?peer=B"));
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(1000);
      const queue = admission(false, yield* Clock.Clock, network.fingerprint);
      const options = yield* valleyRooms(
        Redacted.make(crypto.randomUUID()),
        queue.ready,
        queue.parties,
      );
      const transport = createInMemoryRoomTransport();
      const manager = yield* createRoomManager({ ...options, transportFactory: () => transport });
      const room = yield* manager.createRoom({
        roomId: "valley",
        ownerId: "server",
        minimumPlayers: 1,
        start: "ready",
        allocation: queue.allocation,
        seed: 42,
      });
      yield* Effect.addFinalizer(() =>
        manager.closeRoom(room.roomId).pipe(Effect.orDie, Effect.asVoid),
      );
      const { apiLayer } = queue.bind(manager, room, () => server.wsUrl(room.roomId));
      const server = yield* createBundledServer({ rooms: manager, apiLayer });
      const http = webHandlerToHttpSend(server.webHandler);
      let storage: PlatformStorage | undefined;
      const requests: string[] = [];
      let interrupt = false,
        expired = false;
      const launch = () =>
        createTestGame(import.meta.dir, {
          seed: 42,
          record: false,
          configure: (options, start) =>
            Effect.gen(function* () {
              const base = yield* Platform;
              storage ??= base.storage;
              const api = Object.assign(Object.create(base) as typeof base, {
                storage,
                httpSend: (request: Parameters<typeof http>[0]) => {
                  requests.push(request.url);
                  if (request.url.endsWith("/resume") && (interrupt || expired)) {
                    interrupt = false;
                    return Effect.succeed({
                      statusCode: expired ? 410 : 503,
                      header: {},
                      data: JSON.stringify({ reason: "Disconnected" }),
                    });
                  }
                  return http({ ...request, url: server.url + request.url });
                },
              });
              return yield* configure(options, start, { options: "paired" }).pipe(
                Effect.provideService(Platform, api),
              );
            }),
        });
      const bind = async (game: GameRun, index = 0) => {
        // A peer can mount its first pose on the same turn as admission.
        const library = game.app.get(Animations);
        expect(library.peekMachine(library.machine("stride.machine.json"))).toBeDefined();
        expect(library.peekClip(library.clip("carbine-aim.clip.json"))).toBeDefined();
        game.frame();
        await expect.poll(() => game.platform.sockets.length, { timeout: 4000 }).toBe(index + 1);
        const socket = game.platform.sockets[index]!;
        const admitted = manager.acceptWsUpgrade(room.roomId, socket.protocols[0]!.slice(7));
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
            if (typeof bytes === "string") throw Error("Expected a binary game frame");
            client.send(0, bytes, true);
          }
          transport.network.advance(0);
          room.host.pumpPrediction();
          transport.network.advance(0);
        }
        pump();
        pump();
        pump();
        return {
          pump,
          drop() {
            client.disconnect(0, "lost link");
            socket.close();
            transport.network.advance(0);
            room.host.pumpPrediction();
          },
        };
      };
      const boot = () => Effect.promise(launch);
      const attached = (game: GameRun, index = 0) => Effect.promise(() => bind(game, index));
      const waitForSeat = (game: GameRun, link: Awaited<ReturnType<typeof bind>>) =>
        Effect.promise(async () => {
          const w = game.app.world;
          await expect
            .poll(() => {
              link.pump();
              return w.query(Member).count();
            })
            .toBe(32);
          link.pump();
          return w.get(w.query(Match).first(), Match).roster[0]!;
        });
      const key = sessionKey(true);
      const a = yield* boot();
      const initial = yield* attached(a);
      a.frame(16);
      const stage = a.app.presentation;
      // Station interiors are ready in the queue, before either seat has a baseline.
      expect(stage.query(Interior3D).count()).toBe(20);
      const stageCam = stage.query(Camera3D, CameraRig3D).first();
      const render = a.app.get(Render);
      const queuedViews = render.views.filter((view) => view.kind === "3d");
      expect(queuedViews).toHaveLength(1);
      expect(queuedViews[0]!.camera).toBe(stageCam);
      expect(queuedViews[0]!.range?.shadowDistance).toBe(queuedViews[0]!.projection.far);
      expect(stage.getField(stageCam, Camera3D, "projection")).toBe("perspective");
      const fovDeg = (stage.getField(stageCam, Camera3D, "fovY") * 180) / Math.PI;
      expect(fovDeg).toBeGreaterThanOrEqual(33);
      expect(fovDeg).toBeLessThanOrEqual(41);
      yield* manager.startRoom(room.roomId, "server");
      // The roster is frozen, but the first baseline has not yet reached the player.
      expect(room.timing.committed).toBe(0);
      expired = expireFirst;
      initial.drop();
      initial.pump();
      if (expired) {
        try {
          const ui = a.app.get(UiApi);
          yield* Effect.promise(async () => {
            await expect
              .poll(
                () => {
                  a.frame();
                  return !!find(ui.inspect(), "Return to Lobby / 返回大厅");
                },
                { timeout: 4000 },
              )
              .toBe(true);
          });
          expect(
            find(ui.inspect(), "Match ended or recovery expired / 对局已结束或重连超时"),
          ).toBeDefined();
          expect(yield* storage!.get(key)).toBeNull();
          expect(a.platform.sockets).toHaveLength(1);
        } finally {
          yield* Effect.promise(async () => a.close());
        }
        return;
      }
      const link = yield* attached(a, 1);
      expect(requests.filter((path) => path.endsWith("/matches"))).toHaveLength(1);
      expect(requests.filter((path) => path.endsWith("/resume"))).toHaveLength(1);
      expect(room.timing.committed).toBe(0);
      yield* TestClock.adjust(17);
      const first = yield* waitForSeat(a, link);
      const flight = render.views.find((view) => view.kind === "3d");
      expect(flight?.projection.far).toBeGreaterThan(queuedViews[0]!.projection.far);
      const id = room.host.entity(1)!;
      const w = room.app.world;
      expect(a.app.world.getField(first, Member, "seat")).toBe(1);
      expect(w.getField(id, Motion, "phase")).toBe("aboard");
      w.set(id, Inventory, { backpack: "pack-3", revision: 19 });
      w.mutate(id, Inventory, (kit) => {
        kit.items.set(0, "cell");
        kit.quantities.set(0, 2);
      });
      w.setField(id, Life, "health", 71);
      expect(yield* storage!.get(key)).toBeTruthy();
      link.drop();
      yield* Effect.promise(async () => a.close());
      yield* TestClock.adjust(100);
      const b = yield* boot();
      const resumed = yield* attached(b);
      const occupant = yield* waitForSeat(b, resumed);
      expect(requests.filter((p) => p.endsWith("/session"))).toHaveLength(1);
      expect(requests.at(-1)).toBe("/api/rooms/valley/resume");
      expect(b.app.world.get(occupant, Inventory)).toMatchObject({
        backpack: "pack-3",
        revision: 19,
      });
      expect(b.app.world.getField(occupant, Life, "health")).toBe(71);
      expect(b.app.world.getField(occupant, Member, "seat")).toBe(1);
      b.platform.input.emit({ type: "keydown", code: "KeyW" });
      let moved = false;
      for (let i = 0; i < 16; i++) {
        resumed.pump();
        yield* TestClock.adjust(17);
        moved ||= w.getField(id, Intent, "moveZ") < 0;
      }
      expect(moved).toBeTrue();
      interrupt = true;
      resumed.drop();
      resumed.pump();
      const retried = yield* attached(b, 1);
      for (let i = 0; i < 8; i++) {
        retried.pump();
        yield* TestClock.adjust(17);
      }
      expect(requests.filter((p) => p.endsWith("/resume"))).toHaveLength(4);
      expect(w.getField(id, Member, "controller")).toBe("human");
      const ui = b.app.get(UiApi);
      function find(node: InspectedNode, label: string): InspectedNode | undefined {
        if (node.label === label || node.focusId === label || node.text === label) return node;
        for (const child of node.children) {
          const found = find(child, label);
          if (found) return found;
        }
        return undefined;
      }
      function tap(label: string) {
        const { rect } = find(ui.inspect(), label)!;
        const { scale } = ui.viewport();
        for (const type of ["pointerdown", "pointerup"] as const) {
          b.platform.input.emit({
            type,
            id: 23,
            pointerType: "touch",
            x: (rect.x + rect.width / 2) * scale,
            y: (rect.y + rect.height / 2) * scale,
            buttons: Number(type === "pointerdown"),
          });
          b.frame();
        }
      }
      b.platform.input.emit({ type: "keydown", code: "Tab" });
      retried.pump();
      b.platform.input.emit({ type: "keyup", code: "Tab" });
      retried.pump();
      b.frame(10);
      expect(find(ui.inspect(), "Inventory")).toBeDefined();
      tap("bag-slot-0");
      tap("bag-slot-1");
      expect(find(ui.inspect(), "Online transfers unavailable")).toBeDefined();
      expect(b.app.world.get(occupant, Inventory).quantities.slice(0, 2)).toEqual([2, 0]);
      const oldMatch = b.app.world.query(Match).first();
      expired = true;
      retried.drop();
      retried.pump();
      yield* Effect.promise(async () => {
        await expect
          .poll(
            () => {
              b.frame();
              return !!find(ui.inspect(), "Return to Lobby / 返回大厅");
            },
            { timeout: 4000 },
          )
          .toBe(true);
      });
      expect(yield* storage!.get(key)).toBeNull();
      yield* Effect.promise(async () => {
        // Restore the authored presentation that headless runs normally omit.
        const { documents, names } = await import("@project/documents");
        provideScenes(b.app, Object.values(documents), { names, resolveAsset: () => 0 });
        b.frame(12);
        tap("Return to Lobby / 返回大厅");
        await expect
          .poll(() => {
            b.frame();
            return b.app.world.query(Match).first();
          })
          .not.toBe(oldMatch);
        const groups = new Set<number>();
        b.app.presentation.query(Cutaway3D, VisibilityRange3D).each((_, cutaway) => {
          groups.add(cutaway.group);
        });
        expect(groups.size).toBe(20);
        expect(find(ui.inspect(), "Inventory")).toBeUndefined();
        expect(b.app.world.query(Member).count()).toBe(0);
        expect(b.app.world.query(Networked).count()).toBe(0);
      });
      yield* Effect.promise(async () => b.close());
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
}
