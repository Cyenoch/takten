import { expect, test } from "bun:test";

import { hexOf, hsvOf } from "./hsv";

test("a colour that is picked and read again stays the same", () => {
  for (const hex of ["#000000", "#ffffff", "#808080", "#ff0000", "#00ff7f", "#3366cc", "#fe01fe"]) {
    expect(hexOf(hsvOf(hex))).toBe(hex);
  }
});
