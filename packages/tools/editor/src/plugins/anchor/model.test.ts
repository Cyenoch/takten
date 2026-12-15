import { describe, expect, test } from "bun:test";
import { mat2d } from "@takten/math";

import { anchorPlaceIndex, dragAnchor, imageMatrix, placeInWorld, pointOnSprite } from "./model";

describe("anchor geometry and snapping", () => {
  test("dragging the image up moves bottom-centre onto the origin (anchorY = 1)", () => {
    const matrix = mat2d.fromTRS(mat2d.identity(), 100, 200, 0, 1, 1);
    const result = dragAnchor({
      startAnchor: { x: 0.5, y: 0.5 },
      size: { width: 40, height: 60 },
      matrix,
      from: { x: 100, y: 200 },
      to: { x: 100, y: 170 },
      pixel: 1,
      free: false,
    });
    expect(result).toEqual({ anchorX: 0.5, anchorY: 1, snapX: 0.5, snapY: 1 });
  });

  test("snaps magnetically to the nine places within 6 screen pixels, even on odd sizes", () => {
    const matrix = mat2d.identity();
    // Odd width 45: 0.5 * 45 = 22.5 px. Moving 2 px away from centre still snaps to 0.5.
    const snapped = dragAnchor({
      startAnchor: { x: 0.5, y: 0.5 },
      size: { width: 45, height: 45 },
      matrix,
      from: { x: 0, y: 0 },
      to: { x: 2, y: -3 },
      pixel: 1,
      free: false,
    });
    expect(snapped).toEqual({ anchorX: 0.5, anchorY: 0.5, snapX: 0.5, snapY: 0.5 });
  });

  test("snaps to whole texture pixels outside the 9-place reach, and disables snapping with free", () => {
    const matrix = mat2d.identity();
    // 100px wide, start at 0.5, drag left by 14.3 px -> raw 0.643 -> whole pixel 64 -> 0.64.
    const whole = dragAnchor({
      startAnchor: { x: 0.5, y: 0.5 },
      size: { width: 100, height: 100 },
      matrix,
      from: { x: 0, y: 0 },
      to: { x: -14.3, y: 19.7 },
      pixel: 1,
      free: false,
    });
    expect(whole).toEqual({ anchorX: 0.64, anchorY: 0.3, snapX: null, snapY: null });

    const free = dragAnchor({
      startAnchor: { x: 0.5, y: 0.5 },
      size: { width: 100, height: 100 },
      matrix,
      from: { x: 0, y: 0 },
      to: { x: -14.3, y: 19.7 },
      pixel: 1,
      free: true,
    });
    expect(free).toEqual({ anchorX: 0.643, anchorY: 0.303, snapX: null, snapY: null });
  });

  test("accounts for rotation, scale and flipX/flipY so the dragged image follows the pointer", () => {
    const base = mat2d.fromTRS(mat2d.identity(), 50, 80, Math.PI / 2, 2, 2);
    const flipped = imageMatrix(base, true, false);
    const size = { width: 40, height: 40 };
    // After 90 deg rotation, local +x goes down (+y in world), flipped +x goes up (-y in world) at 2x scale.
    // Dragging world -20 in y = +10 in flipped local x = -0.25 anchorX.
    const result = dragAnchor({
      startAnchor: { x: 0.5, y: 0.5 },
      size,
      matrix: flipped,
      from: { x: 50, y: 80 },
      to: { x: 50, y: 60 },
      pixel: 1,
      free: false,
    });
    expect(result.anchorX).toBe(0.25);
    expect(result.anchorY).toBe(0.5);

    const origin = placeInWorld(flipped, size, { x: 0.25, y: 0.5 }, { x: 0.25, y: 0.5 });
    expect(origin.x).toBeCloseTo(50, 6);
    expect(origin.y).toBeCloseTo(80, 6);
    expect(pointOnSprite(flipped, size, { x: 0.25, y: 0.5 }, { x: 50, y: 80 })).toBe(true);
    expect(pointOnSprite(flipped, size, { x: 0.25, y: 0.5 }, { x: 500, y: 500 })).toBe(false);
  });

  test("identifies all nine preset places", () => {
    expect(anchorPlaceIndex(0, 0)).toBe(0);
    expect(anchorPlaceIndex(0.5, 0.5)).toBe(4);
    expect(anchorPlaceIndex(0.5, 1)).toBe(7);
    expect(anchorPlaceIndex(0.25, 0.5)).toBe(-1);
  });
});
