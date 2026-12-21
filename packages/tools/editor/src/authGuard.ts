import {
  decodeStrictLoopbackJsonBody,
  DEFAULT_LOOPBACK_BODY_MAX_BYTES,
  hasValidLoopbackBearerToken,
  LOOPBACK_SECURITY_HEADERS,
  loopbackBodyErrorResponse,
  loopbackSecurityHeaders,
  readBoundedBodyBytes,
  refuseLoopbackBearer,
  refuseLoopbackPost,
  refuseLoopbackWsUpgrade,
  refuseNonLoopbackHost as refuseNonLoopbackHostBase,
} from "@takten/tools-host/loopbackHttp";
import { wsAuthProtocols } from "@takten/tools-host/wsAuth";
import { Result, type Schema } from "effect";

/** Subprotocol echoed by `/_editor/code` on upgrade; credential travels as second subprotocol entry. */
export const CODE_WS_PROTOCOL = "engine-code";

/** Default 64 KiB cap for JSON control bodies; code save/create routes pass a higher explicit cap. */
export const DEFAULT_JSON_BODY_MAX_BYTES = DEFAULT_LOOPBACK_BODY_MAX_BYTES;
/** 4 MiB JSON body ceiling covering UTF-8 + JSON escaping for 2 MiB (`MAX_CODE_FILE_BYTES`) files. */
export const MAX_CODE_JSON_BODY_BYTES = 4 * 1024 * 1024;
/** Default streaming body read timeout for loopback editor requests (slowloris defense). */
export const DEFAULT_BODY_READ_TIMEOUT_MS = 10_000;

/** Baseline security headers applied to editor responses and guard refusals. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = LOOPBACK_SECURITY_HEADERS;

/** Security headers applied to untrusted project asset responses (`/assets/*`). */
export const ASSET_SECURITY_HEADERS: Readonly<Record<string, string>> = loopbackSecurityHeaders({
  sandbox: true,
});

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

const EDITOR_ORIGIN_MESSAGE = "This origin may not use the editor";
const EDITOR_TOKEN_MESSAGE = "The link of the editor has expired";
const EDITOR_INVALID_ORIGIN_MESSAGE = "Invalid editor origin";

/**
 * Verifies an explicit `Authorization: Bearer <token>` header in constant time (`timingSafeEqual`),
 * rejecting missing headers, duplicate/comma-merged headers, and extra whitespace.
 */
export function hasValidBearerToken(request: Request, expectedToken: string): boolean {
  return hasValidLoopbackBearerToken(request, expectedToken);
}

/** Verifies `request`'s explicit `Host` header AND URL host match the loopback `expectedOrigin`. */
export function refuseNonLoopbackHost(request: Request, expectedOrigin: string): Response | null {
  return refuseNonLoopbackHostBase(request, expectedOrigin, {
    invalidOriginMessage: EDITOR_INVALID_ORIGIN_MESSAGE,
  });
}

/**
 * Unified same-origin authenticated POST guard:
 * enforces `POST`, loopback `Host` matching `auth.origin`, `Origin === auth.origin`,
 * and constant-time `Authorization: Bearer <token>` without duplicate headers.
 */
export function refusePostRequest(request: Request, auth: EditorAuthContext): Response | null {
  return refuseLoopbackPost(request, {
    ...auth,
    invalidOriginMessage: EDITOR_INVALID_ORIGIN_MESSAGE,
    originMessage: EDITOR_ORIGIN_MESSAGE,
    tokenMessage: EDITOR_TOKEN_MESSAGE,
  });
}

/**
 * Guard for authenticated GET endpoints (`/api/content/*`, `/api/repair/state`):
 * enforces loopback `Host` matching `auth.origin` and constant-time `Authorization: Bearer <token>`.
 */
export function refuseBearerRequest(request: Request, auth: EditorAuthContext): Response | null {
  return refuseLoopbackBearer(request, {
    ...auth,
    invalidOriginMessage: EDITOR_INVALID_ORIGIN_MESSAGE,
    tokenMessage: EDITOR_TOKEN_MESSAGE,
  });
}

/**
 * Unified authenticated WebSocket upgrade guard:
 * enforces loopback `Host` matching `auth.origin`, exact `Origin`, and Bearer subprotocol via `refuseWsUpgrade`.
 */
export function refuseEditorWsUpgrade(
  request: Request,
  auth: EditorWsAuthContext,
): Response | null {
  return refuseLoopbackWsUpgrade(request, {
    ...auth,
    invalidOriginMessage: EDITOR_INVALID_ORIGIN_MESSAGE,
    originMessage: auth.originMessage ?? EDITOR_ORIGIN_MESSAGE,
    tokenMessage: auth.tokenMessage ?? EDITOR_TOKEN_MESSAGE,
  });
}

/**
 * Reads a bounded request body with request-smuggling header checks (`Content-Length` + `Transfer-Encoding`)
 * and a streaming read timeout (`408 Request Timeout`).
 */
export async function readBoundedBytes(
  request: Request,
  maxBytes: number,
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<Result.Result<Uint8Array, Response>> {
  const bytesResult = await readBoundedBodyBytes(request, { maxBytes, timeoutMs });
  if (Result.isFailure(bytesResult)) {
    return Result.fail(loopbackBodyErrorResponse(bytesResult.failure));
  }
  return Result.succeed(bytesResult.success);
}

/** Parses a bounded JSON request body and validates it strictly (`onExcessProperty: "error"`). */
export async function decodeStrictJsonBody<A>(
  request: Request,
  schema: Schema.Decoder<A, never>,
  maxBytes: number = DEFAULT_JSON_BODY_MAX_BYTES,
  timeoutMs: number = DEFAULT_BODY_READ_TIMEOUT_MS,
): Promise<Result.Result<A, Response>> {
  return decodeStrictLoopbackJsonBody(request, schema, { maxBytes, timeoutMs });
}
