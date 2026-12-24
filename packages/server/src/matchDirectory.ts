import {
  Closed,
  Denied,
  roomPath,
  Unavailable,
  type JoinRequest,
  type RegionalTicket,
  type RegionStatus,
  type RoomFailure,
} from "@takten/api-client/rooms";
import { Clock, Context, Effect, Layer, Semaphore } from "effect";
import type { AuthenticatedPrincipal } from "./auth";
import { randomUUID } from "./crypto";
import { RoomLoadFailure } from "./errors";
import type { RoomManagerApi } from "./roomManager";
import { findPlayerSeat } from "./roomState";

export interface MatchDirectoryApi {
  status(): RegionStatus;
  /** The authenticated roster owns this window until persistence finishes or times out. */
  pendingUntil(player: AuthenticatedPrincipal, matchId: string): number | undefined;
  admit(
    player: AuthenticatedPrincipal,
    request: JoinRequest,
  ): Effect.Effect<RegionalTicket, RoomFailure>;
}
export class MatchDirectory extends Context.Service<MatchDirectory, MatchDirectoryApi>()(
  "@takten/server/MatchDirectory",
) {}

export interface DirectoryOptions {
  readonly region: string;
  readonly build: string;
  readonly minimumPlayers: number;
  readonly wsPrefix: string;
  readonly roomOrigin: () => string;
  readonly healthy: () => boolean;
}

/** Reservations, pending handshakes and the final roster all use the manager's seat ledger. */
export function matchDirectoryLayer(
  manager: RoomManagerApi<"replication">,
  options: DirectoryOptions,
) {
  return Layer.effect(
    MatchDirectory,
    Effect.gen(function* () {
      const { region, build, minimumPlayers } = options;
      const allocation = { region, build, compatibility: build };
      const clock = yield* Clock.Clock;
      const gate = yield* Semaphore.make(1);
      const create = () =>
        manager.createRoom({
          roomId: region + ":" + randomUUID(),
          ownerId: "bundled",
          allocation,
          start: "ready",
          minimumPlayers,
          startWhenReady: true,
        });
      // Prepare and bind the first playable room before publishing readiness.
      yield* create().pipe(
        Effect.mapError((error) =>
          error instanceof RoomLoadFailure
            ? error
            : new RoomLoadFailure({ roomId: region, stage: "build", detail: "initial room" }),
        ),
      );
      const status = (): RegionStatus => {
        if (manager.isDraining()) return { state: "draining", region };
        if (!options.healthy() || !options.roomOrigin()) return { state: "offline", region };
        if (manager.capacity(allocation) === "full") return { state: "full", region };
        return { state: "ready", region, route: region };
      };
      const unavailable = () => new Unavailable({ retryAfterMs: 1000 });
      const issue = Effect.fnUntraced(function* (
        playerId: string,
        roomId: string,
        requestId?: string,
      ): Effect.fn.Return<RegionalTicket, RoomFailure> {
        const { payload, token } = yield* manager
          .issueJoinTicket({ playerId, roomId, ...(requestId && { requestId }) })
          .pipe(Effect.mapError(() => new Closed({ roomId })));
        const {
          roomIncarnation,
          ownerServerId,
          ownerGen,
          fenceEpoch,
          connectionGen,
          matchId,
          exp,
        } = payload;
        return {
          ticket: token,
          role: payload.role,
          ...(payload.seat !== undefined && { seat: payload.seat }),
          wsUrl: options.roomOrigin() + roomPath(options.wsPrefix, roomId),
          roomId,
          roomIncarnation,
          ownerServerId,
          ownerGen,
          fenceEpoch,
          connectionGen,
          matchId,
          region,
          expiresAtMs: exp,
          acceptedProtocol: "takten.v1",
        };
      });
      // These are idempotency tombstones, not capacity. Keep them through the issuing credential's lifetime.
      const requests = new Map<string, { roomId: string; until: number }>();
      const reserve = Effect.fnUntraced(function* (
        player: AuthenticatedPrincipal,
        requestId: string,
      ) {
        const { playerId } = player;
        const now = clock.currentTimeMillisUnsafe();
        if (now >= player.expiresAtMs) return yield* new Denied({ reason: "expired" });
        if (manager.isDraining() || !options.healthy() || !options.roomOrigin())
          return yield* unavailable();
        const key = JSON.stringify([region, playerId, requestId]);
        const prior = requests.get(key);
        if (prior) {
          const frozen = manager
            .getRoom(prior.roomId)
            ?.seats.roster()
            ?.players.some((p) => p.playerId === playerId);
          return yield* issue(playerId, prior.roomId, frozen ? undefined : key);
        }
        const capacity = manager.capacity(allocation, playerId);
        if (capacity === "held") return yield* new Denied({ reason: "session" });
        if (capacity === "full") return yield* unavailable();
        if (capacity === "create") yield* create().pipe(Effect.mapError(unavailable));
        for (const [id, value] of requests)
          if (value.until <= now && !manager.getRoom(value.roomId)) requests.delete(id);
        return yield* Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            const reservation = yield* manager
              .reserveGroup({
                ...allocation,
                requestId: key,
                revision: 0,
                members: [playerId],
                retainOnDisconnect: true,
              })
              .pipe(Effect.mapError(unavailable));
            requests.set(key, {
              roomId: reservation.roomId,
              until: Math.max(player.expiresAtMs, reservation.expiresAtMs),
            });
            return yield* restore(issue(playerId, reservation.roomId, key)).pipe(
              Effect.onError(() => manager.cancelGroup(key, 0)),
            );
          }),
        );
      });
      const admit = Effect.fn("MatchDirectory.admit")(function* (
        player: AuthenticatedPrincipal,
        request: JoinRequest,
      ) {
        if (request.kind === "match") {
          if (request.build !== build) return yield* new Denied({ reason: "version" });
          return yield* gate.withPermit(reserve(player, request.requestId));
        }
        const { roomId, roomIncarnation } = request;
        if (!roomId.startsWith(region + ":")) return yield* new Denied({ reason: "region" });
        const room = manager.getRoom(roomId);
        if (!room) return yield* new Closed({ roomId });
        if (room.roomInstanceId !== roomIncarnation)
          return yield* new Denied({ reason: "version" });
        if (!room.seats.roster()?.players.some((p) => p.playerId === player.playerId))
          return yield* new Denied({ reason: "session" });
        if (!findPlayerSeat(room.state, player.playerId)) return yield* new Closed({ roomId });
        return yield* issue(player.playerId, roomId);
      });
      return MatchDirectory.of({
        status,
        admit,
        pendingUntil(player, matchId) {
          const room = manager.listRooms().find((entry) => entry.roomInstanceId === matchId);
          if (
            !room ||
            room.state.phase !== "settling" ||
            !room.seats.roster()?.players.some((p) => p.playerId === player.playerId)
          )
            return;
          const deadline = room.state.settleDeadlineMs;
          return deadline > clock.currentTimeMillisUnsafe() ? deadline : undefined;
        },
      });
    }),
  );
}
