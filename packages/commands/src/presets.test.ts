import { expect, test } from "bun:test";

import {
  ComponentRegistry,
  compileScene,
  parseDocument,
  type Authoring,
  type DocumentSet,
} from "@takten/scene";

import { EditSession } from "./index";

const ENGINE = new URL("../../", import.meta.url).pathname;

/** Every package with an authoring entry, found by its file so that new ones are covered too. */
async function packages(): Promise<{ name: string; authoring: Authoring }[]> {
  const files = ["*/src/authoring.ts", "features/*/src/authoring.ts"].flatMap((pattern) => [
    ...new Bun.Glob(pattern).scanSync({ cwd: ENGINE }),
  ]);
  return Promise.all(
    files.sort().map(async (file) => {
      const manifest = await Bun.file(
        ENGINE + file.replace("src/authoring.ts", "package.json"),
      ).json();
      expect(manifest.exports, file).toHaveProperty(["./authoring"]);
      const { authoring } = (await import(ENGINE + file)) as { authoring: Authoring };
      return { name: manifest.name.replace("@takten/", ""), authoring };
    }),
  );
}

async function engineRegistry() {
  const all = await packages();
  expect(all.map((p) => p.name)).toContain("sprite");
  // Every list a package names, with more names than any default or mask needs.
  const lists = all.flatMap((p) =>
    p.authoring.components.flatMap(([, a]) => Object.values(a?.fields ?? {}).map((h) => h?.names)),
  );
  const names = Object.fromEntries(
    lists
      .filter((n) => n !== undefined)
      .map((n) => [n, Array.from({ length: 32 }, (_, i) => `n${i}`)]),
  );
  return { all, registry: new ComponentRegistry({ names }).use(...all.map((p) => p.authoring)) };
}

test("the editor has English and Chinese names for every field of every component", async () => {
  const { registry } = await engineRegistry();
  // Without a Chinese title, the title is the name of the field.
  const missingZh = registry
    .list()
    .flatMap(({ name, labels }) =>
      [...labels]
        .filter(([field, { title }]) => ["", field].includes(title["zh-CN"]))
        .map(([field]) => `${name}.${field}`),
    );
  expect(missingZh).toEqual([]);
  const missingEn = registry
    .list()
    .flatMap(({ name, labels }) =>
      [...labels]
        .filter(([field, { title }]) => ["", field].includes(title.en))
        .map(([field]) => `${name}.${field}`),
    );
  expect(missingEn).toEqual([]);
});

test("the editor has English and Chinese names for every value of every enum", async () => {
  const { registry } = await engineRegistry();
  const missingZh = registry.list().flatMap(({ name, fields, labels }) =>
    [...fields].flatMap(([field, type]) => {
      const item = type.kind === "list" ? type.item : type;
      if (item.kind !== "enum" || item.names !== undefined) return [];
      const titles = labels.get(field)?.enumTitles;
      return Object.keys(item.values)
        .filter((value) => ["", value].includes(titles?.get(value)?.["zh-CN"] ?? ""))
        .map((value) => `${name}.${field}: ${value}`);
    }),
  );
  expect(missingZh).toEqual([]);
  const missingEn = registry.list().flatMap(({ name, fields, labels }) =>
    [...fields].flatMap(([field, type]) => {
      const item = type.kind === "list" ? type.item : type;
      if (item.kind !== "enum" || item.names !== undefined) return [];
      const titles = labels.get(field)?.enumTitles;
      return Object.keys(item.values)
        .filter((value) => ["", value].includes(titles?.get(value)?.en ?? ""))
        .map((value) => `${name}.${field}: ${value}`);
    }),
  );
  expect(missingEn).toEqual([]);
});

test("every preset of every engine package can be created, compiled and undone", async () => {
  const { all, registry } = await engineRegistry();
  const file = "a.scene";
  const documents: DocumentSet = new Map([
    [file, parseDocument(`{"entities":{}}`, file, registry)],
  ]);
  for (const { name, authoring } of all) {
    for (const { id } of authoring.presets) {
      expect(id).toStartWith(`${name}/`);
      const session = new EditSession({ registry, documents });
      session.run("entity.create", { file, entity: "e", preset: id }, "user:a");
      const options = { documents: session.documents, registry, resolveAsset: () => 1 };
      expect(compileScene(file, options).diagnostics).toEqual([]);
      session.undo("user:a");
      expect(session.documents.get(file)).toEqual(documents.get(file)!);
    }
  }
});
