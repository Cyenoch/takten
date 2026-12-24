import type { PeerId } from "@takten/net";
import { Effect } from "effect";

import { InvalidRoomTransitionError, RoomCapacityError, RoomPolicyError } from "./errors";

export type RoomVisibility = "public" | "invite_only" | "private";

export interface RoomPolicy {
  readonly ownerId: string;
  readonly visibility: RoomVisibility;
  readonly allowedPlayers?: ReadonlySet<string>;
  readonly allowSpectators: boolean;
}

export type PlayerSeat =
  | {
      readonly status: "connected";
      readonly playerId: string;
      readonly seat: number;
      readonly peer: PeerId;
      readonly connectionGen: number;
    }
  | {
      readonly status: "disconnected";
      readonly playerId: string;
      readonly seat: number;
      readonly connectionGen: number;
      readonly disconnectedAtMs: number;
      readonly graceUntilMs: number;
    };

export interface SpectatorConnection {
  readonly playerId: string;
  readonly peer: PeerId;
  readonly connectionGen: number;
}

export type SettleReason =
  | "match_ended"
  | "all_left"
  | "drain_deadline"
  | "server_drain"
  | "overload"
  | "idle_timeout"
  | "simulation_error"
  | "lease_fenced"
  | "manual";

export type CloseReason = SettleReason | "settle_failed" | "settle_timeout";

interface RoomBase {
  readonly roomId: string;
  readonly createdAtMs: number;
  readonly maxPlayers: number;
  readonly firstSeat: number;
  readonly maxSpectators: number;
  readonly policy: RoomPolicy;
  readonly seats: ReadonlyMap<number, PlayerSeat>;
  readonly spectators: ReadonlyMap<string, SpectatorConnection>;
}

/** Explicit room lifecycle discriminated union — illegal phase/field combinations are unrepresentable. */
export type RoomState =
  | (RoomBase & { readonly phase: "creating" })
  | (RoomBase & { readonly phase: "waiting"; readonly emptySinceMs: number | undefined })
  | (RoomBase & {
      readonly phase: "running";
      readonly startedAtMs: number;
      readonly emptySinceMs: number | undefined;
    })
  | (RoomBase & {
      readonly phase: "draining";
      readonly startedAtMs: number;
      readonly drainDeadlineMs: number;
      readonly emptySinceMs: number | undefined;
    })
  | (RoomBase & {
      readonly phase: "settling";
      readonly settleReason: SettleReason;
      readonly settleDeadlineMs: number;
    })
  | {
      readonly phase: "closed";
      readonly roomId: string;
      readonly createdAtMs: number;
      readonly closedAtMs: number;
      readonly closeReason: CloseReason;
      readonly settleError?: string;
    };

export type RoomEvent =
  | { readonly type: "ready"; readonly nowMs: number }
  | {
      readonly type: "player_joined";
      readonly playerId: string;
      readonly peer: PeerId;
      readonly connectionGen: number;
      /** Exact authoritative seat required for this join; never falls back to another seat when set. */
      readonly requiredSeat?: number;
      readonly nowMs: number;
    }
  | {
      readonly type: "spectator_joined";
      readonly playerId: string;
      readonly peer: PeerId;
      readonly connectionGen: number;
      readonly nowMs: number;
    }
  | {
      readonly type: "peer_disconnected";
      readonly peer: PeerId;
      readonly graceMs: number;
      readonly nowMs: number;
    }
  | {
      readonly type: "seat_released";
      readonly seat: number;
      readonly nowMs: number;
    }
  | { readonly type: "start"; readonly nowMs: number }
  | {
      readonly type: "begin_drain";
      readonly drainDeadlineMs: number;
      readonly settleTimeoutMs: number;
      readonly nowMs: number;
    }
  | {
      readonly type: "begin_settle";
      readonly reason: SettleReason;
      readonly settleDeadlineMs: number;
      readonly nowMs: number;
    }
  | {
      readonly type: "finish_settle";
      readonly nowMs: number;
      readonly error?: string;
      readonly timedOut?: boolean;
    };

export type RoomAction = "join_player" | "join_spectator" | "start" | "kick";

/** Creates the initial `creating` state for a new room. */
export function createInitialRoomState(options: {
  readonly roomId: string;
  readonly createdAtMs: number;
  readonly maxPlayers: number;
  readonly firstSeat?: number;
  readonly maxSpectators: number;
  readonly policy: RoomPolicy;
}): Extract<RoomState, { readonly phase: "creating" }> {
  const firstSeat = options.firstSeat ?? 0;
  if (!Number.isInteger(firstSeat) || firstSeat < 0) {
    throw new RangeError(`[server] firstSeat must be a non-negative integer, got ${firstSeat}`);
  }
  return {
    phase: "creating",
    roomId: options.roomId,
    createdAtMs: options.createdAtMs,
    maxPlayers: options.maxPlayers,
    firstSeat,
    maxSpectators: options.maxSpectators,
    policy: options.policy,
    seats: new Map(),
    spectators: new Map(),
  };
}

/** Whether `seat` falls within `[firstSeat, firstSeat + maxPlayers)`. */
export function isValidRoomSeat(
  state: Pick<RoomBase, "firstSeat" | "maxPlayers">,
  seat: number,
): boolean {
  return (
    Number.isInteger(seat) && seat >= state.firstSeat && seat < state.firstSeat + state.maxPlayers
  );
}

/** Returns the first unoccupied seat in `[firstSeat, firstSeat + maxPlayers)`. */
export function findFirstFreeSeat(
  state: Pick<RoomBase, "firstSeat" | "maxPlayers" | "seats">,
  isExtraOccupied?: (seat: number) => boolean,
): number | undefined {
  const end = state.firstSeat + state.maxPlayers;
  for (let seat = state.firstSeat; seat < end; seat++) {
    if (!state.seats.has(seat) && !isExtraOccupied?.(seat)) {
      return seat;
    }
  }
  return undefined;
}

/** Single source of truth for whether a room's simulation should advance (`running` or `draining`). */
export function mayRoomStep(state: RoomState): boolean {
  return state.phase === "running" || state.phase === "draining";
}

/** Counts currently connected players in a room state. */
export function countConnectedPlayers(state: RoomState): number {
  if (state.phase === "closed") return 0;
  let count = 0;
  for (const seat of state.seats.values()) {
    if (seat.status === "connected") count += 1;
  }
  return count;
}

/** Finds an existing seat (connected or disconnected grace-reserved) held by `playerId`. */
export function findPlayerSeat(state: RoomState, playerId: string): PlayerSeat | undefined {
  if (state.phase === "closed") return undefined;
  for (const seat of state.seats.values()) {
    if (seat.playerId === playerId) return seat;
  }
  return undefined;
}

/** Synchronous check of room-level authorization policy against an authenticated `playerId`. */
export function checkRoomPolicySync(
  roomId: string,
  policy: RoomPolicy,
  playerId: string,
  action: RoomAction,
): RoomPolicyError | undefined {
  if (action === "start" || action === "kick") {
    if (playerId === policy.ownerId) return undefined;
    return new RoomPolicyError({
      roomId,
      playerId,
      reason: `only room owner "${policy.ownerId}" may perform "${action}"`,
    });
  }

  const isInvited = playerId === policy.ownerId || (policy.allowedPlayers?.has(playerId) ?? false);

  if (action === "join_spectator") {
    if (!policy.allowSpectators) {
      return new RoomPolicyError({
        roomId,
        playerId,
        reason: "spectators are not allowed in this room",
      });
    }
    if (policy.visibility !== "public" && !isInvited) {
      return new RoomPolicyError({
        roomId,
        playerId,
        reason: `room visibility "${policy.visibility}" does not allow uninvited spectators`,
      });
    }
    return undefined;
  }

  if (policy.visibility === "public" || isInvited) return undefined;
  return new RoomPolicyError({
    roomId,
    playerId,
    reason: `room visibility "${policy.visibility}" requires an invitation`,
  });
}

/** Checks room-level authorization policy against an authenticated `playerId`. */
export function checkRoomPolicy(
  roomId: string,
  policy: RoomPolicy,
  playerId: string,
  action: RoomAction,
): Effect.Effect<void, RoomPolicyError> {
  const err = checkRoomPolicySync(roomId, policy, playerId, action);
  return err ? Effect.fail(err) : Effect.void;
}

/**
 * Checks whether a player can currently claim or reclaim a seat (used before issuing join tickets
 * and again synchronously on WS upgrade). Full rooms reject new players while allowing the original
 * seat holder to reclaim their reserved seat during the grace window.
 */
export function canAcceptPlayerJoin(
  state: RoomState,
  playerId: string,
): Effect.Effect<
  { readonly seat: number; readonly reclaim: boolean },
  RoomCapacityError | InvalidRoomTransitionError
> {
  if (state.phase === "creating" || state.phase === "settling" || state.phase === "closed") {
    return Effect.fail(
      new InvalidRoomTransitionError({
        roomId: state.roomId,
        from: state.phase,
        event: "player_joined",
        detail: `room is in "${state.phase}" phase and cannot accept players`,
      }),
    );
  }

  const existing = findPlayerSeat(state, playerId);
  if (existing) {
    return Effect.succeed({ seat: existing.seat, reclaim: true });
  }

  if (state.phase === "draining") {
    return Effect.fail(
      new RoomCapacityError({
        roomId: state.roomId,
        reason: "room is draining and only accepts reconnecting players",
      }),
    );
  }

  const freeSeat = findFirstFreeSeat(state);
  if (freeSeat !== undefined) {
    return Effect.succeed({ seat: freeSeat, reclaim: false });
  }

  return Effect.fail(
    new RoomCapacityError({
      roomId: state.roomId,
      reason: `room is full (${state.seats.size}/${state.maxPlayers} seats occupied or grace-reserved)`,
    }),
  );
}

/** Checks whether a spectator can join the room. */
export function canAcceptSpectatorJoin(
  state: RoomState,
  playerId: string,
): Effect.Effect<void, RoomCapacityError | InvalidRoomTransitionError> {
  if (state.phase !== "waiting" && state.phase !== "running") {
    return Effect.fail(
      new InvalidRoomTransitionError({
        roomId: state.roomId,
        from: state.phase,
        event: "spectator_joined",
        detail: `room is in "${state.phase}" phase and cannot accept spectators`,
      }),
    );
  }
  if (state.spectators.has(playerId)) return Effect.void;
  if (state.spectators.size >= state.maxSpectators) {
    return Effect.fail(
      new RoomCapacityError({
        roomId: state.roomId,
        reason: `spectator capacity reached (${state.spectators.size}/${state.maxSpectators})`,
      }),
    );
  }
  return Effect.void;
}

export type RoomTransitionResult =
  | { readonly ok: true; readonly state: RoomState }
  | { readonly ok: false; readonly error: InvalidRoomTransitionError | RoomCapacityError };

function invalidSync(state: RoomState, event: RoomEvent, detail: string): RoomTransitionResult {
  return {
    ok: false,
    error: new InvalidRoomTransitionError({
      roomId: state.roomId,
      from: state.phase,
      event: event.type,
      detail,
    }),
  };
}

/** Pure, synchronous, exhaustive room lifecycle transition function. */
export function applyRoomTransition(state: RoomState, event: RoomEvent): RoomTransitionResult {
  switch (event.type) {
    case "ready": {
      if (state.phase !== "creating") {
        return invalidSync(state, event, "ready is only valid from creating");
      }
      return {
        ok: true,
        state: {
          phase: "waiting",
          roomId: state.roomId,
          createdAtMs: state.createdAtMs,
          maxPlayers: state.maxPlayers,
          firstSeat: state.firstSeat,
          maxSpectators: state.maxSpectators,
          policy: state.policy,
          seats: state.seats,
          spectators: state.spectators,
          emptySinceMs: event.nowMs,
        },
      };
    }

    case "start": {
      if (state.phase !== "waiting") {
        return invalidSync(state, event, "start is only valid from waiting");
      }
      return {
        ok: true,
        state: {
          phase: "running",
          roomId: state.roomId,
          createdAtMs: state.createdAtMs,
          startedAtMs: event.nowMs,
          maxPlayers: state.maxPlayers,
          firstSeat: state.firstSeat,
          maxSpectators: state.maxSpectators,
          policy: state.policy,
          seats: state.seats,
          spectators: state.spectators,
          emptySinceMs: countConnectedPlayers(state) === 0 ? event.nowMs : undefined,
        },
      };
    }

    case "player_joined": {
      if (state.phase !== "waiting" && state.phase !== "running" && state.phase !== "draining") {
        return invalidSync(state, event, `cannot join player while room is ${state.phase}`);
      }
      if (state.spectators.has(event.playerId)) {
        const spectators = new Map(state.spectators);
        spectators.delete(event.playerId);
        state = { ...state, spectators };
      }
      const existing = findPlayerSeat(state, event.playerId);
      if (existing) {
        if (event.connectionGen < existing.connectionGen) {
          return invalidSync(
            state,
            event,
            `stale connectionGen ${event.connectionGen} < ${existing.connectionGen}`,
          );
        }
        if (event.requiredSeat !== undefined && existing.seat !== event.requiredSeat) {
          return invalidSync(
            state,
            event,
            `requiredSeat ${event.requiredSeat} does not match existing seat ${existing.seat}`,
          );
        }
        const nextSeats = new Map(state.seats);
        nextSeats.set(existing.seat, {
          status: "connected",
          playerId: event.playerId,
          seat: existing.seat,
          peer: event.peer,
          connectionGen: event.connectionGen,
        });
        return {
          ok: true,
          state: {
            ...state,
            seats: nextSeats,
            emptySinceMs: undefined,
          },
        };
      }

      if (state.phase === "draining") {
        return {
          ok: false,
          error: new RoomCapacityError({
            roomId: state.roomId,
            reason: "room is draining and rejects new players",
          }),
        };
      }

      let targetSeat: number | undefined;
      if (event.requiredSeat !== undefined) {
        if (!isValidRoomSeat(state, event.requiredSeat)) {
          return invalidSync(state, event, `requiredSeat ${event.requiredSeat} is out of range`);
        }
        if (state.seats.has(event.requiredSeat)) {
          return {
            ok: false,
            error: new RoomCapacityError({
              roomId: state.roomId,
              reason: `seat ${event.requiredSeat} is already held by another player`,
            }),
          };
        }
        targetSeat = event.requiredSeat;
      } else {
        targetSeat = findFirstFreeSeat(state);
      }

      if (targetSeat === undefined) {
        return {
          ok: false,
          error: new RoomCapacityError({
            roomId: state.roomId,
            reason: `room is full (${state.seats.size}/${state.maxPlayers})`,
          }),
        };
      }

      const nextSeats = new Map(state.seats);
      nextSeats.set(targetSeat, {
        status: "connected",
        playerId: event.playerId,
        seat: targetSeat,
        peer: event.peer,
        connectionGen: event.connectionGen,
      });
      return {
        ok: true,
        state: {
          ...state,
          seats: nextSeats,
          emptySinceMs: undefined,
        },
      };
    }

    case "spectator_joined": {
      if (state.phase !== "waiting" && state.phase !== "running") {
        return invalidSync(state, event, `cannot join spectator while room is ${state.phase}`);
      }
      const existing = state.spectators.get(event.playerId);
      if (!existing && state.spectators.size >= state.maxSpectators) {
        return {
          ok: false,
          error: new RoomCapacityError({
            roomId: state.roomId,
            reason: `spectator capacity reached (${state.spectators.size}/${state.maxSpectators})`,
          }),
        };
      }
      if (existing && event.connectionGen < existing.connectionGen) {
        return invalidSync(
          state,
          event,
          `stale spectator connectionGen ${event.connectionGen} < ${existing.connectionGen}`,
        );
      }
      const prior = findPlayerSeat(state, event.playerId);
      if (prior) {
        const released = applyRoomTransition(state, {
          type: "seat_released",
          seat: prior.seat,
          nowMs: event.nowMs,
        });
        if (!released.ok) return released;
        return applyRoomTransition(released.state, event);
      }
      const nextSpectators = new Map(state.spectators);
      nextSpectators.set(event.playerId, {
        playerId: event.playerId,
        peer: event.peer,
        connectionGen: event.connectionGen,
      });
      return {
        ok: true,
        state: {
          ...state,
          spectators: nextSpectators,
        },
      };
    }

    case "peer_disconnected": {
      if (state.phase === "closed") return { ok: true, state };
      if (state.phase === "creating" || state.phase === "settling") {
        const nextSeats = new Map(state.seats);
        for (const [seatNum, entry] of state.seats) {
          if (entry.status === "connected" && entry.peer === event.peer) {
            nextSeats.set(seatNum, {
              status: "disconnected",
              playerId: entry.playerId,
              seat: entry.seat,
              connectionGen: entry.connectionGen,
              disconnectedAtMs: event.nowMs,
              graceUntilMs: event.nowMs + event.graceMs,
            });
          }
        }
        const nextSpectators = new Map(state.spectators);
        for (const [pid, spec] of state.spectators) {
          if (spec.peer === event.peer) nextSpectators.delete(pid);
        }
        return { ok: true, state: { ...state, seats: nextSeats, spectators: nextSpectators } };
      }

      let changed = false;
      const nextSeats = new Map(state.seats);
      for (const [seatNum, entry] of state.seats) {
        if (entry.status === "connected" && entry.peer === event.peer) {
          changed = true;
          nextSeats.set(seatNum, {
            status: "disconnected",
            playerId: entry.playerId,
            seat: entry.seat,
            connectionGen: entry.connectionGen,
            disconnectedAtMs: event.nowMs,
            graceUntilMs: event.nowMs + event.graceMs,
          });
        }
      }
      const nextSpectators = new Map(state.spectators);
      for (const [pid, spec] of state.spectators) {
        if (spec.peer === event.peer) {
          changed = true;
          nextSpectators.delete(pid);
        }
      }
      if (!changed) return { ok: true, state };

      let connected = 0;
      for (const s of nextSeats.values()) {
        if (s.status === "connected") connected += 1;
      }
      return {
        ok: true,
        state: {
          ...state,
          seats: nextSeats,
          spectators: nextSpectators,
          emptySinceMs: connected === 0 ? (state.emptySinceMs ?? event.nowMs) : undefined,
        },
      };
    }

    case "seat_released": {
      if (state.phase === "closed") return { ok: true, state };
      const seat = state.seats.get(event.seat);
      if (!seat) return { ok: true, state };
      const nextSeats = new Map(state.seats);
      nextSeats.delete(event.seat);
      if (state.phase === "creating" || state.phase === "settling") {
        return { ok: true, state: { ...state, seats: nextSeats } };
      }
      let connected = 0;
      for (const s of nextSeats.values()) {
        if (s.status === "connected") connected += 1;
      }
      return {
        ok: true,
        state: {
          ...state,
          seats: nextSeats,
          emptySinceMs: connected === 0 ? (state.emptySinceMs ?? event.nowMs) : undefined,
        },
      };
    }

    case "begin_drain": {
      switch (state.phase) {
        case "waiting":
        case "creating":
          return {
            ok: true,
            state: {
              phase: "settling",
              roomId: state.roomId,
              createdAtMs: state.createdAtMs,
              maxPlayers: state.maxPlayers,
              firstSeat: state.firstSeat,
              maxSpectators: state.maxSpectators,
              policy: state.policy,
              seats: state.seats,
              spectators: state.spectators,
              settleReason: "server_drain",
              settleDeadlineMs: event.nowMs + event.settleTimeoutMs,
            },
          };
        case "running":
          return {
            ok: true,
            state: {
              phase: "draining",
              roomId: state.roomId,
              createdAtMs: state.createdAtMs,
              startedAtMs: state.startedAtMs,
              maxPlayers: state.maxPlayers,
              firstSeat: state.firstSeat,
              maxSpectators: state.maxSpectators,
              policy: state.policy,
              seats: state.seats,
              spectators: state.spectators,
              drainDeadlineMs: event.drainDeadlineMs,
              emptySinceMs: state.emptySinceMs,
            },
          };
        case "draining":
        case "settling":
        case "closed":
          return invalidSync(state, event, `room is already ${state.phase}`);
      }
    }

    case "begin_settle": {
      if (state.phase === "settling" || state.phase === "closed") {
        return invalidSync(state, event, `cannot begin_settle from ${state.phase}`);
      }
      return {
        ok: true,
        state: {
          phase: "settling",
          roomId: state.roomId,
          createdAtMs: state.createdAtMs,
          maxPlayers: state.maxPlayers,
          firstSeat: state.firstSeat,
          maxSpectators: state.maxSpectators,
          policy: state.policy,
          seats: state.seats,
          spectators: state.spectators,
          settleReason: event.reason,
          settleDeadlineMs: event.settleDeadlineMs,
        },
      };
    }

    case "finish_settle": {
      if (state.phase !== "settling") {
        return invalidSync(state, event, "finish_settle is only valid from settling");
      }
      const closeReason: CloseReason = event.timedOut
        ? "settle_timeout"
        : event.error !== undefined
          ? "settle_failed"
          : state.settleReason;
      return {
        ok: true,
        state: {
          phase: "closed",
          roomId: state.roomId,
          createdAtMs: state.createdAtMs,
          closedAtMs: event.nowMs,
          closeReason,
          ...(event.error !== undefined && { settleError: event.error }),
        },
      };
    }
  }
}

/** Pure Effect wrapper around `applyRoomTransition`. */
export function transitionRoom(
  state: RoomState,
  event: RoomEvent,
): Effect.Effect<RoomState, InvalidRoomTransitionError | RoomCapacityError> {
  const result = applyRoomTransition(state, event);
  return result.ok ? Effect.succeed(result.state) : Effect.fail(result.error);
}
