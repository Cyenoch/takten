import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { expect, test } from "bun:test";

import { defineComponent, defineRelation, f32, u8 } from "@takten/ecs";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { Transform2D } from "@takten/transform";

import { EditSession, builtinCommands, parseData, type DataKind } from "../index";
import { commandExamples, sampleFiles } from "./examples";
import { describeComponents, outdatedDocs, renderDocs, writeDocs } from "./index";

const shared = {
  /** Degrees above the room, not `kelvin`. */
  heat: f32(20),
};
/**
 * A piece of coal. It glows, e.g. in the dark.
 */
const Ember = defineComponent("Ember", {
  ...shared,
  /** Steps until it is ash. */
  life: u8(60),
  kind: u8(0),
});
/** What the coal lies in. */
const LiesIn = defineRelation("LiesIn");
const Sprite = defineComponent("Sprite", { layer: u8(0) });

test("a page has what the code says about a component, and the index links every page", async () => {
  const registry = new ComponentRegistry().relation(LiesIn).register(Ember, {
    fields: {
      heat: { min: 0, max: 90 },
      kind: { enum: { brown: 0, hard: 1 }, enumTitles: { hard: { en: "Anthracite" } } },
      life: {
        onlyFor: { field: "kind", values: ["hard"] },
        group: "burn-time",
        title: { en: "Steps left" },
        unit: { en: "steps", "zh-CN": "步" },
        state: true,
      },
    },
    needs: [LiesIn],
  });
  const tsconfig = new URL("../../../../tsconfig.json", import.meta.url).pathname;
  const pages = renderDocs({
    title: "Game",
    registry,
    groups: [{ title: "the project", components: ["Ember", "LiesIn"] }],
    commands: builtinCommands,
    descriptions: await describeComponents(tsconfig, [import.meta.path]),
  });
  const ember = pages.get("components/Ember.md")!;
  expect(ember).toContain("A piece of coal. It glows, e.g. in the dark.");
  expect(ember).toContain(
    "- `heat`: number from 0 to 90. Default: `20`. Degrees above the room, not `kelvin`.",
  );
  expect(ember).toContain(
    '### Burn time\n\n- `life` (Steps left): integer from 0 to 255 in steps. Default: `60`. Only has an effect if `kind` is `"hard"`. System state. Read only. Steps until it is ash.',
  );

  expect(ember).toContain('- `kind`: one of `"brown"`, `"hard"` (Anthracite). Default: `"brown"`.');
  expect(ember).toContain("needs [LiesIn](LiesIn.md)");
  expect(pages.get("components/LiesIn.md")).toContain("What the coal lies in.");

  const dir = await mkdtemp(join(tmpdir(), "engine-docs-"));
  try {
    await writeDocs(dir, pages);
    const index = await Bun.file(join(dir, "llms.txt")).text();
    const links = [...index.matchAll(/\]\(([^)]+)\)/g)].map(([, path]) => path!);
    expect(links.sort()).toEqual([...pages.keys()].filter((path) => path !== "llms.txt").sort());
    expect(links.filter((path) => !existsSync(join(dir, path)))).toEqual([]);
    expect(index).toContain(".takten/scene.schema.json");
    expect(index).toContain(".takten/documents.ts");
    expect(index).toContain("[Ember](components/Ember.md): A piece of coal.\n");

    expect(await outdatedDocs(dir, pages)).toEqual([]);
    await Bun.write(join(dir, "components/Gone.md"), "# Gone\n");
    await Bun.write(join(dir, "components/Ember.md"), ember.replace("90", "80"));
    expect(await outdatedDocs(dir, pages)).toEqual(["components/Ember.md", "components/Gone.md"]);
    await writeDocs(dir, pages);
    expect(await outdatedDocs(dir, pages)).toEqual([]);
  } finally {
    await rm(dir, { recursive: true });
  }
});

test("every built-in command has an example that works on the sample project", () => {
  const registry = new ComponentRegistry({ names: { layer: ["floor", "ground"] } })
    .register(Transform2D)
    .register(Sprite, { fields: { layer: { names: "layer" } } });
  const particles: DataKind = {
    suffix: ".particle.json",
    normalize: (raw) => raw as ReturnType<DataKind["normalize"]>,
    serialize: (data) => JSON.stringify(data),
  };
  const messages: DataKind = {
    suffix: ".messages",
    normalize: (raw) => raw as ReturnType<DataKind["normalize"]>,
    serialize: (data) => JSON.stringify(data),
    definedTargets: (data) =>
      Object.keys(data as Record<string, unknown>).map((key) => ({ kind: "message", key })),
  };
  const weapons: DataKind = {
    suffix: ".csv",
    matches: (f) => f === "tables/weapons.csv",
    rowOrdered: true,
    normalize: (raw) => raw as ReturnType<DataKind["normalize"]>,
    serialize: (data) => JSON.stringify(data),
    definedTargets: (data) =>
      Object.keys(data as Record<string, unknown>).map((key) => ({
        kind: "table",
        table: "weapons",
        key,
      })),
  };
  const {
    "effects/sparks.particle.json": sparks,
    "locales/en.messages": enMessages,
    "tables/weapons.csv": weaponsTable,
    ...scenes
  } = sampleFiles;
  const documents = new Map(
    Object.entries(scenes).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );
  const data = new Map([
    [
      "effects/sparks.particle.json",
      parseData(particles, JSON.stringify(sparks), "effects/sparks.particle.json"),
    ],
    ["locales/en.messages", parseData(messages, JSON.stringify(enMessages), "locales/en.messages")],
    ["tables/weapons.csv", parseData(weapons, JSON.stringify(weaponsTable), "tables/weapons.csv")],
  ]);
  expect(Object.keys(commandExamples).sort()).toEqual(builtinCommands.map((c) => c.name).sort());
  for (const [name, input] of Object.entries(commandExamples)) {
    const session = new EditSession({
      registry,
      documents,
      data,
      kinds: [particles, messages, weapons],
    });
    const step = session.run(name, input, "agent:docs");
    expect([...(step?.ops ?? []), ...(step?.moves ?? [])], name).not.toBeEmpty();
  }
});
