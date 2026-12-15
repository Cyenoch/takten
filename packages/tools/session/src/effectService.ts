import { definePlugin, ProjectServiceKey } from "@takten/tools-host";
import { Context, Effect, Layer, Schema, Stream } from "effect";

import { ProjectDocuments } from "./documents";
import { logFailure } from "./hub";

export interface CommandsServiceShape {
  readonly documents: ProjectDocuments;
}

/**
 * Effect-native service exposing the open project's live `ProjectDocuments`.
 * Whoever edits scenes, prefabs, or tables (editor, `takten apply`, MCP) depends on this service.
 */
export class CommandsServiceKey extends Context.Service<CommandsServiceKey, CommandsServiceShape>()(
  "@takten/session/CommandsService",
) {}

/**
 * Builds a `CommandsServiceKey` layer that feeds `ProjectServiceKey` coalesced file-change batches
 * into `documents`. Subscribes synchronously before returning so immediate disk writes are not missed,
 * coalesces rapid batches while `documents.filesChanged` is busy, and stops watching automatically
 * when the layer's `Scope` closes.
 */
export function commandsLayer(
  documents: ProjectDocuments,
): Layer.Layer<CommandsServiceKey, never, ProjectServiceKey> {
  return Layer.effect(
    CommandsServiceKey,
    Effect.gen(function* () {
      const project = yield* ProjectServiceKey;
      const subscription = yield* project.subscribe();

      yield* Stream.runForEach(subscription.stream, (batch) =>
        Effect.tryPromise({
          try: () => documents.filesChanged(batch.paths),
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((error) =>
            // The project can be repaired and the next change handled again, so one bad file must not stop watching.
            Effect.sync(() => logFailure(error)),
          ),
        ),
      ).pipe(Effect.forkScoped);

      return CommandsServiceKey.of({ documents });
    }),
  );
}

const ProjectDocumentsSchema = Schema.declare(
  (value): value is ProjectDocuments => value instanceof ProjectDocuments,
  { identifier: "ProjectDocuments" },
);

/**
 * `PluginHost` plugin that provides `CommandsServiceKey` and requires `ProjectServiceKey`.
 * Unloading or reloading this plugin closes its `Scope`, interrupting the file-watch fiber and unsubscribing.
 */
export const commandsPlugin = definePlugin({
  name: "commands",
  Config: Schema.Struct({
    documents: ProjectDocumentsSchema,
  }),
  requires: [ProjectServiceKey],
  provides: [CommandsServiceKey],
  layer: ({ documents }) => commandsLayer(documents),
});
