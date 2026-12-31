import { expect, test } from "bun:test";

import {
  ComponentRegistry,
  compileScene,
  parseDocument,
  type Authoring,
  type DocumentSet,
} from "@takten/scene";

import { EditSession } from "./index";
import { authoringEntries, sampleNames } from "../scripts/sampleNames";

const ENGINE = new URL("../../", import.meta.url).pathname;

/** Every package with an authoring entry, found by its file so that new ones are covered too. */
async function packages(): Promise<{ name: string; authoring: Authoring }[]> {
  const files = ["*/src/authoring.ts", "features/*/src/authoring.ts"].flatMap((pattern) => [
    ...new Bun.Glob(pattern).scanSync({ cwd: ENGINE }),
  ]);
  const groups = await Promise.all(
    files.sort().map(async (file) => {
      const manifest = await Bun.file(
        ENGINE + file.replace("src/authoring.ts", "package.json"),
      ).json();
      expect(manifest.exports, file).toHaveProperty(["./authoring"]);
      const entries = await authoringEntries(ENGINE + file);
      return entries.map((authoring) => ({
        name: manifest.name.replace("@takten/", ""),
        authoring,
      }));
    }),
  );
  return groups.flat();
}

async function engineRegistry() {
  const all = await packages();
  expect(all.map((p) => p.name)).toContain("sprite");
  const entries = all.map((p) => p.authoring);
  const names = sampleNames(entries);
  return { all, registry: new ComponentRegistry({ names }).use(...entries) };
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

test("resolved post entries preserve inline values and locate conflicting curves and invalid camera ancestors", async () => {
  const { registry } = await engineRegistry();
  const file = "camera.scene";
  const entities = {
    eye: {
      Camera3D: {},
      Transform3D: {},
      Environment3D: { toneMapping: "aces" },
      ColorAdjust: { tonemap: "reinhard" },
      PostShader: { params: { gain: 0.25 } },
    },
    neutral: { Camera3D: {}, Transform3D: {}, Environment3D: {}, ColorAdjust: { tonemap: "aces" } },
    agx: {
      Camera3D: {},
      Transform3D: {},
      Environment3D: { toneMapping: "agx" },
      ColorAdjust: { tonemap: "reinhard" },
    },
    linear: {
      Camera3D: {},
      Transform3D: {},
      Environment3D: { toneMapping: "linear" },
      ColorAdjust: { tonemap: "agx" },
    },
    valid: { parent: "eye", PostShader: { camera: "eye" } },
    planar: { Transform2D: {}, Camera2D: {}, PostShader: { stage: "scene" } },
    unrelated: { PostShader: { camera: "eye" } },
    misplaced: { domain: "presentation", parent: "eye", PostShader: { camera: "eye" } },
  };
  const doc = parseDocument(
    JSON.stringify({ entities, versions: { PostShader: 1, Environment3D: 2 } }),
    file,
    registry,
  );
  const session = new EditSession({ registry, documents: new Map([[file, doc]]) });
  const result = session.resolve(file);
  expect(result.entities.get("eye")!.components.PostShader).toMatchObject({
    params: { gain: 0.25 },
  });
  const conflicts = result.diagnostics
    .map((issue) => issue.path)
    .filter((path) => path.endsWith("/ColorAdjust/tonemap"));
  expect(conflicts.sort()).toEqual([
    "/entities/agx/ColorAdjust/tonemap",
    "/entities/eye/ColorAdjust/tonemap",
    "/entities/neutral/ColorAdjust/tonemap",
  ]);
  expect(result.diagnostics.map((issue) => issue.path)).toContain(
    "/entities/unrelated/PostShader/camera",
  );
  expect(result.diagnostics.map((issue) => issue.path)).toContain(
    "/entities/planar/PostShader/stage",
  );
  expect(
    result.diagnostics.some(
      (issue) =>
        issue.path === "/entities/misplaced/PostShader/camera" &&
        issue.message.includes("another World"),
    ),
  ).toBe(true);
  expect(result.diagnostics.filter((issue) => issue.path.startsWith("/entities/valid"))).toEqual(
    [],
  );
});
