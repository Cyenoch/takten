import { buildApp, startLoop, type App, type AppBuildError, type AppBuilder } from "@takten/core";
import {
  configuredPrediction,
  hostGame,
  hostWorld,
  NetSessionError,
  type HostOptions,
  type HostSession,
  type PeerAuth,
  type WorldHost,
  type WorldHostOptions,
} from "@takten/net";
import type { Platform } from "@takten/platform";
import { Headless, type HeadlessPlatform } from "@takten/platform/headless";
import { Workers, type WorkersPlatform } from "@takten/platform/workers";
import { Context, Effect, Layer, Scope } from "effect";

import {
  InvalidRoomTransitionError,
  RoomCapacityError,
  RoomLoadFailure,
  RoomPolicyError,
  TicketError,
} from "./errors";
import {
  applyRoomTransition,
  checkRoomPolicySync,
  countConnectedPlayers,
  findFirstFreeSeat,
  findPlayerSeat,
  type RoomState,
} from "./roomState";
import type { ExpectedTicketFence, JoinTicketPayload } from "./tickets";
import type { ServerRoomTransport } from "./wsTransport";

export type RoomRuntimePlatform = HeadlessPlatform | WorkersPlatform;

export type RoomHostByMode = {
  readonly rollback: { readonly mode: "rollback"; readonly host: HostSession };
  readonly replication: { readonly mode: "replication"; readonly host: WorldHost };
};

export type RoomHostMode = keyof RoomHostByMode;

export type RoomHostOptions = Omit<
  HostOptions,
  "transport" | "clock" | "plays" | "minPlayers" | "maxSpectators" | "resolvePeerAuth" | "canStart"
>;

export type RoomWorldOptions = Omit<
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

function normalizePrefix(raw: string): string {
  if (raw === "/") return "/";
  const trimmed = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
}

/**
 * Extracts a room ID from either `<wsPrefix>/:roomId` or `<wsPrefix>/:roomId/ws`.
 * Shared across Bun bundled servers, Cloudflare Workers routing, and Durable Objects.
 */
export function matchRoomRoutePath(pathname: string, wsPrefix: string): string | undefined {
  const norm = normalizePrefix(wsPrefix);
  const start = norm === "/" ? "/" : `${norm}/`;
  if (!pathname.startsWith(start)) return undefined;
  let rest = pathname.slice(start.length);
  if (rest.endsWith("/ws")) {
    rest = rest.slice(0, -3);
  }
  if (rest.length === 0 || rest.includes("/")) return undefined;
  try {
    const decoded = decodeURIComponent(rest);
    return decoded.length > 0 && !decoded.includes("/") ? decoded : undefined;
  } catch {
    return undefined;
  }
}

export interface RoomFenceBinding {
  readonly roomInstanceId: string;
  readonly roomIncarnation: string;
  readonly fenceEpoch: bigint;
  readonly ownerServerId: string;
  readonly ownerGen: bigint;
  readonly allowUnboundV1Ticket?: boolean;
}

export interface PendingUpgradeSeat {
  readonly playerId: string;
  readonly connectionGen: number;
}

export type RoomAdmissionFailure = {
  readonly ok: false;
  readonly status: number;
  readonly error: RoomPolicyError | RoomCapacityError | InvalidRoomTransitionError;
};

export type RoomAdmissionSuccess = {
  readonly ok: true;
  readonly assignedSeat: number | undefined;
  readonly connectionGen: number;
  readonly auth: PeerAuth;
};

export type RoomAdmissionResult = RoomAdmissionSuccess | RoomAdmissionFailure;

export interface RoomAdmissionOptions {
  /** Honor a higher ticket-supplied `connectionGen` when computing the next monotonic generation. */
  readonly honorTicketConnectionGen?: boolean;
  /** Reserve new player seats in `pendingUpgradeSeats` until transport `connect` or `releasePendingUpgrade`. */
  readonly reservePendingSeat?: boolean;
}

export interface RoomTransportBindingOptions {
  readonly gracePeriodMs: number;
  readonly autoStartAtPlayers?: number;
  readonly getNowMs: () => number;
  readonly onDrainingAllLeft?: () => void;
}

export interface RoomAdmissionController {
  readonly roomId: string;
  readonly fence: RoomFenceBinding;
  state: RoomState;
  lastKnownNowMs: number;
  readonly connectionGenByPlayer: Map<string, number>;
  readonly minValidGenByPlayer: Map<string, number>;
  readonly pendingUpgradeSeats: Map<number, PendingUpgradeSeat>;
  readonly getExpectedTicketFence: () => ExpectedTicketFence;
  readonly verifyTicketFence: (payload: JoinTicketPayload) => TicketError | undefined;
  readonly invalidatePlayerGenerations: (playerId: string, minFloor?: number) => void;
  readonly previewAdmission: (
    payload: JoinTicketPayload,
    nowMs: number,
    options?: Pick<RoomAdmissionOptions, "honorTicketConnectionGen">,
  ) => RoomAdmissionResult;
  readonly admitTicketPayload: (
    payload: JoinTicketPayload,
    nowMs: number,
    options?: RoomAdmissionOptions,
  ) => RoomAdmissionResult;
  readonly releasePendingUpgrade: (auth: PeerAuth) => void;
  readonly bindTransportEvents: (
    transport: ServerRoomTransport,
    options: RoomTransportBindingOptions,
  ) => () => void;
  readonly releaseExpiredGraceSeats: (nowMs: number, host: HostSession | WorldHost) => number;
}

/**
 * Creates a runtime-agnostic `RoomAdmissionController` shared by `RoomManager` and
 * `RoomDurableObject` so ticket fence validation, live `RoomPolicy` checks, seat/spectator
 * admission, monotonic `connectionGen` invalidation, and grace-seat expiry never drift.
 */
export function createRoomAdmissionController(input: {
  readonly roomId: string;
  readonly fence: RoomFenceBinding;
  readonly initialState: RoomState;
  readonly initialNowMs: number;
}): RoomAdmissionController {
  const connectionGenByPlayer = new Map<string, number>();
  const minValidGenByPlayer = new Map<string, number>();
  const pendingUpgradeSeats = new Map<number, PendingUpgradeSeat>();

  const controller: RoomAdmissionController = {
    roomId: input.roomId,
    fence: input.fence,
    state: input.initialState,
    lastKnownNowMs: input.initialNowMs,
    connectionGenByPlayer,
    minValidGenByPlayer,
    pendingUpgradeSeats,

    getExpectedTicketFence(): ExpectedTicketFence {
      return {
        roomIncarnation: input.fence.roomIncarnation,
        fenceEpoch: input.fence.fenceEpoch,
        ownerServerId: input.fence.ownerServerId,
        ownerGen: input.fence.ownerGen,
        ...(input.fence.allowUnboundV1Ticket !== undefined && {
          allowUnboundV1Ticket: input.fence.allowUnboundV1Ticket,
        }),
      };
    },

    verifyTicketFence(payload: JoinTicketPayload): TicketError | undefined {
      if (payload.roomInstanceId !== input.fence.roomInstanceId) {
        return new TicketError({
          reason: "wrong_instance",
          detail: "join ticket belongs to a different room instance",
        });
      }
      const enforceEpoch = !(
        input.fence.allowUnboundV1Ticket === true && payload.fenceBound === false
      );
      if (
        payload.roomIncarnation !== input.fence.roomIncarnation ||
        (enforceEpoch && payload.fenceEpoch !== input.fence.fenceEpoch) ||
        payload.ownerServerId !== input.fence.ownerServerId ||
        payload.ownerGen !== input.fence.ownerGen
      ) {
        return new TicketError({
          reason: "wrong_instance",
          detail: "join ticket 5-tuple fence mismatch",
        });
      }
      return undefined;
    },

    invalidatePlayerGenerations(playerId: string, minFloor = 0): void {
      const floor = Math.max(connectionGenByPlayer.get(playerId) ?? 0, minFloor);
      connectionGenByPlayer.set(playerId, floor);
      minValidGenByPlayer.set(playerId, floor + 1);
      for (const [seatNum, pending] of pendingUpgradeSeats) {
        if (pending.playerId === playerId) {
          pendingUpgradeSeats.delete(seatNum);
        }
      }
    },

    previewAdmission(payload, nowMs, options = {}): RoomAdmissionResult {
      return evaluateAdmission(controller, payload, nowMs, {
        ...(options.honorTicketConnectionGen !== undefined && {
          honorTicketConnectionGen: options.honorTicketConnectionGen,
        }),
        commit: false,
        reservePendingSeat: false,
      });
    },

    admitTicketPayload(payload, nowMs, options = {}): RoomAdmissionResult {
      return evaluateAdmission(controller, payload, nowMs, {
        ...(options.honorTicketConnectionGen !== undefined && {
          honorTicketConnectionGen: options.honorTicketConnectionGen,
        }),
        commit: true,
        reservePendingSeat: options.reservePendingSeat ?? false,
      });
    },

    releasePendingUpgrade(auth: PeerAuth): void {
      if (auth.role !== "player" || auth.seat === undefined) return;
      const pending = pendingUpgradeSeats.get(auth.seat);
      if (
        pending &&
        pending.playerId === auth.playerId &&
        pending.connectionGen === auth.connectionGen
      ) {
        pendingUpgradeSeats.delete(auth.seat);
      }
    },

    bindTransportEvents(transport, opts) {
      return transport.onEvent((event) => {
        if (event.type === "connect") {
          const auth = transport.resolvePeerAuth(event.peer);
          if (!auth) {
            transport.disconnect(event.peer, "unauthorized");
            return;
          }
          const minValidGen = minValidGenByPlayer.get(auth.playerId) ?? 1;
          if (auth.connectionGen < minValidGen) {
            transport.disconnect(event.peer, "stale or evicted connection generation");
            return;
          }
          if (auth.role === "player" && auth.seat !== undefined) {
            const pending = pendingUpgradeSeats.get(auth.seat);
            if (
              pending &&
              pending.playerId === auth.playerId &&
              pending.connectionGen === auth.connectionGen
            ) {
              pendingUpgradeSeats.delete(auth.seat);
            }
          }
          const eventNowMs = opts.getNowMs();
          controller.lastKnownNowMs = eventNowMs;
          const joined = applyRoomTransition(
            controller.state,
            auth.role === "player"
              ? {
                  type: "player_joined",
                  playerId: auth.playerId,
                  peer: event.peer,
                  connectionGen: auth.connectionGen,
                  ...(auth.seat !== undefined && { requiredSeat: auth.seat }),
                  nowMs: eventNowMs,
                }
              : {
                  type: "spectator_joined",
                  playerId: auth.playerId,
                  peer: event.peer,
                  connectionGen: auth.connectionGen,
                  nowMs: eventNowMs,
                },
          );
          if (!joined.ok) {
            transport.disconnect(event.peer, joined.error.message);
            return;
          }
          controller.state = joined.state;
          if (
            controller.state.phase === "waiting" &&
            opts.autoStartAtPlayers !== undefined &&
            countConnectedPlayers(controller.state) >= opts.autoStartAtPlayers
          ) {
            const started = applyRoomTransition(controller.state, {
              type: "start",
              nowMs: eventNowMs,
            });
            if (started.ok) {
              controller.state = started.state;
            }
          }
        } else if (event.type === "disconnect") {
          const eventNowMs = opts.getNowMs();
          controller.lastKnownNowMs = eventNowMs;
          const disconnected = applyRoomTransition(controller.state, {
            type: "peer_disconnected",
            peer: event.peer,
            graceMs: opts.gracePeriodMs,
            nowMs: eventNowMs,
          });
          if (disconnected.ok) {
            controller.state = disconnected.state;
          }
          if (
            controller.state.phase === "draining" &&
            countConnectedPlayers(controller.state) === 0
          ) {
            opts.onDrainingAllLeft?.();
          }
        }
      });
    },

    releaseExpiredGraceSeats(nowMs, host): number {
      if (controller.state.phase === "closed") return 0;
      let releasedCount = 0;
      for (const seat of controller.state.seats.values()) {
        if (seat.status === "disconnected" && nowMs >= seat.graceUntilMs) {
          const released = applyRoomTransition(controller.state, {
            type: "seat_released",
            seat: seat.seat,
            nowMs,
          });
          if (released.ok) {
            controller.state = released.state;
          }
          controller.invalidatePlayerGenerations(seat.playerId, seat.connectionGen);
          host.releaseSeat(seat.seat);
          releasedCount += 1;
        }
      }
      return releasedCount;
    },
  };

  return controller;
}

function evaluateAdmission(
  controller: RoomAdmissionController,
  payload: JoinTicketPayload,
  nowMs: number,
  options: {
    readonly honorTicketConnectionGen?: boolean;
    readonly commit: boolean;
    readonly reservePendingSeat: boolean;
  },
): RoomAdmissionResult {
  const { roomId, state, connectionGenByPlayer, minValidGenByPlayer, pendingUpgradeSeats } =
    controller;

  if (state.phase === "settling" || state.phase === "closed") {
    return {
      ok: false,
      status: 409,
      error: new InvalidRoomTransitionError({
        roomId,
        from: state.phase,
        event: payload.role === "player" ? "player_joined" : "spectator_joined",
        detail: `room is ${state.phase}`,
      }),
    };
  }

  // Always re-verify the room's live authorization policy on upgrade.
  const policyError = checkRoomPolicySync(
    roomId,
    state.policy,
    payload.playerId,
    payload.role === "player" ? "join_player" : "join_spectator",
  );
  if (policyError) {
    return { ok: false, status: 403, error: policyError };
  }

  const prevGen = connectionGenByPlayer.get(payload.playerId) ?? 0;
  const minValidGen = minValidGenByPlayer.get(payload.playerId) ?? 1;
  const connectionGen = Math.max(
    prevGen + 1,
    minValidGen,
    options.honorTicketConnectionGen ? payload.connectionGen : 0,
  );

  let assignedSeat: number | undefined;
  let shouldReservePending = false;

  if (payload.role === "player") {
    const existing = findPlayerSeat(state, payload.playerId);
    if (existing !== undefined) {
      if (payload.seat !== undefined && payload.seat !== existing.seat) {
        return {
          ok: false,
          status: 403,
          error: new RoomPolicyError({
            roomId,
            playerId: payload.playerId,
            reason: `ticket seat ${payload.seat} does not match player's assigned seat ${existing.seat}`,
          }),
        };
      }
      const reclaimPreview = applyRoomTransition(state, {
        type: "player_joined",
        playerId: payload.playerId,
        peer: 0,
        connectionGen,
        requiredSeat: existing.seat,
        nowMs,
      });
      if (!reclaimPreview.ok) {
        return { ok: false, status: 409, error: reclaimPreview.error };
      }
      assignedSeat = existing.seat;
    } else {
      if (state.phase === "draining") {
        return {
          ok: false,
          status: 409,
          error: new RoomCapacityError({
            roomId,
            reason: "room is draining and only accepts reconnecting players",
          }),
        };
      }

      if (payload.seat !== undefined) {
        const minSeat = state.firstSeat;
        const maxExclusive = minSeat + state.maxPlayers;
        const pendingHolder = pendingUpgradeSeats.get(payload.seat);
        const occupiedByOtherPending =
          pendingHolder !== undefined && pendingHolder.playerId !== payload.playerId;
        if (
          payload.seat < minSeat ||
          payload.seat >= maxExclusive ||
          state.seats.has(payload.seat) ||
          occupiedByOtherPending
        ) {
          return {
            ok: false,
            status: 409,
            error: new RoomCapacityError({
              roomId,
              reason: `requested seat ${payload.seat} is out of range or unavailable`,
            }),
          };
        }
        assignedSeat = payload.seat;
      } else {
        // Reuse any in-flight pending seat for the same player, otherwise claim the first free seat.
        for (const [seatNum, pending] of pendingUpgradeSeats) {
          if (pending.playerId === payload.playerId) {
            assignedSeat = seatNum;
            break;
          }
        }
        if (assignedSeat === undefined) {
          assignedSeat = findFirstFreeSeat(state, (seat) => pendingUpgradeSeats.has(seat));
        }
      }

      if (assignedSeat === undefined) {
        return {
          ok: false,
          status: 409,
          error: new RoomCapacityError({
            roomId,
            reason: `room is full (${state.seats.size + pendingUpgradeSeats.size}/${state.maxPlayers})`,
          }),
        };
      }

      const previewJoin = applyRoomTransition(state, {
        type: "player_joined",
        playerId: payload.playerId,
        peer: 0,
        connectionGen,
        requiredSeat: assignedSeat,
        nowMs,
      });
      if (!previewJoin.ok) {
        return { ok: false, status: 409, error: previewJoin.error };
      }
      shouldReservePending = true;
    }
  } else {
    if (state.phase !== "waiting" && state.phase !== "running") {
      return {
        ok: false,
        status: 409,
        error: new RoomCapacityError({
          roomId,
          reason: `room is ${state.phase} and not accepting spectators`,
        }),
      };
    }
    if (!state.spectators.has(payload.playerId) && state.spectators.size >= state.maxSpectators) {
      return {
        ok: false,
        status: 409,
        error: new RoomCapacityError({
          roomId,
          reason: "spectator capacity reached",
        }),
      };
    }
    const specPreview = applyRoomTransition(state, {
      type: "spectator_joined",
      playerId: payload.playerId,
      peer: 0,
      connectionGen,
      nowMs,
    });
    if (!specPreview.ok) {
      return { ok: false, status: 409, error: specPreview.error };
    }
  }

  if (options.commit) {
    connectionGenByPlayer.set(payload.playerId, connectionGen);
    if (options.reservePendingSeat && shouldReservePending && assignedSeat !== undefined) {
      pendingUpgradeSeats.set(assignedSeat, {
        playerId: payload.playerId,
        connectionGen,
      });
    }
  }

  const auth: PeerAuth = {
    playerId: payload.playerId,
    role: payload.role,
    ...(assignedSeat !== undefined && { seat: assignedSeat }),
    connectionGen,
  };

  return {
    ok: true,
    assignedSeat,
    connectionGen,
    auth,
  };
}

export interface RoomAppContext<P> {
  readonly roomId: string;
  readonly seed: number;
  readonly stepRate: number;
  readonly maxPlayers: number;
  readonly platform: P;
}

export type BootRoomHostOptions<P extends RoomRuntimePlatform, T extends ServerRoomTransport> = {
  readonly roomId: string;
  readonly roomIncarnation: string;
  readonly fenceEpoch: bigint;
  readonly seed: number;
  readonly stepRate: number;
  readonly maxPlayers: number;
  readonly maxSpectators: number;
  readonly gracePeriodMs: number;
  readonly mode: RoomHostMode;
  readonly hostOptions?: RoomHostOptions;
  readonly worldOptions?: RoomWorldOptions;
  readonly platformLayer: Layer.Layer<Platform>;
  readonly createTransport: () => T;
  readonly canStart: () => boolean;
  readonly networkClock?: { now(): number };
  readonly closeReason?: string;
} & (
  | {
      readonly buildApp: (context: RoomAppContext<P>) => AppBuilder<any, any, any>;
      readonly prepareApp?: never;
    }
  | {
      readonly prepareApp: (
        context: RoomAppContext<P>,
      ) => Effect.Effect<App, RoomLoadFailure, Platform | Scope.Scope>;
      readonly buildApp?: never;
    }
);

export type BootRoomHostResult<
  P extends RoomRuntimePlatform = RoomRuntimePlatform,
  T extends ServerRoomTransport = ServerRoomTransport,
> = {
  readonly app: App;
  readonly platform: P;
  readonly transport: T;
} & RoomHostByMode[RoomHostMode];

/**
 * Shared runtime-agnostic room boot helper used by both `RoomManager` and `RoomDurableObject`.
 * Validates replication `maxPlayers` (`1..63`), builds the headless `App`, wires `hostGame` or
 * `hostWorld`, starts the fixed-step loop, and registers scoped teardown finalizers.
 */
export const bootRoomHost = <
  P extends RoomRuntimePlatform,
  T extends ServerRoomTransport = ServerRoomTransport,
>(
  options: BootRoomHostOptions<P, T>,
): Effect.Effect<
  BootRoomHostResult<P, T>,
  AppBuildError | RoomLoadFailure | NetSessionError,
  Scope.Scope
> =>
  Effect.gen(function* () {
    const roomScope = yield* Scope.Scope;
    const closeReason = options.closeReason ?? "room scope closed";
    // Both net sessions own their transport once attached. Before that, boot owns it.
    let owner: "boot" | "session" = "boot";
    const transport = yield* Effect.acquireRelease(
      Effect.try({
        try: options.createTransport,
        catch: () =>
          new RoomLoadFailure({
            roomId: options.roomId,
            stage: "platform",
            detail: "transport acquisition failed",
          }),
      }),
      (acquired) =>
        Effect.sync(() => {
          if (owner === "boot") acquired.close(closeReason);
        }),
    );
    const platformCtx = yield* Layer.buildWithScope(options.platformLayer, roomScope);
    const platform = (Context.getOrUndefined(platformCtx, Headless) ??
      Context.getOrUndefined(platformCtx, Workers)) as P | undefined;
    if (!platform) {
      return yield* Effect.die(
        new Error("[server] platformLayer must provide Headless or Workers platform"),
      );
    }

    const context = {
      roomId: options.roomId,
      seed: options.seed,
      stepRate: options.stepRate,
      maxPlayers: options.maxPlayers,
      platform,
    };
    const builder = options.prepareApp ? undefined : options.buildApp(context);
    const preparation = options.prepareApp ? options.prepareApp(context) : buildApp(builder!);
    const app = yield* preparation.pipe(Effect.provide(platformCtx));
    if (
      options.prepareApp &&
      ((app.options.seed ?? 1) !== options.seed ||
        app.stepDt !== 1 / options.stepRate ||
        app.options.rollback ||
        app.options.deterministic ||
        app.stepIndex !== 0)
    ) {
      return yield* new RoomLoadFailure({
        roomId: options.roomId,
        stage: "build",
        detail:
          "prepareApp must return an unstepped replication App with the requested seed and stepRate",
      });
    }
    app.setProfiler(() => performance.now());

    const attached = yield* Effect.uninterruptible(
      Effect.gen(function* () {
        const hostBinding: RoomHostByMode[RoomHostMode] =
          options.mode === "replication"
            ? {
                mode: "replication",
                host: yield* Effect.acquireRelease(
                  Effect.try({
                    try: () => {
                      if (
                        !Number.isInteger(options.maxPlayers) ||
                        options.maxPlayers < 1 ||
                        options.maxPlayers > 63
                      ) {
                        throw new RangeError(
                          `[server] replication room maxPlayers must be an integer in 1..63 (reserving seat 0 for HOST), got ${options.maxPlayers}`,
                        );
                      }
                      return hostWorld(app, {
                        ...options.worldOptions,
                        transport,
                        clock:
                          builder && configuredPrediction(builder)
                            ? (options.networkClock ?? platform.clock)
                            : platform.clock,
                        // HostWorld reserves seat 0 for the dedicated headless host, so N remote players require N + 1 slots (1..N).
                        maxPlayers: options.maxPlayers + 1,
                        maxSpectators: options.maxSpectators,
                        resolvePeerAuth: (peer) => transport.resolvePeerAuth(peer),
                        fenceEpoch: options.fenceEpoch,
                        roomIncarnation: options.roomIncarnation,
                        gracePeriodMs: options.gracePeriodMs,
                      });
                    },
                    catch: (cause) =>
                      new NetSessionError({
                        operation: "host",
                        detail: cause instanceof Error ? cause.message : String(cause),
                      }),
                  }),
                  (session) => Effect.sync(() => session.close(closeReason)),
                ),
              }
            : {
                mode: "rollback",
                host: yield* hostGame(app, {
                  ...options.hostOptions,
                  transport,
                  clock: platform.clock,
                  plays: false,
                  minPlayers: 0,
                  maxSpectators: options.maxSpectators,
                  resolvePeerAuth: (peer) => transport.resolvePeerAuth(peer),
                  canStart: options.canStart,
                }),
              };

        owner = "session";
        return hostBinding;
      }),
    );
    // A scheduled tick is already one step. Reconstructing it from floating-point
    // clock deltas at 60 Hz can yield alternating zero and double steps.
    if (options.prepareApp) {
      app.setStepper(() => {
        if (!options.canStart()) return { steps: 0, alpha: 0 };
        app.step();
        return { steps: 1, alpha: 0 };
      });
    }
    yield* Effect.acquireRelease(
      Effect.sync(() => startLoop(app, platform.clock)),
      (stop) => Effect.sync(stop),
    );
    return { app, platform, transport, ...attached };
  });
