import { realpathSync } from "node:fs";
import { AssetsServiceKey, type LoadedAuthoring } from "@takten/build";
import { modelGeneration } from "./modelGeneration";
import {
  artifactReceipt,
  modelTools,
  readArtifact,
  runModelTool,
  modelError,
  workspaceModel,
} from "@takten/media/model-tools";
import type { LiveSession } from "@takten/session";
import type { ToolHost } from "@takten/tools-host";
import { Effect, FiberSet, Result, Schema } from "effect";
import { lightBake, lightReviewRequest } from "./lightBake";
import {
  decodeStrictJsonBody,
  refusePostRequest,
  MAX_CODE_JSON_BODY_BYTES,
  SECURITY_HEADERS,
} from "./authGuard";

const workspace = Schema.Struct({
  source: Schema.optionalKey(Schema.Literal("session")),
  expectedRevision: Schema.optionalKey(Schema.NonEmptyString),
  model: Schema.NonEmptyString,
  topic: Schema.Literal("workspace"),
});
const source = Schema.Struct({
  model: Schema.NonEmptyString,
  expectedRevision: Schema.NonEmptyString,
});

export const mountModelTools = Effect.fn("Editor.mountModelTools")(function* (
  host: ToolHost,
  session: LiveSession<LoadedAuthoring>,
) {
  const auth = { origin: new URL(session.url).origin, token: session.token };
  const run = yield* FiberSet.makeRuntimePromise();
  const headers = { ...SECURITY_HEADERS, "Cache-Control": "no-store" };
  const failure = (error: unknown) => {
    const diagnostic = modelError(error).problems[0]!;
    return Response.json(diagnostic, {
      status: diagnostic.code === "CONFLICT" ? 409 : 400,
      headers,
    });
  };
  const assets = yield* host.service(AssetsServiceKey);
  yield* host.server.route(
    "/api/models/lighting",
    async (request) => {
      const refused = refusePostRequest(request, auth);
      if (refused) return refused;
      const input = await decodeStrictJsonBody(
        request,
        lightReviewRequest,
        MAX_CODE_JSON_BODY_BYTES,
      );
      if (Result.isFailure(input)) return input.failure;
      const result = await run(Effect.result(lightBake(session, assets, input.success)), {
        signal: request.signal,
      });
      if (Result.isFailure(result)) return failure(result.failure);
      if (Array.isArray(result.success)) return Response.json(result.success, { headers });
      return new Response(result.success, { headers });
    },
    "editor-models",
  );
  yield* host.server.route(
    "/api/models/generation",
    async (request) => {
      const refused = refusePostRequest(request, auth);
      if (refused) return refused;
      const query = await decodeStrictJsonBody(
        request,
        Schema.Struct({ model: Schema.NonEmptyString }),
      );
      if (Result.isFailure(query)) return query.failure;
      try {
        return Response.json(
          await modelGeneration(session, assets, query.success.model, request.signal),
          { headers },
        );
      } catch (error) {
        return failure(error);
      }
    },
    "editor-models",
  );
  for (const tool of modelTools) {
    yield* host.server.route(
      "/api/models/" + tool.name.replace(".", "/"),
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const body = await decodeStrictJsonBody(
          request,
          Schema.JsonObject,
          MAX_CODE_JSON_BODY_BYTES,
        );
        if (Result.isFailure(body)) return body.failure;
        if (tool.name === "motion.inspect" && body.success.topic === "workspace") {
          const query = Schema.decodeUnknownResult(workspace)(body.success, {
            onExcessProperty: "error",
          });
          if (Result.isFailure(query)) return failure(query.failure);
          try {
            return Response.json(await workspaceModel(session, query.success, "inspect"), {
              headers,
            });
          } catch (error) {
            return failure(error);
          }
        }
        const response = await run(
          Effect.result(
            runModelTool(
              host,
              tool,
              { source: "session", ...body.success },
              { liveAuthoring: session.authoring },
            ),
          ),
          { signal: request.signal },
        );
        if (Result.isFailure(response)) return failure(response.failure);
        const { result, png } = response.success;
        return Response.json(
          {
            ...result,
            ...(png && {
              images: [{ mimeType: "image/png", data: Buffer.from(png).toString("base64") }],
            }),
          },
          { headers },
        );
      },
      "editor-models",
    );
  }
  yield* host.server.route(
    "/api/models/motion/source",
    async (request) => {
      const refused = refusePostRequest(request, auth);
      if (refused) return refused;
      const query = await decodeStrictJsonBody(request, source);
      if (Result.isFailure(query)) return query.failure;
      try {
        const bytes = await workspaceModel(session, query.success, "source");
        return new Response(new Uint8Array(bytes), {
          headers: { ...headers, "Content-Type": "model/gltf-binary" },
        });
      } catch (error) {
        return failure(error);
      }
    },
    "editor-models",
  );
  yield* host.server.route(
    "/api/models/download",
    async (request) => {
      const refused = refusePostRequest(request, auth);
      if (refused) return refused;
      const receipt = await decodeStrictJsonBody(request, artifactReceipt);
      if (Result.isFailure(receipt)) return receipt.failure;
      const { path } = receipt.success;
      const mime = path.endsWith(".glb")
        ? "model/gltf-binary"
        : path.endsWith(".png")
          ? "image/png"
          : "application/json";
      try {
        const bytes = readArtifact(realpathSync(session.project.root), receipt.success);
        return new Response(new Uint8Array(bytes), {
          headers: {
            ...headers,
            "Content-Type": mime,
            "Content-Disposition": 'attachment; filename="' + path.split("/").at(-1) + '"',
          },
        });
      } catch (error) {
        return failure(error);
      }
    },
    "editor-models",
  );
});
