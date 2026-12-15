import { expect, test } from "bun:test";

import { defineComponent, u32, u8, type AnyComponentDef } from "@takten/ecs";

import {
  ComponentRegistry,
  DocumentError,
  buildScene,
  compileScene,
  generateJsonSchema,
  generatePrefabTypes,
  parseDocument,
  resolveDocument,
  serializeDocument,
  type DocumentSet,
} from "./index";
import { loadScene } from "./runtime";

const Look = defineComponent("Look", { layer: u8(0), mask: u32(0xffffffff) });
const hints = {
  fields: { layer: { names: "layer" }, mask: { names: "layer", bits: true } },
} as const;
const registryWith = (layer: readonly string[]) =>
  new ComponentRegistry({ names: { layer } }).register(Look, hints);

const FILE = "a.scene";
const PREFAB = "p.prefab";
const files = {
  [PREFAB]: { root: "r", entities: { r: { Look: { mask: "actors" } } } },
  [FILE]: {
    entities: {
      // "world" is the default while it comes first, and must stay in the file all the same.
      a: { Look: { layer: "world" } },
      b: { Look: { mask: "" } },
      c: { Look: { layer: "ui", mask: "ui actors ui" } },
      d: { prefab: "p", overrides: { r: { Look: { mask: "" } } } },
    },
  },
};
const documentsFor = (registry: ComponentRegistry): DocumentSet =>
  new Map(
    Object.entries(files).map(([file, raw]) => [
      file,
      parseDocument(JSON.stringify(raw), file, registry),
    ]),
  );

/** Stored field values of every entity of the compiled scene, by stable id. */
function stored(registry: ComponentRegistry): Record<string, unknown> {
  const documents = documentsFor(registry);
  const scene = compileScene(FILE, { documents, registry, resolveAsset: () => 0 });
  return Object.fromEntries(
    scene.entities.map((e) => [
      e.id,
      e.blueprint.entries[0]?.kind === "data" && e.blueprint.entries[0].init,
    ]),
  );
}

test("documents keep names, so reordering a list changes no file and moves only the numbers", () => {
  const before = registryWith(["world", "actors", "ui"]);
  const after = registryWith(["actors", "ui", "world"]);
  const text = (registry: ComponentRegistry) =>
    serializeDocument(documentsFor(registry).get(FILE) ?? {}, FILE, registry);
  expect(text(after)).toBe(text(before));
  expect(JSON.parse(text(before)).entities).toMatchObject({
    a: { Look: { layer: "world" } },
    b: { Look: { mask: "" } },
    c: { Look: { layer: "ui", mask: "actors ui" } },
    d: { overrides: { r: { Look: { mask: "" } } } },
  });

  // A mask left at its default (every bit) holds the bits of every name once compiled.
  expect(stored(before)).toEqual({
    a: { layer: 0, mask: 0b111 },
    b: { layer: 0, mask: 0 },
    c: { layer: 2, mask: 0b110 },
    "d/r": { layer: 0, mask: 0 },
  });
  expect(stored(after)).toEqual({
    a: { layer: 2, mask: 0b111 },
    b: { layer: 0, mask: 0 },
    c: { layer: 1, mask: 0b011 },
    "d/r": { layer: 0, mask: 0 },
  });

  // A shipped scene looks the names up in the game's own lists.
  const data = buildScene(FILE, { documents: documentsFor(before), registry: before });
  const components = new Map<string, AnyComponentDef>([["Look", Look]]);
  const loaded = loadScene(JSON.parse(JSON.stringify(data)), {
    components,
    relations: new Map(),
    resolveAsset: () => 0,
    names: { layer: ["actors", "ui", "world"] },
  });
  const c = loaded.entities.find((e) => e.id === "c")?.blueprint.entries[0];
  expect(c?.kind === "data" && c.init).toEqual({ layer: 1, mask: 0b011 });
  expect(() =>
    loadScene(data, {
      components,
      relations: new Map(),
      resolveAsset: () => 0,
      names: { layer: ["world", "ui"] },
    }),
  ).toThrow(/a\.scene: entity "a": Look\.mask: there is no layer "actors"/);
});

test("the highest bit of a mask survives as an unsigned number", () => {
  const layer = Array.from({ length: 32 }, (_, i) => `n${i}`);
  const registry = registryWith(layer);
  const documents = new Map([
    [FILE, parseDocument(`{"entities":{"a":{"Look":{"mask":"n31 n0"}}}}`, FILE, registry)],
  ]);
  const scene = compileScene(FILE, { documents, registry, resolveAsset: () => 0 });
  const look = scene.entities[0]?.blueprint.entries[0];
  expect(look?.kind === "data" && look.init?.mask).toBe(0x80000001);
});

test("an unknown name is an error with its place, and a number is not accepted at all", () => {
  // The project renamed "actors" to "people" in its code.
  const registry = registryWith(["world", "people", "ui"]);
  const documents = documentsFor(registry);
  const issues = resolveDocument(documents, registry, FILE)
    .diagnostics.filter((d) => d.code === "unknown-name")
    .map((d) => `${d.file} ${d.path} ${d.message}`);
  expect(issues).toEqual([
    `p.prefab /entities/r/Look/mask there is no layer "actors"; the project has world, people, ui`,
    `a.scene /entities/c/Look/mask there is no layer "actors"; the project has world, people, ui`,
  ]);
  expect(() => compileScene(FILE, { documents, registry, resolveAsset: () => 0 })).toThrow(
    DocumentError,
  );

  const numbers = `{"entities":{"a":{"Look":{"layer":1,"mask":3}}}}`;
  expect(() => parseDocument(numbers, FILE, registry)).toThrow(
    /expected a layer name, got 1.*expected layer names separated by spaces, got 3/s,
  );
  const schema = JSON.parse(generateJsonSchema("scene", registry)).$defs["full.Look"].properties;
  expect(schema.layer.enum).toEqual(["people", "ui", "world"]);
  expect(new RegExp(schema.mask.pattern).test("people world")).toBe(true);
  expect(new RegExp(schema.mask.pattern).test("actors")).toBe(false);
});

test("code can override a layer of a prefab with the number its own list gives", () => {
  const registry = registryWith(["world", "actors", "ui"]);
  const types = generatePrefabTypes(documentsFor(registry), registry);
  expect(types).toContain("layer: number;");
  expect(types).toContain("mask: number;");
});

test("a field that names a list the project did not give is refused when registered", () => {
  expect(() => new ComponentRegistry().register(Look, hints)).toThrow(
    /Look\.layer stores a layer; give the names to the registry/,
  );
  expect(() => registryWith(Array.from({ length: 33 }, (_, i) => `n${i}`))).toThrow(
    /Look\.mask holds 32 bits, but layer "n32" is bit 32/,
  );
});
