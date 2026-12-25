import { expect, test } from "bun:test";
import { Animations, AnimationPlayer, animationPlugin } from "@takten/animation";
import { Assets, assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { entitySlot, type EntityId } from "@takten/ecs";
import {
  Terrain3D,
  Interior3D,
  Opening3D,
  VisibilityRange3D,
  Fog3D,
  Sky3D,
  Billboard3D,
  Environment3D,
  Light3D,
  Primitive3D,
  Surface3D,
  Cutaway3D,
  Decal3D,
  SurfaceOverride3D,
  SurfaceField,
  bindParticles3D,
  createRibbon3D,
  graphics3D,
} from "@takten/graphics3d";
import { type Heightfield3D, affine3D } from "@takten/math";
import { compileParticleProgram, Particles, particlesPlugin } from "@takten/particles";
import {
  BlendMode,
  PostShader,
  defineShader,
  shaderHandle,
  surfaceHandle,
  effectLimits,
  headlessRender,
  Render,
  targetTexture,
  view3D,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { addTransform3D, ChildOf, Transform3D, transformPlugin } from "@takten/transform";
import { Texture as PixiTexture } from "pixi.js";
import {
  Color,
  OneFactor,
  ZeroFactor,
  OneMinusSrcAlphaFactor,
  OneMinusSrcColorFactor,
  DoubleSide,
  DataTexture,
  DirectionalLight,
  Frustum,
  InstancedMesh,
  Matrix4,
  Mesh,
  MeshBasicMaterial,
  MeshStandardMaterial,
  PointLight,
  ShaderLib,
  ShaderMaterial,
  Vector3,
} from "three";

import { MeshBasicNodeMaterial, FunctionCallNode, OperatorNode } from "three/webgpu";
import { faceDirection, normalWorldGeometry } from "three/tsl";
import { createSurfaceGL } from "./deviceGL";
import { createSurfaceGPU, installDecalsGPU } from "./deviceGPU";
import { setBlend, destinationReaders } from "./blend";
import { SpatialMaterials } from "./programs";
import { cutSample } from "./cutaway";
import { SpatialScene } from "./scene";

function setup(
  storage: "simulation" | "presentation" = "simulation",
  maxEntities = 8,
  terrain?: Readonly<Record<string, Heightfield3D>>,
) {
  const app = buildTestApp(
    createApp({ maxEntities, presentationEntities: Math.max(maxEntities, 8) })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage, terrain }))
      .use(animationPlugin())
      .use(particlesPlugin())
      .use(headlessRender()),
  );
  const hidden = new Set<EntityId>();
  let loss: (() => void) | undefined;
  const device = {
    onContextLoss(release: () => void) {
      loss = release;
      return () => {
        loss = undefined;
      };
    },
    lose() {
      loss?.();
    },
    renderer: { shadowMap: { enabled: false } },
    createProgram: createSurfaceGL,
    sample: () => map,
  };
  const map = new DataTexture(new Uint8Array(8 * 4 * 4), 8, 4);
  const assets = app.get(Assets);
  const materials = new SpatialMaterials(app);
  const spatial = new SpatialScene(
    app,
    assets,
    device,
    () => PixiTexture.WHITE,
    (entity, of) => of === "presentation" || !hidden.has(entity),
    materials,
  );
  return {
    app,
    world: app.world,
    visuals: app.presentation,
    hidden,
    assets,
    spatial,
    device,
    map,
    materials,
  };
}

const view = view3D({
  viewport: { x: 0, y: 0, width: 128, height: 64 },
  clearColor: 0,
  pose: { ...affine3D.identity(), m23: 5 },
  projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
});

test("two moving blade endpoints leave separate, textured world strips across a teleport", () => {
  const { app, world, spatial, assets, map } = setup();
  const base = world.spawn();
  const tip = world.spawn();
  addTransform3D(world, base);
  addTransform3D(world, tip, { y: 1 });
  const texture = targetTexture(assets, "blade");
  const trail = createRibbon3D(app, {
    from: { world, entity: base },
    to: { world, entity: tip },
    maxPoints: 8,
    seconds: 1,
    texture,
  });
  const move = (time: number, x: number, teleport = false) => {
    for (const id of [base, tip]) world.setField(id, Transform3D, "x", x);
    trail.sample(time, 1, teleport);
  };
  move(0, -4);
  move(0.1, -2);
  move(0.2, -2);
  move(0.2, 50);
  move(0.3, 4);
  move(0.4, 10, true);
  move(0.5, 11);
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([texture]);
  const { scene, camera } = spatial.prepareView(view);
  const blade = scene.children.find((child) => child instanceof Mesh)!;
  expect(blade.material).toMatchObject({ map });
  const { geometry } = blade;
  expect(geometry.drawRange.count).toBe(18);
  expect(geometry.getAttribute("uv").getX(2)).toBeCloseTo(0.25);
  expect(geometry.getAttribute("uv").getX(6)).toBe(0);
  expect(
    new Frustum()
      .setFromProjectionMatrix(
        new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      )
      .intersectsObject(blade),
  ).toBe(true);
  expect(geometry.boundingSphere!.containsPoint(new Vector3(11, 1, 0))).toBe(true);
  const render = app.get(Render);
  render.effectUsage.trailPoints = effectLimits[render.quality].trailPoints - 2;
  spatial.beginFrame(1);
  expect(geometry.drawRange.count).toBe(6);
  expect(geometry.getAttribute("position").getX(0)).toBe(10);
  expect(geometry.getAttribute("position").getX(2)).toBe(11);
  render.effectUsage.trailPoints = 0;
  world.destroyImmediate(base);
  const replacement = world.spawn();
  expect(entitySlot(replacement)).toBe(entitySlot(base));
  addTransform3D(world, replacement, { x: 100 });
  trail.sample(0.6);
  spatial.beginFrame(1);
  expect(geometry.drawRange.count).toBe(18);
  trail.sample(1.6);
  spatial.beginFrame(1);
  expect(scene.children).toHaveLength(0);
  trail.release();
  spatial.dispose();
});

test("a blade samples both animated sockets on the same actor and cancels at owner loss", () => {
  const { app, world, spatial } = setup();
  const rest = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
  const clip = app.get(Animations).defineClip("swing", {
    version: 2,
    kind: "clip",
    model: {
      source: "blade.glb",
      scene: {
        name: "Blade",
        nodes: [{ ...rest, index: 0, id: "blade", parent: -1 }],
        sockets: [
          { ...rest, id: "base", node: 0 },
          { ...rest, id: "tip", node: 0, translation: [0, 1, 0] },
        ],
      },
      take: {
        name: "Swing",
        duration: 1,
        channels: [
          {
            node: 0,
            path: "translation",
            interpolation: "LINEAR",
            times: [0, 1],
            values: [0, 0, 0, 6, 0, 0],
          },
        ],
      },
    },
  });
  const entity = world.spawn();
  addTransform3D(world, entity, { x: 1 });
  world.add(entity, AnimationPlayer, { clip });
  const blade = createRibbon3D(app, {
    from: { world, entity, socket: "base" },
    to: { world, entity, socket: "tip" },
    maxPoints: 4,
    seconds: 1,
    onLoss: "cancel",
  });
  app.step();
  blade.sample(0);
  app.stepN(5);
  blade.sample(5 * app.stepDt);
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const mesh = scene.children.find((o) => o instanceof Mesh)!;
  const positions = mesh.geometry.getAttribute("position");
  expect(positions.getX(2) - positions.getX(0)).toBeCloseTo(30 * app.stepDt);
  expect(positions.getY(3) - positions.getY(2)).toBe(1);
  world.destroyImmediate(entity);
  blade.sample(6 * app.stepDt);
  spatial.beginFrame(1);
  expect(scene.children).toHaveLength(0);
  spatial.dispose();
});

test("a lost beam endpoint retires just its branch, even on immediate slot reuse", () => {
  const { app, world, spatial } = setup();
  const program = app.get(Particles).programScene();
  const cast = program.play(
    "cast",
    compileParticleProgram({
      emitters: [{ id: "arc", capacity: 1, lifetime: 1, bursts: [{ at: 0, count: 1 }] }],
    }),
  );
  const points = [-4, 4, 5].map((x) => {
    const entity = world.spawn();
    addTransform3D(world, entity, { x });
    return { world, entity };
  });
  const release = bindParticles3D(
    app,
    cast.view("arc"),
    points.slice(1).map((to) => ({
      kind: "beam",
      from: points[0]!,
      to,
      width: 0.2,
    })),
  );
  program.sample(0);
  app.frame(0);
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const visible = scene.children.filter((mesh) => mesh.visible);
  expect(visible).toHaveLength(1);
  expect(visible[0]).toMatchObject({ count: 2 });
  const surviving = scene.children[1]!;
  expect(surviving.position.x).toBeCloseTo(0.5);
  world.destroyImmediate(points[1]!.entity);
  addTransform3D(world, world.spawn(), { x: 50 });
  world.setField(points[2]!.entity, Transform3D, "x", 6);
  spatial.beginFrame(1);
  spatial.prepareView(view);
  expect(scene.children).toHaveLength(1);
  expect(scene.children[0]).toBe(surviving);
  expect(surviving.position.x).toBeCloseTo(1);
  expect(surviving.scale.x).toBeCloseTo(10);
  release();
  spatial.beginFrame(1);
  expect(scene.children).toHaveLength(0);
  spatial.dispose();
});

test("one live program supplies independently tinted opaque instances, quads, lights and a ribbon", () => {
  const { app, spatial } = setup();
  const program = app.get(Particles).programScene();
  const play = program.play(
    "cast",
    compileParticleProgram({
      emitters: [
        {
          id: "shards",
          capacity: 2,
          lifetime: 1,
          bursts: [{ at: 0, count: 2 }],
          spawn: [
            {
              id: "move",
              write: "position",
              value: { op: "multiply", left: { x: 1, y: 0, z: 0 }, right: "id" },
            },
            { id: "color", write: "tint", value: { op: "multiply", left: 0xff0000, right: "id" } },
            {
              id: "edge",
              write: "tip",
              value: { op: "add", left: "position", right: { x: 0, y: 1, z: 0 } },
            },
          ],
        },
      ],
    }),
  );
  const rows = play.view("shards");
  bindParticles3D(app, rows, [
    { kind: "mesh", lit: true, color: "tint", size: 0.1, displacement: 2 },
    { kind: "mesh", shape: "cylinder", size: 0.3 },
    { kind: "quad", rotation: { x: 0, y: Math.PI / 2, z: 0 }, opacity: 0.7 },
    { kind: "billboard", color: "tint", opacity: 0.4 },
    { kind: "light", limit: 1, intensity: 2, range: 3 },
    { kind: "ribbon", edge: "tip" },
  ]);
  program.sample(0);
  app.frame(0);
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  expect(rows.count).toBe(2);
  const batches = scene.children.filter((o) => o instanceof InstancedMesh);
  expect(batches).toHaveLength(3);
  expect(batches[2]!.count).toBe(4);
  expect(batches[2]!.userData.world).toBeUndefined();
  expect(batches[0]!.count).toBe(2);
  expect(batches[0]!.material).toBeInstanceOf(MeshStandardMaterial);
  expect(batches[1]!.material).toBeInstanceOf(MeshBasicMaterial);
  const color = new Color();
  batches[0]!.getColorAt(0, color);
  expect(color.getHex()).toBe(0);
  batches[0]!.getColorAt(1, color);
  expect(color.getHex()).toBe(0xff0000);
  expect(batches[0]!.boundingSphere!.containsPoint(new Vector3(3, 0, 0))).toBe(true);
  expect(scene.children.filter((o) => o instanceof PointLight)).toHaveLength(1);
  const planes = scene.children.filter(
    (o): o is Mesh => o instanceof Mesh && o.geometry.type === "PlaneGeometry",
  );
  expect(planes).toHaveLength(4);
  expect(planes[2]!.matrixWorld.elements[10]).toBeCloseTo(1);
  spatial.prepareView({ ...view, pose: { ...view.pose, m00: -1, m22: -1, m23: -5 } });
  expect(planes[2]!.matrixWorld.elements[10]).toBeCloseTo(-1);
  expect(spatial.measure().particleOutputs).toMatchObject({
    particles: 2,
    lights: 1,
    trailPoints: 2,
  });
  expect(spatial.particleCoverage(view)).toBeGreaterThan(0);
  expect(planes[0]!.matrixWorld.elements[10]).toBeCloseTo(0);
  expect(planes[0]!.material).toMatchObject({ opacity: 0.7, depthTest: true, depthWrite: false });
  expect(planes[2]!.material).toMatchObject({ opacity: 0.4 });
  expect(
    scene.children.filter((o) => o instanceof Mesh && o.geometry.drawRange.count === 6),
  ).toHaveLength(1);
  const release = bindParticles3D(app, rows, [{ kind: "light", limit: 2, intensity: 1, range: 2 }]);
  app.get(Render).setQuality("high");
  spatial.beginFrame(1);
  expect(scene.children.filter((o) => o instanceof PointLight)).toHaveLength(3);
  app.get(Render).setQuality("low");
  spatial.beginFrame(1);
  expect(scene.children.filter((o) => o instanceof PointLight)).toHaveLength(2);
  expect(rows.count).toBe(2);
  const outputs = spatial.measure().particleOutputs;
  expect(outputs.lights).toBe(2);
  expect(outputs.layers.filter((layer) => layer.kind === "light")).toEqual([
    { emitter: "shards", layer: 0, kind: "light", requested: 2, admitted: 1, reason: "limit" },
    { emitter: "shards", layer: 0, kind: "light", requested: 2, admitted: 1, reason: "lights" },
  ]);
  release();
  play.cancel();
  spatial.beginFrame(1);
  spatial.prepareView(view);
  expect(scene.children).toHaveLength(0);
  spatial.dispose();
});

test("impact lights and quads take the available tier budget before ambient output", () => {
  const { app, spatial } = setup();
  app.get(Render).setQuality("low");
  const scene = app.get(Particles).programScene();
  const play = scene.play(
    "mixed",
    compileParticleProgram({
      emitters: (["ambient", "impact"] as const).map((priority) => ({
        id: priority,
        priority,
        capacity: 24,
        lifetime: 1,
        bursts: [{ at: 0, count: 24 }],
      })),
    }),
  );
  for (const id of ["ambient", "impact"])
    bindParticles3D(app, play.view(id), [
      { kind: "light", limit: 2, intensity: 1, range: 2 },
      { kind: "quad" },
    ]);
  scene.sample(0);
  app.frame(0);
  spatial.beginFrame(1);
  const report = spatial.measure().particleOutputs;
  expect(report.particles).toBe(48);
  expect(report.layers).toEqual([
    { kind: "light", emitter: "impact", layer: 0, requested: 24, admitted: 2, reason: "limit" },
    { kind: "quad", emitter: "impact", layer: 0, requested: 24, admitted: 24 },
    { kind: "light", emitter: "ambient", layer: 0, requested: 24, admitted: 0, reason: "lights" },
    { kind: "quad", emitter: "ambient", layer: 0, requested: 24, admitted: 8, reason: "drawables" },
  ]);
  spatial.dispose();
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

test("instance capacity survives 63/65 oscillation, reuses full IDs and shrinks after 120 quiet frames", () => {
  const { world, spatial } = setup("simulation", 80);
  const spawn = () => {
    const entity = world.spawn();
    addTransform3D(world, entity);
    world.add(entity, Primitive3D);
    return entity;
  };
  const ids = Array.from({ length: 65 }, spawn);
  const draw = (count: number) => {
    for (let i = 63; i < 65; i++) world.setField(ids[i]!, Primitive3D, "visible", i < count);
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    const mesh = scene.children.find((o) => o instanceof InstancedMesh)!;
    expect(mesh.userData.entities).toEqual(ids.slice(0, count));
    return spatial.batchStats()[0]!;
  };
  expect(draw(63)).toMatchObject({ capacity: 64, instances: 63, reallocations: 0 });
  for (let i = 0; i < 10; i++) {
    expect(draw(65)).toMatchObject({ capacity: 128, instances: 65, reallocations: 1 });
    expect(draw(63).capacity).toBe(128);
  }
  const old = ids[64]!;
  world.destroyImmediate(old);
  ids[64] = spawn();
  expect(ids[64]).not.toBe(old);
  expect(entitySlot(ids[64]!)).toBe(entitySlot(old));
  expect(draw(65).reallocations).toBe(1);
  for (let i = 0; i < 119; i++) expect(draw(63).capacity).toBe(128);
  expect(draw(63)).toMatchObject({ capacity: 64, reallocations: 2 });
  spatial.dispose();
});

test("one tinted instance column keeps independent colors through edits", () => {
  const { world, spatial } = setup();
  const entities = [0x112233, 0xff0022, 0x00ffff].map((color) => {
    const id = world.spawn();
    addTransform3D(world, id);
    world.add(id, Primitive3D);
    world.add(id, Surface3D, { kind: "basic", color });
    return id;
  });
  const colors = () => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    const batch = scene.children.find((child) => child instanceof InstancedMesh)!;
    return entities.map((_, i) => {
      const c = new Color();
      batch.getColorAt(i, c);
      return c.getHex();
    });
  };
  expect(colors()).toEqual([0x112233, 0xff0022, 0x00ffff]);
  world.setField(entities[1]!, Surface3D, "color", 0x777777);
  expect(colors()).toEqual([0x112233, 0x777777, 0x00ffff]);
  spatial.dispose();
});

test("opposing views refit a sealed interior and batch only its visible members after recovery", () => {
  const { visuals: w, spatial, app, device, map } = setup("presentation", 32);
  const zone = w.spawn();
  addTransform3D(w, zone, { scaleX: 4, scaleY: 4, scaleZ: 4 });
  const wall = (x: number, y: number, z: number) => {
    const id = w.spawn();
    addTransform3D(w, id, {
      x,
      y,
      z,
      scaleX: x ? 0.2 : 4.1,
      scaleY: y ? 0.2 : 4.1,
      scaleZ: z ? 0.2 : 4.1,
    });
    w.add(id, Primitive3D, { layer: 1 });
    return id;
  };
  const front = wall(0, 0, 2);
  w.add(zone, Interior3D, {
    left: wall(-2, 0, 0),
    right: wall(2, 0, 0),
    bottom: wall(0, -2, 0),
    top: wall(0, 2, 0),
    back: wall(0, 0, -2),
    front,
  });
  const contents = [-0.6, 0.6].map((x) => {
    const id = w.spawn();
    addTransform3D(w, id, { x, z: -1 });
    w.add(id, Primitive3D);
    w.add(id, VisibilityRange3D, { zone, chunk: zone });
    return id;
  });
  const lamp = w.spawn();
  addTransform3D(w, lamp);
  w.add(lamp, Light3D, { kind: "point", range: 1 });
  w.add(lamp, VisibilityRange3D, { zone });
  const camera = w.spawn();
  w.add(camera, Fog3D, { density: 0.25, color: 0xff0000 });
  const texture = targetTexture(app.get(Assets), "sky");
  w.add(camera, Sky3D, { image: texture, intensity: 0.5 });
  const outside = { ...view, camera, cameraWorld: w };
  const inside = { ...view, cameraWorld: w, pose: affine3D.identity() };
  const check = (v: typeof inside, visible: boolean) => {
    const { scene } = spatial.prepareView(v);
    const draws = scene.children.filter(
      (child) =>
        child.visible &&
        child instanceof InstancedMesh &&
        child.userData.entities.includes(contents[0]),
    );
    expect(draws).toHaveLength(visible ? 1 : 0);
    expect(scene.children.find((child) => child instanceof PointLight)?.visible).toBe(visible);
    expect(scene.background).toBe(v === outside ? map : null);
    expect(scene.environment).toBeNull();
    expect(spatial.selection.testedChunks).toBe(1);
  };
  spatial.beginFrame(1);
  check(outside, false);
  check(inside, true);
  check(outside, false);
  device.lose();
  device.renderer = { shadowMap: { enabled: false } };
  spatial.beginFrame(1);
  check(inside, true);
  check(outside, false);
  w.set(front, Transform3D, { x: 12 });
  app.frame(0);
  spatial.beginFrame(1);
  check(outside, true);
  spatial.dispose();
  map.dispose();
});

test("fog color stays independent of the sky and clear color across views", () => {
  const { visuals, spatial, assets, device, map } = setup("presentation");
  const surface = visuals.spawn();
  addTransform3D(visuals, surface);
  visuals.add(surface, Primitive3D);
  const camera = visuals.spawn();
  visuals.add(camera, Fog3D, { color: 0x22aa66, density: 0.3 });
  visuals.add(camera, Sky3D, { image: targetTexture(assets, "clouds"), intensity: 0.7 });
  const outside = {
    ...view,
    camera,
    cameraWorld: visuals,
    clearColor: 0x123456,
    range: {
      horizonStart: 4,
      horizonEnd: 9,
      shadowFadeStart: 3,
      shadowDistance: 5,
      shadowStrength: 1,
    },
  };
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(outside);
  const mesh = scene.children.find((child) => child instanceof Mesh)!;
  const material = mesh.material as MeshStandardMaterial;
  const shader = { ...ShaderLib.standard, uniforms: { ...ShaderLib.standard.uniforms } };
  type Compile = Parameters<typeof material.onBeforeCompile>;
  material.onBeforeCompile(shader as Compile[0], device.renderer as Compile[1]);
  const uniforms = shader.uniforms;
  expect(uniforms.tkFogColor?.value).toEqual(new Color(0x22aa66));
  expect(uniforms.tkClearColor?.value).toEqual(new Color(0x123456));
  expect(uniforms.tkSky?.value).toBe(map);
  expect(uniforms.tkSkyScale?.value).toBeCloseTo(0.7);
  spatial.prepareView({ ...view, clearColor: 0x654321 });
  expect(uniforms.tkSky?.value).toBeNull();
  expect(uniforms.tkFog?.value.x).toBe(0);
  expect(uniforms.tkClearColor?.value).toEqual(new Color(0x654321));
  Object.assign(device.renderer, { isWebGPURenderer: true });
  spatial.prepareView(outside);
  expect(scene.fog?.color).toEqual(new Color(0x22aa66));
  spatial.prepareView(view);
  expect(scene.fog).toBeNull();
  visuals.set(camera, Fog3D, { color: 0x262626, density: 0.7 });
  spatial.prepareView(outside);
  expect(scene.fog?.color).toEqual(new Color(0x262626));
  expect(scene.fog).toMatchObject({ density: expect.closeTo(0.7) });
  spatial.dispose();
  map.dispose();
});

test("local light limits include deterministic priority and reset for each camera", () => {
  const { world, app, spatial } = setup("simulation", 64);
  app.get(Render).setQuality("low");
  const ids = Array.from({ length: 50 }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: i * 0.01 });
    world.add(id, Light3D, { kind: "point", priority: i === 0 ? 1 : 0 });
    return id;
  });
  spatial.beginFrame(1);
  const ranks = (v: typeof view) =>
    spatial
      .prepareView(v)
      .scene.children.filter((o) => o.visible && o instanceof PointLight)
      .map((o) => o.userData.entity);
  expect(ranks(view)).toEqual([ids[0], ...ids.slice(-3)]);
  expect(spatial.selection.omittedLights).toBe(46);
  expect(ranks({ ...view, layerMask: 0 })).toEqual([]);
  expect(ranks(view)).toEqual([ids[0], ...ids.slice(-3)]);
  spatial.dispose();
});

test("four solver-free terrain tiles retain edge samples and normals at mixed strides", () => {
  const field = {
    width: 12,
    depth: 8,
    columns: 12,
    rows: 8,
    heights: Array.from({ length: 117 }, (_, i) => Math.floor(i / 9) * 0.2 + (i % 9) ** 2 * 0.03),
  };
  const { visuals: w, spatial } = setup("presentation", 8, { ridge: field });
  for (const x of [0, 6])
    for (const z of [0, 4]) {
      const id = w.spawn();
      addTransform3D(w, id);
      w.add(id, Terrain3D, {
        source: "ridge",
        x,
        z,
        endX: x + 6,
        endZ: z + 4,
        stride: x === z ? 1 : 3,
      });
    }
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const edges = new Map<string, number[]>();
  let shared = 0,
    area = 0;
  for (const tile of scene.children) {
    if (!(tile instanceof Mesh)) continue;
    const { geometry } = tile;
    const p = geometry.getAttribute("position"),
      n = geometry.getAttribute("normal");
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i),
        z = p.getZ(i);
      expect(p.getY(i)).toBeCloseTo(field.heights[(x + 6) * 9 + z + 4]!, 4);
      const key = x + "," + z;
      const value = [p.getY(i), n.getX(i), n.getY(i), n.getZ(i)];
      if (edges.has(key)) {
        expect(value).toEqual(edges.get(key)!);
        shared++;
      }
      edges.set(key, value);
    }
    const a = geometry.index!.array;
    for (let i = 0; i < a.length; i += 3) {
      const u = a[i]!,
        v = a[i + 1]!,
        r = a[i + 2]!;
      const twice =
        (p.getZ(v) - p.getZ(u)) * (p.getX(r) - p.getX(u)) -
        (p.getX(v) - p.getX(u)) * (p.getZ(r) - p.getZ(u));
      expect(twice).toBeGreaterThan(0);
      area += twice / 2;
    }
  }
  expect(shared).toBe(23);
  expect(area).toBe(96);
  spatial.dispose();
});

test("orthographic windows propagate through aligned openings and revisit a room on an alternate path", () => {
  const { visuals: w, spatial, map } = setup("presentation", 32);
  const room = (z: number) => {
    const zone = w.spawn();
    addTransform3D(w, zone, { z, scaleX: 2, scaleY: 2, scaleZ: 2 });
    const wall = (x: number, y: number, dz: number) => {
      const part = w.spawn();
      addTransform3D(w, part, {
        x,
        y,
        z: z + dz,
        scaleX: x ? 0.1 : 2.1,
        scaleY: y ? 0.1 : 2.1,
        scaleZ: dz ? 0.1 : 2.1,
      });
      w.add(part, Primitive3D);
      return part;
    };
    w.add(zone, Interior3D, {
      left: wall(-1, 0, 0),
      right: wall(1, 0, 0),
      bottom: wall(0, -1, 0),
      top: wall(0, 1, 0),
      back: wall(0, 0, -1),
      front: wall(0, 0, 1),
    });
    const object = w.spawn();
    addTransform3D(w, object, { z });
    w.add(object, Primitive3D);
    w.add(object, VisibilityRange3D, { zone });
    return zone;
  };
  const first = room(1),
    second = room(-1);
  const outside = (u: number) =>
    w.add(w.spawn(), Opening3D, { from: first, face: "front", width: 0.1, u });
  outside(-0.25);
  w.add(w.spawn(), Opening3D, { from: first, to: second, face: "back", width: 0.1, u: 0.25 });
  const hidden = () => {
    spatial.beginFrame(1);
    spatial.prepareView(view);
    return spatial.selection.hiddenInteriors;
  };
  expect(hidden()).toBe(1);
  outside(0.25);
  expect(hidden()).toBe(0);
  spatial.dispose();
  map.dispose();
});

test("shadow-only instances remain outside color and switch reach per view", () => {
  const { visuals: w, app, spatial, device, map } = setup("presentation");
  app.get(Render).setQuality("low");
  const sun = w.spawn();
  addTransform3D(w, sun, { z: 3 });
  w.add(sun, Light3D, {
    kind: "directional",
    castShadow: true,
    lowShadow: true,
    shadowBias: 0.002,
    shadowNormalBias: 0.04,
  });
  for (const x of [3, 4]) {
    const id = w.spawn();
    addTransform3D(w, id, { x });
    w.add(id, Primitive3D, { castShadow: true });
    w.add(id, VisibilityRange3D, { shadowFar: 10 });
  }
  spatial.beginFrame(1);
  const range = {
    horizonStart: 5,
    horizonEnd: 10,
    shadowFadeStart: 3,
    shadowDistance: 7,
    shadowStrength: 0.6,
  };
  const { scene, camera } = spatial.prepareView({ ...view, range });
  const light = scene.children.find((node) => node instanceof DirectionalLight)!;
  const batch = scene.children.find((node) => node instanceof InstancedMesh)!;
  expect(batch.count).toBe(2);
  expect(batch.visible && batch.castShadow).toBe(true);
  expect(batch.layers.test(camera.layers)).toBe(false);
  expect(batch.layers.test(light.shadow.camera.layers)).toBe(true);
  expect(light.shadow.intensity).toBe(0.6);
  expect(light.shadow.bias).toBeCloseTo(0.002);
  expect(light.shadow.normalBias).toBeCloseTo(0.04);
  spatial.prepareView({ ...view, range: { ...range, shadowStrength: 0 } });
  expect(device.renderer.shadowMap.enabled).toBe(false);
  expect(batch.visible).toBe(false);
  spatial.prepareView({ ...view, pose: { ...view.pose, m23: 20 }, range });
  expect(device.renderer.shadowMap.enabled).toBe(true);
  expect(scene.children.some((node) => node.visible && node instanceof Mesh)).toBe(false);
  spatial.dispose();
  map.dispose();
});

test("camera, seat and texture isolate foreground coverage through fades, focus loss and device recovery", () => {
  const { world, spatial, device, app } = setup("simulation", 16);
  app.get(Render).setQuality("high");
  const camera = world.spawn();
  const roof = world.spawn(),
    wall = world.spawn(),
    focus = world.spawn(),
    sun = world.spawn();
  for (const id of [roof, wall]) {
    addTransform3D(world, id, { z: 1 });
    world.add(id, Primitive3D, { castShadow: true });
  }
  addTransform3D(world, sun);
  world.add(sun, Light3D, { kind: "directional", castShadow: true, layer: 1 });
  addTransform3D(world, focus);
  world.add(roof, Cutaway3D, { group: 2, feather: 0.2, shadow: "match" });
  const ref = { world: "game" as const, entity: camera, seat: 0 };
  const request = {
    at: { world: "game" as const, entity: focus },
    radiusPixels: 32,
    groups: 2,
    fadeSeconds: 0.5,
  };
  spatial.cutaways.set(ref, request);
  spatial.cutaways.set({ ...ref, seat: 1 }, { ...request, groups: 1 });
  spatial.cutaways.advance(0.25);
  const show = (seat = 0, destination?: number, pose = view.pose) => {
    const { scene, programs } = spatial.prepareView(
      { ...view, pose, camera, seat, layerMask: seat ? 1 : 3 },
      destination,
    );
    const get = (id: EntityId) => scene.children.find((o) => o.userData.entity === id) as Mesh;
    expect(programs).toHaveLength(0);
    expect(cutSample.has(get(wall).material as MeshStandardMaterial)).toBe(false);
    const root = get(roof);
    return {
      cut: cutSample.get(root.material as MeshStandardMaterial),
      shadow: root.customDepthMaterial,
    };
  };
  spatial.beginFrame(1);
  const first = show();
  expect(first.cut?.edge.y).toBeCloseTo(0.5);
  expect(first.shadow).toBeDefined();
  expect(device.renderer.shadowMap.enabled).toBe(true);
  expect(show(1).cut).toBeUndefined();
  expect(device.renderer.shadowMap.enabled).toBe(false);
  expect(show(0, 23).cut).toBeUndefined();
  spatial.cutaways.advance(0);
  expect(show().cut?.edge).toEqual(first.cut!.edge);
  for (const [x, z] of [
    [1, 0],
    [0, 1],
    [-1, 0],
    [0, -1],
  ] as const) {
    const pose = { ...view.pose, m00: z, m02: x, m20: -x, m22: z, m03: 5 * x, m23: 5 * z };
    addTransform3D(world, roof, { x, z });
    spatial.beginFrame(1);
    expect(show(0, undefined, pose).cut?.circle.x).toBeCloseTo(0);
    addTransform3D(world, roof, { x: -x, z: -z });
    spatial.beginFrame(1);
    expect(show(0, undefined, pose).cut).toBeUndefined();
  }
  addTransform3D(world, roof, { z: 1 });
  world.set(roof, Cutaway3D, { shadow: "keep", mode: "stencil" });
  spatial.beginFrame(1);
  expect(() => show()).toThrow(/view .*group 2.*stencil/);
  world.setField(roof, Cutaway3D, "fallback", "dither");
  spatial.beginFrame(1);
  expect(show().shadow).toBeUndefined();
  expect(show().cut).toBeDefined();
  device.lose();
  spatial.beginFrame(1);
  expect(show().cut).toBeUndefined();
  spatial.cutaways.advance(0.125);
  expect(show().cut?.edge.y).toBeCloseTo(0.25);
  addTransform3D(world, focus, { z: 8 });
  spatial.beginFrame(1);
  expect(show().cut).toBeUndefined();
  world.destroyImmediate(focus);
  spatial.beginFrame(1);
  expect(show().cut).toBeUndefined();
  spatial.cutaways.set(ref, undefined);
  expect(show().cut).toBeUndefined();
  spatial.dispose();
});

const fieldProgram = {
  name: "field",
  sourceFile: "field.shader.wgsl",
  sourceHash: "first",
  lighting: "unlit",
  reads: ["map"],
  wgsl: "fn effect() {}",
  uniforms: { gain: "float" },
  spatial: { stage: "opaque", map: true, normal: false, color: false, depth: false, uv: true },
  fragment: "precision highp float;",
} as const;

test("WebGL accepts a surface without WGSL and WebGPU identifies the missing source", () => {
  const shader = { ...fieldProgram, wgsl: undefined };
  const program = createSurfaceGL(shader);
  program.material.dispose();
  expect(() => createSurfaceGPU(shader)).toThrow("WebGPU field.shader.wgsl: missing prepared WGSL");
});

test("rollback expires only the restored world's surface and camera inputs", () => {
  const { app, world, visuals, assets, spatial, materials } = setup();
  const post = defineShader({
    name: "exposure",
    uniforms: { gain: "float" },
    fragment: "vec4 effect(vec2 uv) { return source(uv) * gain; }",
  });
  const bind = (tag: "game" | "presentation", gain: number) => {
    const owner = tag === "game" ? world : visuals;
    const entity = owner.spawn();
    addTransform3D(owner, entity);
    owner.add(entity, Primitive3D, { kind: "plane" });
    owner.add(entity, Surface3D, { shader: surfaceHandle(fieldProgram), texture: 23 });
    const camera = owner.spawn();
    owner.add(camera, PostShader, { shader: shaderHandle(assets, post) });
    const surface = materials.bind({ world: tag, entity }, fieldProgram);
    const filter = materials.bind({ world: tag, entity: camera }, post);
    surface.commit({ uniforms: { gain } });
    filter.commit({ uniforms: { gain } });
    return { entity, camera, surface, filter };
  };
  const game = bind("game", 1);
  const shown = bind("presentation", 2);
  world.restore(world.snapshot());
  expect(materials.current(world)?.has(game.entity)).toBe(false);
  expect(materials.postInputs(world, game.camera)).toBeUndefined();
  expect(() => game.surface.commit()).toThrow("stale");
  expect(() => game.filter.commit()).toThrow("stale");
  expect(materials.current(visuals)?.get(shown.entity)?.values?.uniforms.gain).toBe(2);
  expect(materials.postInputs(visuals, shown.camera)?.[0]).toBe(2);
  world.remove(game.entity, Surface3D);
  spatial.beginFrame(1);
  expect(spatial.prepareView(view).programs.map((program) => program.shader)).toEqual([
    fieldProgram,
  ]);
  shown.surface.commit({ time: 3 });
  shown.filter.commit({ uniforms: { gain: 4 } });
  shown.filter.set("gain", NaN);
  expect(() => shown.filter.commit()).toThrow(/gain/);
  shown.filter.commit();
  expect(materials.current(visuals)?.get(shown.entity)?.values?.time).toBe(3);
  expect(materials.postInputs(visuals, shown.camera)?.[0]).toBe(4);
  visuals.restore(visuals.snapshot());
  expect(() => shown.surface.commit()).toThrow("stale");
  expect(() => shown.filter.commit()).toThrow("stale");
  const rebound = bind("presentation", 5);
  app.advanceTimelineEpoch();
  expect(() => rebound.surface.commit()).toThrow("stale");
  expect(() => rebound.filter.commit()).toThrow("stale");
  materials.dispose();
  spatial.dispose();
});

test("one typed writer publishes a complete sample and expires on rebind, loss or entity recycling", () => {
  const { world, materials } = setup();
  const shader = fieldProgram;
  const id = world.spawn();
  world.add(id, Billboard3D, { texture: 23 });
  world.add(id, Surface3D, { shader: surfaceHandle(shader), alphaMode: "blend" });
  const owner = { world: "game" as const, entity: id };
  const writer = materials.bind(owner, shader);
  writer.set("gain", 2);
  writer.commit({ time: 1 });
  expect(materials.current(world)?.get(id)?.values).toEqual({
    time: 1,
    map: 23,
    uniforms: { gain: 2 },
  });
  writer.set("gain", NaN);
  expect(() => writer.commit()).toThrow(/field.shader.wgsl.*gain/);
  expect(materials.current(world)?.get(id)?.values?.uniforms.gain).toBe(2);
  writer.commit({ time: 2 });
  expect(materials.current(world)?.get(id)?.values).toMatchObject({
    time: 2,
    uniforms: { gain: 2 },
  });
  const next = materials.bind(owner, shader);
  next.commit({ map: 26, time: 2 });
  expect(() => writer.set("gain", 3)).toThrow("stale");
  writer.release();
  expect(materials.current(world)?.get(id)?.values).toMatchObject({ map: 26, time: 2 });
  materials.invalidateWriters();
  expect(() => next.commit()).toThrow("stale");
  const fresh = materials.bind(owner, shader);
  world.destroyImmediate(id);
  const again = world.spawn();
  expect(entitySlot(again)).toBe(entitySlot(id));
  expect(() => fresh.commit()).toThrow("stale");
  materials.dispose();
});

test("98 transparent instances keep contiguous runs and opposite camera order with per-instance fades", () => {
  const { world, spatial } = setup("simulation", 105);
  const ids = Array.from({ length: 98 }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: (i - 49) / 20 });
    world.add(id, Primitive3D, { kind: "plane" });
    world.add(id, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      blend: Math.floor(i / 2) % 2 ? BlendMode.Add : BlendMode.Normal,
      opacity: 0.5,
    });
    world.add(id, SurfaceOverride3D, { fields: SurfaceField.Opacity, opacity: (i + 1) / 100 });
    return id;
  });
  spatial.beginFrame(1);
  for (const reverse of [false, true]) {
    const sign = reverse ? -1 : 1;
    const { scene } = spatial.prepareView({
      ...view,
      seat: Number(reverse),
      pose: { ...view.pose, m00: sign, m22: sign, m23: 5 * sign },
    });
    const batches = scene.children
      .filter((o): o is InstancedMesh => o.visible && o instanceof InstancedMesh)
      .sort((a, b) => a.renderOrder - b.renderOrder);
    expect(batches).toHaveLength(49);
    expect(batches.flatMap((o) => o.userData.entities)).toEqual(reverse ? ids.toReversed() : ids);
    expect(batches[0]!.geometry.getAttribute("tkCoverage").getX(0)).toBeCloseTo(
      reverse ? 0.49 : 0.005,
    );
    expect(batches[0]!.material).toMatchObject({ depthWrite: false, depthTest: true });
  }
  spatial.dispose();
});

test("a masked override replaces cutoff independently of inherited coverage and rejects an unknown slot", () => {
  const { world, spatial } = setup();
  const id = world.spawn();
  addTransform3D(world, id);
  world.add(id, Primitive3D, { kind: "plane" });
  world.add(id, Surface3D, { alphaMode: "mask", alphaCutoff: 0.5, opacity: 0.75 });
  world.add(id, SurfaceOverride3D, { fields: SurfaceField.Cutoff, cutoff: 0.25, opacity: 0 });
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const mesh = scene.children.find((o) => o instanceof Mesh)!;
  expect(mesh.material).toMatchObject({
    alphaTest: 0.25,
    opacity: 0.75,
    depthWrite: true,
    transparent: false,
  });
  world.setField(id, SurfaceOverride3D, "slot", "Missing");
  expect(() => spatial.beginFrame(1)).toThrow(
    "entity " + id + " SurfaceOverride3D.slot missing: Missing",
  );
  spatial.dispose();
});

test("a double-sided receiver tests the visible side against the projector on both backends", () => {
  const { world, assets, spatial, device, map } = setup();
  const wall = world.spawn();
  addTransform3D(world, wall);
  world.add(wall, Primitive3D, { kind: "plane" });
  world.add(wall, Surface3D, { kind: "basic", side: "double" });
  const projector = world.spawn();
  addTransform3D(world, projector, { z: 0.1 });
  world.add(projector, Decal3D, { texture: targetTexture(assets, "print"), normalCos: 0.25 });
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const mesh = scene.children.find((o) => o.userData.entity === wall) as Mesh;
  const material = mesh.material as MeshBasicMaterial;
  expect(material.side).toBe(DoubleSide);
  const shader = { ...ShaderLib.basic, uniforms: { ...ShaderLib.basic.uniforms } };
  type Compile = Parameters<typeof material.onBeforeCompile>;
  material.onBeforeCompile(shader as Compile[0], device.renderer as Compile[1]);
  const glsl = shader.fragmentShader.replace(/\s/g, "");
  expect(glsl).toContain("tkFace=normalize(cross(dFdx(tkP),dFdy(tkP)))");
  expect(glsl).toContain("dot(axis.xyz,tkFace)<axis.w");
  expect(glsl.match(/tkFace=/g)).toHaveLength(1);
  const gpu = new MeshBasicNodeMaterial({ side: DoubleSide });
  installDecalsGPU(gpu, {
    table: map,
    runs: [{ start: 0, count: 1, color: map }],
    inverse: new Matrix4(),
    size: new Vector3(128, 64, 0),
  });
  const paint = gpu.colorNode;
  if (!(paint instanceof FunctionCallNode)) throw new Error("expected projected color");
  const normal = paint.getParameters().face;
  if (!(normal instanceof OperatorNode)) throw new Error("expected a signed receiver normal");
  expect(normal.op).toBe("*");
  expect(normal.aNode).toBe(normalWorldGeometry);
  expect(normal.bNode).toBe(faceDirection);
  gpu.dispose();
  spatial.dispose();
  map.dispose();
});

test("ten overlapping projectors filter by layer, preserve order, reject missing normal support and expire", () => {
  const { world, spatial, assets } = setup("simulation", 16);
  const floor = world.spawn();
  addTransform3D(world, floor);
  world.add(floor, Primitive3D, { kind: "plane" });
  world.add(floor, Surface3D, { kind: "basic" });
  const texture = targetTexture(assets, "ink");
  const ids = Array.from({ length: 10 }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: 0.1 });
    world.add(id, Decal3D, { texture, layer: 1, receiverMask: 1, order: 10 - i, tint: i });
    return id;
  });
  const show = (mask: number) => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView({
      ...view,
      layerMask: mask,
      projection: { ...view.projection, far: 130 },
    });
    const mesh = scene.children.find((o) => o instanceof Mesh)!;
    return mesh.material as MeshBasicMaterial;
  };
  const base = show(1);
  expect(show(3)).not.toBe(base);
  world.setField(ids[0]!, Decal3D, "normalMap", texture);
  expect(() => show(3)).toThrow("requires receiver normal support");
  world.setField(ids[0]!, Decal3D, "fallback", "color");
  expect(show(3)).not.toBe(base);
  for (const id of ids) world.setField(id, Decal3D, "visible", false);
  expect(show(3)).toBe(base);
  spatial.dispose();
});

test("straight and premultiplied sources select distinct surface, billboard, program and CPU particle paths", () => {
  const { app, world, spatial, materials, map, device } = setup("simulation", 16);
  const associatedMap = map.clone();
  Object.assign(device, {
    sample: (_source: PixiTexture, role: string) =>
      role === "premultiplied" ? associatedMap : map,
  });
  const program = app.get(Particles).programScene();
  const play = program.play(
    "paint",
    compileParticleProgram({
      emitters: [{ id: "ink", capacity: 1, lifetime: 1, bursts: [{ at: 0, count: 1 }] }],
    }),
  );
  const encodings = ["straight", "premultiplied"] as const;
  for (const sourceAlpha of encodings) {
    const color = sourceAlpha === "straight" ? 0xffffff : 0xbcbcbc;
    for (const kind of ["surface", "textured", "billboard", "program", "lit"] as const) {
      const shader =
        kind === "lit"
          ? { ...fieldProgram, lighting: "pbr" as const, sourceHash: "lit" }
          : fieldProgram;
      const managed = kind === "program" || kind === "lit";
      const entity = world.spawn();
      addTransform3D(world, entity);
      if (kind === "billboard") world.add(entity, Billboard3D, { texture: 23 });
      else world.add(entity, Primitive3D, { kind: "plane" });
      world.add(entity, Surface3D, {
        kind: "basic",
        color,
        opacity: 0.5,
        alphaMode: "blend",
        sourceAlpha,
        texture: kind === "textured" || managed ? 23 : 0,
        shader: managed ? surfaceHandle(shader) : 0,
      });
      if (managed)
        materials.bind({ world: "game", entity }, shader).commit({ uniforms: { gain: 1 } });
    }
    bindParticles3D(app, play.view("ink"), [
      { kind: "billboard", color, opacity: 0.5, sourceAlpha },
    ]);
  }
  program.sample(0);
  app.frame(0);
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const meshes = scene.children.filter((o): o is Mesh => o instanceof Mesh && o.visible);
  expect(meshes).toHaveLength(12);
  for (const sourceAlpha of encodings) {
    const draws = meshes.filter((mesh) =>
      mesh.userData.particles
        ? (mesh.material as MeshBasicMaterial).color.getHex() ===
          (sourceAlpha === "straight" ? 0xffffff : 0xbcbcbc)
        : world.getField(mesh.userData.entity, Surface3D, "sourceAlpha") === sourceAlpha,
    );
    expect(draws).toHaveLength(6);
    for (const mesh of draws) {
      const material = mesh.material;
      expect(material).toMatchObject({
        transparent: true,
        premultipliedAlpha: sourceAlpha === "straight",
      });
      if (material instanceof MeshBasicMaterial && material.map)
        expect(material.map).toBe(sourceAlpha === "straight" ? map : associatedMap);
      if (material instanceof ShaderMaterial) expect(material.uniforms.tkMap!.value).toBe(map);
    }
  }
  associatedMap.dispose();
  materials.dispose();
  spatial.dispose();
  map.dispose();
});

test("transparent modes preserve coverage and isolate every destination reader", () => {
  const { world, spatial } = setup("simulation", 16);
  const modes = Object.values(BlendMode);
  for (const blend of modes) {
    const id = world.spawn();
    addTransform3D(world, id, { z: blend * 0.1 });
    world.add(id, Primitive3D, { kind: "plane" });
    world.add(id, Surface3D, { kind: "basic", alphaMode: "blend", blend, opacity: 0.6 });
  }
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const draws = scene.children
    .filter((o): o is Mesh => o instanceof Mesh && o.visible)
    .sort((a, b) => a.renderOrder - b.renderOrder);
  const reads = destinationReaders(scene);
  expect(reads).toEqual([draws[2]!, draws[5]!]);
  for (const [i, draw] of draws.entries()) {
    const material = draw.material as MeshBasicMaterial;
    expect(material.depthWrite).toBe(false);
    expect(material.depthTest).toBe(true);
    expect(material.blendSrcAlpha).toBe(i === BlendMode.Erase ? ZeroFactor : OneFactor);
    const copy = reads.includes(draw);
    expect(material.blendDstAlpha).toBe(copy ? ZeroFactor : OneMinusSrcAlphaFactor);
    expect(material.blendDst).toBe(
      copy
        ? ZeroFactor
        : i === BlendMode.Screen
          ? OneMinusSrcColorFactor
          : i === BlendMode.Add
            ? OneFactor
            : OneMinusSrcAlphaFactor,
    );
  }
  const material = reads[0]!.material as MeshBasicMaterial;
  material.side = DoubleSide;
  material.forceSinglePass = false;
  expect(() => destinationReaders(scene)).toThrow("single-pass destination copy");
  expect(() => setBlend(material, 6)).toThrow("unsupported blend");
  spatial.dispose();
});

test("directional shadows use soft PCF radius and snap light position to texel grid to prevent shimmer", () => {
  const { visuals, app, spatial } = setup("presentation", 16);
  const sun = visuals.spawn();
  // Diagonal sun direction with 45m shadow frustum.
  addTransform3D(visuals, sun, {
    x: 14.5,
    y: 40.6,
    z: 25.3,
    qx: -0.3826834,
    qy: 0.258819,
    qz: 0.1,
    qw: 0.881921,
  });
  visuals.add(sun, Light3D, {
    kind: "directional",
    castShadow: true,
    lowShadow: true,
    shadowSize: 45,
    shadowNear: 0.1,
    shadowFar: 110,
  });
  const camera = visuals.spawn();
  const v = { ...view, camera, cameraWorld: visuals };

  app.get(Render).setQuality("high");
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(v);
  const light = scene.children.find((node) => node instanceof DirectionalLight)!;
  expect(light.shadow.mapSize.x).toBe(2048);
  expect(light.shadow.radius).toBe(2);

  // Compute light-space right/up axes and texel size = 45 / 2048.
  const texelSize = 45 / 2048;
  light.shadow.camera.position.copy(light.position);
  light.shadow.camera.lookAt(light.target.position);
  light.shadow.camera.updateMatrixWorld();
  const m = light.shadow.camera.matrixWorld.elements;
  const right = new Vector3(m[0], m[1], m[2]);
  const up = new Vector3(m[4], m[5], m[6]);

  // Sub-texel movement (0.1 texels from snapped position) keeps light-space (u, v) texel grid identical.
  const firstPos = light.position.clone();
  visuals.set(sun, Transform3D, {
    x: firstPos.x + right.x * texelSize * 0.1 + up.x * texelSize * 0.1,
    y: firstPos.y + right.y * texelSize * 0.1 + up.y * texelSize * 0.1,
    z: firstPos.z + right.z * texelSize * 0.1 + up.z * texelSize * 0.1,
  });
  app.frame(0);
  spatial.beginFrame(1);
  spatial.prepareView(v);
  const subDelta = light.position.clone().sub(firstPos);
  expect(Math.abs(subDelta.dot(right))).toBeLessThan(1e-5);
  expect(Math.abs(subDelta.dot(up))).toBeLessThan(1e-5);

  // Moving multiple texels shifts along light-space axes by exact integer texel multiples (no sub-texel drift).
  visuals.set(sun, Transform3D, {
    x: firstPos.x + right.x * texelSize * 5.2 + up.x * texelSize * 3.3,
    y: firstPos.y + right.y * texelSize * 5.2 + up.y * texelSize * 3.3,
    z: firstPos.z + right.z * texelSize * 5.2 + up.z * texelSize * 3.3,
  });
  app.frame(0);
  spatial.beginFrame(1);
  spatial.prepareView(v);
  const delta = light.position.clone().sub(firstPos);
  const shiftU = delta.dot(right) / texelSize;
  const shiftV = delta.dot(up) / texelSize;
  expect(shiftU).toBeCloseTo(5, 4);
  expect(shiftV).toBeCloseTo(3, 4);

  app.get(Render).setQuality("medium");
  spatial.prepareView(v);
  expect(light.shadow.mapSize.x).toBe(1024);
  expect(light.shadow.radius).toBe(1.5);

  app.get(Render).setQuality("low");
  spatial.prepareView(v);
  expect(light.shadow.mapSize.x).toBe(1024);
  expect(light.shadow.radius).toBe(1);

  spatial.dispose();
});

test("Terrain3D with @spatial pbr receives spatial inputs, tangentNormal, Fog3D combined, shadows, IBL, and decals across GL/GPU", () => {
  const field = {
    width: 64,
    depth: 64,
    columns: 4,
    rows: 4,
    heights: Array.from({ length: 25 }, (_, i) => ((i % 5) - 2) * 0.5),
  };
  const terrainProgram = {
    name: "terrainPbr",
    sourceFile: "terrain.shader.wgsl",
    sourceHash: "terrain-pbr-v1",
    lighting: "pbr" as const,
    reads: ["map"] as const,
    channels: ["materialFactors", "emission", "tangentNormal"] as const,
    uniforms: { snowTint: "vec3" as const },
    spatial: {
      stage: "opaque" as const,
      map: true,
      normal: true,
      color: false,
      depth: false,
      uv: true,
    },
    fragment: `precision highp float;
precision highp sampler2D;
varying vec2 tkUv;
varying vec4 tkTint;
varying vec3 localPosition, tkNormal, tkView;
uniform vec2 uSize;
uniform mat3 normalMatrix;
uniform float uTime;
vec2 screenUv;
vec3 viewNormal, viewDirection;
uniform sampler2D tkMap;
vec4 map(vec2 p) { return texture2D(tkMap, p); }
uniform vec3 snowTint;
vec4 effect(vec2 uv) {
  return vec4(snowTint * (0.5 + 0.5 * clamp(localPosition.y, 0.0, 1.0)), 1.0) * map(uv);
}
vec2 materialFactors(vec2 uv) {
  return vec2(0.55, 0.05);
}
vec3 emission(vec2 uv) {
  return vec3(0.0, 0.1 * max(viewDirection.y, 0.0), 0.2 * abs(viewNormal.y));
}
vec3 tangentNormal(vec2 uv) {
  return normalize(vec3(0.1 * sin(uTime), 0.0, 1.0));
}
vec4 tkSurface() {
  vec2 coord = gl_FragCoord.xy / uSize;
  screenUv = vec2(coord.x, 1.0 - coord.y);
  viewNormal = normalize(tkNormal);
  viewDirection = isOrthographic ? vec3(0.0, 0.0, 1.0) : normalize(-tkView);
  return effect(tkUv);
}`,
    wgsl: `fn taktenSurface(tkChannel: f32, tkUv: vec2f, localPosition: vec3f, normalMatrix: mat3x3f, viewNormal: vec3f, viewDirection: vec3f, screenUv: vec2f, uSize: vec2f, uTime: f32, tkMap: texture_2d<f32>, tkMapSampler: sampler, snowTint: vec3f) -> vec4f {
  if (tkChannel == 1.0) { return vec4f(0.55, 0.05, 0.0, 0.0); }
  if (tkChannel == 2.0) { return vec4f(0.0, 0.1 * max(viewDirection.y, 0.0), 0.2 * abs(viewNormal.y), 0.0); }
  if (tkChannel == 3.0) { return vec4f(normalize(vec3f(0.1 * sin(uTime), 0.0, 1.0)), 0.0); }
  return vec4f(snowTint * (0.5 + 0.5 * clamp(localPosition.y, 0.0, 1.0)), 1.0) * textureSample(tkMap, tkMapSampler, tkUv);
}`,
  };

  const { visuals, assets, spatial, device, materials, map } = setup("presentation", 16, {
    valley: field,
  });
  const envTex = targetTexture(assets, "sky");
  const splatTex = targetTexture(assets, "splat");
  const craterTex = targetTexture(assets, "crater");

  const terrain = visuals.spawn();
  addTransform3D(visuals, terrain);
  visuals.add(terrain, Terrain3D, { source: "valley", receiveShadow: true, castShadow: true });
  visuals.add(terrain, Surface3D, {
    shader: surfaceHandle(terrainProgram),
    texture: splatTex,
    uvScaleX: 1 / 64,
    uvScaleY: 1 / 64,
    uvOffsetX: 0.5,
    uvOffsetY: 0.5,
  });
  const writer = materials.bind({ world: "presentation", entity: terrain }, terrainProgram);
  writer.commit({ time: 1.25, uniforms: { snowTint: [0.9, 0.95, 1.0] } });

  const crater = visuals.spawn();
  addTransform3D(visuals, crater, { y: 0.5, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
  visuals.add(crater, Decal3D, { texture: craterTex, width: 4, height: 4, depth: 2 });

  const cam = visuals.spawn();
  visuals.add(cam, Environment3D, { image: envTex, intensity: 0.85, toneMapping: "neutral" });
  visuals.add(cam, Fog3D, {
    mode: "combined",
    color: 0xbfd5e8,
    density: 0.0042,
    start: 28,
    baseY: -4,
    falloff: 0.05,
  });
  const v = {
    ...view,
    camera: cam,
    cameraWorld: visuals,
    range: {
      horizonStart: 150,
      horizonEnd: 300,
      shadowFadeStart: 35,
      shadowDistance: 45,
      shadowStrength: 1,
    },
  };

  spatial.beginFrame(1);
  const prepared = spatial.prepareView(v);
  expect(prepared.programs).toHaveLength(1);
  expect(prepared.scene.environment).toBe(map);

  const mesh = prepared.scene.children.find(
    (o): o is Mesh => o instanceof Mesh && o.userData.entity === terrain,
  )!;
  expect(mesh.receiveShadow).toBe(true);
  expect(mesh.castShadow).toBe(true);
  const mat = mesh.material as MeshStandardMaterial;
  // Base shader cache key includes sourceHash + atmosphere + decals without clobbering.
  expect(mat.customProgramCacheKey()).toContain("terrain-pbr-v1");
  expect(mat.customProgramCacheKey()).toContain("tk-atmosphere");
  expect(mat.customProgramCacheKey()).toContain("/decals/");

  const glslShader = { ...ShaderLib.standard, uniforms: { ...ShaderLib.standard.uniforms } };
  type Compile = Parameters<typeof mat.onBeforeCompile>;
  mat.onBeforeCompile(glslShader as Compile[0], device.renderer as Compile[1]);
  expect(glslShader.vertexShader).toContain("localPosition=transformed");
  expect(glslShader.vertexShader).toContain("tkNormal=transformedNormal");
  expect(glslShader.vertexShader).toContain("tkView=mvPosition.xyz");
  expect(glslShader.fragmentShader).toContain("tkTransmission");
  expect(glslShader.fragmentShader).toContain("inversesqrt(tkLen)");
  expect(glslShader.uniforms.tkFog?.value).toMatchObject({
    x: expect.closeTo(0.0042),
    y: 28,
    z: -4,
    w: expect.closeTo(0.05),
  });
  expect(glslShader.uniforms.tkDecal0?.value).toBe(map);

  // WebGPU path parity for @spatial pbr + Terrain3D + Fog3D
  const gpuProg = createSurfaceGPU(terrainProgram);
  const gpuMat = gpuProg.material as import("three/webgpu").MeshStandardNodeMaterial;
  expect(gpuMat.colorNode).toBeDefined();
  expect(gpuMat.roughnessNode).toBeDefined();
  expect(gpuMat.metalnessNode).toBeDefined();
  expect(gpuMat.emissiveNode).toBeDefined();
  expect(gpuMat.normalNode).toBeDefined();
  gpuMat.dispose();

  Object.assign(device.renderer, { isWebGPURenderer: true });
  const gpuPrepared = spatial.prepareView(v);
  expect(gpuPrepared.scene.fog?.color).toEqual(new Color(0xbfd5e8));
  expect(gpuPrepared.scene.fog).toMatchObject({ density: expect.closeTo(0.0042) });

  materials.dispose();
  spatial.dispose();
  map.dispose();
});
