import { realpathSync } from "node:fs";
import { join } from "node:path";
import { BuildServiceKey, loadAuthoring, withOneAuthoringEffect } from "@takten/build";
import { builtinCommands } from "@takten/commands";
import { describeComponents, renderDocs, writeDocs } from "@takten/commands/docs";
import {
  CliRegistryService,
  definePlugin,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
  type Project,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command } from "effect/cli";

/** The package that a file belongs to, or the project. */
async function packageOf(file: string, project: Project): Promise<string> {
  if (file.startsWith(join(realpathSync(project.root), "src/"))) return project.config.name;
  const folder = file.slice(0, file.lastIndexOf("/src/"));
  const { name } = (await Bun.file(join(folder, "package.json")).json()) as { name: string };
  return name;
}

/** Writes a page for everything the project's scenes may use, and for every command. Returns the index. */
async function writeProjectDocs(project: Project): Promise<string> {
  const { registry, commands, sources } = await loadAuthoring(project);
  // The bundler names files by their real path, and TypeScript only finds them under the same one.
  const tsconfig = join(realpathSync(project.root), "tsconfig.json");
  const files = sources.filter((path) => /\.tsx?$/.test(path) && !path.includes("/.takten/"));
  const descriptions = await describeComponents(tsconfig, files);
  const groups = new Map<string, string[]>([[project.config.name, []]]);
  for (const { name } of registry.list()) {
    const file = descriptions.get(name)?.file;
    const title = file === undefined ? project.config.name : await packageOf(file, project);
    groups.set(title, [...(groups.get(title) ?? []), name]);
  }
  const dir = join(project.root, ".takten/docs");
  await writeDocs(
    dir,
    renderDocs({
      title: `Components and commands of ${project.config.name}`,
      registry,
      groups: [...groups].map(([title, components]) => ({ title, components })),
      commands: [...builtinCommands, ...commands].sort((a, b) => (a.name < b.name ? -1 : 1)),
      descriptions,
    }),
  );
  return join(dir, "llms.txt");
}

export const docsCommand = definePlugin({
  name: "command-docs",
  requires: [CliRegistryService, ToolHostKey, BuildServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const cli = yield* CliRegistryService;
        const host = yield* ToolHostKey;
        const build = yield* BuildServiceKey;
        const command = Command.make(
          "docs",
          {
            dir: optionalDirArg(),
          },
          ({ dir }) =>
            Effect.gen(function* () {
              const print = reserveStdout();
              const project = yield* host.project.open(Option.getOrElse(dir, () => "."));
              // The scenes are compiled with the components and commands that the pages describe.
              const index = yield* withOneAuthoringEffect(
                Effect.gen(function* () {
                  yield* build.generate();
                  return yield* Effect.tryPromise({
                    try: () => writeProjectDocs(project),
                    catch: (error) => error,
                  });
                }),
              );
              print(index);
            }),
        ).pipe(
          Command.withDescription(
            "describe the components and commands of the project in .takten/docs",
          ),
        );

        yield* cli.register(command, "command-docs");
      }),
    ),
});
