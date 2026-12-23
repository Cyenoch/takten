import { AssetsServiceKey, BuildServiceKey } from "@takten/build";
import {
  CliRegistryService,
  definePlugin,
  optionalDirArg,
  portFlag,
  ProjectServiceKey,
  ServerServiceKey,
  ToolHostKey,
  type AnyToolPlugin,
  type ToolHost,
} from "@takten/tools-host";
import { Console, Effect, Layer, Option } from "effect";
import { Command, Flag } from "effect/cli";

import type { OpenEditor } from "./run";

export type { OpenEditor } from "./run";
export { inspectVfxFrames, vfxInspectionSchema } from "./vfxInspection";

const DEFAULT_PORT = 4310;

/** Serves the editor for the open project (lazily loads `./run` so non-editor commands stay light). */
export async function openEditor(host: ToolHost, port: number): Promise<OpenEditor> {
  const { openEditor: open } = await import("./run");
  return open(host, port);
}

/** Adds `takten editor`. */
export const createEditorCommand = (
  launch?: (dir: string | undefined) => Effect.Effect<void, unknown, Command.Environment>,
): AnyToolPlugin =>
  definePlugin({
    name: "command-editor",
    requires: [
      ToolHostKey,
      CliRegistryService,
      ProjectServiceKey,
      BuildServiceKey,
      AssetsServiceKey,
      ServerServiceKey,
    ],
    layer: () =>
      Layer.effectDiscard(
        Effect.gen(function* () {
          const host = yield* ToolHostKey;
          const cli = yield* CliRegistryService;
          const command = Command.make(
            "editor",
            {
              dir: optionalDirArg({
                description: launch
                  ? "Project directory (omit for launcher, or current directory with --web)"
                  : "Project directory (defaults to the current directory)",
              }),
              web: Flag.Boolean("web").pipe(
                Flag.withDefault(false),
                Flag.withDescription("Serve the browser editor"),
              ),
              port: portFlag({
                description: "Serve the browser editor on this port (default 4310)",
              }).pipe(Flag.optional),
            },
            ({ dir, port, web }) =>
              Effect.gen(function* () {
                if (launch && !web && Option.isNone(port))
                  return yield* launch(Option.getOrUndefined(dir));
                const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
                // Other commands should not have to load all this.
                const { openEditorEffect } = yield* Effect.promise(() => import("./run"));
                const editor = yield* openEditorEffect(
                  host,
                  Option.getOrElse(port, () => DEFAULT_PORT),
                );
                yield* Console.log(`${project.config.name}: ${editor.url}#${editor.token}`);
                const stop = editor.stop;
                if (!stop) return;
                yield* Effect.callback<void>((resume) => {
                  const onSignal = () => resume(Effect.void);
                  process.once("SIGINT", onSignal);
                  process.once("SIGTERM", onSignal);
                  return Effect.sync(() => {
                    process.off("SIGINT", onSignal);
                    process.off("SIGTERM", onSignal);
                  });
                }).pipe(Effect.ensuring(Effect.promise(stop)));
              }),
          ).pipe(
            Command.withDescription(
              launch
                ? "open the desktop launcher or edit a project (--web for browser)"
                : "serve the browser editor",
            ),
          );

          yield* cli.register(command, "command-editor");
        }),
      ),
  });

/** Browser-only hosts can register the editor directly. */
export const editorCommand = createEditorCommand();
