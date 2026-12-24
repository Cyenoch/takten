import { expect, test } from "bun:test";
import { buildApp, createApp, type App } from "@takten/core";
import { replicationPlugin } from "@takten/net";
import { Platform } from "@takten/platform";
import { Cause, Deferred, Effect, Exit, Fiber, Redacted } from "effect";
import { createInMemoryRoomTransport } from "./testing";
import { TestClock } from "effect/testing";

import {
  createBundledServer,
  createRoomManager,
  RoomLoadFailure,
  type BuildRoomAppContext,
  type PreparedRoomOptions,
  type RoomManagerOptions,
} from "./index";

const prepareApp = Effect.fn("test.prepare")(function* ({
  roomId,
  seed,
  stepRate,
  platform,
}: BuildRoomAppContext) {
  expect(yield* Platform).toBe(platform);
  return yield* buildApp(
    createApp({ seed, stepRate }).use(replicationPlugin({ version: "test", components: [] })),
  ).pipe(
    Effect.mapError(
      (error) => new RoomLoadFailure({ roomId, stage: "build", detail: error.message }),
    ),
  );
});

const prepared: PreparedRoomOptions = {
  mode: "replication",
  headless: {},
  prepareApp,
  bindRoom: () => Effect.void,
  maxRooms: 1,
  stepRate: 20,
  ticketSecret: Redacted.make(crypto.randomUUID()),
};

test("room manager rejects invalid startup options before reserving a room", async () => {
  for (const [options, message] of [
    [{}, /buildApp.*prepareApp/],
    [{ ...prepared, buildApp: createApp }, /buildApp.*prepareApp/],
    [{ ...prepared, mode: "rollback" }, /replication/],
    [{ ...prepared, headless: undefined }, /headless/],
    [{ ...prepared, headless: { readFile: 1 } }, /readFile/],
    [{ ...prepared, headless: { wasmModules: { solver: "bad" } } }, /wasmModules/],
    [{ ...prepared, headless: { loadWasm: () => Effect.void } }, /headless/],
    [{ ...prepared, bindRoom: undefined }, /bindRoom/],
    [{ ...prepared, ticketSecret: "plain" }, /ticketSecret/],
    [{ ...prepared, stepRate: 0 }, /stepRate/],
    [{ ...prepared, stepRate: 29.97 }, /stepRate/],
    [{ ...prepared, tickets: {} }, /tickets/],
    [{ buildApp: createApp, bindRoom: prepared.bindRoom }, /bindRoom/],
  ] as const) {
    // Exercise the JavaScript boundary.
    await expect(
      Effect.runPromise(Effect.scoped(createRoomManager(options as unknown as RoomManagerOptions))),
    ).rejects.toThrow(message);
  }
});

test("a binding keeps one reservation private and hands the original App and host to the loop", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const ready = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const apps: App[] = [];
      const steps: number[] = [];
      const manager = yield* createRoomManager({
        ...prepared,
        prepareApp: (context) =>
          prepareApp(context).pipe(Effect.tap((app) => Effect.sync(() => apps.push(app)))),
        bindRoom: Effect.fn("test.bind")(function* (room) {
          expect(room.state.phase).toBe("creating");
          expect(room.host.player).toBe(0);
          expect(room.app).toBe(apps[0]!);
          expect(room.app.options.seed).toBe(42);
          expect(room.app.options.stepRate).toBe(20);
          const unsubscribe = room.app.onAfterStep(() => steps.push(room.app.stepIndex));
          yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
          yield* Deferred.succeed(ready, undefined);
          yield* Deferred.await(resume);
        }),
      });
      const roomId = "relay";
      const creating = yield* Effect.forkChild(
        manager.createRoom({ roomId, seed: 42, ownerId: "owner" }),
      );
      yield* Deferred.await(ready);
      yield* TestClock.adjust("200 millis");
      expect(apps).toHaveLength(1);
      expect(apps[0]!.stepIndex).toBe(0);
      expect(manager.getRoom(roomId)).toBeUndefined();
      expect(manager.listRooms()).toEqual([]);
      expect(manager.acceptWsUpgrade(roomId, "pending")).toMatchObject({ ok: false, status: 404 });
      expect((yield* Effect.flip(manager.issueJoinTicket({ roomId, playerId: "p" })))._tag).toBe(
        "RoomNotFoundError",
      );
      expect((yield* Effect.flip(manager.startRoom(roomId, "owner")))._tag).toBe(
        "RoomNotFoundError",
      );
      expect((yield* Effect.flip(manager.createRoom({ ownerId: "other" })))._tag).toBe(
        "RoomCapacityError",
      );
      yield* Deferred.succeed(resume, undefined);
      const room = yield* Fiber.join(creating);
      expect(room.state.phase).toBe("waiting");
      expect(room.app).toBe(apps[0]!);
      expect(room.host.player).toBe(0);
      yield* manager.startRoom(roomId, "owner");
      yield* TestClock.adjust("50 millis");
      expect(steps).toEqual([1]);
      yield* manager.drain();
      room.platform.clock.advance(50);
      expect(steps).toEqual([1]);
      expect(() => room.app.stepIndex).toThrow(/disposed World/);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  ));

for (const stage of ["platform", "build", "scene", "bind"] as const) {
  test(`failed ${stage} releases ownership before the same name is reused`, () =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const request = { roomId: "retry", ownerId: "owner" };
          const apps: App[] = [];
          const identities: string[] = [];
          const closed: number[] = [];
          let unbound = 0;
          let attempt = 0;
          const manager = yield* createRoomManager({
            ...prepared,
            transportFactory() {
              const index = attempt++;
              const transport = createInMemoryRoomTransport();
              closed.push(0);
              return {
                ...transport,
                close(reason) {
                  closed[index]!++;
                  transport.close(reason);
                },
              };
            },
            headless: {
              readFile: async () => {
                if (attempt === 1 && stage === "platform") throw new Error("private file path");
                return Uint8Array.of(1);
              },
            },
            prepareApp: Effect.fn("test.prepareStage")(function* (context: BuildRoomAppContext) {
              const failure = new RoomLoadFailure({
                roomId: context.roomId,
                stage,
                detail: "relay rev1",
              });
              yield* context.platform.fetchBytes("relay").pipe(Effect.mapError(() => failure));
              const app = yield* prepareApp(
                attempt === 1 && stage === "build" ? { ...context, stepRate: 21 } : context,
              );
              apps.push(app);
              if (attempt === 1 && stage === "scene") return yield* failure;
              return app;
            }),
            bindRoom: Effect.fn("test.bindStage")(function* (room) {
              identities.push(room.roomInstanceId);
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => {
                  unbound++;
                }),
              );
              if (attempt === 1)
                return yield* new RoomLoadFailure({
                  roomId: room.roomId,
                  stage: "bind",
                  detail: "relay rev1",
                });
            }),
          });
          const error = yield* Effect.flip(manager.createRoom(request));
          expect(error).toMatchObject({ _tag: "RoomLoadFailure", roomId: "retry", stage });
          expect(error.message).not.toContain("private file path");
          expect(manager.listRooms()).toEqual([]);
          expect(manager.getRoomState("retry")).toBeUndefined();
          expect(manager.acceptWsUpgrade("retry", "pending").ok).toBe(false);
          expect(
            (yield* Effect.flip(manager.issueJoinTicket({ roomId: "retry", playerId: "guest" })))
              ._tag,
          ).toBe("RoomNotFoundError");
          expect(closed).toEqual([1]);
          for (const app of apps) expect(() => app.stepIndex).toThrow(/disposed World/);
          const room = yield* manager.createRoom(request);
          expect(room.fenceEpoch).toBe(2n);
          if (stage === "bind") expect(room.roomInstanceId).not.toBe(identities[0]);
          yield* manager.drain();
          expect(closed).toEqual([1, 1]);
          expect(unbound).toBe(identities.length);
        }),
      ),
    ));
}

for (const end of ["cancel", "drain"] as const) {
  for (const stage of ["load", "bind"] as const) {
    test(`${end} during ${stage} waits for cleanup and fences late completion`, () =>
      Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const request = { roomId: "relay", ownerId: "owner" };
            const entered = yield* Deferred.make<void>();
            const cleanup = yield* Deferred.make<void>();
            const release = yield* Deferred.make<void>();
            const loading = Promise.withResolvers<void>();
            let installed = 0;
            let retired = 0;
            let closed = 0;
            const suspend = Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(cleanup, undefined);
                  yield* Deferred.await(release);
                  retired++;
                }),
              );
              yield* Deferred.succeed(entered, undefined);
              yield* Effect.promise(() => loading.promise);
              installed++;
            });
            const manager = yield* createRoomManager({
              ...prepared,
              transportFactory() {
                const transport = createInMemoryRoomTransport();
                return {
                  ...transport,
                  close(reason) {
                    closed++;
                    transport.close(reason);
                  },
                };
              },
              prepareApp: (context) =>
                stage === "load" && !retired
                  ? suspend.pipe(Effect.andThen(prepareApp(context)))
                  : prepareApp(context),
              bindRoom: () => (stage === "bind" && !retired ? suspend : Effect.void),
            });
            const creator = yield* Effect.forkChild(manager.createRoom(request));
            yield* Deferred.await(entered);
            const stopping = yield* Effect.forkChild(
              end === "drain" ? manager.drain() : Fiber.interrupt(creator),
            );
            yield* Deferred.await(cleanup);
            expect(stopping.pollUnsafe()).toBeUndefined();
            expect(creator.pollUnsafe()).toBeUndefined();
            expect(manager.getRoomState("relay")?.phase).toBe("creating");
            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(stopping);
            const result = yield* Fiber.await(creator);
            if (Exit.isSuccess(result)) throw new Error("unexpected publication");
            expect(retired).toBe(1);
            expect(closed).toBe(1);
            expect(manager.listRooms()).toEqual([]);
            if (end === "cancel") {
              expect(Cause.hasInterruptsOnly(result.cause)).toBe(true);
              const next = yield* manager.createRoom(request);
              loading.resolve();
              yield* Effect.yieldNow;
              expect(manager.getRoom("relay")?.app).toBe(next.app);
              yield* manager.closeRoom("relay");
              expect(closed).toBe(2);
            } else {
              expect(result.cause.reasons[0]).toMatchObject({
                _tag: "Fail",
                error: { _tag: "ServerDrainError" },
              });
              loading.resolve();
              yield* Effect.yieldNow;
              expect(manager.getRoomState("relay")).toBeUndefined();
            }
            expect(installed).toBe(0);
          }),
        ),
      ));
  }
}

test("closing a prepared room closes only its socket and drain retires the survivor", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const server = yield* createBundledServer({ rooms: { ...prepared, maxRooms: 2 } });
        const connect = Effect.fn("test.connect")(function* (roomId: string) {
          const room = yield* server.rooms.createRoom({ roomId, ownerId: roomId });
          expect(room.host.player).toBe(0);
          const ticket = yield* server.rooms.issueJoinTicket({ roomId, playerId: roomId });
          const socket = yield* Effect.acquireRelease(
            Effect.sync(
              () =>
                new WebSocket(`${server.wsUrl(roomId)}?ticket=${encodeURIComponent(ticket.token)}`),
            ),
            (client) => Effect.sync(() => client.close()),
          );
          const closed = new Promise<number>((resolve) => {
            socket.onclose = (event) => resolve(event.code);
          });
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) => {
                socket.onopen = () => resolve();
                socket.onerror = reject;
              }),
          );
          return { socket, closed };
        });
        const [a, b] = yield* Effect.all([connect("a"), connect("b")], {
          concurrency: "unbounded",
        });
        yield* server.rooms.closeRoom("a");
        expect(yield* Effect.promise(() => a.closed)).toBe(1001);
        expect(b.socket.readyState).toBe(WebSocket.OPEN);
        yield* server.drain();
        expect(yield* Effect.promise(() => b.closed)).toBe(1001);
        expect(server.rooms.listRooms()).toEqual([]);
      }),
    ),
  ));

test("a failing finalizer remains visible and releases the reservation", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const manager = yield* createRoomManager({
          ...prepared,
          bindRoom: (room) =>
            Effect.gen(function* () {
              if (room.fenceEpoch !== 1n) return;
              yield* Effect.addFinalizer(() => Effect.die(new Error("cleanup failed")));
              return yield* new RoomLoadFailure({
                roomId: room.roomId,
                stage: "bind",
                detail: "projection",
              });
            }),
        });
        const request = { roomId: "reuse", ownerId: "a" };
        const failed = yield* Effect.exit(manager.createRoom(request));
        if (Exit.isSuccess(failed)) throw new Error("unexpected publication");
        expect(Cause.pretty(failed.cause)).toContain("cleanup failed");
        expect(Cause.pretty(failed.cause)).toContain("projection");
        const next = yield* manager.createRoom(request);
        expect(next.fenceEpoch).toBe(2n);
        yield* manager.drain();
      }),
    ),
  ));
