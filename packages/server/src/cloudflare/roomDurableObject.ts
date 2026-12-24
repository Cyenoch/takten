import type { App, AppBuilder } from "@takten/core";
import { logger } from "@takten/log";
import type { HostSession, PeerId, WorldHost } from "@takten/net";
import type { Platform } from "@takten/platform";
import { type Headless, headlessPlatform, type HeadlessOptions } from "@takten/platform/headless";
import type { Workers } from "@takten/platform/workers";
import { Context, Effect, Layer, Redacted } from "effect";
import { HttpEffect, HttpServerResponse } from "effect/http";

import { randomBytes } from "../crypto";
import {
  bootRoomHost,
  matchRoomRoutePath,
  type RoomHostOptions,
  type RoomRuntimePlatform,
  type RoomWorldOptions,
} from "../roomRuntime";
import {
  applyRoomTransition,
  createInitialRoomState,
  mayRoomStep,
  type RoomPolicy,
  type RoomState,
} from "../roomState";
import { RoomAdmissionController } from "../roomAdmission";
import { extractTicketFromUpgrade, type JoinTicketPayload, verifyRoomTicket } from "../tickets";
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

const log = logger("server");

export const DEFAULT_DO_STEP_RATE = 30;
export const DEFAULT_DO_MAX_PLAYERS = 4;
export const DEFAULT_DO_MAX_SPECTATORS = 4;
export const DEFAULT_DO_GRACE_PERIOD_MS = 30_000;
export const DEFAULT_DO_MAX_OUTBOUND_BYTES = 256 * 1024;

const CONSUMED_TICKETS_STORAGE_KEY = "takten:consumed_tickets";
const WS_CLOSE_INTERNAL_ERROR = 1011;
const WS_CLOSE_SERVICE_RESTART = 1012;

export type RoomDurableObjectPlatform = RoomRuntimePlatform;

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
  /** Maximum player seats per room (default `4`; in `"replication"` mode `1..63` since `HOST = 0` reserves seat `0`). */
  readonly maxPlayers?: number;
  /** Maximum spectator slots per room (default `4`). */
  readonly maxSpectators?: number;
  /** Optional live `RoomPolicy` overrides enforced on every upgrade (`ownerId`, `visibility`, `allowedPlayers`, `allowSpectators`). */
  readonly policy?: Partial<RoomPolicy>;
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
  readonly hostOptions?: RoomHostOptions;
  /** Optional `hostWorld` session overrides for `"replication"` mode. */
  readonly worldOptions?: RoomWorldOptions;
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
  webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): void;
  webSocketClose(ws: CfWebSocket, code: number, reason: string, wasClean: boolean): Promise<void>;
  webSocketError(ws: CfWebSocket, error: unknown): Promise<void>;
  alarm(): Promise<void>;
  /** Current room state machine snapshot, or `undefined` when no room is active. */
  readonly getState: () => RoomState | undefined;
  /** Active headless Takten `App`, or `undefined` when released. */
  readonly getApp: () => App | undefined;
  /** Active `ServerWsTransport`, or `undefined` when released. */
  readonly getTransport: () => ServerWsTransport | undefined;
  /** Returns `true` while a room `App` and its Effect `Scope` are live. */
  readonly isActive: () => boolean;
  /** Returns `true` while the fixed-step interval timer is running. */
  readonly isTimerRunning: () => boolean;
  /** Number of currently attached client WebSockets. */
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
  readonly admission: RoomAdmissionController;
  readonly dispose: () => Promise<void>;
  readonly adaptersByWs: Map<CfWebSocket, CfSocketAdapter>;
  readonly wsByPlayerId: Map<string, CfWebSocket>;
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
  onClosed: (code: number, reason: string) => void,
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
    onClosed(code ?? 1000, reason ?? "closed");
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
        return 0;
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
 *   or lazily booting the room `App`, adopting and pinning the creating ticket's `roomInstanceId`
 *   and 5-tuple fence for all subsequent joins and reconnects;
 * - Persists consumed ticket `jti` TTL records in `state.storage` when available (bounded by TTL
 *   cleanup in `alarm()`) so single-use tickets cannot be replayed across DO eviction;
 * - Shares `bootRoomHost` and `RoomAdmissionController` with `RoomManager` for identical policy,
 *   seat capacity, `maxPlayers` (`1..63` in replication mode), and grace-expiry generation invalidation;
 * - Bridges Cloudflare `WebSocketPair` sockets (`acceptWebSocket`, `webSocketMessage`,
 *   `webSocketClose`, `webSocketError`) to `ServerWsTransport` with per-peer bounded outbound byte
 *   tracking; DO eviction closes stale sockets with `1012` so clients reconnect cleanly;
 * - Steps the deterministic `App` at the fixed step rate while seats are connected and stops timers
 *   and closes the room's Effect `Scope` cleanly when all seats disconnect.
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
  if (
    mode === "replication" &&
    (!Number.isInteger(maxPlayers) || maxPlayers < 1 || maxPlayers > 63)
  ) {
    throw new RangeError(
      `[server/cloudflare] replication room maxPlayers must be an integer in 1..63 (reserving seat 0 for HOST), got ${maxPlayers}`,
    );
  }
  const firstSeat = mode === "replication" ? 1 : 0;

  return class TaktenRoomDurableObject implements RoomDurableObjectInstance {
    private readonly state: CfDurableObjectState;
    private readonly env: Env;
    private activeRoom: ActiveDoRoom | undefined;
    private bootPromise: Promise<ActiveDoRoom> | undefined;
    private stepTimer: ReturnType<typeof setInterval> | undefined;
    private idleReleaseTimer: ReturnType<typeof setTimeout> | undefined;
    /** Tracks consumed ticket `jti` -> expiration ms for single-use replay prevention (backed by `state.storage` when present). */
    private readonly consumedTickets = new Map<string, number>();
    private consumedLoadedPromise: Promise<void> | undefined;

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

    private async ensureConsumedTicketsLoaded(nowMs: number): Promise<void> {
      if (this.consumedLoadedPromise === undefined) {
        this.consumedLoadedPromise = (async () => {
          const storage = this.state.storage;
          if (!storage) return;
          const stored = await storage.get<Record<string, number>>(CONSUMED_TICKETS_STORAGE_KEY);
          if (typeof stored !== "object" || stored === null) return;
          for (const [jti, exp] of Object.entries(stored)) {
            if (typeof exp === "number" && Number.isFinite(exp) && exp > nowMs) {
              this.consumedTickets.set(jti, exp);
            }
          }
        })();
      }
      await this.consumedLoadedPromise;
    }

    private pruneConsumedTickets(nowMs: number): boolean {
      let pruned = false;
      for (const [jti, exp] of this.consumedTickets) {
        if (exp <= nowMs) {
          this.consumedTickets.delete(jti);
          pruned = true;
        }
      }
      return pruned;
    }

    private async persistConsumedTickets(nowMs: number): Promise<void> {
      const storage = this.state.storage;
      if (!storage) return;
      this.pruneConsumedTickets(nowMs);
      if (this.consumedTickets.size === 0) {
        await storage.delete(CONSUMED_TICKETS_STORAGE_KEY);
        return;
      }
      const record: Record<string, number> = {};
      let earliestExp = Number.POSITIVE_INFINITY;
      for (const [jti, exp] of this.consumedTickets) {
        record[jti] = exp;
        if (exp < earliestExp) earliestExp = exp;
      }
      await storage.put(CONSUMED_TICKETS_STORAGE_KEY, record);
      if (storage.setAlarm !== undefined && Number.isFinite(earliestExp)) {
        const existingAlarm = storage.getAlarm !== undefined ? await storage.getAlarm() : null;
        if (existingAlarm === null || earliestExp < existingAlarm) {
          await storage.setAlarm(earliestExp);
        }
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
      if (!this.activeRoom) return;
      this.stepTimer = setInterval(() => {
        this.stepOnce();
      }, stepMs);
      (this.stepTimer as { unref?: () => void }).unref?.();
    }

    private async bootRoom(
      roomId: string,
      creatingTicket: JoinTicketPayload,
    ): Promise<ActiveDoRoom> {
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
        // Adopt and pin the creating ticket's roomInstanceId & 5-tuple fence so subsequent
        // 2nd-player joins and reconnects issued for this room incarnation match cleanly while
        // tickets minted for other room incarnations are rejected.
        const roomInstanceId = creatingTicket.roomInstanceId;
        const roomIncarnation = creatingTicket.roomIncarnation;
        const fenceEpoch = creatingTicket.fenceEpoch;
        const ownerServerId = creatingTicket.ownerServerId;
        const ownerGen = creatingTicket.ownerGen;

        const visibility = options.policy?.visibility ?? "public";
        const policy: RoomPolicy = {
          ownerId:
            options.policy?.ownerId ?? (visibility === "public" ? creatingTicket.playerId : ""),
          visibility,
          ...(options.policy?.allowedPlayers !== undefined && {
            allowedPlayers: options.policy.allowedPlayers,
          }),
          allowSpectators: options.policy?.allowSpectators ?? true,
        };
        const initialState = createInitialRoomState({
          roomId,
          createdAtMs: nowMs,
          maxPlayers,
          firstSeat,
          maxSpectators,
          policy,
        });

        const admission = new RoomAdmissionController({
          ticketOrder: "iat",
          roomId,
          fence: {
            roomInstanceId,
            roomIncarnation,
            fenceEpoch,
            ownerServerId,
            ownerGen,
            matchId: creatingTicket.matchId,
            allowUnboundV1Ticket: mode === "rollback",
          },
          initialState,
          initialNowMs: nowMs,
          startPolicy: autoStart ? { autoStartAtPlayers: minPlayersToStart } : {},
          gracePeriodMs,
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
            const selectedPlatformLayer: Layer.Layer<Platform> =
              options.platformLayer ?? headlessPlatform(options.platformOptions);
            const result = yield* bootRoomHost<RoomDurableObjectPlatform, ServerWsTransport>({
              admission,
              roomId,
              roomIncarnation,
              fenceEpoch,
              seed,
              stepRate,
              maxPlayers,
              maxSpectators,
              gracePeriodMs,
              mode,
              ...(options.hostOptions !== undefined && { hostOptions: options.hostOptions }),
              ...(options.worldOptions !== undefined && { worldOptions: options.worldOptions }),
              platformLayer: selectedPlatformLayer,
              buildApp: options.buildApp,
              createTransport: () =>
                new ServerWsTransport(roomId, {
                  ...options.rateLimit,
                  ...(options.maxInboundQueue !== undefined && { burst: options.maxInboundQueue }),
                  now,
                }),
              canStart: () =>
                roomRef.current ? mayRoomStep(roomRef.current.admission.state) : false,
              closeReason: "durable object room closed",
            });
            return {
              app: result.app,
              platform: result.platform,
              transport: result.transport,
              host: result.host,
            };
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

        const readyNowMs = now();
        const readyState = applyRoomTransition(initialState, {
          type: "ready",
          nowMs: readyNowMs,
        });
        if (!readyState.ok) {
          await lifecycle.dispose();
          throw readyState.error;
        }

        admission.state = readyState.state;
        const room: ActiveDoRoom = {
          roomId,
          roomInstanceId,
          seed,
          app: booted!.app,
          platform: booted!.platform,
          transport: booted!.transport,
          host: booted!.host,
          admission,
          dispose: lifecycle.dispose,
          adaptersByWs: new Map(),
          wsByPlayerId: new Map(),
        };
        roomRef.current = room;

        admission.bindTransportEvents(room.transport, room.host, {
          onStart: () => this.ensureStepTimer(),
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

    async fetch(request: Request): Promise<Response> {
      if (
        request.method !== "GET" ||
        request.headers.get("upgrade")?.toLowerCase() !== "websocket"
      ) {
        return jsonError(426, {
          _tag: "UpgradeRequiredError",
          detail: "WebSocket upgrade required for room endpoint",
        });
      }

      const roomId = this.resolveRoomId(request);
      const nowMs = now();
      await this.ensureConsumedTicketsLoaded(nowMs);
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

      const existingRoom = this.activeRoom;
      const verified = await verifyRoomTicket({
        token: ticket,
        secret: this.resolveTicketSecret(),
        expectedRoomId: roomId,
        ...(existingRoom !== undefined && {
          expectedRoomInstanceId: existingRoom.admission.fence.roomInstanceId,
          expectedFence: existingRoom.admission.fence,
        }),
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

      // 2. Preview policy & capacity against existing room (if already running) BEFORE consuming jti
      if (this.activeRoom !== undefined) {
        const preCheck = this.activeRoom.admission.previewAdmission(payload, nowMs);
        if (!preCheck.ok) {
          return jsonError(preCheck.status, {
            _tag: preCheck.error._tag,
            detail: "room admission rejected",
          });
        }
      }

      // Mark ticket consumed (and persist TTL record in DO storage when present) now that auth & pre-boot checks passed
      this.consumedTickets.set(payload.jti, payload.exp);
      await this.persistConsumedTickets(nowMs);
      this.clearIdleReleaseTimer();

      // 3. Lazily boot the headless room App inside its Effect Scope (adopting creating ticket's roomInstanceId & fence)
      let room: ActiveDoRoom;
      try {
        room = await this.bootRoom(roomId, payload);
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

      // Re-verify roomInstanceId & 5-tuple fence after bootRoom (guards concurrent cold-start races)
      const postFenceError = room.admission.verifyTicketFence(payload);
      if (postFenceError !== undefined) {
        if (room.adaptersByWs.size === 0) {
          await this.releaseRoom("boot_rejected");
        }
        return jsonError(403, {
          _tag: "TicketError",
          reason: postFenceError.reason,
          detail: postFenceError.detail,
        });
      }

      // Validate BOTH player and spectator admission after bootRoom (handles cold-start & concurrent races)
      const admitted = room.admission.admitTicketPayload(payload, now());
      if (!admitted.ok) {
        if (room.adaptersByWs.size === 0) {
          await this.releaseRoom("boot_rejected");
        }
        return jsonError(admitted.status, {
          _tag: admitted.error._tag,
          detail: "room admission rejected",
        });
      }

      // If this player already has an open stale WebSocket, detach & close it cleanly first
      const previousWs = room.wsByPlayerId.get(payload.playerId);
      if (mode === "rollback" && previousWs !== undefined) {
        const prevAdapter = room.adaptersByWs.get(previousWs);
        room.adaptersByWs.delete(previousWs);
        room.wsByPlayerId.delete(payload.playerId);
        if (prevAdapter) {
          room.transport.handleClose(prevAdapter, WS_CLOSE_GOING_AWAY, "superseded by reconnect");
          prevAdapter.close(WS_CLOSE_GOING_AWAY, "superseded by reconnect");
        }
      }

      // 4. Create WebSocketPair and accept via Cloudflare Durable Object WebSocket API
      let pair: readonly [CfWebSocket, CfWebSocket];
      try {
        pair = webSocketPairFactory();
        this.state.acceptWebSocket(pair[1], [roomId, payload.playerId]);
      } catch (error) {
        room.admission.releasePendingUpgrade(admitted.auth);
        if (!room.adaptersByWs.size) await this.releaseRoom("boot_rejected");
        throw error;
      }
      const [clientSocket, serverSocket] = pair;

      const adapter = createCfSocketAdapter(serverSocket, maxOutboundBytes, (code, reason) => {
        if (room.adaptersByWs.has(serverSocket))
          void this.webSocketClose(serverSocket, code, reason, false);
      });

      const peer = room.transport.attachSocket(adapter, admitted.auth);
      if (peer === undefined || adapter.isClosed()) {
        room.admission.releasePendingUpgrade(admitted.auth);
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

      room.adaptersByWs.set(serverSocket, adapter);
      if (mode === "rollback") room.wsByPlayerId.set(payload.playerId, serverSocket);

      const attachment: RoomDurableObjectAttachment = {
        roomId,
        roomInstanceId: room.roomInstanceId,
        playerId: payload.playerId,
        role: payload.role,
        ...(admitted.assignedSeat !== undefined && { seat: admitted.assignedSeat }),
        connectionGen: admitted.connectionGen,
        peerId: peer,
      };
      serverSocket.serializeAttachment?.(attachment);

      // Waiting replication rooms also sweep pending Hello deadlines.
      this.ensureStepTimer();

      const responseHeaders = new Headers();
      if (acceptedProtocol !== undefined) {
        responseHeaders.set("Sec-WebSocket-Protocol", acceptedProtocol);
      }
      return createUpgradeResponse(clientSocket, responseHeaders);
    }

    webSocketMessage(ws: CfWebSocket, message: string | ArrayBuffer): void {
      const room = this.activeRoom;
      if (room === undefined) {
        try {
          ws.close(WS_CLOSE_SERVICE_RESTART, "room evicted; reconnect");
        } catch {
          // Ignore already-closed socket
        }
        return;
      }
      const adapter = room.adaptersByWs.get(ws);
      if (!adapter) {
        try {
          ws.close(WS_CLOSE_SERVICE_RESTART, "room instance changed; reconnect");
        } catch {
          // Ignore already-closed socket
        }
        return;
      }
      room.transport.handleMessage(adapter, message);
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

      // A superseding claim can be between admission and attachment during this close.
      if (room.adaptersByWs.size === 0 && !room.admission.hasPending) {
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
        ws.close(WS_CLOSE_INTERNAL_ERROR, "websocket error");
      } catch {
        // Ignore already-closed socket
      }
      await this.webSocketClose(ws, WS_CLOSE_INTERNAL_ERROR, "websocket error", false);
    }

    async alarm(): Promise<void> {
      const nowMs = now();
      await this.ensureConsumedTicketsLoaded(nowMs);
      if (this.pruneConsumedTickets(nowMs)) {
        await this.persistConsumedTickets(nowMs);
      }
      if (this.activeRoom && this.activeRoom.adaptersByWs.size === 0) {
        await this.releaseRoom("idle_timeout");
      }
    }

    getState(): RoomState | undefined {
      return this.activeRoom?.admission.state;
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
      room.admission.lastKnownNowMs = nowMs;

      // Release expired disconnected grace seats and invalidate stale connection generations
      room.admission.sweep(nowMs);

      if (!mayRoomStep(room.admission.state)) {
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
