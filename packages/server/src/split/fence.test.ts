import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Exit, Fiber, Layer, Scope } from "effect";
import { Redis } from "effect/persistence";
import { SqlClient } from "effect/sql";

import {
  DbPoolHealth,
  isConnMarkedDestroyed,
  runMigrations,
  scheduleDestroyDirtyReservedConnection,
} from "../db";
import {
  type BunSqlDriverAdapter,
  type BunSqlReservedDriverHandle,
  bunSqlClientLayer,
} from "../db/bun";
import { ledgerMigration, createLedgerAccount } from "../db/ledger";
import { composeMigrations } from "../db/migrator";
import {
  evaluateSplitRoomLuaInMemory,
  executeInMemoryRedisCommand,
  inMemoryRedisLayer,
} from "../testing";
import { createTicketAuthority } from "../tickets";
import { MAX_PG_BIGINT } from "../u64Codec";
import { ServerWsTransport, type ServerSocketLike } from "../wsTransport";
import {
  CLAIM_ROOM_LEASE_LUA,
  PROMOTE_ELECTING_TO_ACTIVE_LUA,
  RENEW_ROOM_LEASE_LUA,
  SplitRoomLeaseError,
  SplitTicketUnavailableError,
  claimAndPromoteSplitRoom,
  claimRoomLeaseScript,
  issueSplitRoomJoinTicket,
  splitRoomMigration,
} from "./index";

function wrapResult<T extends Record<string, unknown>>(rows: ReadonlyArray<T>) {
  return Promise.resolve(
    Object.assign([...rows], { count: rows.length, affectedRows: rows.length }),
  );
}

describe("@takten/server V2 Split Lua, Coordinator, MountController, Renewal & PG Dirty Conn", () => {
  test("CLAIM_ROOM_LEASE_LUA separates absent keys from corrupt state/HWM/'0' lease before PTTL, compares cross-digit u64Gt/u64AddOne, and blocks MAX_PG_BIGINT overflow (R18-1, R19-1)", async () => {
    let nowMs = 1_700_000_000_000;
    const { layer: redisLayer, state } = inMemoryRedisLayer({
      nowMs: () => nowMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const redis = yield* Redis.Redis;

        // 1. Cross-digit u64Gt("9", "10") === false, u64Gt("10", "9") === true -> nextEpoch = "11"
        executeInMemoryRedisCommand(state, "SET", ["takten:room:hwm:cross-1", "9"]);
        const cross1 = yield* redis.eval(claimRoomLeaseScript)(
          "takten:room:lease:cross-1",
          "takten:room:hwm:cross-1",
          "10",
          "gs-1",
          "1",
          "inc-1",
          10_000,
          nowMs,
        );
        expect(cross1).toEqual(["CLAIMED", "11"]);

        // Reverse: pgHwm = "9", redisHwm = "10" -> nextEpoch = "11"
        executeInMemoryRedisCommand(state, "SET", ["takten:room:hwm:cross-2", "10"]);
        const cross2 = yield* redis.eval(claimRoomLeaseScript)(
          "takten:room:lease:cross-2",
          "takten:room:hwm:cross-2",
          "9",
          "gs-1",
          "1",
          "inc-2",
          10_000,
          nowMs,
        );
        expect(cross2).toEqual(["CLAIMED", "11"]);

        // 2. Carry boundaries: "99" -> "100" -> "101", "999" -> "1000", > 2^53 "9007199254740993" -> "9007199254740994"
        executeInMemoryRedisCommand(state, "SET", ["takten:room:hwm:carry-99", "99"]);
        expect(
          yield* redis.eval(claimRoomLeaseScript)(
            "takten:room:lease:carry-99",
            "takten:room:hwm:carry-99",
            "0",
            "gs-1",
            "1",
            "inc-c1",
            10_000,
            nowMs,
          ),
        ).toEqual(["CLAIMED", "100"]);

        expect(
          yield* redis.eval(claimRoomLeaseScript)(
            "takten:room:lease:carry-999",
            "takten:room:hwm:carry-999",
            "999",
            "gs-1",
            "1",
            "inc-c2",
            10_000,
            nowMs,
          ),
        ).toEqual(["CLAIMED", "1000"]);

        expect(
          yield* redis.eval(claimRoomLeaseScript)(
            "takten:room:lease:big-53",
            "takten:room:hwm:big-53",
            "9007199254740993",
            "gs-1",
            "1",
            "inc-big",
            10_000,
            nowMs,
          ),
        ).toEqual(["CLAIMED", "9007199254740994"]);

        // 3. MAX_PG_BIGINT - 1 -> MAX_PG_BIGINT succeeds, MAX_PG_BIGINT -> ERR_EPOCH_EXHAUSTED (no Redis dirty write)
        expect(
          yield* redis.eval(claimRoomLeaseScript)(
            "takten:room:lease:max-ok",
            "takten:room:hwm:max-ok",
            "9223372036854775806",
            "gs-1",
            "1",
            "inc-max",
            10_000,
            nowMs,
          ),
        ).toEqual(["CLAIMED", "9223372036854775807"]);

        expect(
          yield* redis.eval(claimRoomLeaseScript)(
            "takten:room:lease:max-over",
            "takten:room:hwm:max-over",
            "9223372036854775807",
            "gs-1",
            "1",
            "inc-over",
            10_000,
            nowMs,
          ),
        ).toEqual(["ERR_EPOCH_EXHAUSTED"]);
        expect(executeInMemoryRedisCommand(state, "EXISTS", ["takten:room:lease:max-over"])).toBe(
          0,
        );

        // 4. Corrupt HWM ("", "0", "01", "-1", "9223372036854775808") -> ERR_CORRUPT_FENCE_STATE (NOT silent "0")
        for (const badHwm of ["", "0", "01", "-1", "abc", "9223372036854775808"]) {
          executeInMemoryRedisCommand(state, "DEL", ["takten:room:lease:corrupt-hwm"]);
          executeInMemoryRedisCommand(state, "SET", ["takten:room:hwm:corrupt-hwm", badHwm]);
          expect(
            yield* redis.eval(claimRoomLeaseScript)(
              "takten:room:lease:corrupt-hwm",
              "takten:room:hwm:corrupt-hwm",
              "0",
              "gs-1",
              "1",
              "inc-bad",
              10_000,
              nowMs,
            ),
          ).toEqual(["ERR_CORRUPT_FENCE_STATE"]);
        }

        // 5. Corrupt existing lease with positive PTTL and lease_expires_at_ms="0" or "" -> ERR_CORRUPT_FENCE_STATE BEFORE PTTL!
        for (const badLeaseExp of ["0", "", "01", "-1", "9007199254740992"]) {
          executeInMemoryRedisCommand(state, "HSET", [
            "takten:room:lease:corrupt-exp",
            "state",
            "active",
            "fence_epoch",
            "5",
            "owner_server_id",
            "gs-1",
            "owner_gen",
            "1",
            "room_incarnation",
            "inc-bad-exp",
            "lease_expires_at_ms",
            badLeaseExp,
          ]);
          executeInMemoryRedisCommand(state, "PEXPIRE", ["takten:room:lease:corrupt-exp", "9000"]);
          const reply = evaluateSplitRoomLuaInMemory(
            CLAIM_ROOM_LEASE_LUA,
            state,
            ["takten:room:lease:corrupt-exp", "takten:room:hwm:corrupt-exp"],
            ["0", "gs-2", "1", "inc-2", "10000", String(nowMs)],
          );
          expect(reply).toEqual(["ERR_CORRUPT_FENCE_STATE"]);
        }

        // 6. Invalid nowMs ("0", "", "01", "-1") rejected with ERR_BAD_ARGS
        for (const badNow of ["0", "", "01", "-1", "9007199254740992"]) {
          const reply = evaluateSplitRoomLuaInMemory(
            CLAIM_ROOM_LEASE_LUA,
            state,
            ["takten:room:lease:bad-now", "takten:room:hwm:bad-now"],
            ["0", "gs-1", "1", "inc-1", "10000", badNow],
          );
          expect(reply).toEqual(["ERR_BAD_ARGS"]);
        }
      }).pipe(Effect.provide(redisLayer)),
    );
  });

  test("Step 1 RTT deduction anchors immutable pClaimDeadlineMs, electing forbids 503 tickets, and activation failure rolls back PG to aborted + 1012 (R4-3, R5-4, R9-3, R10-3)", async () => {
    let fakeWallMs = 1_700_000_000_000;
    let fakeMonoMs = 50_000;

    const { layer: redisLayer, state } = inMemoryRedisLayer({
      nowMs: () => fakeWallMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => fakeWallMs,
    });
    const envLayer = Layer.merge(dbLayer, redisLayer);
    const tickets = createTicketAuthority({
      secret: "fence-step1-rtt-secret-0123456789",
      now: () => fakeWallMs,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(composeMigrations(splitRoomMigration, ledgerMigration));
        const sql = yield* SqlClient.SqlClient;
        const baseRedis = yield* Redis.Redis;

        // Spy on claim_expires_at_ms written to takten_room_fences and issueSplitRoomJoinTicket during electing!
        let ticketDuringPromotingStatus: string | undefined;
        let sawPromotingState = false;

        // Delay Step 1 by 250ms by overriding monoNowMs on successive reads after precheck
        let monoCallCount = 0;
        const rttMonoNow = () => {
          monoCallCount += 1;
          // 1st call: tPreStep1MonoMs = 50_000; 2nd call (post-Step1 RTT): 50_250 (step1RttMs = 250)
          if (monoCallCount === 1) return fakeMonoMs;
          return fakeMonoMs + 250;
        };

        const closedSockets: Array<{ code?: number; reason?: string }> = [];
        const wsTransport = new ServerWsTransport("room-rtt");
        const sock: ServerSocketLike = {
          sendBinary: () => 0,
          getBufferedAmount: () => 0,
          close(code, reason) {
            closedSockets.push({ code, reason });
          },
        };
        const peerId = wsTransport.attachSocket(sock, {
          playerId: "alice",
          role: "player",
          connectionGen: 1,
        })!;

        // Intercept promoteElectingToActiveScript to verify Redis is "electing" (503 ticket) and check claim_expires_at_ms
        const wrappedRedis: Redis.Redis["Service"] = {
          ...baseRedis,
          eval: ((script: any) => {
            if (script.lua === PROMOTE_ELECTING_TO_ACTIVE_LUA) {
              return (...args: ReadonlyArray<string>) =>
                Effect.gen(function* () {
                  const ticketExit = yield* Effect.exit(
                    issueSplitRoomJoinTicket({
                      roomId: "room-rtt",
                      tickets,
                      playerId: "bob",
                      role: "player",
                      nowMs: fakeWallMs,
                    }),
                  );
                  if (Exit.isFailure(ticketExit)) {
                    const r = ticketExit.cause.reasons[0];
                    if (r?._tag === "Fail" && r.error instanceof SplitTicketUnavailableError) {
                      ticketDuringPromotingStatus = r.error.reason;
                    }
                  }
                  return yield* baseRedis.eval(script)(...args);
                });
            }
            return baseRedis.eval(script);
          }) as Redis.Redis["Service"]["eval"],
        };

        // Capture claiming status & claim_expires_at_ms while Step 4.1 mountRoom holds the 'claiming' row!
        let claimingSnapshot:
          { readonly status: string; readonly claim_expires_at_ms: unknown } | undefined;

        const scope1 = yield* Scope.make();
        const handle1 = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-rtt",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            claimWindowMs: 5_000,
            clockDriftMarginMs: 50,
            electTtlMs: 10_000,
            activeTtlMs: 10_000,
            pgProtectDurationMs: 15_000,
            monoNowMs: rttMonoNow,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            transport: wsTransport,
            mountRoom: () =>
              Effect.gen(function* () {
                const cRows = yield* sql<{
                  readonly status: string;
                  readonly claim_expires_at_ms: unknown;
                }>`SELECT status, claim_expires_at_ms FROM takten_room_fences WHERE room_id = 'room-rtt'`;
                claimingSnapshot = cRows[0];
                return { ok: true };
              }),
            onMountPromoting: (ctx) => {
              sawPromotingState = true;
              // DoS protection: frame > 256B, duplicate frame from same peerId (1 frame/peer) rejected
              expect(ctx.stageHello(peerId, new Uint8Array(257))).toBe(false);
              expect(ctx.stageHello(peerId, Uint8Array.of(1, 2, 3))).toBe(true);
              expect(ctx.stageHello(peerId, Uint8Array.of(4, 5, 6))).toBe(false);
            },
          }).pipe(Effect.provideService(Redis.Redis, wrappedRedis)),
          scope1,
        );

        expect(sawPromotingState).toBe(true);
        expect(ticketDuringPromotingStatus).toBe("electing");
        expect(handle1.getPhase()._tag).toBe("active");
        // Verify exact immutable pClaimDeadlineMs = pgT0Ms + (W_claim - step1RttMs) - clockDriftMarginMs
        expect(claimingSnapshot?.status).toBe("claiming");
        expect(Number(claimingSnapshot?.claim_expires_at_ms)).toBe(fakeWallMs + (5_000 - 250) - 50);

        // Verify claim_expires_at_ms = pgT0Ms + (W_claim - step1RttMs) - clockDriftMarginMs = fakeWallMs + (5000 - 250) - 50
        // Note: on activation claim_expires_at_ms is cleared to NULL and status='active' with lease_protect_until_ms = now + 15_000.
        const activeRows = yield* sql<{
          readonly status: string;
          readonly claim_expires_at_ms: unknown;
          readonly lease_protect_until_ms: unknown;
        }>`SELECT status, claim_expires_at_ms, lease_protect_until_ms FROM takten_room_fences WHERE room_id = 'room-rtt'`;
        expect(activeRows[0]?.status).toBe("active");
        expect(activeRows[0]?.claim_expires_at_ms).toBeNull();

        // While protected in PG (now < lease_protect_until_ms), a rival server CANNOT claim room-rtt!
        executeInMemoryRedisCommand(state, "DEL", ["takten:room:lease:room-rtt"]);
        const rivalBlocked = yield* Effect.scoped(
          Effect.exit(
            claimAndPromoteSplitRoom({
              roomId: "room-rtt",
              ownerServerId: "gs-rival",
              ownerGen: 1n,
              monoNowMs: () => fakeMonoMs,
              wallNowMs: () => fakeWallMs,
              mountRoom: () => Effect.void,
            }),
          ),
        );
        expect(Exit.isFailure(rivalBlocked)).toBe(true);

        // Test activation failure -> broadcasts 1012, rolls PG back to 'aborted', allowing subsequent takeover!
        const failTransport = new ServerWsTransport("room-act-fail");
        const failClosed: Array<{ code?: number; reason?: string }> = [];
        const failSock: ServerSocketLike = {
          sendBinary: () => 0,
          getBufferedAmount: () => 0,
          close(code, reason) {
            failClosed.push({ code, reason });
          },
        };
        failTransport.attachSocket(failSock, { playerId: "p1", role: "player", connectionGen: 1 });

        const failingPromoteRedis: Redis.Redis["Service"] = {
          ...baseRedis,
          eval: ((script: any) =>
            script.lua === PROMOTE_ELECTING_TO_ACTIVE_LUA
              ? () => Effect.succeed(["FENCED", "low_pttl"] as const)
              : baseRedis.eval(script)) as Redis.Redis["Service"]["eval"],
        };

        const failedExit = yield* Effect.scoped(
          Effect.exit(
            claimAndPromoteSplitRoom({
              roomId: "room-act-fail",
              ownerServerId: "gs-1",
              ownerGen: 1n,
              monoNowMs: () => fakeMonoMs,
              wallNowMs: () => fakeWallMs,
              transport: failTransport,
              mountRoom: () => Effect.void,
            }).pipe(Effect.provideService(Redis.Redis, failingPromoteRedis)),
          ),
        );
        expect(Exit.isFailure(failedExit)).toBe(true);
        expect(failClosed).toEqual([{ code: 1012, reason: "service restart" }]);

        const abortedRows = yield* sql<{ readonly status: string }>`
          SELECT status FROM takten_room_fences WHERE room_id = 'room-act-fail'
        `;
        expect(abortedRows[0]?.status).toBe("aborted");

        // Subsequent takeover on room-act-fail immediately succeeds with epoch = 2n!
        const scopeTakeover = yield* Scope.make();
        const recovered = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-act-fail",
            ownerServerId: "gs-2",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            mountRoom: () => Effect.void,
          }),
          scopeTakeover,
        );
        expect(recovered.tuple.fenceEpoch).toBe(2n);

        // R4-2: Fenced match settlement inside split coordinator succeeds once and replays idempotently
        yield* createLedgerAccount({
          accountId: "sys:prize",
          currency: "gold",
          allowNegative: true,
        });
        yield* createLedgerAccount({
          accountId: "plr:alice",
          currency: "gold",
          initialBalance: 0n,
        });
        const s1 = yield* recovered.settleFencedMatch({
          matchId: "match-split-1",
          currency: "gold",
          legs: [
            { accountId: "sys:prize", amount: -100n },
            { accountId: "plr:alice", amount: 100n },
          ],
        });
        expect(s1.replayed).toBe(false);
        const s2 = yield* recovered.settleFencedMatch({
          matchId: "match-split-1",
          currency: "gold",
          legs: [
            { accountId: "sys:prize", amount: -100n },
            { accountId: "plr:alice", amount: 100n },
          ],
        });
        expect(s2.replayed).toBe(true);
        expect(s2.ledgerTxId).toBe(s1.ledgerTxId);

        yield* Scope.close(scopeTakeover, Exit.void);
        yield* Scope.close(scope1, Exit.void);
      }).pipe(Effect.provide(envLayer)),
    );
  });

  test("4-way mountController settles latch BEFORE stagedHellos replay, isolates per-peer replay errors, and converges to 'closed' even when broadcastClose/onDestroyWorld throw (R10-2, R11-3, R13-2, R14-2)", async () => {
    let fakeWallMs = 1_700_000_000_000;
    let fakeMonoMs = 10_000;

    const { layer: redisLayer, state } = inMemoryRedisLayer({
      nowMs: () => fakeWallMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => fakeWallMs,
    });
    const envLayer = Layer.merge(dbLayer, redisLayer);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([splitRoomMigration]);
        const baseRedis = yield* Redis.Redis;

        // 1. Staged hello replay throws on peer 1 -> peer 1 disconnected, peer 2 succeeds, room remains active!
        const ws1 = new ServerWsTransport("room-staged");
        const closedLog: Array<string> = [];
        const mkSock = (label: string): ServerSocketLike => ({
          sendBinary: () => 0,
          getBufferedAmount: () => 0,
          close(code, reason) {
            closedLog.push(`${label}:${code}:${reason}`);
          },
        });
        const peer1 = ws1.attachSocket(mkSock("p1"), {
          playerId: "p1",
          role: "player",
          connectionGen: 1,
        })!;
        const peer2 = ws1.attachSocket(mkSock("p2"), {
          playerId: "p2",
          role: "player",
          connectionGen: 1,
        })!;

        const replayedPeers: Array<number> = [];
        const scopeOk = yield* Scope.make();
        const handleOk = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-staged",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            transport: ws1,
            mountRoom: () => Effect.succeed("world"),
            onMountPromoting: (ctx) => {
              ctx.stageHello(peer1, Uint8Array.of(1));
              ctx.stageHello(peer2, Uint8Array.of(2));
            },
            onReplayStagedHello: (hello) => {
              if (hello.peerId === peer1) {
                throw new Error("corrupt staged hello for p1");
              }
              replayedPeers.push(hello.peerId);
            },
          }),
          scopeOk,
        );
        expect(replayedPeers).toEqual([peer2]);
        expect(closedLog).toEqual(["p1:1008:invalid hello during promotion"]);
        expect(handleOk.getPhase()._tag).toBe("active");
        yield* Scope.close(scopeOk, Exit.void);

        // 2. Room-level activation failure after PromoteOk -> closes transport (1012), compensates, converges to "closed"
        const ws2 = new ServerWsTransport("room-act-throw");
        const actClosed: Array<number | undefined> = [];
        ws2.attachSocket(
          {
            sendBinary: () => 0,
            getBufferedAmount: () => 0,
            close: (c) => actClosed.push(c),
          },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        const actThrowExit = yield* Effect.scoped(
          Effect.exit(
            claimAndPromoteSplitRoom({
              roomId: "room-act-throw",
              ownerServerId: "gs-1",
              ownerGen: 1n,
              monoNowMs: () => fakeMonoMs,
              wallNowMs: () => fakeWallMs,
              transport: ws2,
              mountRoom: () => Effect.void,
              onActivated: () => {
                throw new Error("room startup exploded");
              },
            }),
          ),
        );
        expect(Exit.isFailure(actThrowExit)).toBe(true);
        expect(actClosed).toEqual([1012]);

        // 3. Redis promote blackhole + deadline timer (50ms) + throwing listener in broadcastClose + throwing onDestroyWorld:
        //    latch MUST still settle without hanging, all sockets closed 1012, phase -> "closed"!
        const hangingRedis: Redis.Redis["Service"] = {
          ...baseRedis,
          eval: ((script: any) =>
            script.lua === PROMOTE_ELECTING_TO_ACTIVE_LUA
              ? () => Effect.never
              : baseRedis.eval(script)) as Redis.Redis["Service"]["eval"],
        };
        const ws3 = new ServerWsTransport("room-blackhole");
        const ws3Closed: Array<string> = [];
        ws3.attachSocket(
          {
            sendBinary: () => 0,
            getBufferedAmount: () => 0,
            close: (c) => ws3Closed.push(`s1:${c}`),
          },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        ws3.attachSocket(
          {
            sendBinary: () => 0,
            getBufferedAmount: () => 0,
            close: (c) => ws3Closed.push(`s2:${c}`),
          },
          { playerId: "p2", role: "player", connectionGen: 1 },
        );
        ws3.onEvent((ev) => {
          if (ev.type === "disconnect" && ev.peer === 1) {
            throw new Error("disconnect listener exploded");
          }
        });

        let unmountCalled = false;
        let destroyCalled = false;
        let capturedPromotingCtx:
          | Parameters<
              NonNullable<Parameters<typeof claimAndPromoteSplitRoom>[0]["onMountPromoting"]>
            >[0]
          | undefined;
        const blackholeExit = yield* Effect.scoped(
          Effect.exit(
            claimAndPromoteSplitRoom({
              roomId: "room-blackhole",
              ownerServerId: "gs-1",
              ownerGen: 1n,
              claimWindowMs: 80,
              clockDriftMarginMs: 10,
              monoNowMs: () => performance.now(),
              wallNowMs: () => fakeWallMs,
              transport: ws3,
              mountRoom: () => Effect.void,
              onMountPromoting: (ctx) => {
                capturedPromotingCtx = ctx;
              },
              onUnmountRoute: () => {
                unmountCalled = true;
              },
              onDestroyWorld: () => {
                destroyCalled = true;
                throw new Error("destroyWorld exploded");
              },
            }).pipe(Effect.provideService(Redis.Redis, hangingRedis)),
          ),
        );
        expect(capturedPromotingCtx?.tuple.roomId).toBe("room-blackhole");
        expect(unmountCalled).toBe(true);
        expect(destroyCalled).toBe(true);
        expect(Exit.isFailure(blackholeExit)).toBe(true);
        expect(ws3Closed).toEqual(["s1:1012", "s2:1012"]);
        expect(
          executeInMemoryRedisCommand(state, "EXISTS", ["takten:room:lease:room-blackhole"]),
        ).toBe(0);
        const sqlBlackhole = yield* SqlClient.SqlClient;
        const blackholeRows = yield* sqlBlackhole<{ readonly status: string }>`
          SELECT status FROM takten_room_fences WHERE room_id = 'room-blackhole'
        `;
        expect(blackholeRows[0]?.status).toBe("aborted");

        // 4. R13-2: Parent Fiber.interrupt during in-flight promoting settles latch immediately,
        //    closes sockets with 1012, compensates PG to 'aborted', and does NOT wait for hanging Redis!
        const interruptEntered = Deferred.makeUnsafe<void>();
        const interruptHangingRedis: Redis.Redis["Service"] = {
          ...baseRedis,
          eval: ((script: any) =>
            script.lua === PROMOTE_ELECTING_TO_ACTIVE_LUA
              ? () =>
                  Deferred.succeed(interruptEntered, undefined).pipe(Effect.andThen(Effect.never))
              : baseRedis.eval(script)) as Redis.Redis["Service"]["eval"],
        };
        const ws4 = new ServerWsTransport("room-parent-int");
        const ws4Closed: Array<number | undefined> = [];
        ws4.attachSocket(
          { sendBinary: () => 0, getBufferedAmount: () => 0, close: (c) => ws4Closed.push(c) },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        const intScope = yield* Scope.make();
        const intFiber = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-parent-int",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            transport: ws4,
            mountRoom: () => Effect.void,
          }).pipe(Effect.provideService(Redis.Redis, interruptHangingRedis)),
          intScope,
        ).pipe(Effect.forkChild);

        yield* Deferred.await(interruptEntered);
        yield* Fiber.interrupt(intFiber);
        expect(ws4Closed).toEqual([1012]);
        const sql = yield* SqlClient.SqlClient;
        const intRows = yield* sql<{ readonly status: string }>`
          SELECT status FROM takten_room_fences WHERE room_id = 'room-parent-int'
        `;
        expect(intRows[0]?.status).toBe("aborted");
        yield* Scope.close(intScope, Exit.void);

        // 5. R9-4: Redis promotes "OK" AFTER promoteAbsoluteDeadlineMonoMs elapsed -> local gate rejects,
        //    never enters "active", closes 1012, and compensates PG to 'aborted'!
        let lateClockMono = 50_000;
        const latePromoteRedis: Redis.Redis["Service"] = {
          ...baseRedis,
          eval: ((script: any) =>
            script.lua === PROMOTE_ELECTING_TO_ACTIVE_LUA
              ? (...args: ReadonlyArray<string>) =>
                  Effect.gen(function* () {
                    const res = yield* baseRedis.eval(script)(...args);
                    lateClockMono += 6_000; // Crossed W_claim (5_000ms) while in flight!
                    return res;
                  })
              : baseRedis.eval(script)) as Redis.Redis["Service"]["eval"],
        };
        const ws5 = new ServerWsTransport("room-late-ok");
        const ws5Closed: Array<number | undefined> = [];
        ws5.attachSocket(
          { sendBinary: () => 0, getBufferedAmount: () => 0, close: (c) => ws5Closed.push(c) },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        const lateOkExit = yield* Effect.scoped(
          Effect.exit(
            claimAndPromoteSplitRoom({
              roomId: "room-late-ok",
              ownerServerId: "gs-1",
              ownerGen: 1n,
              claimWindowMs: 5_000,
              monoNowMs: () => lateClockMono,
              wallNowMs: () => fakeWallMs,
              transport: ws5,
              mountRoom: () => Effect.void,
            }).pipe(Effect.provideService(Redis.Redis, latePromoteRedis)),
          ),
        );
        expect(Exit.isFailure(lateOkExit)).toBe(true);
        expect(ws5Closed).toEqual([1012]);
        const lateRows = yield* sql<{ readonly status: string }>`
          SELECT status FROM takten_room_fences WHERE room_id = 'room-late-ok'
        `;
        expect(lateRows[0]?.status).toBe("aborted");
      }).pipe(Effect.provide(envLayer)),
    );
  });

  test("Coupled renewal truncates budget to old safeDeadlineMonoMs, never extends if reply arrives late, and freeze-recovery assertLeaseSafeOrSelfFenceSync trips 1012 synchronously (R10-4, R12-2, R13-3)", async () => {
    let fakeWallMs = 1_700_000_000_000;
    let fakeMonoMs = 20_000;

    const { layer: redisLayer } = inMemoryRedisLayer({
      nowMs: () => fakeWallMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => fakeWallMs,
    });
    const envLayer = Layer.merge(dbLayer, redisLayer);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([splitRoomMigration]);
        const baseRedis = yield* Redis.Redis;

        // 1. Simulate Redis renew reply arriving AFTER old safeDeadlineMonoMs elapsed -> MUST NOT extend deadline & MUST self-fence!
        let advanceOnRenew = false;
        const laggingRenewRedis: Redis.Redis["Service"] = {
          ...baseRedis,
          eval: ((script: any) => {
            if (script.lua.includes("RENEWED")) {
              return (...args: ReadonlyArray<string>) =>
                Effect.gen(function* () {
                  const res = yield* baseRedis.eval(script)(...args);
                  if (advanceOnRenew) {
                    // Push monotonic clock past old safeDeadlineMonoMs (23_000 + 8_000 = 31_000)
                    fakeMonoMs = 31_001;
                  }
                  return res;
                });
            }
            return baseRedis.eval(script);
          }) as Redis.Redis["Service"]["eval"],
        };

        const ws = new ServerWsTransport("room-renew-gate");
        const closedCodes: Array<number | undefined> = [];
        ws.attachSocket(
          { sendBinary: () => 0, getBufferedAmount: () => 0, close: (c) => closedCodes.push(c) },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );

        const scope = yield* Scope.make();
        const handle = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-renew-gate",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            activeTtlMs: 10_000,
            safetyMarginMs: 2_000,
            renewIntervalMs: 60_000,
            transport: ws,
            mountRoom: () => Effect.void,
          }).pipe(Effect.provideService(Redis.Redis, laggingRenewRedis)),
          scope,
        );

        const pBefore = handle.getPhase();
        expect(pBefore._tag).toBe("active");
        const initialDeadline = pBefore._tag === "active" ? pBefore.safeDeadlineMonoMs : 0;

        // Advance within budget (3s) -> renewal succeeds
        fakeMonoMs += 3_000;
        fakeWallMs += 3_000;
        expect(yield* handle.renewOnce).toBe(true);
        const pMid = handle.getPhase();
        expect(pMid._tag === "active" && pMid.safeDeadlineMonoMs > initialDeadline).toBe(true);

        // Now reply arrives past old safeDeadlineMonoMs -> renewOnce returns false, does NOT overwrite, and self-fences (1012)!
        advanceOnRenew = true;
        expect(yield* handle.renewOnce).toBe(false);
        expect(handle.getPhase()._tag).toBe("fenced");
        expect(closedCodes).toEqual([1012]);

        // Calling syncSelfFence with stale mountGen returns false (no-op)
        expect(handle.syncSelfFence("stale", handle.mountGen + 999n)).toBe(false);
        yield* Scope.close(scope, Exit.void);

        // 2. Freeze-recovery: first line of callback (`assertLeaseSafeOrSelfFenceSync`) after pause > safeDeadline trips 1012 synchronously!
        fakeMonoMs = 100_000;
        const wsFreeze = new ServerWsTransport("room-freeze");
        const freezeClosed: Array<number | undefined> = [];
        wsFreeze.attachSocket(
          { sendBinary: () => 0, getBufferedAmount: () => 0, close: (c) => freezeClosed.push(c) },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        const scopeFreeze = yield* Scope.make();
        const handleFreeze = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-freeze",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            transport: wsFreeze,
            mountRoom: () => Effect.void,
          }),
          scopeFreeze,
        );

        fakeMonoMs += 9_000; // Crossed 8_000ms safe window
        expect(() => handleFreeze.assertLeaseSafeOrSelfFenceSync()).toThrow(SplitRoomLeaseError);
        expect(handleFreeze.getPhase()._tag).toBe("fenced");
        expect(freezeClosed).toEqual([1012]);
        yield* Scope.close(scopeFreeze, Exit.void);
      }).pipe(Effect.provide(envLayer)),
    );
  });

  test("PG driverOverride dual-mode int8 (string vs bigint), blackhole compensation timeout + scheduleDestroyDirtyReservedConnection single close({ timeout: 0 }) & 0 release() converging to 'closed' (R14-3, R15-1, R16-1, R19-1)", async () => {
    let fakeWallMs = 1_700_000_000_000;
    const { layer: redisLayer } = inMemoryRedisLayer({
      nowMs: () => fakeWallMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });

    for (const bigintMode of [false, true] as const) {
      let releaseCount = 0;
      let closeDirtyCount = 0;
      let hangCompensationQuery = false;
      let failResetStatement = false;
      let lastReservedHandle: BunSqlReservedDriverHandle | undefined;

      const encodePgInt8 = (v: bigint | number) => (bigintMode ? BigInt(v) : String(v));

      const driverOverride: BunSqlDriverAdapter = {
        unsafe: () => Promise.resolve([]),
        reserve: async () => {
          const handle: BunSqlReservedDriverHandle = {
            unsafe: (sqlText: string, params?: ReadonlyArray<unknown>) => {
              const upper = sqlText.trim().toUpperCase();
              if (upper.startsWith("SELECT") && upper.includes("PG_T0_MS")) {
                return wrapResult([
                  {
                    pg_t0_ms: encodePgInt8(fakeWallMs),
                    status: null,
                    fence_epoch: null,
                    claim_expires_at_ms: null,
                    lease_protect_until_ms: null,
                  },
                ]);
              }
              if (upper.includes("REMAINING_MS") && upper.includes("SET_CONFIG")) {
                return wrapResult([{ remaining_ms: encodePgInt8(4_500) }]);
              }
              if (upper.includes("TAKTEN_CLAIM_ROOM")) {
                return wrapResult([
                  {
                    out_fence_epoch: encodePgInt8(params?.[2] as bigint),
                    out_match_id: String(params?.[1] ?? "m"),
                    out_claim_expires_at_ms: encodePgInt8(params?.[7] as number),
                  },
                ]);
              }
              if (upper.includes("TAKTEN_ACTIVATE_ROOM")) {
                return wrapResult([
                  {
                    out_fence_epoch: encodePgInt8(params?.[1] as bigint),
                    out_protect_until_ms: encodePgInt8(fakeWallMs + 15_000),
                  },
                ]);
              }
              if (upper.includes("UPDATE TAKTEN_ROOM_FENCES") && hangCompensationQuery) {
                return new Promise<Array<unknown>>(() => {});
              }
              if (upper === "RESET STATEMENT_TIMEOUT" && failResetStatement) {
                return Promise.reject(new Error("RESET failed on broken socket"));
              }
              return wrapResult([]);
            },
            release: async () => {
              releaseCount += 1;
            },
            close: async () => {
              closeDirtyCount += 1;
            },
          };
          lastReservedHandle = handle;
          return handle;
        },
        close: async () => {},
      };

      const dbLayer = bunSqlClientLayer({
        dialect: "pg",
        bigint: bigintMode,
        driverOverride,
        reserveTimeoutMs: 500,
        releaseTimeoutMs: 500,
      });
      const envLayer = Layer.merge(dbLayer, redisLayer);

      await Effect.runPromise(
        Effect.gen(function* () {
          // 1. Healthy claim -> activate -> close converges cleanly
          const scope = yield* Scope.make();
          const handle = yield* Scope.provide(
            claimAndPromoteSplitRoom({
              roomId: `pg-room-${String(bigintMode)}`,
              ownerServerId: "gs-pg",
              ownerGen: MAX_PG_BIGINT,
              wallNowMs: () => fakeWallMs,
              renewIntervalMs: 60_000,
              mountRoom: () => Effect.void,
            }),
            scope,
          );
          expect(handle.tuple.fenceEpoch).toBe(1n);
          expect(releaseCount).toBeGreaterThanOrEqual(2); // claim + activate released cleanly

          // 2. Inject PG blackhole during compensation -> local 30ms budget triggers scheduleDestroyDirtyReservedConnection
          //    and converges to phase = "closed" with 0 conn.release() on the dirty conn and close({ timeout: 0 }) == 1!
          const releasesBeforeComp = releaseCount;
          hangCompensationQuery = true;
          const compScope = yield* Scope.make();
          const compHandle = yield* Scope.provide(
            claimAndPromoteSplitRoom({
              roomId: `pg-blackhole-${String(bigintMode)}`,
              ownerServerId: "gs-pg",
              ownerGen: 1n,
              compensationBudgetMs: 35,
              wallNowMs: () => fakeWallMs,
              renewIntervalMs: 60_000,
              mountRoom: () => Effect.void,
            }),
            compScope,
          );
          const releasesBeforeBlackhole = releaseCount;
          yield* compHandle.closeRoomGracefully;
          expect(compHandle.getPhase()._tag).toBe("closed");
          expect(closeDirtyCount).toBe(1);
          expect(releaseCount).toBe(releasesBeforeBlackhole);
          expect(isConnMarkedDestroyed(lastReservedHandle)).toBe(true);

          // Concurrent deduplication check (R16-1): calling scheduleDestroyDirtyReservedConnection again returns same Promise, closeDirtyCount stays 1!
          const pA = scheduleDestroyDirtyReservedConnection(lastReservedHandle, "timer");
          const pB = scheduleDestroyDirtyReservedConnection(lastReservedHandle, "reset_failed");
          expect(pA).toBe(pB);
          yield* Effect.promise(() => Promise.all([pA, pB]));
          expect(closeDirtyCount).toBe(1);

          hangCompensationQuery = false;

          // 3. RESET statement_timeout failure path -> dirty conn is destroyed once (2x for claim+activate), 0 release() on dirty conns (+1 for Step 1 readonly precheck)
          failResetStatement = true;
          const releasesBeforeResetFail = releaseCount;
          const closesBeforeResetFail = closeDirtyCount;
          const resetFailScope = yield* Scope.make();
          yield* Scope.provide(
            claimAndPromoteSplitRoom({
              roomId: `pg-reset-fail-${String(bigintMode)}`,
              ownerServerId: "gs-pg",
              ownerGen: 1n,
              wallNowMs: () => fakeWallMs,
              renewIntervalMs: 60_000,
              mountRoom: () => Effect.void,
            }),
            resetFailScope,
          );
          expect(releaseCount).toBe(releasesBeforeResetFail + 1);
          expect(closeDirtyCount).toBe(closesBeforeResetFail + 2);
          expect(isConnMarkedDestroyed(lastReservedHandle)).toBe(true);
          failResetStatement = false;
          yield* Scope.close(resetFailScope, Exit.void);

          void releasesBeforeComp;
          yield* Scope.close(compScope, Exit.void);
          yield* Scope.close(scope, Exit.void);
        }).pipe(Effect.provide(envLayer)),
      );
    }

    // Defect 1: Bun.SQL PostgresError puts "ERR_POSTGRES_SERVER_ERROR" in .code and "P0001"/"P0002" in .errno
    for (const [sqlState, expectedReason] of [
      ["P0001", "PROMOTE_TIMEOUT"],
      ["P0002", "FENCED"],
    ] as const) {
      let claimAttempted = false;
      const pgErrDriver: BunSqlDriverAdapter = {
        unsafe: () => Promise.resolve([]),
        reserve: async () => ({
          unsafe: (sqlText: string) => {
            const upper = sqlText.trim().toUpperCase();
            if (upper.startsWith("SELECT") && upper.includes("PG_T0_MS")) {
              return wrapResult([
                {
                  pg_t0_ms: String(fakeWallMs),
                  status: null,
                  fence_epoch: null,
                  claim_expires_at_ms: null,
                  lease_protect_until_ms: null,
                },
              ]);
            }
            if (upper.includes("REMAINING_MS") && upper.includes("SET_CONFIG")) {
              return wrapResult([{ remaining_ms: "4500" }]);
            }
            if (upper.includes("TAKTEN_CLAIM_ROOM")) {
              claimAttempted = true;
              const err = Object.assign(new Error(`pg server error ${sqlState}`), {
                code: "ERR_POSTGRES_SERVER_ERROR",
                errno: sqlState,
              });
              return Promise.reject(err);
            }
            return wrapResult([]);
          },
          release: async () => {},
          close: async () => {},
        }),
        close: async () => {},
      };
      const pgErrLayer = Layer.merge(
        bunSqlClientLayer({
          dialect: "pg",
          driverOverride: pgErrDriver,
          testDbNowMs: () => fakeWallMs,
        }),
        redisLayer,
      );
      await Effect.runPromise(
        Effect.gen(function* () {
          const exit = yield* Effect.scoped(
            Effect.exit(
              claimAndPromoteSplitRoom({
                roomId: `pg-err-${sqlState}`,
                ownerServerId: "gs-pg",
                ownerGen: 1n,
                wallNowMs: () => fakeWallMs,
                mountRoom: () => Effect.void,
              }),
            ),
          );
          expect(claimAttempted).toBe(true);
          expect(Exit.isFailure(exit)).toBe(true);
          if (Exit.isFailure(exit)) {
            const r = exit.cause.reasons[0];
            expect(r?._tag === "Fail" && r.error instanceof SplitRoomLeaseError).toBe(true);
            if (r?._tag === "Fail" && r.error instanceof SplitRoomLeaseError) {
              expect(r.error.reason).toBe(expectedReason);
            }
          }
        }).pipe(Effect.provide(pgErrLayer)),
      );
    }

    // R15-1: When conn.close({ timeout: 0 }) itself throws/rejects during dirty destroy,
    // DbPoolHealth records defect & flips unhealthy with ZERO unhandledRejection!
    let closeRejects = 0;
    const rejectDriver: BunSqlDriverAdapter = {
      unsafe: () => Promise.resolve([]),
      reserve: async () => ({
        unsafe: () => Promise.reject(new Error("query boom")),
        release: async () => {
          throw new Error("should not call release on condemned conn");
        },
        close: async () => {
          closeRejects += 1;
          throw new Error("close({ timeout: 0 }) failed");
        },
      }),
      close: async () => {},
    };
    const rejectLayer = bunSqlClientLayer({
      dialect: "pg",
      driverOverride: rejectDriver,
      releaseTimeoutMs: 100,
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const health = yield* DbPoolHealth;
        const s = yield* Scope.make();
        const conn = yield* Scope.provide(sql.reserve, s);
        const p1 = scheduleDestroyDirtyReservedConnection(conn, "dirty_session_destroy_failed");
        const p2 = scheduleDestroyDirtyReservedConnection(conn, "duplicate");
        expect(p1).toBe(p2);
        yield* Effect.promise(() => p1);
        yield* Scope.close(s, Exit.void);
        expect(closeRejects).toBe(1);
        expect(health.isHealthy()).toBe(false);
        expect(health.snapshot().leakedOrFailedReleases).toBe(1);
      }).pipe(Effect.provide(rejectLayer)),
    );
  });

  test("late stageHello during active room does NOT kill room, closeRoomGracefully closes transport, syncSelfFence triggers compensation -> 'closed', RENEW_ROOM_LEASE_LUA checks PTTL + refreshes HWM TTL, and fenced writes verify 5-tuple + self-fence", async () => {
    let fakeWallMs = 1_700_000_000_000;
    let fakeMonoMs = 10_000;
    const { layer: redisLayer, state } = inMemoryRedisLayer({
      nowMs: () => fakeWallMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => fakeWallMs,
    });
    const envLayer = Layer.merge(dbLayer, redisLayer);

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations(composeMigrations(splitRoomMigration, ledgerMigration));
        const sql = yield* SqlClient.SqlClient;

        // 1. Late stageHello after active promotion returns false WITHOUT killing active room!
        let lateCtx:
          | Parameters<
              NonNullable<Parameters<typeof claimAndPromoteSplitRoom>[0]["onMountPromoting"]>
            >[0]
          | undefined;
        const wsLate = new ServerWsTransport("room-late-stagehello");
        const lateClosed: Array<number | undefined> = [];
        wsLate.attachSocket(
          { sendBinary: () => 0, getBufferedAmount: () => 0, close: (c) => lateClosed.push(c) },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        const scopeLate = yield* Scope.make();
        const handleLate = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-late-stagehello",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            transport: wsLate,
            mountRoom: () => Effect.void,
            onMountPromoting: (ctx) => {
              lateCtx = ctx;
            },
          }),
          scopeLate,
        );
        expect(handleLate.getPhase()._tag).toBe("active");
        expect(lateCtx?.stageHello(99, Uint8Array.of(7, 8))).toBe(false);
        expect(handleLate.getPhase()._tag).toBe("active");
        expect(lateClosed).toEqual([]);

        // 2. closeRoomGracefully closes transport with 1012 and converges to 'closed'
        yield* handleLate.closeRoomGracefully;
        expect(handleLate.getPhase()._tag).toBe("closed");
        expect(lateClosed).toEqual([1012]);
        yield* Scope.close(scopeLate, Exit.void);

        // 3. syncSelfFence triggers bounded compensation -> PG becomes 'aborted', Redis lease deleted, phase converges to 'closed'
        const wsSync = new ServerWsTransport("room-sync-comp");
        const syncClosed: Array<number | undefined> = [];
        wsSync.attachSocket(
          { sendBinary: () => 0, getBufferedAmount: () => 0, close: (c) => syncClosed.push(c) },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        const scopeSync = yield* Scope.make();
        const handleSync = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-sync-comp",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            transport: wsSync,
            mountRoom: () => Effect.void,
          }),
          scopeSync,
        );
        expect(handleSync.syncSelfFence("manual_fence")).toBe(true);
        expect(syncClosed).toEqual([1012]);
        yield* Effect.promise(() => new Promise((r) => setTimeout(r, 20)));
        expect(handleSync.getPhase()._tag).toBe("closed");
        const syncPgRows = yield* sql<{ readonly status: string }>`
          SELECT status FROM takten_room_fences WHERE room_id = 'room-sync-comp'
        `;
        expect(syncPgRows[0]?.status).toBe("aborted");
        expect(
          executeInMemoryRedisCommand(state, "EXISTS", ["takten:room:lease:room-sync-comp"]),
        ).toBe(0);
        yield* Scope.close(scopeSync, Exit.void);

        // 4. RENEW_ROOM_LEASE_LUA rejects expired lease (PTTL <= 0) & refreshes HWM TTL (86_400_000ms)
        const scopeRenewLua = yield* Scope.make();
        const hRenew = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-renew-lua",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            mountRoom: () => Effect.void,
          }),
          scopeRenewLua,
        );
        executeInMemoryRedisCommand(state, "PEXPIRE", ["takten:room:hwm:room-renew-lua", "5000"]);
        expect(yield* hRenew.renewOnce).toBe(true);
        const hwmPttl = executeInMemoryRedisCommand(state, "PTTL", [
          "takten:room:hwm:room-renew-lua",
        ]) as number;
        expect(hwmPttl).toBeGreaterThan(80_000_000);

        // Advance wallMs past active lease expiry (PTTL <= 0) -> renew fails cleanly
        fakeWallMs += 15_000;
        expect(yield* hRenew.renewOnce).toBe(false);
        expect(["fenced", "closed"]).toContain(hRenew.getPhase()._tag);
        yield* Scope.close(scopeRenewLua, Exit.void);

        // 5. persistFencedSnapshot & settleFencedMatch verify 5-tuple (lease_id mismatch) and call syncSelfFence!
        fakeWallMs = 1_700_000_000_000;
        const wsTuple = new ServerWsTransport("room-tuple-fence");
        const tupleClosed: Array<number | undefined> = [];
        wsTuple.attachSocket(
          { sendBinary: () => 0, getBufferedAmount: () => 0, close: (c) => tupleClosed.push(c) },
          { playerId: "p1", role: "player", connectionGen: 1 },
        );
        const scopeTuple = yield* Scope.make();
        const hTuple = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-tuple-fence",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            transport: wsTuple,
            mountRoom: () => Effect.void,
          }),
          scopeTuple,
        );
        yield* sql`
          UPDATE takten_room_fences
          SET lease_id = 'hijacked-lease'
          WHERE room_id = 'room-tuple-fence'
        `;
        const snapExit = yield* Effect.exit(
          hTuple.persistFencedSnapshot({ step: 1, s3Key: "objects/hijacked" }),
        );
        expect(Exit.isFailure(snapExit)).toBe(true);
        expect(["fenced", "closed"]).toContain(hTuple.getPhase()._tag);
        expect(tupleClosed).toEqual([1012]);
        yield* Scope.close(scopeTuple, Exit.void);

        // 6. renewOnce concurrency mutual exclusion & non-blocking Redis deadline on hanging Redis
        const scopeConc = yield* Scope.make();
        let activeRenewCount = 0;
        let maxConcurrentRenews = 0;
        const baseRedisForConc = yield* Redis.Redis;
        const baseRedisEval = baseRedisForConc.eval.bind(baseRedisForConc);
        const slowRenewRedis: Redis.Redis["Service"] = {
          ...baseRedisForConc,
          eval: ((script: any) => {
            if (script.lua.includes("RENEWED")) {
              return (...args: ReadonlyArray<string>) =>
                Effect.gen(function* () {
                  activeRenewCount += 1;
                  maxConcurrentRenews = Math.max(maxConcurrentRenews, activeRenewCount);
                  yield* Effect.promise(() => new Promise((r) => setTimeout(r, 15)));
                  const res = yield* baseRedisEval(script)(...args);
                  activeRenewCount -= 1;
                  return res;
                });
            }
            return baseRedisEval(script);
          }) as Redis.Redis["Service"]["eval"],
        };

        const hConc = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-renew-conc",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            mountRoom: () => Effect.void,
          }).pipe(Effect.provideService(Redis.Redis, slowRenewRedis)),
          scopeConc,
        );
        const [r1, r2] = yield* Effect.all([hConc.renewOnce, hConc.renewOnce], {
          concurrency: "unbounded",
        });
        expect(r1).toBe(true);
        expect(r2).toBe(true);
        expect(maxConcurrentRenews).toBe(1);
        yield* Scope.close(scopeConc, Exit.void);

        // Hanging Redis during renewOnce respects truncated budget (< 80ms) instead of blocking
        let shortMono = 200_000;
        const hangRenewRedis: Redis.Redis["Service"] = {
          ...baseRedisForConc,
          eval: ((script: any) =>
            script.lua.includes("RENEWED")
              ? () => Effect.never
              : baseRedisEval(script)) as Redis.Redis["Service"]["eval"],
        };
        const scopeHangRenew = yield* Scope.make();
        const hHang = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-renew-hang",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            activeTtlMs: 2_050,
            pgProtectDurationMs: 15_000,
            safetyMarginMs: 2_000,
            monoNowMs: () => shortMono,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            mountRoom: () => Effect.void,
          }).pipe(Effect.provideService(Redis.Redis, hangRenewRedis)),
          scopeHangRenew,
        );
        // Remaining budget before old safeDeadlineMonoMs is ~50ms -> non-blocking timer returns false promptly
        const startedHang = Date.now();
        expect(yield* hHang.renewOnce).toBe(false);
        expect(Date.now() - startedHang).toBeLessThan(1_500);
        expect(["fenced", "closed"]).toContain(hHang.getPhase()._tag);
        yield* Scope.close(scopeHangRenew, Exit.void);
      }).pipe(Effect.provide(envLayer)),
    );
  });

  test("drainAbort during mountRoom triggers DRAIN_ABORTED + unmountOnAbort + PG/Redis rollback, issueFencedJoinTicket gates on active fence, and MAX_PG_BIGINT yields EPOCH_EXHAUSTED", async () => {
    const fakeWallMs = 1_700_000_000_000;
    const fakeMonoMs = 10_000;
    const { layer: redisLayer, state } = inMemoryRedisLayer({
      nowMs: () => fakeWallMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });
    const envLayer = Layer.merge(
      bunSqlClientLayer({ dialect: "sqlite", testDbNowMs: () => fakeWallMs }),
      redisLayer,
    );
    const tickets = createTicketAuthority({
      secret: "fence-ticket-secret-0123456789ab",
      now: () => fakeWallMs,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([splitRoomMigration]);
        const sql = yield* SqlClient.SqlClient;

        // 1. drainAbort firing during mountRoom -> DRAIN_ABORTED, unmountOnAbort, PG 'aborted', Redis lease deleted
        let unmounted = false;
        const drainAbort = Deferred.makeUnsafe<void>();
        const drainExit = yield* Effect.scoped(
          Effect.exit(
            claimAndPromoteSplitRoom({
              roomId: "room-drain-abort",
              ownerServerId: "gs-1",
              ownerGen: 1n,
              monoNowMs: () => fakeMonoMs,
              wallNowMs: () => fakeWallMs,
              drainAbort,
              mountRoom: () =>
                Deferred.succeed(drainAbort, undefined).pipe(Effect.andThen(Effect.never)),
              unmountOnAbort: () =>
                Effect.sync(() => {
                  unmounted = true;
                }),
            }),
          ),
        );
        expect(unmounted).toBe(true);
        const drainErr = Exit.isFailure(drainExit) ? drainExit.cause.reasons[0] : undefined;
        expect(
          drainErr?._tag === "Fail" &&
            drainErr.error instanceof SplitRoomLeaseError &&
            drainErr.error.reason === "DRAIN_ABORTED",
        ).toBe(true);
        const drainRows = yield* sql<{ readonly status: string }>`
          SELECT status FROM takten_room_fences WHERE room_id = 'room-drain-abort'
        `;
        expect(drainRows[0]?.status).toBe("aborted");
        expect(
          executeInMemoryRedisCommand(state, "EXISTS", ["takten:room:lease:room-drain-abort"]),
        ).toBe(0);

        // 2. handle.issueFencedJoinTicket succeeds while active and fails FENCED after syncSelfFence
        const scope = yield* Scope.make();
        const handle = yield* Scope.provide(
          claimAndPromoteSplitRoom({
            roomId: "room-ticket-max",
            ownerServerId: "gs-1",
            ownerGen: 1n,
            monoNowMs: () => fakeMonoMs,
            wallNowMs: () => fakeWallMs,
            renewIntervalMs: 60_000,
            mountRoom: () => Effect.void,
          }),
          scope,
        );
        const ticket = yield* handle.issueFencedJoinTicket({
          tickets,
          playerId: "plr_1",
          role: "player",
        });
        expect(ticket.payload.fenceEpoch).toBe(1n);
        expect(handle.syncSelfFence("fenced_for_test")).toBe(true);
        const fencedTicketExit = yield* Effect.exit(
          handle.issueFencedJoinTicket({ tickets, playerId: "plr_2", role: "player" }),
        );
        const fencedErr = Exit.isFailure(fencedTicketExit)
          ? fencedTicketExit.cause.reasons[0]
          : undefined;
        expect(
          fencedErr?._tag === "Fail" &&
            fencedErr.error instanceof SplitRoomLeaseError &&
            fencedErr.error.reason === "FENCED",
        ).toBe(true);
        yield* Scope.close(scope, Exit.void);

        // 3. Coordinator-level MAX_PG_BIGINT in takten_room_fences returns EPOCH_EXHAUSTED
        executeInMemoryRedisCommand(state, "DEL", [
          "takten:room:lease:room-ticket-max",
          "takten:room:hwm:room-ticket-max",
        ]);
        yield* sql`
          UPDATE takten_room_fences SET fence_epoch = ${MAX_PG_BIGINT} WHERE room_id = 'room-ticket-max'
        `;
        const exhaustedExit = yield* Effect.scoped(
          Effect.exit(
            claimAndPromoteSplitRoom({
              roomId: "room-ticket-max",
              ownerServerId: "gs-2",
              ownerGen: 1n,
              monoNowMs: () => fakeMonoMs,
              wallNowMs: () => fakeWallMs,
              mountRoom: () => Effect.void,
            }),
          ),
        );
        const exhaustedErr = Exit.isFailure(exhaustedExit)
          ? exhaustedExit.cause.reasons[0]
          : undefined;
        expect(
          exhaustedErr?._tag === "Fail" &&
            exhaustedErr.error instanceof SplitRoomLeaseError &&
            exhaustedErr.error.reason === "EPOCH_EXHAUSTED",
        ).toBe(true);
      }).pipe(Effect.provide(envLayer)),
    );
  });

  test("RENEW_ROOM_LEASE_LUA validates KEYS[2] (HWM) before mutating KEYS[1] so corrupt HWM never extends lease TTL", () => {
    const nowMs = 1_700_000_000_000;
    const { state } = inMemoryRedisLayer({
      nowMs: () => nowMs,
      customLuaEvaluator: evaluateSplitRoomLuaInMemory,
    });

    const leaseKey = "takten:room:lease:corrupt-renew";
    const hwmKey = "takten:room:hwm:corrupt-renew";
    executeInMemoryRedisCommand(state, "HSET", [
      leaseKey,
      "state",
      "active",
      "fence_epoch",
      "5",
      "owner_server_id",
      "gs-1",
      "owner_gen",
      "1",
      "room_incarnation",
      "inc-5",
      "lease_expires_at_ms",
      String(nowMs + 2_000),
    ]);
    executeInMemoryRedisCommand(state, "PEXPIRE", [leaseKey, "2000"]);
    executeInMemoryRedisCommand(state, "SET", [hwmKey, "not-a-valid-u64"]);

    const reply = evaluateSplitRoomLuaInMemory(
      RENEW_ROOM_LEASE_LUA,
      state,
      [leaseKey, hwmKey],
      ["5", "gs-1", "1", "inc-5", "10000", String(nowMs)],
    );
    expect(reply).toEqual(["ERR_CORRUPT_FENCE_STATE"]);
    // KEYS[1] MUST remain untouched (neither lease_expires_at_ms nor PTTL extended to 10000ms)
    expect(executeInMemoryRedisCommand(state, "HGET", [leaseKey, "lease_expires_at_ms"])).toBe(
      String(nowMs + 2_000),
    );
    expect(executeInMemoryRedisCommand(state, "PTTL", [leaseKey])).toBe(2000);

    // Also verify the actual Lua source performs GET KEYS[2] validation BEFORE HSET/PEXPIRE on KEYS[1]
    const hwmIdx = RENEW_ROOM_LEASE_LUA.indexOf('redis.call("GET", KEYS[2])');
    const hsetIdx = RENEW_ROOM_LEASE_LUA.indexOf('redis.call("HSET", KEYS[1]');
    const pexpireIdx = RENEW_ROOM_LEASE_LUA.indexOf('redis.call("PEXPIRE", KEYS[1]');
    expect(hwmIdx).toBeGreaterThan(-1);
    expect(hsetIdx).toBeGreaterThan(hwmIdx);
    expect(pexpireIdx).toBeGreaterThan(hwmIdx);
  });
});
