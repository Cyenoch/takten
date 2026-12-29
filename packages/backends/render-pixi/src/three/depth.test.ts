import { expect, test } from "bun:test";
import {
  Frustum,
  Matrix4,
  OrthographicCamera,
  PerspectiveCamera,
  PointLight,
  Sphere,
  SpotLight,
  Vector3,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from "three";
import { prepareSpatialCamera } from "./depth";
import { CascadedShadow } from "./cascades";
import { ViewLights } from "./lights";

for (const [name, renderer] of [
  [
    "WebGL2 standard",
    { coordinateSystem: WebGLCoordinateSystem, capabilities: { reversedDepthBuffer: false } },
  ],
  [
    "WebGL2 reversed",
    { coordinateSystem: WebGLCoordinateSystem, capabilities: { reversedDepthBuffer: true } },
  ],
  ["WebGPU", { coordinateSystem: WebGPUCoordinateSystem, reversedDepthBuffer: true }],
] as const) {
  const reversed = name !== "WebGL2 standard";
  test(
    name + " projects, culls and recovers both camera types, including one-pixel offsets",
    () => {
      for (const camera of [
        new PerspectiveCamera(60, 1, 0.1, 2000),
        new OrthographicCamera(-1, 1, 1, -1, 0.1, 2000),
      ]) {
        prepareSpatialCamera(camera, renderer);
        expect(camera.reversedDepth).toBe(reversed);
        expect(new Vector3(0, 0, -camera.near).project(camera).z).toBeCloseTo(reversed ? 1 : -1, 8);
        expect(new Vector3(0, 0, -camera.far).project(camera).z).toBeCloseTo(reversed ? 0 : 1, 8);
        const frustum = new Frustum().setFromProjectionMatrix(
          camera.projectionMatrix,
          camera.coordinateSystem,
          camera.reversedDepth,
        );
        expect(frustum.containsPoint(new Vector3(0, 0, -0.09))).toBe(false);
        expect(frustum.containsPoint(new Vector3(0, 0, -2001))).toBe(false);
        expect(frustum.containsPoint(new Vector3(0, 0, -1500))).toBe(true);
        camera.setViewOffset(127, 127, 63, 63, 1, 1);
        const point = new Vector3(0, 0, -1500).project(camera);
        const max = 2 ** 24 - 1;
        point.z = reversed
          ? Math.fround(point.z)
          : (Math.round((point.z + 1) * 0.5 * max) / max) * 2 - 1;
        expect(Math.abs(point.unproject(camera).z + 1500)).toBeLessThan(reversed ? 0.001 : 1);
      }
    },
  );

  test(name + " admits lights using the cropped camera and its actual far plane", () => {
    const lights = new ViewLights();
    const camera = new PerspectiveCamera(90, 2, 0.001, 100000);
    camera.setViewOffset(128, 64, 64, 0, 64, 64);
    camera.position.set(4, 0, 8);
    camera.rotateY(Math.PI / 2);
    camera.updateMatrixWorld();
    prepareSpatialCamera(camera, renderer);
    const view = new Frustum().setFromProjectionMatrix(
      new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      camera.coordinateSystem,
      camera.reversedDepth,
    );
    const admitted = (light: PointLight | SpotLight) => {
      lights.beginView(camera);
      light.visible = true;
      lights.addLocal(light, camera, view, 0, light.id, 0, false);
      lights.admitLocal("low", 1);
      return light.visible;
    };
    const point = new PointLight(0xffffff, 1, 1);
    point.position.set(1, 0, -camera.far - 1).applyMatrix4(camera.matrixWorld);
    expect(admitted(point)).toBe(true);
    point.position.set(1, 0, -camera.far - 1.001).applyMatrix4(camera.matrixWorld);
    expect(admitted(point)).toBe(false);
    const spot = new SpotLight(0xffffff, 1, 4, 0.1);
    spot.position.set(-1, 0, -2).applyMatrix4(camera.matrixWorld);
    spot.target.position.set(-1, 0, -3).applyMatrix4(camera.matrixWorld);
    expect(admitted(spot)).toBe(false);
    spot.target.position.set(1, 0, -3).applyMatrix4(camera.matrixWorld);
    expect(admitted(spot)).toBe(true);
    point.dispose();
    spot.dispose();
  });

  test(name + " keeps upstream casters for each receiver slice and follows camera cuts", () => {
    const shadow = new CascadedShadow(2, renderer.coordinateSystem === WebGPUCoordinateSystem);
    shadow.direction.set(0, 1, 0);
    shadow.mapSize.setScalar(1024);
    shadow.radius = 2;
    for (const view of [
      new PerspectiveCamera(60, 1, 1, 23),
      new OrthographicCamera(-3, 3, 3, -3, 1, 23),
    ]) {
      prepareSpatialCamera(view, renderer);
      const refresh = () => {
        view.updateMatrixWorld();
        shadow.fit(view, 23, { splitLambda: 0, blend: 0.2, margin: 12 });
        shadow.updateMatrices();
      };
      refresh();
      const casts = (x: number, y: number, z: number, slice = 0) =>
        shadow.getFrustum(slice).intersectsSphere(new Sphere(new Vector3(x, y, z), 0.05));
      // The square light projection covers both sides of the eye.
      expect(casts(0, 8, -2)).toBe(true);
      expect(casts(0, 8, -11)).toBe(true);
      expect(casts(0, 8, -11, 1)).toBe(true);
      expect(casts(0, 8, 1)).toBe(false);
      expect(casts(5, 8, -2)).toBe(false);
      expect(casts(0, -4, -2)).toBe(false);
      expect(casts(0, 8, -8, 1)).toBe(false);
      view.rotateY(Math.PI);
      refresh();
      expect(casts(0, 8, 2)).toBe(true);
      expect(casts(0, 8, -2)).toBe(false);
    }
    shadow.dispose();
  });

  test(name + " projects each sun cascade into the same device depth range", () => {
    const view = new PerspectiveCamera(60, 1, 0.1, 2000);
    prepareSpatialCamera(view, renderer);
    const shadow = new CascadedShadow(4, renderer.coordinateSystem === WebGPUCoordinateSystem);
    shadow.direction.set(0.5, 1, 1).normalize();
    shadow.fit(view, 500, { splitLambda: 0.5, blend: 0.1, margin: 10 });
    shadow.updateMatrices();
    for (let index = 0; index < shadow.count; index++) {
      const camera = shadow.getCamera(index);
      const atlas = new Matrix4().multiplyMatrices(shadow.matrices[index]!, camera.matrixWorld);
      expect(new Vector3(0, 0, -camera.near).applyMatrix4(atlas).z).toBeCloseTo(
        Number(reversed),
        6,
      );
      expect(new Vector3(0, 0, -camera.far).applyMatrix4(atlas).z).toBeCloseTo(
        Number(!reversed),
        6,
      );
      expect(
        shadow
          .getFrustum(index)
          .containsPoint(new Vector3(0, 0, -camera.far - 1).applyMatrix4(camera.matrixWorld)),
      ).toBe(false);
    }
    shadow.dispose();
  });
}

test("a spot keeps the off-screen path to a receiver but skips casters beside that path", () => {
  const lights = new ViewLights();
  const view = new OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
  view.position.z = 4;
  view.updateMatrixWorld();
  const frustum = new Frustum().setFromProjectionMatrix(
    new Matrix4().multiplyMatrices(view.projectionMatrix, view.matrixWorldInverse),
  );
  const spot = new SpotLight(0xffffff, 1, 6, Math.PI / 4);
  spot.position.set(0, 4, 2);
  spot.updateMatrixWorld();
  lights.beginView(view);
  lights.addLocal(spot, view, frustum, 0, spot.id, 0, true);
  expect(lights.admitLocal("high", 1).casters).toBe(1);
  spot.shadow.updateMatrices(spot);
  const casts = (x: number) =>
    spot.shadow.getFrustum().intersectsSphere(new Sphere(new Vector3(x, 2, 1), 0.02));
  expect(casts(0)).toBe(true);
  expect(casts(0.98)).toBe(false);
  spot.dispose();
});
