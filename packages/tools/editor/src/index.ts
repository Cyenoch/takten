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
import { Command } from "effect/cli";

import type { OpenEditor } from "./run";

export type { OpenEditor } from "./run";

const DEFAULT_PORT = 4310;

/** Serves the editor for the open project (lazily loads `./run` so non-editor commands stay light). */
export async function openEditor(host: ToolHost, port: number): Promise<OpenEditor> {
  const { openEditor: open } = await import("./run");
  return open(host, port);
}

/** Adds `takten editor`. */
export const editorCommand: AnyToolPlugin = definePlugin({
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
              description: "Project directory (defaults to current directory)",
            }),
            port: portFlag({ default: DEFAULT_PORT }),
          },
          ({ dir, port }) =>
            Effect.gen(function* () {
              const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
              // Other commands should not have to load all this.
              const { openEditorEffect } = yield* Effect.promise(() => import("./run"));
              const editor = yield* openEditorEffect(host, port);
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
        ).pipe(Command.withDescription("edit scenes and prefabs in the browser"));

        yield* cli.register(command, "command-editor");
      }),
    ),
});
