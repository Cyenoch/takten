import { expect, test } from "bun:test";

import { gridOutlines, polygonArea } from "./index";

const areas = (rows: readonly string[]) =>
  gridOutlines((rows[0] as string).length, rows.length, (x, y) => rows[y]?.[x] === "#")
    .map(polygonArea)
    .sort((a, b) => a - b);

test("a block of cells becomes one clockwise rectangle without the points between cells", () => {
  const loops = gridOutlines(4, 3, (x, y) => x >= 1 && x <= 2 && y >= 1);
  expect(loops).toEqual([[1, 1, 3, 1, 3, 3, 1, 3]]);
});

test("loops enclose exactly the solid cells: holes are subtracted, diagonal cells stay apart", () => {
  expect(areas(["###", "#.#", "###"])).toEqual([-1, 9]);
  expect(areas(["#.", ".#"])).toEqual([1, 1]);
  expect(areas([".#", "#."])).toEqual([1, 1]);
  expect(areas(["####", "#.##", "##.#", "####"])).toEqual([-2, 16]);
});
