import { expect, test } from "bun:test";
import {
  Frustum,
  Matrix4,
  OrthographicCamera,
  PerspectiveCamera,
  Plane,
  Vector3,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from "three";
import { prepareSpatialCamera } from "./depth";
import { reflectCamera } from "./planar";

for (const [backend, renderer, near, far] of [
  [
    "WebGL2",
    { coordinateSystem: WebGLCoordinateSystem, capabilities: { reversedDepthBuffer: false } },
    -1,
    1,
  ],
  [
    "WebGL2 reversed",
    { coordinateSystem: WebGLCoordinateSystem, capabilities: { reversedDepthBuffer: true } },
    1,
    0,
  ],
  ["WebGPU", { coordinateSystem: WebGPUCoordinateSystem, reversedDepthBuffer: true }, 1, 0],
  [
    "WebGPU standard",
    { coordinateSystem: WebGPUCoordinateSystem, reversedDepthBuffer: false },
    0,
    1,
  ],
] as const) {
  test(backend + " mirrors asymmetric lenses while clipping on the tilted near plane", () => {
    for (const camera of [
      new PerspectiveCamera(66, 2, 0.1, 1000),
      new OrthographicCamera(-4, 4, 2, -2, 0.1, 1000),
    ]) {
      camera.setViewOffset(200, 100, 10, 3, 175, 88);
      camera.position.set(0, 2, 4);
      camera.lookAt(0, 0, 0);
      camera.updateMatrixWorld();
      prepareSpatialCamera(camera, renderer);
      const ground = new Plane(new Vector3(0, 1, 0), 0);
      const expected = new Vector3(0.6, -0.7, 0).project(camera);
      expect(reflectCamera(camera, ground, 0)).toBe(true);
      expect(camera.matrixWorld.determinant()).toBeCloseTo(1, 10);
      expect(camera.position.toArray()).toEqual([0, -2, 4]);
      const projected = new Vector3(0.6, 0.7, 0).project(camera);
      expect(projected.x).toBeCloseTo(-expected.x, 9);
      expect(projected.y).toBeCloseTo(expected.y, 9);
      expect(new Vector3(0, 0, 0).project(camera).z).toBeCloseTo(near, 9);
      expect(new Vector3(0.1, 0, 0.3).project(camera).z).toBeCloseTo(near, 9);
      expect(projected.z).toBeGreaterThan(Math.min(near, far));
      expect(projected.z).toBeLessThan(Math.max(near, far));
      expect(projected.unproject(camera).distanceTo(new Vector3(0.6, 0.7, 0))).toBeLessThan(1e-9);
      const frustum = new Frustum().setFromProjectionMatrix(
        new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
        camera.coordinateSystem,
        camera.reversedDepth,
      );
      expect(frustum.containsPoint(new Vector3(0, 0.001, 0))).toBe(true);
      expect(frustum.containsPoint(new Vector3(0, -0.001, 0))).toBe(false);
    }
  });
}

test("a coplanar eye and an unreachable receiver yield no mirror projection", () => {
  const ground = new Plane(new Vector3(0, 1, 0), 0);
  const camera = new PerspectiveCamera(60, 1, 0.1, 2);
  expect(reflectCamera(camera, ground, 0)).toBe(false);
  camera.position.set(0, 2, 0);
  camera.lookAt(0, 0, 0);
  camera.updateMatrixWorld();
  expect(reflectCamera(camera, ground, 0.01)).toBe(false);
  expect(camera.projectionMatrix.elements.every(Number.isFinite)).toBe(true);
});
