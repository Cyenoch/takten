import { describe, expect, test } from "bun:test";
import { createSocket, headlessPlatform } from "@takten/platform/headless";
import { Deferred, Effect, Exit, Fiber, Layer, Schema } from "effect";
import { TestClock } from "effect/testing";

import { createApp } from "../../../core/src/index";
import { buildTestApp } from "../../../core/src/testing";
import { defineComponent, f32, i32, u32 } from "../../../ecs/src/index";
import { ByteWriter } from "../../../net/src/bytes";
import {
  MemoryNetwork,
  defineNetMessage,
  hostWorld,
  joinWorld,
  replicate,
  replicationPlugin,
  type Transport,
  type TransportEvent,
} from "../../../net/src/index";
import {
  MAX_UINT64,
  PositiveUint64StringFromBigInt,
  SplitFailoverUnavailableError,
  SplitFenceRejectedError,
  SplitJoinTicketResponseSchema,
  createPlatformSocketNetTransport,
  createSplitRoomFailoverController,
  decodePositiveUint64String,
  encodePositiveUint64String,
} from "./index";

const Place = defineComponent("Place", { x: f32(0), y: f32(0), angle: f32(0) });
const Health = defineComponent("Health", { hp: i32(100) });
const Hit = defineNetMessage("Hit", { target: u32(0), damage: i32(0) });
const Aim = defineNetMessage("Aim", { count: u32(0) }, { reliable: false });

const buildWorld = () =>
  buildTestApp(
    createApp({ stepRate: 60, seed: 1 }).use(
      replicationPlugin({
        version: "split-test",
        components: [
          replicate(Place, { interpolate: { x: "linear", y: "linear", angle: "angle" } }),
          replicate(Health, { isValid: ({ hp }) => hp <= 100 }),
        ],
        messages: [Hit, Aim],
      }),
    ),
  );

describe("@takten/api-client/split failover controller, u64 schema & ClientWorld activeRoomFence", () => {
  test("PositiveUint64StringFromBigInt & SplitJoinTicketResponseSchema round-trip MAX_UINT64 and reject non-canonical values (R17-1)", async () => {
    const decodeU64 = Schema.decodeUnknownSync(PositiveUint64StringFromBigInt);
    expect(decodeU64("1")).toBe(1n);
    expect(decodeU64("9007199254740993")).toBe(9_007_199_254_740_993n);
    expect(decodeU64("18446744073709551615")).toBe(MAX_UINT64);
    expect(encodePositiveUint64String(MAX_UINT64)).toBe("18446744073709551615");
    expect(decodePositiveUint64String("0")).toBeUndefined();
    expect(decodePositiveUint64String("01")).toBeUndefined();

    const validWire = {
      ticket: "tok-1",
      wsUrl: "ws://127.0.0.1:3000/rooms/r1/ws",
      roomId: "r1",
      roomIncarnation: "inc-2",
      fenceEpoch: "18446744073709551615",
      ownerServerId: "gs-2",
      ownerGen: "9007199254740993",
    };
    const decoded = Schema.decodeUnknownSync(SplitJoinTicketResponseSchema)(validWire);
    expect(decoded.fenceEpoch).toBe(MAX_UINT64);
    expect(decoded.ownerGen).toBe(9_007_199_254_740_993n);

    for (const badEpoch of [0, 1, "0", "01", "-1", " 1", "1.5", "18446744073709551616"]) {
      expect(() =>
        Schema.decodeUnknownSync(SplitJoinTicketResponseSchema)({
          ...validWire,
          fenceEpoch: badEpoch,
        }),
      ).toThrow();
    }
  });

  test("failover controller retries 503 electing tickets (TestClock), rejects stale/split-brain fences, drives ClientWorld.switchTransport multi-frame rebuild, blocks stale onMessage, and resets on leaveRoom (R14-1, R15-3, R16-2)", async () => {
    // 1. GS1 (fenceEpoch = 1n, "gs1") with stale entity + 59 shared entities (> 1100B lossy packet budget)
    const net1 = new MemoryNetwork({ latency: 5, lossy: true });
    const clock1 = { now: () => net1.now };
    const gs1App = buildWorld();
    const gs1 = hostWorld(gs1App, {
      transport: net1.host(),
      clock: clock1,
      fenceEpoch: 1n,
      roomIncarnation: "gs1",
    });

    const t1Inner = net1.join();
    const t1Listeners = new Set<(ev: TransportEvent) => void>();
    let t1Closed = false;
    const t1: Transport = {
      lossy: t1Inner.lossy,
      send: (peer, bytes, reliable) => t1Inner.send(peer, bytes, reliable),
      waitingBytes: (peer) => t1Inner.waitingBytes(peer),
      disconnect: (peer, reason) => t1Inner.disconnect(peer, reason),
      onEvent(listener) {
        t1Listeners.add(listener);
        const unsub = t1Inner.onEvent(listener);
        return () => {
          t1Listeners.delete(listener);
          unsub();
        };
      },
      close(reason) {
        t1Closed = true;
        t1Inner.close(reason);
      },
    };

    const clientApp = buildWorld();
    const client = joinWorld(clientApp, { transport: t1, clock: clock1, roomId: "room-split" });
    const receivedHits: Array<number> = [];
    client.onMessage(Hit, ({ target }) => receivedHits.push(target));

    for (let i = 1; i <= 69; i++) {
      const eid = gs1App.world.spawn();
      gs1App.world.add(eid, Place, { x: i * 10 });
      gs1App.world.add(eid, Health, { hp: 100 });
      gs1.share(eid);
    }
    const staleEid = gs1App.world.spawn();
    gs1App.world.add(staleEid, Place, { x: 999 });
    gs1App.world.add(staleEid, Health, { hp: 50 });
    const staleId = gs1.share(staleEid);
    expect(staleId).toBe(70);

    for (let i = 0; i < 60; i++) {
      net1.advance(1000 / 60);
      gs1App.frame(1 / 60);
      clientApp.frame(1 / 60);
    }
    expect(client.status).toBe("playing");
    expect(client.activeRoomFence).toEqual({
      roomId: "room-split",
      fenceEpoch: 1n,
      roomIncarnation: "gs1",
    });
    expect(client.entity(staleId)).toBeDefined();

    gs1.send(Hit, { target: 1, damage: 5 });
    for (let i = 0; i < 15; i++) {
      net1.advance(1000 / 60);
      gs1App.frame(1 / 60);
      clientApp.frame(1 / 60);
    }
    expect(receivedHits).toEqual([1]);

    // Capture T1 listeners before switch to simulate late in-flight frame ignoring unsubscribe
    const capturedT1Listeners = Array.from(t1Listeners);

    // 2. GS2 takes over at fenceEpoch = 2n, roomIncarnation = "gs2" with 65 entities (without staleId)
    const net2 = new MemoryNetwork({ latency: 5, lossy: true });
    const clock2 = { now: () => net2.now };
    const gs2App = buildWorld();
    const gs2 = hostWorld(gs2App, {
      transport: net2.host(),
      clock: clock2,
      fenceEpoch: 2n,
      roomIncarnation: "gs2",
    });
    for (let i = 0; i < 65; i++) {
      const eid = gs2App.world.spawn();
      gs2App.world.add(eid, Place, { x: 2000 + i });
      gs2App.world.add(eid, Health, { hp: 90 });
      gs2.share(eid);
    }

    // 3. Reject same-epoch different-incarnation & stale epoch tickets BEFORE opening any transport!
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const staleController = createSplitRoomFailoverController({
            roomId: "room-split",
            world: client,
            fetchTicket: () =>
              Effect.succeed({
                ticket: "tok-stale",
                wsUrl: "ws://127.0.0.1/rooms/room-split/ws",
                roomId: "room-split",
                roomIncarnation: "gs-split-brain",
                fenceEpoch: "1",
                ownerServerId: "gs-other",
                ownerGen: "1",
              }),
          });
          const staleExit = yield* Effect.exit(staleController.failover());
          expect(Exit.isFailure(staleExit)).toBe(true);
          if (Exit.isFailure(staleExit)) {
            const r = staleExit.cause.reasons[0];
            expect(r?._tag === "Fail" && r.error instanceof SplitFenceRejectedError).toBe(true);
            if (r?._tag === "Fail" && r.error instanceof SplitFenceRejectedError) {
              expect(r.error.reason).toBe("incarnation_mismatch");
            }
          }
        }),
      ).pipe(Effect.provide(Layer.merge(headlessPlatform(), TestClock.layer()))),
    );

    // 4. Failover controller handles 2x 503 electing retries via TestClock, then switches to GS2!
    let fetchAttempt = 0;
    let statePacketsFromGs2 = 0;

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const controller = createSplitRoomFailoverController({
            roomId: "room-split",
            world: client,
            maxFetchAttempts: 4,
            promoteTimeoutMs: 5_000,
            fetchTicket: () =>
              Effect.suspend(() => {
                fetchAttempt += 1;
                if (fetchAttempt <= 2) {
                  return Effect.fail(
                    new SplitFailoverUnavailableError({
                      roomId: "room-split",
                      status: 503,
                      retryAfterMs: 1_000,
                      detail: "room electing",
                    }),
                  );
                }
                return Effect.succeed({
                  ticket: "tok-gs2",
                  wsUrl: "ws://127.0.0.1/rooms/room-split/ws",
                  roomId: "room-split",
                  roomIncarnation: "gs2",
                  fenceEpoch: "2",
                  ownerServerId: "gs-2",
                  ownerGen: "1",
                });
              }),
            createTransport: () =>
              Effect.sync(() => {
                const t2Raw = net2.join();
                return {
                  lossy: t2Raw.lossy,
                  send: (peer, bytes, reliable) => t2Raw.send(peer, bytes, reliable),
                  waitingBytes: (peer) => t2Raw.waitingBytes(peer),
                  disconnect: (peer, reason) => t2Raw.disconnect(peer, reason),
                  onEvent: (listener) =>
                    t2Raw.onEvent((event) => {
                      if (event.type === "message" && event.bytes[0] === 3) {
                        statePacketsFromGs2 += 1;
                      }
                      listener(event);
                    }),
                  close: (reason) => t2Raw.close(reason),
                };
              }),
          });

          let staleClearedAtSwitch = false;
          const unsubCheck = client.onEvent((ev) => {
            if (ev.type === "start" && client.activeRoomFence?.fenceEpoch === 2n) {
              staleClearedAtSwitch = client.entity(staleId) === undefined;
            }
          });
          const failoverFiber = yield* Effect.forkChild(controller.failover());
          // Advance TestClock through the 2 x 1_000ms electing retries
          yield* TestClock.adjust("1000 millis");
          yield* TestClock.adjust("1000 millis");
          // Drive GS2 & client frames so hello -> welcome(2n, "gs2") promotes
          for (let i = 0; i < 10; i++) {
            net2.advance(1000 / 60);
            gs2App.frame(1 / 60);
            clientApp.frame(1 / 60);
            yield* Effect.yieldNow;
          }

          const newFence = yield* Fiber.join(failoverFiber);
          unsubCheck();
          expect(newFence).toEqual({
            roomId: "room-split",
            fenceEpoch: 2n,
            roomIncarnation: "gs2",
          });
          expect(fetchAttempt).toBe(3);
          expect(t1Closed).toBe(true);
          expect(staleClearedAtSwitch).toBe(true);
          // Stale entity from GS1 destroyed immediately at welcome switch and absent after rebuild!
          expect(client.entity(staleId)).toBeUndefined();

          // Late old-epoch WorldMessage.messages (Hit) delivered through stale T1 listener triggers 0 onMessage!
          const staleMsg = new ByteWriter().u8(4).u8(0).u32(999).u32(77);
          for (const l of capturedT1Listeners) {
            l({ type: "message", peer: 0, bytes: staleMsg.bytes() });
          }
          expect(receivedHits).toEqual([1]);

          // Finish multi-frame FLAG_HEADER rebuild from GS2
          for (let i = 0; i < 90; i++) {
            net2.advance(1000 / 60);
            gs2App.frame(1 / 60);
            clientApp.frame(1 / 60);
          }
          expect(statePacketsFromGs2).toBeGreaterThanOrEqual(2);

          // New GS2 Hit messages work cleanly
          gs2.send(Hit, { target: 42, damage: 10 });
          for (let i = 0; i < 15; i++) {
            net2.advance(1000 / 60);
            gs2App.frame(1 / 60);
            clientApp.frame(1 / 60);
          }
          expect(receivedHits).toEqual([1, 42]);

          // leaveRoom clears activeRoomFence so a new JoinSession can start at epoch 1n
          controller.leaveRoom("done");
          expect(client.activeRoomFence).toBeUndefined();
        }),
      ).pipe(Effect.provide(Layer.merge(headlessPlatform(), TestClock.layer()))),
    );
  });

  test("createPlatformSocketNetTransport rejects pre-open frames, borrows inbound bytes, and closes cleanly", () => {
    const sent: Array<Uint8Array | string> = [];
    const socketListeners = new Set<(ev: any) => void>();
    let state: "connecting" | "open" | "closed" = "connecting";
    const fakeSocket = {
      get state() {
        return state;
      },
      protocol: "takten.v1",
      bufferedAmount: 0,
      send(data: Uint8Array | string) {
        sent.push(data);
      },
      close() {
        state = "closed";
        for (const l of socketListeners) l({ type: "close", code: 1000, reason: "ok" });
      },
      onEvent(l: (ev: any) => void) {
        socketListeners.add(l);
        return () => socketListeners.delete(l);
      },
    };

    const transport = createPlatformSocketNetTransport(fakeSocket);
    const seen: Array<TransportEvent> = [];
    transport.onEvent((e) => seen.push(e));

    expect(transport.send(0, Uint8Array.of(9, 8), true)).toBe("dropped");
    expect(sent).toHaveLength(0);

    state = "open";
    for (let i = 0; i < 2; i++)
      for (const l of socketListeners) l({ type: "open", protocol: "takten.v1" });
    expect(seen).toEqual([{ type: "connect", peer: 0 }]);
    expect(sent).toHaveLength(0);
    expect(transport.send(0, Uint8Array.of(9, 8), true)).toBe("accepted");
    expect(sent).toHaveLength(1);
    expect(Array.from(sent[0] as Uint8Array)).toEqual([9, 8]);

    const rawIn = Uint8Array.of(1, 2, 3);
    for (const l of socketListeners) l({ type: "message", data: rawIn });

    const msgEv = seen.find((e) => e.type === "message");
    expect(msgEv?.type === "message" && Array.from(msgEv.bytes)).toEqual([1, 2, 3]);

    for (const l of socketListeners) l({ type: "message", data: "ticket.private" });
    expect(seen.at(-1)).toEqual({ type: "close", reason: "binary frames required" });
    transport.close("bye");
    expect(seen.at(-1)?.type).toBe("close");
  });

  test("live rolling switchTransport tolerates old transport close ('lost' event), timeout/interrupt closes replacement transport, and concurrent failover() is single-flight + invalidated by leaveRoom/startNewJoinSession", async () => {
    const net1 = new MemoryNetwork({ latency: 5, lossy: true });
    const clock1 = { now: () => net1.now };
    const gs1App = buildWorld();
    const gs1 = hostWorld(gs1App, {
      transport: net1.host(),
      clock: clock1,
      fenceEpoch: 1n,
      roomIncarnation: "gs1",
    });

    const t1 = net1.join();
    const clientApp = buildWorld();
    const client = joinWorld(clientApp, { transport: t1, clock: clock1, roomId: "room-roll" });
    for (let i = 0; i < 15; i++) {
      net1.advance(1000 / 60);
      gs1App.frame(1 / 60);
      clientApp.frame(1 / 60);
    }
    expect(client.status).toBe("playing");

    const net2 = new MemoryNetwork({ latency: 5, lossy: true });
    const clock2 = { now: () => net2.now };
    const gs2App = buildWorld();
    const gs2 = hostWorld(gs2App, {
      transport: net2.host(),
      clock: clock2,
      fenceEpoch: 2n,
      roomIncarnation: "gs2",
    });
    void gs1;
    void gs2;

    // 1. Live rolling switchTransport: old GS1 t1 closes ("lost" event emitted on world!) BEFORE GS2 welcome arrives -> MUST NOT abort!
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let t2CreatedCount = 0;
          const controller = createSplitRoomFailoverController({
            roomId: "room-roll",
            world: client,
            promoteTimeoutMs: 5_000,
            fetchTicket: () =>
              Effect.succeed({
                ticket: "tok-roll-2",
                wsUrl: "ws://127.0.0.1/rooms/room-roll/ws",
                roomId: "room-roll",
                roomIncarnation: "gs2",
                fenceEpoch: "2",
                ownerServerId: "gs-2",
                ownerGen: "1",
              }),
            createTransport: () =>
              Effect.sync(() => {
                t2CreatedCount += 1;
                return net2.join();
              }),
          });

          // Start TWO concurrent failovers -> single-flight coalesces into 1 transport!
          const f1 = yield* Effect.forkChild(controller.failover());
          const f2 = yield* Effect.forkChild(controller.failover());
          yield* Effect.yieldNow;
          expect(t2CreatedCount).toBe(1);

          // Old t1 drops AFTER switchTransport installed pending t2 -> advance net1 to deliver "close" and verify ClientWorld emits "lost"
          let sawLostEvent = false;
          const unsubLost = client.onEvent((ev) => {
            if (ev.type === "lost") sawLostEvent = true;
          });
          t1.close("gs1 shutting down");
          for (let i = 0; i < 4; i++) {
            net1.advance(10);
            clientApp.frame(1 / 60);
          }
          unsubLost();
          expect(sawLostEvent).toBe(true);
          expect(client.status).toBe("lost");

          // Promote GS2 welcome -> BOTH concurrent failover fibers succeed with fenceEpoch 2n!
          for (let i = 0; i < 10; i++) {
            net2.advance(1000 / 60);
            gs2App.frame(1 / 60);
            clientApp.frame(1 / 60);
            yield* Effect.yieldNow;
          }
          expect(yield* Fiber.join(f1)).toEqual({
            roomId: "room-roll",
            fenceEpoch: 2n,
            roomIncarnation: "gs2",
          });
          expect(yield* Fiber.join(f2)).toEqual({
            roomId: "room-roll",
            fenceEpoch: 2n,
            roomIncarnation: "gs2",
          });

          // 2. Timeout closes hanging replacement transport instead of leaking it!
          let hangingClosed = false;
          const hangingTransport: Transport = {
            lossy: false,
            send: () => "accepted",
            waitingBytes: () => 0,
            disconnect: () => {},
            onEvent: () => () => {},
            close: () => {
              hangingClosed = true;
            },
          };
          const timeoutController = createSplitRoomFailoverController({
            roomId: "room-roll",
            world: client,
            maxFetchAttempts: 1,
            promoteTimeoutMs: 50,
            fetchTicket: () =>
              Effect.succeed({
                ticket: "tok-timeout-3",
                wsUrl: "ws://127.0.0.1/rooms/room-roll/ws",
                roomId: "room-roll",
                roomIncarnation: "gs3",
                fenceEpoch: "3",
                ownerServerId: "gs-3",
                ownerGen: "1",
              }),
            createTransport: () => Effect.succeed(hangingTransport),
          });
          const tf = yield* Effect.forkChild(Effect.exit(timeoutController.failover()));
          yield* Effect.yieldNow;
          yield* TestClock.adjust("60 millis");
          const tExit = yield* Fiber.join(tf);
          expect(Exit.isFailure(tExit)).toBe(true);
          expect(hangingClosed).toBe(true);

          // 3. startNewJoinSession / leaveRoom invalidates in-flight failover and closes its transport!
          let abortedClosed = false;
          const abortTransport: Transport = {
            lossy: false,
            send: () => "accepted",
            waitingBytes: () => 0,
            disconnect: () => {},
            onEvent: () => () => {},
            close: () => {
              abortedClosed = true;
            },
          };
          const abortController = createSplitRoomFailoverController({
            roomId: "room-roll",
            world: client,
            promoteTimeoutMs: 5_000,
            fetchTicket: () =>
              Effect.succeed({
                ticket: "tok-abort-4",
                wsUrl: "ws://127.0.0.1/rooms/room-roll/ws",
                roomId: "room-roll",
                roomIncarnation: "gs4",
                fenceEpoch: "4",
                ownerServerId: "gs-4",
                ownerGen: "1",
              }),
            createTransport: () => Effect.succeed(abortTransport),
          });
          const af = yield* Effect.forkChild(Effect.exit(abortController.failover()));
          yield* Effect.yieldNow;
          abortController.leaveRoom("user quit");
          const aExit = yield* Fiber.join(af);
          expect(Exit.isFailure(aExit)).toBe(true);
          expect(abortedClosed).toBe(true);

          // 4. startNewJoinSession also invalidates in-flight failover!
          let sessionAbortClosed = false;
          const sessionTransport: Transport = {
            lossy: false,
            send: () => "accepted",
            waitingBytes: () => 0,
            disconnect: () => {},
            onEvent: () => () => {},
            close: () => {
              sessionAbortClosed = true;
            },
          };
          const sessionController = createSplitRoomFailoverController({
            roomId: "room-roll",
            world: client,
            promoteTimeoutMs: 5_000,
            fetchTicket: () =>
              Effect.succeed({
                ticket: "tok-abort-5",
                wsUrl: "ws://127.0.0.1/rooms/room-roll/ws",
                roomId: "room-roll",
                roomIncarnation: "gs5",
                fenceEpoch: "5",
                ownerServerId: "gs-5",
                ownerGen: "1",
              }),
            createTransport: () => Effect.succeed(sessionTransport),
          });
          const sf = yield* Effect.forkChild(Effect.exit(sessionController.failover()));
          yield* Effect.yieldNow;
          sessionController.startNewJoinSession();
          const sExit = yield* Fiber.join(sf);
          expect(Exit.isFailure(sExit)).toBe(true);
          expect(sessionAbortClosed).toBe(true);
        }),
      ).pipe(Effect.provide(Layer.merge(headlessPlatform(), TestClock.layer()))),
    );
  });
});

test("only verified immediate, deferred and already-open sockets send one Hello", async () => {
  for (const protocol of ["takten.v1", "other", ""]) {
    for (const timing of ["immediate", "deferred", "already-open"]) {
      const messages: number[] = [];
      let open!: () => void;
      let fail!: () => void;
      let closes = 0;
      const socket = createSocket("wss://rooms.example.org/room", (sink) => {
        open = () => sink.opened(protocol);
        fail = () => sink.failed("Authorization: private ticket.hidden");
        if (timing !== "deferred") open();
        return {
          bufferedAmount: undefined,
          send(data) {
            if (typeof data !== "string") messages.push(new Uint8Array(data)[0]!);
          },
          close() {
            closes++;
          },
        };
      });
      if (timing === "already-open") await Promise.resolve();
      const transport = createPlatformSocketNetTransport(socket);
      const session = joinWorld(buildWorld(), { transport, clock: { now: () => 0 } });
      if (timing === "deferred") open();
      await Promise.resolve();
      expect(messages).toEqual(protocol === "takten.v1" ? [1] : []);
      expect(transport.waitingBytes(0)).toBeUndefined();
      if (protocol === "takten.v1") {
        expect(session.status).toBe("joining");
        fail();
        fail();
      } else expect(closes).toBe(1);
      expect(session.status).toBe("lost");
      expect(session.reason).not.toContain("private");
      session.close();
    }
  }
  const failed = createSocket("wss://rooms.example.org/room", () => {
    throw new Error("ticket.hidden");
  });
  const session = joinWorld(buildWorld(), {
    transport: createPlatformSocketNetTransport(failed),
    clock: { now: () => 0 },
  });
  expect(session.reason).toBe("upgrade failed");
});

test("a region change interrupts a suspended replacement dial and retires the attempt before a late reply", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const network = new MemoryNetwork({ lossy: false });
      hostWorld(buildWorld(), {
        transport: network.host(),
        clock: { now: () => network.now },
        roomIncarnation: "a",
      });
      const world = joinWorld(buildWorld(), {
        roomId: "room",
        transport: network.join(),
        clock: { now: () => network.now },
      });
      network.advance(0);
      const started = yield* Deferred.make<void>();
      let closed = 0;
      const controller = createSplitRoomFailoverController({
        roomId: "room",
        world,
        fetchTicket: () =>
          Effect.succeed({
            roomId: "room",
            roomIncarnation: "b",
            ticket: "one",
            fenceEpoch: "2",
            ownerGen: "1",
            ownerServerId: "next",
            wsUrl: "wss://play.example.org/room",
          }),
        createTransport: () =>
          Effect.gen(function* () {
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                closed++;
              }),
            );
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }),
      });
      const task = yield* Effect.forkChild(Effect.exit(controller.failover()));
      yield* Deferred.await(started);
      controller.startNewJoinSession();
      expect(Exit.isFailure(yield* Fiber.join(task))).toBe(true);
      expect(closed).toBe(1);
      expect(world.activeRoomFence).toBeUndefined();
      controller.leaveRoom();
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(headlessPlatform(), TestClock.layer()))),
  ));
