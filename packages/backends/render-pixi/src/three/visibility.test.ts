import { test, expect } from "bun:test";
import { affine3D } from "@takten/math";
import { NULL_ENTITY } from "@takten/ecs";
import { project3D, view3D } from "@takten/render";
import { Box3, Matrix4, OrthographicCamera, PerspectiveCamera, Vector3 } from "three";
import { selectDetail, worldError, type DetailHistory } from "./visibility";

test("error bounds include nonuniform scale and shear along combined axes", () => {
  const scale = new Matrix4().makeScale(-2, 4, 0.25);
  expect(worldError(scale, 0.125)).toBe(0.5);
  const shear = new Matrix4().makeShear(1, 0, 0, 0, 0, 0);
  const diagonal = new Vector3(1, 1, 0).normalize().applyMatrix4(shear);
  expect(worldError(shear, 1)).toBeGreaterThanOrEqual(diagonal.length());
  expect(worldError(shear, 1)).toBeCloseTo(Math.sqrt(3), 12);
});

test("hard distance and error thresholds override residence while coarsening requires both margins", () => {
  const view = view3D({
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 100 },
    viewport: { x: 0, y: 0, width: 200, height: 100 },
    clearColor: 0,
  });
  const camera = new PerspectiveCamera();
  const policy = {
    chunk: NULL_ENTITY,
    zone: NULL_ENTITY,
    base: 2,
    minimumDistance: 5,
    deviation: 0.1,
    tolerance: 1,
    hysteresis: 0.1,
    residence: 2,
    near: 0,
    far: 0,
    shadowFar: 0,
  };
  let previous: DetailHistory | undefined;
  const advance = (distance: number, height: number) => {
    const box = new Box3(new Vector3(-0.1, -0.1, -distance - 1), new Vector3(0.1, 0.1, -distance));
    const choice = selectDetail(
      view,
      camera,
      box,
      policy.deviation,
      policy,
      previous,
      2 * height,
      height,
    );
    previous = { ...choice, revision: 1, source: box, handle: 1 };
    return choice.exact;
  };
  expect([
    advance(7, 100),
    advance(4, 10),
    advance(7, 100),
    advance(5.3, 10),
    advance(7, 100),
    advance(7, 141),
    advance(7, 138),
    advance(7, 130),
    advance(7, 120),
  ]).toEqual([false, true, true, true, false, true, true, true, false]);
  const box = new Box3(new Vector3(-1, -1, -12), new Vector3(1, 1, -10));
  const ortho = new OrthographicCamera();
  previous = undefined;
  const zoom = (span: number) => {
    const sample = {
      ...view,
      projection: { kind: "orthographic" as const, height: span, near: 0.1, far: 100 },
    };
    const choice = selectDetail(sample, ortho, box, policy.deviation, policy, previous, 200, 100);
    const start = project3D(sample, { x: 0, y: 0, z: -10 });
    const end = project3D(sample, { x: policy.deviation, y: 0, z: -10 });
    if (start.kind !== "visible" || end.kind !== "visible") throw new Error("projection clipped");
    expect(choice.pixels).toBeCloseTo(end.x - start.x, 10);
    previous = { ...choice, revision: 1, source: box, handle: 1 };
    return choice.exact;
  };
  expect([12, 9, 10.1, 10.5, 11.2, 10.1, 9.8].map(zoom)).toEqual([
    false,
    true,
    true,
    true,
    false,
    false,
    true,
  ]);
});
