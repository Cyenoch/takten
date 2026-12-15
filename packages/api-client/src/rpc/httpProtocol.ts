import { Platform, type PlatformHttpSend } from "@takten/platform";
import { Effect, Layer } from "effect";
import { RpcClient, RpcClientError, type RpcMessage, RpcSerialization } from "effect/rpc";

import { ensureUtf8TextCodecGlobal } from "./utf8";

export interface PlatformRpcHttpOptions {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly timeoutMs?: number;
  /** Optional override for tests; defaults to `(yield* Platform).httpSend`. */
  readonly httpSend?: PlatformHttpSend;
}

function makeClientDefect(message: string, cause?: unknown): RpcClientError.RpcClientError {
  return new RpcClientError.RpcClientError({
    reason: new RpcClientError.RpcClientDefect({
      message,
      cause,
    }),
  });
}

function decodeHttpBodyAsText(data: ArrayBuffer | string): string {
  if (typeof data === "string") {
    return data;
  }
  ensureUtf8TextCodecGlobal();
  return new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(data));
}

function buildRequestHeaders(
  staticHeaders: Readonly<Record<string, string>> | undefined,
  rpcHeaders: ReadonlyArray<readonly [string, string]>,
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (staticHeaders !== undefined) {
    for (const [k, v] of Object.entries(staticHeaders)) {
      merged[k.toLowerCase()] = v;
    }
  }
  for (const [k, v] of rpcHeaders) {
    merged[k.toLowerCase()] = v;
  }
  merged["content-type"] = RpcSerialization.json.contentType;
  merged["accept"] = RpcSerialization.json.contentType;
  return merged;
}

/**
 * Unary-only `RpcClient.Protocol` over `@takten/platform`'s `httpSend` (`POST` + JSON string body).
 * - Fixed `RpcSerialization.json` wire format (`PlatformHttpRequest.data` is string-only on mini-games).
 * - Zero `URLSearchParams`, zero `DELETE` body, zero Web `fetch` / `AbortController` / `URL`.
 * - Zero automatic retry/replay of writes.
 */
export const makePlatformRpcHttpProtocol = (
  options: PlatformRpcHttpOptions,
): Effect.Effect<RpcClient.Protocol["Service"], never, Platform> =>
  Effect.gen(function* () {
    const platform = options.httpSend !== undefined ? undefined : yield* Platform;
    const httpSend = options.httpSend ?? platform!.httpSend;
    const timeoutMs = options.timeoutMs ?? 15_000;

    return yield* RpcClient.Protocol.make((writeResponse) =>
      Effect.succeed({
        supportsAck: false,
        supportsTransferables: false,
        codecFor: RpcSerialization.json.codecFor,
        send: (clientId, message) => {
          if (message._tag !== "Request") {
            return Effect.void;
          }
          return Effect.gen(function* () {
            const parser = RpcSerialization.json.makeUnsafe();
            const encoded = yield* Effect.try({
              try: () => parser.encode(message),
              catch: (cause) => makeClientDefect("Failed to encode HTTP RPC request", cause),
            });
            if (typeof encoded !== "string") {
              return yield* Effect.fail(
                makeClientDefect("HTTP RPC fallback requires JSON string encoding"),
              );
            }

            const header = buildRequestHeaders(options.headers, message.headers);
            const httpRes = yield* httpSend({
              url: options.url,
              method: "POST",
              header,
              data: encoded,
              timeout: timeoutMs,
              responseType: "text",
            }).pipe(
              Effect.mapError((cause) =>
                makeClientDefect(`HTTP RPC transport failed for ${options.url}`, cause),
              ),
            );

            if (httpRes.statusCode < 200 || httpRes.statusCode >= 300) {
              return yield* Effect.fail(
                makeClientDefect(`HTTP RPC returned non-2xx status ${httpRes.statusCode}`, httpRes),
              );
            }

            const text = yield* Effect.try({
              try: () => decodeHttpBodyAsText(httpRes.data),
              catch: (cause) => makeClientDefect("Invalid UTF-8 in HTTP RPC response", cause),
            });

            const decoded = yield* Effect.try({
              try: () => parser.decode(text) as ReadonlyArray<RpcMessage.FromServerEncoded>,
              catch: (cause) => makeClientDefect("Malformed JSON in HTTP RPC response", cause),
            });

            if (!Array.isArray(decoded) || decoded.length === 0) {
              return yield* Effect.fail(makeClientDefect("Empty HTTP RPC response envelope", text));
            }

            let sawTerminalExit = false;
            for (const item of decoded) {
              if (item._tag === "Chunk") {
                return yield* Effect.fail(
                  makeClientDefect(
                    "Streaming RPC responses are not supported over HTTP unary fallback",
                    item,
                  ),
                );
              }
              if (
                (item._tag === "Exit" && String(item.requestId) === String(message.id)) ||
                item._tag === "Defect" ||
                item._tag === "ClientProtocolError"
              ) {
                sawTerminalExit = true;
              }
              yield* writeResponse(clientId, item);
            }

            if (!sawTerminalExit) {
              return yield* Effect.fail(
                makeClientDefect(
                  `HTTP RPC response ended without terminal Exit for request ${String(message.id)}`,
                  decoded,
                ),
              );
            }
          });
        },
      }),
    );
  });

export const layerPlatformRpcHttpProtocol = (
  options: PlatformRpcHttpOptions,
): Layer.Layer<RpcClient.Protocol, never, Platform> =>
  Layer.effect(RpcClient.Protocol, makePlatformRpcHttpProtocol(options));
