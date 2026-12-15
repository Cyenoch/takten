import { expect, test } from "bun:test";

import { framesOf, sheetOf } from "./sheet";

test("a sheet is found again in its frames, and only there", () => {
  const sheet = { image: "fx/smoke.png", columns: 3, rows: 2 };
  const frames = framesOf(sheet, { width: 100, height: 64 });
  expect(frames[4]).toBe("fx/smoke.png#xywh=33,32,33,32");
  expect(sheetOf(frames)).toEqual(sheet);
  expect(sheetOf(frames.toReversed())).toBeNull();
  expect(sheetOf(frames.slice(0, 5))).toBeNull();
  expect(sheetOf(["dot.png"])).toEqual({ image: "dot.png", columns: 1, rows: 1 });
});
