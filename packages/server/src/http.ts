import { ByteSize, Context, Effect, Layer, Stream } from "effect";
import {
  HttpEffect,
  HttpIncomingMessage,
  HttpRouter,
  HttpServerError,
  HttpServerResponse,
  type HttpServerRequest,
} from "effect/http";

import type { DbPoolHealthService } from "./db/meta";
import { BadRequestError, PayloadTooLargeError } from "./errors";

/** Default maximum HTTP request body size (256 KiB). */
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;

/** Allow opaque player IDs and 128-character credit tickets past Effect's 100-character default. */
export const DEFAULT_MAX_PARAM_LENGTH = 1024;

export type ServerLifecycle = "serving" | "draining" | "stopped";

export interface ServerReadinessApi {
  readonly lifecycle: () => ServerLifecycle;
  readonly isDraining: () => boolean;
  readonly isReady: () => {
    readonly ready: boolean;
    readonly reason?: "draining" | "stopped" | "db_unhealthy";
  };
  readonly markDraining: () => void;
  readonly markStopped: () => void;
}

/** Tracks whether the server is accepting new traffic (`/readyz` returns `200` vs `503`). */
export class ServerReadiness extends Context.Service<ServerReadiness, ServerReadinessApi>()(
  "@takten/server/ServerReadiness",
) {}

/** Creates a standalone in-process readiness handle backed by an explicit `ServerLifecycle` union. */
export function createServerReadiness(options?: {
  readonly dbPoolHealth?: DbPoolHealthService;
}): ServerReadinessApi {
  let state: ServerLifecycle = "serving";
  return {
    lifecycle: () => state,
    isDraining: () => state !== "serving",
    isReady: () => {
      if (state === "stopped") {
        return { ready: false, reason: "stopped" };
      }
      if (state === "draining") {
        return { ready: false, reason: "draining" };
      }
      if (options?.dbPoolHealth !== undefined && !options.dbPoolHealth.isHealthy()) {
        return { ready: false, reason: "db_unhealthy" };
      }
      return { ready: true };
    },
    markDraining: () => {
      if (state === "serving") {
        state = "draining";
      }
    },
    markStopped: () => {
      state = "stopped";
    },
  };
}

/**
 * Adds `Cache-Control: no-store` by default to HTTP responses that do NOT already
 * declare an explicit `Cache-Control` header (allowing static/public endpoints to
 * set `Cache-Control: no-cache` or `public, max-age=...` without being overwritten).
 */
export const NoStoreMiddleware = HttpRouter.middleware(
  (httpEffect) =>
    HttpEffect.withPreResponseHandler(httpEffect, (_request, response) =>
      Effect.succeed(
        response.headers["cache-control"] !== undefined
          ? response
          : HttpServerResponse.setHeader(response, "Cache-Control", "no-store"),
      ),
    ),
  { global: true },
);

function isBodyTooLargeDefect(defect: unknown): boolean {
  if (!HttpServerError.isHttpServerError(defect)) return false;
  return defect.reason._tag === "RequestParseError" && defect.reason.reason === "BodyTooLarge";
}

/**
 * Global HTTP middleware enforcing a streaming byte cap via Effect's `HttpIncomingMessage.MaxBodySize`
 * without trusting `Content-Length` or consuming the body twice, and mapping `BodyTooLarge` defects
 * into structured JSON `413 PayloadTooLargeError` responses.
 */
export function maxBodySizeMiddleware(maxBytes: number = DEFAULT_MAX_BODY_BYTES) {
  const limit = ByteSize.bytes(maxBytes);
  return HttpRouter.middleware(
    (httpEffect) =>
      httpEffect.pipe(
        Effect.provideService(HttpIncomingMessage.MaxBodySize, limit),
        Effect.catchDefect((defect) =>
          isBodyTooLargeDefect(defect)
            ? Effect.succeed(
                HttpServerResponse.jsonUnsafe(
                  {
                    _tag: "PayloadTooLargeError",
                    error: `request body exceeds ${maxBytes} bytes`,
                    maxBytes,
                  },
                  {
                    status: 413,
                    headers: { "Cache-Control": "no-store" },
                  },
                ),
              )
            : Effect.die(defect),
        ),
      ),
    { global: true },
  );
}

/**
 * Streams and decodes a UTF-8 request body up to `maxBytes` for `handleRaw` endpoints
 * without trusting `Content-Length`, failing with structured `PayloadTooLargeError` or `BadRequestError`.
 */
export function readLimitedText(
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<string, BadRequestError | PayloadTooLargeError> {
  return Effect.suspend(() => {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let size = 0;
    let text = "";
    return request.stream.pipe(
      Stream.runForEach((chunk) =>
        Effect.suspend((): Effect.Effect<void, BadRequestError | PayloadTooLargeError> => {
          size += chunk.byteLength;
          if (size > maxBytes) {
            return Effect.fail(
              new PayloadTooLargeError({
                error: `request body exceeds ${maxBytes} bytes`,
                maxBytes,
              }),
            );
          }
          try {
            text += decoder.decode(chunk, { stream: true });
            return Effect.void;
          } catch (error) {
            if (error instanceof TypeError) {
              return Effect.fail(new BadRequestError({ error: "request body is not valid UTF-8" }));
            }
            return Effect.die(error);
          }
        }),
      ),
      Effect.catch((error) => {
        if (error instanceof PayloadTooLargeError || error instanceof BadRequestError) {
          return Effect.fail(error);
        }
        return Effect.fail(new BadRequestError({ error: "failed to read request body" }));
      }),
      Effect.flatMap(() =>
        Effect.try({
          try: () => text + decoder.decode(),
          catch: () => new BadRequestError({ error: "request body is not valid UTF-8" }),
        }),
      ),
    );
  });
}

/** Registers `/healthz` (`200`) and `/readyz` (`200` when ready, `503` when draining/stopped/db_unhealthy). */
export function healthRoutesLayer(readiness: ServerReadinessApi) {
  return HttpRouter.use((router) =>
    Effect.gen(function* () {
      yield* router.add(
        "GET",
        "/healthz",
        HttpServerResponse.jsonUnsafe({ ok: true }, { status: 200 }),
      );
      yield* router.add(
        "GET",
        "/readyz",
        Effect.sync(() => {
          const check = readiness.isReady();
          return check.ready
            ? HttpServerResponse.jsonUnsafe({ ready: true }, { status: 200 })
            : HttpServerResponse.jsonUnsafe(
                { ready: false, status: check.reason ?? "draining" },
                { status: 503 },
              );
        }),
      );
    }),
  );
}

/** Layer providing `ServerReadiness` from an existing readiness handle. */
export function serverReadinessLayer(readiness: ServerReadinessApi): Layer.Layer<ServerReadiness> {
  return Layer.succeed(ServerReadiness, readiness);
}
