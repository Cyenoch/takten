import { realpathSync } from "node:fs";
import { join, relative } from "node:path";
import { BuildServiceKey, bundleCode, loadAuthoring, withOneAuthoringEffect } from "@takten/build";
import { builtinCommands, findDataKind, freeName, parseData } from "@takten/commands";
import { modelTools } from "@takten/media/model-tools";
import { entitiesOf, parseDocument } from "@takten/scene";
import { dataSource } from "@takten/session/client";
import type { SceneCatalogEntry } from "@takten/scene/runtime";
import { ProjectFiles } from "@takten/session";
import { describeComponents, renderDocs, writeDocs } from "@takten/commands/docs";
import {
  CliRegistryService,
  definePlugin,
  importCode,
  optionalDirArg,
  reserveStdout,
  ToolHostKey,
  type Project,
} from "@takten/tools-host";
import { Effect, Layer, Option } from "effect";
import { Command } from "effect/cli";

import { readGameUiGuide } from "../newProject";

/** The package that a file belongs to, or the project. */
async function packageOf(file: string, project: Project): Promise<string> {
  if (file.startsWith(join(realpathSync(project.root), "src/"))) return project.config.name;
  const folder = file.slice(0, file.lastIndexOf("/src/"));
  const { name } = (await Bun.file(join(folder, "package.json")).json()) as { name: string };
  return name;
}

/** Writes a page for everything the project's scenes may use, and for every command. Returns the index. */
async function writeProjectDocs(
  project: Project,
  layouts: string[],
  modules?: ReadonlyMap<string, string>,
): Promise<string> {
  // Match the compiler's authoring inputs. These two modules are its outputs.
  const inputs = new Map(modules);
  inputs.delete("documents");
  inputs.delete("prefabs");
  const {
    registry,
    commands,
    sources,
    dataKinds,
    navigation3D = [],
  } = await loadAuthoring(project, inputs);
  const bundle = await bundleCode(
    project,
    "headless",
    `
    import * as game from ${JSON.stringify(project.entry)};
    import { sceneCatalog } from "@takten/scene/runtime";
    export const modes = sceneCatalog(game.scenes ?? [], ${JSON.stringify(layouts)});
  `,
    { ...(modules && { modules }), splitting: false },
  );
  const { modes } = await importCode<{ modes: SceneCatalogEntry[] }>(bundle.entry);
  // The bundler names files by their real path, and TypeScript only finds them under the same one.
  const tsconfig = join(realpathSync(project.root), "tsconfig.json");
  const files = sources.filter((path) => /\.tsx?$/.test(path) && !path.includes("/.takten/"));
  const descriptions = await describeComponents(tsconfig, files);
  const groups = new Map<string, string[]>([[project.config.name, []]]);
  const declarations: string[] = [];
  for (const { name } of registry.list()) {
    const file = descriptions.get(name)?.file;
    const title = file === undefined ? project.config.name : await packageOf(file, project);
    groups.set(title, [...(groups.get(title) ?? []), name]);
    if (file && title === project.config.name)
      declarations.push(`- \`${name}\` in \`${relative(realpathSync(project.root), file)}\``);
  }
  const projectFiles = await ProjectFiles.open(project.root);
  const assets = projectFiles
    .list(dataKinds.map((kind) => kind.suffix))
    .sort()
    .flatMap((file) => {
      const kind = findDataKind(dataKinds, file);
      if (!kind) return [];
      const source = dataSource(file, kind, parseData(kind, projectFiles.read(file)!, file));
      return [
        `- \`${file}\` (${kind.suffix}) via ${source.commands?.join(", ")}${source.owner === file ? "" : " (source " + source.owner + ")"}`,
      ];
    });
  const file = layouts[0];
  const editExample: string[] = [];
  if (file) {
    const document = parseDocument(projectFiles.read(file)!, file, registry);
    const entities = entitiesOf(document);
    const entity = freeName("marker", (name) => Object.hasOwn(entities, name));
    const edit = { commands: [{ name: "entity.create", input: { file, entity, components: {} } }] };
    editExample.push(
      "Save this edit as `edit.json` for the preview.",
      "```json\n" + JSON.stringify(edit, null, 2) + "\n```",
    );
  }
  const guide = [
    "## Project sources",
    "Interactive checks, previews, queries, runs and captures use accepted Editor changes when attached and saved files offline. Select `--source disk` for saved input or `--source session` to require an Editor. Use `--json` on `run` to inspect the revision and `--expected-revision` to require it. Release builds and `check --frozen` use disk. Review MCP `list` and send its revision, exact files and shared contributors to `save`.",
    `Run \`takten check\` and \`takten run --steps 60\` from the project root. Start target in \`takten.json\` is \`${JSON.stringify(project.config.startScene)}\`. Refresh generated types with \`takten types\` and this index with \`takten docs\`.`,
    `Gameplay starts in \`${relative(project.root, project.entry)}\`. Layouts hold placements, prefabs hold shared defaults, and instance overrides belong to their containing file. Preview edits with \`takten apply --dry-run edit.json\`.`,
    "Build HUDs, menus and touch controls with [Takten TSX on the game canvas](game-ui.md). MCP agents can also call `ui.guide`.",
    ...editExample,
    ...(navigation3D.length
      ? [
          "Use `takten query navigation3d.inspect --json` or MCP `navigation3d.inspect` for a baked map, endpoint projection (`locate`) or path (`route`). Select a map by `query.map`. For `agents` and `senses`, supply a simulation step, recording and step, or MCP run handle.",
          ...navigation3D.map(({ name, scene }) => `- Map \`${name ?? scene}\` in \`${scene}\``),
        ]
      : []),
    ...modelTools.flatMap((tool) => {
      const [domain, action] = tool.name.split(".");
      if (
        domain === "collision"
          ? !dataKinds.some((kind) => kind.suffix === ".collision.json")
          : !commands.some((command) => command.name === domain + ".edit")
      )
        return [];
      return [
        "- " +
          tool.name +
          " via `takten " +
          domain +
          " " +
          action +
          " request.json --json`. " +
          tool.description,
      ];
    }),
    ...declarations,
    ...layouts.map((file) => `- Layout \`${file}\` via \`--scene ${JSON.stringify(file)}\``),
    ...modes.map(
      (mode) =>
        `- Mode \`${mode.id}\`${mode.layout ? ` uses \`${mode.layout}\`` : ""}${mode.params ? ` with params schema \`${JSON.stringify(mode.params)}\`` : ` via \`--scene '${JSON.stringify({ id: mode.id })}'\``}`,
    ),
    ...assets,
    commands.length
      ? `Project and plugin commands include ${commands
          .map((command) => command.name)
          .sort()
          .join(", ")}.`
      : "Only built-in commands are registered.",
    ...(!dataKinds.length
      ? ["Register a data kind and its commands to edit structured assets."]
      : []),
  ].join("\n\n");
  const available = builtinCommands.filter((command) => {
    if (command.name.startsWith("table.")) return !!project.config.tables;
    if (command.name.startsWith("i18n.")) return !!project.config.i18n;
    if (command.name === "data.set") return dataKinds.length > 0;
    return true;
  });
  const dir = join(project.root, ".takten/docs");
  const pages = new Map(
    renderDocs({
      title: `Components and commands of ${project.config.name}`,
      projectGuide: guide,
      registry,
      groups: [...groups].map(([title, components]) => ({ title, components })),
      commands: [...available, ...commands].sort((a, b) => (a.name < b.name ? -1 : 1)),
      descriptions,
    }),
  );
  pages.set("game-ui.md", await readGameUiGuide());
  await writeDocs(dir, pages);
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
                  const { data, modules } = yield* build.generate();
                  const layouts = Object.keys(data)
                    .filter((file) => file.endsWith(".scene"))
                    .sort();
                  return yield* Effect.tryPromise({
                    try: () => writeProjectDocs(project, layouts, modules),
                    catch: (error) => error,
                  });
                }),
              );
              print(index);
            }),
        ).pipe(
          Command.withDescription(
            "write the project reference and a game UI example to .takten/docs",
          ),
        );

        yield* cli.register(command, "command-docs");
      }),
    ),
});
