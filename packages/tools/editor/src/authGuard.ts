import { timingSafeEqual } from "node:crypto";
import { refuseWsUpgrade, wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { Result, Schema } from "effect";

/** Subprotocol echoed by `/_editor/code` on upgrade; credential travels as second subprotocol entry. */
export const CODE_WS_PROTOCOL = "engine-code";

/** Default 64 KiB cap for JSON control bodies; code save/create routes pass a higher explicit cap. */
export const DEFAULT_JSON_BODY_MAX_BYTES = 64 * 1024;
/** 4 MiB JSON body ceiling covering UTF-8 + JSON escaping for 2 MiB (`MAX_CODE_FILE_BYTES`) files. */
export const MAX_CODE_JSON_BODY_BYTES = 4 * 1024 * 1024;

export const codeWsProtocols = (token: string): readonly [string, string] =>
  wsAuthProtocols(CODE_WS_PROTOCOL, token);

export interface EditorAuthContext {
  readonly origin: string;
  readonly token: string;
}

export interface EditorWsAuthContext extends EditorAuthContext {
  readonly protocol: string;
  readonly originMessage?: string;
  readonly tokenMessage?: string;
}

const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const STRICT_LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/i;

const fail = (status: number, message: string) => new Response(message, { status });

function parseHostHeader(
  rawHost: string,
): { readonly hostname: string; readonly host: string } | null {
  if (rawHost.includes(",")) return null;
  const trimmed = rawHost.trim();
  const match = STRICT_LOOPBACK_HOST_RE.exec(trimmed);
  if (!match) return null;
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

function constantTimeBearerEqual(provided: string, expected: string): boolean {
  if (expected.length === 0) return false;
  const expectedBuf = Buffer.from(expected, "utf8");
  const providedBuf = Buffer.from(provided, "utf8");
  if (providedBuf.byteLength !== expectedBuf.byteLength) {
    timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return timingSafeEqual(providedBuf, expectedBuf);
}

/**
 * Verifies an explicit `Authorization: Bearer <token>` header in constant time (`timingSafeEqual`),
 * rejecting missing headers, duplicate/comma-merged headers, and extra whitespace.
 */
export function hasValidBearerToken(request: Request, expectedToken: string): boolean {
  if (expectedToken.length === 0) return false;
  const raw = request.headers.get("authorization");
  if (raw === null || raw.includes(",")) return false;
  if (!raw.startsWith("Bearer ")) return false;
  const candidate = raw.slice("Bearer ".length);
  if (candidate.length === 0 || /\s/.test(candidate)) return false;
  return constantTimeBearerEqual(candidate, expectedToken);
}

/** Verifies `request`'s explicit `Host` header AND URL host match the loopback `expectedOrigin`. */
export function refuseNonLoopbackHost(request: Request, expectedOrigin: string): Response | null {
  let expectedUrl: URL;
  let requestUrl: URL;
  try {
    expectedUrl = new URL(expectedOrigin);
    requestUrl = new URL(request.url);
  } catch {
    return fail(403, "Invalid editor origin");
  }
  const expectedHostname = expectedUrl.hostname.toLowerCase();
  const expectedHost = expectedUrl.host.toLowerCase();
  if (!LOOPBACK_HOSTNAMES.has(expectedHostname)) {
    return fail(403, "Non-loopback origin is forbidden");
  }
  if (requestUrl.host.toLowerCase() !== expectedHost) {
    return fail(403, "Invalid request host");
  }

  const hostHeader = request.headers.get("host");
  if (hostHeader === null) {
    return fail(403, "Missing Host header");
  }
  const parsed = parseHostHeader(hostHeader);
  if (parsed === null || !LOOPBACK_HOSTNAMES.has(parsed.hostname) || parsed.host !== expectedHost) {
    return fail(403, "Invalid Host header");
  }
  return null;
}

/**
 * Unified same-origin authenticated POST guard:
 * enforces `POST`, loopback `Host` matching `auth.origin`, `Origin === auth.origin`,
 * and constant-time `Authorization: Bearer <token>` without duplicate headers.
 */
export function refusePostRequest(request: Request, auth: EditorAuthContext): Response | null {
  if (request.method !== "POST") return fail(405, "Use POST");
  const hostRefusal = refuseNonLoopbackHost(request, auth.origin);
  if (hostRefusal) return hostRefusal;
  const originHeader = request.headers.get("origin");
  if (originHeader === null || originHeader.includes(",") || originHeader !== auth.origin) {
    return fail(403, "This origin may not use the editor");
  }
  if (!hasValidBearerToken(request, auth.token)) {
    return fail(403, "The link of the editor has expired");
  }
  return null;
}

/**
 * Guard for authenticated GET endpoints (`/api/content/*`, `/api/repair/state`):
 * enforces loopback `Host` matching `auth.origin` and constant-time `Authorization: Bearer <token>`.
 */
export function refuseBearerRequest(request: Request, auth: EditorAuthContext): Response | null {
  const hostRefusal = refuseNonLoopbackHost(request, auth.origin);
  if (hostRefusal) return hostRefusal;
  if (!hasValidBearerToken(request, auth.token)) {
    return fail(403, "The link of the editor has expired");
  }
  return null;
}

/**
 * Unified authenticated WebSocket upgrade guard:
 * enforces loopback `Host` matching `auth.origin`, exact `Origin`, and Bearer subprotocol via `refuseWsUpgrade`.
 */
export function refuseEditorWsUpgrade(
  request: Request,
  auth: EditorWsAuthContext,
): Response | null {
  const hostRefusal = refuseNonLoopbackHost(request, auth.origin);
  if (hostRefusal) return hostRefusal;
  return refuseWsUpgrade(request, {
    origin: auth.origin,
    protocol: auth.protocol,
    token: auth.token,
    originMessage: auth.originMessage ?? "This origin may not use the editor",
    tokenMessage: auth.tokenMessage ?? "The link of the editor has expired",
  });
}

async function readBoundedText(
  request: Request,
  maxBytes: number,
): Promise<Result.Result<string, Response>> {
  const rawLength = request.headers.get("content-length");
  if (rawLength !== null) {
    const contentLength = Number(rawLength);
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      return Result.fail(fail(400, "Invalid Content-Length header"));
    }
    if (contentLength > maxBytes) {
      return Result.fail(fail(413, `Request body exceeds ${maxBytes} bytes limit`));
    }
  }
  if (!request.body) return Result.succeed("");
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for await (const chunk of request.body) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        return Result.fail(fail(413, `Request body exceeds ${maxBytes} bytes limit`));
      }
      chunks.push(chunk);
    }
  } catch {
    return Result.fail(fail(400, "Failed to read request body"));
  }
  return Result.succeed(Buffer.concat(chunks).toString("utf8"));
}

/** Parses a bounded JSON request body and validates it strictly (`onExcessProperty: "error"`). */
export async function decodeStrictJsonBody<A>(
  request: Request,
  schema: Schema.Decoder<A, never>,
  maxBytes: number = DEFAULT_JSON_BODY_MAX_BYTES,
): Promise<Result.Result<A, Response>> {
  const textResult = await readBoundedText(request, maxBytes);
  if (Result.isFailure(textResult)) return Result.fail(textResult.failure);
  let raw: unknown;
  try {
    raw = JSON.parse(textResult.success);
  } catch {
    return Result.fail(fail(400, "Expected JSON body"));
  }
  const parsed = Schema.decodeUnknownResult(schema, { onExcessProperty: "error" })(raw);
  if (Result.isFailure(parsed)) {
    return Result.fail(fail(400, String(parsed.failure)));
  }
  return Result.succeed(parsed.success);
}
