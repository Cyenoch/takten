import { Effect, Layer, Redacted } from "effect";
import { HttpApiMiddleware, HttpApiSecurity } from "effect/http-api";
import type { SqlError } from "effect/sql";

import { randomBytes, sha256HexWebCrypto, toBase64Url } from "../crypto";
import { AuthProviderError, CurrentPlayer, GuestLoginDisabledError, Unauthorized } from "./errors";
import { type IssuedSessionBundle, SessionAuthority } from "./sessionStore";

export interface UpstreamAuthHttpRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly timeoutMs: number;
}

export interface UpstreamAuthHttpResponse {
  readonly status: number;
  readonly bodyText: string;
}

export type UpstreamAuthHttpFetch = (
  req: UpstreamAuthHttpRequest,
) => Effect.Effect<UpstreamAuthHttpResponse, Error>;

const defaultUpstreamFetch: UpstreamAuthHttpFetch = (req) =>
  Effect.tryPromise({
    try: async () => {
      const init: RequestInit = {
        method: req.method,
        redirect: "error",
        signal: AbortSignal.timeout(req.timeoutMs),
        ...(req.headers !== undefined && { headers: req.headers }),
        ...(req.body !== undefined && { body: req.body }),
      };
      const res = await fetch(req.url, init);
      const bodyText = await res.text();
      return { status: res.status, bodyText };
    },
    catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
  });

const ALLOWED_WECHAT_ORIGINS: ReadonlySet<string> = new Set(["https://api.weixin.qq.com"]);
const ALLOWED_DOUYIN_ORIGINS: ReadonlySet<string> = new Set([
  "https://minigame.zijieapi.com",
  "https://developer.toutiao.com",
]);

function assertAllowedHttpsEndpoint(
  rawEndpoint: string,
  allowedOrigins: ReadonlySet<string>,
  provider: "wechat" | "douyin",
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    throw new AuthProviderError({
      provider,
      reason: "MISCONFIGURED",
      detail: "Invalid upstream code2session URL",
    });
  }
  if (parsed.protocol !== "https:" || !allowedOrigins.has(parsed.origin)) {
    throw new AuthProviderError({
      provider,
      reason: "MISCONFIGURED",
      detail: `Origin "${parsed.origin}" is not in the allowlisted HTTPS origins for ${provider}`,
    });
  }
  return parsed;
}

const derivePlayerId = (provider: "wechat" | "douyin", openid: string): Effect.Effect<string> =>
  Effect.promise(async () => {
    const digest = await sha256HexWebCrypto(`${provider}:${openid}`);
    return `plr_${provider}_${digest.slice(0, 24)}`;
  });

export interface WechatAuthConfig {
  readonly appId: string;
  readonly appSecret: Redacted.Redacted<string> | string;
  readonly endpointUrl?: string;
  readonly timeoutMs?: number;
  readonly fetch?: UpstreamAuthHttpFetch;
}

export interface DouyinAuthConfig {
  readonly appId: string;
  readonly appSecret: Redacted.Redacted<string> | string;
  readonly endpointUrl?: string;
  readonly timeoutMs?: number;
  readonly fetch?: UpstreamAuthHttpFetch;
}

export interface GuestAuthConfig {
  readonly allowGuest: boolean;
}

const CODE_FORMAT_RE = /^[A-Za-z0-9._:/=-]{1,512}$/;

/**
 * Exchanges a WeChat `wx.login()` code via `jscode2session` and mints a Takten V2 session.
 * Zero `appSecret`, `code`, or `session_key` values ever leave this boundary or enter logs/errors.
 */
export const loginWithWechatCode = (
  config: WechatAuthConfig,
  code: string,
): Effect.Effect<IssuedSessionBundle, AuthProviderError | SqlError.SqlError, SessionAuthority> =>
  Effect.gen(function* () {
    const appId = config.appId.trim();
    const appSecret = (
      Redacted.isRedacted(config.appSecret) ? Redacted.value(config.appSecret) : config.appSecret
    ).trim();

    if (appId.length === 0 || appSecret.length === 0) {
      return yield* new AuthProviderError({
        provider: "wechat",
        reason: "MISCONFIGURED",
        detail: "WeChat appId or appSecret is missing",
      });
    }
    if (!CODE_FORMAT_RE.test(code)) {
      return yield* new AuthProviderError({
        provider: "wechat",
        reason: "INVALID_CODE",
        detail: "Malformed login code format",
      });
    }

    const endpoint = yield* Effect.try({
      try: () =>
        assertAllowedHttpsEndpoint(
          config.endpointUrl ?? "https://api.weixin.qq.com/sns/jscode2session",
          ALLOWED_WECHAT_ORIGINS,
          "wechat",
        ),
      catch: (err) =>
        err instanceof AuthProviderError
          ? err
          : new AuthProviderError({
              provider: "wechat",
              reason: "MISCONFIGURED",
              detail: "Invalid WeChat endpoint configuration",
            }),
    });

    endpoint.searchParams.set("appid", appId);
    endpoint.searchParams.set("secret", appSecret);
    endpoint.searchParams.set("js_code", code);
    endpoint.searchParams.set("grant_type", "authorization_code");

    const httpFetch = config.fetch ?? defaultUpstreamFetch;
    const response = yield* httpFetch({
      url: endpoint.toString(),
      method: "GET",
      timeoutMs: config.timeoutMs ?? 5_000,
    }).pipe(
      Effect.mapError(
        () =>
          new AuthProviderError({
            provider: "wechat",
            reason: "UPSTREAM_ERROR",
            detail: "WeChat jscode2session network request failed",
          }),
      ),
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* new AuthProviderError({
        provider: "wechat",
        reason: "UPSTREAM_ERROR",
        detail: `WeChat jscode2session returned HTTP ${response.status}`,
      });
    }

    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(response.bodyText);
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        throw new Error("non-object");
      }
      parsed = json as Record<string, unknown>;
    } catch {
      return yield* new AuthProviderError({
        provider: "wechat",
        reason: "UPSTREAM_ERROR",
        detail: "WeChat jscode2session returned invalid JSON",
      });
    }

    const errcode = typeof parsed.errcode === "number" ? parsed.errcode : 0;
    if (errcode !== 0) {
      // WeChat 40029 / 40226 / 40163 = invalid/reused/blocked code
      const isInvalidCode = errcode === 40029 || errcode === 40163 || errcode === 40226;
      return yield* new AuthProviderError({
        provider: "wechat",
        reason: isInvalidCode ? "INVALID_CODE" : "UPSTREAM_ERROR",
        detail: `WeChat jscode2session failed with errcode=${errcode}`,
      });
    }

    const openid = typeof parsed.openid === "string" ? parsed.openid.trim() : "";
    if (openid.length === 0) {
      return yield* new AuthProviderError({
        provider: "wechat",
        reason: "UPSTREAM_ERROR",
        detail: "WeChat jscode2session omitted openid",
      });
    }

    // Explicitly discard `parsed.session_key` — never persist, return, or log it!
    const authority = yield* SessionAuthority;
    const playerId = yield* derivePlayerId("wechat", openid);
    return yield* authority.issueSession({
      playerId,
      provider: "wechat",
      providerSubject: openid,
    });
  });

/**
 * Exchanges a Douyin `tt.login()` code via `jscode2session` and mints a Takten V2 session.
 * Zero `appSecret`, `code`, or `session_key` values ever leave this boundary or enter logs/errors.
 */
export const loginWithDouyinCode = (
  config: DouyinAuthConfig,
  code: string,
): Effect.Effect<IssuedSessionBundle, AuthProviderError | SqlError.SqlError, SessionAuthority> =>
  Effect.gen(function* () {
    const appId = config.appId.trim();
    const appSecret = (
      Redacted.isRedacted(config.appSecret) ? Redacted.value(config.appSecret) : config.appSecret
    ).trim();

    if (appId.length === 0 || appSecret.length === 0) {
      return yield* new AuthProviderError({
        provider: "douyin",
        reason: "MISCONFIGURED",
        detail: "Douyin appId or appSecret is missing",
      });
    }
    if (!CODE_FORMAT_RE.test(code)) {
      return yield* new AuthProviderError({
        provider: "douyin",
        reason: "INVALID_CODE",
        detail: "Malformed login code format",
      });
    }

    const endpoint = yield* Effect.try({
      try: () =>
        assertAllowedHttpsEndpoint(
          config.endpointUrl ?? "https://minigame.zijieapi.com/mgplatform/api/apps/jscode2session",
          ALLOWED_DOUYIN_ORIGINS,
          "douyin",
        ),
      catch: (err) =>
        err instanceof AuthProviderError
          ? err
          : new AuthProviderError({
              provider: "douyin",
              reason: "MISCONFIGURED",
              detail: "Invalid Douyin endpoint configuration",
            }),
    });

    endpoint.searchParams.set("appid", appId);
    endpoint.searchParams.set("secret", appSecret);
    endpoint.searchParams.set("code", code);

    const httpFetch = config.fetch ?? defaultUpstreamFetch;
    const response = yield* httpFetch({
      url: endpoint.toString(),
      method: "GET",
      timeoutMs: config.timeoutMs ?? 5_000,
    }).pipe(
      Effect.mapError(
        () =>
          new AuthProviderError({
            provider: "douyin",
            reason: "UPSTREAM_ERROR",
            detail: "Douyin jscode2session network request failed",
          }),
      ),
    );

    if (response.status < 200 || response.status >= 300) {
      return yield* new AuthProviderError({
        provider: "douyin",
        reason: "UPSTREAM_ERROR",
        detail: `Douyin jscode2session returned HTTP ${response.status}`,
      });
    }

    let parsed: Record<string, unknown>;
    try {
      const json = JSON.parse(response.bodyText);
      if (typeof json !== "object" || json === null || Array.isArray(json)) {
        throw new Error("non-object");
      }
      parsed = json as Record<string, unknown>;
    } catch {
      return yield* new AuthProviderError({
        provider: "douyin",
        reason: "UPSTREAM_ERROR",
        detail: "Douyin jscode2session returned invalid JSON",
      });
    }

    const errCode =
      typeof parsed.error === "number"
        ? parsed.error
        : typeof parsed.err_no === "number"
          ? parsed.err_no
          : 0;
    if (errCode !== 0) {
      return yield* new AuthProviderError({
        provider: "douyin",
        reason:
          errCode === 40014 || errCode === 40018 || errCode === -1
            ? "INVALID_CODE"
            : "UPSTREAM_ERROR",
        detail: `Douyin jscode2session failed with code=${errCode}`,
      });
    }

    const dataObj =
      typeof parsed.data === "object" && parsed.data !== null
        ? (parsed.data as Record<string, unknown>)
        : parsed;
    const openid = typeof dataObj.openid === "string" ? dataObj.openid.trim() : "";
    if (openid.length === 0) {
      return yield* new AuthProviderError({
        provider: "douyin",
        reason: "UPSTREAM_ERROR",
        detail: "Douyin jscode2session omitted openid",
      });
    }

    // Explicitly discard `session_key` — never persist, return, or log it!
    const authority = yield* SessionAuthority;
    const playerId = yield* derivePlayerId("douyin", openid);
    return yield* authority.issueSession({
      playerId,
      provider: "douyin",
      providerSubject: openid,
    });
  });

/**
 * Controlled guest session issuer (disabled in production unless `allowGuest: true`).
 */
export const issueGuestSession = (
  config: GuestAuthConfig,
): Effect.Effect<
  IssuedSessionBundle,
  GuestLoginDisabledError | SqlError.SqlError,
  SessionAuthority
> =>
  Effect.gen(function* () {
    if (!config.allowGuest) {
      return yield* new GuestLoginDisabledError({
        detail: "Guest login is disabled by server configuration",
      });
    }
    const guestSubject = toBase64Url(randomBytes(16));
    const authority = yield* SessionAuthority;
    return yield* authority.issueSession({
      playerId: `plr_guest_${guestSubject}`,
      provider: "guest",
      providerSubject: guestSubject,
    });
  });

/**
 * Unified `HttpApiMiddleware` validating `Authorization: Bearer <accessToken>` against `SessionAuthority`.
 */
export class AuthHttpMiddleware extends HttpApiMiddleware.Service<
  AuthHttpMiddleware,
  { provides: CurrentPlayer; requires: never }
>()("@takten/server/auth/AuthHttpMiddleware", {
  security: { bearer: HttpApiSecurity.bearer },
  error: Unauthorized,
}) {}

export const AuthHttpMiddlewareLive: Layer.Layer<AuthHttpMiddleware, never, SessionAuthority> =
  Layer.effect(
    AuthHttpMiddleware,
    Effect.map(SessionAuthority, (authority) =>
      AuthHttpMiddleware.of({
        bearer: Effect.fn("TaktenAuthHttp.bearer")(function* (httpEffect, { credential }) {
          const raw = Redacted.value(credential);
          const principal = yield* authority
            .validateBearerToken(raw)
            .pipe(Effect.catchTag("SqlError", (err) => Effect.die(err)));
          return yield* Effect.provideService(httpEffect, CurrentPlayer, principal);
        }),
      }),
    ),
  );
