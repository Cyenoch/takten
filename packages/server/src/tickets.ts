import { Redacted } from "effect";

import {
  constantTimeEqual,
  decodeUtf8Strict,
  fromBase64Url,
  hmacSha256Bytes,
  randomUUID,
  toBase64Url,
  verifyHmacSha256WebCrypto,
} from "./crypto";
import { TicketError } from "./errors";
import { decodePositiveUint64String, encodePositiveUint64String } from "./u64Codec";

export const DEFAULT_TICKET_TTL_MS = 30_000;
const TICKET_PROTOCOL_PREFIX = "ticket.";

export interface JoinTicketPayload {
  readonly jti: string;
  readonly roomId: string;
  /** Un-reusable room instance identity preventing tickets from crossing into recreated rooms with the same `roomId`. */
  readonly roomInstanceId: string;
  /** V2 room incarnation identity (defaults to `roomInstanceId` in bundled mode). */
  readonly roomIncarnation: string;
  /** V2 monotonic positive `u64` fence epoch (`[1n, 2^64 - 1]`), wire-encoded as canonical decimal string. */
  readonly fenceEpoch: bigint;
  /** True when `fenceEpoch` was explicitly bound at issuance (`issueJoinTicket` / V2 split mode). */
  readonly fenceBound?: boolean;
  /** V2 authoritative room owner server ID (defaults to `"bundled"` in single-node mode). */
  readonly ownerServerId: string;
  /** V2 monotonic positive `u64` owner generation (`[1n, 2^64 - 1]`), wire-encoded as canonical decimal string. */
  readonly ownerGen: bigint;
  /** V2 match identity (defaults to `roomInstanceId`). */
  readonly matchId: string;
  /** Monotonic positive connection generation (`>= 1`). */
  readonly connectionGen: number;
  readonly playerId: string;
  readonly role: "player" | "spectator";
  readonly seat?: number;
  readonly iat: number;
  readonly exp: number;
}

interface JoinTicketWirePayload {
  readonly jti: string;
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly roomIncarnation: string;
  readonly fenceEpoch: string;
  readonly fenceBound?: boolean;
  readonly ownerServerId: string;
  readonly ownerGen: string;
  readonly matchId: string;
  readonly connectionGen: number;
  readonly playerId: string;
  readonly role: "player" | "spectator";
  readonly seat?: number;
  readonly iat: number;
  readonly exp: number;
}

export interface IssueTicketInput {
  readonly roomId: string;
  readonly roomInstanceId: string;
  readonly roomIncarnation?: string;
  readonly fenceEpoch?: bigint;
  readonly ownerServerId?: string;
  readonly ownerGen?: bigint;
  readonly matchId?: string;
  readonly connectionGen?: number;
  readonly playerId: string;
  readonly role: "player" | "spectator";
  readonly seat?: number;
  readonly ttlMs?: number;
  readonly expiresAtMs?: number;
}

export interface ExpectedTicketFence {
  readonly roomIncarnation?: string;
  readonly fenceEpoch?: bigint;
  readonly ownerServerId?: string;
  readonly ownerGen?: bigint;
  /** Only skip `fenceEpoch` check when a V1 direct test caller omitted `fenceEpoch` in `tickets.issue`. */
  readonly allowUnboundV1Ticket?: boolean;
}

export interface IssuedTicket {
  readonly token: string;
  readonly payload: JoinTicketPayload;
}

export interface TicketAuthorityOptions {
  readonly secret: string | Redacted.Redacted<string>;
  /** Default ticket lifetime in milliseconds (default `30_000`). */
  readonly ttlMs?: number;
  /** Monotonic/wall clock in milliseconds (default `Date.now`). */
  readonly now?: () => number;
}

export type TicketConsumeResult =
  | { readonly ok: true; readonly payload: JoinTicketPayload }
  | { readonly ok: false; readonly error: TicketError };

export interface TicketAuthority {
  /** Issues a short-lived HMAC-SHA256 signed join ticket bound to the V2 5-tuple `(roomId, roomIncarnation, fenceEpoch, ownerServerId, ownerGen)` with a unique `jti`. */
  issue(input: IssueTicketInput): IssuedTicket;
  /**
   * Synchronously verifies signature, expiry, `roomId`, `roomInstanceId`, optional V2 5-tuple fence claims,
   * and atomically consumes `jti`.
   */
  consumeSync(
    token: string,
    expectedRoomId: string,
    expectedRoomInstanceId: string,
    expectedFence?: ExpectedTicketFence,
  ): TicketConsumeResult;
  /** Current number of tracked non-expired consumed `jti` entries (useful for diagnostics/tests). */
  readonly consumedCount: number;
}

function decodeTicketPayloadSegment(
  payloadB64: string,
):
  | { readonly ok: true; readonly payload: JoinTicketPayload }
  | { readonly ok: false; readonly error: TicketError } {
  const decodedBuf = fromBase64Url(payloadB64);
  if (!decodedBuf) {
    return {
      ok: false,
      error: new TicketError({ reason: "malformed", detail: "invalid base64url payload" }),
    };
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(decodeUtf8Strict(decodedBuf));
  } catch {
    return {
      ok: false,
      error: new TicketError({ reason: "malformed", detail: "invalid ticket JSON" }),
    };
  }
  const parsed = decodeWirePayload(rawJson);
  if (!parsed) {
    return {
      ok: false,
      error: new TicketError({
        reason: "malformed",
        detail: "missing or non-canonical ticket fields",
      }),
    };
  }
  return { ok: true, payload: parsed };
}

/**
 * Verifies a signed room join ticket asynchronously using standard Web Crypto (`crypto.subtle`)
 * without consuming a `jti` (callers enforce single-use replay tracking at their boundary).
 */
export async function verifyRoomTicket(options: {
  readonly token: string;
  readonly secret: string | Redacted.Redacted<string>;
  readonly expectedRoomId: string;
  readonly expectedRoomInstanceId?: string;
  readonly expectedFence?: ExpectedTicketFence;
  readonly nowMs?: number;
}): Promise<TicketConsumeResult> {
  const secretKey = Redacted.isRedacted(options.secret)
    ? Redacted.value(options.secret)
    : options.secret;
  if (!secretKey) {
    return {
      ok: false,
      error: new TicketError({
        reason: "invalid_signature",
        detail: "missing ticket signing secret",
      }),
    };
  }
  const nowMs = options.nowMs ?? Date.now();
  const dot = options.token.indexOf(".");
  if (dot <= 0 || dot !== options.token.lastIndexOf(".") || dot === options.token.length - 1) {
    return {
      ok: false,
      error: new TicketError({ reason: "malformed", detail: "malformed join ticket" }),
    };
  }
  const payloadB64 = options.token.slice(0, dot);
  const sigB64 = options.token.slice(dot + 1);
  const providedSig = fromBase64Url(sigB64);
  if (!providedSig || providedSig.byteLength !== 32) {
    return {
      ok: false,
      error: new TicketError({
        reason: "invalid_signature",
        detail: "invalid join ticket signature",
      }),
    };
  }

  const sigValid = await verifyHmacSha256WebCrypto(secretKey, payloadB64, providedSig);
  if (!sigValid) {
    return {
      ok: false,
      error: new TicketError({
        reason: "invalid_signature",
        detail: "invalid join ticket signature",
      }),
    };
  }

  const decoded = decodeTicketPayloadSegment(payloadB64);
  if (!decoded.ok) return decoded;
  const parsed = decoded.payload;

  if (parsed.exp <= nowMs) {
    return {
      ok: false,
      error: new TicketError({ reason: "expired", detail: "join ticket expired" }),
    };
  }
  if (parsed.roomId !== options.expectedRoomId) {
    return {
      ok: false,
      error: new TicketError({
        reason: "wrong_room",
        detail: "join ticket is not valid for this room",
      }),
    };
  }
  if (
    options.expectedRoomInstanceId !== undefined &&
    parsed.roomInstanceId !== options.expectedRoomInstanceId
  ) {
    return {
      ok: false,
      error: new TicketError({
        reason: "wrong_instance",
        detail: "join ticket belongs to a different room instance",
      }),
    };
  }
  if (options.expectedFence !== undefined) {
    const enforceEpoch =
      options.expectedFence.fenceEpoch !== undefined &&
      !(options.expectedFence.allowUnboundV1Ticket === true && parsed.fenceBound === false);
    if (
      (options.expectedFence.roomIncarnation !== undefined &&
        parsed.roomIncarnation !== options.expectedFence.roomIncarnation) ||
      (enforceEpoch && parsed.fenceEpoch !== options.expectedFence.fenceEpoch) ||
      (options.expectedFence.ownerServerId !== undefined &&
        parsed.ownerServerId !== options.expectedFence.ownerServerId) ||
      (options.expectedFence.ownerGen !== undefined &&
        parsed.ownerGen !== options.expectedFence.ownerGen)
    ) {
      return {
        ok: false,
        error: new TicketError({
          reason: "wrong_instance",
          detail: "join ticket 5-tuple fence mismatch",
        }),
      };
    }
  }
  return { ok: true, payload: parsed };
}

function decodeWirePayload(value: unknown): JoinTicketPayload | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const v = value as Record<string, unknown>;
  if (
    typeof v.jti !== "string" ||
    v.jti.length === 0 ||
    typeof v.roomId !== "string" ||
    v.roomId.length === 0 ||
    typeof v.roomInstanceId !== "string" ||
    v.roomInstanceId.length === 0 ||
    typeof v.roomIncarnation !== "string" ||
    v.roomIncarnation.length === 0 ||
    typeof v.ownerServerId !== "string" ||
    v.ownerServerId.length === 0 ||
    typeof v.matchId !== "string" ||
    v.matchId.length === 0 ||
    typeof v.connectionGen !== "number" ||
    !Number.isSafeInteger(v.connectionGen) ||
    v.connectionGen < 1 ||
    typeof v.playerId !== "string" ||
    v.playerId.length === 0 ||
    (v.role !== "player" && v.role !== "spectator") ||
    (v.seat !== undefined &&
      (typeof v.seat !== "number" || !Number.isSafeInteger(v.seat) || v.seat < 0)) ||
    typeof v.iat !== "number" ||
    !Number.isSafeInteger(v.iat) ||
    typeof v.exp !== "number" ||
    !Number.isSafeInteger(v.exp)
  ) {
    return undefined;
  }

  let fenceEpoch: bigint;
  let ownerGen: bigint;
  try {
    fenceEpoch = decodePositiveUint64String(v.fenceEpoch, "fenceEpoch");
    ownerGen = decodePositiveUint64String(v.ownerGen, "ownerGen");
  } catch {
    return undefined;
  }

  if (v.fenceBound !== undefined && typeof v.fenceBound !== "boolean") {
    return undefined;
  }

  return {
    jti: v.jti,
    roomId: v.roomId,
    roomInstanceId: v.roomInstanceId,
    roomIncarnation: v.roomIncarnation,
    fenceEpoch,
    ...(v.fenceBound !== undefined && { fenceBound: v.fenceBound }),
    ownerServerId: v.ownerServerId,
    ownerGen,
    matchId: v.matchId,
    connectionGen: v.connectionGen,
    playerId: v.playerId,
    role: v.role,
    ...(v.seat !== undefined && { seat: v.seat }),
    iat: v.iat,
    exp: v.exp,
  };
}

/** Creates an HMAC-SHA256 single-use join ticket authority for authoritative room admission. */
export function createTicketAuthority(options: TicketAuthorityOptions): TicketAuthority {
  const secretKey = Redacted.isRedacted(options.secret)
    ? Redacted.value(options.secret)
    : options.secret;
  if (!secretKey) {
    throw new Error("[server/tickets] signing secret must be a non-empty string");
  }
  const defaultTtlMs = options.ttlMs ?? DEFAULT_TICKET_TTL_MS;
  const now = options.now ?? Date.now;
  /** Maps consumed `jti` -> expiration timestamp (ms) for bounded memory pruning. */
  const consumed = new Map<string, number>();

  const sign = (payloadB64: string): Uint8Array => hmacSha256Bytes(secretKey, payloadB64);

  const pruneExpired = (nowMs: number) => {
    for (const [jti, exp] of consumed) {
      if (exp <= nowMs) consumed.delete(jti);
    }
  };

  return {
    issue(input) {
      const nowMs = Math.trunc(now());
      const ttl = Math.trunc(input.ttlMs ?? defaultTtlMs);
      const fenceBound = input.fenceEpoch !== undefined;
      const fenceEpoch = input.fenceEpoch ?? 1n;
      const ownerGen = input.ownerGen ?? 1n;
      const roomIncarnation = input.roomIncarnation ?? input.roomInstanceId;
      const ownerServerId = input.ownerServerId ?? "bundled";
      const matchId = input.matchId ?? input.roomInstanceId;
      const connectionGen = input.connectionGen ?? 1;
      if (!Number.isSafeInteger(connectionGen) || connectionGen < 1) {
        throw new Error("[server/tickets] connectionGen must be a positive safe integer");
      }

      const wirePayload: JoinTicketWirePayload = {
        jti: randomUUID(),
        roomId: input.roomId,
        roomInstanceId: input.roomInstanceId,
        roomIncarnation,
        fenceEpoch: encodePositiveUint64String(fenceEpoch, "fenceEpoch"),
        fenceBound,
        ownerServerId,
        ownerGen: encodePositiveUint64String(ownerGen, "ownerGen"),
        matchId,
        connectionGen,
        playerId: input.playerId,
        role: input.role,
        ...(input.seat !== undefined && { seat: input.seat }),
        iat: nowMs,
        exp: Math.min(nowMs + ttl, input.expiresAtMs ?? Infinity),
      };

      const payload: JoinTicketPayload = {
        jti: wirePayload.jti,
        roomId: wirePayload.roomId,
        roomInstanceId: wirePayload.roomInstanceId,
        roomIncarnation,
        fenceEpoch,
        fenceBound,
        ownerServerId,
        ownerGen,
        matchId,
        connectionGen,
        playerId: wirePayload.playerId,
        role: wirePayload.role,
        ...(input.seat !== undefined && { seat: input.seat }),
        iat: wirePayload.iat,
        exp: wirePayload.exp,
      };

      const payloadB64 = toBase64Url(JSON.stringify(wirePayload));
      const sigB64 = toBase64Url(sign(payloadB64));
      return { token: `${payloadB64}.${sigB64}`, payload };
    },

    consumeSync(token, expectedRoomId, expectedRoomInstanceId, expectedFence) {
      const nowMs = now();
      pruneExpired(nowMs);

      const dot = token.indexOf(".");
      if (dot <= 0 || dot !== token.lastIndexOf(".") || dot === token.length - 1) {
        return {
          ok: false,
          error: new TicketError({ reason: "malformed", detail: "malformed join ticket" }),
        };
      }
      const payloadB64 = token.slice(0, dot);
      const sigB64 = token.slice(dot + 1);
      const providedSig = fromBase64Url(sigB64);
      const expectedSig = sign(payloadB64);
      if (
        !providedSig ||
        providedSig.byteLength !== expectedSig.byteLength ||
        !constantTimeEqual(providedSig, expectedSig)
      ) {
        return {
          ok: false,
          error: new TicketError({
            reason: "invalid_signature",
            detail: "invalid join ticket signature",
          }),
        };
      }

      const decoded = decodeTicketPayloadSegment(payloadB64);
      if (!decoded.ok) return decoded;
      const parsed = decoded.payload;
      if (parsed.exp <= nowMs) {
        return {
          ok: false,
          error: new TicketError({ reason: "expired", detail: "join ticket expired" }),
        };
      }
      if (parsed.roomId !== expectedRoomId) {
        return {
          ok: false,
          error: new TicketError({
            reason: "wrong_room",
            detail: "join ticket is not valid for this room",
          }),
        };
      }
      if (parsed.roomInstanceId !== expectedRoomInstanceId) {
        return {
          ok: false,
          error: new TicketError({
            reason: "wrong_instance",
            detail: "join ticket belongs to a different room instance",
          }),
        };
      }
      if (expectedFence !== undefined) {
        const enforceEpoch =
          expectedFence.fenceEpoch !== undefined &&
          !(expectedFence.allowUnboundV1Ticket === true && parsed.fenceBound === false);
        if (
          (expectedFence.roomIncarnation !== undefined &&
            parsed.roomIncarnation !== expectedFence.roomIncarnation) ||
          (enforceEpoch && parsed.fenceEpoch !== expectedFence.fenceEpoch) ||
          (expectedFence.ownerServerId !== undefined &&
            parsed.ownerServerId !== expectedFence.ownerServerId) ||
          (expectedFence.ownerGen !== undefined && parsed.ownerGen !== expectedFence.ownerGen)
        ) {
          return {
            ok: false,
            error: new TicketError({
              reason: "wrong_instance",
              detail: "join ticket 5-tuple fence mismatch",
            }),
          };
        }
      }
      if (consumed.has(parsed.jti)) {
        return {
          ok: false,
          error: new TicketError({
            reason: "replayed",
            detail: "join ticket has already been consumed",
          }),
        };
      }
      consumed.set(parsed.jti, parsed.exp);
      return { ok: true, payload: parsed };
    },

    get consumedCount() {
      return consumed.size;
    },
  };
}

/**
 * Extracts a join ticket from a WebSocket upgrade request:
 * prefers `Sec-WebSocket-Protocol` (`ticket.<token>`) and falls back to `?ticket=<token>`.
 * Returns an `acceptedProtocol` to echo when the client offered a non-ticket subprotocol.
 */
export function extractTicketFromUpgrade(request: Request): {
  readonly ticket: string | undefined;
  readonly acceptedProtocol: string | undefined;
} {
  const protocolHeader = request.headers.get("sec-websocket-protocol");
  if (protocolHeader) {
    const parts = protocolHeader
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    let ticket: string | undefined;
    let nonTicketProtocol: string | undefined;
    for (const part of parts) {
      if (part.startsWith(TICKET_PROTOCOL_PREFIX) && ticket === undefined) {
        ticket = part.slice(TICKET_PROTOCOL_PREFIX.length);
      } else if (nonTicketProtocol === undefined) {
        nonTicketProtocol = part;
      }
    }
    if (ticket) {
      return {
        ticket,
        acceptedProtocol: nonTicketProtocol,
      };
    }
  }

  try {
    const url = new URL(request.url);
    const fromQuery = url.searchParams.get("ticket") ?? undefined;
    return {
      ticket: fromQuery && fromQuery.length > 0 ? fromQuery : undefined,
      acceptedProtocol: undefined,
    };
  } catch {
    return { ticket: undefined, acceptedProtocol: undefined };
  }
}

function safeDecodeQueryKey(rawKey: string): string {
  try {
    return decodeURIComponent(rawKey.replace(/\+/g, " "));
  } catch {
    return rawKey;
  }
}

/**
 * Redacts any query parameter whose decoded key matches `ticket` (case-insensitive, including
 * percent-encoded spellings such as `%74icket`) before logging or error reporting.
 */
export function redactTicketFromUrl(rawUrl: string): string {
  const qIndex = rawUrl.indexOf("?");
  if (qIndex === -1) return rawUrl;
  const hashIndex = rawUrl.indexOf("#", qIndex);
  const before = rawUrl.slice(0, qIndex);
  const query = hashIndex === -1 ? rawUrl.slice(qIndex + 1) : rawUrl.slice(qIndex + 1, hashIndex);
  const after = hashIndex === -1 ? "" : rawUrl.slice(hashIndex);

  const redactedParts = query.split("&").map((part) => {
    if (part.length === 0) return part;
    const eqIndex = part.indexOf("=");
    const rawKey = eqIndex === -1 ? part : part.slice(0, eqIndex);
    if (safeDecodeQueryKey(rawKey).toLowerCase() === "ticket") {
      return eqIndex === -1 ? `${rawKey}=[REDACTED]` : `${rawKey}=[REDACTED]`;
    }
    return part;
  });

  return `${before}?${redactedParts.join("&")}${after}`;
}
