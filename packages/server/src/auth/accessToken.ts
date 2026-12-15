import { CryptoHasher } from "bun";
import { timingSafeEqual } from "node:crypto";
import { Redacted } from "effect";

import { decodePositivePgBigIntString, encodePositivePgBigIntString } from "../u64Codec";
import type { AuthFailureReason, AuthProviderKind, AuthenticatedPrincipal } from "./errors";

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });

export interface SigningKeySpec {
  readonly kid: string;
  readonly secret: Redacted.Redacted<string | Uint8Array> | string | Uint8Array;
}

export interface AccessTokenAuthorityOptions {
  readonly signingKeys: ReadonlyArray<SigningKeySpec>;
  readonly defaultTtlMs?: number;
}

interface AccessTokenWirePayload {
  readonly sid: string;
  readonly sub: string;
  readonly pvd: AuthProviderKind;
  /** Canonical positive PostgreSQL int8 decimal string (`[1, 9223372036854775807]`). */
  readonly epoch: string;
  readonly iat: number;
  readonly exp: number;
}

export type VerifyAccessTokenResult =
  | { readonly ok: true; readonly principal: AuthenticatedPrincipal }
  | { readonly ok: false; readonly reason: AuthFailureReason };

export interface AccessTokenAuthority {
  readonly signAccessToken: (input: {
    readonly sessionId: string;
    readonly playerId: string;
    readonly provider: AuthProviderKind;
    readonly sessionEpoch: bigint;
    readonly issuedAtMs: number;
    readonly expiresAtMs?: number;
  }) => { readonly token: string; readonly expiresAtMs: number };
  readonly verifyAccessToken: (
    rawToken: string | undefined,
    verifyNowMs: number,
  ) => VerifyAccessTokenResult;
}

function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function fromBase64Url(str: string): Uint8Array | undefined {
  if (str.length === 0 || !/^[A-Za-z0-9_-]+$/.test(str)) {
    return undefined;
  }
  const buf = Buffer.from(str, "base64url");
  if (buf.toString("base64url") !== str) {
    return undefined;
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function unwrapKeyBytes(secret: SigningKeySpec["secret"]): Uint8Array {
  const raw = Redacted.isRedacted(secret) ? Redacted.value(secret) : secret;
  const bytes = typeof raw === "string" ? encoder.encode(raw) : raw;
  if (bytes.byteLength < 32) {
    throw new Error("[server/auth] AccessToken HMAC secret must be at least 32 bytes");
  }
  return bytes.slice();
}

function hmacSha256(key: Uint8Array, message: string): Uint8Array {
  const hasher = new CryptoHasher("sha256", key);
  hasher.update(message);
  return new Uint8Array(hasher.digest());
}

const KID_RE = /^[A-Za-z0-9_-]{1,32}$/;

export function createAccessTokenAuthority(
  options: AccessTokenAuthorityOptions,
): AccessTokenAuthority {
  if (options.signingKeys.length === 0) {
    throw new Error("[server/auth] signingKeys must contain at least one key");
  }
  const keyMap = new Map<string, Uint8Array>();
  let primaryKid = "";
  let primaryKey: Uint8Array | undefined;

  for (const spec of options.signingKeys) {
    if (!KID_RE.test(spec.kid)) {
      throw new Error(`[server/auth] invalid kid "${spec.kid}"`);
    }
    if (keyMap.has(spec.kid)) {
      throw new Error(`[server/auth] duplicate signing kid "${spec.kid}"`);
    }
    const bytes = unwrapKeyBytes(spec.secret);
    keyMap.set(spec.kid, bytes);
    if (primaryKey === undefined) {
      primaryKid = spec.kid;
      primaryKey = bytes;
    }
  }

  const defaultTtlMs = options.defaultTtlMs ?? 5 * 60 * 1_000;

  return {
    signAccessToken(input) {
      if (
        input.sessionId.trim().length === 0 ||
        input.playerId.trim().length === 0 ||
        !Number.isSafeInteger(input.issuedAtMs) ||
        input.issuedAtMs <= 0
      ) {
        throw new Error("[server/auth] invalid signAccessToken claims");
      }
      const expiresAtMs = input.expiresAtMs ?? input.issuedAtMs + defaultTtlMs;
      if (!Number.isSafeInteger(expiresAtMs) || expiresAtMs <= input.issuedAtMs) {
        throw new Error("[server/auth] expiresAtMs must exceed issuedAtMs");
      }

      const wire: AccessTokenWirePayload = {
        sid: input.sessionId,
        sub: input.playerId,
        pvd: input.provider,
        epoch: encodePositivePgBigIntString(input.sessionEpoch, "epoch"),
        iat: input.issuedAtMs,
        exp: expiresAtMs,
      };
      const payloadSegment = toBase64Url(encoder.encode(JSON.stringify(wire)));
      const signingInput = `v1.${primaryKid}.${payloadSegment}`;
      const sigSegment = toBase64Url(hmacSha256(primaryKey!, signingInput));
      return {
        token: `${signingInput}.${sigSegment}`,
        expiresAtMs,
      };
    },

    verifyAccessToken(rawToken, verifyNowMs) {
      if (rawToken === undefined || rawToken.length === 0) {
        return { ok: false, reason: "missing" };
      }
      if (rawToken.length > 4_096) {
        return { ok: false, reason: "malformed" };
      }
      const parts = rawToken.split(".");
      if (parts.length !== 4 || parts[0] !== "v1") {
        return { ok: false, reason: "malformed" };
      }
      const kid = parts[1]!;
      const payloadSegment = parts[2]!;
      const sigSegment = parts[3]!;
      const key = keyMap.get(kid);
      if (key === undefined) {
        return { ok: false, reason: "malformed" };
      }

      const actualSig = fromBase64Url(sigSegment);
      if (actualSig === undefined || actualSig.byteLength !== 32) {
        return { ok: false, reason: "malformed" };
      }
      const expectedSig = hmacSha256(key, `v1.${kid}.${payloadSegment}`);
      if (!timingSafeEqual(actualSig, expectedSig)) {
        return { ok: false, reason: "malformed" };
      }

      const payloadBytes = fromBase64Url(payloadSegment);
      if (payloadBytes === undefined) {
        return { ok: false, reason: "malformed" };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(decoder.decode(payloadBytes));
      } catch {
        return { ok: false, reason: "malformed" };
      }

      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        return { ok: false, reason: "malformed" };
      }
      const rec = parsed as Record<string, unknown>;
      if (
        typeof rec.sid !== "string" ||
        rec.sid.length === 0 ||
        typeof rec.sub !== "string" ||
        rec.sub.length === 0 ||
        (rec.pvd !== "wechat" && rec.pvd !== "douyin" && rec.pvd !== "guest") ||
        typeof rec.iat !== "number" ||
        !Number.isSafeInteger(rec.iat) ||
        rec.iat <= 0 ||
        typeof rec.exp !== "number" ||
        !Number.isSafeInteger(rec.exp) ||
        rec.exp <= rec.iat
      ) {
        return { ok: false, reason: "malformed" };
      }

      let sessionEpoch: bigint;
      try {
        sessionEpoch = decodePositivePgBigIntString(rec.epoch, "epoch");
      } catch {
        return { ok: false, reason: "malformed" };
      }

      if (verifyNowMs >= rec.exp) {
        return { ok: false, reason: "expired" };
      }

      return {
        ok: true,
        principal: {
          sessionId: rec.sid,
          playerId: rec.sub,
          provider: rec.pvd,
          sessionEpoch,
          issuedAtMs: rec.iat,
          expiresAtMs: rec.exp,
        },
      };
    },
  };
}
