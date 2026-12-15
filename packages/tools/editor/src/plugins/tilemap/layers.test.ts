import { expect, test } from "bun:test";

import { describePainting } from "./describe";
import { dropIndex } from "./model";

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
