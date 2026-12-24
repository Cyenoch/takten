import { Platform, type PlatformSocket, type SocketEvent } from "@takten/platform";
import { Deferred, Duration, Effect, Exit, Schema, type Scope } from "effect";

import { roomAttempts, recoverySchedule } from "../recovery";
import { truncateUtf8ByCodePoint } from "../rpc/utf8";
import { type SplitJoinTicketInfo, SplitJoinTicketResponseSchema } from "./u64";

export interface SplitRoomFence {
  readonly roomId: string;
  readonly fenceEpoch: bigint;
  readonly roomIncarnation: string;
}

export type SplitNetTransportEvent =
  | { readonly type: "connect"; readonly peer: number }
  | { readonly type: "message"; readonly peer: number; readonly bytes: Uint8Array }
  | { readonly type: "disconnect"; readonly peer: number; readonly reason: string }
  | { readonly type: "close"; readonly reason: string };

/** Structural match for `@takten/net`'s `Transport` without adding a package dependency edge. */
export interface SplitNetTransport {
  readonly onClientPhase?: NonNullable<PlatformSocket["onClientPhase"]>;
  readonly lossy: boolean;
  send(
    peer: number,
    bytes: Uint8Array,
    reliable: boolean,
  ): "accepted" | "queued" | "dropped" | "closed";
  waitingBytes(peer: number): number | undefined;
  disconnect(peer: number, reason: string): void;
  onEvent(listener: (event: SplitNetTransportEvent) => void): () => void;
  close(reason?: string): void;
}

/** Structural match for `@takten/net`'s `ClientWorld` (`WorldClient`). */
export interface SplitWorldSessionLike {
  readonly status: "joining" | "playing" | "spectating" | "lost";
  readonly activeRoomFence: SplitRoomFence | undefined;
  readonly predicted: boolean;
  isActiveTransport(transport: SplitNetTransport): boolean;
  switchTransport(
    transport: SplitNetTransport,
    options?: { readonly roomId?: string; readonly expectedRoom?: SplitRoomFence },
  ): void;
  reconnect(
    transport: SplitNetTransport,
    options?: {
      readonly roomId?: string;
      readonly resetFence?: boolean;
      readonly expectedRoom?: SplitRoomFence;
    },
  ): void;
  leaveRoom(reason?: string): void;
  resetFence(): void;
  onEvent(
    listener: (event: { readonly type: string; readonly reason?: string }) => void,
  ): () => void;
}

export class SplitFenceRejectedError extends Schema.TaggedError<SplitFenceRejectedError>()(
  "SplitFenceRejectedError",
  {
    roomId: Schema.String,
    reason: Schema.Literals([
      "stale_epoch",
      "incarnation_mismatch",
      "room_mismatch",
      "malformed_ticket",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[api-client/split/${this.roomId}] fence rejected (${this.reason}): ${this.detail}`;
  }
}

export class SplitFailoverUnavailableError extends Schema.TaggedError<SplitFailoverUnavailableError>()(
  "SplitFailoverUnavailableError",
  {
    roomId: Schema.String,
    status: Schema.Int,
    retryAfterMs: Schema.Int,
    detail: Schema.String,
  },
) {
  override get message(): string {
    return `[api-client/split/${this.roomId}] room ticket unavailable (${this.status}, retryAfterMs=${this.retryAfterMs}): ${this.detail}`;
  }
}

export class SplitFailoverAbortedError extends Schema.TaggedError<SplitFailoverAbortedError>()(
  "SplitFailoverAbortedError",
  {
    roomId: Schema.String,
    reason: Schema.String,
    retryable: Schema.optionalKey(Schema.Boolean),
  },
) {
  override get message(): string {
    return `[api-client/split/${this.roomId}] failover aborted: ${this.reason}`;
  }
}

export type SplitFailoverError =
  SplitFenceRejectedError | SplitFailoverUnavailableError | SplitFailoverAbortedError;

const HOST_PEER_ID = 0;

/** Only a verified open may start a room handshake. Byte views are borrowed by listeners. */
export function createPlatformSocketNetTransport(
  socket: PlatformSocket,
  options?: { readonly lossy?: boolean },
): SplitNetTransport {
  const listeners = new Set<(event: SplitNetTransportEvent) => void>();
  let state: "connecting" | "open" | "closed" = "connecting";
  let terminal = "upgrade failed";
  const emit = (event: SplitNetTransportEvent) => {
    for (const listener of Array.from(listeners)) listener(event);
  };
  const close = (reason = "closed") => {
    if (state === "closed") return;
    state = "closed";
    terminal = reason;
    unsub();
    try {
      if (socket.state !== "closed") socket.close(1000, truncateUtf8ByCodePoint(reason, 123));
    } finally {
      emit({ type: "close", reason });
      listeners.clear();
    }
  };
  const open = (protocol: string | undefined) => {
    if (state !== "connecting") return;
    if (protocol !== "takten.v1") return close("room protocol mismatch");
    state = "open";
    emit({ type: "connect", peer: HOST_PEER_ID });
  };
  const unsub = socket.onEvent((ev: SocketEvent) => {
    if (state === "closed") return;
    if (ev.type === "open") return open(ev.protocol);
    if (ev.type === "close")
      return close(state === "open" ? "room connection lost" : "upgrade failed");
    if (state !== "open" || typeof ev.data === "string") return close("binary frames required");
    emit({ type: "message", peer: HOST_PEER_ID, bytes: ev.data });
  });
  if (socket.state === "open") open(socket.protocol);
  if (socket.state === "closed") close("upgrade failed");
  return {
    ...(socket.onClientPhase && { onClientPhase: socket.onClientPhase }),
    lossy: options?.lossy ?? false,
    send(peer, bytes) {
      if (state === "closed" || peer !== HOST_PEER_ID) return "closed";
      if (state !== "open" || !bytes.length) return "dropped";
      try {
        socket.send(bytes);
        return socket.state === "open" ? "accepted" : "closed";
      } catch {
        close("room send failed");
        return "closed";
      }
    },
    waitingBytes: () => socket.bufferedAmount,
    disconnect: (_, reason) => close(reason),
    onEvent(listener) {
      if (state === "closed") listener({ type: "close", reason: terminal });
      else {
        listeners.add(listener);
        if (state === "open") listener({ type: "connect", peer: HOST_PEER_ID });
      }
      return () => listeners.delete(listener);
    },
    close,
  };
}

/**
 * Opens a `@takten/net`-compatible `Transport` via `@takten/platform`'s `connectSocket`
 * using `Sec-WebSocket-Protocol` (`ticket.<token>`) so tokens never leak in query strings.
 */
export function connectSplitRoomTransport(
  ticket: SplitJoinTicketInfo,
  options: { readonly allowedRoomOrigins: readonly string[]; readonly lossy?: boolean },
): Effect.Effect<SplitNetTransport, SplitFailoverAbortedError, Platform | Scope.Scope> {
  return Effect.gen(function* () {
    const platform = yield* Platform;
    const trusted = options.allowedRoomOrigins.some(
      (origin) => /^wss:\/\/[^/@?#\\]+$/.test(origin) && ticket.wsUrl.startsWith(origin + "/"),
    );
    if (
      !trusted ||
      /[?#\\]/.test(ticket.wsUrl) ||
      !/^[A-Za-z0-9._-]+$/.test(ticket.ticket) ||
      (ticket.acceptedProtocol !== undefined && ticket.acceptedProtocol !== "takten.v1")
    )
      return yield* new SplitFailoverAbortedError({
        roomId: ticket.roomId,
        reason: "replacement rejected",
      });
    const protocols = [`ticket.${ticket.ticket}`, "takten.v1"];
    const socket = yield* platform.connectSocket(ticket.wsUrl, { protocols }).pipe(
      Effect.mapError(
        () =>
          new SplitFailoverAbortedError({
            roomId: ticket.roomId,
            reason: "upgrade failed",
            retryable: true,
          }),
      ),
    );
    return createPlatformSocketNetTransport(socket, options);
  });
}

/**
 * Validates a decoded Split join ticket against the client's current `activeRoomFence`.
 * Rejects stale epochs or split-brain same-epoch different-incarnation tickets before connecting.
 */
export function validateTicketAgainstActiveFence(
  ticket: SplitJoinTicketInfo,
  activeFence: SplitRoomFence | undefined,
  expectedRoomId: string,
): Effect.Effect<SplitJoinTicketInfo, SplitFenceRejectedError> {
  if (ticket.roomId !== expectedRoomId) {
    return Effect.fail(
      new SplitFenceRejectedError({
        roomId: expectedRoomId,
        reason: "room_mismatch",
        detail: `Ticket roomId "${ticket.roomId}" !== expected "${expectedRoomId}"`,
      }),
    );
  }
  if (activeFence !== undefined && activeFence.roomId === ticket.roomId) {
    if (ticket.fenceEpoch < activeFence.fenceEpoch) {
      return Effect.fail(
        new SplitFenceRejectedError({
          roomId: ticket.roomId,
          reason: "stale_epoch",
          detail: `Ticket epoch ${ticket.fenceEpoch} < activeRoomFence.fenceEpoch ${activeFence.fenceEpoch}`,
        }),
      );
    }
    if (
      ticket.fenceEpoch === activeFence.fenceEpoch &&
      ticket.roomIncarnation !== activeFence.roomIncarnation
    ) {
      return Effect.fail(
        new SplitFenceRejectedError({
          roomId: ticket.roomId,
          reason: "incarnation_mismatch",
          detail: `Same-epoch (${ticket.fenceEpoch}) ticket incarnation "${ticket.roomIncarnation}" !== "${activeFence.roomIncarnation}"`,
        }),
      );
    }
  }
  return Effect.succeed(ticket);
}

export function decodeSplitJoinTicket(
  raw: unknown,
  roomIdForError = "<unknown>",
): Effect.Effect<SplitJoinTicketInfo, SplitFenceRejectedError> {
  return Schema.decodeUnknownEffect(SplitJoinTicketResponseSchema)(raw).pipe(
    Effect.mapError(
      () =>
        new SplitFenceRejectedError({
          roomId: roomIdForError,
          reason: "malformed_ticket",
          detail: "invalid room ticket",
        }),
    ),
  );
}

export interface SplitRoomFailoverOptions<R = never> {
  readonly roomId: string;
  readonly world: SplitWorldSessionLike;
  /** Required for the platform dialer. Custom transports own endpoint validation. */
  readonly allowedRoomOrigins?: readonly string[];
  /** Fetches the latest raw or decoded join ticket (may fail with `SplitFailoverUnavailableError` on `503 electing`). */
  readonly fetchTicket: (
    roomId: string,
  ) => Effect.Effect<unknown, SplitFailoverUnavailableError | SplitFailoverAbortedError, R>;
  /** Connects a replacement `Transport` for the validated ticket (defaults to `Platform.connectSocket`). */
  readonly createTransport?: (
    ticket: SplitJoinTicketInfo,
  ) => Effect.Effect<SplitNetTransport, SplitFailoverAbortedError, R>;
  /** Optional cap on attempts within the remaining grace period. */
  readonly maxFetchAttempts?: number;
  readonly remainingGraceMs?: () => number;
  /** Maximum time to wait for `ClientWorld` to promote the switched transport (`welcome`, default `5_000 ms`). */
  readonly promoteTimeoutMs?: number;
}

export interface SplitRoomFailoverController<R = never> {
  readonly failover: () => Effect.Effect<SplitRoomFence, SplitFailoverError, R>;
  readonly leaveRoom: (reason?: string) => void;
  readonly startNewJoinSession: () => void;
}

/**
 * Client-side V2 Split failover/reconnect controller coordinating:
 * 1. Bounded retry of `503 electing` ticket responses (`TestClock`-friendly);
 * 2. Strict `PositiveUint64StringFromBigInt` ticket decoding & `activeRoomFence` validation;
 * 3. Live `ClientWorld.switchTransport` (or `ClientWorld.reconnect` when already `"lost"`),
 *    waiting deterministically for `welcome` fence advancement;
 * 4. Explicit `leaveRoom` / `startNewJoinSession` fence reset.
 */
export function createSplitRoomFailoverController<R = never>(
  options: SplitRoomFailoverOptions<R>,
): SplitRoomFailoverController<R | Platform | Scope.Scope> {
  const attempts = roomAttempts();
  const schedule = recoverySchedule<SplitFailoverError>((error) =>
    error instanceof SplitFailoverUnavailableError ? error.retryAfterMs : 0,
  );
  const promoteTimeoutMs = Math.max(1, options.promoteTimeoutMs ?? 5_000);

  interface InFlightFailover {
    readonly done: Deferred.Deferred<SplitRoomFence, SplitFailoverError>;
    readonly aborted: Deferred.Deferred<never, SplitFailoverAbortedError>;
  }
  let inFlight: InFlightFailover | undefined;
  let accepted: SplitJoinTicketInfo | undefined;

  const invalidateSession = (reason: string) => {
    const flight = inFlight;
    if (flight !== undefined) {
      inFlight = undefined;
      const err = new SplitFailoverAbortedError({ roomId: options.roomId, reason });
      Deferred.doneUnsafe(flight.aborted, Exit.fail(err));
      Deferred.doneUnsafe(flight.done, Exit.fail(err));
    }
  };

  const awaitPromotion = (
    flight: InFlightFailover,
    ticket: SplitJoinTicketInfo,
    transport: SplitNetTransport,
    wasLost: boolean,
  ): Effect.Effect<SplitRoomFence, SplitFailoverAbortedError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const done = Deferred.makeUnsafe<SplitRoomFence, SplitFailoverAbortedError>();
        let promoted = false;

        const matchesTargetFence = (fence: SplitRoomFence | undefined): fence is SplitRoomFence =>
          fence !== undefined &&
          fence.roomId === ticket.roomId &&
          fence.fenceEpoch === ticket.fenceEpoch &&
          fence.roomIncarnation === ticket.roomIncarnation;

        const closeOnAbort = () => {
          if (!promoted) {
            try {
              transport.close("failover aborted");
            } catch {
              // Ignore close errors on already-closed transport.
            }
          }
        };

        if (inFlight !== flight) {
          closeOnAbort();
          return yield* new SplitFailoverAbortedError({
            roomId: ticket.roomId,
            reason: "join session invalidated before transport promotion",
          });
        }

        const unsubWorld = options.world.onEvent((ev) => {
          if (
            (ev.type === "start" && !options.world.predicted) ||
            ev.type === "activated" ||
            ev.type === "spectating"
          ) {
            const cur = options.world.activeRoomFence;
            if (options.world.isActiveTransport(transport) && matchesTargetFence(cur)) {
              promoted = true;
              Deferred.doneUnsafe(done, Exit.succeed(cur));
            }
          } else if (ev.type === "lost" && wasLost) {
            Deferred.doneUnsafe(
              done,
              Exit.fail(
                new SplitFailoverAbortedError({
                  roomId: ticket.roomId,
                  reason: "lost host during failover",
                  retryable: true,
                }),
              ),
            );
          }
        });

        const unsubTransport = transport.onEvent((ev) => {
          if (ev.type === "close" && !promoted) {
            Deferred.doneUnsafe(
              done,
              Exit.fail(
                new SplitFailoverAbortedError({
                  roomId: ticket.roomId,
                  reason: "replacement transport closed before promotion",
                  retryable: ev.reason !== "room protocol mismatch",
                }),
              ),
            );
          }
        });

        const cleanupListeners = () => {
          unsubTransport();
          unsubWorld();
        };

        try {
          if (wasLost) {
            options.world.reconnect(transport, { roomId: ticket.roomId, expectedRoom: ticket });
          } else {
            options.world.switchTransport(transport, {
              roomId: ticket.roomId,
              expectedRoom: ticket,
            });
          }
        } catch {
          cleanupListeners();
          closeOnAbort();
          return yield* new SplitFailoverAbortedError({
            roomId: ticket.roomId,
            reason: "replacement rejected",
          });
        }

        // In case promotion completed synchronously during switchTransport/reconnect:
        if (inFlight === flight && promoted && matchesTargetFence(options.world.activeRoomFence)) {
          promoted = true;
          cleanupListeners();
          return options.world.activeRoomFence;
        }

        const waitExit = yield* Effect.exit(
          restore(
            Effect.raceFirst(Deferred.await(done), Deferred.await(flight.aborted)).pipe(
              Effect.timeoutOption(Duration.millis(promoteTimeoutMs)),
            ),
          ),
        );
        cleanupListeners();

        if (!Exit.isSuccess(waitExit)) {
          closeOnAbort();
          return yield* Exit.failCause(waitExit.cause);
        }
        if (waitExit.value._tag === "None") {
          closeOnAbort();
          return yield* new SplitFailoverAbortedError({
            roomId: ticket.roomId,
            reason: "room activation timeout",
            retryable: true,
          });
        }
        promoted = true;
        return waitExit.value.value;
      }),
    );

  return {
    failover: () =>
      Effect.suspend(() => {
        if (inFlight !== undefined) {
          return Deferred.await(inFlight.done);
        }
        const flight: InFlightFailover = {
          done: Deferred.makeUnsafe<SplitRoomFence, SplitFailoverError>(),
          aborted: Deferred.makeUnsafe<never, SplitFailoverAbortedError>(),
        };
        inFlight = flight;

        const aborted = () =>
          new SplitFailoverAbortedError({ roomId: options.roomId, reason: "recovery expired" });
        let count = 0;
        const connect = Effect.gen(function* () {
          count++;
          const raw = yield* options.fetchTicket(options.roomId);
          const decoded = yield* decodeSplitJoinTicket(raw, options.roomId);
          const ticket = yield* validateTicketAgainstActiveFence(
            decoded,
            options.world.activeRoomFence,
            options.roomId,
          );
          if (inFlight !== flight) return yield* aborted();
          if (
            accepted &&
            accepted.fenceEpoch === ticket.fenceEpoch &&
            (accepted.ownerGen !== ticket.ownerGen ||
              accepted.ownerServerId !== ticket.ownerServerId ||
              (accepted.connectionGen !== undefined &&
                (ticket.connectionGen === undefined ||
                  ticket.connectionGen <= accepted.connectionGen)))
          )
            return yield* new SplitFenceRejectedError({
              roomId: options.roomId,
              reason: "stale_epoch",
              detail: "stale room owner or connection",
            });
          const transport = yield* options.createTransport
            ? options.createTransport(ticket)
            : connectSplitRoomTransport(ticket, {
                allowedRoomOrigins: options.allowedRoomOrigins ?? [],
              });
          const fence = yield* awaitPromotion(
            flight,
            ticket,
            transport,
            options.world.status === "lost",
          );
          if (inFlight !== flight) return yield* aborted();
          accepted = ticket;
          return fence;
        });
        const remaining = options.remainingGraceMs?.() ?? 30000;
        const run = Effect.flatMap(Effect.scope, (parent) =>
          remaining <= 0
            ? Effect.fail(aborted())
            : attempts(parent, () => connect).pipe(
                Effect.retry({
                  schedule,
                  while: (e) =>
                    inFlight === flight &&
                    count < (options.maxFetchAttempts ?? Infinity) &&
                    ((e instanceof SplitFailoverUnavailableError &&
                      [429, 503].includes(e.status)) ||
                      (e instanceof SplitFailoverAbortedError && e.retryable === true)),
                }),
                Effect.timeoutOrElse({
                  duration: remaining,
                  orElse: () => Effect.fail(aborted()),
                }),
              ),
        );
        return Effect.raceFirst(run, Deferred.await(flight.aborted)).pipe(
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (inFlight === flight) {
                inFlight = undefined;
              }
              if (Exit.isSuccess(exit)) {
                Deferred.doneUnsafe(flight.done, exit);
              } else {
                const errOpt = Exit.findErrorOption(exit);
                if (errOpt._tag === "Some") {
                  Deferred.doneUnsafe(flight.done, Exit.fail(errOpt.value));
                } else {
                  Deferred.doneUnsafe(
                    flight.done,
                    Exit.fail(
                      new SplitFailoverAbortedError({
                        roomId: options.roomId,
                        reason: "failover interrupted",
                      }),
                    ),
                  );
                }
              }
            }),
          ),
        );
      }),
    leaveRoom: (reason = "left the room") => {
      accepted = undefined;
      invalidateSession(reason);
      options.world.leaveRoom(reason);
    },
    startNewJoinSession: () => {
      accepted = undefined;
      invalidateSession("new join session started");
      options.world.resetFence();
    },
  };
}
