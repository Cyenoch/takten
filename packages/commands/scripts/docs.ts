/** Writes the documentation of the engine's components and commands; `--check` only says what is outdated. */
import { editVfx } from "../../features/animation/src/vfx/commands";
import { terrainKind } from "../../features/graphics3d/src/authoring";
import { ComponentRegistry } from "@takten/scene";

import { outdatedDocs, describeComponents, renderDocs, writeDocs } from "../src/docs";
import { builtinCommands } from "../src/index";
import { authoringEntries, sampleNames } from "./sampleNames";

const REPO = new URL("../../../", import.meta.url).pathname;
const PACKAGES = `${REPO}packages/`;
const DOCS = `${REPO}docs`;

const scan = (...patterns: readonly string[]) =>
  patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: PACKAGES })]).sort();

const packages = await Promise.all(
  scan("*/src/authoring.ts", "features/*/src/authoring.ts").map(async (file) => {
    const folder = file.slice(0, file.indexOf("/src/"));
    const entries = await authoringEntries(PACKAGES + file);
    const { name } = (await Bun.file(`${PACKAGES}${folder}/package.json`).json()) as {
      name: string;
    };
    const sources = scan(`${folder}/src/**/*.ts`).filter((path) => !path.endsWith(".test.ts"));
    return { name, sources, entries };
  }),
);

const entries = packages.flatMap((p) => p.entries);
const names = sampleNames(entries);

const pages = renderDocs({
  title: "Takten components and commands",
  registry: new ComponentRegistry({ names }).use(...entries),
  groups: packages.map(({ name, entries }) => ({
    title: name,
    components: entries
      .flatMap((a) => [...a.relations, ...a.components])
      .map(([def]) => def.name)
      .sort(),
  })),
  commands: [...builtinCommands, editVfx, ...terrainKind.commands].sort((a, b) =>
    a.name < b.name ? -1 : 1,
  ),
  descriptions: await describeComponents(
    `${REPO}tsconfig.json`,
    packages.flatMap((p) => p.sources.map((path) => PACKAGES + path)),
  ),
});

if (process.argv.includes("--check")) {
  const outdated = await outdatedDocs(DOCS, pages);
  if (outdated.length > 0) {
    process.stderr.write(
      `[docs] outdated; run \`bun packages/commands/scripts/docs.ts\`:\n${outdated.join("\n")}\n`,
    );
    process.exit(1);
  }
} else {
  const written = await writeDocs(DOCS, pages);
  process.stdout.write(`[docs] ${written.length} of ${pages.size} pages changed\n`);
}
