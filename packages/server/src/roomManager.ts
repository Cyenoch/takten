import { buildApp, startLoop, type App, type AppBuildError, type AppBuilder } from "@takten/core";
import { logger } from "@takten/log";
import {
  hostGame,
  hostWorld,
  NetSessionError,
  type HostOptions,
  type HostSession,
  type PeerAuth,
  type WorldHost,
  type WorldHostOptions,
} from "@takten/net";
import { Headless, headlessPlatform, type HeadlessPlatform } from "@takten/platform/headless";
import {
  Cause,
  Clock,
  Context,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FiberSet,
  Layer,
  Redacted,
  Scope,
} from "effect";

import { bytesToHex, randomBytes, randomUUID } from "./crypto";

import {
  InvalidRoomTransitionError,
  RoomCapacityError,
  RoomNotFoundError,
  RoomPolicyError,
  ServerDrainError,
  TicketError,
} from "./errors";
import {
  applyRoomTransition,
  canAcceptPlayerJoin,
  canAcceptSpectatorJoin,
  checkRoomPolicy,
  checkRoomPolicySync,
  countConnectedPlayers,
  createInitialRoomState,
  findFirstFreeSeat,
  findPlayerSeat,
  mayRoomStep,
  transitionRoom,
  type RoomPolicy,
  type RoomState,
  type SettleReason,
} from "./roomState";
import { createTicketAuthority, type IssuedTicket, type TicketAuthority } from "./tickets";
import { MAX_UINT64 } from "./u64Codec";
import {
  ServerWsTransport,
  WS_CLOSE_GOING_AWAY,
  type ServerRoomTransport,
  type WsRateLimitOptions,
} from "./wsTransport";

const log = logger("server");

export const DEFAULT_STEP_RATE = 30;
export const DEFAULT_MAX_PLAYERS = 4;
export const DEFAULT_MAX_SPECTATORS = 4;
export const DEFAULT_GRACE_PERIOD_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 60_000;
export const DEFAULT_SETTLE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_ROOMS = 256;

export interface BuildRoomAppContext {
  readonly roomId: string;
  readonly seed: number;
  readonly stepRate: number;
  readonly maxPlayers: number;
  readonly platform: HeadlessPlatform;
}

export interface RoomDrainSnapshotContext {
  readonly roomId: string;
  readonly app: App;
  readonly reason: SettleReason;
}

export type RoomHostByMode = {
  readonly rollback: { readonly mode: "rollback"; readonly host: HostSession };
  readonly replication: { readonly mode: "replication"; readonly host: WorldHost };
};

export type RoomHostMode = keyof RoomHostByMode;

export interface RoomManagerBaseOptions {
  /** Constructs the room's `AppBuilder` (`netPlugin` for `"rollback"`, `replicationPlugin` for `"replication"`). */
  readonly buildApp: (context: BuildRoomAppContext) => AppBuilder<any, any, any>;
  /** Simulation steps per second (default `30`). */
  readonly stepRate?: number;
  /** Default max players per room (default `4`; in `"replication"` mode `1..63` since `HOST = 0` reserves seat `0`). */
  readonly maxPlayers?: number;
  /** Default max spectators per room (default `4`). */
  readonly maxSpectators?: number;
  /** Grace period keeping a disconnected player's seat reserved (default `30_000 ms`). */
  readonly gracePeriodMs?: number;
  /** Empty room auto-reclaim timeout (default `60_000 ms`). */
  readonly idleTimeoutMs?: number;
  /** Maximum time a running room stays in `draining` before forced settling (default `60_000 ms`). */
  readonly drainTimeoutMs?: number;
  /** Hard bound for `settling` (`onDrainSnapshot`) before forced close (default `5_000 ms`). */
  readonly settleTimeoutMs?: number;
  /** Maximum simultaneous active rooms on this process (default `256`). */
  readonly maxRooms?: number;
  /** Optional ticket authority; when omitted, an internal authority is created using `ticketSecret` or a random secret. */
  readonly tickets?: TicketAuthority;
  /** HMAC signing secret used when `tickets` is not provided. */
  readonly ticketSecret?: string | Redacted.Redacted<string>;
  /** Optional persistence hook run during `settling` (hard-bounded by `settleTimeoutMs`). */
  readonly onDrainSnapshot?: (context: RoomDrainSnapshotContext) => Effect.Effect<void, unknown>;
  /** Per-connection inbound WS rate limit config. */
  readonly rateLimit?: WsRateLimitOptions;
  /** Custom room transport factory (defaults to `ServerWsTransport`; overridable in tests with `InMemoryTransport`). */
  readonly transportFactory?: (roomId: string) => ServerRoomTransport;
}

export type RoomModeOptions =
  | {
      /** Authoritative deterministic rollback/lockstep room backed by `hostGame` (default). */
      readonly mode?: "rollback";
      /** Optional `hostGame` session overrides. */
      readonly hostOptions?: Omit<
        HostOptions,
        | "transport"
        | "clock"
        | "plays"
        | "minPlayers"
        | "maxSpectators"
        | "resolvePeerAuth"
        | "canStart"
      >;
    }
  | {
      /** Authoritative non-deterministic state-replicated room backed by `hostWorld`. */
      readonly mode: "replication";
      /** Optional `hostWorld` session overrides (e.g. `isVisible`, `isVisibleSpectator`, `rate`, `timeout`). */
      readonly worldOptions?: Omit<
        WorldHostOptions,
        | "transport"
        | "clock"
        | "maxPlayers"
        | "maxSpectators"
        | "resolvePeerAuth"
        | "fenceEpoch"
        | "roomIncarnation"
        | "gracePeriodMs"
      >;
    };

export type RoomManagerOptions = RoomManagerBaseOptions & RoomModeOptions;

export type RoomModeOf<O extends RoomManagerOptions> = O extends { readonly mode: "replication" }
  ? "replication"
  : "rollback";

export interface CreateRoomInput {
  readonly ownerId: string;
  readonly roomId?: string;
  readonly seed?: number;
  readonly maxPlayers?: number;
  readonly maxSpectators?: number;
  readonly policy?: Partial<Omit<RoomPolicy, "ownerId">>;
  /** Automatically transitions `waiting -> running` once this many players connect. */
  readonly autoStartAtPlayers?: number;
}

export interface IssueRoomTicketInput {
  readonly roomId: string;
  readonly playerId: string;
  readonly role?: "player" | "spectator";
}

interface ManagedRoomHandleBase {
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly fenceEpoch: bigint;
  readonly seed: number;
  readonly app: App;
  readonly platform: HeadlessPlatform;
  readonly transport: ServerRoomTransport;
  readonly state: RoomState;
  readonly closed: Effect.Effect<Extract<RoomState, { readonly phase: "closed" }>>;
}

export type ManagedRoomHandle<M extends RoomHostMode = RoomHostMode> = ManagedRoomHandleBase &
  RoomHostByMode[M];

export type AcceptWsUpgradeResult =
  | {
      readonly ok: true;
      readonly roomId: string;
      readonly auth: PeerAuth;
      readonly transport: ServerRoomTransport;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error:
        | TicketError
        | RoomNotFoundError
        | RoomPolicyError
        | RoomCapacityError
        | InvalidRoomTransitionError;
    };

export interface RoomManagerApi<M extends RoomHostMode = RoomHostMode> {
  readonly tickets: TicketAuthority;
  readonly isDraining: () => boolean;
  readonly createRoom: (
    input: CreateRoomInput,
  ) => Effect.Effect<
    ManagedRoomHandle<M>,
    | ServerDrainError
    | RoomCapacityError
    | AppBuildError
    | NetSessionError
    | InvalidRoomTransitionError
  >;
  readonly getRoom: (roomId: string) => ManagedRoomHandle<M> | undefined;
  readonly getRoomState: (roomId: string) => RoomState | undefined;
  readonly listRooms: () => readonly ManagedRoomHandle<M>[];
  readonly issueJoinTicket: (
    input: IssueRoomTicketInput,
  ) => Effect.Effect<
    IssuedTicket,
    RoomNotFoundError | RoomPolicyError | RoomCapacityError | InvalidRoomTransitionError
  >;
  readonly startRoom: (
    roomId: string,
    actorId: string,
  ) => Effect.Effect<
    RoomState,
    RoomNotFoundError | RoomPolicyError | InvalidRoomTransitionError | RoomCapacityError
  >;
  readonly kickPlayer: (
    roomId: string,
    actorId: string,
    targetPlayerId: string,
    reason?: string,
  ) => Effect.Effect<void, RoomNotFoundError | RoomPolicyError>;
  readonly closeRoom: (
    roomId: string,
    reason?: SettleReason,
  ) => Effect.Effect<Extract<RoomState, { readonly phase: "closed" }>, RoomNotFoundError>;
  /**
   * Synchronous atomic upgrade check, `jti` consumption, live `RoomPolicy` check, and seat
   * allocation before `Bun.serve.upgrade`. Zero `await` gap prevents concurrent replay and seat races.
   */
  readonly acceptWsUpgrade: (roomId: string, token: string) => AcceptWsUpgradeResult;
  /** Releases a seat reserved during `acceptWsUpgrade` if the underlying WS upgrade handshake fails. */
  readonly releasePendingUpgrade: (roomId: string, auth: PeerAuth) => void;
  /** Marks server draining, stops new rooms, aborts pending builds, drains active rooms, and waits for all to reach `closed`. */
  readonly drain: (reason?: SettleReason) => Effect.Effect<void>;
}

/** Effect service managing authoritative game rooms on a server instance. */
export class RoomManager extends Context.Service<RoomManager, RoomManagerApi>()(
  "@takten/server/RoomManager",
) {}

interface PendingUpgradeSeat {
  readonly playerId: string;
  readonly connectionGen: number;
}

interface CreatingRoomEntry {
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly scope: Scope.Closeable;
  readonly doneDeferred: Deferred.Deferred<void>;
  state: Extract<RoomState, { readonly phase: "creating" }>;
  abortedByDrain: boolean;
  setupFiber: Fiber.Fiber<unknown, unknown> | undefined;
}

interface InternalRoomBase {
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly fenceEpoch: bigint;
  readonly seed: number;
  readonly app: App;
  readonly platform: HeadlessPlatform;
  readonly transport: ServerRoomTransport;
  readonly scope: Scope.Closeable;
  readonly stopLoop: () => void;
  readonly autoStartAtPlayers: number | undefined;
  readonly closedDeferred: Deferred.Deferred<Extract<RoomState, { readonly phase: "closed" }>>;
  readonly connectionGenByPlayer: Map<string, number>;
  readonly minValidGenByPlayer: Map<string, number>;
  readonly pendingUpgradeSeats: Map<number, PendingUpgradeSeat>;
  state: RoomState;
  lastKnownNowMs: number;
  settlingStarted: boolean;
}

type InternalRoom = InternalRoomBase & RoomHostByMode[RoomHostMode];

/** Creates an authoritative `RoomManager` scoped to the caller's Effect `Scope`. */
export function createRoomManager(
  options: Extract<RoomManagerOptions, { readonly mode?: "rollback" }>,
): Effect.Effect<RoomManagerApi<"rollback">, never, Scope.Scope>;
export function createRoomManager(
  options: Extract<RoomManagerOptions, { readonly mode: "replication" }>,
): Effect.Effect<RoomManagerApi<"replication">, never, Scope.Scope>;
export function createRoomManager(
  options: RoomManagerOptions,
): Effect.Effect<RoomManagerApi, never, Scope.Scope>;
export function createRoomManager(
  options: RoomManagerOptions,
): Effect.Effect<RoomManagerApi<any>, never, Scope.Scope> {
  return Effect.gen(function* () {
    const firstSeat = options.mode === "replication" ? 1 : 0;
    const stepRate = options.stepRate ?? DEFAULT_STEP_RATE;
    const stepMs = 1000 / stepRate;
    const defaultMaxPlayers = options.maxPlayers ?? DEFAULT_MAX_PLAYERS;
    const defaultMaxSpectators = options.maxSpectators ?? DEFAULT_MAX_SPECTATORS;
    const gracePeriodMs = options.gracePeriodMs ?? DEFAULT_GRACE_PERIOD_MS;
    const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
    const settleTimeoutMs = options.settleTimeoutMs ?? DEFAULT_SETTLE_TIMEOUT_MS;
    const maxRooms = options.maxRooms ?? DEFAULT_MAX_ROOMS;

    const tickets =
      options.tickets ??
      createTicketAuthority({
        secret: options.ticketSecret ?? bytesToHex(randomBytes(32)),
      });

    const runBg = yield* FiberSet.makeRuntime();
    const creatingRooms = new Map<string, CreatingRoomEntry>();
    const activeRooms = new Map<string, InternalRoom>();
    const closedStates = new Map<string, Extract<RoomState, { readonly phase: "closed" }>>();
    const drainDeferred = yield* Deferred.make<void>();
    // Single process-level O(1) monotonic u64 epoch scalar (zero per-room epoch map!)
    let nextBundledRoomEpoch = 0n;
    let draining = false;
    let drainStarted = false;

    const recordClosedState = (
      roomId: string,
      closedState: Extract<RoomState, { readonly phase: "closed" }>,
    ) => {
      closedStates.set(roomId, closedState);
      if (closedStates.size > 1024) {
        const oldest = closedStates.keys().next().value;
        if (oldest !== undefined) closedStates.delete(oldest);
      }
    };

    const invalidatePlayerGenerations = (room: InternalRoom, playerId: string, minFloor = 0) => {
      const floor = Math.max(room.connectionGenByPlayer.get(playerId) ?? 0, minFloor);
      room.connectionGenByPlayer.set(playerId, floor);
      room.minValidGenByPlayer.set(playerId, floor + 1);
      for (const [seatNum, pending] of room.pendingUpgradeSeats) {
        if (pending.playerId === playerId) {
          room.pendingUpgradeSeats.delete(seatNum);
        }
      }
    };

    const toHandle = (room: InternalRoom): ManagedRoomHandle => {
      const base = {
        roomId: room.roomId,
        roomInstanceId: room.roomInstanceId,
        fenceEpoch: room.fenceEpoch,
        seed: room.seed,
        app: room.app,
        platform: room.platform,
        transport: room.transport,
        closed: Deferred.await(room.closedDeferred),
      };
      return room.mode === "replication"
        ? {
            ...base,
            mode: "replication",
            host: room.host,
            get state() {
              return room.state;
            },
          }
        : {
            ...base,
            mode: "rollback",
            host: room.host,
            get state() {
              return room.state;
            },
          };
    };

    /**
     * Runs the actual settle sequence inside `managerScope` so interrupting a caller of
     * `closeRoom` or `drain` never strands the room in `settling`.
     */
    const executeSettle = (room: InternalRoom, reason: SettleReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        room.lastKnownNowMs = nowMs;
        if (room.state.phase !== "settling" && room.state.phase !== "closed") {
          const settled = applyRoomTransition(room.state, {
            type: "begin_settle",
            reason,
            settleDeadlineMs: nowMs + settleTimeoutMs,
            nowMs,
          });
          if (settled.ok) room.state = settled.state;
        }

        // Freeze simulation stepping immediately once entering `settling`.
        room.stopLoop();
        room.pendingUpgradeSeats.clear();

        let settleError: string | undefined;
        let timedOut = false;

        if (options.onDrainSnapshot) {
          const snapshotEffect = Effect.exit(
            Effect.suspend(() =>
              options.onDrainSnapshot!({ roomId: room.roomId, app: room.app, reason }),
            ),
          );
          const snapFiber = yield* Effect.forkDetach(snapshotEffect);

          // Hard-bounded race: if an uninterruptible snapshot hangs, sleep wins at `settleTimeoutMs`
          // and we interrupt the snapshot fiber in the background without blocking room closure.
          const raceResult = yield* Effect.raceFirst(
            Fiber.await(snapFiber).pipe(
              Effect.map((fiberExit) => ({ _tag: "completed" as const, fiberExit })),
            ),
            Effect.sleep(Duration.millis(settleTimeoutMs)).pipe(
              Effect.as({ _tag: "timeout" as const }),
            ),
          );

          if (raceResult._tag === "timeout") {
            timedOut = true;
            settleError = `drain snapshot timed out after ${settleTimeoutMs} ms`;
            log.error("room settle snapshot timed out", {
              roomId: room.roomId,
              reason,
              settleTimeoutMs,
            });
            yield* Effect.forkDetach(Fiber.interrupt(snapFiber));
          } else if (Exit.isFailure(raceResult.fiberExit)) {
            settleError = Cause.pretty(raceResult.fiberExit.cause);
            log.error("room settle snapshot failed", {
              roomId: room.roomId,
              reason,
              error: settleError,
            });
          } else if (Exit.isFailure(raceResult.fiberExit.value)) {
            settleError = Cause.pretty(raceResult.fiberExit.value.cause);
            log.error("room settle snapshot failed", {
              roomId: room.roomId,
              reason,
              error: settleError,
            });
          }
        }

        const finishNowMs = yield* Clock.currentTimeMillis;
        room.lastKnownNowMs = finishNowMs;
        let closedState: Extract<RoomState, { readonly phase: "closed" }>;
        if (room.state.phase === "closed") {
          closedState = room.state;
        } else {
          const finished = applyRoomTransition(room.state, {
            type: "finish_settle",
            nowMs: finishNowMs,
            ...(settleError !== undefined && { error: settleError }),
            ...(timedOut && { timedOut: true }),
          });
          if (finished.ok && finished.state.phase === "closed") {
            closedState = finished.state;
          } else {
            closedState = {
              phase: "closed",
              roomId: room.roomId,
              createdAtMs: room.state.createdAtMs,
              closedAtMs: finishNowMs,
              closeReason: timedOut
                ? "settle_timeout"
                : settleError !== undefined
                  ? "settle_failed"
                  : reason,
              ...(settleError !== undefined && { settleError }),
            };
          }
        }

        room.state = closedState;
        room.transport.broadcastClose(WS_CLOSE_GOING_AWAY, closedState.closeReason);
        room.transport.close(closedState.closeReason);
        if (activeRooms.get(room.roomId) === room) {
          activeRooms.delete(room.roomId);
        }
        recordClosedState(room.roomId, closedState);

        const closeExit = yield* Effect.exit(Scope.close(room.scope, Exit.void));
        if (Exit.isFailure(closeExit)) {
          log.error("room scope close failed during settle", {
            roomId: room.roomId,
            error: Cause.pretty(closeExit.cause),
          });
        }
        yield* Deferred.succeed(room.closedDeferred, closedState);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const errText = Cause.pretty(cause);
            log.error("unexpected failure during room settle", {
              roomId: room.roomId,
              reason,
              error: errText,
            });
            const fallbackClosed: Extract<RoomState, { readonly phase: "closed" }> = {
              phase: "closed",
              roomId: room.roomId,
              createdAtMs: room.state.createdAtMs,
              closedAtMs: room.lastKnownNowMs,
              closeReason: "settle_failed",
              settleError: errText,
            };
            room.state = fallbackClosed;
            if (activeRooms.get(room.roomId) === room) activeRooms.delete(room.roomId);
            recordClosedState(room.roomId, fallbackClosed);
            yield* Deferred.succeed(room.closedDeferred, fallbackClosed);
          }),
        ),
      );

    /**
     * Triggers a single manager-owned settle fiber (if not already settling) and awaits its result.
     * Interrupting the caller only cancels awaiting `closedDeferred`, never the settle fiber itself.
     */
    const settleRoom = (
      room: InternalRoom,
      reason: SettleReason,
    ): Effect.Effect<Extract<RoomState, { readonly phase: "closed" }>> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!room.settlingStarted) {
            room.settlingStarted = true;
            yield* Effect.forkDetach(executeSettle(room, reason));
          }
          return yield* restore(Deferred.await(room.closedDeferred));
        }),
      );

    const abortCreatingRoom = (entry: CreatingRoomEntry): Effect.Effect<void> =>
      Effect.gen(function* () {
        entry.abortedByDrain = true;
        if (entry.setupFiber) {
          yield* Effect.forkDetach(Fiber.interrupt(entry.setupFiber));
        }
        yield* Effect.exit(Scope.close(entry.scope, Exit.void));
        yield* Deferred.await(entry.doneDeferred);
      });

    const runRoomLoop = (room: InternalRoom): Effect.Effect<void> =>
      Effect.gen(function* () {
        const readState = (): RoomState => room.state;
        for (;;) {
          const before = readState();
          if (before.phase === "settling" || before.phase === "closed") break;
          yield* Effect.sleep(Duration.millis(stepMs));
          const current = readState();
          if (current.phase === "settling" || current.phase === "closed") break;

          const nowMs = yield* Clock.currentTimeMillis;
          room.lastKnownNowMs = nowMs;

          // 1. Release expired grace seats.
          for (const seat of current.seats.values()) {
            if (seat.status === "disconnected" && nowMs >= seat.graceUntilMs) {
              const released = applyRoomTransition(room.state, {
                type: "seat_released",
                seat: seat.seat,
                nowMs,
              });
              if (released.ok) room.state = released.state;
              invalidatePlayerGenerations(room, seat.playerId, seat.connectionGen);
              room.host.releaseSeat(seat.seat);
            }
          }

          // 2. Check drain completion / deadline.
          if (room.state.phase === "draining") {
            if (countConnectedPlayers(room.state) === 0) {
              runBg(settleRoom(room, "all_left"));
              break;
            }
            if (nowMs >= room.state.drainDeadlineMs) {
              runBg(settleRoom(room, "drain_deadline"));
              break;
            }
          }

          // 3. Check idle empty room reclamation.
          if (
            (room.state.phase === "waiting" || room.state.phase === "running") &&
            room.state.emptySinceMs !== undefined &&
            nowMs - room.state.emptySinceMs >= idleTimeoutMs
          ) {
            runBg(settleRoom(room, "idle_timeout"));
            break;
          }

          // 4. Advance single-layer fixed-step simulation while `running` or `draining`.
          if (mayRoomStep(room.state)) {
            try {
              room.platform.clock.advance(stepMs);
            } catch (error) {
              log.error("room simulation threw exception; isolating and closing room", {
                roomId: room.roomId,
                error: error instanceof Error ? error.message : String(error),
              });
              runBg(settleRoom(room, "simulation_error"));
              break;
            }

            if (room.app.lastStepMs > stepMs) {
              log.warn("room.step_overrun", {
                roomId: room.roomId,
                lastStepMs: room.app.lastStepMs,
                budgetMs: stepMs,
              });
            }
          }
        }
      });

    const createRoom: RoomManagerApi["createRoom"] = (input) =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const nowMs = yield* Clock.currentTimeMillis;
          const roomScope = yield* Scope.make();
          const doneDeferred = yield* Deferred.make<void>();
          const closedDeferred =
            yield* Deferred.make<Extract<RoomState, { readonly phase: "closed" }>>();

          // Synchronously and atomically check draining / capacity / duplicate ID and register
          // a `creating` reservation inside `uninterruptibleMask` before any interruption can occur.
          const reservation = yield* Effect.sync(
            ():
              | {
                  readonly ok: true;
                  readonly entry: CreatingRoomEntry;
                  readonly seed: number;
                  readonly maxPlayers: number;
                  readonly maxSpectators: number;
                }
              | { readonly ok: false; readonly error: ServerDrainError | RoomCapacityError } => {
              if (draining) {
                return {
                  ok: false,
                  error: new ServerDrainError({
                    detail: "server is draining and not accepting new rooms",
                  }),
                };
              }
              const roomId = input.roomId ?? randomUUID();
              if (activeRooms.has(roomId) || creatingRooms.has(roomId)) {
                return {
                  ok: false,
                  error: new RoomCapacityError({
                    roomId,
                    reason: `room "${roomId}" already exists`,
                  }),
                };
              }
              if (activeRooms.size + creatingRooms.size >= maxRooms) {
                return {
                  ok: false,
                  error: new RoomCapacityError({
                    roomId,
                    reason: `server room capacity reached (${activeRooms.size + creatingRooms.size}/${maxRooms})`,
                  }),
                };
              }

              const seedBytes = randomBytes(4);
              const randomSeed = new DataView(
                seedBytes.buffer,
                seedBytes.byteOffset,
                seedBytes.byteLength,
              ).getUint32(0, false);
              const seed = input.seed ?? (randomSeed || 1);
              const maxPlayers = input.maxPlayers ?? defaultMaxPlayers;
              const maxSpectators = input.maxSpectators ?? defaultMaxSpectators;
              const policy: RoomPolicy = {
                ownerId: input.ownerId,
                visibility: input.policy?.visibility ?? "public",
                ...(input.policy?.allowedPlayers !== undefined && {
                  allowedPlayers: input.policy.allowedPlayers,
                }),
                allowSpectators: input.policy?.allowSpectators ?? true,
              };

              const initialState = createInitialRoomState({
                roomId,
                createdAtMs: nowMs,
                maxPlayers,
                firstSeat,
                maxSpectators,
                policy,
              });
              const entry: CreatingRoomEntry = {
                roomId,
                roomInstanceId: randomUUID(),
                scope: roomScope,
                doneDeferred,
                state: initialState,
                abortedByDrain: false,
                setupFiber: undefined,
              };
              creatingRooms.set(roomId, entry);
              return { ok: true, entry, seed, maxPlayers, maxSpectators };
            },
          );

          if (!reservation.ok) {
            yield* Scope.close(roomScope, Exit.void);
            return yield* Effect.fail(reservation.error);
          }

          const { entry, seed, maxPlayers, maxSpectators } = reservation;
          const { roomId, roomInstanceId } = entry;
          let promoted = false;
          let cleaned = false;

          const cleanupUnpromoted = (cause?: Cause.Cause<unknown>): Effect.Effect<void> =>
            Effect.gen(function* () {
              if (promoted || cleaned) return;
              cleaned = true;
              if (entry.setupFiber) {
                yield* Fiber.interrupt(entry.setupFiber);
              }
              if (creatingRooms.get(roomId) === entry) {
                creatingRooms.delete(roomId);
              }
              yield* Effect.exit(Scope.close(roomScope, cause ? Exit.failCause(cause) : Exit.void));
              yield* Deferred.succeed(doneDeferred, undefined);
            });

          const setup = Effect.gen(function* () {
            const platformCtx = yield* Layer.buildWithScope(headlessPlatform(), roomScope);
            const platform = Context.get(platformCtx, Headless);

            const builder = options.buildApp({
              roomId,
              seed,
              stepRate,
              maxPlayers,
              platform,
            });
            const app = yield* buildApp(builder).pipe(
              Effect.provide(platformCtx),
              Scope.provide(roomScope),
            );
            app.setProfiler(() => performance.now());

            if (entry.abortedByDrain || draining) {
              return yield* new ServerDrainError({
                detail: "server began draining while room was being created",
              });
            }

            const transport: ServerRoomTransport = options.transportFactory
              ? options.transportFactory(roomId)
              : new ServerWsTransport(roomId, options.rateLimit);

            const roomRef: { current?: InternalRoom } = {};

            if (nextBundledRoomEpoch >= MAX_UINT64) {
              return yield* new RoomCapacityError({
                roomId,
                reason: "nextBundledRoomEpoch exhausted MAX_UINT64",
              });
            }
            const fenceEpoch = ++nextBundledRoomEpoch;

            const hostBinding: RoomHostByMode[RoomHostMode] =
              options.mode === "replication"
                ? {
                    mode: "replication",
                    host: yield* Effect.acquireRelease(
                      Effect.try({
                        try: () => {
                          if (!Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > 63) {
                            throw new RangeError(
                              `[server] replication room maxPlayers must be an integer in 1..63 (reserving seat 0 for HOST), got ${maxPlayers}`,
                            );
                          }
                          return hostWorld(app, {
                            ...options.worldOptions,
                            transport,
                            clock: platform.clock,
                            // HostWorld reserves seat 0 for the dedicated headless host, so N remote players require N + 1 slots (1..N).
                            maxPlayers: maxPlayers + 1,
                            maxSpectators,
                            resolvePeerAuth: (peer) => transport.resolvePeerAuth(peer),
                            fenceEpoch,
                            roomIncarnation: roomInstanceId,
                            gracePeriodMs,
                          });
                        },
                        catch: (cause) =>
                          new NetSessionError({
                            operation: "host",
                            detail: cause instanceof Error ? cause.message : String(cause),
                          }),
                      }),
                      (session) => Effect.sync(() => session.close("the session scope closed")),
                    ).pipe(Scope.provide(roomScope)),
                  }
                : {
                    mode: "rollback",
                    host: yield* hostGame(app, {
                      ...options.hostOptions,
                      transport,
                      clock: platform.clock,
                      plays: false,
                      minPlayers: 0,
                      maxSpectators,
                      resolvePeerAuth: (peer) => transport.resolvePeerAuth(peer),
                      canStart: () =>
                        roomRef.current ? mayRoomStep(roomRef.current.state) : false,
                    }).pipe(Scope.provide(roomScope)),
                  };

            const stopLoop = startLoop(app, platform.clock);
            yield* Scope.addFinalizer(
              roomScope,
              Effect.sync(() => {
                stopLoop();
                transport.close("room scope closed");
              }),
            );

            const readyNowMs = yield* Clock.currentTimeMillis;
            const readyState = yield* transitionRoom(entry.state, {
              type: "ready",
              nowMs: readyNowMs,
            });

            if (entry.abortedByDrain || draining) {
              return yield* new ServerDrainError({
                detail: "server began draining before room became ready",
              });
            }

            const internal: InternalRoom = {
              roomId,
              roomInstanceId,
              fenceEpoch,
              seed,
              app,
              platform,
              transport,
              scope: roomScope,
              stopLoop,
              autoStartAtPlayers: input.autoStartAtPlayers,
              closedDeferred,
              connectionGenByPlayer: new Map(),
              minValidGenByPlayer: new Map(),
              pendingUpgradeSeats: new Map(),
              state: readyState,
              lastKnownNowMs: readyNowMs,
              settlingStarted: false,
              ...hostBinding,
            };
            roomRef.current = internal;

            const unsub = transport.onEvent((event) => {
              if (event.type === "connect") {
                const auth = transport.resolvePeerAuth(event.peer);
                if (!auth) {
                  transport.disconnect(event.peer, "unauthorized");
                  return;
                }
                const minValidGen = internal.minValidGenByPlayer.get(auth.playerId) ?? 1;
                if (auth.connectionGen < minValidGen) {
                  transport.disconnect(event.peer, "stale or evicted connection generation");
                  return;
                }
                if (auth.role === "player" && auth.seat !== undefined) {
                  const pending = internal.pendingUpgradeSeats.get(auth.seat);
                  if (
                    pending &&
                    pending.playerId === auth.playerId &&
                    pending.connectionGen === auth.connectionGen
                  ) {
                    internal.pendingUpgradeSeats.delete(auth.seat);
                  }
                }
                const joined = applyRoomTransition(
                  internal.state,
                  auth.role === "player"
                    ? {
                        type: "player_joined",
                        playerId: auth.playerId,
                        peer: event.peer,
                        connectionGen: auth.connectionGen,
                        ...(auth.seat !== undefined && { requiredSeat: auth.seat }),
                        nowMs: internal.lastKnownNowMs,
                      }
                    : {
                        type: "spectator_joined",
                        playerId: auth.playerId,
                        peer: event.peer,
                        connectionGen: auth.connectionGen,
                        nowMs: internal.lastKnownNowMs,
                      },
                );
                if (!joined.ok) {
                  transport.disconnect(event.peer, joined.error.message);
                  return;
                }
                internal.state = joined.state;
                if (
                  internal.state.phase === "waiting" &&
                  internal.autoStartAtPlayers !== undefined &&
                  countConnectedPlayers(internal.state) >= internal.autoStartAtPlayers
                ) {
                  const started = applyRoomTransition(internal.state, {
                    type: "start",
                    nowMs: internal.lastKnownNowMs,
                  });
                  if (started.ok) internal.state = started.state;
                }
              } else if (event.type === "disconnect") {
                const disconnected = applyRoomTransition(internal.state, {
                  type: "peer_disconnected",
                  peer: event.peer,
                  graceMs: gracePeriodMs,
                  nowMs: internal.lastKnownNowMs,
                });
                if (disconnected.ok) internal.state = disconnected.state;
                if (
                  internal.state.phase === "draining" &&
                  countConnectedPlayers(internal.state) === 0
                ) {
                  runBg(settleRoom(internal, "all_left"));
                }
              }
            });
            yield* Scope.addFinalizer(roomScope, Effect.sync(unsub));

            creatingRooms.delete(roomId);
            activeRooms.set(roomId, internal);
            promoted = true;
            yield* Effect.forkIn(runRoomLoop(internal), roomScope);
            yield* Deferred.succeed(doneDeferred, undefined);
            return toHandle(internal);
          });

          // Fork and record `setupFiber` before restoring interruption so even a 0-step
          // immediate interrupt cleans up `creatingRooms`, `roomScope`, and `doneDeferred`.
          const setupFiber = yield* Effect.forkDetach(setup);
          entry.setupFiber = setupFiber;

          const exit = yield* restore(Fiber.await(setupFiber)).pipe(
            Effect.onInterrupt(() => cleanupUnpromoted()),
          );

          if (Exit.isSuccess(exit)) {
            return exit.value;
          }

          yield* cleanupUnpromoted(exit.cause);
          if (entry.abortedByDrain) {
            return yield* new ServerDrainError({
              detail: "room creation aborted because server is draining",
            });
          }
          return yield* Effect.failCause(exit.cause);
        }),
      );

    const issueJoinTicket: RoomManagerApi["issueJoinTicket"] = (input) =>
      Effect.gen(function* () {
        const room = activeRooms.get(input.roomId);
        if (!room) return yield* new RoomNotFoundError({ roomId: input.roomId });

        const role = input.role ?? "player";
        yield* checkRoomPolicy(
          room.roomId,
          room.state.phase === "closed"
            ? { ownerId: "", visibility: "private", allowSpectators: false }
            : room.state.policy,
          input.playerId,
          role === "player" ? "join_player" : "join_spectator",
        );

        let reclaimSeat: number | undefined;
        if (role === "player") {
          const accepted = yield* canAcceptPlayerJoin(room.state, input.playerId);
          // Only pin `seat` in the ticket when reclaiming an existing seat; new players claim
          // their seat atomically at upgrade time so pre-issuing multiple tickets never collides on seat 0.
          if (accepted.reclaim) reclaimSeat = accepted.seat;
        } else {
          yield* canAcceptSpectatorJoin(room.state, input.playerId);
        }

        const nextPreviewConnGen = (room.connectionGenByPlayer.get(input.playerId) ?? 0) + 1;
        return tickets.issue({
          roomId: room.roomId,
          roomInstanceId: room.roomInstanceId,
          roomIncarnation: room.roomInstanceId,
          fenceEpoch: room.fenceEpoch,
          ownerServerId: "bundled",
          ownerGen: 1n,
          matchId: room.roomInstanceId,
          connectionGen: nextPreviewConnGen,
          playerId: input.playerId,
          role,
          ...(reclaimSeat !== undefined && { seat: reclaimSeat }),
        });
      });

    const startRoom: RoomManagerApi["startRoom"] = (roomId, actorId) =>
      Effect.gen(function* () {
        const room = activeRooms.get(roomId);
        if (!room) return yield* new RoomNotFoundError({ roomId });
        if (room.state.phase === "closed") {
          return yield* new InvalidRoomTransitionError({
            roomId,
            from: "closed",
            event: "start",
            detail: "room is closed",
          });
        }
        yield* checkRoomPolicy(roomId, room.state.policy, actorId, "start");
        const nowMs = yield* Clock.currentTimeMillis;
        room.lastKnownNowMs = nowMs;
        room.state = yield* transitionRoom(room.state, { type: "start", nowMs });
        return room.state;
      });

    const kickPlayer: RoomManagerApi["kickPlayer"] = (
      roomId,
      actorId,
      targetPlayerId,
      reason = "kicked by owner",
    ) =>
      Effect.gen(function* () {
        const room = activeRooms.get(roomId);
        if (!room) return yield* new RoomNotFoundError({ roomId });
        if (room.state.phase === "closed") return;
        yield* checkRoomPolicy(roomId, room.state.policy, actorId, "kick");
        const nowMs = yield* Clock.currentTimeMillis;
        room.lastKnownNowMs = nowMs;
        const seat = findPlayerSeat(room.state, targetPlayerId);
        if (seat) {
          invalidatePlayerGenerations(room, targetPlayerId, seat.connectionGen);
          if (seat.status === "connected") {
            room.transport.disconnect(seat.peer, reason);
          }
          const released = applyRoomTransition(room.state, {
            type: "seat_released",
            seat: seat.seat,
            nowMs,
          });
          if (released.ok) room.state = released.state;
          room.host.kick(seat.seat, reason);
          room.host.releaseSeat(seat.seat);
        } else {
          const spec = room.state.spectators.get(targetPlayerId);
          invalidatePlayerGenerations(room, targetPlayerId, spec?.connectionGen ?? 0);
          if (spec) room.transport.disconnect(spec.peer, reason);
        }
      });

    const closeRoom: RoomManagerApi["closeRoom"] = (roomId, reason = "manual") =>
      Effect.gen(function* () {
        const room = activeRooms.get(roomId);
        if (room) return yield* settleRoom(room, reason);
        const alreadyClosed = closedStates.get(roomId);
        if (alreadyClosed) return alreadyClosed;
        return yield* new RoomNotFoundError({ roomId });
      });

    const releasePendingUpgrade: RoomManagerApi["releasePendingUpgrade"] = (roomId, auth) => {
      const room = activeRooms.get(roomId);
      if (!room || auth.role !== "player" || auth.seat === undefined) return;
      const pending = room.pendingUpgradeSeats.get(auth.seat);
      if (
        pending &&
        pending.playerId === auth.playerId &&
        pending.connectionGen === auth.connectionGen
      ) {
        room.pendingUpgradeSeats.delete(auth.seat);
      }
    };

    const acceptWsUpgrade: RoomManagerApi["acceptWsUpgrade"] = (roomId, token) => {
      const room = activeRooms.get(roomId);
      if (!room) {
        return { ok: false, status: 404, error: new RoomNotFoundError({ roomId }) };
      }

      const consumed = tickets.consumeSync(token, roomId, room.roomInstanceId, {
        roomIncarnation: room.roomInstanceId,
        fenceEpoch: room.fenceEpoch,
        ownerServerId: "bundled",
        ownerGen: 1n,
        allowUnboundV1Ticket: true,
      });
      if (!consumed.ok) {
        return { ok: false, status: 401, error: consumed.error };
      }
      const { payload } = consumed;

      if (room.state.phase === "settling" || room.state.phase === "closed") {
        return {
          ok: false,
          status: 409,
          error: new InvalidRoomTransitionError({
            roomId,
            from: room.state.phase,
            event: payload.role === "player" ? "player_joined" : "spectator_joined",
            detail: `room is ${room.state.phase}`,
          }),
        };
      }

      // Always re-verify the room's live authorization policy on upgrade.
      const policyError = checkRoomPolicySync(
        room.roomId,
        room.state.policy,
        payload.playerId,
        payload.role === "player" ? "join_player" : "join_spectator",
      );
      if (policyError) {
        return { ok: false, status: 403, error: policyError };
      }

      const prevGen = room.connectionGenByPlayer.get(payload.playerId) ?? 0;
      const connectionGen = prevGen + 1;
      let assignedSeat: number | undefined;

      if (payload.role === "player") {
        const existing = findPlayerSeat(room.state, payload.playerId);
        if (existing) {
          assignedSeat = existing.seat;
        } else {
          if (room.state.phase === "draining") {
            return {
              ok: false,
              status: 409,
              error: new RoomCapacityError({
                roomId,
                reason: "room is draining and only accepts reconnecting players",
              }),
            };
          }

          // Reuse any in-flight pending seat for the same player, otherwise claim the first free seat.
          for (const [seatNum, pending] of room.pendingUpgradeSeats) {
            if (pending.playerId === payload.playerId) {
              assignedSeat = seatNum;
              break;
            }
          }

          if (assignedSeat === undefined) {
            assignedSeat = findFirstFreeSeat(room.state, (seat) =>
              room.pendingUpgradeSeats.has(seat),
            );
          }

          if (assignedSeat === undefined) {
            return {
              ok: false,
              status: 409,
              error: new RoomCapacityError({
                roomId,
                reason: `room is full (${room.state.seats.size + room.pendingUpgradeSeats.size}/${room.state.maxPlayers})`,
              }),
            };
          }

          room.pendingUpgradeSeats.set(assignedSeat, {
            playerId: payload.playerId,
            connectionGen,
          });
        }
      } else {
        if (room.state.phase !== "waiting" && room.state.phase !== "running") {
          return {
            ok: false,
            status: 409,
            error: new RoomCapacityError({
              roomId,
              reason: `room is ${room.state.phase} and not accepting spectators`,
            }),
          };
        }
        if (
          !room.state.spectators.has(payload.playerId) &&
          room.state.spectators.size >= room.state.maxSpectators
        ) {
          return {
            ok: false,
            status: 409,
            error: new RoomCapacityError({
              roomId,
              reason: `spectator capacity reached`,
            }),
          };
        }
      }

      room.connectionGenByPlayer.set(payload.playerId, connectionGen);

      const auth: PeerAuth = {
        playerId: payload.playerId,
        role: payload.role,
        ...(assignedSeat !== undefined && { seat: assignedSeat }),
        connectionGen,
      };
      return {
        ok: true,
        roomId: room.roomId,
        auth,
        transport: room.transport,
      };
    };

    const executeDrain = (reason: SettleReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        draining = true;
        const nowMs = yield* Clock.currentTimeMillis;

        // Abort all rooms still in `creating` so none can enter `waiting` after drain begins.
        const creating = Array.from(creatingRooms.values());
        const creatingWaiters = creating.map((entry) => abortCreatingRoom(entry));

        const rooms = Array.from(activeRooms.values());
        const roomWaiters: Effect.Effect<unknown>[] = [...creatingWaiters];

        for (const room of rooms) {
          room.lastKnownNowMs = nowMs;
          if (room.state.phase === "waiting" || room.state.phase === "creating") {
            roomWaiters.push(settleRoom(room, reason));
          } else if (room.state.phase === "running") {
            const drained = applyRoomTransition(room.state, {
              type: "begin_drain",
              drainDeadlineMs: nowMs + drainTimeoutMs,
              settleTimeoutMs,
              nowMs,
            });
            if (drained.ok) room.state = drained.state;
            if (countConnectedPlayers(room.state) === 0) {
              roomWaiters.push(settleRoom(room, reason));
            } else {
              roomWaiters.push(Deferred.await(room.closedDeferred));
            }
          } else if (room.state.phase === "draining" || room.state.phase === "settling") {
            roomWaiters.push(Deferred.await(room.closedDeferred));
          }
        }

        if (roomWaiters.length > 0) {
          yield* Effect.all(roomWaiters, { concurrency: "unbounded" });
        }
      }).pipe(
        Effect.ensuring(Deferred.succeed(drainDeferred, undefined)),
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.error("room manager drain failed", { error: Cause.pretty(cause) });
          }),
        ),
      );

    /**
     * Manager-owned shared drain: interrupting the first caller never aborts the drain task,
     * and any subsequent caller awaits completion of the same in-progress drain.
     */
    const drain: RoomManagerApi["drain"] = (reason = "server_drain") =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!drainStarted) {
            drainStarted = true;
            draining = true;
            yield* Effect.forkDetach(executeDrain(reason));
          }
          return yield* restore(Deferred.await(drainDeferred));
        }),
      );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        draining = true;
        const creating = Array.from(creatingRooms.values());
        const rooms = Array.from(activeRooms.values());
        const tasks: Effect.Effect<unknown>[] = [
          ...creating.map((entry) => abortCreatingRoom(entry)),
          ...rooms.map((room) => settleRoom(room, "server_drain")),
        ];
        if (tasks.length > 0) {
          yield* Effect.all(tasks, { concurrency: "unbounded" });
        }
        yield* Deferred.succeed(drainDeferred, undefined);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.sync(() => {
            log.error("room manager finalizer settle failed", {
              error: Cause.pretty(cause),
            });
          }),
        ),
      ),
    );

    return {
      tickets,
      isDraining: () => draining,
      createRoom,
      getRoom: (roomId) => {
        const room = activeRooms.get(roomId);
        return room ? toHandle(room) : undefined;
      },
      getRoomState: (roomId) =>
        activeRooms.get(roomId)?.state ??
        creatingRooms.get(roomId)?.state ??
        closedStates.get(roomId),
      listRooms: () => Array.from(activeRooms.values(), toHandle),
      issueJoinTicket,
      startRoom,
      kickPlayer,
      closeRoom,
      acceptWsUpgrade,
      releasePendingUpgrade,
      drain,
    };
  });
}

/** Layer providing `RoomManager` with automatic scoped drain on shutdown. */
export function roomManagerLayer(options: RoomManagerOptions): Layer.Layer<RoomManager> {
  return Layer.effect(RoomManager, createRoomManager(options));
}
