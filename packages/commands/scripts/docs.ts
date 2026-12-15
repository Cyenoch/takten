/** Writes the documentation of the engine's components and commands; `--check` only says what is outdated. */
import { ComponentRegistry, type Authoring } from "@takten/scene";

import { outdatedDocs, describeComponents, renderDocs, writeDocs } from "../src/docs";
import { builtinCommands } from "../src/index";

const REPO = new URL("../../../", import.meta.url).pathname;
const PACKAGES = `${REPO}packages/`;
const DOCS = `${REPO}docs`;

const scan = (...patterns: readonly string[]) =>
  patterns.flatMap((pattern) => [...new Bun.Glob(pattern).scanSync({ cwd: PACKAGES })]).sort();

const packages = await Promise.all(
  scan("*/src/authoring.ts", "features/*/src/authoring.ts").map(async (file) => {
    const folder = file.slice(0, file.indexOf("/src/"));
    const { authoring } = (await import(PACKAGES + file)) as { authoring: Authoring };
    const { name } = (await Bun.file(`${PACKAGES}${folder}/package.json`).json()) as {
      name: string;
    };
    const sources = scan(`${folder}/src/**/*.ts`).filter((path) => !path.endsWith(".test.ts"));
    return { name, authoring, sources };
  }),
);

// The lists are the project's. Long enough for any default or mask; the pages do not show these names.
const lists = packages.flatMap(({ authoring }) =>
  authoring.components.flatMap(([, a]) => Object.values(a?.fields ?? {}).map((h) => h?.names)),
);
const anyNames = Array.from({ length: 32 }, (_, i) => `name${i}`);
const names = Object.fromEntries(lists.flatMap((n) => (n === undefined ? [] : [[n, anyNames]])));

const pages = renderDocs({
  title: "Takten components and commands",
  registry: new ComponentRegistry({ names }).use(...packages.map((p) => p.authoring)),
  groups: packages.map(({ name, authoring }) => ({
    title: name,
    components: [...authoring.relations, ...authoring.components].map(([def]) => def.name).sort(),
  })),
  commands: [...builtinCommands].sort((a, b) => (a.name < b.name ? -1 : 1)),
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
