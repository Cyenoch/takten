import { expect, test } from "bun:test";
import type { SourceDocument } from "@takten/scene";

import { describePainting } from "./describe";
import { dropIndex, matchesPlacement, placementVariants } from "./model";

test("a placement preview expires after a scene deletion or external region import", () => {
  const scene = "scenes/main.scene";
  const source = {
    key: "west-plate",
    documents: new Map([[scene, { entities: { "west-plate": { prefab: "plate" } } }]]),
    data: new Map([["west.objects.json", { objects: [{ id: "plate", x: 110 }] }]]),
  };
  expect(matchesPlacement(source, { ...source })).toBe(true);
  expect(
    matchesPlacement(source, { ...source, documents: new Map([[scene, { entities: {} }]]) }),
  ).toBe(false);
  expect(
    matchesPlacement(source, {
      ...source,
      data: new Map([["west.objects.json", { objects: [{ id: "plate", x: 120 }] }]]),
    }),
  ).toBe(false);
});

test("unrelated missing and cyclic bases do not hide valid placement variants", () => {
  const documents = new Map<string, SourceDocument>([
    ["gate.prefab", { root: "door" }],
    ["gold.prefab", { base: "gate" }],
    ["broken.prefab", { base: "absent" }],
    ["loop.prefab", { base: "loop" }],
  ]);
  expect(placementVariants(documents, "gate")).toEqual(["gate", "gold"]);
  expect(() => placementVariants(documents, "broken")).toThrow("absent.prefab");
});

test("dropIndex puts dragged layers at the exact target index", () => {
  // Moving down: [0, 1, 2, 3]
  expect(dropIndex(0, 2, "before", 4)).toBe(1);
  expect(dropIndex(0, 2, "after", 4)).toBe(2);
  expect(dropIndex(0, 3, "after", 4)).toBe(3);
  // Moving up: [0, 1, 2, 3]
  expect(dropIndex(3, 1, "before", 4)).toBe(1);
  expect(dropIndex(3, 1, "after", 4)).toBe(2);
  expect(dropIndex(2, 0, "before", 4)).toBe(0);
});

test("describePainting describes moving and deleting tile layers", () => {
  expect(
    describePainting([
      {
        name: "tilemap.moveLayer",
        input: { file: "assets/maps/cellar.tilemap.json", from: 0, to: 2 },
      },
    ]),
  ).toBe("cellar layer 1 moved to layer 3");
  expect(
    describePainting([
      {
        name: "tilemap.deleteLayer",
        input: { file: "assets/maps/cellar.tilemap.json", index: 1 },
      },
    ]),
  ).toBe("cellar layer 2");
});
