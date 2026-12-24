import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import {
  intersectPlane3D,
  project3D,
  projectUnclipped3D,
  projectionSpan3D,
  screenRay3D,
  view3D,
} from "./view3D";

const viewport = { x: 100, y: 40, width: 640, height: 360 };
const pose = { ...affine3D.identity(), m23: 5 };
const init = { pose, viewport, clearColor: 0 };
const clip = { near: 1, far: 10 };
const perspective = { kind: "perspective", fovY: Math.PI / 3, ...clip } as const;
const orthographic = { kind: "orthographic", height: 3.6, ...clip } as const;

for (const projection of [perspective, orthographic]) {
  test(`${projection.kind} projects into logical pixels and bounds plane hits by depth`, () => {
    const view = view3D({ ...init, projection });
    const point = project3D(view, { x: 1, y: 0, z: 0 });
    if (point.kind !== "visible") throw new Error("expected a visible point");
    expect(point.x).toBeCloseTo(projection === perspective ? 482.353829 : 520, 6);
    expect(point.y).toBe(220);
    expect(point.depth).toBe(5);
    const ray = screenRay3D(view, point.x, point.y)!;
    const hit = (z: number) => intersectPlane3D(ray, { x: 0, y: 0, z }, { x: 0, y: 0, z: 1 });
    expect(hit(0)?.x).toBeCloseTo(1, 12);
    expect(hit(4)?.z).toBeCloseTo(4, 12);
    expect(hit(-5)?.z).toBeCloseTo(-5, 12);
    expect(hit(4.01)).toBeUndefined();
    expect(hit(-5.01)).toBeUndefined();
    expect(intersectPlane3D(ray, { x: 0, y: 0, z: 0 }, { x: 0, y: 1, z: 0 })).toBeUndefined();
    for (const z of [-6, 4.01, 5, 6])
      expect(project3D(view, { x: 0, y: 0, z }).kind).toBe("clipped");
    expect(project3D(view, { x: 100, y: 0, z: 0 }).kind).toBe("clipped");
    expect(screenRay3D(view, 100, 40)).toBeDefined();
    expect(screenRay3D(view, 740, 220)).toBeUndefined();
    expect(screenRay3D(view, 101, 400)).toBeUndefined();
  });
}

test("invalid clip, lens, viewport and non-rigid pose identify the camera and field", () => {
  for (const [projection, field] of [
    [{ ...perspective, near: 0 }, "near"],
    [{ ...perspective, far: 1 }, "far"],
    [{ ...perspective, far: Infinity }, "far"],
    [{ ...perspective, fovY: Math.PI }, "fovY"],
    [{ ...orthographic, height: NaN }, "height"],
  ] as const) {
    expect(() => view3D({ ...init, projection })).toThrow(new RegExp(`camera .*${field}`));
  }
  const make = (changes: Partial<typeof init>) =>
    view3D({ ...init, projection: perspective, ...changes });
  expect(() => make({ viewport: { ...viewport, width: 0 } })).toThrow("viewport.width");
  for (const m of [{ m00: -1 }, { m01: 1 }, { m22: 2 }, { m03: NaN }]) {
    expect(() => make({ pose: { ...pose, ...m } })).toThrow("pose");
  }
});

test("projectUnclipped3D distinguishes inside, outside, behind, near, far and invalid under viewport offsets", () => {
  for (const projection of [perspective, orthographic]) {
    const offsetView = view3D({
      ...init,
      viewport: { x: 240, y: 120, width: 400, height: 200 },
      projection,
    });
    // Center point is inside at logical viewport center
    const inside = projectUnclipped3D(offsetView, { x: 0, y: 0, z: 0 });
    expect(inside).toEqual({ kind: "inside", x: 440, y: 220, depth: 5 });
    expect(project3D(offsetView, { x: 0, y: 0, z: 0 })).toEqual({
      kind: "visible",
      x: 440,
      y: 220,
      depth: 5,
    });

    // Laterally outside (left/right/top/bottom) keeps usable logical coordinates and depth
    const outsideRight = projectUnclipped3D(offsetView, { x: 20, y: 0, z: 0 });
    expect(outsideRight.kind).toBe("outside");
    if (outsideRight.kind !== "outside") throw new Error("expected outside");
    expect(outsideRight.x).toBeGreaterThan(640);
    expect(outsideRight.y).toBe(220);
    expect(outsideRight.depth).toBe(5);
    expect(project3D(offsetView, { x: 20, y: 0, z: 0 })).toEqual({ kind: "clipped" });

    // Upward world +Y maps to smaller logical screen Y (Y increases downward)
    const above = projectUnclipped3D(offsetView, { x: 0, y: 10, z: 0 });
    expect(above.kind).toBe("outside");
    if (above.kind !== "outside") throw new Error("expected outside");
    expect(above.y).toBeLessThan(120);

    // At or behind eye (eye is at z=5 looking down -Z)
    expect(projectUnclipped3D(offsetView, { x: 0, y: 0, z: 5 })).toEqual({ kind: "behind" });
    expect(projectUnclipped3D(offsetView, { x: 0, y: 0, z: 6 })).toEqual({ kind: "behind" });

    // Between eye (depth 0) and near plane (depth 1 -> z=4)
    expect(projectUnclipped3D(offsetView, { x: 0, y: 0, z: 4.5 })).toEqual({ kind: "near" });
    expect(project3D(offsetView, { x: 0, y: 0, z: 4.5 })).toEqual({ kind: "clipped" });

    // Beyond far plane (depth 10 -> z=-5)
    expect(projectUnclipped3D(offsetView, { x: 0, y: 0, z: -5.5 })).toEqual({ kind: "far" });
    expect(project3D(offsetView, { x: 0, y: 0, z: -5.5 })).toEqual({ kind: "clipped" });

    // Non-finite coordinates
    expect(projectUnclipped3D(offsetView, { x: NaN, y: 0, z: 0 })).toEqual({ kind: "invalid" });
    expect(projectUnclipped3D(offsetView, { x: 0, y: Infinity, z: 0 })).toEqual({
      kind: "invalid",
    });
    expect(project3D(offsetView, { x: NaN, y: 0, z: 0 })).toEqual({ kind: "clipped" });

    // Half-open viewport edge: right/bottom boundary is outside, left/top boundary is inside
    const onLeft = projectUnclipped3D(offsetView, {
      x: -projectionSpan3D(projection, 5),
      y: 0,
      z: 0,
    });
    expect(onLeft).toEqual({ kind: "inside", x: 240, y: 220, depth: 5 });
    const onRight = projectUnclipped3D(offsetView, {
      x: projectionSpan3D(projection, 5),
      y: 0,
      z: 0,
    });
    expect(onRight.kind).toBe("outside");
  }
});
