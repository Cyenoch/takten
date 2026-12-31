import { BuildServiceKey } from "@takten/build";
import {
  CliRegistryService,
  CliUsageError,
  definePlugin,
  pathArg,
  ToolHostKey,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";

import { createProject, DEFAULT_TEMPLATE, isTemplateId, TEMPLATES } from "../newProject";

const SAFE_SHELL_TOKEN = /^[A-Za-z0-9_./:@%+=,-]+$/;

/** Formats a POSIX shell argument safely, keeping simple paths unquoted and escaping single quotes as `'\''`. */
export function quoteShellArg(arg: string): string {
  if (arg.length === 0) return "''";
  if (!arg.startsWith("-") && SAFE_SHELL_TOKEN.test(arg)) return arg;
  return `'${arg.replaceAll("'", "'\\''")}'`;
}

export function formatNextDevCommand(targetDir: string): string {
  const quoted = quoteShellArg(targetDir);
  return targetDir.startsWith("-") ? `takten dev -- ${quoted}` : `takten dev ${quoted}`;
}

export function formatNextEditorCommand(targetDir: string): string {
  const quoted = quoteShellArg(targetDir);
  return targetDir.startsWith("-") ? `takten editor -- ${quoted}` : `takten editor ${quoted}`;
}

export function formatNewProjectNextSteps(root: string, targetDir?: string): string {
  const dev = targetDir !== undefined ? formatNextDevCommand(targetDir) : "takten dev";
  const editor = targetDir !== undefined ? formatNextEditorCommand(targetDir) : "takten editor .";
  return `created ${root}\nnext: ${dev}\n      ${editor}\nFor game UI, open .takten/docs/game-ui.md in the project.`;
}

export const newCommand = definePlugin({
  name: "command-new",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const build = yield* BuildServiceKey;
        const command = Command.make(
          "new",
          {
            dir: pathArg("dir", {
              pathType: "either",
              description: "Folder for the new project (defaults to current directory)",
            }).pipe(Argument.optional),
            template: Flag.String("template").pipe(
              Flag.withDescription(`Project template (${TEMPLATES.join(" | ")})`),
              Flag.withDefault(DEFAULT_TEMPLATE),
            ),
            name: Flag.String("name").pipe(
              Flag.withDescription("Project name in takten.json (defaults to folder name)"),
              Flag.optional,
            ),
          },
          ({ dir, template, name }) =>
            Effect.gen(function* () {
              if (!isTemplateId(template)) {
                return yield* new CliUsageError({
                  message: `unknown template "${template}"; available templates: ${TEMPLATES.join(", ")}`,
                });
              }
              const projectName = Option.getOrUndefined(name);
              if (projectName !== undefined && projectName.trim().length === 0) {
                return yield* new CliUsageError({
                  message: "--name cannot be empty",
                });
              }
              const targetDir = Option.getOrElse(dir, () => ".");
              const created = yield* Effect.tryPromise({
                try: () =>
                  createProject(
                    targetDir,
                    template,
                    projectName !== undefined ? { name: projectName } : undefined,
                  ),
                catch: (error) => error,
              });
              const { root } = yield* host.project.open(created);
              yield* build.generate();
              console.log(
                formatNewProjectNextSteps(root, Option.isSome(dir) ? targetDir : undefined),
              );
            }),
        ).pipe(Command.withDescription("create a project"));

        yield* cli.register(command, "command-new");
      }),
    ),
});
