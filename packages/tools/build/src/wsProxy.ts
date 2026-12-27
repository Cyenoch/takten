import { createHash, randomBytes } from "node:crypto";
import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import type { Socket as NetSocket } from "node:net";
import {
  acceptSocketUpgrade,
  isValidWsSubprotocolToken,
  type EffectSocket,
  type EffectSocketUpgrade,
} from "@takten/tools-host";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const WS_UPGRADE_TIMEOUT_MS = 5_000;
export const WS_NON_101_MAX_BODY_BYTES = 16 * 1024;
export const WS_PRE_OPEN_MAX_FRAMES = 64;
export const WS_PRE_OPEN_MAX_BYTES = 256 * 1024;
const WS_MAX_FRAME_PAYLOAD_BYTES = 16 * 1024 * 1024;

const FORWARDED_REQUEST_HEADERS = new Set([
  "origin",
  "sec-websocket-protocol",
  "cookie",
  "authorization",
  "user-agent",
  "accept-language",
]);

function isValidWireCloseCode(code: number | undefined): code is number {
  if (code === undefined || !Number.isInteger(code)) return false;
  if (code === 1000) return true;
  if (code < 1001 || code > 4999) return false;
  return code !== 1004 && code !== 1005 && code !== 1006 && code !== 1015;
}

function parseProtocolTokens(rawHeader: string | null): {
  readonly tokens: Set<string>;
  readonly valid: boolean;
} {
  const tokens = new Set<string>();
  if (rawHeader === null) return { tokens, valid: true };
  for (const part of rawHeader.split(",")) {
    const trimmed = part.trim();
    if (trimmed.length === 0) continue;
    if (!isValidWsSubprotocolToken(trimmed)) {
      return { tokens, valid: false };
    }
    tokens.add(trimmed);
  }
  return { tokens, valid: true };
}

function unavailableWsResponse(status: 502 | 503): Response {
  return Response.json(
    { error: "upstream_ws_unavailable", retryAfterMs: 250 },
    {
      status,
      headers: {
        "Retry-After": "1",
        "Cache-Control": "no-store",
      },
    },
  );
}

function invalidHandshakeResponse(error: string): Response {
  return Response.json(
    { error },
    {
      status: 502,
      headers: { "Cache-Control": "no-store" },
    },
  );
}

function encodeMaskedWsFrame(opcode: number, payload: Uint8Array): Buffer {
  const len = payload.byteLength;
  let headerLen = 2 + 4;
  if (len >= 126 && len <= 0xffff) headerLen += 2;
  else if (len > 0xffff) headerLen += 8;

  const out = Buffer.allocUnsafe(headerLen + len);
  out[0] = 0x80 | (opcode & 0x0f);
  let offset = 2;
  if (len < 126) {
    out[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    out[1] = 0x80 | 126;
    out.writeUInt16BE(len, 2);
    offset = 4;
  } else {
    out[1] = 0x80 | 127;
    out.writeBigUInt64BE(BigInt(len), 2);
    offset = 10;
  }

  const mask = randomBytes(4);
  mask.copy(out, offset);
  offset += 4;

  for (let i = 0; i < len; i++) {
    out[offset + i] = payload[i]! ^ mask[i & 3]!;
  }
  return out;
}

function encodeClosePayload(code?: number, reason?: string): Uint8Array {
  if (!isValidWireCloseCode(code)) return new Uint8Array(0);
  let reasonBytes: Buffer = Buffer.alloc(0);
  if (reason) {
    const raw = Buffer.from(reason, "utf8");
    if (raw.byteLength <= 123) {
      reasonBytes = raw;
    } else {
      let usedBytes = 0;
      let usedUnits = 0;
      for (const ch of reason) {
        const chBytes = Buffer.byteLength(ch, "utf8");
        if (usedBytes + chBytes > 123) break;
        usedBytes += chBytes;
        usedUnits += ch.length;
      }
      reasonBytes = Buffer.from(reason.slice(0, usedUnits), "utf8");
    }
  }
  const out = Buffer.allocUnsafe(2 + reasonBytes.byteLength);
  out.writeUInt16BE(code, 0);
  if (reasonBytes.byteLength > 0) reasonBytes.copy(out, 2);
  return out;
}

function toArrayBufferUint8(view: Uint8Array): Uint8Array<ArrayBuffer> {
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy;
}

type BufferedEvent =
  | {
      readonly kind: "message";
      readonly payload: string | Uint8Array<ArrayBuffer>;
      readonly bytes: number;
    }
  | { readonly kind: "close"; readonly code: number; readonly reason: string };

/**
 * Bidirectional RFC 6455 loopback bridge between a raw `node:http` upgraded `NetSocket`
 * and an `EffectSocket`, enforcing a bounded `preOpenBuffer` (64 frames / 256 KiB).
 */
export class WsUpstreamBridge {
  private readonly rawSocket: NetSocket;
  private readonly onDispose: () => void;
  private readonly utf8 = new TextDecoder("utf-8", { fatal: true });
  private rxBuffer: Buffer = Buffer.alloc(0);
  private fragOpcode: number | undefined;
  private fragChunks: Buffer[] = [];
  private fragTotalBytes = 0;

  private readonly preOpenBuffer: BufferedEvent[] = [];
  private preOpenBytes = 0;
  private preOpenOverflowed = false;

  private clientSocket: EffectSocket<WsUpstreamBridge> | undefined;
  private closed = false;
  private upstreamCloseSent = false;

  constructor(rawSocket: NetSocket, head: Buffer, onDispose: () => void) {
    this.rawSocket = rawSocket;
    this.onDispose = onDispose;
    this.rawSocket.setNoDelay(true);

    this.rawSocket.on("data", (chunk: Buffer) => {
      this.feedRx(chunk);
    });
    this.rawSocket.on("close", () => {
      this.handleUpstreamDrop(1001, "upstream closed");
    });
    this.rawSocket.on("error", () => {
      this.handleUpstreamDrop(1011, "upstream socket error");
    });

    if (head.byteLength > 0) {
      this.feedRx(head);
    }
  }

  get isOpen(): boolean {
    return !this.closed && this.clientSocket !== undefined && !this.rawSocket.destroyed;
  }

  attachClient(socket: EffectSocket<WsUpstreamBridge>): void {
    if (this.closed) {
      try {
        socket.close(1001, "upstream closed");
      } catch {
        // Ignore close error on closed socket.
      }
      return;
    }
    if (this.preOpenOverflowed) {
      this.destroy();
      try {
        socket.close(1009, "Pre-open WebSocket buffer overflow");
      } catch {
        // Ignore close error.
      }
      return;
    }
    this.clientSocket = socket;
    for (const item of this.preOpenBuffer) {
      if (item.kind === "message") {
        socket.send(item.payload);
      } else {
        this.closed = true;
        this.onDispose();
        this.destroyRawSocket();
        if (isValidWireCloseCode(item.code)) {
          socket.close(item.code, item.reason);
        } else {
          socket.close();
        }
        break;
      }
    }
    this.preOpenBuffer.length = 0;
    this.preOpenBytes = 0;
  }

  sendToUpstream(message: string | Uint8Array): void {
    if (this.closed || this.rawSocket.destroyed || !this.rawSocket.writable) return;
    const frame =
      typeof message === "string"
        ? encodeMaskedWsFrame(0x1, Buffer.from(message, "utf8"))
        : encodeMaskedWsFrame(0x2, message);
    if (this.rawSocket.writableLength + frame.byteLength > WS_MAX_FRAME_PAYLOAD_BYTES) {
      this.handleUpstreamDrop(1009, "Upstream WebSocket write backpressure limit exceeded");
      return;
    }
    try {
      this.rawSocket.write(frame);
    } catch {
      this.handleUpstreamDrop(1011, "upstream write error");
    }
  }

  closeFromClient(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = true;
    this.onDispose();
    if (!this.upstreamCloseSent && !this.rawSocket.destroyed && this.rawSocket.writable) {
      this.upstreamCloseSent = true;
      let finalized = false;
      const finalizeDestroy = () => {
        if (finalized) return;
        finalized = true;
        clearTimeout(fallbackTimer);
        this.destroyRawSocket();
      };
      const fallbackTimer = setTimeout(finalizeDestroy, 100);
      fallbackTimer.unref?.();
      try {
        this.rawSocket.write(encodeMaskedWsFrame(0x8, encodeClosePayload(code, reason)));
        this.rawSocket.end(finalizeDestroy);
        return;
      } catch {
        clearTimeout(fallbackTimer);
      }
    }
    this.destroyRawSocket();
  }

  closeFromReload(): void {
    this.closeFromDisconnect("server restarting");
  }

  closeFromDisconnect(reason = "peer disconnected"): void {
    if (this.closed) return;
    this.closed = true;
    this.onDispose();
    this.preOpenBuffer.length = 0;
    this.preOpenBytes = 0;
    this.destroyRawSocket();
    if (this.clientSocket) {
      try {
        this.clientSocket.close(1001, reason);
      } catch {
        // Ignore close errors.
      }
    }
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.onDispose();
    this.preOpenBuffer.length = 0;
    this.preOpenBytes = 0;
    this.destroyRawSocket();
  }

  private destroyRawSocket(): void {
    if (!this.rawSocket.destroyed) {
      this.rawSocket.destroy();
    }
  }

  private emitToClient(event: BufferedEvent): void {
    if (this.closed) return;
    if (this.clientSocket) {
      if (event.kind === "message") {
        this.clientSocket.send(event.payload);
      } else {
        this.closed = true;
        this.onDispose();
        this.destroyRawSocket();
        if (isValidWireCloseCode(event.code)) {
          this.clientSocket.close(event.code, event.reason);
        } else {
          this.clientSocket.close();
        }
      }
      return;
    }

    if (event.kind === "message") {
      if (
        this.preOpenBuffer.length >= WS_PRE_OPEN_MAX_FRAMES ||
        this.preOpenBytes + event.bytes > WS_PRE_OPEN_MAX_BYTES
      ) {
        this.preOpenOverflowed = true;
        this.preOpenBuffer.length = 0;
        this.preOpenBytes = 0;
        this.destroyRawSocket();
        return;
      }
      this.preOpenBytes += event.bytes;
    }
    this.preOpenBuffer.push(event);
  }

  private handleUpstreamDrop(code: number, reason: string): void {
    if (this.closed) return;
    if (this.clientSocket) {
      this.closed = true;
      this.onDispose();
      this.destroyRawSocket();
      try {
        if (isValidWireCloseCode(code)) {
          this.clientSocket.close(code, reason);
        } else {
          this.clientSocket.close();
        }
      } catch {
        // Ignore close error on already-closed client.
      }
    } else {
      // Queue close so `attachClient` delivers it after flushing any buffered frames.
      const alreadyHasClose = this.preOpenBuffer.some((ev) => ev.kind === "close");
      if (!alreadyHasClose) {
        this.preOpenBuffer.push({ kind: "close", code, reason });
      }
      this.destroyRawSocket();
    }
  }

  private feedRx(chunk: Buffer): void {
    if (this.closed || this.preOpenOverflowed || chunk.byteLength === 0) return;
    this.rxBuffer = this.rxBuffer.byteLength === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk]);

    while (this.rxBuffer.byteLength >= 2 && !this.closed && !this.preOpenOverflowed) {
      const b0 = this.rxBuffer[0]!;
      const b1 = this.rxBuffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      if (rsv !== 0) {
        this.handleUpstreamDrop(1002, "unexpected WebSocket RSV bits");
        return;
      }

      const masked = (b1 & 0x80) !== 0;
      if (masked) {
        this.handleUpstreamDrop(1002, "unexpected masked WebSocket frame from server");
        return;
      }
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (this.rxBuffer.byteLength < 4) return;
        payloadLen = this.rxBuffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (this.rxBuffer.byteLength < 10) return;
        const bigLen = this.rxBuffer.readBigUInt64BE(2);
        if (bigLen >> 63n !== 0n) {
          this.handleUpstreamDrop(1002, "invalid 64-bit WebSocket payload length");
          return;
        }
        if (bigLen > BigInt(WS_MAX_FRAME_PAYLOAD_BYTES)) {
          this.handleUpstreamDrop(1009, "WebSocket frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }
      if (payloadLen > WS_MAX_FRAME_PAYLOAD_BYTES) {
        this.handleUpstreamDrop(1009, "WebSocket frame too large");
        return;
      }
      const totalFrameLen = offset + payloadLen;
      if (this.rxBuffer.byteLength < totalFrameLen) return;

      const payload: Buffer = this.rxBuffer.subarray(offset, totalFrameLen);
      const remaining = this.rxBuffer.subarray(totalFrameLen);
      this.rxBuffer = remaining.byteLength === 0 ? Buffer.alloc(0) : remaining;

      if (opcode >= 0x8) {
        if (!fin || payloadLen > 125) {
          this.handleUpstreamDrop(1002, "invalid WebSocket control frame");
          return;
        }
        if (opcode === 0x8) {
          if (payload.byteLength === 1) {
            this.handleUpstreamDrop(1002, "invalid 1-byte WebSocket close frame");
            return;
          }
          // `1005` represents an empty 0-byte Close payload internally (`isValidWireCloseCode(1005)` is false -> `socket.close()`).
          let closeCode = 1005;
          let closeReason = "";
          if (payload.byteLength >= 2) {
            closeCode = payload.readUInt16BE(0);
            if (!isValidWireCloseCode(closeCode)) {
              this.handleUpstreamDrop(1002, `invalid WebSocket close code ${closeCode}`);
              return;
            }
            if (payload.byteLength > 2) {
              try {
                closeReason = new TextDecoder("utf-8", { fatal: true }).decode(payload.subarray(2));
              } catch {
                this.handleUpstreamDrop(1007, "invalid UTF-8 in WebSocket close reason");
                return;
              }
            }
          }
          if (!this.upstreamCloseSent && !this.rawSocket.destroyed && this.rawSocket.writable) {
            this.upstreamCloseSent = true;
            try {
              this.rawSocket.write(
                encodeMaskedWsFrame(
                  0x8,
                  payload.byteLength === 0 ? new Uint8Array(0) : encodeClosePayload(closeCode),
                ),
              );
            } catch {
              // Ignore echo errors.
            }
          }
          this.emitToClient({ kind: "close", code: closeCode, reason: closeReason });
          return;
        }
        if (opcode === 0x9) {
          // Ping -> reply with masked Pong.
          if (!this.rawSocket.destroyed && this.rawSocket.writable) {
            try {
              this.rawSocket.write(encodeMaskedWsFrame(0x0a, payload));
            } catch {
              // Ignore write error.
            }
          }
          continue;
        }
        if (opcode === 0x0a) {
          continue;
        }
        this.handleUpstreamDrop(1002, `unsupported WebSocket control opcode ${opcode}`);
        return;
      }

      if (opcode === 0x0) {
        if (this.fragOpcode === undefined) {
          this.handleUpstreamDrop(1002, "unexpected WebSocket continuation frame");
          return;
        }
        this.fragTotalBytes += payload.byteLength;
        if (this.fragTotalBytes > WS_MAX_FRAME_PAYLOAD_BYTES) {
          this.handleUpstreamDrop(1009, "WebSocket fragmented message too large");
          return;
        }
        this.fragChunks.push(Buffer.from(payload));
        if (!fin) continue;
        const full = Buffer.concat(this.fragChunks);
        const messageOpcode = this.fragOpcode;
        this.fragOpcode = undefined;
        this.fragChunks = [];
        this.fragTotalBytes = 0;
        this.dispatchDataMessage(messageOpcode, full);
      } else if (opcode === 0x1 || opcode === 0x2) {
        if (this.fragOpcode !== undefined) {
          this.handleUpstreamDrop(1002, "interleaved WebSocket data frame");
          return;
        }
        if (!fin) {
          this.fragOpcode = opcode;
          this.fragChunks = [Buffer.from(payload)];
          this.fragTotalBytes = payload.byteLength;
          continue;
        }
        this.dispatchDataMessage(opcode, payload);
      } else {
        this.handleUpstreamDrop(1002, `unsupported WebSocket opcode ${opcode}`);
        return;
      }
    }
  }

  private dispatchDataMessage(opcode: number, payload: Buffer): void {
    if (opcode === 0x1) {
      let text: string;
      try {
        text = this.utf8.decode(payload);
      } catch {
        this.handleUpstreamDrop(1007, "invalid UTF-8 in WebSocket text frame");
        return;
      }
      this.emitToClient({ kind: "message", payload: text, bytes: payload.byteLength });
      return;
    }
    this.emitToClient({
      kind: "message",
      payload: toArrayBufferUint8(payload),
      bytes: payload.byteLength,
    });
  }
}

export interface UpgradeUpstreamWsOptions {
  readonly request: Request;
  readonly upstreamOrigin: string;
  readonly omitCookies?: boolean;
  /** Optional rewritten upstream path + query (defaults to incoming pathname + search). */
  readonly upstreamPath?: string;
  readonly isStale: () => boolean;
  readonly signal: AbortSignal;
  /** A 101 with an invalid accept key or protocol, distinct from a refused or interrupted upgrade. */
  readonly onInvalidUpgrade?: () => void;
  readonly registerBridge: (
    bridge: WsUpstreamBridge,
    protocol: string | undefined,
    headers: IncomingMessage["headers"],
  ) => boolean | Promise<boolean>;
  readonly unregisterBridge: (bridge: WsUpstreamBridge) => void;
  readonly timeoutMs?: number;
}

/**
 * Issues a single HTTP/1.1 `Upgrade: websocket` request over `node:http` to the upstream backend:
 * - Non-`101` responses are bounded-read (`<= 16 KiB`) and returned verbatim with allowlisted headers (zero double-hit on one-time `jti` tickets).
 * - Unreachable / timed-out / reloading upstreams return sanitized `502` or `503` JSON.
 * - `101` responses validate `Sec-WebSocket-Accept` and `Sec-WebSocket-Protocol` subset, returning `acceptSocketUpgrade(bridge, { protocol })`.
 */
export function upgradeUpstreamWebSocket({
  request,
  upstreamOrigin,
  omitCookies,
  upstreamPath,
  isStale,
  signal,
  onInvalidUpgrade,
  registerBridge,
  unregisterBridge,
  timeoutMs = WS_UPGRADE_TIMEOUT_MS,
}: UpgradeUpstreamWsOptions): Promise<EffectSocketUpgrade<WsUpstreamBridge> | Response> {
  if (signal.aborted || isStale()) {
    return Promise.resolve(unavailableWsResponse(503));
  }

  let incoming: URL;
  let upstream: URL;
  try {
    incoming = new URL(request.url);
    upstream = new URL(upstreamOrigin);
  } catch {
    return Promise.resolve(unavailableWsResponse(502));
  }

  const wsKey = randomBytes(16).toString("base64");
  const expectedAccept = createHash("sha1")
    .update(wsKey + WS_MAGIC_GUID)
    .digest("base64");
  const { tokens: proposedProtocols, valid: validClientProtocols } = parseProtocolTokens(
    request.headers.get("sec-websocket-protocol"),
  );
  if (!validClientProtocols) {
    return Promise.resolve(invalidHandshakeResponse("invalid_ws_protocol"));
  }

  const outHeaders: Record<string, string> = {
    Host: upstream.host,
    Connection: "Upgrade",
    Upgrade: "websocket",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": wsKey,
  };
  for (const [key, value] of request.headers) {
    const lower = key.toLowerCase();
    if (omitCookies && lower === "cookie") continue;
    if (lower === "sec-websocket-extensions") continue;
    if (lower.startsWith("x-takten-dev-") || lower.startsWith("x-takten-room-")) continue;
    if (FORWARDED_REQUEST_HEADERS.has(lower) || lower.startsWith("x-")) {
      outHeaders[key] = value;
    }
  }

  return new Promise((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let req: ClientRequest | undefined;
    let opening: WsUpstreamBridge | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      signal.removeEventListener("abort", onAbort);
    };

    const finish = (result: EffectSocketUpgrade<WsUpstreamBridge> | Response) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (result instanceof Response) opening?.destroy();
      resolvePromise(result);
    };

    const onAbort = () => {
      req?.destroy();
      finish(unavailableWsResponse(503));
    };

    if (signal.aborted || isStale()) {
      finish(unavailableWsResponse(503));
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });

    const targetPath =
      upstreamPath !== undefined
        ? upstreamPath.replace(/^\/+/, "/")
        : `${incoming.pathname.replace(/^\/+/, "/")}${incoming.search}`;
    try {
      req = httpRequest({
        hostname: upstream.hostname.replace(/^\[|\]$/g, ""),
        port: Number(upstream.port || 80),
        path: targetPath,
        method: "GET",
        headers: outHeaders,
      });
    } catch {
      finish(unavailableWsResponse(502));
      return;
    }

    timer = setTimeout(() => {
      req?.destroy();
      finish(unavailableWsResponse(502));
    }, timeoutMs);

    req.on("response", (res: IncomingMessage) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let truncated = false;

      const buildPassthroughResponse = () => {
        const status =
          typeof res.statusCode === "number" && res.statusCode >= 200 && res.statusCode <= 599
            ? res.statusCode
            : 502;
        const headers = new Headers();
        const contentType = res.headers["content-type"];
        if (typeof contentType === "string" && contentType.length > 0) {
          headers.set("Content-Type", contentType);
        }
        const retryAfter = res.headers["retry-after"];
        if (typeof retryAfter === "string" && retryAfter.length > 0) {
          headers.set("Retry-After", retryAfter);
        }
        const cacheControl = res.headers["cache-control"];
        headers.set(
          "Cache-Control",
          typeof cacheControl === "string" && cacheControl.length > 0 ? cacheControl : "no-store",
        );
        const emptyBodyStatus = status === 204 || status === 205 || status === 304;
        const body = emptyBodyStatus || chunks.length === 0 ? null : Buffer.concat(chunks);
        // Set `settled = true` via `finish(...)` BEFORE destroying the stream so any synchronous `"error"` never overrides the passthrough response.
        finish(new Response(body, { status, headers }));
        res.destroy();
        req?.destroy();
      };

      res.on("data", (chunk: Buffer) => {
        if (truncated || settled) return;
        const remaining = WS_NON_101_MAX_BODY_BYTES - totalBytes;
        if (chunk.byteLength > remaining) {
          if (remaining > 0) {
            chunks.push(chunk.subarray(0, remaining));
            totalBytes += remaining;
          }
          truncated = true;
          buildPassthroughResponse();
          return;
        }
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      });
      res.on("end", () => {
        if (!settled) buildPassthroughResponse();
      });
      res.on("error", () => {
        if (settled) return;
        finish(unavailableWsResponse(502));
        res.destroy();
        req?.destroy();
      });
    });

    req.on("upgrade", (res: IncomingMessage, rawSocket: NetSocket, head: Buffer) => {
      if (settled || signal.aborted || isStale()) {
        rawSocket.destroy();
        finish(unavailableWsResponse(503));
        return;
      }

      const invalidUpgrade = (reason: string) => {
        rawSocket.destroy();
        finish(invalidHandshakeResponse(reason));
        onInvalidUpgrade?.();
      };
      if (res.headers["sec-websocket-accept"] !== expectedAccept)
        return invalidUpgrade("upstream_ws_invalid_handshake");

      const rawProto = res.headers["sec-websocket-protocol"];
      let negotiatedProtocol: string | undefined;
      if (rawProto !== undefined) {
        if (typeof rawProto !== "string") return invalidUpgrade("upstream_ws_invalid_protocol");
        const trimmed = rawProto.trim();
        if (
          trimmed.length === 0 ||
          !isValidWsSubprotocolToken(trimmed) ||
          !proposedProtocols.has(trimmed)
        ) {
          return invalidUpgrade("upstream_ws_invalid_protocol");
        }
        negotiatedProtocol = trimmed;
      }

      const bridge = new WsUpstreamBridge(rawSocket, head, () => unregisterBridge(bridge));
      opening = bridge;
      const complete = (accepted: boolean) => {
        if (settled) return;
        if (!accepted || signal.aborted || isStale()) return finish(unavailableWsResponse(503));
        finish(acceptSocketUpgrade(bridge, { protocol: negotiatedProtocol }));
      };
      const accepted = registerBridge(bridge, negotiatedProtocol, res.headers);
      if (typeof accepted === "boolean") return complete(accepted);
      // Keep the original upgrade deadline and abort handler until registration succeeds.
      const dropped = () => finish(unavailableWsResponse(502));
      rawSocket.once("close", dropped);
      accepted.then((ok) => {
        rawSocket.off("close", dropped);
        complete(ok && !rawSocket.destroyed);
      }, dropped);
    });

    req.on("error", () => {
      if (settled) return;
      finish(unavailableWsResponse(isStale() || signal.aborted ? 503 : 502));
    });

    req.end();
  });
}
