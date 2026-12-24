import {
  InMemoryTransport,
  MemoryNetwork,
  type PeerAuth,
  type PeerId,
  type TransportEvent,
  type Transport,
} from "@takten/net";
import { downloadError, type PlatformHttpSend } from "@takten/platform";
import { Effect } from "effect";

import type { ServerRoomTransport } from "./wsTransport";

export {
  type InMemoryLuaEvaluator,
  type InMemoryRedisOptions,
  type InMemoryRedisState,
  createInMemoryRedisState,
  executeInMemoryRedisCommand,
  inMemoryRedisLayer,
} from "./testing/inMemoryRedis";
export { evaluateSplitRoomLuaInMemory } from "./testing/inMemorySplitLua";

/**
 * Adapts an Effect `HttpRouter.toWebHandler` directly to `@takten/platform`'s `PlatformHttpSend`
 * for zero-port in-memory `@takten/api-client` integration tests.
 */
export function webHandlerToHttpSend(
  handler: (request: Request) => Promise<Response>,
): PlatformHttpSend {
  return (req) =>
    Effect.tryPromise({
      try: async () => {
        const init: RequestInit = {
          method: req.method ?? "GET",
          ...(req.header !== undefined && { headers: req.header }),
          ...((req.method === "POST" || req.method === "PUT") &&
            req.data !== undefined && { body: req.data }),
        };
        const res = await handler(new Request(req.url, init));
        const header: Record<string, string> = {};
        res.headers.forEach((value, key) => {
          header[key.toLowerCase()] = value;
        });
        return {
          statusCode: res.status,
          data: req.responseType === "arraybuffer" ? await res.arrayBuffer() : await res.text(),
          header,
        };
      },
      catch: (cause) =>
        downloadError("network", `[server/testing] in-memory request failed: ${String(cause)}`, {
          cause,
        }),
    });
}

export interface InMemoryRoomTransport extends ServerRoomTransport {
  readonly network: MemoryNetwork;
  readonly hostTransport: InMemoryTransport;
  readonly closedNotices: readonly { readonly code: number; readonly reason: string }[];
  /**
   * Registers an authorized client on `MemoryNetwork` WITHOUT delivering the initial `connect`
   * event yet — use before calling `joinGame(clientApp, { transport: client })`, then call `network.advance(0)`.
   */
  prepareClient(auth: PeerAuth): { readonly peer: PeerId; readonly client: InMemoryTransport };
  /**
   * Simulates an authorized client connecting to this room in memory, binding `auth`
   * to the allocated `PeerId` and immediately delivering the `connect` event.
   */
  connectClient(auth: PeerAuth): { readonly peer: PeerId; readonly client: InMemoryTransport };
}

/**
 * Creates a deterministic, zero-socket `ServerRoomTransport` backed by `@takten/net`'s
 * `MemoryNetwork` + `InMemoryTransport`, compatible with `RoomManager` and `TestClock`.
 */
export function createInMemoryRoomTransport(
  network: MemoryNetwork = new MemoryNetwork(),
): InMemoryRoomTransport {
  const hostTransport = network.host();
  const authByPeer = new Map<PeerId, PeerAuth>();
  const closedNotices: { readonly code: number; readonly reason: string }[] = [];
  const connectedPeers = new Set<PeerId>();

  hostTransport.onEvent((event) => {
    if (event.type === "connect") connectedPeers.add(event.peer);
    else if (event.type === "disconnect") connectedPeers.delete(event.peer);
    else if (event.type === "close") connectedPeers.clear();
  });

  return {
    network,
    hostTransport,
    closedNotices,
    get lossy() {
      return hostTransport.lossy;
    },
    resolvePeerAuth(peer) {
      return authByPeer.get(peer);
    },
    send(peer, bytes, reliable) {
      return hostTransport.send(peer, bytes, reliable);
    },
    waitingBytes(peer) {
      return hostTransport.waitingBytes(peer);
    },
    disconnect(peer, reason) {
      hostTransport.disconnect(peer, reason);
    },
    onEvent(listener: (event: TransportEvent) => void) {
      return hostTransport.onEvent(listener);
    },
    broadcastClose(code, reason) {
      closedNotices.push({ code, reason });
      for (const peer of Array.from(connectedPeers)) {
        hostTransport.disconnect(peer, reason);
      }
    },
    close(reason) {
      hostTransport.close(reason);
    },
    prepareClient(auth) {
      const client = network.join();
      authByPeer.set(client.id, auth);
      return { peer: client.id, client };
    },
    connectClient(auth) {
      const client = network.join();
      authByPeer.set(client.id, auth);
      network.advance(0);
      return { peer: client.id, client };
    },
  };
}

/** Adapt a freshly constructed client socket for bundled room integration tests. */
export function testSocketTransport(socket: WebSocket): Transport {
  socket.binaryType = "arraybuffer";
  return {
    lossy: false,
    send: (_, bytes) => {
      if (socket.readyState !== WebSocket.OPEN) return "closed";
      try {
        socket.send(bytes.slice());
        return "accepted";
      } catch {
        socket.close();
        return "closed";
      }
    },
    waitingBytes: () => socket.bufferedAmount,
    disconnect: () => socket.close(),
    close: () => socket.close(),
    onEvent(listener) {
      const connect = () => listener({ type: "connect", peer: 0 });
      const message = ({ data }: MessageEvent<ArrayBuffer>) =>
        listener({ type: "message", peer: 0, bytes: new Uint8Array(data) });
      const close = ({ reason }: CloseEvent) => listener({ type: "close", reason });
      socket.addEventListener("open", connect);
      socket.addEventListener("message", message);
      socket.addEventListener("close", close);
      return () => {
        socket.removeEventListener("open", connect);
        socket.removeEventListener("message", message);
        socket.removeEventListener("close", close);
      };
    },
  };
}
