import { Result, Schema } from "effect";

import { refuseWsUpgrade, timingSafeTokenEqual, type WsUpgradeAuth } from "./wsAuth";

/** Default 64 KiB cap for loopback HTTP JSON/control request bodies. */
export const DEFAULT_LOOPBACK_BODY_MAX_BYTES = 64 * 1024;

/** Default 5 second ceiling for streaming a loopback HTTP request body. */
export const DEFAULT_LOOPBACK_BODY_TIMEOUT_MS = 5_000;

/** Baseline hardening headers attached to loopback tool HTTP responses. */
export const LOOPBACK_SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const satisfies Readonly<Record<string, string>>;

/** Strict CSP header value for untrusted/user-supplied loopback static assets (`/assets/*`). */
export const LOOPBACK_SANDBOX_CSP = "sandbox";

export interface LoopbackSecurityHeadersOptions {
  /** Attaches `Content-Security-Policy: sandbox` (unless `csp` overrides it). */
  readonly sandbox?: boolean;
  /** Explicit `Content-Security-Policy` value. */
  readonly csp?: string;
  /** Additional headers merged on top of the baseline security headers. */
  readonly extra?: Readonly<Record<string, string>>;
}

/** Builds a fresh header record containing all canonical loopback security headers. */
export function loopbackSecurityHeaders(
  options: LoopbackSecurityHeadersOptions = {},
): Record<string, string> {
  const headers: Record<string, string> = { ...LOOPBACK_SECURITY_HEADERS };
  if (options.csp !== undefined) {
    headers["Content-Security-Policy"] = options.csp;
  } else if (options.sandbox) {
    headers["Content-Security-Policy"] = LOOPBACK_SANDBOX_CSP;
  }
  if (options.extra !== undefined) {
    Object.assign(headers, options.extra);
  }
  return headers;
}

/** Clones `response` with canonical loopback security headers applied. */
export function withLoopbackSecurityHeaders(
  response: Response,
  options: LoopbackSecurityHeadersOptions = {},
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(loopbackSecurityHeaders(options))) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const STRICT_LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;

function failResponse(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: { ...LOOPBACK_SECURITY_HEADERS },
  });
}

/**
 * Verifies a header value is present, non-empty, contains no comma-merged duplicates, and contains
 * no ASCII control characters (`< 0x20` or `0x7f`).
 */
export function isSingleCleanHeaderValue(value: string | null): value is string {
  if (value === null || value.length === 0 || value.includes(",")) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  return true;
}

/** Parses and validates a strict loopback `Host` header (`localhost`, `127.0.0.1`, `[::1]`). */
export function parseLoopbackHostHeader(
  rawHost: string,
): { readonly hostname: string; readonly host: string } | null {
  if (!isSingleCleanHeaderValue(rawHost)) return null;
  const trimmed = rawHost.trim();
  const match = STRICT_LOOPBACK_HOST_RE.exec(trimmed);
  if (match === null) return null;
  const hostname = match[1]!.toLowerCase();
  const portStr = match[2];
  if (portStr !== undefined) {
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  }
  const normalizedHost =
    portStr === undefined || portStr === "80" ? hostname : `${hostname}:${portStr}`;
  return { hostname, host: normalizedHost };
}

export interface BearerTokenOptions {
  /** Optional regex constraining the token value itself (without the `"Bearer "` prefix). */
  readonly tokenPattern?: RegExp;
}

/**
 * Verifies an explicit `Authorization: Bearer <token>` header in constant time, rejecting
 * missing headers, comma-merged duplicates, control characters, and stray whitespace.
 */
export function hasValidLoopbackBearerToken(
  request: Request,
  expectedToken: string,
  options: BearerTokenOptions = {},
): boolean {
  if (expectedToken.length === 0) return false;
  const raw = request.headers.get("authorization");
  if (!isSingleCleanHeaderValue(raw)) return false;
  if (!raw.startsWith("Bearer ")) return false;
  const candidate = raw.slice("Bearer ".length);
  if (candidate.length === 0 || /\s/.test(candidate)) return false;
  if (options.tokenPattern !== undefined && !options.tokenPattern.test(candidate)) return false;
  return timingSafeTokenEqual(candidate, expectedToken);
}

export interface LoopbackHostGuardOptions {
  readonly invalidOriginMessage?: string;
}

/**
 * Enforces strict loopback `Host` validation against `expectedOrigin` (both `request.url` host
 * and the explicit `Host` header) to defend against DNS rebinding on local HTTP servers.
 */
export function refuseNonLoopbackHost(
  request: Request,
  expectedOrigin: string,
  options: LoopbackHostGuardOptions = {},
): Response | null {
  let expectedUrl: URL;
  let requestUrl: URL;
  try {
    expectedUrl = new URL(expectedOrigin);
    requestUrl = new URL(request.url);
  } catch {
    return failResponse(403, options.invalidOriginMessage ?? "Invalid loopback origin");
  }
  const expectedHostname = expectedUrl.hostname.toLowerCase();
  const expectedHost = expectedUrl.host.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(expectedHostname)) {
    return failResponse(403, "Non-loopback origin is forbidden");
  }
  if (requestUrl.host.toLowerCase() !== expectedHost) {
    return failResponse(403, "Invalid request host");
  }

  const hostHeader = request.headers.get("host");
  if (hostHeader === null) {
    return failResponse(403, "Missing Host header");
  }
  const parsed = parseLoopbackHostHeader(hostHeader);
  if (parsed === null || !LOOPBACK_HOSTNAMES.has(parsed.hostname) || parsed.host !== expectedHost) {
    return failResponse(403, "Invalid Host header");
  }
  return null;
}

/**
 * Enforces an exact, single, clean `Origin` header equal to `expectedOrigin` (rejecting missing,
 * comma-merged, or mismatched origins).
 */
export function refuseLoopbackOrigin(
  request: Request,
  expectedOrigin: string,
  message = "This origin is not permitted",
): Response | null {
  const originHeader = request.headers.get("origin");
  if (!isSingleCleanHeaderValue(originHeader) || originHeader !== expectedOrigin) {
    return failResponse(403, message);
  }
  return null;
}

export interface LoopbackAuthContext {
  readonly origin: string;
  readonly token: string;
  readonly originMessage?: string;
  readonly tokenMessage?: string;
  readonly invalidOriginMessage?: string;
  readonly tokenPattern?: RegExp;
}

export interface LoopbackWsAuthContext extends LoopbackAuthContext {
  readonly protocol: string;
}

/**
 * Unified guard for authenticated loopback `POST` endpoints:
 * enforces `POST`, loopback `Host`, exact `Origin`, and constant-time `Authorization: Bearer`.
 */
export function refuseLoopbackPost(request: Request, auth: LoopbackAuthContext): Response | null {
  if (request.method !== "POST") return failResponse(405, "Use POST");
  const hostRefusal = refuseNonLoopbackHost(request, auth.origin, {
    ...(auth.invalidOriginMessage !== undefined && {
      invalidOriginMessage: auth.invalidOriginMessage,
    }),
  });
  if (hostRefusal !== null) return hostRefusal;
  const originRefusal = refuseLoopbackOrigin(
    request,
    auth.origin,
    auth.originMessage ?? "This origin is not permitted",
  );
  if (originRefusal !== null) return originRefusal;
  if (
    !hasValidLoopbackBearerToken(request, auth.token, {
      ...(auth.tokenPattern !== undefined && { tokenPattern: auth.tokenPattern }),
    })
  ) {
    return failResponse(403, auth.tokenMessage ?? "Unauthorized request");
  }
  return null;
}

/**
 * Unified guard for authenticated loopback `GET` (or non-CORS-mutating) endpoints:
 * enforces loopback `Host` and constant-time `Authorization: Bearer`.
 */
export function refuseLoopbackBearer(request: Request, auth: LoopbackAuthContext): Response | null {
  const hostRefusal = refuseNonLoopbackHost(request, auth.origin, {
    ...(auth.invalidOriginMessage !== undefined && {
      invalidOriginMessage: auth.invalidOriginMessage,
    }),
  });
  if (hostRefusal !== null) return hostRefusal;
  if (
    !hasValidLoopbackBearerToken(request, auth.token, {
      ...(auth.tokenPattern !== undefined && { tokenPattern: auth.tokenPattern }),
    })
  ) {
    return failResponse(403, auth.tokenMessage ?? "Unauthorized request");
  }
  return null;
}

/**
 * Unified authenticated loopback WebSocket upgrade guard:
 * enforces loopback `Host`, exact `Origin`, and Bearer subprotocol via `refuseWsUpgrade`,
 * attaching canonical loopback security headers to every refusal response.
 */
export function refuseLoopbackWsUpgrade(
  request: Request,
  auth: LoopbackWsAuthContext,
): Response | null {
  const hostRefusal = refuseNonLoopbackHost(request, auth.origin, {
    ...(auth.invalidOriginMessage !== undefined && {
      invalidOriginMessage: auth.invalidOriginMessage,
    }),
  });
  if (hostRefusal !== null) return hostRefusal;
  const wsAuth: WsUpgradeAuth = {
    origin: auth.origin,
    protocol: auth.protocol,
    token: auth.token,
    ...(auth.originMessage !== undefined && { originMessage: auth.originMessage }),
    ...(auth.tokenMessage !== undefined && { tokenMessage: auth.tokenMessage }),
  };
  const refusal = refuseWsUpgrade(request, wsAuth);
  return refusal === null ? null : withLoopbackSecurityHeaders(refusal);
}

export type LoopbackBodyErrorReason = "invalid_header" | "too_large" | "timeout" | "failed";

export interface LoopbackBodyError {
  readonly reason: LoopbackBodyErrorReason;
  readonly status: 400 | 408 | 413;
  readonly message: string;
}

export interface ReadBoundedBodyOptions {
  readonly maxBytes?: number;
  readonly timeoutMs?: number;
}

/** Converts a `LoopbackBodyError` into a hardened HTTP `Response`. */
export function loopbackBodyErrorResponse(error: LoopbackBodyError): Response {
  return failResponse(error.status, error.message);
}

/**
 * Reads a loopback HTTP request body with strict smuggling rejection (`Content-Length` +
 * `Transfer-Encoding` rejected, only single `Transfer-Encoding: chunked` allowed, integer-only
 * `Content-Length`), explicit byte cap, and streaming read timeout.
 */
export function readBoundedBodyBytes(
  request: Request,
  options: ReadBoundedBodyOptions = {},
): Promise<Result.Result<Uint8Array, LoopbackBodyError>> {
  const maxBytes = Math.max(0, options.maxBytes ?? DEFAULT_LOOPBACK_BODY_MAX_BYTES);
  const timeoutMs = Math.max(1, options.timeoutMs ?? DEFAULT_LOOPBACK_BODY_TIMEOUT_MS);

  const declaredLength = request.headers.get("content-length");
  const transferEncoding = request.headers.get("transfer-encoding");
  if (declaredLength !== null && transferEncoding !== null) {
    return Promise.resolve(
      Result.fail({
        reason: "invalid_header",
        status: 400,
        message: "Conflicting Content-Length and Transfer-Encoding headers",
      }),
    );
  }
  if (transferEncoding !== null) {
    if (
      !isSingleCleanHeaderValue(transferEncoding) ||
      transferEncoding.trim().toLowerCase() !== "chunked"
    ) {
      return Promise.resolve(
        Result.fail({
          reason: "invalid_header",
          status: 400,
          message: "Unsupported Transfer-Encoding header",
        }),
      );
    }
  }
  if (declaredLength !== null) {
    if (!/^\d+$/.test(declaredLength)) {
      return Promise.resolve(
        Result.fail({
          reason: "invalid_header",
          status: 400,
          message: "Invalid Content-Length header",
        }),
      );
    }
    const parsedLen = Number(declaredLength);
    if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
      return Promise.resolve(
        Result.fail({
          reason: "invalid_header",
          status: 400,
          message: "Invalid Content-Length header",
        }),
      );
    }
    if (parsedLen > maxBytes) {
      return Promise.resolve(
        Result.fail({
          reason: "too_large",
          status: 413,
          message: `Request body exceeds ${maxBytes} bytes limit`,
        }),
      );
    }
  }
  if (request.body === null) {
    return Promise.resolve(Result.succeed(new Uint8Array(0)));
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timedOut = false;

  return new Promise<Result.Result<Uint8Array, LoopbackBodyError>>((resolve) => {
    let settled = false;
    const finish = (outcome: Result.Result<Uint8Array, LoopbackBodyError>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        reader.releaseLock();
      } catch {
        // Reader may still be cancelling; ignore lock release race.
      }
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      reader
        .cancel()
        .catch(() => {})
        .finally(() =>
          finish(
            Result.fail({
              reason: "timeout",
              status: 408,
              message: "Request body read timed out",
            }),
          ),
        );
    }, timeoutMs);
    timer.unref?.();

    const pump = (): void => {
      reader
        .read()
        .then(({ done, value }) => {
          if (timedOut || settled) return;
          if (done) {
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            finish(Result.succeed(merged));
            return;
          }
          total += value.byteLength;
          if (total > maxBytes) {
            reader
              .cancel()
              .catch(() => {})
              .finally(() =>
                finish(
                  Result.fail({
                    reason: "too_large",
                    status: 413,
                    message: `Request body exceeds ${maxBytes} bytes limit`,
                  }),
                ),
              );
            return;
          }
          chunks.push(value);
          pump();
        })
        .catch(() => {
          finish(
            Result.fail(
              timedOut
                ? { reason: "timeout", status: 408, message: "Request body read timed out" }
                : { reason: "failed", status: 400, message: "Failed to read request body" },
            ),
          );
        });
    };

    pump();
  });
}

/** Reads a bounded, timed UTF-8 request body using `readBoundedBodyBytes`. */
export async function readBoundedBodyText(
  request: Request,
  options?: ReadBoundedBodyOptions,
): Promise<Result.Result<string, LoopbackBodyError>> {
  const bytesResult = await readBoundedBodyBytes(request, options);
  if (Result.isFailure(bytesResult)) return Result.fail(bytesResult.failure);
  return Result.succeed(new TextDecoder("utf-8", { fatal: false }).decode(bytesResult.success));
}

/**
 * Reads a bounded, timed UTF-8 JSON request body and validates it strictly
 * (`onExcessProperty: "error"`), returning a hardened error `Response` on failure.
 */
export async function decodeStrictLoopbackJsonBody<A>(
  request: Request,
  schema: Schema.Decoder<A, never>,
  options?: ReadBoundedBodyOptions,
): Promise<Result.Result<A, Response>> {
  const textResult = await readBoundedBodyText(request, options);
  if (Result.isFailure(textResult)) {
    return Result.fail(loopbackBodyErrorResponse(textResult.failure));
  }
  let raw: unknown;
  try {
    raw = JSON.parse(textResult.success);
  } catch {
    return Result.fail(failResponse(400, "Expected JSON body"));
  }
  const parsed = Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(raw);
  if (Result.isFailure(parsed)) {
    return Result.fail(failResponse(400, String(parsed.failure)));
  }
  return Result.succeed(parsed.success);
}
