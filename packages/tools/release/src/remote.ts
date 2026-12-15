import { isRemoteFile } from "@takten/build";
import { Duration, Effect, Option } from "effect";
import { HttpClient, HttpClientResponse } from "effect/http";

import { errorMessage, ReleaseError } from "./errors";
import type { Manifest } from "./manifest";

const PARALLEL = 16;
const DEFAULT_TIMEOUT_MS = 30_000;

export interface RemoteCheckOptions {
  /** Per-file request + body download timeout in milliseconds. Defaults to 30 seconds. */
  readonly timeoutMs?: number;
}

const cancelResponseBody = (response: HttpClientResponse.HttpClientResponse) => {
  const web = HttpClientResponse.toWeb(response);
  if (Option.isNone(web)) return Effect.void;
  return Effect.tryPromise(() => web.value.body?.cancel() ?? Promise.resolve()).pipe(Effect.ignore);
};

/**
 * Files of the release that its server does not have, or has with other content, one line each. It downloads all of them:
 * a game does not accept a file whose content does not fit its name, and a size says too little.
 */
export const missingOnServer: (
  manifest: Manifest,
  options?: RemoteCheckOptions,
) => Effect.Effect<string[], ReleaseError, HttpClient.HttpClient> = Effect.fn(
  "Release.missingOnServer",
)(function* ({ remote }: Manifest, options: RemoteCheckOptions = {}) {
  if (!remote) return [];
  const client = yield* HttpClient.HttpClient;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { url, files } = remote;
  const check = ({ name, asset }: (typeof files)[number]) =>
    Effect.gen(function* () {
      const file = `${url}${name} (${asset})`;
      const responseOpt = yield* client.get(url + name).pipe(
        Effect.mapError(
          (cause) => new ReleaseError({ reason: `${file}: ${errorMessage(cause)}`, cause }),
        ),
        Effect.timeoutOption(Duration.millis(timeoutMs)),
      );
      if (Option.isNone(responseOpt)) {
        return yield* new ReleaseError({ reason: `${file}: timed out after ${timeoutMs} ms` });
      }
      const response = responseOpt.value;
      if (response.status !== 200) {
        yield* cancelResponseBody(response);
        return [`${file}: HTTP ${response.status}`];
      }
      const bufferOpt = yield* response.arrayBuffer.pipe(
        Effect.mapError(
          (cause) => new ReleaseError({ reason: `${file}: ${errorMessage(cause)}`, cause }),
        ),
        Effect.timeoutOption(Duration.millis(timeoutMs)),
        Effect.onInterrupt(() => cancelResponseBody(response)),
      );
      if (Option.isNone(bufferOpt)) {
        yield* cancelResponseBody(response);
        return yield* new ReleaseError({ reason: `${file}: timed out after ${timeoutMs} ms` });
      }
      const content = new Uint8Array(bufferOpt.value);
      if (isRemoteFile(name, content)) return [];
      return [`${file}: got ${content.length} bytes that are not this file`];
    });
  const results = yield* Effect.forEach(files, check, { concurrency: PARALLEL });
  return results.flat();
});
