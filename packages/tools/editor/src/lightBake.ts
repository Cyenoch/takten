import type { AssetsService } from "@takten/build";
import type { LiveSession } from "@takten/session";
import { Effect, Schema } from "effect";

const selection = {
  file: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  surfaces: Schema.Array(Schema.NonEmptyString).check(Schema.isMinLength(1)),
  expectedRevision: Schema.NonEmptyString,
};
const grid = Schema.Struct({ x: Schema.Finite, y: Schema.Finite, z: Schema.Finite });
export const lightBakeRequest = Schema.Union([
  Schema.Struct({ ...selection, kind: Schema.Literal("shadow"), side: Schema.Int }),
  Schema.Struct({
    ...selection,
    kind: Schema.Literal("probe"),
    size: grid,
    resolution: grid,
    emitters: Schema.Array(Schema.NonEmptyString),
  }),
]);
export const lightReviewRequest = Schema.Union([
  lightBakeRequest,
  Schema.Struct({
    kind: Schema.Literal("changes"),
    sources: Schema.Record(Schema.String, Schema.NonEmptyString),
  }),
]);

/** The project receives the original file. Only the edit viewport takes the imported texture. */
export const lightBake = Effect.fn("Editor.lightBake")(function* (
  session: LiveSession,
  assets: AssetsService,
  request: typeof lightReviewRequest.Type,
) {
  return yield* Effect.tryPromise({
    try: async (signal) => {
      if (request.kind === "changes") {
        const paths = Object.keys(request.sources);
        // A conflict can affect several occurrences, textures and GLBs at once.
        return session.documents.inspect(
          undefined,
          (_, __, { assetsDir }, binaries) =>
            paths.filter(
              (path) => binaries.get(assetsDir + "/" + path)?.digest !== request.sources[path],
            ),
          ({ assetsDir }) => paths.map((path) => assetsDir + "/" + path),
        );
      }
      const { bakeSceneLighting } = await import("@takten/media/model-bake");
      const { bytes, ...review } = await bakeSceneLighting(session, request, signal);
      const result = new FormData();
      const asset = new Blob([new Uint8Array(bytes)]);
      result.set("asset", asset);
      result.set("review", JSON.stringify(review));
      if (review.kind === "shadow") {
        const { file } = await assets.convert("preview.layers.png", asset, {
          project: session.project,
          target: "dev",
          signal,
        });
        result.set("texture", file.content);
      }
      signal.throwIfAborted();
      return result;
    },
    catch: (cause) => cause,
  });
});
