import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { intersectPlane3D, project3D, screenRay3D, view3D } from "./view3D";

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
