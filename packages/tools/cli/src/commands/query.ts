import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import {
  CliRegistryService,
  definePlugin,
  jsonFlag,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
  wholeNumberFlag,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import { answerText, type NextAction } from "../answer";
import { selectedInput, snapshotFlags } from "../snapshot";
import { quoteShellArg } from "./new";
import {
  formatRowsCsv,
  loadSpatialContext,
  queryCameraVisibleEntities,
  queryPhysicsOverlaps,
  querySceneBounds,
  queryUiLayoutTree,
} from "../spatial";

const splitList = (value: Option.Option<string>): readonly string[] | undefined => {
  if (Option.isNone(value)) return undefined;
  const items = value.value
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  return items.length > 0 ? items : undefined;
};

const commonFlags = {
  ...snapshotFlags,
  dir: optionalDirArg(),
  scene: Flag.String("scene").pipe(Flag.withDescription("Scene file path"), Flag.optional),
  limit: wholeNumberFlag("limit", {
    min: 1,
    max: 200,
    default: 50,
    description: "Maximum items per page (1-200)",
  }),
  cursor: Flag.String("cursor").pipe(
    Flag.withDescription("Pagination cursor from previous query"),
    Flag.optional,
  ),
  fields: Flag.String("fields").pipe(
    Flag.withDescription("Comma-separated field projection (e.g. id,x,y,bounds.width)"),
    Flag.optional,
  ),
  format: Flag.Literals("format", ["json", "csv"]).pipe(
    Flag.withDescription("Output format (json or csv)"),
    Flag.optional,
  ),
  json: jsonFlag,
};

function pushOptFlag(flags: string[], name: string, value: Option.Option<string | number>): void {
  if (Option.isSome(value)) {
    flags.push(`--${name} ${quoteShellArg(String(value.value))}`);
  }
}

function emitQueryResult(
  print: (line: string) => void,
  subcommand: string,
  options: {
    readonly dir: Option.Option<string>;
    readonly scene: Option.Option<string>;
    readonly limit: number;
    readonly fields: Option.Option<string>;
    readonly format: Option.Option<"json" | "csv">;
    readonly json: boolean;
    readonly extraFlags: readonly string[];
  },
  result: { readonly nextCursor: string | null } & Record<string, unknown>,
  rows: readonly Record<string, unknown>[],
): void {
  const chosenFormat = Option.getOrUndefined(options.format);
  if (!options.json && chosenFormat === "csv") {
    const csv = formatRowsCsv(rows);
    if (csv.length > 0) print(csv.trimEnd());
    return;
  }
  const projectDir = Option.getOrElse(options.dir, () => ".");
  const next_actions: NextAction[] = [];
  if (result.nextCursor !== null) {
    const parts = ["takten", "query", subcommand];
    if (projectDir !== ".") parts.push(quoteShellArg(projectDir));
    pushOptFlag(parts, "scene", options.scene);
    if (options.limit !== 50) parts.push(`--limit ${options.limit}`);
    pushOptFlag(parts, "fields", options.fields);
    parts.push(...options.extraFlags);
    parts.push(`--cursor ${quoteShellArg(result.nextCursor)}`);
    parts.push("--json");
    next_actions.push({
      command: parts.join(" "),
      description: "Fetch the next deterministic page of results",
    });
  }
  print(answerText({ problems: [], result, next_actions }));
}

export const queryCommand = definePlugin({
  name: "command-query",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey, AssetsServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;

        const sceneBounds = Command.make(
          "scene.bounds",
          {
            ...commonFlags,
            ids: Flag.String("ids").pipe(
              Flag.withDescription("Comma-separated entity ids"),
              Flag.optional,
            ),
            layer: Flag.String("layer").pipe(
              Flag.withDescription("Filter by render layer name or index"),
              Flag.optional,
            ),
            components: Flag.String("components").pipe(
              Flag.withDescription("Comma-separated required component names"),
              Flag.optional,
            ),
          },
          ({
            source,
            expectedRevision,
            dir,
            scene,
            limit,
            cursor,
            fields,
            format,
            json,
            ids,
            layer,
            components,
          }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const ctx = yield* loadSpatialContext(host, {
                ...selectedInput(source, expectedRevision),
                scene: Option.getOrUndefined(scene),
              });
              const result = querySceneBounds(ctx, {
                scene: Option.getOrUndefined(scene),
                ids: splitList(ids),
                layer: Option.getOrUndefined(layer),
                components: splitList(components),
                limit,
                cursor: Option.getOrUndefined(cursor),
                fields: splitList(fields),
              });
              const extraFlags = [
                "--source",
                ctx.snapshot.source,
                "--expected-revision",
                quoteShellArg(ctx.snapshot.revision),
              ];
              pushOptFlag(extraFlags, "ids", ids);
              pushOptFlag(extraFlags, "layer", layer);
              pushOptFlag(extraFlags, "components", components);
              emitQueryResult(
                print,
                "scene.bounds",
                { dir, scene, limit, fields, format, json, extraFlags },
                result,
                result.entities,
              );
            }),
        ).pipe(
          Command.withAlias("bounds"),
          Command.withDescription("query world bounds, layers, and positions for scene entities"),
        );

        const cameraVisible = Command.make(
          "camera.visible_entities",
          {
            ...commonFlags,
            camera: Flag.String("camera").pipe(
              Flag.withDescription("Camera entity id (defaults to lowest-order active Camera2D)"),
              Flag.optional,
            ),
            width: wholeNumberFlag("width", {
              min: 1,
              max: 16384,
              description: "Override viewport width in logical pixels",
            }).pipe(Flag.optional),
            height: wholeNumberFlag("height", {
              min: 1,
              max: 16384,
              description: "Override viewport height in logical pixels",
            }).pipe(Flag.optional),
            includeInvisible: Flag.Boolean("include-invisible").pipe(
              Flag.withDescription("Include hidden entities and layers outside Camera2D.layerMask"),
              Flag.withDefault(false),
            ),
          },
          ({
            source,
            expectedRevision,
            dir,
            scene,
            limit,
            cursor,
            fields,
            format,
            json,
            camera,
            width,
            height,
            includeInvisible,
          }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const ctx = yield* loadSpatialContext(host, {
                ...selectedInput(source, expectedRevision),
                scene: Option.getOrUndefined(scene),
              });
              const result = queryCameraVisibleEntities(ctx, {
                scene: Option.getOrUndefined(scene),
                camera: Option.getOrUndefined(camera),
                viewportWidth: Option.getOrUndefined(width),
                viewportHeight: Option.getOrUndefined(height),
                includeInvisible,
                limit,
                cursor: Option.getOrUndefined(cursor),
                fields: splitList(fields),
              });
              const extraFlags = [
                "--source",
                ctx.snapshot.source,
                "--expected-revision",
                quoteShellArg(ctx.snapshot.revision),
              ];
              pushOptFlag(extraFlags, "camera", camera);
              pushOptFlag(extraFlags, "width", width);
              pushOptFlag(extraFlags, "height", height);
              if (includeInvisible) extraFlags.push("--include-invisible");
              emitQueryResult(
                print,
                "camera.visible_entities",
                { dir, scene, limit, fields, format, json, extraFlags },
                result,
                result.entities,
              );
            }),
        ).pipe(
          Command.withAlias("visible"),
          Command.withDescription(
            "filter entities visible to a camera and project normalized viewport coordinates",
          ),
        );

        const uiLayoutTree = Command.make(
          "ui.layout_tree",
          {
            ...commonFlags,
            root: Flag.String("root").pipe(
              Flag.withDescription("Optional root entity id"),
              Flag.optional,
            ),
            layer: Flag.String("layer").pipe(
              Flag.withDescription("Filter to entities on a specific layer"),
              Flag.optional,
            ),
            includeAll: Flag.Boolean("include-all").pipe(
              Flag.withDescription("Include all scene hierarchy entities regardless of layer"),
              Flag.withDefault(false),
            ),
            maxDepth: wholeNumberFlag("max-depth", {
              min: 0,
              max: 64,
              description: "Maximum traversal depth from root",
            }).pipe(Flag.optional),
          },
          ({
            source,
            expectedRevision,
            dir,
            scene,
            limit,
            cursor,
            fields,
            format,
            json,
            root,
            layer,
            includeAll,
            maxDepth,
          }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const ctx = yield* loadSpatialContext(host, {
                ...selectedInput(source, expectedRevision),
                scene: Option.getOrUndefined(scene),
              });
              const result = queryUiLayoutTree(ctx, {
                scene: Option.getOrUndefined(scene),
                root: Option.getOrUndefined(root),
                layer: Option.getOrUndefined(layer),
                includeAll,
                maxDepth: Option.getOrUndefined(maxDepth),
                limit,
                cursor: Option.getOrUndefined(cursor),
                fields: splitList(fields),
              });
              const extraFlags = [
                "--source",
                ctx.snapshot.source,
                "--expected-revision",
                quoteShellArg(ctx.snapshot.revision),
              ];
              pushOptFlag(extraFlags, "root", root);
              pushOptFlag(extraFlags, "layer", layer);
              if (includeAll) extraFlags.push("--include-all");
              pushOptFlag(extraFlags, "max-depth", maxDepth);
              emitQueryResult(
                print,
                "ui.layout_tree",
                { dir, scene, limit, fields, format, json, extraFlags },
                result,
                result.nodes,
              );
            }),
        ).pipe(
          Command.withAlias("ui-tree"),
          Command.withDescription("inspect UI-layer and layout entity hierarchy in the scene"),
        );

        const physicsOverlaps = Command.make(
          "physics.overlaps",
          {
            ...commonFlags,
            entity: Flag.String("entity").pipe(
              Flag.withDescription("Only return overlaps involving this entity id"),
              Flag.optional,
            ),
            mode: Flag.Literals("mode", ["colliders", "bounds"]).pipe(
              Flag.withDescription("Overlap mode: colliders (Collider2D) or entity world bounds"),
              Flag.withDefault("colliders"),
            ),
            ignoreMasks: Flag.Boolean("ignore-masks").pipe(
              Flag.withDescription("Ignore Collider2D layer/mask filtering"),
              Flag.withDefault(false),
            ),
            noSensors: Flag.Boolean("no-sensors").pipe(
              Flag.withDescription("Exclude sensor colliders"),
              Flag.withDefault(false),
            ),
          },
          ({
            source,
            expectedRevision,
            dir,
            scene,
            limit,
            cursor,
            fields,
            format,
            json,
            entity,
            mode,
            ignoreMasks,
            noSensors,
          }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              yield* host.project.open(Option.getOrElse(dir, () => "."));
              const ctx = yield* loadSpatialContext(host, {
                ...selectedInput(source, expectedRevision),
                scene: Option.getOrUndefined(scene),
              });
              const result = queryPhysicsOverlaps(ctx, {
                scene: Option.getOrUndefined(scene),
                entity: Option.getOrUndefined(entity),
                mode,
                respectMasks: !ignoreMasks,
                includeSensors: !noSensors,
                limit,
                cursor: Option.getOrUndefined(cursor),
                fields: splitList(fields),
              });
              const extraFlags = [
                "--source",
                ctx.snapshot.source,
                "--expected-revision",
                quoteShellArg(ctx.snapshot.revision),
              ];
              pushOptFlag(extraFlags, "entity", entity);
              if (mode !== "colliders") extraFlags.push(`--mode ${quoteShellArg(mode)}`);
              if (ignoreMasks) extraFlags.push("--ignore-masks");
              if (noSensors) extraFlags.push("--no-sensors");
              emitQueryResult(
                print,
                "physics.overlaps",
                { dir, scene, limit, fields, format, json, extraFlags },
                result,
                result.overlaps,
              );
            }),
        ).pipe(
          Command.withAlias("overlaps"),
          Command.withDescription("query overlapping Collider2D or world bounds pairs"),
        );

        const command = Command.make("query").pipe(
          Command.withDescription(
            "token-economical spatial queries (scene.bounds, camera.visible_entities, ui.layout_tree, physics.overlaps)",
          ),
          Command.withSubcommands([sceneBounds, cameraVisible, uiLayoutTree, physicsOverlaps]),
        );

        yield* cli.register(command, "command-query");
      }),
    ),
});
