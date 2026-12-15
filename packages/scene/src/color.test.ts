import { expect, test } from "bun:test";

import { defineComponent, fixedArray, u32 } from "@takten/ecs";

import {
  ComponentRegistry,
  DocumentError,
  compileScene,
  parseDocument,
  serializeDocument,
} from "./index";

const FILE = "a.scene";
const Paint = defineComponent("Paint", {
  fill: u32(0xffffffff),
  colors: fixedArray(u32(0xffffffff), 2),
  tint: u32(0xffffff),
});
const registry = new ComponentRegistry().register(Paint, {
  fields: { fill: { color: "alpha" }, colors: { color: "alpha" }, tint: { color: true } },
});
const parse = (paint: object) =>
  parseDocument(JSON.stringify({ entities: { a: { Paint: paint } } }), FILE, registry);

test("a colour with alpha is #rrggbbaa in documents and 0xRRGGBBAA in the component", () => {
  const document = parse({ fill: "#0A0b0c", colors: { a: "#00000001", b: "#ff880080" } });
  expect(JSON.parse(serializeDocument(document, FILE, registry)).entities.a.Paint).toEqual({
    fill: "#0a0b0cff",
    colors: { a: "#00000001", b: "#ff880080" },
  });
  const documents = new Map([[FILE, document]]);
  const scene = compileScene(FILE, { documents, registry, resolveAsset: () => 0 });
  expect(scene.entities[0]?.blueprint.entries[0]).toMatchObject({
    init: { fill: 0x0a0b0cff, colors: [0x00000001, 0xff880080] },
  });
  // The default is recognised however it is written, so it is left out.
  expect(parse({ fill: "#FFFFFF" })).toEqual(parse({}));
  for (const fill of [0xffffffff, "#fff", "red"]) {
    expect(() => parse({ fill })).toThrow(DocumentError);
  }
});

test("a colour without alpha is #rrggbb in documents and 0xRRGGBB in the component", () => {
  const document = parse({ tint: "#00BC56" });
  expect(JSON.parse(serializeDocument(document, FILE, registry)).entities.a.Paint).toEqual({
    tint: "#00bc56",
  });
  const documents = new Map([[FILE, document]]);
  const scene = compileScene(FILE, { documents, registry, resolveAsset: () => 0 });
  expect(scene.entities[0]?.blueprint.entries[0]).toMatchObject({ init: { tint: 0x00bc56 } });
  for (const tint of [0x00bc56, "#00bc56ff", "00bc56"]) {
    expect(() => parse({ tint })).toThrow(DocumentError);
  }
});
