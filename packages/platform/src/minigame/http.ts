import { Effect, Semaphore } from "effect";

import { DownloadError, downloadError } from "../downloadError";
import { PlatformError } from "../errors";
import type {
  PlatformHttpMethod,
  PlatformHttpRequest,
  PlatformHttpRequestBase,
  PlatformHttpResponse,
  PlatformHttpSend,
} from "../types";
import type {
  HostCallbacks,
  HostRequest,
  HostRequestMethod,
  HostRequestResult,
  HostRequestTask,
  MiniGameHost,
} from "./api";

/** Below the documented caps on parallel requests: 10 on WeChat, 15 on Douyin. */
export const MAX_CONCURRENT_REQUESTS = 8;

const SUPPORTED_METHODS: ReadonlySet<string> = new Set<HostRequestMethod>([
  "GET",
  "POST",
  "PUT",
  "DELETE",
]);

export type MiniGameHttpMethod = PlatformHttpMethod;
export type MiniGameHttpRequestBase = PlatformHttpRequestBase;
export type MiniGameHttpRequest = PlatformHttpRequest;
export type MiniGameHttpResponse = PlatformHttpResponse;

export interface MiniGameHttp {
  /** Sends a constrained HTTP request (`GET | POST | PUT | DELETE`), calling `task.abort()` on fiber interruption. */
  readonly send: PlatformHttpSend;
}

/** Builds the shared, concurrency-bounded HTTP sender for a WeChat / Douyin mini-game host. */
export function createMiniGameHttp(host: MiniGameHost): MiniGameHttp {
  const { api } = host;
  const tag = `[platform/${host.name}]`;
  const semaphore = Semaphore.makeUnsafe(MAX_CONCURRENT_REQUESTS);

  const send: MiniGameHttp["send"] = Effect.fn("Platform.minigame.httpSend")(function* (req) {
    const method = req.method ?? "GET";
    if (!SUPPORTED_METHODS.has(method)) {
      return yield* new PlatformError({
        detail: `${tag} unsupported HTTP method "${String(method)}": mini games only support GET, POST, PUT, DELETE`,
      });
    }
    if ((method === "GET" || method === "DELETE") && req.data !== undefined) {
      return yield* new PlatformError({
        detail: `${tag} ${method} requests cannot carry a body on mini games`,
      });
    }
    if (
      (method === "POST" || method === "PUT") &&
      req.data !== undefined &&
      typeof req.data !== "string"
    ) {
      return yield* new PlatformError({
        detail: `${tag} ${method} request body must be a string on mini games`,
      });
    }
    const what = `${tag} ${method} ${req.url}`;
    const responseType = req.responseType ?? "text";

    return yield* semaphore.withPermits(1)(
      Effect.callback<MiniGameHttpResponse, DownloadError>((resume) => {
        let settled = false;
        let aborted = false;
        let task: HostRequestTask | undefined;

        const callbacks: HostCallbacks<HostRequestResult> = {
          success(result) {
            if (settled || aborted) return;
            settled = true;
            resume(
              Effect.succeed({
                statusCode: result.statusCode,
                data: result.data,
                header: result.header ?? {},
              }),
            );
          },
          fail({ errMsg }) {
            if (settled || aborted) return;
            settled = true;
            resume(Effect.fail(downloadError("network", `${what}: ${errMsg}`)));
          },
        };

        const options: HostRequest =
          method === "POST" || method === "PUT"
            ? {
                url: req.url,
                method,
                ...(req.header !== undefined && { header: req.header }),
                ...(req.data !== undefined && { data: req.data }),
                ...(req.timeout !== undefined && { timeout: req.timeout }),
                dataType: "string",
                responseType,
                ...callbacks,
              }
            : {
                url: req.url,
                method,
                ...(req.header !== undefined && { header: req.header }),
                ...(req.timeout !== undefined && { timeout: req.timeout }),
                dataType: "string",
                responseType,
                ...callbacks,
              };

        try {
          task = api.request(options);
        } catch (cause) {
          if (!settled) {
            settled = true;
            resume(
              Effect.fail(
                downloadError(
                  "network",
                  `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
                ),
              ),
            );
          }
          return;
        }

        return Effect.sync(() => {
          if (settled || aborted) return;
          aborted = true;
          try {
            task?.abort();
          } catch {
            // Host abort errors during fiber interruption cannot be delivered to the cancelled caller.
          }
        });
      }),
    );
  });

  return { send };
}
