import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  Decal3D,
  encodeLightProbeData,
  graphics3D,
  LightProbeVolume3D,
  probeRows,
  replaceLightProbeSource,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { SpatialLightingCapture, view3D } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, transformPlugin } from "@takten/transform";
import {
  DataTexture,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  Scene,
} from "three";
import { Decals } from "./decals";
import { ViewMaterials } from "./viewMaterials";
import { Instances } from "./instances";

const view = view3D({
  pose: { ...affine3D.identity(), m23: 6 },
  viewport: { x: 0, y: 0, width: 160, height: 120 },
  projection: { kind: "orthographic", height: 5, near: 0.1, far: 10 },
  clearColor: 0,
});

function source(red: number) {
  const data = new Float32Array(4 * probeRows);
  data[0] = red;
  data[27] = 1;
  for (let i = 31; i < data.length; i += 4) data[i] = 2;
  const size = { x: 1, y: 1, z: 1 };
  return encodeLightProbeData({ size, resolution: size, data });
}

function setup() {
  const app = buildTestApp(
    createApp({
      maxEntities: 4,
      presentationEntities: 8,
      defaultPlugins: [transformPlugin, assetsPlugin, spritePlugin, cameraPlugin],
    }).use(graphics3D({ probes: { hall: source(1), stair: source(3) } })),
  );
  const world = app.presentation;
  function place(name: string, x: number) {
    const id = world.spawn();
    addTransform3D(world, id, { x, scaleX: -2, scaleY: 3 });
    world.add(id, LightProbeVolume3D, { source: name });
    return id;
  }
  return { app, world, place, materials: new ViewMaterials() };
}

test("view changes update placement and priority without reuploading a shared probe field", () => {
  const { app, world, place, materials } = setup();
  const hall = place("hall", 1);
  place("hall", -1);
  const stair = place("stair", 2);
  const { probes } = materials;
  const select = () => {
    materials.begin();
    probes.view(app, view, "high", 1);
    return probes.bind();
  };
  const first = select();
  const atlas = first.texture;
  const data = atlas.image.data!;
  expect(data.byteLength).toBe(2 * probeRows * 16);
  expect(first.table[0]).toBe(3);
  expect(first.table[4]).toBe(-0.5);
  expect(first.table[7]! * 4 + first.table[19]! + 2).toBe(1);
  expect(first.table[16]).toBe(-2);
  world.set(stair, LightProbeVolume3D, { priority: 4, intensity: 0.25 });
  const reordered = select();
  expect(reordered.texture).toBe(atlas);
  expect(data[reordered.table[35]! * 4]).toBe(3);
  expect(reordered.table[31]).toBe(0.25);
  let retired = 0;
  atlas.addEventListener("dispose", () => retired++);
  world.set(hall, LightProbeVolume3D, { enabled: false });
  replaceLightProbeSource(app, "stair", undefined);
  expect(select().table[0]).toBe(1);
  expect(retired).toBe(0);
  replaceLightProbeSource(app, "stair", source(6));
  const replacement = select();
  expect(retired).toBe(1);
  expect(replacement.texture.image.data![replacement.table[35]! * 4]).toBe(6);
  materials.dispose();
  expect(retired).toBe(1);
});

test("retiring every camera drops both the selected source and its device page", () => {
  const { app, place, materials } = setup();
  place("hall", 0);
  const { probes } = materials;
  materials.begin();
  probes.view(app, view, "high", 1);
  const first = probes.bind().texture;
  let released = 0;
  first.addEventListener("dispose", () => released++);
  replaceLightProbeSource(app, "hall", undefined);
  materials.begin();
  // A held target or 2D-only frame never calls probes.view().
  materials.begin();
  expect(released).toBe(1);
  expect(probes.selection.volumes).toHaveLength(0);
  replaceLightProbeSource(app, "hall", source(2));
  probes.view(app, view, "high", 1);
  expect(probes.bind().texture.image.data![0]).toBe(2);
  materials.dispose();
  expect(probes.selection.volumes).toHaveLength(0);
});

test("a translated batch keeps both sides of a 5 cm probe wall distinct", () => {
  const { app, world, place, materials } = setup();
  const scene = new Scene();
  const batches = new Instances(scene);
  const white = new MeshStandardMaterial();
  const plane = new PlaneGeometry();
  const room = place("hall", 0);
  const { probes } = materials;
  for (const shift of [0, 0.15, 15.8, 64, 256, 512.125]) {
    addTransform3D(world, room, { x: shift, scaleX: 1, scaleY: 1 });
    const pose = { ...view.pose, m00: 0, m02: 1, m20: -1, m22: 0, m03: shift + 34.1, m23: 0 };
    materials.begin();
    probes.view(app, { ...view, pose, projection: { ...view.projection, far: 80 } }, "high", 1);
    const { table } = probes.bind();
    batches.beginFrame(shift, undefined, true);
    const distant = new Mesh(plane, white);
    distant.position.x = shift + 256;
    distant.updateMatrixWorld();
    batches.add(room, { root: distant, surface: undefined, layer: 0 });
    for (const side of [-1, 1]) {
      const mesh = new Mesh(plane, white);
      mesh.position.x = shift + 0.05 + side * 0.00005;
      mesh.updateMatrixWorld();
      batches.add(room, { root: mesh, surface: undefined, layer: 0 });
    }
    batches.finish([], () => {});
    const batch = scene.children.find((root) => root instanceof InstancedMesh)!;
    expect(batch.count).toBe(2);
    const transform = new Matrix4();
    for (let i = 0; i < 2; i++) {
      batch.getMatrixAt(i, transform);
      const origin = batch.matrixWorld.elements[12];
      const local = Math.fround(
        Math.fround(origin - table[7]! * 4 - table[19]! - 2) + transform.elements[12],
      );
      expect(Math.abs(local - (i === 0 ? 0.04995 : 0.05005))).toBeLessThan(0.00000125);
    }
  }
  batches.dispose();
  materials.dispose();
});

test("only lit receivers with room for the field take probes, and light maps win", () => {
  const { app, place, materials } = setup();
  place("hall", 0);
  const lit = new MeshStandardMaterial({ transparent: true });
  const mapped = new MeshStandardMaterial({ lightMap: new DataTexture() });
  const unlit = new MeshBasicMaterial();
  const mesh = new Mesh(undefined, [lit, mapped, unlit]);
  const capture = new SpatialLightingCapture(view, undefined, 160, 120, {});
  function apply(units: number) {
    materials.begin();
    materials.probes.view(app, view, "high", 1, undefined, capture);
    materials.apply(
      [{ root: mesh, layer: 0, surface: undefined }],
      view,
      undefined,
      new Decals(),
      new Matrix4(),
      160,
      120,
      () => undefined,
      () => true,
      { remainingFragmentSlots: (used) => units - used },
      new Scene(),
      0,
    );
  }
  apply(2);
  expect(mesh.material[0]).not.toBe(lit);
  expect(mesh.material[1]).toBe(mapped);
  expect(mesh.material[2]).toBe(unlit);
  expect(capture.report.skippedProbeMaterials).toBeUndefined();
  apply(1);
  expect(mesh.material[0]).toBe(lit);
  expect(capture.probeSkipped(lit)).toBe(true);
  expect(capture.report.skippedProbeMaterials).toBe(1);
  materials.dispose();
});

test("a required normal decal can exhaust samplers while both load-only tables still fit", () => {
  const { app, world, place, materials } = setup();
  place("hall", 0);
  const mark = world.spawn();
  world.add(mark, Decal3D, { texture: 1, normalMap: 2, fallback: "require" });
  const decals = new Decals();
  decals.rows.push({
    entity: mark,
    domain: 1,
    data: world.get(mark, Decal3D),
    pose: affine3D.identity(),
  });
  decals.pack();
  const mesh = new Mesh(new PlaneGeometry(), new MeshStandardMaterial());
  const images = [new DataTexture(), new DataTexture()];
  function apply(textures: number) {
    const capture = new SpatialLightingCapture(view, undefined, 160, 120, {});
    materials.begin();
    materials.probes.view(app, view, "high", 1, undefined, capture);
    materials.apply(
      [{ root: mesh, layer: 0, surface: undefined }],
      view,
      undefined,
      decals,
      new Matrix4(),
      160,
      120,
      (handle) => images[handle - 1],
      () => true,
      { remainingFragmentSlots: (used, samplers) => Math.min(textures - used, 3 - samplers) },
      new Scene(),
      0,
    );
    return capture.probeSkipped(mesh.material);
  }
  expect(apply(5)).toBe(false);
  expect(apply(4)).toBe(true);
  expect(() => apply(3)).toThrow("normalMap exceeds receiver sampler budget");
  materials.dispose();
  decals.dispose();
});
