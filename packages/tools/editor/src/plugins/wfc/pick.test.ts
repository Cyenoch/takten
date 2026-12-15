import { expect, test } from "bun:test";

import { pick } from "./pick";

const result = (seed: number, tiles: string, seams = 0) => ({
  seed,
  seams: Array.from({ length: seams }),
  tiles: Uint32Array.from(tiles, Number),
});

test("no result is shown twice, and those that fit come first", () => {
  const found = [
    result(1, "1111", 2),
    result(2, "2222"),
    result(3, "2222"),
    result(4, "1111", 2),
    result(5, "3333", 1),
  ];
  const { picked, isEnough } = pick(found, 4);
  expect(picked.map(({ seed }) => seed)).toEqual([2, 5, 1]);
  expect(isEnough).toBe(false);
});

test("of results that fit equally well, those that differ most are shown", () => {
  const found = [result(1, "1111"), result(2, "1112"), result(3, "2222"), result(4, "1122")];
  expect(pick(found, 3).picked.map(({ seed }) => seed)).toEqual([1, 3, 4]);
});

test("the result that somebody looks at stays", () => {
  const looked = result(1, "1111", 3);
  const found = [looked, result(2, "2222"), result(3, "3333"), result(4, "4444")];
  expect(pick(found, 2, looked).picked).toContain(looked);
});
