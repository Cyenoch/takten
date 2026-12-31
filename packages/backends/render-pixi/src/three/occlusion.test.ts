import { heapStats } from "bun:jsc";
import { expect, test } from "bun:test";
import {
  BoxGeometry,
  DoubleSide,
  Float32BufferAttribute,
  FrontSide,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  OrthographicCamera,
  PerspectiveCamera,
  PlaneGeometry,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from "three";
import { prepareSpatialCamera } from "./depth";
import type { Drawable } from "./instances";
import { bindFoliageMesh } from "./landscape";
import { SoftwareOcclusion } from "./occlusionGL";

function fixture() {
  const wall = new Mesh(new PlaneGeometry(16, 16), new MeshBasicMaterial());
  const prop = new Mesh(new BoxGeometry(0.5, 0.5, 0.5), new MeshBasicMaterial());
  wall.position.z = -2;
  prop.position.z = -4;
  wall.updateMatrixWorld();
  prop.updateMatrixWorld();
  const draws: Drawable[] = [
    { root: wall, layer: 0, surface: undefined, occluder: true },
    { root: prop, layer: 0, surface: undefined },
  ];
  return { wall, prop, draws, raster: new SoftwareOcclusion() };
}

test("a solid wall covers only complete cells, even after a camera cut or a reversed-depth switch", () => {
  const { wall, prop, draws, raster } = fixture();
  for (const camera of [
    new OrthographicCamera(-4, 4, 4, -4, 0.125, 16),
    new PerspectiveCamera(90, 1, 0.125, 16),
  ]) {
    for (const reversedDepthBuffer of [false, true]) {
      prepareSpatialCamera(camera, {
        coordinateSystem: WebGLCoordinateSystem,
        capabilities: { reversedDepthBuffer },
      });
      const hidden = () => {
        camera.updateMatrixWorld();
        wall.updateMatrixWorld();
        prop.updateMatrixWorld();
        const result = raster.select(draws, camera, 257, 145, true);
        const skipped = !camera.layers.test(prop.layers);
        raster.restore();
        expect(camera.layers.test(prop.layers)).toBe(true);
        expect(result?.occludedMembers).toBe(Number(skipped));
        return skipped;
      };
      expect(hidden()).toBe(true);
      wall.position.x = 8;
      expect(hidden()).toBe(false);
      wall.position.x = 0;
      expect(hidden()).toBe(true);
      camera.position.z = -3;
      expect(hidden()).toBe(false);
      camera.position.z = 0;
      prop.position.z = -0.2;
      expect(hidden()).toBe(false);
      prop.position.z = -4;
    }
  }
});

test("cutouts, a one-sided back face and gaps in an occluder leave the distant mesh eligible", () => {
  const { wall, prop, draws, raster } = fixture();
  const camera = new PerspectiveCamera(90, 1, 0.1, 20);
  const visible = () => {
    wall.updateMatrixWorld();
    raster.select(draws, camera, 128, 128, false);
    const result = camera.layers.test(prop.layers);
    raster.restore();
    return result;
  };
  wall.material.alphaTest = 0.1;
  expect(visible()).toBe(true);
  wall.material.alphaTest = 0;
  wall.material.alphaHash = true;
  expect(visible()).toBe(true);
  wall.material.alphaHash = false;
  wall.rotation.y = Math.PI;
  expect(visible()).toBe(true);
  wall.material.side = DoubleSide;
  expect(visible()).toBe(false);
  wall.material.side = FrontSide;
  wall.rotation.y = 0;
  wall.geometry.setDrawRange(0, 3);
  expect(visible()).toBe(true);
  wall.geometry.setDrawRange(0, 6);
  expect(visible()).toBe(false);
  // Wind padding is in world units. A thin axis must not compress it.
  prop.scale.set(2, 2, 0.05);
  prop.updateMatrixWorld();
  bindFoliageMesh(prop, {
    key: "oak",
    slot: "",
    padding: 3,
    motion: new Float32Array(4),
    mask: new Float32Array(4),
  });
  expect(visible()).toBe(true);
});

test("a moving instance expands the batch bounds without hiding visible descendants", () => {
  const { prop, draws, raster } = fixture();
  const mesh = new InstancedMesh(prop.geometry, prop.material, 2);
  const matrix = new Matrix4().makeTranslation(0, 0, -4);
  mesh.setMatrixAt(0, matrix);
  mesh.setMatrixAt(1, matrix);
  const child = new Mesh(prop.geometry, prop.material);
  child.position.z = -1;
  mesh.add(child);
  mesh.updateMatrixWorld();
  draws[1] = { root: mesh, surface: undefined, layer: 0 };
  const camera = new PerspectiveCamera(90, 1, 0.1, 20);
  prepareSpatialCamera(camera, {
    coordinateSystem: WebGPUCoordinateSystem,
    reversedDepthBuffer: true,
  });
  const select = () => raster.select(draws, camera, 128, 128, true)!;
  expect(select().occludedMembers).toBe(2);
  expect(mesh.layers.test(camera.layers)).toBe(false);
  expect(child.layers.test(camera.layers)).toBe(true);
  raster.restore();
  mesh.setMatrixAt(1, matrix.makeTranslation(0, 0, -1));
  mesh.computeBoundingBox();
  expect(select().occludedBatches).toBe(0);
  raster.restore();
});

test("morphing geometry remains a visibility candidate without sealing the software mask", () => {
  const { wall, prop, draws, raster } = fixture();
  const camera = new PerspectiveCamera(90, 1, 0.1, 20);
  const positions = wall.geometry.getAttribute("position");
  const delta = new Float32BufferAttribute(new Float32Array(positions.count * 3), 3);
  for (let i = 0; i < positions.count; i++) delta.setX(i, 0.5);
  wall.geometry.morphAttributes.position = [delta];
  wall.geometry.morphTargetsRelative = true;
  wall.updateMorphTargets();
  wall.morphTargetInfluences![0] = 0.5;
  const report = raster.select(draws, camera, 128, 128, true);
  expect(report?.testedBatches).toBe(2);
  expect(report?.occludedBatches).toBe(0);
  expect(prop.layers.test(camera.layers)).toBe(true);
  raster.restore();
});

test("warmed 128 by 72 software visibility reuses its raster, projection and submission storage", () => {
  const { draws, raster, prop } = fixture();
  const camera = new PerspectiveCamera(90, 1, 0.1, 20);
  const submit = () => {
    raster.select(draws, camera, 256, 144, false);
    const hidden = prop.layers.mask === 0;
    raster.restore();
    return hidden;
  };
  for (let i = 0; i < 1000; i++) submit();
  Bun.gc(true);
  const control = heapStats().objectTypeCounts;
  const before = heapStats().objectTypeCounts;
  let hidden = 0;
  for (let i = 0; i < 2048; i++) hidden += Number(submit());
  const after = heapStats().objectTypeCounts;
  expect(hidden).toBe(2048);
  for (const name of [
    "Object",
    "Array",
    "Function",
    "JSLexicalEnvironment",
    "ArrayBuffer",
    "Float32Array",
    "Float64Array",
    "Uint32Array",
    "Box3",
    "Vector3",
    "Matrix4",
  ]) {
    const overhead = (before[name] ?? 0) - (control[name] ?? 0);
    expect((after[name] ?? 0) - (before[name] ?? 0) - overhead, name).toBeLessThan(32);
  }
});
