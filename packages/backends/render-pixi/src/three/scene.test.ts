import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { entitySlot, type EntityId } from "@takten/ecs";
import {
  Billboard3D,
  Environment3D,
  Light3D,
  Primitive3D,
  Surface3D,
  graphics3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { headlessRender, Render, targetTexture, view3D } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, ChildOf, transformPlugin } from "@takten/transform";
import { Texture as PixiTexture } from "pixi.js";
import { DataTexture, DirectionalLight, InstancedMesh, Mesh, Vector3 } from "three";

import { SpatialScene } from "./scene";

function setup(storage: "simulation" | "presentation" = "simulation") {
  const app = buildTestApp(
    createApp({ maxEntities: 8, presentationEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage }))
      .use(headlessRender()),
  );
  const hidden = new Set<EntityId>();
  const device = {
    renderer: { shadowMap: { enabled: false } },
    sample: () => map,
  };
  const map = new DataTexture(new Uint8Array(8 * 4 * 4), 8, 4);
  const assets = app.get(Assets);
  const spatial = new SpatialScene(
    app,
    assets,
    device,
    () => PixiTexture.WHITE,
    (entity, of) => of === "presentation" || !hidden.has(entity),
  );
  return { app, world: app.world, visuals: app.presentation, hidden, assets, spatial, device, map };
}

const view = view3D({
  viewport: { x: 0, y: 0, width: 128, height: 64 },
  clearColor: 0,
  pose: { ...affine3D.identity(), m23: 5 },
  projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
});

test("a filtered parent still positions a visible child, independently of the other World", () => {
  const { world, visuals, hidden, spatial } = setup();
  const game = world.spawn();
  const visual = visuals.spawn();
  expect(game).toBe(visual);
  const parent = world.spawn();
  addTransform3D(world, parent, { scaleX: 2, x: 4 });
  world.add(parent, Primitive3D);
  hidden.add(parent);
  world.relate(game, ChildOf, parent);
  addTransform3D(world, game, { x: 1, qz: 0.3826834323650898, qw: 0.9238795325112867 });
  world.add(game, Primitive3D, { layer: 32 });
  addTransform3D(visuals, visual, { x: -2 });
  visuals.add(visual, Primitive3D, { layer: 1 });
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView({ ...view, layerMask: 0 });
  const meshes = scene.children.filter((child) => child instanceof Mesh);
  expect(meshes.length).toBe(2);
  const child = meshes.find((mesh) => mesh.userData.world === world)!;
  expect(child.visible).toBe(true);
  expect(child.matrixWorld.elements[12]).toBe(6);
  expect(child.matrixWorld.elements[4]).toBeCloseTo(-Math.SQRT2);
  expect(child.frustumCulled).toBe(false);
  const other = meshes.find((mesh) => mesh.userData.world === visuals)!;
  expect(other.visible).toBe(false);
  spatial.prepareView(view);
  expect(other.visible).toBe(true);
  world.destroyImmediate(game);
  const replacement = world.spawn();
  expect(entitySlot(replacement)).toBe(entitySlot(game));
  expect(replacement).not.toBe(game);
  addTransform3D(world, replacement);
  world.add(replacement, Billboard3D);
  spatial.beginFrame(1);
  spatial.prepareView(view);
  expect(child.parent).toBeNull();
  expect(other.parent).toBe(scene);
  expect(scene.children.some((mesh) => mesh.userData.entity === replacement)).toBe(true);
  spatial.dispose();
});

test("a presentation camera excludes only its own target and uses the current device for shadows", () => {
  const { app, visuals, assets, device, spatial, map } = setup("presentation");
  const target = targetTexture(assets, "held");
  const board = visuals.spawn();
  addTransform3D(visuals, board, { x: 3 });
  visuals.add(board, Billboard3D, { texture: target, layer: 2, width: 3, height: 2 });
  const sun = visuals.spawn();
  addTransform3D(visuals, sun, { z: 2 });
  visuals.add(sun, Light3D, { kind: "directional", castShadow: true });
  const camera = visuals.spawn();
  visuals.add(camera, Environment3D, { exposure: 2, toneMapping: "aces" });
  const main = { ...view, camera, cameraWorld: visuals };
  app.get(Render).setQuality("high");
  spatial.beginFrame(1);
  expect([...spatial.reads(main)]).toEqual([target]);
  expect([...spatial.reads({ ...main, layerMask: 1 })]).toEqual([]);
  const { scene, exposure, filmic } = spatial.prepareView(main, target);
  expect(exposure).toBe(2);
  expect(filmic).toBe(true);
  const mesh = scene.children.find((child) => child instanceof Mesh)!;
  const light = scene.children.find((child) => child instanceof DirectionalLight)!;
  expect(mesh.visible).toBe(false);
  expect(device.renderer.shadowMap.enabled).toBe(true);
  expect(light.shadow.mapSize.x).toBe(2048);
  device.renderer = { shadowMap: { enabled: false } };
  app.get(Render).setQuality("medium");
  spatial.prepareView({ ...main, pose: { ...view.pose, m00: 0, m02: 1, m20: -1, m22: 0 } });
  expect(mesh.visible).toBe(true);
  expect(mesh.matrixWorld.elements[12]).toBe(3);
  expect(mesh.matrixWorld.elements[2]).toBeCloseTo(-3);
  expect(device.renderer.shadowMap.enabled).toBe(true);
  expect(light.shadow.mapSize.x).toBe(1024);
  let disposed = false;
  map.addEventListener("dispose", () => {
    disposed = true;
  });
  spatial.dispose();
  expect(disposed).toBe(false);
  map.dispose();
});

test("batch bounds, slots and upload versions follow moves, removals and individual fallbacks", () => {
  const { world, spatial } = setup();
  const prop = (x: number, scaleX = 1) => {
    const entity = world.spawn();
    addTransform3D(world, entity, { x, scaleX });
    world.add(entity, Primitive3D);
    return entity;
  };
  const first = prop(0);
  const second = prop(1);
  const third = prop(2);
  const mirrored = prop(3, -1);
  const blended = prop(4);
  world.add(blended, Surface3D, { alphaMode: "blend" });
  const display = () => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    return scene.children.filter((child) => child.visible && child instanceof Mesh);
  };
  const meshes = display();
  const batch = meshes.find((child) => child instanceof InstancedMesh)!;
  expect(batch.userData.entities).toEqual([first, second, third]);
  expect(meshes.filter((mesh) => mesh !== batch).map((mesh) => mesh.userData.entity)).toEqual([
    mirrored,
    blended,
  ]);
  const version = batch.instanceMatrix.version;
  display();
  expect(batch.instanceMatrix.version).toBe(version);
  world.destroyImmediate(second);
  addTransform3D(world, third, { x: 40 });
  display();
  expect(batch.userData.entities).toEqual([first, third]);
  expect(batch.count).toBe(2);
  expect(batch.boundingSphere!.containsPoint(new Vector3(40, 0, 0))).toBe(true);
  expect(batch.instanceMatrix.version).toBeGreaterThan(version);
  let released = 0;
  batch.addEventListener("dispose", () => released++);
  world.add(first, Surface3D, { kind: "basic" });
  expect(display().length).toBe(4);
  expect(released).toBe(1);
  spatial.dispose();
  expect(released).toBe(1);
});

test("batched readers keep their layer, exclude self and share a sampled texture across views", () => {
  const { world, assets, spatial, map } = setup();
  const source = targetTexture(assets, "source");
  for (const layer of [1, 1, 2, 2]) {
    const entity = world.spawn();
    addTransform3D(world, entity);
    world.add(entity, Primitive3D, { kind: "plane", layer });
    world.add(entity, Surface3D, { kind: "basic", texture: source });
  }
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view, source);
  const active = () =>
    scene.children.filter((mesh) => mesh.visible && mesh instanceof InstancedMesh);
  expect(active()).toHaveLength(0);
  expect([...spatial.reads({ ...view, layerMask: 1 })]).toEqual([]);
  spatial.prepareView({ ...view, layerMask: 2 });
  expect(active()).toHaveLength(1);
  const first = active()[0];
  spatial.prepareView({ ...view, layerMask: 4 });
  expect(active()).toHaveLength(1);
  expect(active()[0]).not.toBe(first);
  expect(spatial.measure().textureBytes).toBe(8 * 4 * 4);
  spatial.dispose();
  map.dispose();
});

test("animated samples share equal bindings, split on divergence and retire after the last frame", () => {
  const { visuals, spatial, map } = setup("presentation");
  const petals = [0, 1].map((x) => {
    const entity = visuals.spawn();
    addTransform3D(visuals, entity, { x });
    visuals.add(entity, Primitive3D, { kind: "plane" });
    visuals.add(entity, Surface3D, { kind: "basic", alphaMode: "mask", texture: 1 });
    return entity;
  });
  const glow = visuals.spawn();
  addTransform3D(visuals, glow);
  visuals.add(glow, Billboard3D, { texture: 1 });
  visuals.add(glow, Surface3D, { alphaMode: "blend" });
  const materials = new Set<number>();
  const disposed: number[] = [];
  function sample() {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    const meshes = scene.children.filter(
      (child): child is Mesh => child.visible && child instanceof Mesh,
    );
    for (const mesh of meshes) {
      const material = mesh.material;
      if (Array.isArray(material)) throw new Error("Expected a single surface");
      if (materials.has(material.id)) continue;
      materials.add(material.id);
      material.addEventListener("dispose", () => disposed.push(material.id));
    }
    return meshes;
  }
  expect(sample()).toHaveLength(2);
  for (let frame = 1; frame <= 120; frame++) {
    visuals.set(petals[0]!, Surface3D, { color: frame, alphaCutoff: frame / 120 });
    visuals.set(glow, Surface3D, { color: frame, opacity: 1 - frame / 120 });
    sample();
  }
  expect(materials.size).toBe(3);
  expect(disposed).toHaveLength(0);
  visuals.destroyImmediate(petals[0]!);
  expect(sample()).toHaveLength(2);
  expect(disposed).toHaveLength(1);
  visuals.destroyImmediate(glow);
  visuals.destroyImmediate(petals[1]!);
  expect(sample()).toHaveLength(0);
  expect(new Set(disposed)).toEqual(materials);
  expect(spatial.measure().textureBytes).toBe(0);
  spatial.dispose();
  map.dispose();
});
