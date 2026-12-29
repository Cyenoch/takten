import { join } from "node:path";
import { captureBuildInputs, type LoadedAuthoring } from "@takten/build";
import { exportMovie, type MovieProgress } from "@takten/build/play";
import type { LiveSession } from "@takten/session";
import type { ToolHost } from "@takten/tools-host";
import { Effect, FiberSet, Queue, Result, Stream } from "effect";
import { Ndjson } from "effect/encoding";

import { decodeStrictJsonBody, refusePostRequest, SECURITY_HEADERS } from "./authGuard";
import { movieEvent, movieRequest } from "./movieProtocol";

const render = Effect.fn("Editor.movie")(function* (
  session: LiveSession<LoadedAuthoring>,
  { file, expectedRevision }: typeof movieRequest.Type,
  progress: (event: MovieProgress) => void,
) {
  const { root } = session.project;
  const { host, receipt } = yield* captureBuildInputs(
    root,
    Effect.tryPromise({
      try: () => session.documents.snapshot(expectedRevision),
      catch: (cause) => cause,
    }),
  );
  const path = `.takten/exports/movies/${crypto.randomUUID()}.mp4`;
  const { frames, fps } = yield* exportMovie(host, {
    file,
    out: join(root, path),
    boundaryRoot: root,
    progress,
  });
  return movieEvent.cases.Complete.make({ path, frames, fps, revision: receipt.revision });
}, Effect.scoped);

export const mountMovie = Effect.fn("Editor.mountMovie")(function* (
  host: ToolHost,
  session: LiveSession<LoadedAuthoring>,
) {
  const auth = { origin: new URL(session.url).origin, token: session.token };
  const run = yield* FiberSet.makeRuntimePromise();
  yield* host.server.route(
    "/api/movie",
    async (request) => {
      const refused = refusePostRequest(request, auth);
      if (refused) return refused;
      const input = await decodeStrictJsonBody(request, movieRequest);
      if (Result.isFailure(input)) return input.failure;
      const body = Stream.callback<typeof movieEvent.Type>(
        Effect.fnUntraced(function* (queue) {
          const progress = (event: MovieProgress) =>
            Queue.offerUnsafe(queue, movieEvent.cases.Progress.make(event));
          const result = yield* Effect.tryPromise({
            try: (signal) =>
              run(render(session, input.success, progress), {
                signal: AbortSignal.any([request.signal, signal]),
              }),
            catch: (cause) => cause,
          }).pipe(
            Effect.catch((cause) =>
              Effect.succeed(
                movieEvent.cases.Failed.make({
                  message: cause instanceof Error ? cause.message : String(cause),
                }),
              ),
            ),
          );
          yield* Queue.offer(queue, result);
          yield* Queue.end(queue);
        }),
        { bufferSize: 4, strategy: "sliding" },
      ).pipe(Stream.pipeThroughChannel(Ndjson.encodeSchema(movieEvent)()), Stream.toReadableStream);
      return new Response(body, {
        headers: {
          ...SECURITY_HEADERS,
          "Content-Type": "application/x-ndjson",
          "Cache-Control": "no-store",
        },
      });
    },
    "editor-movie",
  );
});
