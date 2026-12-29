import { buildApp, startLoop, type App, type AppBuildError, type AppBuilder } from "@takten/core";
import {
  hostGame,
  hostWorld,
  NetSessionError,
  type HostOptions,
  type HostSession,
  type WorldAdmission,
  type WorldHost,
  type WorldHostOptions,
} from "@takten/net";
import type { Platform } from "@takten/platform";
import { Headless, type HeadlessPlatform } from "@takten/platform/headless";
import { Workers, type WorkersPlatform } from "@takten/platform/workers";
import { Context, Effect, Layer, Scope } from "effect";

import { RoomLoadFailure } from "./errors";
import type { ServerRoomTransport } from "./wsTransport";

export type RoomRuntimePlatform = HeadlessPlatform | WorkersPlatform;

export type RoomHostByMode = {
  readonly rollback: { readonly mode: "rollback"; readonly host: HostSession };
  readonly replication: { readonly mode: "replication"; readonly host: WorldHost };
};

export type RoomHostMode = keyof RoomHostByMode;

export type RoomHostOptions = Omit<
  HostOptions,
  | "transport"
  | "clock"
  | "plays"
  | "minPlayers"
  | "maxSpectators"
  | "resolvePeerAuth"
  | "admission"
  | "canStart"
>;

export type RoomWorldOptions = Omit<
  WorldHostOptions,
  | "transport"
  | "clock"
  | "managedStepRate"
  | "admission"
  | "handshakeTimeoutMs"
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
  readonly admission: WorldAdmission;
  readonly canStart: () => boolean;
  readonly networkClock?: WorldHostOptions["clock"];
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
      options.mode === "replication" &&
      options.networkClock &&
      (app.stepDt !== 1 / options.stepRate ||
        app.stepIndex !== 0 ||
        (options.prepareApp &&
          ((app.options.seed ?? 1) !== options.seed ||
            app.options.rollback ||
            app.options.deterministic)))
    ) {
      return yield* new RoomLoadFailure({
        roomId: options.roomId,
        stage: "build",
        detail: "expected an unstepped replication App with the requested seed and stepRate",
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
                        admission: options.admission,
                        transport,
                        clock: options.networkClock ?? platform.clock,
                        ...(options.networkClock && { managedStepRate: options.stepRate }),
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
                  admission: options.admission,
                  transport,
                  // The simulation clock rounds packet arrivals down to the previous tick.
                  clock: options.networkClock ?? platform.clock,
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
    yield* Effect.acquireRelease(
      Effect.sync(() => startLoop(app, platform.clock)),
      (stop) => Effect.sync(stop),
    );
    return { app, platform, transport, ...attached };
  });
