import { expect, test } from "bun:test";
import { affine3D, type Vec3 } from "@takten/math";
import { project3D, screenRay3D, view3D } from "@takten/render";
import { OrthographicCamera, PerspectiveCamera, Raycaster, Vector2, Vector3 } from "three";

const near = 0.1;
const far = 100;
const eye = { ...affine3D.identity(), m23: 5 };
const turned = { ...eye, m00: 0, m02: 1, m03: 5, m20: -1, m22: 0, m23: 0 };
const projections = [
  { kind: "perspective", near, far, fovY: Math.PI / 3 },
  { kind: "orthographic", near, far, height: 3.6 },
] as const;

function compare(actual: Vec3, expected: Vector3) {
  expect(actual.x).toBeCloseTo(expected.x, 11);
  expect(actual.y).toBeCloseTo(expected.y, 11);
  expect(actual.z).toBeCloseTo(expected.z, 11);
}

for (const projection of projections) {
  test(`${projection.kind} matches Three projection and unprojection across aspect and pose changes`, () => {
    for (const [width, height] of [
      [640, 360],
      [360, 640],
    ] as const) {
      const viewport = { x: 100, y: 40, width, height };
      const aspect = width / height;
      const camera =
        projection.kind === "perspective"
          ? new PerspectiveCamera(60, aspect, near, far)
          : new OrthographicCamera(-1.8 * aspect, 1.8 * aspect, 1.8, -1.8, near, far);
      for (const pose of [eye, turned]) {
        camera.position.set(pose.m03, pose.m13, pose.m23);
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld();
        const view = view3D({ pose, viewport, projection, clearColor: 0 });
        for (const point of [new Vector3(), new Vector3(1, 0, 0), new Vector3(-0.2, 1, 0.5)]) {
          const ndc = point.clone().project(camera);
          const projected = project3D(view, point);
          if (projected.kind !== "visible") throw new Error("unexpected clipping");
          expect(projected.x).toBeCloseTo(viewport.x + ((ndc.x + 1) * width) / 2, 10);
          expect(projected.y).toBeCloseTo(viewport.y + ((1 - ndc.y) * height) / 2, 10);
          const reference = new Raycaster();
          reference.setFromCamera(new Vector2(ndc.x, ndc.y), camera);
          const ray = screenRay3D(view, projected.x, projected.y)!;
          compare(ray.origin, reference.ray.origin);
          compare(ray.direction, reference.ray.direction);
          for (const [distance, clip] of [
            [ray.near, near],
            [ray.far, far],
          ] as const) {
            const at = reference.ray
              .at(distance, new Vector3())
              .applyMatrix4(camera.matrixWorldInverse);
            expect(-at.z).toBeCloseTo(clip, 10);
          }
        }
      }
    }
  });
}
