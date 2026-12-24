import { createAccessTokenAuthority } from "@takten/server/auth";
import type { RoomManagerApi, ManagedRoomHandle } from "@takten/server";
import { Clock, Effect, Latch, Schema, Semaphore } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { LobbyCommand, Revision } from "../royale/lobby";
import { entrants } from "../royale/match";
import { world } from "../online";
import { lobby } from "./lobby";

const json = HttpServerResponse.jsonUnsafe;
const conflict = (reason: string) => json({ reason }, { status: 409 });
const Claim = Schema.Struct({ requestId: Schema.String });

export function admission(paired: boolean, clock: Clock.Clock, fingerprint = world.fingerprint) {
  const parties = lobby();
  const allocation = {
    build: import.meta.env.BUILD_ID ?? "dev",
    region: "cn",
    compatibility: fingerprint,
  };
  const changed = Latch.makeUnsafe();
  const mutex = Semaphore.makeUnsafe(1);
  const ready = new Set<number>();
  const auth = createAccessTokenAuthority({
    signingKeys: [{ kid: "guest", secret: crypto.randomUUID() }],
    defaultTtlMs: 3600000,
  });
  function bind(
    rooms: RoomManagerApi<"replication">,
    room: ManagedRoomHandle<"replication">,
    url: () => string,
  ) {
    const { roomId } = room;
    const owners = new Map<number, string>();
    const off = room.seats.onControlChange((event) => {
      if (room.seats.roster()) return;
      ready.delete(event.kind === "released" ? event.seat : event.player.seat);
      if (event.kind === "released") {
        const owner = owners.get(event.seat);
        owners.delete(event.seat);
        if (owner) parties.reject(owner, "Party disconnected");
      } else if (event.kind === "lost") {
        parties.reject(event.player.playerId, "Party disconnected");
      } else owners.set(event.player.seat, event.player.playerId);
      changed.openUnsafe();
    });
    const start = Effect.gen(function* () {
      while (room.state.phase === "waiting") {
        changed.closeUnsafe();
        const deadline = parties.deadline();
        if (!deadline) {
          yield* changed.await;
          continue;
        }
        const remaining = deadline - clock.currentTimeMillisUnsafe();
        if (remaining > 0 && ready.size < entrants) {
          yield* Effect.raceFirst(changed.await, Effect.sleep(remaining));
          continue;
        }
        yield* mutex.withPermits(1)(
          Effect.gen(function* () {
            if (
              parties.deadline() !== deadline ||
              (clock.currentTimeMillisUnsafe() < deadline && ready.size < entrants)
            )
              return;
            yield* rooms.startRoom(roomId, "server").pipe(
              Effect.catchTag("RoomCapacityError", () =>
                Effect.gen(function* () {
                  for (const request of parties.queue().slice()) {
                    parties.reject(request.members[0]!, "Not enough ready players");
                    yield* rooms.cancelGroup(request.requestId, request.revision);
                  }
                }),
              ),
            );
          }),
        );
      }
    }).pipe(Effect.ensuring(Effect.sync(off)));
    const apiLayer = HttpRouter.use((router) =>
      Effect.gen(function* () {
        yield* router.add(
          "POST",
          "/api/session",
          Effect.gen(function* () {
            const revision = yield* HttpServerRequest.schemaBodyJson(Revision);
            if (
              revision.build !== allocation.build ||
              revision.region !== allocation.region ||
              revision.fingerprint !== allocation.compatibility
            )
              return conflict("Incompatible build or region");
            const playerId = crypto.randomUUID();
            const sessionId = crypto.randomUUID();
            const session = auth.signAccessToken({
              playerId,
              sessionId,
              provider: "guest",
              sessionEpoch: 1n,
              issuedAtMs: clock.currentTimeMillisUnsafe(),
            });
            parties.add(playerId);
            return json({ playerId, token: session.token });
          }).pipe(
            Effect.catch(() => Effect.succeed(json({ reason: "Invalid build" }, { status: 400 }))),
          ),
        );
        for (const path of ["lobby", "matches", "rooms/relay/resume"]) {
          yield* router.add(
            "POST",
            `/api/${path}`,
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const bearer = request.headers.authorization;
              const principal = auth.verifyAccessToken(
                bearer?.startsWith("Bearer ") ? bearer.slice(7) : undefined,
                clock.currentTimeMillisUnsafe(),
              );
              if (!principal.ok) return json({ reason: "Session expired" }, { status: 401 });
              const { playerId } = principal.principal;
              const command =
                path === "lobby"
                  ? yield* HttpServerRequest.schemaBodyJson(LobbyCommand)
                  : undefined;
              const claim =
                path === "matches" ? yield* HttpServerRequest.schemaBodyJson(Claim) : undefined;
              return yield* mutex.withPermits(1)(
                Effect.gen(function* () {
                  const now = clock.currentTimeMillisUnsafe();
                  const prior = parties.request(playerId);
                  if (command) {
                    if (room.state.phase !== "waiting") return conflict("Roster locked");
                    const reason = parties.change(playerId, command, now);
                    if (reason) return conflict(reason);
                    const next = parties.request(playerId);
                    if (prior !== next) {
                      if (prior) yield* rooms.cancelGroup(prior.requestId, prior.revision);
                      if (next)
                        yield* rooms
                          .reserveGroup({ ...allocation, ...next })
                          .pipe(
                            Effect.tapError(() =>
                              Effect.sync(() => parties.reject(playerId, "Room unavailable")),
                            ),
                          );
                      changed.openUnsafe();
                    }
                    return json(parties.view(playerId, now));
                  }
                  if (claim) {
                    if (
                      !prior ||
                      prior.requestId !== claim.requestId ||
                      room.state.phase !== "waiting" ||
                      now >= parties.deadline()
                    )
                      return conflict("Assignment expired");
                  } else if (!room.seats.roster()?.players.some((p) => p.playerId === playerId))
                    return conflict("No frozen seat");
                  const issued = yield* rooms
                    .issueJoinTicket({
                      roomId,
                      playerId,
                      requestId: claim?.requestId,
                    })
                    .pipe(
                      Effect.tapErrorTag("RoomCapacityError", () =>
                        Effect.sync(() => {
                          // Before Hello, an expired reservation may have no committed seat to release.
                          if (claim && room.state.phase === "waiting") {
                            parties.reject(playerId, "Reservation expired");
                            changed.openUnsafe();
                          }
                        }),
                      ),
                    );
                  const {
                    roomIncarnation,
                    ownerServerId,
                    ownerGen,
                    fenceEpoch,
                    connectionGen,
                    matchId,
                    seat,
                    role,
                    exp,
                  } = issued.payload;
                  return json({
                    roomId,
                    ticket: issued.token,
                    wsUrl: url(),
                    roomIncarnation,
                    ownerServerId,
                    ownerGen: String(ownerGen),
                    fenceEpoch: String(fenceEpoch),
                    connectionGen,
                    matchId,
                    seat,
                    role,
                    region: allocation.region,
                    expiresAtMs: exp,
                    acceptedProtocol: "takten.v1",
                  });
                }).pipe(Effect.uninterruptible),
              );
            }).pipe(Effect.catch((error) => Effect.succeed(conflict(error._tag)))),
          );
        }
      }),
    );
    return { apiLayer, start };
  }
  return {
    allocation,
    minimumPlayers: paired ? 2 : 1,
    parties: parties.queue,
    bind,
    ready(seat: number) {
      ready.add(seat);
      changed.openUnsafe();
    },
  };
}
