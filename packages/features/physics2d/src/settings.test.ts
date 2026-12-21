import { describe, expect, test } from "bun:test";

import { validatePhysics2DSettings } from "./components";

describe("validatePhysics2DSettings", () => {
  test("accepts valid finite 32-bit float settings", () => {
    expect(() =>
      validatePhysics2DSettings({
        gravityX: 0,
        gravityY: 980,
        substeps: 4,
        unitsPerMeter: 100,
      }),
    ).not.toThrow();
  });

  test("rejects invalid substeps, unitsPerMeter, and non-finite or f32-overflowing gravity", () => {
    const valid = { gravityX: 0, gravityY: 980, substeps: 4, unitsPerMeter: 100 };

    for (const substeps of [0, -1, Number.NaN]) {
      expect(() => validatePhysics2DSettings({ ...valid, substeps })).toThrow(/substeps/);
    }
    for (const unitsPerMeter of [0, -10, Number.NaN, Number.POSITIVE_INFINITY, 1e39]) {
      expect(() => validatePhysics2DSettings({ ...valid, unitsPerMeter })).toThrow(/unitsPerMeter/);
    }
    for (const gravityX of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1e39,
      -1e39,
    ]) {
      expect(() => validatePhysics2DSettings({ ...valid, gravityX })).toThrow(/gravityX/);
    }
    for (const gravityY of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      1e39,
      -1e39,
    ]) {
      expect(() => validatePhysics2DSettings({ ...valid, gravityY })).toThrow(/gravityY/);
    }
  });
});
