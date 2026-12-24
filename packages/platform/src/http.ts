import type { Effect } from "effect";

import type { DownloadError } from "./downloadError";
import type { PlatformError } from "./errors";

export { DownloadError } from "./downloadError";
export { PlatformError } from "./errors";
export { createFetchHttpSend } from "./fetchHttp";

export type PlatformHttpMethod = "GET" | "POST" | "PUT" | "DELETE";

export interface PlatformHttpRequestBase {
  readonly url: string;
  /** Reject redirects for origin-bound requests on fetch hosts. */
  readonly redirect?: "error";
  readonly header?: Readonly<Record<string, string>>;
  readonly timeout?: number;
  readonly responseType?: "arraybuffer" | "text";
}

export type PlatformHttpRequest =
  | (PlatformHttpRequestBase & {
      readonly method?: "GET" | "DELETE";
      readonly data?: undefined;
    })
  | (PlatformHttpRequestBase & {
      readonly method: "POST" | "PUT";
      /** Only allowed on `POST` and `PUT`; `DELETE` must not carry a body (Douyin puts `DELETE` `data` into query). */
      readonly data?: string;
    });

export interface PlatformHttpResponse {
  readonly statusCode: number;
  readonly data: ArrayBuffer | string;
  readonly header: Readonly<Record<string, string>>;
}

export type PlatformHttpSend<R = never> = (
  request: PlatformHttpRequest,
) => Effect.Effect<PlatformHttpResponse, DownloadError | PlatformError, R>;
