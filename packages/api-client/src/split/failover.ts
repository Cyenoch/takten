import { Platform, type PlatformSocket, type SocketEvent } from "@takten/platform";
import { Deferred, Duration, Effect, Exit, Schema, type Scope } from "effect";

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
  ): void | "accepted" | "queued" | "dropped" | "closed";
  waitingBytes(peer: number): number | undefined;
  disconnect(peer: number, reason: string): void;
  onEvent(listener: (event: SplitNetTransportEvent) => void): () => void;
  close(reason?: string): void;
}

/** Structural match for `@takten/net`'s `ClientWorld` (`WorldClient`). */
export interface SplitWorldSessionLike {
  readonly status: "joining" | "playing" | "spectating" | "lost";
  readonly activeRoomFence: SplitRoomFence | undefined;
  switchTransport(transport: SplitNetTransport, options?: { readonly roomId?: string }): void;
  reconnect(
    transport: SplitNetTransport,
    options?: { readonly roomId?: string; readonly resetFence?: boolean },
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
  },
) {
  override get message(): string {
    return `[api-client/split/${this.roomId}] failover aborted: ${this.reason}`;
  }
}

export type SplitFailoverError =
  SplitFenceRejectedError | SplitFailoverUnavailableError | SplitFailoverAbortedError;

const HOST_PEER_ID = 0;

function copyUint8Array(data: string | Uint8Array): Uint8Array | undefined {
  if (typeof data === "string") {
    return undefined;
  }
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy;
}

/**
 * Adapts a `@takten/platform` `PlatformSocket` to `@takten/net`'s `Transport` contract.
 * Buffers outbound frames while connecting and flushes on `"open"`.
 */
export function createPlatformSocketNetTransport(
  socket: PlatformSocket,
  options?: { readonly lossy?: boolean },
): SplitNetTransport {
  const listeners = new Set<(event: SplitNetTransportEvent) => void>();
  const pendingOutbound: Array<Uint8Array> = [];
  let closed = false;
  let opened = socket.state === "open";

  const emit = (event: SplitNetTransportEvent) => {
    for (const listener of Array.from(listeners)) {
      listener(event);
    }
  };

  const unsub = socket.onEvent((ev: SocketEvent) => {
    if (closed) return;
    if (ev.type === "open") {
      // An admission callback can bind this transport during delivery of the same open event.
      if (opened) return;
      opened = true;
      emit({ type: "connect", peer: HOST_PEER_ID });
      while (pendingOutbound.length > 0 && !closed) {
        const next = pendingOutbound.shift()!;
        socket.send(next);
      }
      return;
    }
    if (ev.type === "message") {
      const bytes = copyUint8Array(ev.data);
      if (bytes !== undefined) {
        emit({ type: "message", peer: HOST_PEER_ID, bytes });
      }
      return;
    }
    if (ev.type === "close") {
      closed = true;
      pendingOutbound.length = 0;
      unsub();
      emit({
        type: "close",
        reason: ev.error?.message ?? (ev.reason || `closed (${ev.code})`),
      });
    }
  });

  return {
    ...(socket.onClientPhase && { onClientPhase: socket.onClientPhase }),
    lossy: options?.lossy ?? false,
    send(_peer, bytes, _reliable) {
      if (closed) return "closed";
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      if (!opened) {
        pendingOutbound.push(copy);
        return "queued";
      }
      socket.send(copy);
      return "accepted";
    },
    waitingBytes() {
      return socket.bufferedAmount;
    },
    disconnect(_peer, reason) {
      this.close(reason);
    },
    onEvent(listener) {
      listeners.add(listener);
      if (opened && !closed) {
        listener({ type: "connect", peer: HOST_PEER_ID });
      }
      return () => {
        listeners.delete(listener);
      };
    },
    close(reason = "closed") {
      if (closed) return;
      closed = true;
      pendingOutbound.length = 0;
      unsub();
      try {
        socket.close(1000, truncateUtf8ByCodePoint(reason, 123));
      } catch {
        // Ignore already-closed platform socket.
      }
      emit({ type: "close", reason });
      listeners.clear();
    },
  };
}

/**
 * Opens a `@takten/net`-compatible `Transport` via `@takten/platform`'s `connectSocket`
 * using `Sec-WebSocket-Protocol` (`ticket.<token>`) so tokens never leak in query strings.
 */
export function connectSplitRoomTransport(
  ticket: SplitJoinTicketInfo,
  options?: { readonly lossy?: boolean },
): Effect.Effect<SplitNetTransport, SplitFailoverAbortedError, Platform | Scope.Scope> {
  return Effect.gen(function* () {
    const platform = yield* Platform;
    const protocols =
      ticket.acceptedProtocol !== undefined
        ? [`ticket.${ticket.ticket}`, ticket.acceptedProtocol]
        : [`ticket.${ticket.ticket}`];
    const socket = yield* platform.connectSocket(ticket.wsUrl, { protocols }).pipe(
      Effect.mapError(
        (err) =>
          new SplitFailoverAbortedError({
            roomId: ticket.roomId,
            reason: `connectSocket failed: ${String(err)}`,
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
      (err) =>
        new SplitFenceRejectedError({
          roomId: roomIdForError,
          reason: "malformed_ticket",
          detail: String(err),
        }),
    ),
  );
}

export interface SplitRoomFailoverOptions<R = never> {
  readonly roomId: string;
  readonly world: SplitWorldSessionLike;
  /** Fetches the latest raw or decoded join ticket (may fail with `SplitFailoverUnavailableError` on `503 electing`). */
  readonly fetchTicket: (
    roomId: string,
  ) => Effect.Effect<unknown, SplitFailoverUnavailableError | SplitFailoverAbortedError, R>;
  /** Connects a replacement `Transport` for the validated ticket (defaults to `Platform.connectSocket`). */
  readonly createTransport?: (
    ticket: SplitJoinTicketInfo,
  ) => Effect.Effect<SplitNetTransport, SplitFailoverAbortedError, R>;
  /** Maximum ticket-fetch attempts while `503` / `electing` is returned (default `6`). */
  readonly maxFetchAttempts?: number;
  /** Fallback retry delay when `retryAfterMs <= 0` (default `500 ms`). */
  readonly defaultRetryDelayMs?: number;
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
  const maxAttempts = Math.max(1, options.maxFetchAttempts ?? 6);
  const defaultRetryDelayMs = Math.max(1, options.defaultRetryDelayMs ?? 500);
  const promoteTimeoutMs = Math.max(1, options.promoteTimeoutMs ?? 5_000);

  interface InFlightFailover {
    readonly done: Deferred.Deferred<SplitRoomFence, SplitFailoverError>;
    readonly aborted: Deferred.Deferred<never, SplitFailoverAbortedError>;
  }
  let inFlight: InFlightFailover | undefined;

  const invalidateSession = (reason: string) => {
    const flight = inFlight;
    if (flight !== undefined) {
      inFlight = undefined;
      const err = new SplitFailoverAbortedError({ roomId: options.roomId, reason });
      Deferred.doneUnsafe(flight.aborted, Exit.fail(err));
      Deferred.doneUnsafe(flight.done, Exit.fail(err));
    }
  };

  const fetchValidatedTicket = (flight: InFlightFailover) =>
    Effect.gen(function* () {
      let attempt = 0;
      while (true) {
        if (inFlight !== flight) {
          return yield* new SplitFailoverAbortedError({
            roomId: options.roomId,
            reason: "join session invalidated before ticket fetch",
          });
        }
        attempt += 1;
        const exit = yield* Effect.exit(
          Effect.raceFirst(options.fetchTicket(options.roomId), Deferred.await(flight.aborted)),
        );
        if (inFlight !== flight) {
          return yield* new SplitFailoverAbortedError({
            roomId: options.roomId,
            reason: "join session invalidated during ticket fetch",
          });
        }
        if (Exit.isSuccess(exit)) {
          const decoded = yield* decodeSplitJoinTicket(exit.value, options.roomId);
          return yield* validateTicketAgainstActiveFence(
            decoded,
            options.world.activeRoomFence,
            options.roomId,
          );
        }
        const errOpt = Exit.findErrorOption(exit);
        if (
          errOpt._tag === "Some" &&
          errOpt.value instanceof SplitFailoverUnavailableError &&
          attempt < maxAttempts
        ) {
          const waitMs =
            errOpt.value.retryAfterMs > 0 ? errOpt.value.retryAfterMs : defaultRetryDelayMs;
          yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(waitMs)),
            Deferred.await(flight.aborted),
          );
          continue;
        }
        return yield* Exit.failCause(exit.cause);
      }
    });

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
          if (!promoted && !matchesTargetFence(options.world.activeRoomFence)) {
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
          if (ev.type === "start" || ev.type === "spectating") {
            const cur = options.world.activeRoomFence;
            if (matchesTargetFence(cur)) {
              promoted = true;
              Deferred.doneUnsafe(done, Exit.succeed(cur));
            }
          } else if (ev.type === "lost" && wasLost) {
            Deferred.doneUnsafe(
              done,
              Exit.fail(
                new SplitFailoverAbortedError({
                  roomId: ticket.roomId,
                  reason: ev.reason ?? "lost host during failover",
                }),
              ),
            );
          }
        });

        const unsubTransport = transport.onEvent((ev) => {
          if (ev.type === "close" && !matchesTargetFence(options.world.activeRoomFence)) {
            Deferred.doneUnsafe(
              done,
              Exit.fail(
                new SplitFailoverAbortedError({
                  roomId: ticket.roomId,
                  reason: ev.reason || "replacement transport closed before promotion",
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
            options.world.reconnect(transport, { roomId: ticket.roomId });
          } else {
            options.world.switchTransport(transport, { roomId: ticket.roomId });
          }
        } catch (err) {
          cleanupListeners();
          closeOnAbort();
          return yield* new SplitFailoverAbortedError({
            roomId: ticket.roomId,
            reason: err instanceof Error ? err.message : String(err),
          });
        }

        // In case promotion completed synchronously during switchTransport/reconnect:
        if (inFlight === flight && matchesTargetFence(options.world.activeRoomFence)) {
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
            reason: `timed out after ${promoteTimeoutMs}ms waiting for welcome promotion`,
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

        return Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const ticket = yield* restore(fetchValidatedTicket(flight));
            if (inFlight !== flight) {
              return yield* new SplitFailoverAbortedError({
                roomId: ticket.roomId,
                reason: "join session invalidated before connecting transport",
              });
            }
            const wasLost = options.world.status === "lost";
            const connectTransport: Effect.Effect<
              SplitNetTransport,
              SplitFailoverAbortedError,
              R | Platform | Scope.Scope
            > =
              options.createTransport !== undefined
                ? options.createTransport(ticket)
                : connectSplitRoomTransport(ticket);
            const transport = yield* restore(connectTransport);
            if (inFlight !== flight) {
              try {
                transport.close("failover aborted");
              } catch {
                // Ignore already-closed transport.
              }
              return yield* new SplitFailoverAbortedError({
                roomId: ticket.roomId,
                reason: "join session invalidated after connecting transport",
              });
            }
            return yield* restore(awaitPromotion(flight, ticket, transport, wasLost));
          }),
        ).pipe(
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
      invalidateSession(reason);
      options.world.leaveRoom(reason);
    },
    startNewJoinSession: () => {
      invalidateSession("new join session started");
      options.world.resetFence();
    },
  };
}
