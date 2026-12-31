import { realpathSync } from "node:fs";
import { relative } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  loadAuthoring,
  scanAssets,
  type LoadedAuthoring,
} from "@takten/build";
import { voxelKind } from "@takten/voxel/authoring";
import { openSession, type LiveSession } from "@takten/session";
import { sha256Hex, type ToolHost } from "@takten/tools-host";
import { Effect } from "effect";
import { identity, selectModel } from "./input";
import type { MotionInspection } from "../motion";
import { publishArtifact } from "./artifacts";
import { describeModel, modelCapabilities } from "./catalog";
import { modelError, checkSize, type Report } from "./report";
import type { Args, ModelTool, ModelRequest } from "./requests";

export { artifactReceipt, readArtifact } from "./artifacts";
export { modelCapabilities } from "./catalog";
export { modelTools, type ModelTool } from "./requests";
export { modelError, summaryOf } from "./report";
export { resolveInput, type ModelInput } from "./input";
export type MotionInspectionInput = Args<"motion.inspect">;

type WorkspaceSession = Pick<LiveSession, "project" | "documents">;
type WorkspaceSelection = { model: string; expectedRevision?: string };

// Unrelated edits advance the session revision but leave the imported skeleton and takes intact.
const lastInspection = new WeakMap<LiveSession["documents"], MotionInspection>();

export function workspaceModel(
  session: WorkspaceSession,
  query: WorkspaceSelection,
  action: "source",
): Promise<Uint8Array>;
export function workspaceModel(
  session: WorkspaceSession,
  query: WorkspaceSelection,
  action: "inspect",
): Promise<object>;
export async function workspaceModel(
  { documents, project }: WorkspaceSession,
  { model, expectedRevision }: WorkspaceSelection,
  action: "source" | "inspect",
): Promise<object> {
  const folder = relative(project.root, project.assetsDir).replaceAll("\\", "/");
  if (model.split("/").some((part) => !part || part.startsWith(".")) || /[\\:\0]/.test(model))
    throw new Error("[INVALID_INPUT] Expected an asset-relative model path.");
  const file = folder + "/" + model;
  if (action === "inspect" && model.endsWith(".voxel")) {
    return documents.inspect(expectedRevision, ({ revision }, _, { data }) => {
      const doc = data.get(file);
      if (!doc) throw new Error("[NOT_FOUND] No editable model at " + file);
      return { revision, model, digest: sha256Hex(voxelKind.serialize(doc)) };
    });
  }
  const { revision, bytes, digest } = await documents.inspect(
    expectedRevision,
    ({ revision }, _, __, binaries) => {
      const binary = binaries.get(file);
      if (
        !binary ||
        !/\.glb$/i.test(model) ||
        !scanAssets(project).some((asset) => asset.path === model)
      )
        throw new Error("[NOT_FOUND] Expected a GLB asset: " + model);
      return { revision, ...binary };
    },
    () => [file],
  );
  if (action === "source") return bytes;
  let inspection = lastInspection.get(documents);
  if (inspection?.model !== model || inspection.digest !== digest) {
    inspection = await (await import("../motion")).inspectMotion(bytes, model);
    lastInspection.set(documents, inspection);
  }
  return { revision, ...inspection };
}

export const runModelTool = Effect.fn("Models.run")(
  function* (
    host: ToolHost,
    tool: ModelTool,
    raw: unknown,
    options: {
      publishImages?: boolean;
      liveAuthoring?: LoadedAuthoring;
      activeLayers?: (
        input: MotionInspectionInput,
      ) => Effect.Effect<Record<string, unknown>, unknown>;
    } = {},
  ) {
    const request: ModelRequest = yield* tool.decode(raw);
    if (request.name === "motion.inspect") {
      const { step, run, recording, seed, scene } = request.args;
      if (step !== undefined || run || recording || seed !== undefined || scene) {
        if (!options.activeLayers)
          return yield* Effect.fail(new Error("Use CLI or MCP to inspect active layers"));
        const result = yield* options.activeLayers(request.args);
        yield* Effect.try({ try: () => checkSize(result), catch: modelError });
        const report: Report = { result };
        return report;
      }
    }
    const project = yield* host.project.current;
    const assets = yield* host.service(AssetsServiceKey);
    const session = yield* Effect.acquireRelease(
      openSession(host, {
        pinUntilClose: true,
        ...(request.args.source && { source: request.args.source }),
      }),
      (active) => Effect.sync(() => active.close()),
      { interruptible: true },
    );
    const { client } = session;
    const authoring = session.authoring ?? options.liveAuthoring;
    const modules =
      !authoring && !request.name.startsWith("voxel.")
        ? yield* (yield* host.service(BuildServiceKey)).generateModules(undefined, "isolated")
        : undefined;
    return yield* Effect.tryPromise({
      try: async (signal): Promise<Report> => {
        const { expectedRevision } = request.args;
        const snapshot = await client.request({
          type: "snapshot",
          ...(expectedRevision &&
            request.name !== "collision.accept" &&
            !(request.name === "motion.bake" && request.args.publish) && { expectedRevision }),
        });
        const { revision, source } = snapshot;
        if (
          request.name === "collision.inspect" ||
          request.name === "collision.preview" ||
          request.name === "collision.accept"
        ) {
          const { collisionReport } = await import("../../collision/report");
          return collisionReport(
            project,
            client,
            snapshot,
            request,
            authoring ?? (await loadAuthoring(project, modules)),
            signal,
            !!options.liveAuthoring,
          );
        }
        const { catalog, assetsFolder } = client.state;
        const registered = session.live ? "session" : assets.kinds(project).has("model3d");
        const domain = request.name.startsWith("voxel.") ? "voxel" : "motion";
        if (
          (request.name === "voxel.inspect" || request.name === "motion.inspect") &&
          request.args.topic === "schema"
        ) {
          return {
            result: {
              source,
              revision,
              ...describeModel(snapshot, domain, catalog, registered, assetsFolder, request.args),
            },
          };
        }
        const { available, missing } = modelCapabilities(catalog, registered, domain);
        const inline = request.name === "voxel.preview" && request.args.document;
        const inspecting = request.name === "motion.inspect" || request.name === "voxel.inspect";
        if (!inline && !inspecting && !available.edit)
          throw new Error("[MISSING_REGISTRATION] Register " + missing.join(", "));
        const root = realpathSync(project.root);
        const selection = await selectModel(root, client, snapshot, request, signal);
        signal.throwIfAborted();
        const report =
          request.name === "motion.bake"
            ? await (
                await import("./sprites")
              ).bakeSprites(
                selection,
                request.args,
                authoring ?? (await loadAuthoring(project, modules)),
                client,
              )
            : request.name === "voxel.inspect" ||
                request.name === "voxel.preview" ||
                request.name === "voxel.export"
              ? await (await import("./voxel")).voxelReport(selection, request)
              : await (
                  await import("./motion")
                ).motionReport(
                  selection,
                  request,
                  authoring ?? (await loadAuthoring(project, modules)),
                );
        const result = {
          ...identity(selection),
          ...report.result,
          ...(selection.proposal && {
            commands: selection.proposal.commands,
            ...selection.proposal.details,
          }),
        };
        checkSize(result, report.png && options.publishImages ? 512 : 0);
        if (report.png && options.publishImages) {
          const image = await publishArtifact(
            root,
            domain + "-preview",
            "png",
            report.png,
            selection.recheck,
          );
          return { result: { ...result, images: [{ ...image, mimeType: "image/png" }] } };
        }
        if (!("path" in report.result)) await selection.recheck();
        return { ...report, result };
      },
      catch: modelError,
    });
  },
  Effect.scoped,
  Effect.mapError(modelError),
);
