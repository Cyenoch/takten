import { refuseLoopbackOrigin, type Project, type EffectSocketHandler } from "@takten/tools-host";
import { Effect, Schema, Result } from "effect";
import {
  ROOM_DEV_ROUTE_BASE,
  RoomAdmissionSchema,
  type RoomDevController,
  type PeerLabel,
} from "./roomDev";
import type { DevServerServices } from "./services";
import { upgradeUpstreamWebSocket, type WsUpstreamBridge } from "./wsProxy";

const unavailable = (status = 503) =>
  Response.json(
    { error: "upstream_unavailable" },
    { status, headers: { "Cache-Control": "no-store" } },
  );
const admission = Schema.decodeUnknownResult(Schema.fromJsonString(RoomAdmissionSchema));

/** Each registration, in-flight request and bridge belongs to one backend generation. */
export const registerBackendRoutes = Effect.fn("Dev.backendRoutes")(function* (
  services: DevServerServices,
  config: NonNullable<Project["config"]["server"]>,
  origin: string,
  generation: string,
  room?: RoomDevController,
) {
  const life = new AbortController();
  const signal = room ? AbortSignal.any([life.signal, room.signal]) : life.signal;
  const bridges = new Set<WsUpstreamBridge>();
  const stale = () =>
    signal.aborted || (!!room && (!room.isAdmissionReady() || room.generation !== generation));
  const forward = async (request: Request) => {
    if (stale()) return unavailable();
    const incoming = new URL(request.url);
    if (room) {
      const sent = request.headers.get("x-takten-dev-generation");
      if (sent !== null && sent !== generation) return unavailable(410);
      if (
        request.method !== "GET" &&
        request.method !== "HEAD" &&
        (!room.origin || refuseLoopbackOrigin(request, room.origin) || sent !== generation)
      )
        return unavailable(403);
      if (request.headers.has("upgrade")) return unavailable(403);
    }
    const upstream = new URL(origin);
    upstream.pathname = incoming.pathname.replace(/^\/+/, "/");
    upstream.search = incoming.search;
    const headers = new Headers(request.headers);
    headers.delete("host");
    if (room) headers.delete("cookie");
    for (const key of Array.from(headers.keys())) {
      if (key.startsWith("x-takten-dev-") || key.startsWith("x-takten-room-")) headers.delete(key);
    }
    try {
      const res = await fetch(upstream, {
        method: request.method,
        headers,
        body: request.body,
        redirect: "manual",
        signal: AbortSignal.any([request.signal, signal]),
      });
      if (stale()) {
        await res.body?.cancel();
        return unavailable();
      }
      const responseHeaders = new Headers(res.headers);
      responseHeaders.delete("content-encoding");
      responseHeaders.delete("content-length");
      if (room) responseHeaders.delete("set-cookie");
      return new Response(res.body, {
        status: res.status,
        statusText: res.statusText,
        headers: responseHeaders,
      });
    } catch {
      return unavailable(stale() ? 503 : 502);
    }
  };
  const socket = (paired?: RoomDevController): EffectSocketHandler<WsUpstreamBridge> => ({
    upgrade(request, rest, abort) {
      if (request.headers.get("upgrade")?.toLowerCase() !== "websocket")
        return new Response("Expected a WebSocket", { status: 426 });
      if (stale()) return unavailable();
      if (room && !paired && (!room.origin || refuseLoopbackOrigin(request, room.origin)))
        return unavailable(403);
      let peer: PeerLabel | undefined;
      const round = paired?.round;
      let id: string | undefined;
      let path: string | undefined;
      if (paired) {
        const match = /^([^/]+)\/(\d+)\/([AB])\/([a-f0-9-]{36})(\/.*)$/.exec(rest);
        if (!match) return new Response(null, { status: 400 });
        if (match[1] !== generation || match[2] !== String(round))
          return new Response(null, { status: 410 });
        if (
          !paired.ownsViews(request) ||
          !paired.origin ||
          refuseLoopbackOrigin(request, paired.origin)
        )
          return new Response(null, { status: 403 });
        peer = match[3] as PeerLabel;
        id = match[4];
        if (!paired.isAdmissionReady(peer, id)) return new Response(null, { status: 410 });
        path = match[5]!;
        if (
          !path.startsWith(config.wsPrefix + "/") ||
          new URL(request.url).search ||
          !/^\/[\w./:~-]+$/.test(path.replaceAll(/%3A/gi, ":"))
        )
          return new Response(null, { status: 403 });
        if (paired.activeBridgeCount(peer)) {
          paired.failGeneration(generation, "Peer " + peer + ": conflicting room connections");
          return new Response(null, { status: 409 });
        }
      }
      return upgradeUpstreamWebSocket({
        request,
        upstreamOrigin: origin,
        ...(path && { upstreamPath: path }),
        omitCookies: !!room,
        signal: AbortSignal.any([signal, abort]),
        isStale: () =>
          stale() || (!!paired && (paired.round !== round || !paired.isAdmissionReady(peer, id))),
        onInvalidUpgrade() {
          paired?.failGeneration(generation, "Peer " + peer + ": invalid handshake or protocol");
        },
        registerBridge(bridge, protocol, headers) {
          bridges.add(bridge);
          if (!paired || !peer || !id) return true;
          const raw = headers["x-takten-room-admission"];
          let decoded: string | undefined;
          if (typeof raw === "string") {
            try {
              decoded = decodeURIComponent(raw);
            } catch {
              decoded = undefined;
            }
          }
          const evidence = admission(decoded);
          if (protocol !== "takten.v1" || Result.isFailure(evidence)) {
            paired.failGeneration(
              generation,
              "Peer " + peer + ": missing authenticated admission or protocol mismatch",
            );
            return false;
          }
          return paired.registerPeerBridge(generation, peer, bridge, id, evidence.success);
        },
        unregisterBridge(bridge) {
          bridges.delete(bridge);
          if (peer) paired?.unregisterPeerBridge(peer, bridge);
        },
      });
    },
    abortUpgrade: (bridge) => bridge.destroy(),
    open: (socket) => socket.data.attachClient(socket),
    message: (socket, message) => socket.data.sendToUpstream(message),
    close: (socket, code, reason) => socket.data.closeFromClient(code, reason),
  });
  const { apiPrefix, wsPrefix, rpcPrefix } = config;
  const server = services.server;
  yield* server.route(apiPrefix, forward, "dev-server-proxy");
  yield* server.route(apiPrefix + "/*", forward, "dev-server-proxy");
  yield* server.route(rpcPrefix, forward, "dev-server-proxy");
  yield* server.socket(rpcPrefix, socket(), "dev-server-proxy");
  if (room) yield* server.socket(ROOM_DEV_ROUTE_BASE + "/ws/*", socket(room), "room-dev-proxy");
  else {
    yield* server.socket(wsPrefix, socket(), "dev-server-proxy");
    yield* server.socket(wsPrefix + "/*", socket(), "dev-server-proxy");
  }
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      life.abort();
      for (const bridge of bridges) bridge.closeFromReload();
    }),
  );
});
