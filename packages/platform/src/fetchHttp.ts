import { Effect } from "effect";

import { DownloadError, downloadError } from "./downloadError";
import { PlatformError } from "./errors";
import type { PlatformHttpMethod, PlatformHttpResponse, PlatformHttpSend } from "./http";

const SUPPORTED_METHODS: ReadonlySet<string> = new Set<PlatformHttpMethod>([
  "GET",
  "POST",
  "PUT",
  "DELETE",
]);

function readHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value;
  });
  return result;
}

/**
 * Builds the constrained HTTP sender backed by standard `fetch` + `AbortController`
 * for web and headless targets, matching the exact method/body restrictions of mini games.
 */
export function createFetchHttpSend(
  tag: string,
  fetchImpl?: typeof fetch,
  policy?: Pick<RequestInit, "mode" | "redirect" | "referrerPolicy">,
): PlatformHttpSend {
  return Effect.fn("Platform.httpSend")(function* (req) {
    const method = req.method ?? "GET";
    if (!SUPPORTED_METHODS.has(method)) {
      return yield* new PlatformError({
        detail: `${tag} unsupported HTTP method "${String(method)}": only GET, POST, PUT, DELETE are allowed`,
      });
    }
    if ((method === "GET" || method === "DELETE") && req.data !== undefined) {
      return yield* new PlatformError({
        detail: `${tag} ${method} requests cannot carry a body`,
      });
    }
    if (
      (method === "POST" || method === "PUT") &&
      req.data !== undefined &&
      typeof req.data !== "string"
    ) {
      return yield* new PlatformError({
        detail: `${tag} ${method} request body must be a string`,
      });
    }
    const what = `${tag} ${method} ${req.url}`;
    const responseType = req.responseType ?? "text";

    return yield* Effect.callback<PlatformHttpResponse, DownloadError>((resume) => {
      let settled = false;
      let timedOut = false;
      const controller = new AbortController();
      const timeoutHandle =
        req.timeout !== undefined && req.timeout > 0
          ? setTimeout(() => {
              timedOut = true;
              controller.abort();
            }, req.timeout)
          : undefined;

      const clearTimer = () => {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      };

      const init: RequestInit = {
        ...policy,
        ...(req.redirect && { redirect: req.redirect }),
        method,
        signal: controller.signal,
        ...(req.header !== undefined && { headers: req.header }),
        ...((method === "POST" || method === "PUT") &&
          req.data !== undefined && { body: req.data }),
      };

      Promise.resolve()
        .then(() => (fetchImpl ?? globalThis.fetch)(req.url, init))
        .then(async (response) => {
          const data =
            responseType === "arraybuffer" ? await response.arrayBuffer() : await response.text();
          if (settled) return;
          settled = true;
          clearTimer();
          resume(
            Effect.succeed({
              statusCode: response.status,
              data,
              header: readHeaders(response.headers),
            }),
          );
        })
        .catch((cause: unknown) => {
          if (settled) return;
          settled = true;
          clearTimer();
          const detail = timedOut
            ? `${what}: timed out after ${req.timeout} ms`
            : `${what}: ${String(cause)}`;
          resume(Effect.fail(downloadError("network", detail, { cause })));
        });

      return Effect.sync(() => {
        if (settled) return;
        settled = true;
        clearTimer();
        controller.abort();
      });
    });
  });
}
