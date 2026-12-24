import { logger } from "@takten/log";
import type { PeerAuth, PeerId, SendResult, Transport, TransportEvent } from "@takten/net";

const log = logger("server");

export interface WsRateLimitOptions {
  /** Sustained inbound messages per second per connection (default `120`). */
  readonly messagesPerSecond?: number;
  /** Maximum burst tokens per connection (default `60`). */
  readonly burst?: number;
  /** Clock in milliseconds for token-bucket refill (default `Date.now`). */
  readonly now?: () => number;
}

/** Minimal surface of Bun's `ServerWebSocket` needed by `ServerWsTransport`. */
export interface ServerSocketLike {
  sendBinary(data: Uint8Array | ArrayBuffer): number;
  getBufferedAmount(): number | undefined;
  close(code?: number, reason?: string): void;
}

/** Extended `Transport` interface implemented by `ServerWsTransport` and in-memory test transports. */
export interface ServerRoomTransport extends Transport {
  /** Authoritative identity bound to `peer` at upgrade time; `undefined` if unknown. */
  resolvePeerAuth(peer: PeerId): PeerAuth | undefined;
  /** Gracefully closes every connected peer with a WebSocket close code and reason. */
  broadcastClose(code: number, reason: string): void;
}

interface TokenBucket {
  tokens: number;
  lastRefillMs: number;
}

interface ConnectedPeer {
  readonly peer: PeerId;
  readonly socket: ServerSocketLike;
  readonly auth: PeerAuth;
  readonly bucket: TokenBucket;
  queued: boolean;
}

const DEFAULT_MESSAGES_PER_SECOND = 120;
const DEFAULT_BURST = 60;
const CLOSE_REASON_ENCODER = new TextEncoder();

function truncateCloseReason(reason: string, maxBytes = 120): string {
  if (CLOSE_REASON_ENCODER.encode(reason).byteLength <= maxBytes) {
    return reason;
  }
  let out = "";
  let bytes = 0;
  for (const ch of reason) {
    const chBytes = CLOSE_REASON_ENCODER.encode(ch).byteLength;
    if (bytes + chBytes > maxBytes) break;
    out += ch;
    bytes += chBytes;
  }
  return out;
}
/** RFC 6455 Policy Violation — used when a peer exceeds the inbound rate limit. */
export const WS_CLOSE_POLICY_VIOLATION = 1008;
/** RFC 6455 Going Away — used during graceful room settling/shutdown. */
export const WS_CLOSE_GOING_AWAY = 1001;

/**
 * Authoritative server-side WebSocket transport for one room, adapting Bun's native
 * `ServerWebSocket` to `@takten/net`'s `Transport` with exact `getBufferedAmount()`
 * backpressure reporting and per-connection inbound token-bucket rate limiting.
 */
export class ServerWsTransport implements ServerRoomTransport {
  readonly lossy = false;
  private readonly messagesPerSecond: number;
  private readonly burst: number;
  private readonly now: () => number;
  private nextPeerId: PeerId = 1;
  private readonly peersById = new Map<PeerId, ConnectedPeer>();
  private readonly peersBySocket = new WeakMap<ServerSocketLike, ConnectedPeer>();
  private readonly listeners = new Set<(event: TransportEvent) => void>();
  private closed = false;

  constructor(_roomId: string, rateLimit: WsRateLimitOptions = {}) {
    this.messagesPerSecond = rateLimit.messagesPerSecond ?? DEFAULT_MESSAGES_PER_SECOND;
    this.burst = rateLimit.burst ?? DEFAULT_BURST;
    this.now = rateLimit.now ?? Date.now;
  }

  /** Attaches an upgraded `ServerWebSocket` with its server-verified `PeerAuth` and emits `connect`. */
  attachSocket(socket: ServerSocketLike, auth: PeerAuth): PeerId | undefined {
    if (this.closed) {
      socket.close(WS_CLOSE_GOING_AWAY, "room closed");
      return undefined;
    }
    const peer = this.nextPeerId++;
    const entry: ConnectedPeer = {
      peer,
      socket,
      auth,
      queued: false,
      bucket: {
        tokens: this.burst,
        lastRefillMs: this.now(),
      },
    };
    this.peersById.set(peer, entry);
    this.peersBySocket.set(socket, entry);
    this.emit({ type: "connect", peer });
    return peer;
  }

  /** Handles an inbound binary frame from a connected `ServerWebSocket`, applying token-bucket rate limiting. */
  handleMessage(socket: ServerSocketLike, data: Uint8Array | ArrayBuffer | string): void {
    if (this.closed) return;
    const entry = this.peersBySocket.get(socket);
    if (!entry) return;

    if (!this.consumeToken(entry.bucket)) {
      log.warn("ws peer exceeded inbound rate limit");
      this.dropPeer(entry, WS_CLOSE_POLICY_VIOLATION, "rate limit exceeded");
      return;
    }

    if (typeof data === "string") {
      // Game wire frames are binary; reject unexpected text frames politely as policy violation.
      log.warn("ws peer sent unexpected text frame");
      this.dropPeer(entry, WS_CLOSE_POLICY_VIOLATION, "binary frames required");
      return;
    }

    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    if (!bytes.length || bytes.length > 8192) {
      this.dropPeer(entry, 1009, "invalid room message size");
      return;
    }
    this.emit({ type: "message", peer: entry.peer, bytes });
  }

  /** Handles a socket close event from Bun's WebSocket runtime. */
  handleClose(socket: ServerSocketLike, code: number, reason: string): void {
    const entry = this.peersBySocket.get(socket);
    if (!entry) return;
    this.peersBySocket.delete(socket);
    this.peersById.delete(entry.peer);
    if (!this.closed) {
      this.emit({
        type: "disconnect",
        peer: entry.peer,
        reason: reason || `closed (${code})`,
      });
    }
  }

  resolvePeerAuth(peer: PeerId): PeerAuth | undefined {
    return this.peersById.get(peer)?.auth;
  }

  send(peer: PeerId, bytes: Uint8Array, _reliable: boolean): SendResult {
    if (this.closed) return "closed";
    const entry = this.peersById.get(peer);
    if (!entry) return "closed";
    if (!bytes.length || entry.queued) return "dropped";
    try {
      const result = entry.socket.sendBinary(bytes);
      if (this.peersById.get(peer) !== entry) return "closed";
      if (result > 0) return "accepted";
      if (result !== -1) return "dropped";
      entry.queued = true;
      return "queued";
    } catch {
      this.dropPeer(entry, WS_CLOSE_GOING_AWAY, "send failed");
      return "closed";
    }
  }

  handleDrain(socket: ServerSocketLike) {
    const entry = this.peersBySocket.get(socket);
    if (entry) entry.queued = false;
  }

  isBackpressured(peer: PeerId) {
    return this.peersById.get(peer)?.queued === true;
  }

  waitingBytes(peer: PeerId): number | undefined {
    return this.peersById.get(peer)?.socket.getBufferedAmount();
  }

  disconnect(peer: PeerId, reason: string): void {
    const entry = this.peersById.get(peer);
    if (!entry) return;
    this.dropPeer(entry, WS_CLOSE_POLICY_VIOLATION, reason);
  }

  onEvent(listener: (event: TransportEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  broadcastClose(code: number, reason: string): void {
    const safeReason = truncateCloseReason(reason);
    const snapshot = Array.from(this.peersById.values());

    // Phase 1: Detach and close 100% of sockets BEFORE invoking any listener callback
    for (const entry of snapshot) {
      this.peersBySocket.delete(entry.socket);
      this.peersById.delete(entry.peer);
      try {
        entry.socket.close(code, safeReason);
      } catch {
        // Ignore already-closed sockets during shutdown.
      }
    }

    // Phase 2: Notify listeners with per-peer & per-listener fault isolation
    if (!this.closed) {
      const listenerSnapshot = Array.from(this.listeners);
      for (const entry of snapshot) {
        const event: TransportEvent = {
          type: "disconnect",
          peer: entry.peer,
          reason: safeReason,
        };
        for (const listener of listenerSnapshot) {
          try {
            listener(event);
          } catch {
            log.error("wsTransport broadcastClose listener threw");
          }
        }
      }
    }
  }

  close(reason = "transport closed"): void {
    if (this.closed) return;
    this.closed = true;
    const safeReason = truncateCloseReason(reason);
    for (const entry of Array.from(this.peersById.values())) {
      this.peersBySocket.delete(entry.socket);
      this.peersById.delete(entry.peer);
      try {
        entry.socket.close(WS_CLOSE_GOING_AWAY, safeReason);
      } catch {
        // Ignore already-closed sockets during shutdown.
      }
    }
    this.emit({ type: "close", reason: safeReason });
    this.listeners.clear();
  }

  private consumeToken(bucket: TokenBucket): boolean {
    const nowMs = this.now();
    const elapsedSec = Math.max(0, (nowMs - bucket.lastRefillMs) / 1000);
    bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSec * this.messagesPerSecond);
    bucket.lastRefillMs = nowMs;
    if (bucket.tokens < 1) return false;
    bucket.tokens -= 1;
    return true;
  }

  private dropPeer(entry: ConnectedPeer, code: number, reason: string): void {
    if (!this.peersById.has(entry.peer)) return;
    this.peersById.delete(entry.peer);
    this.peersBySocket.delete(entry.socket);
    const safeReason = truncateCloseReason(reason);
    try {
      entry.socket.close(code, safeReason);
    } catch {
      // Ignore already-closed sockets.
    }
    if (!this.closed) {
      this.emit({ type: "disconnect", peer: entry.peer, reason: safeReason });
    }
  }

  private emit(event: TransportEvent): void {
    for (const listener of Array.from(this.listeners)) {
      listener(event);
    }
  }
}
