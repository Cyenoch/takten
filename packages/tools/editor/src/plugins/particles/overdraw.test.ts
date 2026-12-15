import { expect, test } from "bun:test";

import { overdrawOf } from "./overdraw";

const quad = (x: number, y = 0, rotation = 0) => ({ x, y, rotation, width: 10, height: 10 });

test("overdraw is the drawn area divided by the covered one, whatever is empty in between", () => {
  expect(overdrawOf([])).toEqual({ average: 0, most: 0 });
  expect(overdrawOf([quad(0), quad(500), quad(0, 9000)])).toEqual({ average: 1, most: 1 });
  expect(overdrawOf([quad(0), quad(0), quad(0)]).average).toBeCloseTo(3);
  expect(overdrawOf([quad(0), quad(0), quad(0)]).most).toBe(3);
  // 200 drawn, 150 covered.
  expect(overdrawOf([quad(0), quad(5)]).average).toBeCloseTo(200 / 150, 1);
  // One large quad under many small ones that do not touch: 400 + 4 * 100 drawn, 400 covered.
  const small = [-5, 5].flatMap((x) => [-5, 5].map((y) => quad(x, y)));
  expect(overdrawOf([{ ...quad(0), width: 20, height: 20 }, ...small]).average).toBeCloseTo(2, 1);
});

test("turned quads cover what they do on screen", () => {
  // The corner of a square that stands on its tip reaches 7.07 to the side; flat it would be 5.
  const tip = quad(0, 0, Math.PI / 4);
  const beside = { x: 6.1, y: 0, rotation: 0, width: 2, height: 2 };
  expect(overdrawOf([beside, tip]).most).toBe(2);
  expect(overdrawOf([beside, quad(0)]).most).toBe(1);
});
