import type { App, AppBuildError, AppBuilder } from "@takten/core";
import { logger } from "@takten/log";
import type { NetSessionError, PeerAuth } from "@takten/net";
import { Platform } from "@takten/platform";
import {
  headlessPlatform,
  type HeadlessOptions,
  type HeadlessPlatform,
} from "@takten/platform/headless";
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
  Latch,
  Layer,
  Redacted,
  Scope,
} from "effect";

import { bytesToHex, randomBytes, randomUUID } from "./crypto";
import {
  InvalidRoomTransitionError,
  RoomCapacityError,
  RoomLoadFailure,
  RoomNotFoundError,
  RoomPolicyError,
  ServerDrainError,
  RoomDrainError,
  TicketError,
} from "./errors";
import {
  bootRoomHost,
  type RoomAppContext,
  type RoomHostByMode,
  type RoomHostMode,
  type RoomHostOptions,
  type RoomWorldOptions,
} from "./roomRuntime";
import {
  applyRoomTransition,
  canAcceptPlayerJoin,
  canAcceptSpectatorJoin,
  checkRoomPolicy,
  countConnectedPlayers,
  createInitialRoomState,
  checkRoomPolicySync,
  mayRoomStep,
  type RoomPolicy,
  type RoomState,
  type SettleReason,
} from "./roomState";
import {
  RoomAdmissionController,
  type AuthorizedGroup,
  type GroupReservation,
  type MatchSeats,
  type RoomAllocation,
  type RoomStartPolicy,
} from "./roomAdmission";
import { RoomTicks } from "./roomTicks";
import { createTicketAuthority, type IssuedTicket, type TicketAuthority } from "./tickets";
import { MAX_UINT64 } from "./u64Codec";
import {
  ServerWsTransport,
  WS_CLOSE_GOING_AWAY,
  type ServerRoomTransport,
  type WsRateLimitOptions,
} from "./wsTransport";

export type { RoomHostByMode, RoomHostMode } from "./roomRuntime";

const log = logger("server");

export const DEFAULT_STEP_RATE = 30;
export const DEFAULT_MAX_PLAYERS = 4;
export const DEFAULT_MAX_SPECTATORS = 4;
export const DEFAULT_GRACE_PERIOD_MS = 30_000;
export const DEFAULT_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_DRAIN_TIMEOUT_MS = 60_000;
export const DEFAULT_SETTLE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_ROOMS = 256;

export type BuildRoomAppContext = RoomAppContext<HeadlessPlatform>;

export interface RoomDrainSnapshotContext {
  readonly roomId: string;
  readonly app: App;
  readonly reason: SettleReason;
  readonly matchId: string;
  readonly roster: ReturnType<MatchSeats["roster"]>;
}

export interface RoomManagerBaseOptions {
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
      readonly hostOptions?: RoomHostOptions;
    }
  | {
      /** Authoritative non-deterministic state-replicated room backed by `hostWorld`. */
      readonly mode: "replication";
      /** Optional `hostWorld` session overrides (e.g. `isVisible`, `isVisibleSpectator`, `rate`, `timeout`). */
      readonly worldOptions?: RoomWorldOptions;
    };

interface BuilderRoomOptions {
  /** Constructs the room's `AppBuilder` (`netPlugin` for `"rollback"`, `replicationPlugin` for `"replication"`). */
  readonly buildApp: (context: BuildRoomAppContext) => AppBuilder<any, any, any>;
  /** Optional ticket authority; when omitted, an internal authority is created using `ticketSecret` or a random secret. */
  readonly tickets?: TicketAuthority;
  /** HMAC signing secret used when `tickets` is not provided. */
  readonly ticketSecret?: string | Redacted.Redacted<string>;
  /** Optional headless platform configuration for `buildApp` rooms (e.g. `readFile` for staged WASM assets). */
  readonly platformOptions?: HeadlessOptions;
  readonly prepareApp?: never;
  readonly bindRoom?: never;
  readonly headless?: never;
}

export type PreparedRoomOptions = RoomManagerBaseOptions &
  Extract<RoomModeOptions, { readonly mode: "replication" }> & {
    readonly buildApp?: never;
    readonly tickets?: never;
    readonly platformOptions?: never;
    readonly ticketSecret: Redacted.Redacted<string>;
    readonly headless: Pick<HeadlessOptions, "readFile" | "wasmModules">;
    /** Return the fully loaded, unstepped App acquired in this room's Scope. */
    readonly prepareApp: (
      context: BuildRoomAppContext,
    ) => Effect.Effect<App, RoomLoadFailure, Platform | Scope.Scope>;
    /** Install scoped subscriptions while the room is still private. */
    readonly bindRoom: (
      room: ManagedRoomHandle<"replication">,
    ) => Effect.Effect<void, RoomLoadFailure, Scope.Scope>;
  };

export type RoomManagerOptions =
  (RoomManagerBaseOptions & RoomModeOptions & BuilderRoomOptions) | PreparedRoomOptions;

function validateStartup(options: RoomManagerOptions): void {
  if (
    options.stepRate !== undefined &&
    (!Number.isFinite(options.stepRate) ||
      options.stepRate <= 0 ||
      (options.mode === "replication" && !Number.isSafeInteger(options.stepRate)))
  )
    throw new TypeError(
      "[server] stepRate must be positive and finite, and integral for replication",
    );
  if (options.mode !== undefined && options.mode !== "rollback" && options.mode !== "replication")
    throw new TypeError("[server] mode must be rollback or replication");
  if (options.prepareApp === undefined) {
    if (typeof options.buildApp !== "function")
      throw new TypeError("[server] supply exactly one of buildApp or prepareApp");
    if (options.headless !== undefined || options.bindRoom !== undefined)
      throw new TypeError("[server] headless and bindRoom require prepareApp");
    return;
  }
  if (options.buildApp !== undefined || typeof options.prepareApp !== "function")
    throw new TypeError("[server] supply exactly one of buildApp or prepareApp");
  if (options.mode !== "replication")
    throw new TypeError("[server] prepareApp requires replication mode");
  if (!options.headless || typeof options.headless !== "object" || Array.isArray(options.headless))
    throw new TypeError("[server] prepareApp requires headless options");
  const { readFile, wasmModules } = options.headless;
  if (readFile !== undefined && typeof readFile !== "function")
    throw new TypeError("[server] headless.readFile must be a function");
  if (
    wasmModules !== undefined &&
    (!wasmModules ||
      typeof wasmModules !== "object" ||
      Array.isArray(wasmModules) ||
      Object.values(wasmModules).some((module) => !(module instanceof WebAssembly.Module)))
  )
    throw new TypeError("[server] headless.wasmModules must contain compiled WASM modules");
  if (Object.keys(options.headless).some((key) => key !== "readFile" && key !== "wasmModules"))
    throw new TypeError(
      "[server] prepareApp accepts only headless.readFile and headless.wasmModules",
    );
  if (typeof options.bindRoom !== "function")
    throw new TypeError("[server] prepareApp requires bindRoom");
  if (options.tickets !== undefined || !Redacted.isRedacted(options.ticketSecret))
    throw new TypeError(
      "[server] prepareApp requires a redacted ticketSecret and excludes tickets",
    );
}

export type RoomModeOf<O extends RoomManagerOptions> = O extends { readonly mode: "replication" }
  ? "replication"
  : "rollback";

export type CreateRoomInput = RoomStartPolicy & {
  readonly ownerId: string;
  readonly roomId?: string;
  readonly seed?: number;
  readonly maxPlayers?: number;
  readonly maxSpectators?: number;
  readonly policy?: Partial<Omit<RoomPolicy, "ownerId">>;
  readonly allocation?: RoomAllocation;
};

export interface IssueRoomTicketInput {
  readonly requestId?: string;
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
  (M extends "replication"
    ? RoomHostByMode["replication"] & {
        readonly seats: MatchSeats;
        readonly timing: RoomTicks["diagnostics"];
        /** Synchronously retire the current batch after this step. */
        readonly finishMatch: () => void;
      }
    : RoomHostByMode["rollback"]);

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
  /** First reason that initiated this manager's drain, including sustained overload. */
  readonly drainStarted: Effect.Effect<SettleReason>;
  readonly createRoom: (
    input: CreateRoomInput,
  ) => Effect.Effect<
    ManagedRoomHandle<M>,
    | ServerDrainError
    | RoomCapacityError
    | RoomLoadFailure
    | AppBuildError
    | NetSessionError
    | InvalidRoomTransitionError
  >;
  readonly getRoom: (roomId: string) => ManagedRoomHandle<M> | undefined;
  readonly getRoomState: (roomId: string) => RoomState | undefined;
  readonly listRooms: () => readonly ManagedRoomHandle<M>[];
  readonly capacity: (
    allocation: RoomAllocation,
    playerId?: string,
  ) => "waiting" | "create" | "full" | "held";
  /** Trusted server operation. Resolve and authorize every member before reserving. */
  readonly reserveGroup: (
    request: AuthorizedGroup,
  ) => Effect.Effect<GroupReservation, RoomCapacityError>;
  readonly cancelGroup: (requestId: string, revision: number) => Effect.Effect<boolean>;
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
  readonly drain: (reason?: SettleReason) => Effect.Effect<void, RoomDrainError>;
}

/** Effect service managing authoritative game rooms on a server instance. */
export class RoomManager extends Context.Service<RoomManager, RoomManagerApi>()(
  "@takten/server/RoomManager",
) {}

interface CreatingRoomEntry {
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly doneDeferred: Deferred.Deferred<void>;
  readonly state: Extract<RoomState, { readonly phase: "creating" }>;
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
  readonly closedDeferred: Deferred.Deferred<Extract<RoomState, { readonly phase: "closed" }>>;
  readonly admission: RoomAdmissionController;
  settlingStarted: boolean;
}

type InternalRoom = InternalRoomBase &
  (
    | RoomHostByMode["rollback"]
    | (RoomHostByMode["replication"] & { readonly ticks: RoomTicks; readonly signal: Latch.Latch })
  );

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
    validateStartup(options);
    const mode: RoomHostMode = options.mode ?? "rollback";
    const firstSeat = mode === "replication" ? 1 : 0;
    const stepRate = options.stepRate ?? DEFAULT_STEP_RATE;
    const stepMs = 1000 / stepRate;
    const clock = yield* Clock.Clock;
    const nowNs = () => clock.monotonicTimeNanosUnsafe();
    const origin = nowNs();
    const networkClock = { now: () => Number(nowNs() - origin) / 1e6 };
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
        now: () => clock.currentTimeMillisUnsafe(),
        secret: options.ticketSecret ?? bytesToHex(randomBytes(32)),
      });

    const runBg = yield* FiberSet.makeRuntime();
    const creatingRooms = new Map<string, CreatingRoomEntry>();
    const activeRooms = new Map<string, InternalRoom>();
    const closedStates = new Map<string, Extract<RoomState, { readonly phase: "closed" }>>();
    const drainDeferred = yield* Deferred.make<void, RoomDrainError>();
    let failure: RoomDrainError | undefined;
    const drainStarted = yield* Deferred.make<SettleReason>();
    const abortSetup = Deferred.await(drainStarted).pipe(
      Effect.flatMap(
        () => new ServerDrainError({ detail: "room creation aborted because server is draining" }),
      ),
    );
    // Single process-level O(1) monotonic u64 epoch scalar (zero per-room epoch map!)
    let nextBundledRoomEpoch = 0n;
    const isDraining = () => Deferred.isDoneUnsafe(drainStarted);

    const recordClosedState = (
      roomId: string,
      closedState: Extract<RoomState, { readonly phase: "closed" }>,
    ) => {
      const reason = closedState.closeReason;
      if (
        reason === "settle_failed" ||
        reason === "settle_timeout" ||
        reason === "drain_deadline"
      ) {
        failure ??= new RoomDrainError({ reason });
        if (options.prepareApp && !isDraining()) runBg(Effect.exit(drain()));
      }
      closedStates.set(roomId, closedState);
      if (closedStates.size > 1024) {
        const oldest = closedStates.keys().next().value;
        if (oldest !== undefined) closedStates.delete(oldest);
      }
    };

    const beginSettlement = (room: InternalRoom, reason: SettleReason) => {
      const { admission } = room;
      if (admission.state.phase === "closed" || admission.state.phase === "settling") return;
      const nowMs = clock.currentTimeMillisUnsafe();
      const settled = applyRoomTransition(admission.state, {
        type: "begin_settle",
        reason,
        nowMs,
        settleDeadlineMs: nowMs + settleTimeoutMs,
      });
      if (!settled.ok) throw settled.error;
      admission.state = settled.state;
      admission.clearReservations();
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
            seats: room.admission.seats,
            get timing() {
              return room.ticks.diagnostics;
            },
            finishMatch() {
              beginSettlement(room, "match_ended");
              room.ticks.finishMatch();
            },
            get state() {
              return room.admission.state;
            },
          }
        : {
            ...base,
            mode: "rollback",
            host: room.host,
            get state() {
              return room.admission.state;
            },
          };
    };

    /**
     * Runs the actual settle sequence inside `managerScope` so interrupting a caller of
     * `closeRoom` or `drain` never strands the room in `settling`.
     */
    const executeSettle = (room: InternalRoom, reason: SettleReason): Effect.Effect<void> =>
      Effect.gen(function* () {
        let settleError: string | undefined;
        let timedOut = false;

        if (
          options.onDrainSnapshot &&
          (room.mode === "rollback" || reason !== "simulation_error")
        ) {
          const snapshotEffect = Effect.exit(
            Effect.suspend(() =>
              options.onDrainSnapshot!({
                roomId: room.roomId,
                app: room.app,
                reason,
                matchId: room.roomInstanceId,
                roster: room.admission.seats.roster(),
              }),
            ),
          );
          const snapFiber = runBg(snapshotEffect);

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
              reason,
              settleTimeoutMs,
            });
            runBg(Fiber.interrupt(snapFiber));
          } else if (Exit.isFailure(raceResult.fiberExit)) {
            settleError = Cause.pretty(raceResult.fiberExit.cause);
            log.error("room settle snapshot failed", {
              reason,
            });
          } else if (Exit.isFailure(raceResult.fiberExit.value)) {
            settleError = Cause.pretty(raceResult.fiberExit.value.cause);
            log.error("room settle snapshot failed", {
              reason,
            });
          }
        }

        const finishNowMs = yield* Clock.currentTimeMillis;
        room.admission.lastKnownNowMs = finishNowMs;
        let closedState: Extract<RoomState, { readonly phase: "closed" }>;
        if (room.admission.state.phase === "closed") {
          closedState = room.admission.state;
        } else {
          const finished = applyRoomTransition(room.admission.state, {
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
              createdAtMs: room.admission.state.createdAtMs,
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

        room.transport.broadcastClose(WS_CLOSE_GOING_AWAY, closedState.closeReason);
        yield* Scope.close(room.scope, Exit.void);
        room.admission.state = closedState;
        activeRooms.delete(room.roomId);
        recordClosedState(room.roomId, closedState);
        yield* Deferred.succeed(room.closedDeferred, closedState);
      }).pipe(
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            const cleanup = yield* Effect.exit(Scope.close(room.scope, Exit.failCause(cause)));
            const errText = Cause.pretty(
              Exit.isFailure(cleanup) ? Cause.combine(cause, cleanup.cause) : cause,
            );
            log.error("unexpected failure during room settle", {
              reason,
            });
            const fallbackClosed: Extract<RoomState, { readonly phase: "closed" }> = {
              phase: "closed",
              roomId: room.roomId,
              createdAtMs: room.admission.state.createdAtMs,
              closedAtMs: room.admission.lastKnownNowMs,
              closeReason: "settle_failed",
              settleError: errText,
            };
            room.admission.state = fallbackClosed;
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
            beginSettlement(room, reason);
            if (room.mode === "replication") room.ticks.stop();
            room.settlingStarted = true;
            runBg(
              executeSettle(
                room,
                room.admission.state.phase === "settling"
                  ? room.admission.state.settleReason
                  : reason,
              ),
            );
          }
          return yield* restore(Deferred.await(room.closedDeferred));
        }),
      );

    const checkRoom = (room: Pick<InternalRoom, "admission">): SettleReason | undefined => {
      const nowMs = clock.currentTimeMillisUnsafe();
      room.admission.lastKnownNowMs = nowMs;
      room.admission.sweep(nowMs);
      const state = room.admission.state;
      if (state.phase === "draining") {
        if (countConnectedPlayers(state) === 0) return "all_left";
        if (nowMs >= state.drainDeadlineMs) return "drain_deadline";
      }
      if (
        (state.phase === "waiting" || state.phase === "running") &&
        state.emptySinceMs !== undefined &&
        nowMs - state.emptySinceMs >= idleTimeoutMs
      )
        return "idle_timeout";
      return undefined;
    };

    const runRoomLoop = (room: InternalRoom): Effect.Effect<void> =>
      Effect.gen(function* () {
        while (!room.settlingStarted) {
          if (room.mode === "replication") {
            const delay = room.ticks.delay(yield* Clock.monotonicTimeNanos);
            if (delay === undefined) {
              room.signal.closeUnsafe();
              // Wake immediately on start/resume, otherwise poll idle links at 20 Hz.
              yield* Effect.raceFirst(Effect.sleep("50 millis"), room.signal.await);
            } else {
              // A positive timer gives other rooms and socket callbacks a turn even under debt.
              yield* Effect.sleep(Duration.nanos(delay > 0n ? delay : 1_000_000n));
            }
          } else yield* Effect.sleep(Duration.millis(stepMs));
          if (room.settlingStarted) break;
          try {
            const reason = checkRoom(room);
            if (reason) {
              runBg(settleRoom(room, reason));
              break;
            }
            if (room.mode === "replication") {
              room.ticks.wake(room.platform.clock, yield* Clock.monotonicTimeNanos);
              if (room.ticks.reason) {
                runBg(settleRoom(room, room.ticks.reason));
                break;
              }
              if (room.ticks.overloaded && !isDraining()) {
                log.error("room.overload", {
                  debt: String(room.ticks.diagnostics.debt),
                });
                runBg(drain("overload"));
              }
            } else if (mayRoomStep(room.admission.state)) {
              room.platform.clock.advance(stepMs);
              if (room.app.lastStepMs > stepMs)
                log.warn("room.step_overrun", {
                  lastStepMs: room.app.lastStepMs,
                  budgetMs: stepMs,
                });
            }
          } catch (error) {
            log.error("room simulation threw exception; isolating and closing room", {
              error: error instanceof Error ? error.name : "unknown",
            });
            runBg(settleRoom(room, "simulation_error"));
            break;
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
              if (isDraining()) {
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
              const sample = nowNs();
              for (const active of activeRooms.values()) {
                if (active.mode === "replication" && active.ticks.debt(sample) >= 6n) {
                  return {
                    ok: false,
                    error: new RoomCapacityError({
                      roomId,
                      reason: "host is catching up overdue room ticks",
                    }),
                  };
                }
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
              if (
                (input.start === "ready" &&
                  (mode !== "replication" ||
                    !Number.isInteger(input.minimumPlayers) ||
                    input.minimumPlayers < 1 ||
                    input.minimumPlayers > maxPlayers ||
                    input.autoStartAtPlayers !== undefined)) ||
                (input.start !== "ready" &&
                  (input.minimumPlayers !== undefined ||
                    input.allocation !== undefined ||
                    (input.start !== undefined && input.start !== "open")))
              ) {
                return {
                  ok: false,
                  error: new RoomCapacityError({ roomId, reason: "invalid room start policy" }),
                };
              }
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
                doneDeferred,
                state: initialState,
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
          const setup = Effect.gen(function* () {
            if (nextBundledRoomEpoch >= MAX_UINT64) {
              return yield* new RoomCapacityError({
                roomId,
                reason: "nextBundledRoomEpoch exhausted MAX_UINT64",
              });
            }
            const fenceEpoch = ++nextBundledRoomEpoch;

            const admission = new RoomAdmissionController({
              ticketOrder: "connectionGen",
              startPolicy: input,
              ...(input.allocation && { allocation: input.allocation }),
              gracePeriodMs,
              now: () => clock.currentTimeMillisUnsafe(),
              roomId,
              fence: {
                roomInstanceId,
                roomIncarnation: roomInstanceId,
                fenceEpoch,
                ownerServerId: "bundled",
                ownerGen: 1n,
                matchId: roomInstanceId,
                allowUnboundV1Ticket: mode === "rollback",
              },
              initialState: entry.state,
              initialNowMs: nowMs,
            });

            const booted = yield* bootRoomHost<HeadlessPlatform>({
              admission,
              roomId,
              roomIncarnation: roomInstanceId,
              fenceEpoch,
              seed,
              stepRate,
              maxPlayers,
              maxSpectators,
              gracePeriodMs,
              mode,
              ...(options.mode === "replication"
                ? options.worldOptions && { worldOptions: options.worldOptions }
                : options.hostOptions && { hostOptions: options.hostOptions }),
              platformLayer: headlessPlatform(
                options.prepareApp ? options.headless : options.platformOptions,
              ),
              ...(options.prepareApp
                ? { prepareApp: options.prepareApp }
                : { buildApp: options.buildApp }),
              createTransport: () =>
                options.transportFactory
                  ? options.transportFactory(roomId)
                  : new ServerWsTransport(roomId, options.rateLimit),
              networkClock: { now: () => admission.lastKnownNowMs },
              canStart: () => mayRoomStep(admission.state),
              ...(mode === "replication" && { networkClock }),
            });

            const base: InternalRoomBase = {
              roomId,
              roomInstanceId,
              fenceEpoch,
              seed,
              app: booted.app,
              platform: booted.platform,
              transport: booted.transport,
              scope: roomScope,
              closedDeferred,
              admission,
              settlingStarted: false,
            };
            let internal: InternalRoom;
            if (booted.mode === "replication") {
              const { app, host } = booted;
              const signal = Latch.makeUnsafe();
              const lifecycle = { admission };
              const ticks = new RoomTicks(
                app,
                host,
                stepRate,
                nowNs,
                () => checkRoom(lifecycle),
                () => signal.openUnsafe(),
              );
              internal = { ...base, mode: "replication", host, ticks, signal };
              yield* Effect.acquireRelease(
                Effect.try({
                  try: () => {
                    app.setStepper(ticks.stepper);
                    return app.onExecutionPhaseChange(ticks.phaseChanged);
                  },
                  catch: (cause) =>
                    new RoomLoadFailure({ roomId, stage: "bind", detail: String(cause) }),
                }),
                (off) =>
                  Effect.sync(() => {
                    ticks.stop();
                    off();
                    app.setStepper(undefined);
                  }),
              );
            } else internal = { ...base, mode: "rollback", host: booted.host };
            const handle = toHandle(internal);
            if (options.bindRoom && handle.mode === "replication") {
              yield* options
                .bindRoom(handle)
                .pipe(Effect.provideService(Platform, internal.platform));
            }
            yield* Effect.acquireRelease(
              Effect.sync(() =>
                admission.bindTransportEvents(internal.transport, internal.host, {
                  onStart: () => {
                    if (internal.mode === "replication") internal.ticks.start();
                  },
                  onDrainingAllLeft: () => {
                    runBg(settleRoom(internal, "all_left"));
                  },
                }),
              ),
              (unsubscribe) => Effect.sync(unsubscribe),
            );
            yield* Effect.forkIn(
              Deferred.await(doneDeferred).pipe(
                Effect.andThen(runRoomLoop(internal)),
                Effect.provideService(Clock.Clock, clock),
              ),
              roomScope,
            );
            return { internal, handle };
          }).pipe(Scope.provide(roomScope));

          // The caller owns preparation. Drain interrupts it and waits for the same cleanup.
          return yield* Effect.gen(function* () {
            const { internal, handle } = yield* restore(Effect.raceFirst(setup, abortSetup));
            const readyNowMs = yield* restore(Clock.currentTimeMillis);
            if (isDraining() || creatingRooms.get(roomId) !== entry) {
              return yield* new ServerDrainError({
                detail: "room reservation retired before publication",
              });
            }
            const ready = applyRoomTransition(entry.state, { type: "ready", nowMs: readyNowMs });
            if (!ready.ok) return yield* ready.error;
            internal.admission.lastKnownNowMs = readyNowMs;
            internal.admission.state = ready.state;
            creatingRooms.delete(roomId);
            activeRooms.set(roomId, internal);
            Deferred.doneUnsafe(doneDeferred, Effect.void);
            return handle;
          }).pipe(
            Effect.onError((cause) =>
              Scope.close(roomScope, Exit.failCause(cause)).pipe(
                Effect.ensuring(
                  Effect.sync(() => {
                    if (creatingRooms.get(roomId) === entry) creatingRooms.delete(roomId);
                    Deferred.doneUnsafe(doneDeferred, Effect.void);
                  }),
                ),
              ),
            ),
          );
        }),
      );

    const reserveGroup: RoomManagerApi["reserveGroup"] = (request) =>
      Effect.gen(function* () {
        const { requestId, revision, region, build, compatibility, members } = request;
        const unavailable = new RoomCapacityError({
          roomId: requestId,
          reason: "incompatible or unavailable group reservation",
        });
        if (
          isDraining() ||
          !requestId ||
          !region ||
          !build ||
          !compatibility ||
          !Number.isSafeInteger(revision) ||
          revision < 0 ||
          !members.length ||
          (request.retainOnDisconnect && members.length !== 1) ||
          members.length > 63 ||
          members.some((id) => !id) ||
          new Set(members).size !== members.length
        )
          return yield* unavailable;
        const now = clock.currentTimeMillisUnsafe();
        for (const { admission } of activeRooms.values()) {
          admission.sweep(now);
          const group = admission.group(requestId);
          if (!group) continue;
          const prior = group.request;
          if (
            prior.revision !== revision ||
            !!prior.retainOnDisconnect !== !!request.retainOnDisconnect ||
            prior.region !== region ||
            prior.build !== build ||
            prior.compatibility !== compatibility ||
            prior.members.length !== members.length ||
            members.some((id, index) => id !== prior.members[index])
          )
            return yield* unavailable;
          return { roomId: group.roomId, expiresAtMs: group.expiresAtMs };
        }
        for (const { admission } of activeRooms.values())
          if (members.some((id) => admission.holds(id))) return yield* unavailable;
        for (const { admission } of activeRooms.values()) {
          const reservation = admission.reserveGroup(request, now);
          if (reservation) return reservation;
        }
        return yield* unavailable;
      });

    const cancelGroup: RoomManagerApi["cancelGroup"] = (requestId, revision) =>
      Effect.sync(() => {
        for (const { admission } of activeRooms.values()) {
          if (admission.group(requestId)?.request.revision === revision)
            return admission.cancelGroup(requestId);
        }
        return false;
      });

    const issueJoinTicket: RoomManagerApi["issueJoinTicket"] = (input) =>
      Effect.gen(function* () {
        const room = activeRooms.get(input.roomId);
        if (!room) return yield* new RoomNotFoundError({ roomId: input.roomId });

        room.admission.sweep();
        const role = input.role ?? "player";
        if (!input.playerId || (role !== "player" && role !== "spectator"))
          return yield* new RoomPolicyError({
            roomId: room.roomId,
            playerId: input.playerId,
            reason: "invalid principal or role",
          });
        yield* checkRoomPolicy(
          room.roomId,
          room.admission.state.phase === "closed"
            ? { ownerId: "", visibility: "private", allowSpectators: false }
            : room.admission.state.policy,
          input.playerId,
          role === "player" ? "join_player" : "join_spectator",
        );

        if (role === "player") yield* canAcceptPlayerJoin(room.admission.state, input.playerId);
        else yield* canAcceptSpectatorJoin(room.admission.state, input.playerId);
        const seat = room.admission.ticketSeat(input.playerId, role, input.requestId);
        if (seat instanceof RoomCapacityError) return yield* seat;
        const deadline = room.admission.ticketDeadline(input.playerId);
        if (deadline <= clock.currentTimeMillisUnsafe())
          return yield* new RoomCapacityError({
            roomId: room.roomId,
            reason: "admission deadline reached",
          });
        const ticket = tickets.issue({
          roomId: room.roomId,
          roomInstanceId: room.roomInstanceId,
          roomIncarnation: room.roomInstanceId,
          fenceEpoch: room.fenceEpoch,
          ownerServerId: "bundled",
          ownerGen: 1n,
          matchId: room.roomInstanceId,
          connectionGen: room.admission.nextGeneration(input.playerId),
          expiresAtMs: deadline,
          playerId: input.playerId,
          role,
          ...(seat !== undefined && { seat }),
        });
        room.admission.recordGrant(ticket.payload);
        return ticket;
      });

    const startRoom: RoomManagerApi["startRoom"] = (roomId, actorId) =>
      Effect.gen(function* () {
        const room = activeRooms.get(roomId);
        if (!room) return yield* new RoomNotFoundError({ roomId });
        const result = room.admission.start(actorId);
        if ("_tag" in result) return yield* result;
        return result;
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
        if (room.admission.state.phase === "closed") return;
        const denied = checkRoomPolicySync(roomId, room.admission.state.policy, actorId, "kick");
        if (denied) return yield* denied;
        room.admission.sweep();
        room.admission.revoke(targetPlayerId, reason);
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
      if (!room) return;
      room.admission.releasePendingUpgrade(auth);
    };

    const acceptWsUpgrade: RoomManagerApi["acceptWsUpgrade"] = (roomId, token) => {
      const room = activeRooms.get(roomId);
      if (!room) {
        return { ok: false, status: 404, error: new RoomNotFoundError({ roomId }) };
      }

      const consumed = tickets.consumeSync(
        token,
        roomId,
        room.roomInstanceId,
        room.admission.fence,
      );
      if (!consumed.ok) {
        return { ok: false, status: 401, error: consumed.error };
      }

      const admitted = room.admission.admitTicketPayload(
        consumed.payload,
        clock.currentTimeMillisUnsafe(),
      );
      if (!admitted.ok) {
        return admitted;
      }

      return {
        ok: true,
        roomId: room.roomId,
        auth: admitted.auth,
        transport: room.transport,
      };
    };

    const executeDrain = (reason: SettleReason) =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;

        const creating = Array.from(creatingRooms.values());
        const creatingWaiters = creating.map((entry) => Deferred.await(entry.doneDeferred));

        const rooms = Array.from(activeRooms.values());
        const roomWaiters: Effect.Effect<unknown>[] = [...creatingWaiters];

        for (const room of rooms) {
          room.admission.lastKnownNowMs = nowMs;
          if (
            room.admission.state.phase === "waiting" ||
            room.admission.state.phase === "creating"
          ) {
            roomWaiters.push(settleRoom(room, reason));
          } else if (room.admission.state.phase === "running") {
            const drained = applyRoomTransition(room.admission.state, {
              type: "begin_drain",
              drainDeadlineMs: nowMs + drainTimeoutMs,
              settleTimeoutMs,
              nowMs,
            });
            if (drained.ok) room.admission.state = drained.state;
            if (countConnectedPlayers(room.admission.state) === 0) {
              roomWaiters.push(settleRoom(room, reason));
            } else {
              roomWaiters.push(Deferred.await(room.closedDeferred));
            }
          } else if (
            room.admission.state.phase === "draining" ||
            room.admission.state.phase === "settling"
          ) {
            roomWaiters.push(Deferred.await(room.closedDeferred));
          }
        }

        if (roomWaiters.length > 0) {
          yield* Effect.all(roomWaiters, { concurrency: "unbounded" });
        }
        if (failure) return yield* failure;
      }).pipe(
        Effect.catchDefect(() => Effect.fail(new RoomDrainError({ reason: "drain_failed" }))),
      );

    const drain: RoomManagerApi["drain"] = (reason = "server_drain") =>
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          if (!isDraining()) {
            Deferred.doneUnsafe(drainStarted, Effect.succeed(reason));
            runBg(Deferred.complete(drainDeferred, executeDrain(reason)));
          }
          return yield* restore(Deferred.await(drainDeferred));
        }),
      );

    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        if (isDraining()) return yield* Effect.asVoid(Effect.exit(Deferred.await(drainDeferred)));
        Deferred.doneUnsafe(drainStarted, Effect.succeed("server_drain"));
        const creating = Array.from(creatingRooms.values());
        const rooms = Array.from(activeRooms.values());
        const tasks: Effect.Effect<unknown>[] = [
          ...creating.map((entry) => Deferred.await(entry.doneDeferred)),
          ...rooms.map((room) => settleRoom(room, "server_drain")),
        ];
        if (tasks.length > 0) {
          yield* Effect.all(tasks, { concurrency: "unbounded" });
        }
        yield* Deferred.succeed(drainDeferred, undefined);
      }).pipe(
        Effect.tapDefect(() =>
          Effect.sync(() => log.error("room manager finalizer settle failed")),
        ),
      ),
    );

    return {
      tickets,
      isDraining,
      drainStarted: Deferred.await(drainStarted),
      createRoom,
      getRoom: (roomId) => {
        const room = activeRooms.get(roomId);
        return room ? toHandle(room) : undefined;
      },
      getRoomState: (roomId) =>
        activeRooms.get(roomId)?.admission.state ??
        creatingRooms.get(roomId)?.state ??
        closedStates.get(roomId),
      listRooms: () => Array.from(activeRooms.values(), toHandle),
      capacity(allocation, playerId) {
        if (isDraining()) return "full";
        let waiting = false;
        const now = clock.currentTimeMillisUnsafe();
        for (const { admission } of activeRooms.values()) {
          admission.sweep(now);
          if (playerId && admission.holds(playerId)) return "held";
          waiting ||= admission.hasVacancy(allocation);
        }
        if (waiting) return "waiting";
        return activeRooms.size + creatingRooms.size < maxRooms ? "create" : "full";
      },
      reserveGroup,
      cancelGroup,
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
