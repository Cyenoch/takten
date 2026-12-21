import { buildApp, startLoop, type App, type AppBuilder } from "@takten/core";
import { logger } from "@takten/log";
import {
  hostGame,
  hostWorld,
  NetSessionError,
  type HostOptions,
  type HostSession,
  type PeerAuth,
  type PeerId,
  type WorldHost,
  type WorldHostOptions,
} from "@takten/net";
import type { Platform } from "@takten/platform";
import {
  Headless,
  headlessPlatform,
  type HeadlessOptions,
  type HeadlessPlatform,
} from "@takten/platform/headless";
import { Workers, type WorkersPlatform } from "@takten/platform/workers";
import { Context, Effect, Layer, Redacted, Scope } from "effect";
import { HttpEffect, HttpServerResponse } from "effect/http";

import { randomBytes, randomUUID } from "../crypto";
import {
  applyRoomTransition,
  countConnectedPlayers,
  createInitialRoomState,
  findPlayerSeat,
  mayRoomStep,
  type RoomPolicy,
  type RoomState,
} from "../roomState";
import { extractTicketFromUpgrade, verifyRoomTicket } from "../tickets";
import {
  ServerWsTransport,
  WS_CLOSE_GOING_AWAY,
  WS_CLOSE_POLICY_VIOLATION,
  type ServerSocketLike,
  type WsRateLimitOptions,
} from "../wsTransport";
import type {
  CfDurableObject,
  CfDurableObjectState,
  CfWebSocket,
  CfWebSocketPair,
  CfWorkerEnv,
} from "./types";
import { matchRoomRoutePath } from "./workerHandler";

const log = logger("server");

export const DEFAULT_DO_STEP_RATE = 30;
export const DEFAULT_DO_MAX_PLAYERS = 4;
export const DEFAULT_DO_MAX_SPECTATORS = 4;
export const DEFAULT_DO_GRACE_PERIOD_MS = 30_000;
export const DEFAULT_DO_MAX_OUTBOUND_BYTES = 256 * 1024;

export type RoomDurableObjectPlatform = HeadlessPlatform | WorkersPlatform;

export interface RoomDurableObjectBuildContext {
  readonly roomId: string;
  readonly seed: number;
  readonly stepRate: number;
  readonly maxPlayers: number;
  readonly platform: RoomDurableObjectPlatform;
}

export interface RoomDurableObjectAttachment {
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly playerId: string;
  readonly role: "player" | "spectator";
  readonly seat?: number;
  readonly connectionGen: number;
  readonly peerId?: PeerId;
}

export interface RoomDurableObjectOptions<Env = CfWorkerEnv> {
  /** Constructs the deterministic headless Takten `AppBuilder` for this room. */
  readonly buildApp: (context: RoomDurableObjectBuildContext) => AppBuilder<any, any, any>;
  /** HMAC-SHA256 signing secret (literal, `Redacted`, or resolved from `env`) for upgrade ticket auth. */
  readonly ticketSecret:
    string | Redacted.Redacted<string> | ((env: Env) => string | Redacted.Redacted<string>);
  /** Fixed simulation step period in milliseconds (alternative to `stepRate`; default `1000 / 30`). */
  readonly stepMs?: number;
  /** Simulation steps per second (default `30`). */
  readonly stepRate?: number;
  /** Maximum player seats per room (default `4`). */
  readonly maxPlayers?: number;
  /** Maximum spectator slots per room (default `4`). */
  readonly maxSpectators?: number;
  /** Disconnected seat grace reservation window in ms (default `30_000`). */
  readonly gracePeriodMs?: number;
  /** Inbound rate-limit burst / queue cap per peer (applied to `ServerWsTransport`). */
  readonly maxInboundQueue?: number;
  /** Per-connection bounded outbound bytes budget before closing slow peers (default `256 KiB`). */
  readonly maxOutboundBytes?: number;
  /** Optional `ServerWsTransport` rate-limit overrides. */
  readonly rateLimit?: WsRateLimitOptions;
  /** Authoritative host mode (`"rollback"` default, or `"replication"`). */
  readonly mode?: "rollback" | "replication";
  /** Optional `hostGame` session overrides for `"rollback"` mode. */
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
  /** Optional `hostWorld` session overrides for `"replication"` mode. */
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
  /** Options forwarded to `headlessPlatform(...)` (including precompiled `wasmModules` / `loadWasm`). */
  readonly platformOptions?: HeadlessOptions;
  /**
   * Optional custom platform layer (e.g. `workersPlatform({ wasmModules })` or `headlessPlatform(...)`).
   * Defaults to `headlessPlatform(options.platformOptions)`.
   */
  readonly platformLayer?: Layer.Layer<Platform | Headless> | Layer.Layer<Platform | Workers>;
  /** Room URL prefix used to extract `:roomId` (default `"/rooms"`). */
  readonly wsPrefix?: string;
  /** Custom room ID extractor (defaults to pathname `:roomId` or `state.id.name ?? state.id.toString()`). */
  readonly roomIdFromRequest?: (request: Request, state: CfDurableObjectState) => string;
  /** Deterministic simulation seed (number or factory per `roomId`; defaults to random non-zero uint32). */
  readonly seed?: number | ((roomId: string) => number);
  /** Automatically transition `waiting -> running` once `minPlayersToStart` connect (default `true`). */
  readonly autoStart?: boolean;
  /** Connected player threshold to start stepping automatically (default `1`). */
  readonly minPlayersToStart?: number;
  /**
   * Delay in ms after all sockets disconnect before releasing the room `App` `Scope` (default `0`: immediate release).
   * The active step timer always stops immediately on the last disconnect.
   */
  readonly idleReleaseMs?: number;
  /** Whether to start the `setInterval` step timer automatically on active matches (default `true`). */
  readonly enableIntervalTimer?: boolean;
  /** Optional wall clock in milliseconds (default `Date.now`). */
  readonly now?: () => number;
  /** Optional WebSocketPair factory override for unit tests outside `workerd`. */
  readonly webSocketPairFactory?: () => readonly [CfWebSocket, CfWebSocket];
  /** Optional 101 upgrade Response constructor override for unit tests outside `workerd`. */
  readonly createUpgradeResponse?: (clientSocket: CfWebSocket, headers: Headers) => Response;
  /** Lifecycle hook called when a room `App` is initialized. */
  readonly onRoomCreated?: (info: { readonly roomId: string; readonly app: App }) => void;
  /** Lifecycle hook called when a room `App` `Scope` has been released. */
  readonly onRoomReleased?: (info: { readonly roomId: string; readonly reason: string }) => void;
}

export interface RoomDurableObjectInstance extends CfDurableObject {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly webSocketMessage: (ws: CfWebSocket, message: string | ArrayBuffer) => void;
  readonly webSocketClose: (
    ws: CfWebSocket,
    code: number,
    reason: string,
    wasClean: boolean,
  ) => Promise<void>;
  readonly webSocketError: (ws: CfWebSocket, error: unknown) => Promise<void>;
  readonly alarm: () => Promise<void>;
  readonly getState: () => RoomState | undefined;
  readonly getApp: () => App | undefined;
  readonly getTransport: () => ServerWsTransport | undefined;
  readonly isActive: () => boolean;
  readonly isTimerRunning: () => boolean;
  readonly connectedSocketCount: () => number;
  /** Advances one deterministic fixed simulation step when the room is running/draining. */
  readonly stepOnce: () => boolean;
  /** Advances up to `count` deterministic fixed simulation steps, returning steps executed. */
  readonly advanceSteps: (count: number) => number;
  /** Stops the step timer and closes the room's Effect `Scope` cleanly. */
  readonly closeRoom: (reason?: string) => Promise<void>;
}

export interface RoomDurableObjectConstructor<Env = CfWorkerEnv> {
  new (state: CfDurableObjectState, env: Env): RoomDurableObjectInstance;
}

interface CfSocketAdapter extends ServerSocketLike {
  readonly raw: CfWebSocket;
  readonly resetStepOutbound: () => void;
  readonly isClosed: () => boolean;
}

interface ActiveDoRoom {
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly seed: number;
  readonly app: App;
  readonly platform: RoomDurableObjectPlatform;
  readonly transport: ServerWsTransport;
  readonly host: HostSession | WorldHost;
  readonly dispose: () => Promise<void>;
  readonly adaptersByWs: Map<CfWebSocket, CfSocketAdapter>;
  readonly wsByPlayerId: Map<string, CfWebSocket>;
  readonly lastConnectionGenByPlayer: Map<string, number>;
  state: RoomState;
  lastKnownNowMs: number;
}

class DoRoomBootHolder extends Context.Service<
  DoRoomBootHolder,
  {
    readonly app: App;
    readonly platform: RoomDurableObjectPlatform;
    readonly transport: ServerWsTransport;
    readonly host: HostSession | WorldHost;
  }
>()("@takten/server/cloudflare/DoRoomBootHolder") {}

const NO_STORE_JSON_HEADERS: Readonly<Record<string, string>> = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
};

function jsonError(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: NO_STORE_JSON_HEADERS,
  });
}

function createDefaultWebSocketPair(): readonly [CfWebSocket, CfWebSocket] {
  const Ctor = (globalThis as { readonly WebSocketPair?: new () => CfWebSocketPair }).WebSocketPair;
  if (typeof Ctor !== "function") {
    throw new Error(
      "[server/cloudflare] global WebSocketPair is unavailable; run on Cloudflare workerd or provide webSocketPairFactory in tests",
    );
  }
  const pair = new Ctor();
  return [pair[0], pair[1]];
}

function createDefaultUpgradeResponse(clientSocket: CfWebSocket, headers: Headers): Response {
  return new Response(null, {
    status: 101,
    headers,
    webSocket: clientSocket,
  } as ResponseInit);
}

function randomNonZeroUint32(): number {
  const bytes = randomBytes(4);
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false) || 1;
}

function createCfSocketAdapter(
  ws: CfWebSocket,
  maxOutboundBytes: number,
  onBackpressureExceeded: () => void,
): CfSocketAdapter {
  let outboundBytes = 0;
  let closed = false;

  const closeOnce = (code?: number, reason?: string) => {
    if (closed) return;
    closed = true;
    try {
      ws.close(code, reason);
    } catch {
      // Ignore already-closed WebSocket
    }
  };

  return {
    raw: ws,
    isClosed: () => closed,
    resetStepOutbound() {
      outboundBytes = 0;
    },
    sendBinary(data) {
      if (closed) return 0;
      const byteLength = data.byteLength;
      if (outboundBytes + byteLength > maxOutboundBytes) {
        closeOnce(WS_CLOSE_POLICY_VIOLATION, "outbound backpressure limit exceeded");
        onBackpressureExceeded();
        return -1;
      }
      outboundBytes += byteLength;
      ws.send(data);
      return byteLength;
    },
    getBufferedAmount() {
      return outboundBytes;
    },
    close(code, reason) {
      closeOnce(code, reason);
    },
  };
}

/**
 * Creates a Cloudflare Durable Object class hosting one deterministic headless Takten room
 * per Durable Object instance (`idFromName(roomId)`):
 *
 * - Authenticates signed room tickets via Web Crypto HMAC-SHA256 BEFORE accepting the WebSocket
 *   or lazily booting the room `App`;
 * - Bridges Cloudflare `WebSocketPair` & WebSocket Hibernation (`acceptWebSocket`,
 *   `serializeAttachment`/`deserializeAttachment`, `webSocketMessage`, `webSocketClose`,
 *   `webSocketError`) to `@takten/server`'s `ServerWsTransport` (`ServerSocketLike`) with
 *   explicit per-peer bounded outbound byte tracking;
 * - Steps the deterministic `App` at the fixed step rate while seats are connected;
 * - Recovers the exact authorized seat on reconnect without duplicating seats;
 * - Stops the step timer and closes the room's Effect `Scope` cleanly when all seats disconnect.
 */
export function createRoomDurableObject<Env = CfWorkerEnv>(
  options: RoomDurableObjectOptions<Env>,
): RoomDurableObjectConstructor<Env> {
  const stepMs =
    options.stepMs !== undefined
      ? options.stepMs
      : 1000 / (options.stepRate ?? DEFAULT_DO_STEP_RATE);
  const stepRate = options.stepRate ?? 1000 / stepMs;
  const maxPlayers = options.maxPlayers ?? DEFAULT_DO_MAX_PLAYERS;
  const maxSpectators = options.maxSpectators ?? DEFAULT_DO_MAX_SPECTATORS;
  const gracePeriodMs = options.gracePeriodMs ?? DEFAULT_DO_GRACE_PERIOD_MS;
  const maxOutboundBytes = options.maxOutboundBytes ?? DEFAULT_DO_MAX_OUTBOUND_BYTES;
  const wsPrefix = options.wsPrefix ?? "/rooms";
  const autoStart = options.autoStart ?? true;
  const minPlayersToStart = options.minPlayersToStart ?? 1;
  const idleReleaseMs = options.idleReleaseMs ?? 0;
  const enableIntervalTimer = options.enableIntervalTimer ?? true;
  const now = options.now ?? Date.now;
  const webSocketPairFactory = options.webSocketPairFactory ?? createDefaultWebSocketPair;
  const createUpgradeResponse = options.createUpgradeResponse ?? createDefaultUpgradeResponse;
  const mode = options.mode ?? "rollback";
  const firstSeat = mode === "replication" ? 1 : 0;

  return class TaktenRoomDurableObject implements RoomDurableObjectInstance {
    private readonly state: CfDurableObjectState;
    private readonly env: Env;
    private activeRoom: ActiveDoRoom | undefined;
    private bootPromise: Promise<ActiveDoRoom> | undefined;
    private stepTimer: ReturnType<typeof setInterval> | undefined;
    private idleReleaseTimer: ReturnType<typeof setTimeout> | undefined;
    /** Tracks consumed ticket `jti` -> expiration ms for single-use replay prevention. */
    private readonly consumedTickets = new Map<string, number>();

    constructor(state: CfDurableObjectState, env: Env) {
      this.state = state;
      this.env = env;
    }

    private resolveTicketSecret(): string | Redacted.Redacted<string> {
      return typeof options.ticketSecret === "function"
        ? options.ticketSecret(this.env)
        : options.ticketSecret;
    }

    private resolveRoomId(request: Request): string {
      if (options.roomIdFromRequest) {
        return options.roomIdFromRequest(request, this.state);
      }
      try {
        const pathname = new URL(request.url).pathname;
        const matched = matchRoomRoutePath(pathname, wsPrefix);
        if (matched !== undefined) return matched;
      } catch {
        // Fallback to DurableObjectId name/string
      }
      return this.state.id.name ?? this.state.id.toString();
    }

    private pruneConsumedTickets(nowMs: number): void {
      for (const [jti, exp] of this.consumedTickets) {
        if (exp <= nowMs) this.consumedTickets.delete(jti);
      }
    }

    private stopStepTimer(): void {
      if (this.stepTimer !== undefined) {
        clearInterval(this.stepTimer);
        this.stepTimer = undefined;
      }
    }

    private clearIdleReleaseTimer(): void {
      if (this.idleReleaseTimer !== undefined) {
        clearTimeout(this.idleReleaseTimer);
        this.idleReleaseTimer = undefined;
      }
    }

    private ensureStepTimer(): void {
      if (!enableIntervalTimer || this.stepTimer !== undefined) return;
      if (!this.activeRoom || !mayRoomStep(this.activeRoom.state)) return;
      this.stepTimer = setInterval(() => {
        this.stepOnce();
      }, stepMs);
      (this.stepTimer as { unref?: () => void }).unref?.();
    }

    private async bootRoom(roomId: string, ownerId: string): Promise<ActiveDoRoom> {
      if (this.activeRoom !== undefined) {
        return this.activeRoom;
      }
      if (this.bootPromise !== undefined) {
        return await this.bootPromise;
      }

      const promise = (async (): Promise<ActiveDoRoom> => {
        const nowMs = now();
        const seed =
          typeof options.seed === "function"
            ? options.seed(roomId)
            : (options.seed ?? randomNonZeroUint32());
        const roomInstanceId = randomUUID();
        const policy: RoomPolicy = {
          ownerId,
          visibility: "public",
          allowSpectators: maxSpectators > 0,
        };
        const initialState = createInitialRoomState({
          roomId,
          createdAtMs: nowMs,
          maxPlayers,
          firstSeat,
          maxSpectators,
          policy,
        });

        const transport = new ServerWsTransport(roomId, {
          ...options.rateLimit,
          ...(options.maxInboundQueue !== undefined && { burst: options.maxInboundQueue }),
          now,
        });

        const roomRef: { current?: ActiveDoRoom } = {};
        let booted:
          | {
              readonly app: App;
              readonly platform: RoomDurableObjectPlatform;
              readonly transport: ServerWsTransport;
              readonly host: HostSession | WorldHost;
            }
          | undefined;

        const roomLayer = Layer.effect(
          DoRoomBootHolder,
          Effect.gen(function* () {
            const roomScope = yield* Scope.Scope;
            const selectedPlatformLayer: Layer.Layer<Platform> =
              options.platformLayer ?? headlessPlatform(options.platformOptions);
            const platformCtx = yield* Layer.buildWithScope(selectedPlatformLayer, roomScope);
            const platform: RoomDurableObjectPlatform | undefined =
              Context.getOrUndefined(platformCtx, Headless) ??
              Context.getOrUndefined(platformCtx, Workers);
            if (!platform) {
              return yield* Effect.die(
                new Error(
                  "[server/cloudflare] platformLayer must provide Headless or Workers platform",
                ),
              );
            }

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

            const host: HostSession | WorldHost =
              mode === "replication"
                ? yield* Effect.acquireRelease(
                    Effect.try({
                      try: () =>
                        hostWorld(app, {
                          ...options.worldOptions,
                          transport,
                          clock: platform.clock,
                          maxPlayers: maxPlayers + 1,
                          maxSpectators,
                          resolvePeerAuth: (peer) => transport.resolvePeerAuth(peer),
                          fenceEpoch: 1n,
                          roomIncarnation: roomInstanceId,
                          gracePeriodMs,
                        }),
                      catch: (cause) =>
                        new NetSessionError({
                          operation: "host",
                          detail: cause instanceof Error ? cause.message : String(cause),
                        }),
                    }),
                    (session) => Effect.sync(() => session.close("durable object room closed")),
                  ).pipe(Scope.provide(roomScope))
                : yield* hostGame(app, {
                    ...options.hostOptions,
                    transport,
                    clock: platform.clock,
                    plays: false,
                    minPlayers: 0,
                    maxSpectators,
                    resolvePeerAuth: (peer) => transport.resolvePeerAuth(peer),
                    canStart: () => (roomRef.current ? mayRoomStep(roomRef.current.state) : false),
                  }).pipe(Scope.provide(roomScope));

            const stopLoop = startLoop(app, platform.clock);
            yield* Scope.addFinalizer(
              roomScope,
              Effect.sync(() => {
                stopLoop();
                transport.close("durable object room scope closed");
              }),
            );

            return { app, platform, transport, host };
          }),
        );

        const lifecycle = HttpEffect.toWebHandlerLayerWith(roomLayer, {
          toHandler: (ctx) => {
            booted = Context.get(ctx, DoRoomBootHolder);
            return Effect.succeed(Effect.succeed(HttpServerResponse.empty()));
          },
        });

        try {
          await lifecycle.ready();
        } catch (err) {
          await lifecycle.dispose();
          throw err;
        }

        const readyState = applyRoomTransition(initialState, {
          type: "ready",
          nowMs: now(),
        });
        if (!readyState.ok) {
          await lifecycle.dispose();
          throw readyState.error;
        }

        const room: ActiveDoRoom = {
          roomId,
          roomInstanceId,
          seed,
          app: booted!.app,
          platform: booted!.platform,
          transport: booted!.transport,
          host: booted!.host,
          dispose: lifecycle.dispose,
          adaptersByWs: new Map(),
          wsByPlayerId: new Map(),
          lastConnectionGenByPlayer: new Map(),
          state: readyState.state,
          lastKnownNowMs: now(),
        };
        roomRef.current = room;

        transport.onEvent((event) => {
          if (event.type === "connect") {
            const auth = transport.resolvePeerAuth(event.peer);
            if (!auth) {
              transport.disconnect(event.peer, "unauthorized");
              return;
            }
            const joined = applyRoomTransition(
              room.state,
              auth.role === "player"
                ? {
                    type: "player_joined",
                    playerId: auth.playerId,
                    peer: event.peer,
                    connectionGen: auth.connectionGen,
                    ...(auth.seat !== undefined && { requiredSeat: auth.seat }),
                    nowMs: now(),
                  }
                : {
                    type: "spectator_joined",
                    playerId: auth.playerId,
                    peer: event.peer,
                    connectionGen: auth.connectionGen,
                    nowMs: now(),
                  },
            );
            if (!joined.ok) {
              transport.disconnect(event.peer, joined.error.message);
              return;
            }
            room.state = joined.state;
            if (
              autoStart &&
              room.state.phase === "waiting" &&
              countConnectedPlayers(room.state) >= minPlayersToStart
            ) {
              const started = applyRoomTransition(room.state, {
                type: "start",
                nowMs: now(),
              });
              if (started.ok) {
                room.state = started.state;
              }
            }
          } else if (event.type === "disconnect") {
            const updated = applyRoomTransition(room.state, {
              type: "peer_disconnected",
              peer: event.peer,
              graceMs: gracePeriodMs,
              nowMs: now(),
            });
            if (updated.ok) {
              room.state = updated.state;
            }
          }
        });

        this.activeRoom = room;
        options.onRoomCreated?.({ roomId, app: room.app });
        return room;
      })();

      this.bootPromise = promise;
      try {
        return await promise;
      } finally {
        if (this.bootPromise === promise) {
          this.bootPromise = undefined;
        }
      }
    }

    private async releaseRoom(reason: string): Promise<void> {
      this.stopStepTimer();
      this.clearIdleReleaseTimer();
      const room = this.activeRoom;
      if (!room) return;
      this.activeRoom = undefined;

      room.transport.broadcastClose(WS_CLOSE_GOING_AWAY, reason);
      room.adaptersByWs.clear();
      room.wsByPlayerId.clear();

      try {
        await room.dispose();
      } catch (err) {
        log.error("durable object room scope close failed", {
          roomId: room.roomId,
          reason,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      options.onRoomReleased?.({ roomId: room.roomId, reason });
    }

    private ensureHibernatedAdapter(ws: CfWebSocket): CfSocketAdapter | undefined {
      const room = this.activeRoom;
      if (!room) return undefined;
      const existing = room.adaptersByWs.get(ws);
      if (existing) return existing;

      // Rehydrate socket adapter after Cloudflare WebSocket Hibernation wakeup
      const rawAtt = ws.deserializeAttachment?.();
      if (typeof rawAtt !== "object" || rawAtt === null) {
        return undefined;
      }
      const att = rawAtt as Partial<RoomDurableObjectAttachment>;
      if (
        typeof att.playerId !== "string" ||
        (att.role !== "player" && att.role !== "spectator") ||
        typeof att.connectionGen !== "number"
      ) {
        return undefined;
      }
      if (att.roomInstanceId !== room.roomInstanceId) {
        try {
          ws.close(1012, "room instance changed; reconnect");
        } catch {
          // Ignore already-closed socket
        }
        return undefined;
      }
      const adapter = createCfSocketAdapter(ws, maxOutboundBytes, () => {
        void this.webSocketClose(ws, WS_CLOSE_POLICY_VIOLATION, "outbound backpressure", false);
      });
      const auth: PeerAuth = {
        playerId: att.playerId,
        role: att.role,
        ...(att.seat !== undefined && { seat: att.seat }),
        connectionGen: att.connectionGen,
      };
      const peer = room.transport.attachSocket(adapter, auth);
      if (peer === undefined || adapter.isClosed()) {
        adapter.close(WS_CLOSE_GOING_AWAY, "room rejected hibernated socket");
        return undefined;
      }
      room.adaptersByWs.set(ws, adapter);
      room.wsByPlayerId.set(att.playerId, ws);
      return adapter;
    }

    async fetch(request: Request): Promise<Response> {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return jsonError(426, {
          _tag: "UpgradeRequiredError",
          detail: "WebSocket upgrade required for room endpoint",
        });
      }

      const roomId = this.resolveRoomId(request);
      const nowMs = now();
      this.pruneConsumedTickets(nowMs);

      // 1. Authenticate ticket BEFORE booting the room or accepting the WebSocket
      const { ticket, acceptedProtocol } = extractTicketFromUpgrade(request);
      if (!ticket) {
        return jsonError(401, {
          _tag: "TicketError",
          reason: "malformed",
          detail: "missing join ticket",
        });
      }

      const verified = await verifyRoomTicket({
        token: ticket,
        secret: this.resolveTicketSecret(),
        expectedRoomId: roomId,
        nowMs,
      });
      if (!verified.ok) {
        const status =
          verified.error.reason === "wrong_room" || verified.error.reason === "wrong_instance"
            ? 403
            : 401;
        return jsonError(status, {
          _tag: "TicketError",
          reason: verified.error.reason,
          detail: verified.error.detail,
        });
      }

      const { payload } = verified;
      if (this.consumedTickets.has(payload.jti)) {
        return jsonError(403, {
          _tag: "TicketError",
          reason: "replayed",
          detail: "join ticket has already been consumed",
        });
      }

      const computeEffectiveConnectionGen = (targetRoom: ActiveDoRoom | undefined): number => {
        if (targetRoom === undefined) {
          return payload.connectionGen;
        }
        const prevGen = targetRoom.lastConnectionGenByPlayer.get(payload.playerId) ?? 0;
        return Math.max(payload.connectionGen, prevGen + 1);
      };

      const validateAdmission = (
        targetRoom: ActiveDoRoom,
        effectiveGen: number,
        checkNowMs: number,
      ):
        | { readonly ok: true; readonly assignedSeat: number | undefined }
        | { readonly ok: false; readonly response: Response } => {
        if (payload.role === "player") {
          const existingSeat = findPlayerSeat(targetRoom.state, payload.playerId);
          if (existingSeat !== undefined) {
            if (payload.seat !== undefined && payload.seat !== existingSeat.seat) {
              return {
                ok: false,
                response: jsonError(403, {
                  _tag: "RoomPolicyError",
                  detail: `ticket seat ${payload.seat} does not match player's assigned seat ${existingSeat.seat}`,
                }),
              };
            }
            const reclaimPreview = applyRoomTransition(targetRoom.state, {
              type: "player_joined",
              playerId: payload.playerId,
              peer: 0,
              connectionGen: effectiveGen,
              requiredSeat: existingSeat.seat,
              nowMs: checkNowMs,
            });
            if (!reclaimPreview.ok) {
              return {
                ok: false,
                response: jsonError(409, {
                  _tag: reclaimPreview.error._tag,
                  detail: reclaimPreview.error.message,
                }),
              };
            }
            return { ok: true, assignedSeat: existingSeat.seat };
          }

          const seatCheck = applyRoomTransition(targetRoom.state, {
            type: "player_joined",
            playerId: payload.playerId,
            peer: 0,
            connectionGen: effectiveGen,
            ...(payload.seat !== undefined && { requiredSeat: payload.seat }),
            nowMs: checkNowMs,
          });
          if (!seatCheck.ok) {
            return {
              ok: false,
              response: jsonError(409, {
                _tag: seatCheck.error._tag,
                detail: seatCheck.error.message,
              }),
            };
          }
          return {
            ok: true,
            assignedSeat: findPlayerSeat(seatCheck.state, payload.playerId)?.seat,
          };
        }

        const specPreview = applyRoomTransition(targetRoom.state, {
          type: "spectator_joined",
          playerId: payload.playerId,
          peer: 0,
          connectionGen: effectiveGen,
          nowMs: checkNowMs,
        });
        if (!specPreview.ok) {
          return {
            ok: false,
            response: jsonError(409, {
              _tag: specPreview.error._tag,
              detail: specPreview.error.message,
            }),
          };
        }
        return { ok: true, assignedSeat: undefined };
      };

      // 2. Validate capacity / seat authorization against existing room (if already running) BEFORE mutating or accepting
      if (this.activeRoom !== undefined) {
        const preGen = computeEffectiveConnectionGen(this.activeRoom);
        const preCheck = validateAdmission(this.activeRoom, preGen, nowMs);
        if (!preCheck.ok) {
          return preCheck.response;
        }
      }

      // Mark ticket consumed now that auth & pre-boot capacity passed
      this.consumedTickets.set(payload.jti, payload.exp);
      this.clearIdleReleaseTimer();

      // 3. Lazily boot the headless room App inside its Effect Scope
      let room: ActiveDoRoom;
      try {
        room = await this.bootRoom(roomId, payload.playerId);
      } catch (err) {
        log.error("failed to boot durable object room", {
          roomId,
          error: err instanceof Error ? err.message : String(err),
        });
        return jsonError(500, {
          _tag: "RoomBootError",
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      // Validate BOTH player and spectator admission after bootRoom (handles cold-start & concurrent races)
      const effectiveConnectionGen = computeEffectiveConnectionGen(room);
      const postCheck = validateAdmission(room, effectiveConnectionGen, now());
      if (!postCheck.ok) {
        if (room.adaptersByWs.size === 0) {
          await this.releaseRoom("boot_rejected");
        }
        return postCheck.response;
      }
      const assignedSeat = postCheck.assignedSeat;

      // If this player already has an open stale WebSocket, detach & close it cleanly first
      const previousWs = room.wsByPlayerId.get(payload.playerId);
      if (previousWs !== undefined) {
        const prevAdapter = room.adaptersByWs.get(previousWs);
        room.adaptersByWs.delete(previousWs);
        room.wsByPlayerId.delete(payload.playerId);
        if (prevAdapter) {
          room.transport.handleClose(prevAdapter, WS_CLOSE_GOING_AWAY, "superseded by reconnect");
          prevAdapter.close(WS_CLOSE_GOING_AWAY, "superseded by reconnect");
        }
      }

      // 4. Create WebSocketPair and accept via Cloudflare WebSocket Hibernation API
      const [clientSocket, serverSocket] = webSocketPairFactory();
      this.state.acceptWebSocket(serverSocket, [roomId, payload.playerId]);

      const adapter = createCfSocketAdapter(serverSocket, maxOutboundBytes, () => {
        void this.webSocketClose(
          serverSocket,
          WS_CLOSE_POLICY_VIOLATION,
          "outbound backpressure limit exceeded",
          false,
        );
      });

      const auth: PeerAuth = {
        playerId: payload.playerId,
        role: payload.role,
        ...(assignedSeat !== undefined && { seat: assignedSeat }),
        connectionGen: effectiveConnectionGen,
      };

      const peer = room.transport.attachSocket(adapter, auth);
      if (peer === undefined || adapter.isClosed()) {
        adapter.close(WS_CLOSE_GOING_AWAY, "room rejected attachment");
        if (room.adaptersByWs.size === 0) {
          await this.releaseRoom("boot_rejected");
        }
        return peer === undefined
          ? jsonError(503, {
              _tag: "RoomUnavailableError",
              detail: "room transport closed during attach",
            })
          : jsonError(409, {
              _tag: "RoomCapacityError",
              detail: "room rejected peer attachment",
            });
      }

      room.lastConnectionGenByPlayer.set(payload.playerId, effectiveConnectionGen);
      room.adaptersByWs.set(serverSocket, adapter);
      room.wsByPlayerId.set(payload.playerId, serverSocket);

      const attachment: RoomDurableObjectAttachment = {
        roomId,
        roomInstanceId: room.roomInstanceId,
        playerId: payload.playerId,
        role: payload.role,
        ...(assignedSeat !== undefined && { seat: assignedSeat }),
        connectionGen: effectiveConnectionGen,
        peerId: peer,
      };
      serverSocket.serializeAttachment?.(attachment);

      // Start fixed-step timer if match is active
      if (mayRoomStep(room.state)) {
        this.ensureStepTimer();
      }

      const responseHeaders = new Headers();
      if (acceptedProtocol !== undefined) {
        responseHeaders.set("Sec-WebSocket-Protocol", acceptedProtocol);
      }
      return createUpgradeResponse(clientSocket, responseHeaders);
    }

    webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): void {
      if (this.activeRoom === undefined) {
        try {
          ws.close(1012, "room evicted; reconnect");
        } catch {
          // Ignore already-closed socket
        }
        return;
      }
      const adapter = this.ensureHibernatedAdapter(ws);
      if (!adapter || !this.activeRoom) return;
      this.activeRoom.transport.handleMessage(adapter, message);
    }

    async webSocketClose(
      ws: CfWebSocket,
      code: number,
      reason: string,
      _wasClean: boolean,
    ): Promise<void> {
      const room = this.activeRoom;
      if (!room) return;
      const adapter = room.adaptersByWs.get(ws);
      if (adapter) {
        room.adaptersByWs.delete(ws);
        for (const [pid, trackedWs] of room.wsByPlayerId) {
          if (trackedWs === ws) {
            room.wsByPlayerId.delete(pid);
            break;
          }
        }
        room.transport.handleClose(adapter, code, reason);
      }

      // When all sockets have disconnected, stop stepping immediately and release resources cleanly
      if (room.adaptersByWs.size === 0) {
        this.stopStepTimer();
        if (idleReleaseMs <= 0) {
          await this.releaseRoom("all_left");
        } else {
          this.clearIdleReleaseTimer();
          this.idleReleaseTimer = setTimeout(() => {
            if (this.activeRoom && this.activeRoom.adaptersByWs.size === 0) {
              void this.releaseRoom("idle_timeout");
            }
          }, idleReleaseMs);
          (this.idleReleaseTimer as { unref?: () => void }).unref?.();
        }
      }
    }

    async webSocketError(ws: CfWebSocket, error: unknown): Promise<void> {
      log.warn("durable object websocket error", {
        roomId: this.activeRoom?.roomId ?? this.state.id.toString(),
        error: error instanceof Error ? error.message : String(error),
      });
      try {
        ws.close(1006, "websocket error");
      } catch {
        // Ignore already-closed socket
      }
      await this.webSocketClose(ws, 1006, "websocket error", false);
    }

    async alarm(): Promise<void> {
      if (this.activeRoom && this.activeRoom.adaptersByWs.size === 0) {
        await this.releaseRoom("idle_timeout");
      }
    }

    getState(): RoomState | undefined {
      return this.activeRoom?.state;
    }

    getApp(): App | undefined {
      return this.activeRoom?.app;
    }

    getTransport(): ServerWsTransport | undefined {
      return this.activeRoom?.transport;
    }

    isActive(): boolean {
      return this.activeRoom !== undefined;
    }

    isTimerRunning(): boolean {
      return this.stepTimer !== undefined;
    }

    connectedSocketCount(): number {
      return this.activeRoom?.adaptersByWs.size ?? 0;
    }

    stepOnce(): boolean {
      const room = this.activeRoom;
      if (!room) return false;

      const nowMs = now();
      room.lastKnownNowMs = nowMs;

      // Release expired disconnected grace seats
      if (room.state.phase !== "closed") {
        for (const seat of room.state.seats.values()) {
          if (seat.status === "disconnected" && nowMs >= seat.graceUntilMs) {
            const released = applyRoomTransition(room.state, {
              type: "seat_released",
              seat: seat.seat,
              nowMs,
            });
            if (released.ok) {
              room.state = released.state;
            }
            room.host.releaseSeat(seat.seat);
          }
        }
      }

      if (!mayRoomStep(room.state)) {
        return false;
      }

      // Reset per-step outbound backpressure counters after flush
      for (const adapter of room.adaptersByWs.values()) {
        adapter.resetStepOutbound();
      }

      try {
        room.platform.clock.advance(stepMs);
        return true;
      } catch (err) {
        log.error("durable object simulation step threw; isolating and releasing room", {
          roomId: room.roomId,
          error: err instanceof Error ? err.message : String(err),
        });
        void this.releaseRoom("simulation_error");
        return false;
      }
    }

    advanceSteps(count: number): number {
      let executed = 0;
      for (let i = 0; i < count; i += 1) {
        if (!this.stepOnce()) break;
        executed += 1;
      }
      return executed;
    }

    async closeRoom(reason = "manual"): Promise<void> {
      await this.releaseRoom(reason);
    }
  };
}
