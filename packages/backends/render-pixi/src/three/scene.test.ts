import { expect, test } from "bun:test";
import { Animations, AnimationPlayer, animationPlugin } from "@takten/animation";
import { Assets, assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { entitySlot, type EntityId } from "@takten/ecs";
import {
  Terrain3D,
  TerrainSurface3D,
  Interior3D,
  Opening3D,
  VisibilityRange3D,
  Fog3D,
  Sky3D,
  ReflectionProbe3D,
  Billboard3D,
  Environment3D,
  Light3D,
  Primitive3D,
  Surface3D,
  SpatialMaterials,
  Cutaway3D,
  Decal3D,
  SurfaceOverride3D,
  SurfaceField,
  bindParticles3D,
  createRibbon3D,
  graphics3D,
  replaceTerrainSource,
} from "@takten/graphics3d";
import { type Heightfield3D, affine3D, editHeightfield } from "@takten/math";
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
  SpatialLightingCapture,
  type SurfaceProgram,
  targetTexture,
  view3D,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform3D,
  ChildOf,
  StaticTransform3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { BufferImageSource, Texture as PixiTexture } from "pixi.js";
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
  SpotLight,
  ShaderLib,
  ShaderMaterial,
  Vector3,
  WebGLCoordinateSystem,
  WebGPUCoordinateSystem,
} from "three";

import type { SpatialDevice } from "./device";
import { createSurfaceGL } from "./deviceGL";
import { createSurfaceGPU } from "./deviceGPU";
import { setBlend, destinationReaders } from "./blend";
import { cutSample } from "./cutaway";
import { SpatialPicker } from "./pick";
import { SpatialScene } from "./scene";
import { lightingView } from "./lightingView";

function renderer(backend: SpatialDevice["backend"] = "webgl2") {
  if (backend === "webgpu")
    return {
      shadowMap: { enabled: false },
      coordinateSystem: WebGPUCoordinateSystem as typeof WebGPUCoordinateSystem,
      reversedDepthBuffer: false,
    };
  return {
    shadowMap: { enabled: false },
    coordinateSystem: WebGLCoordinateSystem as typeof WebGLCoordinateSystem,
    capabilities: { reversedDepthBuffer: false },
  };
}

function setup(
  storage: "simulation" | "presentation" | "preview" = "simulation",
  maxEntities = 8,
  terrain?: Readonly<Record<string, Heightfield3D>>,
  textureOf: (handle: number) => PixiTexture | undefined = () => PixiTexture.WHITE,
  backend: SpatialDevice["backend"] = "webgl2",
  terrainMaterial?: SurfaceProgram,
) {
  const builder = createApp({ maxEntities, presentationEntities: Math.max(maxEntities, 8) })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(
      graphics3D({
        storage: storage === "preview" ? "presentation" : storage,
        terrain,
        terrainMaterial,
      }),
    )
    .use(animationPlugin())
    .use(particlesPlugin())
    .use(headlessRender());
  const app = buildTestApp(
    storage === "preview" ? builder.includePresentationComponentsInPreview() : builder,
  );
  const hidden = new Set<EntityId>();
  let loss: (() => void) | undefined;
  const device = {
    backend,
    onContextLoss(release: () => void) {
      loss = release;
      return () => {
        loss = undefined;
      };
    },
    lose() {
      loss?.();
    },
    renderer: renderer(backend),
    beginView() {},
    remainingFragmentSlots: (textures: number) => 16 - textures,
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
    textureOf,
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

test("a light binding follows logical births across row reuse, repeated Play, and zero global intensity", () => {
  function run() {
    const { app, world, spatial } = setup();
    const sun = world.spawn();
    addTransform3D(world, sun);
    world.add(sun, Light3D, { kind: "directional", intensity: 0 });
    let birth = 14;
    const particles = {
      emitter: "flare",
      count: 1,
      birthId: () => birth,
      worldPosition: () => ({ x: 0, y: 0, z: 0.3 }),
      value: () => 0,
    };
    bindParticles3D(app, particles, [
      { kind: "light", limit: 1, intensity: 1, range: 2 },
      { kind: "light", limit: 1, intensity: 1, range: 2 },
    ]);
    const capture = () => {
      spatial.beginFrame(1, [view]);
      const diagnostic = (spatial.lighting = new SpatialLightingCapture(
        view,
        undefined,
        128,
        64,
        {},
      ));
      spatial.prepareView(view);
      spatial.endFrame();
      return diagnostic;
    };
    const a = capture();
    birth++;
    const b = capture();
    const sources = a.report.lights.filter((l) => l.domain === 2);
    const data = {
      first: sources.map((s) => s.entity),
      birth: sources.map((s) => s.birth),
      old: b.source(sources[0]!) !== undefined,
      sun: a.report.lights.find((s) => s.entity === sun)?.intensity,
    };
    spatial.dispose();
    return data;
  }
  const first = run();
  expect(run()).toEqual(first);
  expect(first).toMatchObject({ birth: [14, 14], old: false, sun: 0 });
  expect(new Set(first.first).size).toBe(2);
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
  expect(rows.value("id", 0)).toBe(rows.birthId(0));
  const batches = scene.children.filter((o) => o instanceof InstancedMesh);
  expect(batches).toHaveLength(4);
  for (const batch of batches) {
    expect(batch.count).toBe(2);
    expect(batch.userData.world).toBeUndefined();
  }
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
  const quad = batches[2]!;
  const billboard = batches[3]!;
  const local = new Matrix4();
  quad.getMatrixAt(0, local);
  expect(local.elements[10]).toBeCloseTo(0);
  expect(quad.geometry.getAttribute("color").getW(0)).toBeCloseTo(0.7);
  expect(billboard.geometry.getAttribute("color").getW(0)).toBeCloseTo(0.4);
  expect(billboard.geometry.getAttribute("color").getX(1)).toBeCloseTo(1);
  for (const batch of [quad, billboard])
    expect(batch.material).toMatchObject({ transparent: true, depthTest: true, depthWrite: false });
  expect(spatial.measure().particleOutputs).toMatchObject({
    particles: 2,
    lights: 1,
    trailPoints: 2,
  });
  expect(spatial.particleCoverage(view)).toBeGreaterThan(0);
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

test("invalid particle presentation parameters identify the emitter before publishing a binding", () => {
  const { app, spatial } = setup();
  const rows = {
    emitter: "sparks",
    count: 1,
    worldPosition: () => ({ x: 0, y: 0, z: 0 }),
    value: () => 0,
  };
  for (const [key, value] of Object.entries({
    stretchScale: NaN,
    minLength: -1,
    billboardMode: "invalid",
    softDepthRange: -1,
    flipbookCols: 0,
    flipbookRows: 1.5,
    flipbookFrame: Infinity,
    flowMap: 0,
    flowStrength: -1,
    wrap: 2,
    forwardScatter: NaN,
    flipbookBlend: true,
  })) {
    expect(() => bindParticles3D(app, rows, [{ kind: "billboard", [key]: value }])).toThrow(
      new RegExp("sparks.*" + key),
    );
  }
  expect(() => bindParticles3D(app, rows, [{ kind: "quad", flipbookFrame: "index" }])).toThrow(
    /sparks.*flipbookFrame/,
  );
  expect(() =>
    bindParticles3D(app, rows, [{ kind: "quad", billboardMode: "velocityStretched" }]),
  ).toThrow(/sparks.*billboardMode/);
  expect(() => bindParticles3D(app, rows, [{ kind: "ribbon", width: -1 }])).toThrow(
    /sparks.*width/,
  );
  spatial.beginFrame(1);
  expect(spatial.measure().particleOutputs.layers).toHaveLength(0);
  const texture = targetTexture(app.get(Assets), "sheet");
  const release = bindParticles3D(app, rows, [{ kind: "billboard", texture, flipbookCols: 3 }]);
  spatial.beginFrame(1);
  expect(() => spatial.prepareView(view)).toThrow(/sparks.*flipbookCols.*8x4/);
  release();
  spatial.dispose();
});

test("one batch admits a smoke binding, samples the full age range and retires it on seek", () => {
  const { app, spatial } = setup();
  const render = app.get(Render);
  render.setQuality("low");
  const count = 200;
  const rows = {
    emitter: "smoke",
    count,
    worldPosition: (i: number) => ({ x: 0, y: 0, z: (i - 100) * 0.01 }),
    value: (field: string, i: number) => (field === "opacity" ? (i + 1) / count : 0),
  };
  bindParticles3D(app, rows, [{ kind: "billboard", opacity: "opacity" }]);
  bindParticles3D(app, { ...rows, emitter: "overflow" }, [{ kind: "quad" }]);
  render.effectUsage.instances = effectLimits.low.instances - count;
  render.effectUsage.batches = effectLimits.low.batches - 1;
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  expect(spatial.measure().particleOutputs.layers).toEqual([
    { kind: "billboard", layer: 0, emitter: "smoke", requested: 200, admitted: 200 },
    {
      kind: "quad",
      layer: 0,
      emitter: "overflow",
      requested: 200,
      admitted: 0,
      reason: "instances",
    },
  ]);
  expect(scene.children.filter((m) => m.visible)).toHaveLength(1);
  const smoke = scene.children[0]!;
  if (!(smoke instanceof InstancedMesh)) throw new Error("missing instanced smoke");
  expect(smoke.count).toBe(200);
  const transform = new Matrix4();
  smoke.getMatrixAt(0, transform);
  expect(transform.elements[14]).toBeCloseTo(-1);
  expect(smoke.geometry.getAttribute("color").getW(0)).toBeCloseTo(0.005);
  spatial.prepareView({ ...view, pose: { ...view.pose, m00: -1, m22: -1, m23: -5 } });
  smoke.getMatrixAt(0, transform);
  expect(transform.elements[14]).toBeCloseTo(0.99);
  expect(smoke.geometry.getAttribute("color").getW(0)).toBeCloseTo(1);
  render.effectUsage.triangles = effectLimits.low.triangles - 4;
  spatial.beginFrame(1);
  spatial.prepareView(view);
  expect(scene.children[0]).toBe(smoke);
  expect(spatial.measure().particleOutputs.layers[0]).toMatchObject({
    admitted: 2,
    reason: "triangles",
  });
  smoke.getMatrixAt(0, transform);
  expect(transform.elements[14]).toBeCloseTo(-0.5);
  smoke.getMatrixAt(1, transform);
  expect(transform.elements[14]).toBeCloseTo(0.5);
  let released = 0;
  smoke.addEventListener("dispose", () => released++);
  for (let i = 0; i < 120; i++) {
    spatial.beginFrame(1);
    spatial.prepareView(view);
  }
  expect(released).toBe(1);
  expect(spatial.batchStats()).toMatchObject([{ capacity: 2, instances: 2, reallocations: 1 }]);
  render.effectUsage.triangles = 0;
  spatial.beginFrame(1);
  spatial.prepareView(view);
  expect(spatial.batchStats()).toMatchObject([{ capacity: 256, instances: 200, reallocations: 2 }]);
  const grown = scene.children[0]!;
  if (!(grown instanceof InstancedMesh)) throw new Error("missing resized smoke batch");
  grown.addEventListener("dispose", () => released++);
  app.advanceTimelineEpoch();
  spatial.beginFrame(1);
  expect(released).toBe(2);
  expect(scene.children).toHaveLength(0);
  spatial.dispose();
});

test("a glass split spends the remaining batch in one view without dropping the other view's rows", () => {
  const { app, spatial } = setup();
  const render = app.get(Render);
  render.setQuality("low");
  render.effectUsage.batches = 31;
  const rows = {
    emitter: "fog",
    count: 3,
    worldPosition: (i: number) => ({ x: i === 2 ? 100 : 0, y: 0, z: i - 0.5 }),
    value: () => 0,
  };
  bindParticles3D(app, rows, [{ kind: "billboard" }]);
  const glass = app.world.spawn();
  addTransform3D(app.world, glass);
  app.world.add(glass, Primitive3D, { kind: "plane", layer: 1 });
  app.world.add(glass, Surface3D, { alphaMode: "blend", opacity: 0.5 });
  app.world.flush();
  spatial.beginFrame(1);
  spatial.prepareView({ ...view, layerMask: 3 });
  expect(spatial.particleVisibility()).toMatchObject([
    { admitted: 3, culled: 1, dropped: 1, reason: "batches" },
  ]);
  spatial.prepareView({ ...view, layerMask: 1 });
  expect(spatial.particleVisibility()).toMatchObject([{ admitted: 3, culled: 1, dropped: 0 }]);
  spatial.dispose();
});

test("merged particle buffers shrink once to the peak visible count across cameras", () => {
  const { app, spatial } = setup();
  const sources = [0, 1].map((i) => {
    const rows = {
      count: 128,
      worldPosition: () => ({ x: i * 1.5, y: 0, z: 0 }),
      value: () => 0,
    };
    bindParticles3D(app, rows, [{ kind: "billboard", size: 0.1 }]);
    return rows;
  });
  function draw() {
    spatial.beginFrame(1);
    spatial.prepareView({ ...view, pose: { ...view.pose, m03: -1 } });
    spatial.prepareView(view);
    return spatial.batchStats()[0]!;
  }
  const initial = draw();
  expect(initial).toMatchObject({ capacity: 256, instances: 256 });
  sources[0]!.count = 16;
  sources[1]!.count = 64;
  for (let i = 0; i < 120; i++) draw();
  expect(draw()).toMatchObject({
    capacity: 128,
    instances: 80,
    reallocations: initial.reallocations + 1,
  });
  spatial.dispose();
});

test("impact lights and individually drawn quads take the available tier budget before ambient output", () => {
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
      { kind: "quad", blend: "multiply" },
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
    { kind: "quad", emitter: "ambient", layer: 0, requested: 24, admitted: 8, reason: "batches" },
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
  visuals.add(sun, Light3D, { kind: "directional", castShadow: true, shadowCascades: 1 });
  const camera = visuals.spawn();
  visuals.add(camera, Environment3D, { exposure: 2, toneMapping: "aces" });
  const main = { ...view, camera, cameraWorld: visuals };
  app.get(Render).setQuality("high");
  spatial.beginFrame(1);
  expect([...spatial.reads(main)]).toEqual([target]);
  expect([...spatial.reads({ ...main, layerMask: 1 })]).toEqual([]);
  const { scene, exposure, toneMapping } = spatial.prepareView(main, target);
  expect(exposure).toBe(2);
  expect(toneMapping).toBe("aces");
  const mesh = scene.children.find((child) => child instanceof Mesh)!;
  const light = scene.children.find((child) => child instanceof DirectionalLight)!;
  expect(mesh.visible).toBe(false);
  expect(device.renderer.shadowMap.enabled).toBe(true);
  expect(light.shadow.mapSize.x).toBe(2048);
  device.renderer = renderer();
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
  let ready = true;
  const {
    visuals: w,
    spatial,
    app,
    device,
    map,
    materials,
  } = setup("presentation", 32, undefined, (handle) =>
    ready || handle !== 12 ? PixiTexture.WHITE : undefined,
  );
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
    w.add(id, Surface3D, { texture: 11, normalMap: 12, emissiveMap: 13 });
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
  const reverse = { ...inside, pose: { ...inside.pose, m00: -1, m22: -1, m23: -5 } };
  const above = { ...inside, pose: { ...inside.pose, m13: 5, m11: 0, m12: 1, m21: -1, m22: 0 } };
  const check = (v: typeof inside, visible: boolean, destination?: number) => {
    const { scene } = spatial.prepareView(v, destination);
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
  check(above, false);
  check(outside, false);
  device.lose();
  device.renderer = renderer();
  spatial.beginFrame(1);
  check(inside, true);
  check(above, false);
  check(outside, false);
  const door = w.spawn();
  w.add(door, Opening3D, { from: zone, face: "back", width: 0.25 });
  spatial.beginFrame(1);
  check(outside, false);
  check(reverse, true);
  check(outside, true, 11);
  expect(spatial.selection.unsealedInteriors).toBe(1);
  ready = false;
  check(outside, true);
  ready = true;
  check(outside, false);
  expect(spatial.selection.unsealedInteriors).toBe(0);
  for (const alphaMode of ["mask", "blend", "hash"] as const) {
    w.set(front, Surface3D, { alphaMode, alphaCutoff: 0 });
    spatial.beginFrame(1);
    check(outside, true);
  }
  w.set(front, Surface3D, { alphaMode: "opaque", opacity: 0.75 });
  spatial.beginFrame(1);
  check(outside, true);
  w.set(front, Surface3D, { opacity: 1 });
  w.add(front, SurfaceOverride3D, { fields: SurfaceField.Opacity, opacity: 0.5 });
  spatial.beginFrame(1);
  check(outside, true);
  w.remove(front, SurfaceOverride3D);
  w.set(front, Surface3D, { kind: "physical", transmission: 0.6 });
  spatial.beginFrame(1);
  check(outside, true);
  w.set(front, Surface3D, { kind: "standard", transmission: 0, side: "back" });
  spatial.beginFrame(1);
  check(outside, true);
  w.set(front, Surface3D, { side: "front" });
  w.add(front, Cutaway3D);
  spatial.beginFrame(1);
  check(outside, true);
  w.remove(front, Cutaway3D);
  for (const discards of [false, true]) {
    const shader = {
      ...fieldProgram,
      sourceHash: discards ? "perforated" : "solid",
      spatial: { ...fieldProgram.spatial, discards },
    };
    w.set(front, Surface3D, { shader: surfaceHandle(shader) });
    materials
      .bind({ world: "presentation", entity: front }, shader)
      .commit({ uniforms: { gain: 1 } });
    spatial.beginFrame(1);
    check(outside, discards);
  }
  w.set(front, Surface3D, { shader: 0 });
  w.set(front, Transform3D, { x: 12 });
  app.frame(0);
  spatial.beginFrame(1);
  check(outside, true);
  spatial.dispose();
  map.dispose();
});

test("sky and lighting skip only the camera's writing attachment", () => {
  const { visuals, assets, spatial, map } = setup("presentation");
  const sky = targetTexture(assets, "sky");
  const ibl = targetTexture(assets, "lighting");
  const camera = visuals.spawn();
  visuals.add(camera, Sky3D, { image: sky });
  visuals.add(camera, Environment3D, { image: ibl });
  const outside = { ...view, camera, cameraWorld: visuals };
  spatial.beginFrame(1);
  expect(new Set(spatial.reads(outside))).toEqual(new Set([sky, ibl]));
  const { scene } = spatial.prepareView(outside, sky);
  expect(scene.background).toBeNull();
  expect(scene.environment).toBe(map);
  spatial.prepareView(outside, ibl);
  expect(scene.background).toBe(map);
  expect(scene.environment).toBeNull();
  visuals.set(camera, Environment3D, { image: sky });
  spatial.prepareView(outside, sky);
  expect(scene.background).toBeNull();
  expect(scene.environment).toBeNull();
  visuals.set(camera, Sky3D, { yaw: 0.75, intensity: 2 });
  visuals.set(camera, Environment3D, { sourceMode: "sky", image: ibl, intensity: 0.25 });
  expect([...spatial.reads(outside)]).toEqual([sky]);
  spatial.prepareView(outside, ibl);
  expect(scene.background).toBe(map);
  expect(scene.environment).toBe(map);
  expect(scene.environmentRotation.y).toBe(0.75);
  expect(scene.environmentIntensity).toBe(0.5);
  spatial.prepareView(outside, sky);
  expect(scene.environment).toBeNull();
  expect(scene.background).toBeNull();
  visuals.remove(camera, Sky3D);
  expect([...spatial.reads(outside)]).toEqual([]);
  spatial.prepareView(outside);
  expect(scene.environment).toBeNull();
  spatial.dispose();
  map.dispose();
});

test("a merged edit view reads reflection probes and visibility from the same World", () => {
  const { world, hidden, assets, spatial, map } = setup("preview");
  const image = targetTexture(assets, "workshop");
  const probe = world.spawn();
  addTransform3D(world, probe);
  world.add(probe, ReflectionProbe3D, { image });
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([image]);
  hidden.add(probe);
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([]);
  spatial.dispose();
  map.dispose();
});

test("a local probe tracks live targets by layer, respects the writing attachment and retires on removal", () => {
  const { app, visuals, assets, spatial, map } = setup("presentation");
  const image = targetTexture(assets, "atrium");
  const probe = visuals.spawn();
  addTransform3D(visuals, probe);
  visuals.add(probe, ReflectionProbe3D, { image, layer: 1 });
  const panel = visuals.spawn();
  addTransform3D(visuals, panel);
  visuals.add(panel, Primitive3D);
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([image]);
  expect([...spatial.reads({ ...view, layerMask: 1 })]).toEqual([]);
  expect(spatial.prepareView(view, image).scene.environment).toBeNull();
  visuals.set(probe, ReflectionProbe3D, { enabled: false });
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([]);
  visuals.set(probe, ReflectionProbe3D, { enabled: true });
  visuals.set(probe, Transform3D, { scaleZ: 0 });
  app.frame(0);
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([]);
  visuals.set(probe, Transform3D, { scaleZ: 2 });
  app.frame(0);
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([image]);
  visuals.destroyImmediate(probe);
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([]);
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
  visuals.set(camera, Fog3D, { color: 0x262626, density: 0.7 });
  spatial.prepareView(outside);
  expect(uniforms.tkFogColor?.value).toEqual(new Color(0x262626));
  expect(uniforms.tkFog?.value.x).toBeCloseTo(0.7);
  spatial.dispose();
  map.dispose();
});

test("baked sun follows the receiver, visible light and view even without a live shadow", () => {
  const field = new PixiTexture({
    source: new BufferImageSource({
      resource: new Uint8Array(32 * 32 * 2 * 4),
      width: 32,
      height: 32,
      arrayLayerCount: 2,
      format: "rgba8unorm",
      alphaMode: "no-premultiply-alpha",
      viewDimension: "2d-array",
    }),
  });
  let ready = false;
  const { app, world, spatial, device, map } = setup("simulation", 8, undefined, (id) =>
    id === 9 && ready ? field : undefined,
  );
  const orientation = { qx: -0.38268343, qw: 0.92387953 };
  const other = world.spawn();
  addTransform3D(world, other, orientation);
  world.add(other, Light3D, { kind: "directional" });
  const sun = world.spawn();
  addTransform3D(world, sun, orientation);
  world.add(sun, Light3D, { kind: "directional", layer: 1, bakedShadow: 9, castShadow: true });
  const camera = world.spawn();
  world.add(camera, Environment3D, { shadows: false });
  const floor = world.spawn();
  addTransform3D(world, floor);
  world.add(floor, Primitive3D, { receiveShadow: true });
  const prepare = (shot = view) => {
    const { scene } = spatial.prepareView(shot);
    const material = scene.children.find((o): o is Mesh => o instanceof Mesh && o.visible)!
      .material as MeshStandardMaterial;
    const shader = { ...ShaderLib.standard, uniforms: { ...ShaderLib.standard.uniforms } };
    const lights = scene.children.filter(
      (o): o is DirectionalLight => o instanceof DirectionalLight && o.visible,
    );
    shader.uniforms.directionalLights = { value: lights };
    shader.uniforms.directionalShadowMatrix = {
      value: lights.filter((light) => light.castShadow).map((light) => light.shadow.matrix),
    };
    type Compile = Parameters<typeof material.onBeforeCompile>;
    material.onBeforeCompile(shader as Compile[0], device.renderer as Compile[1]);
    return shader.uniforms;
  };
  app.get(Render).setQuality("low");
  spatial.beginFrame(1);
  expect(prepare().tkBakedMap).toBeUndefined();
  ready = true;
  const staticOnly = prepare();
  expect(staticOnly.tkBakedMap?.value).toBe(map);
  expect(staticOnly.tkBakedSlot?.value).toBe(1);
  expect(staticOnly.tkBakedProjection?.value.y).toBeCloseTo(1);
  expect(staticOnly.tkBakedLive?.value.z).toBe(0);
  expect(prepare({ ...view, camera }).tkBakedMap).toBeUndefined();
  expect(prepare({ ...view, layerMask: 1 }).tkBakedMap).toBeUndefined();
  app.get(Render).setQuality("high");
  const range = {
    far: 10,
    horizonStart: 8,
    horizonEnd: 9,
    shadowFadeStart: 3,
    shadowDistance: 5,
    shadowStrength: 0.5,
  };
  const mixed = prepare({ ...view, range });
  expect(mixed.tkBakedLive?.value.toArray()).toEqual([3, 5, 0.5]);
  expect(mixed.tkBakedSlot?.value).toBe(0);
  expect(prepare({ ...view, range: { ...range, shadowStrength: 0 } }).tkBakedLive?.value.z).toBe(0);
  world.setField(sun, Light3D, "bakedShadow", 0);
  spatial.beginFrame(1);
  expect(prepare().tkBakedMap).toBeUndefined();
  expect(device.renderer.shadowMap.enabled).toBe(true);
  world.set(other, Light3D, { bakedShadow: 9, bakedTexelSize: 0.25 });
  spatial.beginFrame(1);
  expect(prepare().tkBakedProjection?.value.z).toBe(0.25);
  device.lose();
  spatial.beginFrame(1);
  expect(prepare().tkBakedSlot?.value).toBe(1);
  world.setField(floor, Primitive3D, "receiveShadow", false);
  spatial.beginFrame(1);
  expect(prepare().tkBakedMap).toBeUndefined();
  spatial.dispose();
  field.destroy(true);
  map.dispose();
});

test("baked sun requires one visible directional source above the horizon and a valid field", () => {
  const { world, spatial, map } = setup();
  const floor = world.spawn();
  addTransform3D(world, floor);
  world.add(floor, Primitive3D, { receiveShadow: true });
  const first = world.spawn();
  addTransform3D(world, first, { qx: -0.38268343, qw: 0.92387953 });
  world.add(first, Light3D, { kind: "directional", bakedShadow: 7, layer: 1 });
  const second = world.spawn();
  addTransform3D(world, second);
  world.add(second, Light3D, { kind: "directional", bakedShadow: 8, layer: 2 });
  expect(() => spatial.beginFrame(1)).toThrow(/bakedShadow.*horizon/);
  world.set(second, Transform3D, { qx: -0.38268343, qw: 0.92387953 });
  spatial.beginFrame(1);
  expect(() => spatial.prepareView(view)).toThrow(/one visible Light3D.bakedShadow/);
  expect(() => spatial.prepareView({ ...view, layerMask: 3 })).toThrow(/layers\.png/);
  expect(() => spatial.prepareView({ ...view, layerMask: 3 }, 7)).toThrow(/writing target 7/);
  spatial.dispose();
  map.dispose();
});

test("a particle and 49 local lights share four stable slots in each camera", () => {
  const { world, app, spatial } = setup("simulation", 64);
  app.get(Render).setQuality("low");
  const ids = Array.from({ length: 49 }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: i < 46 ? i * 0.01 : 0.5 });
    world.add(id, Light3D, { kind: "point", priority: i === 0 ? 1 : 0 });
    return id;
  });
  const effects = app.get(Particles).programScene();
  const play = effects.play(
    "spark",
    compileParticleProgram({
      emitters: [{ id: "glint", capacity: 1, lifetime: 1, bursts: [{ at: 0, count: 1 }] }],
    }),
  );
  bindParticles3D(app, play.view("glint"), [{ kind: "light", limit: 1, intensity: 10, range: 2 }]);
  effects.sample(0);
  app.frame(0);
  spatial.beginFrame(1, [view]);
  const ranks = (v: typeof view) => {
    const capture = (spatial.lighting = new SpatialLightingCapture(v, undefined, 128, 64, {}));
    const picture = spatial.prepareView(v);
    const lights = capture.report.lights;
    expect(lights).toHaveLength(50);
    const admitted = lights.filter((entry) => entry.decision === "admitted");
    expect(picture.scene.children.filter((o) => o.visible && o instanceof PointLight)).toHaveLength(
      admitted.length,
    );
    return admitted.map((entry) => (entry.domain === 2 ? entry.emitter : entry.entity));
  };
  const winners = [ids[0], "glint", ids[46], ids[47]];
  expect(ranks(view)).toEqual(winners);
  expect(spatial.selection.omittedLights).toBe(46);
  expect(spatial.measure().particleOutputs.layers).toEqual([
    { kind: "light", emitter: "glint", layer: 0, requested: 1, admitted: 1 },
  ]);
  const reverse = { ...view, pose: { ...view.pose, m00: -1, m22: -1, m23: -5 } };
  expect(ranks(reverse)).toEqual([ids[0], "glint", ids[1], ids[2]]);
  expect(ranks({ ...view, layerMask: 0 })).toEqual([]);
  expect(ranks(view)).toEqual(winners);
  expect(ranks(reverse)).toEqual([ids[0], "glint", ids[1], ids[2]]);
  spatial.dispose();
});

test("required shadows reserve shared slots and suppress only unverified direct light", () => {
  const { world, app, spatial } = setup("simulation", 24);
  const camera = world.spawn();
  world.add(camera, Environment3D);
  const shot = { ...view, camera };
  const lamp = (priority: number, required: boolean, intensity = 1) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: 3 });
    world.add(id, Light3D, {
      kind: required ? "point" : "spot",
      range: 6,
      castShadow: true,
      occlusion: required ? "required" : "optional",
      intensity,
      priority,
    });
    return id;
  };
  const off = lamp(100, true, 0);
  const ordinary = lamp(20, false);
  const first = lamp(3, true);
  const second = lamp(2, true);
  const third = lamp(1, true);
  const sample = (tier: "low" | "medium" | "high", strength = 0.25) => {
    app.get(Render).setQuality(tier);
    spatial.beginFrame(1);
    spatial.lighting = new SpatialLightingCapture(shot, undefined, 128, 64, {});
    const { scene } = spatial.prepareView({
      ...shot,
      range: {
        horizonStart: 7,
        horizonEnd: 9,
        shadowFadeStart: 5,
        shadowDistance: 6,
        shadowStrength: strength,
      },
    });
    const result = scene.children.flatMap((light) =>
      (light instanceof PointLight || light instanceof SpotLight) && light.visible
        ? [
            [
              light.userData.entity,
              light.castShadow ? light.shadow.mapSize.x : 0,
              light.castShadow ? light.shadow.intensity : 0,
            ],
          ]
        : [],
    );
    spatial.endFrame();
    return result;
  };
  expect(sample("low")).toEqual([
    [ordinary, 0, 0],
    [first, 128, 1],
  ]);
  const decisions = spatial.lighting!.report.lights;
  expect(decisions.find((row) => row.entity === off)?.decision).toBe("disabled");
  expect(decisions.find((row) => row.entity === second)?.decision).toBe("occlusion");
  expect(sample("medium")).toEqual([
    [ordinary, 0, 0],
    [first, 256, 1],
    [second, 256, 1],
  ]);
  expect(sample("high")).toEqual([
    [ordinary, 1024, 0.25],
    [first, 512, 1],
    [second, 512, 1],
    [third, 512, 1],
  ]);
  expect(sample("high", 0)).toEqual([[ordinary, 0, 0]]);
  world.setField(camera, Environment3D, "shadows", false);
  expect(sample("low")).toEqual([
    [ordinary, 0, 0],
    [first, 0, 0],
    [second, 0, 0],
    [third, 0, 0],
  ]);
  spatial.dispose();
});

test("expanded and reference views admit the same lights independently of compact views", () => {
  const { app, world, spatial } = setup("simulation", 280);
  const camera = world.spawn();
  world.add(camera, Environment3D);
  const ids = Array.from({ length: 257 }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id);
    world.add(id, Light3D, { kind: i % 2 ? "point" : "spot", priority: i });
    return id;
  });
  spatial.beginFrame(1);
  const visible = (mode: "clustered" | "direct" | "auto") => {
    world.setField(camera, Environment3D, "localLights", mode);
    return spatial
      .prepareView({ ...view, camera })
      .scene.children.filter(
        (item) => item.visible && (item instanceof PointLight || item instanceof SpotLight),
      )
      .map((light) => light.userData.entity);
  };
  for (const [quality, expanded, compact] of [
    ["high", 256, 16],
    ["medium", 64, 8],
    ["low", 4, 4],
  ] as const) {
    app.get(Render).setQuality(quality);
    expect(visible("clustered")).toEqual(ids.slice(-expanded));
    expect(spatial.selection.omittedLights).toBe(257 - expanded);
    expect(visible("auto")).toEqual(ids.slice(-compact));
    expect(visible("direct")).toEqual(ids.slice(-expanded));
  }
  spatial.dispose();
});

test("area lights rank visible panels independently of local and shadow budgets per view", () => {
  const { app, world, spatial } = setup("simulation", 24);
  const fixtures = Array.from({ length: 10 }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: 1 });
    world.add(id, Light3D, { kind: "rectArea", castShadow: true });
    if (i === 9) world.set(id, Light3D, { priority: 1 });
    return id;
  });
  world.set(fixtures[8]!, Light3D, { width: 4 });
  world.set(fixtures[7]!, Transform3D, { z: 3.5 });
  world.set(fixtures[6]!, Light3D, { intensity: 0 });
  world.set(fixtures[5]!, Light3D, { layer: 1, priority: 2 });
  // Its long axis crosses the edge when horizontal, but misses when rolled upright.
  world.set(fixtures[4]!, Light3D, { width: 4, height: 0.25, priority: 3 });
  world.set(fixtures[4]!, Transform3D, { x: 3, qz: Math.SQRT1_2, qw: Math.SQRT1_2 });
  const bulb = world.spawn();
  addTransform3D(world, bulb);
  world.add(bulb, Light3D, { kind: "point" });
  const admitted = (tier: "low" | "medium" | "high", layerMask = 1) => {
    app.get(Render).setQuality(tier);
    const shot = { ...view, layerMask };
    spatial.lighting = new SpatialLightingCapture(shot, undefined, 128, 64, {});
    const { scene } = spatial.prepareView(shot);
    const { lights } = spatial.lighting.report;
    expect(lights.find((l) => l.entity === bulb)?.decision).toBe("admitted");
    expect(scene.children.some((light) => light.castShadow)).toBe(false);
    return lights
      .filter((l) => l.kind === "rectArea" && l.decision === "admitted")
      .map((l) => l.entity);
  };
  spatial.beginFrame(1);
  expect(admitted("low")).toEqual([]);
  expect(spatial.selection.omittedLights).toBe(7);
  expect(spatial.selection.culledLights).toBe(1);
  expect(admitted("medium")).toEqual([fixtures[9]!, fixtures[7]!, fixtures[8]!, fixtures[0]!]);
  expect(spatial.selection.omittedLights).toBe(3);
  expect(admitted("medium", 3)).toEqual([fixtures[5]!, fixtures[9]!, fixtures[7]!, fixtures[8]!]);
  expect(admitted("high", 3)).toHaveLength(8);
  spatial.endFrame();
  world.set(fixtures[4]!, Transform3D, { qz: 0, qw: 1 });
  spatial.beginFrame(1);
  expect(admitted("high", 3)[0]).toBe(fixtures[4]);
  expect(spatial.selection.omittedLights).toBe(1);
  spatial.dispose();
});

test("rectangular light dimensions fail at synchronization with the owning entity and field", () => {
  const { world, spatial } = setup();
  const id = world.spawn();
  addTransform3D(world, id);
  world.add(id, Light3D, { kind: "rectArea" });
  for (const field of ["width", "height"] as const) {
    for (const value of [0, -1, NaN, Infinity]) {
      world.setField(id, Light3D, field, value);
      expect(() => spatial.beginFrame(1)).toThrow("entity " + id + " Light3D." + field);
    }
    world.setField(id, Light3D, field, 1);
  }
  spatial.beginFrame(1);
  spatial.dispose();
});

test("spot lights reject invalid cone angles before admission, even with shadows off", () => {
  const { world, spatial } = setup();
  const id = world.spawn();
  addTransform3D(world, id);
  world.add(id, Light3D, { kind: "spot", angle: Math.PI / 2 });
  expect(() => spatial.beginFrame(1)).toThrow(/Light3D.*angle/);
  world.set(id, Light3D, { angle: 0.2, penumbra: 2 });
  expect(() => spatial.beginFrame(1)).toThrow(/Light3D.*penumbra/);
  spatial.dispose();
});

test("the shadow projection stays finite for a subnormal spot angle", () => {
  const { world, spatial } = setup();
  const id = world.spawn();
  addTransform3D(world, id, { z: 3 });
  world.add(id, Light3D, {
    kind: "spot",
    range: 5,
    angle: 1e-42,
    occlusion: "required",
    castShadow: true,
  });
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const light = scene.children.find((node) => node instanceof SpotLight)!;
  expect(light.castShadow).toBe(true);
  expect(light.angle).toBe(Math.fround(1e-42));
  light.updateMatrixWorld();
  light.shadow.updateMatrices(light);
  expect(new Float32Array(light.shadow.matrix.elements).every(Number.isFinite)).toBe(true);
  spatial.dispose();
});

test("a narrow shadow stays centered as the spot parent rotates across both poles", () => {
  const { world, spatial } = setup();
  const parent = world.spawn();
  const lamp = world.spawn();
  addTransform3D(world, parent);
  world.relate(lamp, ChildOf, parent);
  addTransform3D(world, lamp, { z: 3 });
  world.add(lamp, Light3D, {
    kind: "spot",
    range: 6,
    angle: 0.00005,
    castShadow: true,
    occlusion: "required",
  });
  for (const rotation of [
    { qx: -0.5, qy: 0.5, qz: 0.5, qw: 0.5 },
    { qx: 0.5, qy: 0.5, qz: -0.5, qw: 0.5 },
    { qx: 0, qy: 0, qz: 0, qw: 1 },
  ]) {
    addTransform3D(world, parent, rotation);
    spatial.beginFrame(1, [view]);
    const { scene } = spatial.prepareView(view);
    const light = scene.children.find((node) => node instanceof SpotLight)!;
    expect(light.castShadow).toBe(true);
    light.updateMatrixWorld();
    light.shadow.updateMatrices(light);
    const center = new Vector3().applyMatrix4(light.shadow.matrix);
    expect(center.x).toBeCloseTo(0.5, 8);
    expect(center.y).toBeCloseTo(0.5, 8);
    spatial.endFrame();
  }
  spatial.dispose();
});

test("a collapsed spot axis is isolated until its parent or local scale recovers", () => {
  const { world, spatial, app } = setup();
  app.get(Render).setQuality("high");
  const parent = world.spawn();
  const spot = world.spawn();
  const point = world.spawn();
  addTransform3D(world, parent);
  world.relate(spot, ChildOf, parent);
  addTransform3D(world, spot);
  addTransform3D(world, point, { scaleZ: 0 });
  for (const entity of [spot, point])
    world.add(entity, Light3D, {
      kind: entity === spot ? "spot" : "point",
      range: 8,
      castShadow: true,
      occlusion: "required",
    });
  const render = (local: number, inherited: number) => {
    addTransform3D(world, parent, { scaleZ: inherited });
    addTransform3D(world, spot, { scaleZ: local });
    spatial.beginFrame(1);
    spatial.lighting = new SpatialLightingCapture(view, undefined, 128, 64, {});
    const { scene } = spatial.prepareView(view);
    const valid = local * inherited !== 0;
    const lamp = scene.children.find((item) => item instanceof SpotLight)!;
    expect(lamp.visible && lamp.castShadow).toBe(valid);
    expect(
      scene.children.some((item) => item instanceof PointLight && item.visible && item.castShadow),
    ).toBe(true);
    const row = spatial.lighting.report.lights.find((item) => item.entity === spot)!;
    expect([row.decision, row.shadow]).toEqual(
      valid ? ["admitted", "mapped"] : ["invalid-direction", undefined],
    );
    spatial.endFrame();
  };
  for (const scale of [1, -1, 0, 1]) render(scale, 1);
  for (const scale of [2, 0, -2]) render(1, scale);
  spatial.dispose();
});

test("static casters stay in their own batch when a moving actor enters and leaves", () => {
  const { world, spatial, app } = setup();
  app.get(Render).setQuality("high");
  const lamp = world.spawn();
  addTransform3D(world, lamp, { z: 3 });
  world.add(lamp, Light3D, { kind: "spot", castShadow: true, range: 6 });
  const box = (x: number) => {
    const id = world.spawn();
    addTransform3D(world, id, { x });
    world.add(id, Primitive3D, { castShadow: true });
    return id;
  };
  for (const x of [-1, 1]) world.addTag(box(x), StaticTransform3D);
  const draw = () => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    return scene.children.filter((item) => item.visible && item instanceof Mesh && item.castShadow);
  };
  const walls = draw()[0]!;
  expect(walls).toBeInstanceOf(InstancedMesh);
  const actor = box(0);
  expect(draw()).toHaveLength(2);
  expect(walls).toMatchObject({ count: 2, visible: true });
  const sizes = () =>
    draw()
      .map((root) => (root instanceof InstancedMesh ? root.count : 1))
      .sort();
  app.get(Render).setQuality("low");
  expect(sizes()).toEqual([3]);
  world.setField(lamp, Light3D, "kind", "point");
  expect(sizes()).toEqual([3]);
  world.setField(lamp, Light3D, "occlusion", "required");
  expect(sizes()).toEqual([1, 2]);
  world.setField(lamp, Light3D, "occlusion", "optional");
  app.get(Render).setQuality("medium");
  expect(sizes()).toEqual([3]);
  world.setField(lamp, Light3D, "kind", "spot");
  expect(sizes()).toEqual([1, 2]);
  world.setField(lamp, Light3D, "intensity", 0);
  expect(sizes()).toEqual([3]);
  world.setField(lamp, Light3D, "intensity", 1);
  expect(draw()).toHaveLength(2);
  world.destroyImmediate(actor);
  expect(sizes()).toEqual([2]);
  spatial.dispose();
});

test("retiring the final spatial view releases the previous frame's lighting and reopens cleanly", () => {
  const { world, spatial } = setup();
  const lamp = world.spawn();
  addTransform3D(world, lamp, { z: 1 });
  world.add(lamp, Light3D, { kind: "point", range: 2 });
  spatial.beginFrame(1, [view]);
  spatial.lighting = new SpatialLightingCapture(view, undefined, 128, 64, {});
  const { scene } = spatial.prepareView(view);
  expect(lightingView(scene)?.diagnostic?.report.lights).toHaveLength(1);
  spatial.lighting = undefined;
  spatial.endFrame();
  spatial.beginFrame(1, []);
  spatial.endFrame();
  expect(!!lightingView(scene)).toBe(false);
  expect(scene.children.some((root) => root instanceof PointLight)).toBe(false);
  spatial.beginFrame(1, [view]);
  spatial.prepareView(view);
  expect(lightingView(scene)?.admitted?.map((light) => light.userData.entity)).toEqual([lamp]);
  expect(lightingView(scene)?.diagnostic).toBeUndefined();
  spatial.dispose();
});

test("pausing every camera keeps live drawables warm until removal or device loss", () => {
  const { world, spatial, device } = setup();
  const box = (x: number) => {
    const entity = world.spawn();
    addTransform3D(world, entity, { x });
    world.add(entity, Primitive3D);
    world.add(entity, Surface3D, { kind: "physical", clearcoat: 0.5 });
    return entity;
  };
  const draw = () => {
    spatial.beginFrame(1, [view]);
    const { scene } = spatial.prepareView(view);
    spatial.endFrame();
    return scene.children.find(
      (node) => node.visible && node instanceof InstancedMesh,
    ) as InstancedMesh;
  };
  const idle = () => {
    spatial.beginFrame(1, [], "current", [{ view, state: "paused" }]);
    spatial.endFrame();
  };
  const left = box(-1);
  const right = box(1);
  const batch = draw();
  const material = batch.material as MeshStandardMaterial;
  let released = 0;
  material.addEventListener("dispose", () => released++);
  for (let frame = 0; frame < 6; frame++) idle();
  expect(released).toBe(0);
  const resumed = draw();
  expect(resumed).toBe(batch);
  expect(resumed.material).toBe(material);
  world.remove(left, Primitive3D);
  world.destroyImmediate(right);
  const replacement = box(1);
  expect(entitySlot(replacement)).toBe(entitySlot(right));
  idle();
  expect(released).toBe(1);
  expect(batch.parent).toBeNull();
  world.add(left, Primitive3D);
  const next = draw();
  expect(next).not.toBe(batch);
  idle();
  device.lose();
  expect(next.parent).toBeNull();
  const restored = draw();
  expect(restored).not.toBe(next);
  spatial.beginFrame(1, []);
  spatial.endFrame();
  expect(restored.parent).toBeNull();
  spatial.dispose();
  expect(released).toBe(1);
});

test("paused meshes do not keep a retired particle batch alive", () => {
  const { app, world, spatial } = setup();
  const panel = world.spawn();
  addTransform3D(world, panel);
  world.add(panel, Primitive3D, { kind: "plane" });
  const rows = {
    count: 2,
    worldPosition: () => ({ x: 0, y: 0, z: 0 }),
    value: () => 0,
  };
  const stop = bindParticles3D(app, rows, [{ kind: "billboard" }]);
  spatial.beginFrame(1, [view]);
  const { scene } = spatial.prepareView(view);
  const batch = scene.children.find((item) => item instanceof InstancedMesh)!;
  expect(batch.parent).toBe(scene);
  spatial.endFrame();
  stop();
  spatial.beginFrame(1, [], "current", [{ view, state: "paused" }]);
  spatial.endFrame();
  expect(batch.parent).toBeNull();
  expect(spatial.measure().particleOutputs.layers).toHaveLength(0);
  spatial.dispose();
});

test("losing the device during a draw retires both visible and hidden light roots", () => {
  const { world, spatial, device } = setup();
  const ids = [0, 1, 0].map((layer) => {
    const id = world.spawn();
    addTransform3D(world, id);
    world.add(id, Light3D, { kind: "point", layer });
    return id;
  });
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView({ ...view, layerMask: 1 });
  const lamps = () => scene.children.filter((light) => light instanceof PointLight);
  const previous = lamps();
  expect(previous).toHaveLength(3);
  spatial.useVisibleRoots();
  expect(lamps().map((light) => light.userData.entity)).toEqual([ids[0], ids[2]]);
  device.lose();
  spatial.restoreRoots();
  expect(lamps()).toHaveLength(0);
  for (const light of previous) expect(light.parent).toBeNull();
  spatial.beginFrame(2);
  spatial.prepareView({ ...view, layerMask: 3 });
  expect(lamps().map((light) => light.userData.entity)).toEqual(ids);
  spatial.dispose();
});

test("bounded lights outside the frustum cannot evict foreground lights, even from behind", () => {
  const { world, app, spatial } = setup("simulation", 32);
  app.get(Render).setQuality("low");
  const foreground = [];
  for (let i = 0; i < 24; i++) {
    const id = world.spawn();
    addTransform3D(world, id, { x: (i % 4) - 1.5, z: i < 4 ? 0 : 7 });
    world.add(id, Light3D, { kind: "point", range: 1, intensity: i < 4 ? 1 : 1000 });
    if (i < 4) foreground.push(id);
  }
  spatial.beginFrame(1);
  const visible = (v: typeof view) =>
    spatial
      .prepareView(v)
      .scene.children.filter((light) => light instanceof PointLight && light.visible)
      .map((light) => light.userData.entity);
  expect(visible(view)).toEqual(foreground);
  expect(spatial.selection).toMatchObject({ culledLights: 20, omittedLights: 0 });
  expect(visible({ ...view, pose: { ...view.pose, m00: -1, m22: -1 } })).toHaveLength(4);
  expect(spatial.selection).toMatchObject({ culledLights: 4, omittedLights: 16 });
  expect(visible(view)).toEqual(foreground);
  spatial.dispose();
});

for (const projection of [
  { kind: "orthographic", height: 2 },
  { kind: "perspective", fovY: 2 * Math.atan(0.25) },
] as const) {
  test(projection.kind + " reserves the last shadow slot for a light that reaches the view", () => {
    const { world, app, spatial } = setup();
    app.get(Render).setQuality("low");
    const camera = world.spawn();
    world.add(camera, Environment3D, { localLights: "clustered" });
    const shot = view3D({ ...view, camera, projection: { ...projection, near: 0.1, far: 10 } });
    const center = world.spawn();
    const edge = world.spawn();
    for (const id of [center, edge]) {
      addTransform3D(world, id, { z: 3 });
      world.add(id, Light3D, {
        kind: "point",
        angle: 0.1,
        range: 4,
        priority: id === edge ? 10 : 0,
        castShadow: true,
        occlusion: "required",
      });
    }
    const check = (kind: "spot" | "point", x: number, y: number, visible: boolean) => {
      world.set(edge, Transform3D, { x, y, z: 3 });
      world.set(edge, Light3D, { kind, range: kind === "spot" ? 4 : 1 });
      spatial.beginFrame(1, [shot]);
      spatial.lighting = new SpatialLightingCapture(shot, undefined, 128, 64, {});
      const { scene } = spatial.prepareView(shot);
      const winner = visible ? edge : center;
      const { lights } = spatial.lighting.report;
      expect(lights.find((l) => l.entity === winner)).toMatchObject({
        decision: "admitted",
        shadow: "mapped",
      });
      expect(lights.find((l) => l.entity !== winner)?.decision).toBe(
        visible ? "occlusion" : "frustum",
      );
      expect(
        scene.children
          .filter(
            (l) => l.visible && l.castShadow && (l instanceof PointLight || l instanceof SpotLight),
          )
          .map((l) => l.userData.entity),
      ).toEqual([winner]);
      spatial.endFrame();
    };
    // The spot's enclosing sphere overlaps the view even when the cone cannot reach it.
    check("spot", 3.5, 0, false);
    check("spot", 2.1, 0, true);
    // Each side plane alone passes both spheres. Only the second reaches the corner.
    const x = projection.kind === "orthographic" ? 2 : 1;
    check("point", x + 0.85, x / 2 + 0.85, false);
    check("point", x + 0.6, x / 2 + 0.6, true);
    spatial.dispose();
  });
}

test("local light ranges use the influence bounds before ranking for each camera", () => {
  const { visuals, spatial, app } = setup("presentation", 16);
  app.get(Render).setQuality("low");
  const lamp = (z: number, near: number, far: number, range = 1) => {
    const id = visuals.spawn();
    addTransform3D(visuals, id, { z });
    visuals.add(id, Light3D, { kind: "point", range });
    visuals.add(id, VisibilityRange3D, { near, far });
    return id;
  };
  const distant = lamp(-2, 0, 5);
  const close = lamp(3, 4, 0);
  const farEdge = lamp(-1, 0, 5);
  const nearEdge = lamp(2, 4, 0);
  const infinite = lamp(-2, 0, 1, 0);
  const unrestricted = lamp(0, 0, 0);
  spatial.beginFrame(1);
  const visible = (z: number) =>
    spatial
      .prepareView({ ...view, pose: { ...view.pose, m23: z } })
      .scene.children.filter((light) => light instanceof PointLight && light.visible)
      .map((light) => light.userData.entity);
  expect(visible(5)).toEqual([farEdge, nearEdge, infinite, unrestricted]);
  expect(spatial.selection).toMatchObject({ culledLights: 2, omittedLights: 0 });
  expect(visible(4)).toEqual([distant, farEdge, infinite, unrestricted]);
  expect(visible(6)).toEqual([close, nearEdge, infinite, unrestricted]);
  spatial.dispose();
});

test("spot bounds follow the cone, keeping a light outside the camera that shines into view", () => {
  const { world, spatial } = setup();
  const cone = (qy: number, range: number, angle: number) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: 6, qy, qw: 1 - qy });
    world.add(id, Light3D, { kind: "spot", range, angle });
    return id;
  };
  cone(1, 4, 0.3);
  const narrow = cone(0, 4, 0.3);
  const wide = cone(0, 4, 1.3);
  const infinite = cone(1, 0, 0.3);
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  expect(
    scene.children
      .filter((light) => light instanceof SpotLight && light.visible)
      .map((light) => light.userData.entity),
  ).toEqual([narrow, wide, infinite]);
  spatial.dispose();
});

test("bounded local shadows follow priority, screen coverage and each view's quality budget", () => {
  const { world, spatial, app, device } = setup("simulation", 16);
  const lamp = (kind: "spot" | "point", priority: number, range: number, z = 3) => {
    const id = world.spawn();
    addTransform3D(world, id, { z });
    world.add(id, Light3D, {
      kind,
      castShadow: true,
      priority,
      range,
      angle: 0.3,
      shadowBias: -0.001,
      shadowNormalBias: 0.02,
    });
    return id;
  };
  lamp("spot", 50, 1, 8);
  lamp("spot", 30, 0);
  const point = lamp("point", 20, 6);
  const priority = lamp("spot", 10, 2);
  const small = lamp("spot", 0, 1);
  const large = lamp("spot", 0, 4);
  lamp("spot", -1, 8);
  spatial.beginFrame(1);
  const sample = (tier: "low" | "medium" | "high", v = view) => {
    app.get(Render).setQuality(tier);
    const { scene } = spatial.prepareView(v);
    const lights = scene.children.filter(
      (child) => child instanceof PointLight || child instanceof SpotLight,
    );
    expect(lights.some((light) => !light.visible && light.castShadow)).toBe(false);
    const casters = lights.filter((light) => light.castShadow);
    expect(device.renderer.shadowMap.enabled).toBe(casters.length > 0);
    return {
      lights: lights.filter((light) => light.visible).length,
      casters: casters.map((light) => [light.userData.entity, light.shadow.mapSize.x]),
    };
  };
  const medium = {
    lights: 6,
    casters: [
      [priority, 512],
      [large, 512],
    ],
  };
  expect(sample("medium")).toEqual(medium);
  expect(sample("low")).toEqual({ lights: 4, casters: [] });
  expect(sample("high")).toEqual({
    lights: 6,
    casters: [
      [point, 512],
      [priority, 1024],
      [small, 1024],
      [large, 1024],
    ],
  });
  expect(sample("high", { ...view, layerMask: 0 })).toEqual({ lights: 0, casters: [] });
  expect(sample("medium")).toEqual(medium);
  const camera = world.spawn();
  world.add(camera, Environment3D, { shadows: false });
  expect(sample("medium", { ...view, camera })).toEqual({ lights: 6, casters: [] });
  device.lose();
  spatial.beginFrame(1);
  expect(sample("medium")).toEqual(medium);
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

test("terrain paint modulates linear albedo without coloring a shared surface", () => {
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [0, 0, 0, 0] };
  const { visuals, spatial, map } = setup("presentation", 8, {
    ridge: { ...field, colors: [0x804020, 0xff0000, 0x00ff00, 0x0000ff] },
    plain: field,
  });
  const add = (source?: string) => {
    const id = visuals.spawn();
    addTransform3D(visuals, id);
    if (source) visuals.add(id, Terrain3D, { source });
    else visuals.add(id, Primitive3D);
    visuals.add(id, Surface3D, { kind: "basic", color: 0x80c0ff, texture: 2 });
    return id;
  };
  const ridge = add("ridge");
  const plain = add("plain");
  const box = add();
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(view);
  const mesh = (id: EntityId) => scene.children.find((o) => o.userData.entity === id) as Mesh;
  const painted = mesh(ridge);
  expect(painted.material).toMatchObject({ vertexColors: true, map, color: new Color(0x80c0ff) });
  const colors = painted.geometry.getAttribute("color");
  expect(colors.getX(0)).toBeCloseTo(0.21586, 5);
  expect(colors.getY(0)).toBeCloseTo(0.05127, 5);
  expect(colors.getZ(0)).toBeCloseTo(0.01444, 5);
  expect(colors.getY(2)).toBe(1);
  for (const id of [plain, box]) {
    expect(mesh(id).material).toMatchObject({
      vertexColors: false,
      map,
      color: new Color(0x80c0ff),
    });
    expect(mesh(id).geometry.hasAttribute("color")).toBe(false);
  }
  spatial.dispose();
  map.dispose();
});

test("replacing, undoing and deleting terrain retires just that source's tiles", () => {
  const flat = { width: 2, depth: 1, columns: 2, rows: 1, heights: [0, 0, 0, 0, 0, 0] };
  const { app, visuals, spatial } = setup("presentation", 8, { ridge: flat, plain: flat });
  const add = (source: string, x: number) => {
    const id = visuals.spawn();
    addTransform3D(visuals, id);
    visuals.add(id, Terrain3D, { source, x, endX: x + 1 });
    return id;
  };
  const left = add("ridge", 0);
  const right = add("ridge", 1);
  const other = add("plain", 0);
  const draw = () => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    return (id: EntityId) => scene.children.find((o) => o.userData.entity === id) as Mesh;
  };
  const retired: number[] = [];
  const watch = ({ geometry }: Mesh) => {
    geometry.addEventListener("dispose", () => retired.push(geometry.id));
    return geometry;
  };
  const initial = draw();
  const plain = watch(initial(other));
  const original = watch(initial(left));
  expect(draw()(left).geometry).toBe(original);
  replaceTerrainSource(app, "ridge", { ...flat, density: [0, 0, 1, 0.5, 0, 0] });
  expect(draw()(left).geometry).toBe(original);
  replaceTerrainSource(app, "ridge", {
    ...flat,
    heights: [0, 0, 0.5, 0, 0, 0],
    colors: [0, 0, 0xff0000, 0, 0, 0],
  });
  const raised = draw();
  const painted = watch(raised(right));
  expect(retired).toEqual([original.id]);
  expect(raised(left).geometry.getAttribute("position").getY(2)).toBe(0.5);
  expect(painted.getAttribute("position").getY(0)).toBe(0.5);
  expect(painted.getAttribute("color").getX(0)).toBe(1);
  expect(raised(right).material).toMatchObject({ vertexColors: true });
  expect(raised(other).material).toMatchObject({ vertexColors: false });
  expect(draw()(right).geometry).toBe(painted);
  replaceTerrainSource(app, "ridge", flat);
  const restored = draw();
  expect(retired).toEqual([original.id, painted.id]);
  const a = watch(restored(left));
  const b = watch(restored(right));
  expect(b.getAttribute("position").getY(0)).toBe(0);
  expect(b.hasAttribute("color")).toBe(false);
  expect(restored(right).material).toMatchObject({ vertexColors: false });
  replaceTerrainSource(app, "ridge", undefined);
  expect(draw).toThrow("unknown Terrain3D.source ridge");
  expect(retired).toEqual([original.id, painted.id, a.id, b.id]);
  replaceTerrainSource(app, "ridge", flat);
  expect(draw()(other).geometry).toBe(plain);
  spatial.dispose();
  expect(retired.filter((id) => id === plain.id)).toHaveLength(1);
});

function editableTerrain(backend: SpatialDevice["backend"], columns = 8) {
  const field = {
    width: columns,
    depth: 8,
    columns,
    rows: 8,
    heights: new Float32Array((columns + 1) * 9),
  };
  const { app, visuals, spatial, device } = setup(
    "presentation",
    8,
    { ridge: field },
    undefined,
    backend,
  );
  const addTile = (x: number) => {
    const id = visuals.spawn();
    addTransform3D(visuals, id);
    visuals.add(id, Terrain3D, { source: "ridge", x, endX: x + 8, morphBand: 0.5 });
    visuals.add(id, VisibilityRange3D, { minimumDistance: 10, tolerance: 2 });
    return id;
  };
  const distantView: typeof view = {
    ...view,
    pose: { ...view.pose, m23: 64 },
    projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 200 },
  };
  return { app, spatial, device, field, addTile, distantView };
}

test.each(["webgl2", "webgpu"] as const)(
  "%s terrain edits reuse unchanged tiles and topology, including the first paint and undo",
  (backend) => {
    const { app, spatial, field: flat, addTile } = editableTerrain(backend, 16);
    const left = addTile(0);
    const right = addTile(8);
    const draw = (field: Heightfield3D) => {
      replaceTerrainSource(app, "ridge", field);
      spatial.beginFrame(1);
      const { scene } = spatial.prepareView(view);
      return (id: EntityId) => scene.children.find((o) => o.userData.entity === id) as Mesh;
    };
    const start = draw(flat);
    const original = start(left).geometry;
    const neighbor = start(right).geometry;
    const raised = editHeightfield(flat, "heights", (set) => set(40, 1));
    const next = draw(raised);
    const hill = next(left).geometry;
    expect(next(right).geometry).toBe(neighbor);
    expect(hill.index!.array).toBe(original.index!.array);
    expect(hill.getAttribute("position").getY(40)).toBe(1);
    expect(original.getAttribute("position").getY(40)).toBe(0);
    const paint = editHeightfield(raised, "colors", (set) => set(40, 0xff0000));
    const first = draw(paint);
    const painted = first(left).geometry;
    expect(first(right).geometry).toBe(neighbor);
    expect(first(right).material).toMatchObject({ vertexColors: false });
    expect(painted.getAttribute("color").getY(40)).toBe(0);
    const more = editHeightfield(paint, "colors", (set) => set(40, 0x00ff00));
    const second = draw(more);
    expect(second(left).geometry).toBe(painted);
    expect(painted.getAttribute("color").getY(40)).toBe(1);
    expect(painted.getAttribute("color").getX(40)).toBe(0);
    const undo = draw(flat);
    expect(undo(right).geometry).toBe(neighbor);
    expect(undo(left).geometry.index!.array).toBe(original.index!.array);
    expect(undo(left).geometry.hasAttribute("color")).toBe(false);
    expect(undo(left).geometry.getAttribute("position").getY(40)).toBe(0);
    // A stamp one sample inside the left tile changes only the right tile's edge normal.
    const seam = draw(editHeightfield(flat, "heights", (set) => set(7 * 9 + 4, 2)));
    const rightEdge = seam(right).geometry;
    const leftNormal = seam(left).geometry.getAttribute("normal");
    expect(rightEdge.getAttribute("position").getY(4)).toBe(0);
    expect(rightEdge.getAttribute("normal").getX(4)).toBeCloseTo(Math.SQRT1_2);
    expect(rightEdge.getAttribute("normal").getX(4)).toBe(leftNormal.getX(8 * 9 + 4));
    expect(neighbor.getAttribute("normal").getX(4)).toBe(0);
    const larger = draw({ ...flat, width: 32 });
    expect(larger(right).geometry).not.toBe(rightEdge);
    expect(larger(left).geometry.getAttribute("position").getX(0)).toBe(-16);
    spatial.dispose();
  },
);

test.each(["webgl2", "webgpu"] as const)(
  "%s terrain retains fresh paint through distant views, a height edit and undo",
  (backend) => {
    const { app, spatial, field, addTile, distantView } = editableTerrain(backend);
    addTile(0);
    const draw = (next: Heightfield3D) => {
      replaceTerrainSource(app, "ridge", next);
      spatial.beginFrame(1);
      return spatial.prepareView(view).scene.children.find((o) => o instanceof Mesh)!.geometry;
    };
    const farCorner = () => {
      const { scene } = spatial.prepareView(distantView);
      const { geometry } = scene.children.find((o) => o instanceof Mesh)!;
      const index = geometry.index!;
      expect(Math.min(index.count, geometry.drawRange.count)).toBeLessThan(8 * 8 * 6);
      const corner = index.getX(geometry.drawRange.start);
      return new Color().fromBufferAttribute(geometry.getAttribute("color"), corner).getHex();
    };
    const first = editHeightfield(field, "colors", (set) => set(0, 0x804020));
    const painted = draw(first);
    expect(farCorner()).toBe(0x804020);
    const next = editHeightfield(first, "colors", (set) => set(0, 0x20cc60));
    expect(draw(next)).toBe(painted);
    const last = editHeightfield(next, "colors", (set) => set(8, 0x8080ff));
    expect(draw(last)).toBe(painted);
    expect(farCorner()).toBe(0x20cc60);
    const hill = draw(editHeightfield(last, "heights", (set) => set(40, 1)));
    expect(hill.getAttribute("position").getY(40)).toBe(1);
    expect(hill.index!.array).toBe(painted.index!.array);
    expect(farCorner()).toBe(0x20cc60);
    draw(first);
    expect(farCorner()).toBe(0x804020);
    spatial.dispose();
  },
);

test.each(["webgl2", "webgpu"] as const)(
  "%s held terrain picks retain all levels until the last displayed view releases them",
  (backend) => {
    const { app, spatial, device, field, addTile, distantView } = editableTerrain(backend);
    addTile(0);
    const picker = new SpatialPicker(app, device as unknown as SpatialDevice, () => true);
    const stage = (lens: typeof view, target?: number) => {
      const { scene, camera } = spatial.prepareView(lens);
      picker.stage(lens, scene, camera, 128, 64, target);
      return scene.children.find((o) => o instanceof Mesh)!.geometry;
    };
    spatial.beginFrame(1);
    const near = stage(view);
    const far = stage(distantView, 7);
    expect(far.id).not.toBe(near.id);
    picker.commit();
    const releases: number[] = [];
    for (const geometry of [near, far]) {
      geometry.addEventListener("dispose", () => releases.push(geometry.id));
    }
    replaceTerrainSource(
      app,
      "ridge",
      editHeightfield(field, "heights", (set) => set(40, 1)),
    );
    spatial.beginFrame(1);
    expect(stage(view).getAttribute("position").getY(40)).toBe(1);
    picker.commit();
    expect(near.getAttribute("position").getY(40)).toBe(0);
    expect(releases).toHaveLength(0);
    picker.invalidateTarget(7);
    expect(releases).toEqual(expect.arrayContaining([near.id, far.id]));
    picker.dispose();
    spatial.dispose();
    expect(releases).toHaveLength(2);
  },
);

test("each camera chooses a continuous terrain surface without moving the tile edges", () => {
  const rows = 16;
  const heights = new Float32Array(17 * 17);
  heights[8 * (rows + 1) + 8] = 1;
  const { visuals, spatial } = setup("presentation", 8, {
    ridge: { width: 16, depth: 16, rows, columns: 16, heights },
  });
  const id = visuals.spawn();
  addTransform3D(visuals, id);
  visuals.add(id, Terrain3D, { source: "ridge", morphBand: 0.5 });
  visuals.add(id, VisibilityRange3D, { tolerance: 2, minimumDistance: 10, far: 110 });
  spatial.beginFrame(1);
  function sample(distance: number, fovY = Math.PI / 2) {
    const { scene } = spatial.prepareView({
      ...view,
      pose: { ...view.pose, m23: 8 + distance },
      projection: { kind: "perspective", fovY, near: 0.1, far: 200 },
    });
    const mesh = scene.children.find(
      (item): item is Mesh => item instanceof Mesh && item.userData.entity === id,
    )!;
    const position = new Vector3();
    let peak = 0;
    for (let i = 0; i < mesh.geometry.getAttribute("position").count; i++) {
      mesh.getVertexPosition(i, position);
      peak = Math.max(peak, position.y);
      if (Math.max(Math.abs(position.x), Math.abs(position.z)) === 8 && position.y !== 0)
        throw new Error("Displaced tile boundary");
    }
    return { peak, visible: mesh.visible, triangles: mesh.geometry.index!.count / 3 };
  }
  const near = sample(4),
    transition = sample(14),
    far = sample(60);
  expect(near).toEqual({ peak: 1, visible: true, triangles: 512 });
  expect(transition.peak).toBeGreaterThan(0);
  expect(transition.peak).toBeLessThan(1);
  expect(far.peak).toBe(0);
  expect(far.triangles).toBeLessThan(near.triangles);
  expect(sample(60, 0.15)).toEqual(near);
  expect(sample(60)).toEqual(far);
  expect(sample(111).visible).toBe(false);
  spatial.dispose();
});

test("orthographic windows propagate through aligned openings and revisit a room on an alternate path", () => {
  const { visuals: w, spatial, map } = setup("presentation", 128);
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
  const hidden = (sample = view) => {
    spatial.beginFrame(1);
    spatial.prepareView(sample);
    return spatial.selection.hiddenInteriors;
  };
  expect(hidden()).toBe(1);
  outside(0.25);
  expect(hidden()).toBe(0);
  // The far room connects back to the near one. A second path must survive the cycle.
  w.add(w.spawn(), Opening3D, { from: second, to: first, face: "front", width: 0.1, u: 0.25 });
  expect(hidden()).toBe(0);
  expect(hidden({ ...view, pose: { ...view.pose, m23: 2.04 } })).toBe(0);
  expect(hidden({ ...view, pose: { ...view.pose, m23: 1.5 } })).toBe(0);
  expect(hidden({ ...view, pose: { ...view.pose, m23: -1.5, m00: -1, m22: -1 } })).toBe(0);
  const perspective = {
    ...view,
    projection: { kind: "perspective" as const, near: 0.1, far: 10, fovY: Math.PI / 2 },
  };
  expect(hidden(perspective)).toBe(1);
  expect(spatial.selection.portalOverflows).toBe(0);
  // Overlapping, non-nested paths consume the traversal budget. Keep the far room too.
  for (let i = 0; i < 68; i++) outside(-0.4 + i / 1000);
  expect(hidden(perspective)).toBe(0);
  expect(spatial.selection.portalOverflows).toBe(1);
  expect(hidden({ ...view, pose: { ...view.pose, m23: 1.5 } })).toBe(0);
  expect(spatial.selection.portalOverflows).toBe(0);
  spatial.dispose();
  map.dispose();
});

test("a roof around the camera can cast without masking the room", () => {
  const { visuals: w, app, spatial, map } = setup("presentation");
  app.get(Render).setQuality("low");
  const sun = w.spawn();
  addTransform3D(w, sun);
  w.add(sun, Light3D, { kind: "directional", castShadow: true, lowShadow: true });
  const roof = w.spawn();
  addTransform3D(w, roof, { z: 5 });
  w.add(roof, Primitive3D, { castShadow: true });
  w.add(roof, VisibilityRange3D, { shadowOnly: true, shadowFar: 2 });
  const selection = () => {
    spatial.beginFrame(1);
    const { scene, camera } = spatial.prepareView(view);
    return scene.children
      .filter((node): node is Mesh => node instanceof Mesh && node.visible)
      .map((mesh) => [mesh.layers.test(camera.layers), mesh.castShadow]);
  };
  expect(selection()).toEqual([[false, true]]);
  w.setField(roof, VisibilityRange3D, "shadowOnly", false);
  expect(selection()).toEqual([[true, true]]);
  w.setField(roof, VisibilityRange3D, "shadowOnly", true);
  w.setField(roof, Primitive3D, "castShadow", false);
  expect(selection()).toEqual([]);
  w.setField(roof, Primitive3D, "castShadow", true);
  addTransform3D(w, roof, { z: 0 });
  expect(selection()).toEqual([]);
  w.setField(roof, VisibilityRange3D, "transition", -0.1);
  expect(selection).toThrow(/invalid VisibilityRange3D/);
  spatial.dispose();
  map.dispose();
});

test("ranged billboards face each camera while participating in shadow selection", () => {
  const { visuals: w, spatial, assets, map } = setup("presentation");
  const sun = w.spawn();
  addTransform3D(w, sun);
  w.add(sun, Light3D, { kind: "directional", castShadow: true, lowShadow: true });
  const board = w.spawn();
  addTransform3D(w, board);
  w.add(board, Billboard3D, {
    texture: targetTexture(assets, "glass"),
    width: 3,
    height: 2,
    castShadow: true,
  });
  w.add(board, VisibilityRange3D, { shadowOnly: true });
  const show = (x: number, z: number) => {
    const pose = { ...view.pose, m00: z, m02: x, m20: -x, m22: z, m03: 5 * x, m23: 5 * z };
    const { scene, camera } = spatial.prepareView({ ...view, pose });
    const mesh = scene.children.find((node) => node.visible && node instanceof Mesh)!;
    return [mesh.layers.test(camera.layers), mesh.castShadow, mesh.matrixWorld.elements[8]];
  };
  spatial.beginFrame(1);
  expect(show(0, 1)).toEqual([false, true, 0]);
  expect(show(1, 0)).toEqual([false, true, 1]);
  w.setField(board, VisibilityRange3D, "shadowOnly", false);
  spatial.beginFrame(1);
  expect(show(0, 1)).toEqual([true, true, 0]);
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

test("offscreen chunks keep current target reads in first-member order", () => {
  const { visuals: w, spatial, assets, device, map } = setup("presentation");
  const first = w.spawn();
  const middle = w.spawn();
  const last = w.spawn();
  const targets = [first, middle, last].map((id) => {
    const texture = targetTexture(assets, "surface-" + id);
    addTransform3D(w, id, { x: 15 });
    w.add(id, Primitive3D);
    w.add(id, Surface3D, { texture });
    w.add(id, VisibilityRange3D, { chunk: id === middle ? middle : last });
    return texture;
  });
  const reads = () => {
    spatial.beginFrame(1);
    const handles = [...spatial.reads(view)];
    spatial.prepareView(view);
    expect(spatial.selection.rejectedChunks).toBe(2);
    return handles;
  };
  expect(reads()).toEqual([targets[0]!, targets[2]!, targets[1]!]);
  w.setField(first, Primitive3D, "visible", false);
  expect(reads()).toEqual([targets[1]!, targets[2]!]);
  w.remove(last, Surface3D);
  expect(reads()).toEqual([targets[1]!]);
  device.lose();
  w.setField(first, Primitive3D, "visible", true);
  expect(reads()).toEqual([targets[0]!, targets[1]!]);
  spatial.dispose();
  map.dispose();
});

test("a shadowed view rejects a chunk only beyond the reach of every caster", () => {
  const { visuals: w, app, spatial, map } = setup("presentation");
  app.get(Render).setQuality("low");
  const sun = w.spawn();
  addTransform3D(w, sun);
  w.add(sun, Light3D, { kind: "directional", castShadow: true, lowShadow: true });
  const caster = w.spawn();
  addTransform3D(w, caster, { x: 6.5, z: 5 });
  w.add(caster, Primitive3D, { castShadow: true });
  w.add(caster, VisibilityRange3D, { shadowFar: 6 });
  const wall = w.spawn();
  addTransform3D(w, wall, { x: 8, z: 5 });
  w.add(wall, Primitive3D);
  w.add(wall, VisibilityRange3D, { chunk: caster });
  const draw = () => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    expect(spatial.selection.testedChunks).toBe(1);
    return scene.children.filter((node) => node instanceof Mesh && node.visible);
  };

  expect(draw()).toHaveLength(0);
  expect(spatial.selection.rejectedChunks).toBe(1);
  w.setField(caster, VisibilityRange3D, "shadowFar", 6.5);
  expect(draw().map((node) => node.userData.entity)).toEqual([caster]);
  w.setField(caster, VisibilityRange3D, "shadowFar", 6);
  w.setField(wall, Primitive3D, "castShadow", true);
  expect(draw().map((node) => node.userData.entity)).toEqual([wall]);
  w.remove(wall, Primitive3D);
  expect(draw()).toHaveLength(0);
  expect(spatial.selection.rejectedChunks).toBe(1);
  w.setField(caster, Primitive3D, "castShadow", false);
  addTransform3D(w, caster, { x: 0, z: 0 });
  w.setField(caster, VisibilityRange3D, "far", 4.5);
  expect(draw().map((node) => node.userData.entity)).toEqual([caster]);
  w.setField(caster, VisibilityRange3D, "far", 4.25);
  expect(draw()).toHaveLength(0);
  expect(spatial.selection.rejectedChunks).toBe(1);
  spatial.dispose();
  map.dispose();
});

test("a view retains independent group fades through reordering, focus loss and recovery", () => {
  const { world, spatial, device } = setup();
  const camera = world.spawn();
  const ref = { world: "game" as const, entity: camera, seat: 0 };
  const target = world.spawn();
  addTransform3D(world, target);
  const masks = [3, 1 << 30, 0x80000000];
  const parts = masks.map((group) => {
    const part = world.spawn();
    addTransform3D(world, part, { z: 1 });
    world.add(part, Primitive3D);
    world.add(part, Cutaway3D, { group });
    return part;
  });
  const roof = {
    groups: 3,
    at: { world: "game" as const, entity: target },
    radiusPixels: 28,
    fadeSeconds: 1,
  };
  const leaves = { groups: 1 << 30, at: { x: 0, y: 0, z: 0 }, radiusPixels: 16, fadeSeconds: 0.5 };
  const front = { ...leaves, groups: 0x80000000, radiusPixels: 8, fadeSeconds: 0 };
  const draw = (seconds = 0) => {
    spatial.cutaways.advance(seconds);
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView({ ...view, camera });
    return parts.map((part) => {
      const mesh = scene.children.find((node) => node.userData.entity === part) as Mesh;
      const sample = cutSample.get(mesh.material as MeshStandardMaterial);
      return sample && [sample.circle.w, sample.edge.y];
    });
  };
  spatial.cutaways.set(ref, roof, leaves, front);
  expect(draw(0.25)).toEqual([
    [28, 0.25],
    [16, 0.5],
    [8, 1],
  ]);
  spatial.cutaways.set(ref, front, roof, leaves);
  expect(draw(0.125)).toEqual([
    [28, 0.375],
    [16, 0.75],
    [8, 1],
  ]);
  expect(() => spatial.cutaways.set(ref, roof, { ...leaves, groups: 2 })).toThrow(
    /cutaway .*overlap/,
  );
  addTransform3D(world, target, { z: 8 });
  expect(draw(0.125)).toEqual([undefined, [16, 1], [8, 1]]);
  addTransform3D(world, target, { z: 0 });
  expect(draw(0.125)).toEqual([
    [28, 0.125],
    [16, 1],
    [8, 1],
  ]);
  device.lose();
  expect(draw()).toEqual([undefined, undefined, [8, 1]]);
  world.destroyImmediate(target);
  const replacement = world.spawn();
  expect(entitySlot(replacement)).toBe(entitySlot(target));
  addTransform3D(world, replacement);
  expect(draw(0.25)).toEqual([undefined, [16, 0.5], [8, 1]]);
  spatial.cutaways.set(ref, undefined, leaves);
  expect(draw()).toEqual([undefined, [16, 0.5], undefined]);
  spatial.cutaways.set(ref);
  expect(draw()).toEqual([undefined, undefined, undefined]);
  spatial.cutaways.set(ref, leaves, front);
  world.setField(parts[0]!, Cutaway3D, "group", 0xc0000000);
  expect(() => draw(0.25)).toThrow(/view .*group .*multiple/);
  spatial.dispose();
});

test("invalid masks leave the view's submitted cutaway and fade intact", () => {
  const { world, spatial, map } = setup();
  const camera = world.spawn();
  const ref = { world: "game" as const, entity: camera, seat: 0 };
  const part = world.spawn();
  addTransform3D(world, part, { z: 1 });
  world.add(part, Primitive3D);
  world.add(part, Cutaway3D, { group: 0x80000000 });
  const request = { groups: 1 << 31, at: { x: 0, y: 0, z: 0 }, radiusPixels: 14, fadeSeconds: 1 };
  spatial.cutaways.set(ref, request);
  spatial.cutaways.advance(0.25);
  request.groups = 1;
  request.radiusPixels = 48;
  for (const groups of [0, NaN, Infinity, 0.5, 0x100000000, -0x80000001]) {
    expect(() => spatial.cutaways.set(ref, request, { ...request, groups })).toThrow(
      new RegExp("cutaway game/" + camera + "/0/canvas.*groups.*" + groups),
    );
  }
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView({ ...view, camera });
  const mesh = scene.children.find((node) => node.userData.entity === part) as Mesh;
  const sample = cutSample.get(mesh.material as MeshStandardMaterial);
  expect(sample?.circle.w).toBe(14);
  expect(sample?.edge.y).toBe(0.25);
  spatial.dispose();
  map.dispose();
});

test.each([
  { firstZ: 0, secondZ: 0, ranged: false },
  { firstZ: 8, secondZ: 0, ranged: false },
  { firstZ: 8, secondZ: 8, ranged: true },
])(
  "a surface spanning two masks is ambiguous even with unprojected foci %o",
  ({ firstZ, secondZ, ranged }) => {
    const { world, visuals, spatial, map } = setup("presentation");
    const camera = world.spawn();
    const ref = { world: "game" as const, entity: camera, seat: 0 };
    for (const group of [0, 0x80000001]) {
      const part = visuals.spawn();
      addTransform3D(visuals, part, { z: 1 });
      visuals.add(part, Primitive3D, { castShadow: false });
      if (group) visuals.add(part, Cutaway3D, { group });
      if (ranged) visuals.add(part, VisibilityRange3D);
    }
    const first = {
      groups: 1,
      at: { x: 0, y: 0, z: firstZ },
      radiusPixels: 14,
      fadeSeconds: 0,
    };
    const second = { ...first, groups: 1 << 31, at: { x: 0, y: 0, z: secondZ } };
    spatial.cutaways.set(ref, first, second);
    spatial.beginFrame(1);
    expect(() => spatial.prepareView({ ...view, camera })).toThrow(
      /view game\/.*group 2147483649 matches multiple cutaway masks 1 and 2147483648/,
    );
    spatial.dispose();
    map.dispose();
  },
);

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
  expect(show().cut?.stencil).toBe("front");
  world.setField(roof, Cutaway3D, "fallback", "dither");
  spatial.beginFrame(1);
  expect(show().shadow).toBeUndefined();
  expect(show().cut?.stencil).toBe("front");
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

test("terrain keeps its paint while detail pages load and diagnoses incomplete stacks", () => {
  const shader = {
    ...fieldProgram,
    lighting: "pbr",
    reads: ["map", "layers"],
    spatial: { ...fieldProgram.spatial, normal: true, layers: true, discards: false },
    uniforms: { terrainSettings: "vec4" },
  } as const;
  const field = { width: 2, depth: 2, columns: 1, rows: 1, heights: [0, 0, 0, 0] };
  const stack = (pages: number) =>
    new PixiTexture({
      source: new BufferImageSource({
        width: 1,
        height: 1,
        arrayLayerCount: pages,
        resource: new Uint8Array(4 * pages),
        format: "rgba8unorm",
        viewDimension: "2d-array",
        alphaMode: "no-premultiply-alpha",
      }),
    });
  let layers: PixiTexture | undefined;
  const { visuals, spatial, map } = setup(
    "presentation",
    8,
    { ridge: field },
    (handle) => (handle === 9 ? layers : PixiTexture.WHITE),
    "webgl2",
    shader,
  );
  const id = visuals.spawn();
  addTransform3D(visuals, id);
  visuals.add(id, Terrain3D, { source: "ridge" });
  visuals.add(id, Surface3D, { texture: 7 });
  visuals.add(id, TerrainSurface3D, { layers: 9 });
  const draw = () => {
    spatial.beginFrame(1);
    return spatial.prepareView(view);
  };
  const plain = draw();
  const tile = plain.scene.children.find((mesh) => mesh.userData.entity === id) as Mesh;
  expect(plain.programs).toHaveLength(0);
  expect((tile.material as MeshStandardMaterial).map).toBe(map);
  layers = stack(4);
  expect(draw().programs.map((program) => program.shader)).toEqual([shader]);
  layers.destroy(true);
  layers = stack(3);
  expect(draw).toThrow(/entity .*TerrainSurface3D.*four RGBA8 layers/);
  spatial.dispose();
  layers.destroy(true);
  map.dispose();
});

test("terrain and surface ECS edits reject invalid shader inputs before textures arrive", () => {
  const { visuals, spatial, map } = setup(
    "presentation",
    8,
    { ridge: { width: 2, depth: 2, columns: 1, rows: 1, heights: [0, 0, 0, 0] } },
    () => undefined,
  );
  const id = visuals.spawn();
  addTransform3D(visuals, id);
  visuals.add(id, Terrain3D, { source: "ridge" });
  visuals.add(id, Surface3D, { parallaxSteps: 24, parallaxScale: 1 });
  visuals.add(id, TerrainSurface3D, {
    layers: 1,
    albedoLayers: 2,
    splatMap: 3,
    tileSize: 1e-6,
    blendWidth: 1e-6,
    detailFadeEnd: 1e-6,
    hexContrast: 16,
    triplanarSharpness: 16,
  });
  const draw = () => spatial.beginFrame(1);
  draw();
  const shared = [
    ["hexScale", 0],
    ["hexRotation", 1.1],
    ["hexContrast", 17],
    ["detailScale", Infinity],
    ["detailFadeEnd", 0],
  ] as const;
  for (const [key, value] of [
    ...shared,
    ["tileSize", 0],
    ["relief", -1],
    ["blendWidth", 0],
    ["blendWidth", 1.1],
    ["strength", NaN],
    ["triplanarSlopeThreshold", -1],
    ["triplanarSharpness", 0],
  ] as const) {
    const before = visuals.getField(id, TerrainSurface3D, key);
    visuals.setField(id, TerrainSurface3D, key, value);
    expect(draw).toThrow(`entity ${id} TerrainSurface3D.${key}`);
    visuals.setField(id, TerrainSurface3D, key, before);
  }
  for (const [key, value] of [
    ...shared,
    ["hexContrast", 0],
    ["detailFadeEnd", NaN],
    ["parallaxScale", -1],
    ["parallaxSteps", 0],
    ["parallaxSteps", 25],
    ["terrainBlendRange", -1],
    ["terrainBlendRange", Infinity],
  ] as const) {
    const before = visuals.getField(id, Surface3D, key);
    visuals.setField(id, Surface3D, key, value);
    expect(draw).toThrow(`entity ${id} Surface3D.${key}`);
    visuals.setField(id, Surface3D, key, before);
  }
  draw();
  spatial.dispose();
  map.dispose();
});

test("a fixed-stride terrain program respects independent color and shadow distances", () => {
  const { visuals, spatial, materials, map } = setup("presentation", 8, {
    flat: { width: 1, depth: 1, columns: 1, rows: 1, heights: [0, 0, 0, 0] },
  });
  const sun = visuals.spawn();
  addTransform3D(visuals, sun, { z: 3 });
  visuals.add(sun, Light3D, { kind: "directional", castShadow: true, lowShadow: true });
  const tile = visuals.spawn();
  addTransform3D(visuals, tile, { z: 1, qx: Math.SQRT1_2, qw: Math.SQRT1_2 });
  visuals.add(tile, Terrain3D, { source: "flat", castShadow: true });
  visuals.add(tile, VisibilityRange3D);
  visuals.add(tile, Surface3D, { shader: surfaceHandle(fieldProgram), texture: 23 });
  materials
    .bind({ world: "presentation", entity: tile }, fieldProgram)
    .commit({ uniforms: { gain: 1 } });
  const select = (far: number, shadowFar: number, shadowOnly = false) => {
    visuals.set(tile, VisibilityRange3D, { far, shadowFar, shadowOnly });
    spatial.beginFrame(1);
    const { scene, programs } = spatial.prepareView(view);
    const shadow = scene.children.some(
      (node) => node instanceof Mesh && node.visible && node.castShadow,
    );
    spatial.endFrame();
    return { color: programs.length, shadow };
  };
  // The camera is four metres from the tile.
  expect(select(2, 2)).toEqual({ color: 0, shadow: false });
  expect(select(2, 6)).toEqual({ color: 0, shadow: true });
  expect(select(6, 2)).toEqual({ color: 1, shadow: false });
  expect(select(6, 6)).toEqual({ color: 1, shadow: true });
  expect(select(6, 2, true)).toEqual({ color: 0, shadow: false });
  materials.dispose();
  spatial.dispose();
  map.dispose();
});

test("a chunk with an unbounded program stays eligible beside an offscreen primitive", () => {
  const { visuals, spatial, materials, map } = setup("presentation");
  const plane = visuals.spawn();
  addTransform3D(visuals, plane);
  visuals.add(plane, Primitive3D, { kind: "plane" });
  visuals.add(plane, VisibilityRange3D, { chunk: plane });
  visuals.add(plane, Surface3D, { shader: surfaceHandle(fieldProgram), texture: 23 });
  materials
    .bind({ world: "presentation", entity: plane }, fieldProgram)
    .commit({ uniforms: { gain: 1 } });
  const box = visuals.spawn();
  addTransform3D(visuals, box, { x: 100 });
  visuals.add(box, Primitive3D);
  visuals.add(box, VisibilityRange3D, { chunk: plane });

  spatial.beginFrame(1);
  expect(spatial.prepareView(view).programs.map((program) => program.shader)).toEqual([
    fieldProgram,
  ]);
  expect(spatial.selection.testedChunks).toBe(1);
  expect(spatial.selection.rejectedChunks).toBe(0);
  spatial.dispose();
  map.dispose();
});

test("a clipped unlit caster follows mask thresholds within the same shader layout", () => {
  const { world, spatial, materials, map } = setup();
  const camera = world.spawn();
  const sheet = world.spawn();
  addTransform3D(world, sheet, { z: 1 });
  world.add(sheet, Primitive3D, { kind: "plane", castShadow: true });
  world.add(sheet, Surface3D, {
    shader: surfaceHandle(fieldProgram),
    texture: 23,
    opacity: 0.5,
    alphaMode: "mask",
  });
  materials.bind({ world: "game", entity: sheet }, fieldProgram).commit({ uniforms: { gain: 1 } });
  world.add(sheet, Cutaway3D, { mode: "clip", group: 1 });
  spatial.cutaways.set(
    { world: "game", entity: camera, seat: 0 },
    { at: { x: 0, y: 0, z: 0 }, radiusPixels: 4, groups: 1, fadeSeconds: 0 },
  );
  for (const shadow of ["keep", "match"] as const) {
    world.setField(sheet, Cutaway3D, "shadow", shadow);
    for (const cutoff of [0.4, 0.6, 0.5, 0.4]) {
      world.setField(sheet, Surface3D, "alphaCutoff", cutoff);
      spatial.beginFrame(1);
      const { material } = spatial.prepareView({ ...view, camera, seat: 0 }).programs[0]!;
      expect(material.alphaTest).toBe(Math.fround(cutoff));
      spatial.endFrame();
    }
  }
  spatial.dispose();
  map.dispose();
});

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
  expect(() => shown.filter.commit({ detail: 42 })).toThrow(/detail/);
  expect(() => shown.filter.commit({ layers: 42 })).toThrow(/layers/);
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
  expect(shown.filter.isCurrent()).toBe(true);
  expect(shown.surface.isCurrent()).toBe(true);
  visuals.restore(visuals.snapshot());
  expect(shown.surface.isCurrent()).toBe(false);
  expect(shown.filter.isCurrent()).toBe(false);
  expect(() => shown.surface.commit()).toThrow("stale");
  expect(() => shown.filter.commit()).toThrow("stale");
  const rebound = bind("presentation", 5);
  app.advanceTimelineEpoch();
  expect(rebound.surface.isCurrent()).toBe(false);
  expect(rebound.filter.isCurrent()).toBe(false);
  expect(() => rebound.surface.commit()).toThrow("stale");
  expect(() => rebound.filter.commit()).toThrow("stale");
  materials.dispose();
  spatial.dispose();
});

test("spatial writers publish map, detail and layers together and track only committed targets", () => {
  const { world, assets, materials, spatial } = setup();
  const shader = {
    ...fieldProgram,
    reads: ["map", "detail", "layers"],
    spatial: { ...fieldProgram.spatial, detail: true, layers: true },
  } as const;
  const entity = world.spawn();
  addTransform3D(world, entity);
  world.add(entity, Primitive3D, { kind: "plane" });
  world.add(entity, Surface3D, { shader: surfaceHandle(shader) });
  const owner = { world: "game" as const, entity };
  const writer = materials.bind(owner, shader);
  const map = targetTexture(assets, "weights");
  const detail = targetTexture(assets, "fine");
  const layers = targetTexture(assets, "layers");
  const replacement = targetTexture(assets, "replacement");
  expect(() => writer.commit({ map, uniforms: { gain: 1 } })).toThrow(
    /field.shader.wgsl.*missing detail texture/,
  );
  expect(() => writer.commit({ map, detail, uniforms: { gain: 1 } })).toThrow(
    /field.shader.wgsl.*missing layers texture/,
  );
  writer.commit({ map, detail, layers, uniforms: { gain: 2 } });
  writer.commit({ time: 1 });
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([map, detail, layers]);
  expect(() => spatial.prepareView(view, layers)).toThrow(
    /field.shader.wgsl.*layers.*cannot read writing attachment/,
  );
  expect(spatial.materialReader(view, detail)).toMatch(/field.shader.wgsl.*detail/);
  expect(spatial.materialReader(view, map)).toMatch(/field.shader.wgsl.*map/);
  expect(() => spatial.prepareView(view, detail)).toThrow(
    /field.shader.wgsl.*detail.*cannot read writing attachment/,
  );
  writer.commit({ detail: replacement });
  for (const invalid of [0, NaN, Infinity, 0.5, 0x1_0000_0000]) {
    expect(() => writer.commit({ map: detail, detail: invalid, time: 2 })).toThrow(/detail/);
    expect(() => writer.commit({ map: detail, layers: invalid, time: 2 })).toThrow(/layers/);
  }
  const rebound = materials.bind(owner, shader);
  rebound.commit();
  expect(materials.current(world)?.get(entity)?.values).toEqual({
    time: 1,
    map,
    detail: replacement,
    layers,
    uniforms: { gain: 2 },
  });
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([map, replacement, layers]);
  expect([...spatial.reads({ ...view, layerMask: 0 })]).toEqual([]);
  world.remove(entity, Surface3D);
  expect(() => rebound.commit()).toThrow("stale");
  spatial.beginFrame(1);
  expect([...spatial.reads(view)]).toEqual([]);
  materials.dispose();
  spatial.dispose();
});

for (const slot of [
  "normalMap",
  "emissiveMap",
  "roughnessMap",
  "metalnessMap",
  "aoMap",
  "lightMap",
] as const) {
  test("transparent instance coverage follows a replaced " + slot + " across views", () => {
    const { world, spatial, device, map } = setup();
    for (const opacity of [0.4, 0.8]) {
      const id = world.spawn();
      addTransform3D(world, id, { x: opacity });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, { kind: "standard", alphaMode: "blend", opacity, [slot]: 1 });
    }
    function sample() {
      spatial.beginFrame(1);
      const { scene } = spatial.prepareView(view);
      const batch = scene.children.find((child) => child.visible && child instanceof InstancedMesh);
      if (!(batch instanceof InstancedMesh && batch.material instanceof MeshStandardMaterial))
        throw new Error("Expected a lit instance batch");
      expect(batch.count).toBe(2);
      return batch.material;
    }
    const original = sample();
    expect(original[slot]).toBe(map);
    const replacement = map.clone();
    device.sample = () => replacement;
    const current = sample();
    expect(current[slot]).toBe(replacement);
    expect(current).not.toBe(original);
    expect(sample()).toBe(current);
    spatial.dispose();
    replacement.dispose();
    map.dispose();
  });
}

test("a lit material waits for its last PBR map and separates lighting from data and feedback", () => {
  let loaded = false;
  const { world, spatial, map } = setup("simulation", 8, undefined, (handle) =>
    handle === 2 && !loaded ? undefined : PixiTexture.WHITE,
  );
  const id = world.spawn();
  addTransform3D(world, id);
  world.add(id, Primitive3D, { kind: "plane" });
  world.add(id, Surface3D, {
    kind: "physical",
    roughnessMap: 1,
    metalnessMap: 1,
    aoMap: 1,
    aoMapIntensity: 0.25,
    lightMap: 2,
    lightMapIntensity: 3,
  });
  const sample = (destination?: number) => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view, destination);
    const plane = scene.children.find((node) => node.userData.entity === id);
    if (!(plane instanceof Mesh && plane.material instanceof MeshStandardMaterial))
      throw new Error("Expected a lit plane");
    return plane.visible ? plane.material : undefined;
  };
  expect(sample()).toBeUndefined();
  loaded = true;
  expect(sample(1)).toBeUndefined();
  expect(sample(2)).toBeUndefined();
  const lit = sample()!;
  for (const key of ["roughnessMap", "metalnessMap", "aoMap", "lightMap"] as const)
    expect(lit[key]).toBe(map);
  expect(lit.aoMapIntensity).toBe(0.25);
  expect(lit.lightMapIntensity).toBe(3);
  world.setField(id, Surface3D, "aoMapIntensity", 0.5);
  expect(sample()!.aoMapIntensity).toBe(0.5);
  spatial.dispose();
  map.dispose();
});

test("only an active scattering profile waits for the thickness input and suppresses feedback", () => {
  let loaded = false;
  const { world, spatial, map } = setup("simulation", 8, undefined, () =>
    loaded ? PixiTexture.WHITE : undefined,
  );
  const leaf = world.spawn();
  addTransform3D(world, leaf);
  world.add(leaf, Primitive3D, { kind: "plane" });
  world.add(leaf, Surface3D, { thicknessMap: 2 });
  const visible = (destination?: number) => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view, destination);
    return scene.children.some((object) => object.userData.entity === leaf && object.visible);
  };
  expect(visible(2)).toBeTrue();
  world.setField(leaf, Surface3D, "subsurfaceMode", "thin");
  expect(visible()).toBeFalse();
  loaded = true;
  expect(visible(2)).toBeFalse();
  expect(visible(3)).toBeTrue();
  world.set(leaf, Surface3D, { subsurfaceMode: "separable", subsurfaceRadius: 0 });
  expect(() => spatial.beginFrame(1)).toThrow(/Surface3D.subsurfaceRadius/);
  world.set(leaf, Surface3D, { subsurfaceMode: "thin" });
  world.remove(leaf, Primitive3D);
  world.add(leaf, Billboard3D, { texture: 1 });
  expect(() => spatial.beginFrame(1)).toThrow(/Surface3D.subsurfaceMode/);
  spatial.dispose();
  map.dispose();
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

test("a double-sided receiver reuses its material through table growth and releases it when idle", () => {
  const { world, assets, spatial, map } = setup();
  const wall = world.spawn();
  addTransform3D(world, wall);
  world.add(wall, Primitive3D, { kind: "plane" });
  world.add(wall, Surface3D, { kind: "basic", side: "double" });
  const texture = targetTexture(assets, "print");
  const project = () => {
    const projector = world.spawn();
    addTransform3D(world, projector, { z: 0.1 });
    world.add(projector, Decal3D, { texture, normalCos: 0.25 });
    return projector;
  };
  const draw = () => {
    spatial.beginFrame(1);
    const { scene } = spatial.prepareView(view);
    const mesh = scene.children.find((o) => o.userData.entity === wall) as Mesh;
    return mesh.material as MeshBasicMaterial;
  };
  const first = project();
  const material = draw();
  expect(material.side).toBe(DoubleSide);
  let disposed = 0;
  material.addEventListener("dispose", () => disposed++);
  const second = project();
  expect(draw()).toBe(material);
  world.destroyImmediate(first);
  expect(draw()).toBe(material);
  expect(disposed).toBe(0);
  world.destroyImmediate(second);
  expect(draw()).not.toBe(material);
  draw();
  expect(disposed).toBe(1);
  spatial.dispose();
  expect(disposed).toBe(1);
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
        ? new Color().fromBufferAttribute(mesh.geometry.getAttribute("color"), 0).getHex() ===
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
  const { scene, camera } = spatial.prepareView(view);
  const draws = scene.children
    .filter((o): o is Mesh => o instanceof Mesh && o.visible)
    .sort((a, b) => a.renderOrder - b.renderOrder);
  const reads = destinationReaders(scene, camera);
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
  expect(() => destinationReaders(scene, camera)).toThrow("single-pass destination copy");
  expect(() => setBlend(material, 6)).toThrow("unsupported blend");
  spatial.dispose();
});

test("directional shadow cameras follow the tier and stabilize a perspective slice in world texels", () => {
  const { app, world, spatial } = setup();
  const sun = world.spawn();
  addTransform3D(world, sun);
  world.add(sun, Light3D, {
    kind: "directional",
    castShadow: true,
    lowShadow: true,
    shadowFar: 120,
  });
  const perspective = {
    ...view,
    pose: affine3D.identity(),
    projection: { kind: "perspective" as const, fovY: Math.PI / 3, near: 1, far: 160 },
  };
  app.get(Render).setQuality("high");
  spatial.beginFrame(1);
  const { scene } = spatial.prepareView(perspective);
  const light = scene.children.find((node) => node instanceof DirectionalLight)!;
  expect(light.shadow.getViewportCount()).toBe(4);
  const near = light.shadow.getCamera(0);
  const far = light.shadow.getCamera(3);
  expect(near.right).toBeLessThan(far.right / 5);
  const texel = (2 * near.right) / (light.shadow.mapSize.x - 16);
  const start = near.position.clone();
  const width = near.right;
  spatial.prepareView({ ...perspective, pose: { ...perspective.pose, m03: texel * 0.2 } });
  expect(near.position.distanceTo(start)).toBeLessThan(1e-6);
  spatial.prepareView({ ...perspective, pose: { ...perspective.pose, m03: texel * 2.2 } });
  expect(near.position.distanceTo(start)).toBeCloseTo(2 * texel, 6);
  spatial.prepareView({
    ...perspective,
    pose: { ...perspective.pose, m00: 0, m02: 1, m20: -1, m22: 0 },
  });
  expect(near.right).toBeCloseTo(width, 6);
  app.get(Render).setQuality("medium");
  spatial.prepareView(perspective);
  expect(light.shadow.getViewportCount()).toBe(2);
  app.get(Render).setQuality("low");
  spatial.prepareView(perspective);
  expect(light.shadow.getViewportCount()).toBe(1);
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
    shadowCascades: 1,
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

  // High quality reserves eight texels on each side of the projection.
  const texelSize = 45 / (2048 - 16);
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

  const { app, visuals, assets, spatial, device, materials, map } = setup("presentation", 16, {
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

  replaceTerrainSource(app, "valley", { ...field, colors: new Uint32Array(25).fill(0x80ff40) });
  spatial.beginFrame(1);
  spatial.prepareView(v);
  expect(mesh.material).toMatchObject({ vertexColors: true });
  replaceTerrainSource(app, "valley", field);
  spatial.beginFrame(1);
  spatial.prepareView(v);
  expect(mesh.material).toMatchObject({ vertexColors: false });

  // Managed PBR channel wiring. Real-device pixel checks cover fog and horizon composition.
  const gpuProg = createSurfaceGPU(terrainProgram);
  const gpuMat = gpuProg.material as import("three/webgpu").MeshStandardNodeMaterial;
  expect(gpuMat.colorNode).toBeDefined();
  expect(gpuMat.roughnessNode).toBeDefined();
  expect(gpuMat.metalnessNode).toBeDefined();
  expect(gpuMat.emissiveNode).toBeDefined();
  expect(gpuMat.normalNode).toBeDefined();
  gpuMat.dispose();

  materials.dispose();
  spatial.dispose();
  map.dispose();
});
