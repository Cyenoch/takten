import { expect, test } from "bun:test";

import { Assets, assetsPlugin, type AssetRegistry } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import {
  Billboard3D,
  bindParticles3D,
  Cutaway3D,
  Decal3D,
  Environment3D,
  Foliage3D,
  FoliageBender3D,
  graphics3D,
  Interior3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Opening3D,
  Outline3D,
  Primitive3D,
  replaceTerrainSource,
  setFoliageWind3D,
  Surface3D,
  SurfaceField,
  SurfaceOverride3D,
  Terrain3D,
  TerrainSurface3D,
  terrainSource,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { setLogLevel } from "@takten/log";
import { headlessPlatform } from "@takten/platform/headless";
import { NativeHost, type NativeHostHandle } from "@takten/platform/native";
import {
  Bloom,
  ColorAdjust,
  DepthOfField,
  defineShader,
  effectLimits,
  Material,
  PostShader,
  Render,
  RenderTarget2D,
  shaderHandle,
  surfaceHandle,
  type SurfaceProgram,
  targetTexture,
  Tonemap,
  Vignette,
  type SpatialAAPolicy,
  view2D,
  view3D,
} from "@takten/render";
import { defineScene, enterScene, registerScene, scenesPlugin } from "@takten/scene/runtime";
import { Primitive2D, shapesPlugin } from "@takten/shapes";
import { Sprite, spritePlugin } from "@takten/sprite";
import {
  addTransform,
  addTransform3D,
  ChildOf,
  propagatePresentation3D,
  StaticTransform3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect, Layer } from "effect";

import { NativeRender } from "./backend";
import {
  CAST_SUN,
  CMD_KIND_BEGIN_SPATIAL,
  CMD_KIND_DRAW_INDEXED,
  CMD_KIND_DRAW_SPATIAL,
  CMD_KIND_END_SPATIAL,
  CMD_KIND_SET_RENDER_TARGET,
  CMD_KIND_SET_VIEWPORT,
  CMD_STRIDE_WORDS,
  SHADOW_ONLY,
  packRgbaU32,
} from "./batch";
import { nativeRender, nativeShapes } from "./index";
import { modelPacket } from "./testing/modelPacket";
import { makeFakeRenderBindings } from "./testing/nativeHost";

const viewport = { x: 0, y: 0, width: 640, height: 480 };
const main = view3D({
  viewport,
  clearColor: 0x142434,
  pose: affine3D.identity(),
  projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 300 },
});
const flat = view2D({ viewport, x: 0, y: 0, rotation: 0, zoom: 1, clearColor: 0x091827 });

function setup(
  files: Record<string, Uint8Array<ArrayBuffer>> = {},
  terrainMaterial?: SurfaceProgram,
  aa?: SpatialAAPolicy,
) {
  return Effect.gen(function* () {
    const { nativePrimitives } = yield* Effect.promise(
      () => import("../../../tools/build/src/nativeModel"),
    );
    const primitives = nativePrimitives();
    const fake = makeFakeRenderBindings();
    const meshes = new Map<number, { vertices: Uint8Array; indexCount: number }>();
    const fetches: string[] = [];
    const programs: number[] = [];
    const device = { result: 0, prepareResult: 0, generation: 1, rejectIndexUpload: 0 };
    const { submitFrame } = fake.bindings;
    fake.bindings.submitFrame = (...args) => {
      submitFrame(...args);
      return device.result;
    };
    fake.bindings.prepareSpatial = (_host, id) => {
      programs.push(id);
      return device.prepareResult;
    };
    fake.bindings.uploadSpatialMesh = (_host, id, vertices, indices) => {
      meshes.set(id, { vertices, indexCount: indices.length });
      return 0;
    };
    let indexUploads = 0;
    fake.bindings.uploadSpatialIndices = (_host, id, source, indices) => {
      if (++indexUploads === device.rejectIndexUpload) return -1;
      const { vertices } = meshes.get(source)!;
      meshes.set(id, { vertices, indexCount: indices.length });
      return 0;
    };
    fake.bindings.destroySpatialMesh = (_host, id) => {
      meshes.delete(id);
    };
    fake.bindings.disposeSpatial = () => {};
    const host = {
      ptr: 1,
      bindings: fake.bindings,
      atlasGeneration: () => device.generation,
      lastError: () => "rejected",
    } as unknown as NativeHostHandle;
    const app = yield* buildApp(
      createApp({ maxEntities: 32, presentationEntities: 48 })
        .layer(
          headlessPlatform({
            async readFile(path) {
              fetches.push(path);
              if (path === primitives.name) return primitives.content.bytes();
              const result = files[path];
              if (!result) throw new Error("Unexpected asset " + path);
              return result;
            },
          }),
        )
        .layer(Layer.succeed(NativeHost, host))
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(shapesPlugin())
        .use(cameraPlugin)
        .use(scenesPlugin)
        .use(
          graphics3D({
            storage: "presentation",
            terrainMaterial,
            terrain: {
              hill: {
                columns: 4,
                rows: 4,
                width: 4,
                depth: 4,
                heights: Array.from({ length: 25 }, (_, i) => (i === 12 ? 0.1 : 0)),
              },
            },
          }),
        )
        .use(nativeRender({ aa }))
        .use(nativeShapes()),
    );
    const world = app.presentation;
    const render = app.get(Render) as NativeRender;
    render.resize(640, 480, 1);
    render.setViews([main]);
    render.setQuality("high");
    const spatial = render.spatial;
    if (spatial.kind !== "rendered") throw new Error("Spatial renderer missing");
    const spawn = (z: number, x = 0) => {
      const id = world.spawn();
      addTransform3D(world, id, { z, x });
      return id;
    };
    const sun = () => {
      const id = spawn(100);
      world.add(id, Light3D, {
        kind: "directional",
        castShadow: true,
        shadowSize: 200,
        shadowFar: 200,
      });
      return id;
    };
    const last = () => {
      const { cmds, cmdCount, uboF32 } = fake.submits.at(-1)!;
      const commands = Array.from({ length: cmdCount }, (_, i) =>
        Array.from(cmds.subarray(i * CMD_STRIDE_WORDS, (i + 1) * CMD_STRIDE_WORDS)),
      );
      const draws = commands.filter(([kind]) => kind === CMD_KIND_DRAW_SPATIAL);
      const views = commands.filter(([kind]) => kind === CMD_KIND_BEGIN_SPATIAL);
      return {
        commands,
        draws,
        views,
        floats: uboF32,
        words: new Uint32Array(uboF32.buffer, uboF32.byteOffset, uboF32.length),
      };
    };
    function draw() {
      propagatePresentation3D(world);
      render.frame(1, 1 / 60);
      return last();
    }
    return {
      app,
      assets: app.get(Assets) as AssetRegistry,
      render,
      world,
      spatial,
      spawn,
      sun,
      draw,
      last,
      fake,
      meshes,
      fetches,
      programs,
      device,
    };
  });
}

test("closing the renderer releases each live feature once, including after re-registration", async () => {
  let disposals = 0;
  const remove = await runTest(
    Effect.gen(function* () {
      const { render } = yield* setup();
      const feature = {
        id: "overlay",
        hook: "afterUI" as const,
        isActive: () => true,
        record() {},
        dispose() {
          disposals++;
        },
      };
      const first = render.addFeature(feature);
      expect(render.removeFeature(feature.id)).toBe(true);
      const last = render.addFeature(feature);
      first();
      expect(disposals).toBe(1);
      return last;
    }),
  );
  expect(disposals).toBe(2);
  remove();
  expect(disposals).toBe(2);
});

test("native camera optics follow their actual destination, lens, coverage and tier", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, assets, render, draw } = yield* setup({}, undefined, (_, target) =>
        target ? "off" : "auto",
      );
      const texture = targetTexture(assets, "portrait");
      yield* assets.whenLoaded([texture]);
      const camera = spawn(0);
      world.add(camera, Camera3D);
      world.add(camera, Bloom, { threshold: 1.1 });
      world.add(camera, DepthOfField, { focusDistance: 8 });
      world.add(camera, Vignette, { strength: 0.7, order: 1 });
      world.add(camera, ColorAdjust, { tonemap: Tonemap.AgX, saturation: 0.5 });
      const canvas = view3D({ ...main, camera, cameraWorld: world });
      const portrait = view3D({
        ...canvas,
        viewport: { x: 0, y: 0, width: 127, height: 65 },
        projection: { kind: "orthographic", height: 8, near: 1, far: 100 },
      });
      render.setViews(
        [canvas],
        [{ view: portrait, texture, clearAlpha: 0.25, everyFrames: 0, samples: 4 }],
      );
      const inspect = () => {
        render.requestFrameDiagnostic();
        draw();
        return render.consumeFrameDiagnostic()!;
      };
      const first = inspect();
      const [held, screen] = first.spatial!.views;
      expect(held!.quality).toMatchObject({ requestedAA: "off", aa: "off", samples: 1, hdr: true });
      expect(held!.quality!.effects).toContainEqual({
        kind: "dof",
        status: "skipped",
        reason: "orthographic",
      });
      expect(screen!.quality).toMatchObject({
        requestedAA: "auto",
        aa: "smaa",
        samples: 1,
        hdr: true,
      });
      expect(screen!.quality!.effects.map((effect) => effect.kind)).toEqual([
        "dof",
        "bloom",
        "vignette",
        "color",
      ]);
      expect(first.resources!.views[0]).toMatchObject({
        view: { destination: texture },
        samples: 1,
        reasons: ["samplesReduced"],
      });
      expect(first.resources!.views[1]).toMatchObject({
        passes: 17,
        draws: 17,
        physicalWidth: 640,
        reasons: [],
      });
      render.setQuality("low");
      const low = inspect();
      expect(low.spatial!.views[0]!.quality!.aa).toBe("fxaa");
      expect(low.spatial!.views[0]!.quality!.effects).toContainEqual({
        kind: "dof",
        status: "skipped",
        reason: "tier",
      });
      expect(low.spatial!.views[1]).toMatchObject({ refreshed: false, draws: 0 });
      expect(low.spatial!.views[1]!.quality).toBeUndefined();
      expect(low.resources!.views.map((view) => view.reasons)).toEqual([[]]);
      world.add(camera, Environment3D, { toneMapping: "aces" });
      expect(draw).toThrow(/Environment3D.toneMapping.*ColorAdjust.tonemap/);
      world.setField(camera, ColorAdjust, "tonemap", Tonemap.None);
      expect(inspect().spatial!.views[0]!.quality!.aa).toBe("fxaa");
    }),
  ));

test("camera LUT admission follows loading, physical extent, feedback and replacement", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, assets, render, draw } = yield* setup();
      const camera = spawn(0);
      world.add(camera, Camera3D);
      const canvas = view3D({ ...main, camera, cameraWorld: world });
      const lut = assets.declare("texture", "target:lookup");
      world.add(camera, ColorAdjust, { lut });
      world.add(camera, Vignette, { order: 20 });
      world.add(camera, PostShader, {
        shader: assets.declare("shader", "pending.shader"),
        order: 10,
      });
      render.setViews([canvas]);
      const effects = () => {
        const request = render.requestFrameDiagnostic();
        draw();
        return request.consume()!.spatial!.views[0]!.quality!.effects;
      };
      expect(effects()).toEqual([
        { kind: "shader", status: "skipped", reason: "loading" },
        { kind: "vignette", status: "applied" },
        { kind: "lut", status: "skipped", reason: "loading" },
      ]);
      yield* assets.whenLoaded([lut]);
      const id = render.spatialTexture(lut);
      render.ensureRenderTarget(id, 3, 2);
      expect(draw).toThrow(/ColorAdjust.lut.*3x2/);
      render.ensureRenderTarget(id, 4, 2, 2, 1);
      expect(effects()).toContainEqual({ kind: "lut", status: "applied" });
      render.setViews([main], [{ view: canvas, texture: lut, clearAlpha: 1, everyFrames: 1 }]);
      expect(draw).toThrow(/ColorAdjust.lut cannot read writing attachment/);
      world.setField(camera, ColorAdjust, "lutStrength", 0);
      expect(effects().map(({ kind }) => kind)).toEqual(["shader", "vignette"]);
    }),
  ));

test("a spatial pass preserves the earlier 2D clip until the next full canvas view or HUD", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, draw } = yield* setup();
      render.uploadTexture(2, new Uint8Array(4), 1, 1, true);
      for (const layer of [0, 1]) {
        const sprite = app.world.spawn();
        addTransform(app.world, sprite);
        app.world.add(sprite, Sprite, { layer, texture: 2 });
      }
      const left = view2D({
        ...flat,
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { ...viewport, width: 320, height: 240 },
      });
      const right = view3D({ ...main, viewport: { ...viewport, x: 320, width: 320 } });
      for (const views of [
        [left, right],
        [left, right, flat],
      ]) {
        render.setViews(views);
        const { commands } = draw();
        const end = commands.findIndex(([kind]) => kind === CMD_KIND_END_SPATIAL);
        expect(end).toBeGreaterThan(0);
        expect(
          commands
            .slice(end + 1)
            .find(([kind]) => kind === CMD_KIND_SET_VIEWPORT || kind === CMD_KIND_DRAW_INDEXED),
        ).toEqual([CMD_KIND_SET_VIEWPORT, 0, 0, 640, 480, 0]);
        expect(
          commands.slice(end + 1).filter(([kind]) => kind === CMD_KIND_DRAW_INDEXED),
        ).toHaveLength(views.length - 1);
      }
    }),
  ));

test("only a presented color view requests fine models, retains detail and releases it when distant", async () => {
  const base = await modelPacket("base.glb", "../../../../tools/media/tests/fixtures/gangway.glb");
  const fine = await modelPacket(
    "fine.glb",
    "../../../render-pixi/pixels/fixtures/vfx/fx/plate.glb",
  );
  await runTest(
    Effect.gen(function* () {
      const { render, world, spawn, sun, draw, assets, fetches, meshes } = yield* setup({
        "base.glb": base,
        "fine.glb": fine,
      });
      const coarse = assets.byPath("model3d", "base.glb");
      const source = assets.declare("model3d", "fine.glb");
      yield* assets.whenLoaded([coarse]);
      const baseBytes = assets.retainedBytes();
      expect(baseBytes).toBeGreaterThan(0);
      const addCaster = () => {
        const id = spawn(60);
        world.add(id, Model3D, { source, castShadow: true });
        world.add(id, VisibilityRange3D, {
          base: coarse,
          deviation: 0.02,
          tolerance: 2,
          residence: 3,
          shadowFar: 150,
          minimumDistance: 5,
        });
        return id;
      };
      sun();
      const caster = addCaster();
      yield* render.prepare("startup");
      expect(assets.status(source).state).toBe("released");
      world.setField(caster, VisibilityRange3D, "deviation", Infinity);
      expect(draw).toThrow(new RegExp("entity " + caster + " .*VisibilityRange3D"));
      world.setField(caster, VisibilityRange3D, "deviation", 0.02);
      const shadow = draw().draws;
      expect(shadow).toHaveLength(1);
      expect(shadow[0]![5]! & 24).toBe(24);
      const coarseMesh = shadow[0]![1]!;
      expect(fetches).not.toContain("fine.glb");
      const front = view3D({ ...main, pose: { ...main.pose, m00: -1, m22: -1 } });
      render.setViews([front]);
      addCaster();
      expect(draw().draws.map((d) => [d[1], d[3]])).toEqual([[coarseMesh, 2]]);
      expect(fetches).not.toContain("fine.glb");
      const close = view3D({ ...front, pose: { ...front.pose, m23: 57 } });
      render.setViews([close]);
      const loading = draw().draws;
      expect(loading.map((d) => [d[1], d[3]])).toEqual([[coarseMesh, 2]]);
      expect(assets.status(source).state).toBe("pending");
      yield* assets.whenLoaded([source]);
      expect(assets.retainedBytes()).toBeGreaterThan(baseBytes);
      const fineMesh = draw().draws[0]![1]!;
      expect(fineMesh).not.toBe(coarseMesh);
      expect(fetches.filter((f) => f === "fine.glb")).toHaveLength(1);
      render.setViews([front]);
      expect(draw().draws[0]![1]).toBe(fineMesh);
      expect(draw().draws[0]![1]).toBe(fineMesh);
      expect(draw().draws[0]![1]).toBe(coarseMesh);
      render.setViews([main]);
      expect(draw().draws[0]![1]).toBe(coarseMesh);
      for (let i = 0; i < 3; i++) {
        assets.advance(2);
        draw();
      }
      assets.releaseUnused(1);
      expect(assets.status(source).state).toBe("released");
      expect(meshes.has(fineMesh)).toBe(false);
      expect(meshes.has(coarseMesh)).toBe(true);
      expect(assets.retainedBytes()).toBe(baseBytes);
      render.setViews([close]);
      draw();
      yield* assets.whenLoaded([source]);
      expect(draw().draws[0]![1]).not.toBe(coarseMesh);
      expect(fetches.filter((f) => f === "fine.glb")).toHaveLength(2);
    }),
  );
});

test("rigid detail transitions keep full loading coverage and batch both levels per view", async () => {
  const fixture = "../../../../tools/media/tests/fixtures/gangway.glb";
  const far = await modelPacket("far.glb", fixture);
  const near = await modelPacket("near.glb", fixture);
  await runTest(
    Effect.gen(function* () {
      const { assets, render, spawn, world, draw, sun } = yield* setup({
        "far.glb": far,
        "near.glb": near,
      });
      const base = assets.byPath("model3d", "far.glb");
      const source = assets.declare("model3d", "near.glb");
      yield* assets.whenLoaded([base]);
      sun();
      const actors = [spawn(-8), spawn(-8, 4)];
      for (const id of actors) {
        world.add(id, Model3D, { source, castShadow: true });
        world.add(id, VisibilityRange3D, {
          base,
          deviation: 0.025,
          transition: 0.5,
          residence: 90,
        });
      }
      const lens = (height: number) =>
        view3D({ ...main, projection: { kind: "orthographic", height, near: 0.1, far: 100 } });
      render.setViews([lens(32)]);
      yield* render.prepare("startup");
      const distant = draw();
      const coarse = distant.draws[0]![1]!;
      expect(assets.status(source).state).toBe("released");
      render.setViews([lens(16)]);
      const loading = draw();
      expect(loading.draws.map((d) => [d[1], d[3]])).toEqual([[coarse, 2]]);
      expect(assets.status(source).state).toBe("pending");
      yield* assets.whenLoaded([source]);
      render.setViews([lens(16), lens(10)]);
      const mixed = draw();
      expect(mixed.draws.map((d) => d[3])).toEqual([2, 2, 2]);
      const fine = mixed.draws[2]![1]!;
      expect(fine).not.toBe(coarse);
      for (const command of mixed.draws.slice(0, 2)) {
        const material = command[4]! / 4;
        const first = mixed.words[material + 44]! * 4;
        expect(first).toBeGreaterThan(0);
        expect(command[5]! & 8).toBe(8);
        // A 0.025 m error spans 0.75 pixels here, halfway through the 0.5–1 px band.
        const expected = command[1] === coarse ? -0.5 : 0.5;
        expect(mixed.floats[first + 3]).toBeCloseTo(expected);
        expect(mixed.floats[first + 7]).toBeCloseTo(expected);
      }
      render.setViews([lens(32)]);
      expect(draw().draws.map((d) => d[1])).toEqual([coarse]);
      // A large orthographic box can cross the near plane while the eye is
      // outside it. The raster span still bounds every visible point's error.
      const shifted = { ...main.pose, m03: -2, m23: -6.5 };
      render.setViews([view3D({ ...lens(32), pose: shifted })]);
      expect(draw().draws.map((d) => d[1])).toEqual([coarse]);
      render.setViews([view3D({ ...main, pose: shifted })]);
      expect(
        draw()
          .draws.filter((d) => !(d[5]! & SHADOW_ONLY))
          .map((d) => d[1]),
      ).toEqual([fine]);
      render.setViews([lens(16)]);
      for (const id of actors) world.add(id, Surface3D, { alphaMode: "blend" });
      expect(draw().draws.map((d) => [d[1], d[3]])).toEqual([[coarse, 2]]);
      for (const id of actors) {
        world.remove(id, Surface3D);
        world.setField(id, VisibilityRange3D, "shadowTolerance", 1);
      }
      const passes = () => draw().draws.map((d) => [d[1], d[3], d[5]! & (CAST_SUN | SHADOW_ONLY)]);
      render.setViews([lens(10)]);
      expect(passes()).toEqual([
        [fine, 2, 0],
        [coarse, 2, CAST_SUN | SHADOW_ONLY],
      ]);
      render.setViews([lens(32)]);
      for (const id of actors) world.setField(id, VisibilityRange3D, "shadowTolerance", 0.1);
      expect(passes()).toEqual([
        [coarse, 2, 0],
        [fine, 2, CAST_SUN | SHADOW_ONLY],
      ]);
    }),
  );
});

test("native plants share one bend field per view and keep rigid instances in their own batch", async () => {
  const packet = await modelPacket(
    "grass.glb",
    "../../../../tools/media/tests/fixtures/gangway.glb",
  );
  await runTest(
    Effect.gen(function* () {
      const { app, assets, render, spawn, world, draw } = yield* setup({ "grass.glb": packet });
      const source = assets.byPath("model3d", "grass.glb");
      yield* assets.whenLoaded([source]);
      const plants = [spawn(-5), spawn(-5, 1)];
      const rigid = spawn(-5, -2);
      for (const id of [...plants, rigid]) {
        world.add(id, Model3D, { source, castShadow: true });
        world.addTag(id, StaticTransform3D);
      }
      for (const id of plants) world.add(id, Foliage3D);
      const bender = spawn(-5);
      world.add(bender, FoliageBender3D, { radius: 1 });
      world.add(spawn(0), Light3D, { kind: "spot", castShadow: true, range: 15 });
      setFoliageWind3D(app, { time: 1, directionX: 1, directionZ: 0, speed: 5, gust: 1 });
      yield* render.prepare("startup");
      const mixed = draw();
      expect(mixed.draws.map((d) => d[3]).sort()).toEqual([1, 2]);
      const batch = mixed.draws.find((d) => d[3] === 2)!;
      expect(batch[5]! & 128).toBe(0);
      const stationary = mixed.draws.find((d) => d[3] === 1)!;
      expect(stationary[5]! & 128).toBe(128);
      const inputs = mixed.words[batch[4]! / 4 + 46]! * 4;
      const profile = mixed.words[inputs + 3]! * 4;
      expect(mixed.floats.slice(profile + 8, profile + 12)).toEqual(Float32Array.of(1, 0, 6, 1));
      const field = mixed.words[profile + 14]! * 16;
      expect(field).toBeGreaterThan(0);
      const firstRow = mixed.words[profile + 15]! & 0xffff;
      const rows = mixed.words[profile + 15]! >>> 16;
      expect(rows).toBeGreaterThan(2);
      expect(rows).toBeLessThan(16);
      const image = new Uint8Array(
        mixed.words.buffer,
        mixed.words.byteOffset + field,
        rows * 256 * 2,
      );
      // Bilinear samples along both cropped edges need their neutral neighbors.
      expect(image.subarray(0, 512).every((value) => value === 128)).toBeTrue();
      expect(image.subarray(-512).every((value) => value === 128)).toBeTrue();
      expect(image[2 * ((101 - firstRow) * 256 + 127)]).toBeLessThan(128);
      expect(image[2 * ((101 - firstRow) * 256 + 128)]).toBeGreaterThan(128);
      world.setField(bender, FoliageBender3D, "radius", 48);
      const whole = draw();
      const fullBatch = whole.draws.find((d) => d[3] === 2)!;
      const fullInputs = whole.words[fullBatch[4]! / 4 + 46]! * 4;
      const fullProfile = whole.words[fullInputs + 3]! * 4;
      expect(whole.words[fullProfile + 15]).toBe(256 << 16);
      setFoliageWind3D(app, undefined);
      const still = draw();
      expect(still.draws.map((d) => d[3])).toEqual([3]);
      expect(still.draws[0]![5]! & 128).toBe(128);
      world.setField(plants[0]!, Foliage3D, "slot", "unknown");
      expect(draw).toThrow(/Foliage3D.slot.*unknown.*grass.glb/);
    }),
  );
});

test("layered terrain keeps the base map through loading and shares its shader with model slots", async () => {
  const { compileSpatialShaderSource } = await import("../../../tools/build/src/shaders/project");
  const shader = compileSpatialShaderSource(
    `// @spatial pbr
// @uniform terrainSettings: vec4<f32>
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let p = localPosition.xz / terrainSettings.x;
  return map(uv) * layerGrad(0, p, dpdx(p), dpdy(p));
}`,
    "terrain.shader.wgsl",
  );
  const fox = await modelPacket("fox.glb", "../../../../tools/media/tests/fixtures/Fox.glb");
  const page = new Uint8Array(8 + 2 * 2 * 4);
  new Uint32Array(page.buffer, 0, 2).set([2, 2]);
  const stack = new Uint8Array(8 + 2 * 2 * 4 * 4);
  new Uint32Array(stack.buffer, 0, 2).set([2, 4]);
  const tooFew = stack.slice(0, 8 + 2 * 2 * 4 * 3);
  new Uint32Array(tooFew.buffer, 0, 2)[1] = 3;
  await runTest(
    Effect.gen(function* () {
      const { assets, render, world, draw, programs, spawn } = yield* setup(
        {
          "paint.srgba.png": page,
          "ground.layers.png": stack,
          "short.layers.png": tooFew,
          "fox.glb": fox,
        },
        shader,
      );
      const texture = assets.byPath("texture", "paint.srgba.png");
      const layers = assets.declare("texture", "ground.layers.png");
      const source = assets.byPath("model3d", "fox.glb");
      yield* assets.whenLoaded([texture, source]);
      const hill = spawn(-8);
      world.add(hill, Terrain3D, { source: "hill" });
      world.add(hill, Surface3D, { texture, color: 0x80bcde, uvScaleY: 3, uvOffsetX: 0.25 });
      world.add(hill, TerrainSurface3D, { layers, tileSize: 4 });
      const model = spawn(-8);
      world.set(model, Transform3D, { scaleX: 0.02, scaleY: 0.02, scaleZ: 0.02 });
      world.add(model, Model3D, { source });
      yield* render.prepare("startup");
      const original = draw();
      expect(assets.status(layers).state).toBe("pending");
      const maps = original.draws.map((d) => original.words[d[4]! / 4 + 32]);
      expect(maps).toHaveLength(2);
      const pageId = render.spatialTexture(texture);
      const tileDraw = original.draws.find((d) => original.words[d[4]! / 4 + 32] === pageId)!;
      const tileOffset = tileDraw[4]! / 4;
      const baseTint = original.floats.slice(tileOffset, tileOffset + 4);
      expect(original.floats.slice(tileOffset + 12, tileOffset + 16)).toEqual(
        Float32Array.of(1, 3, 0.25, 0),
      );
      expect(original.draws.every((d) => original.words[d[4]! / 4 + 40] === 0)).toBeTrue();
      yield* assets.whenLoaded([layers]);
      world.add(model, TerrainSurface3D, { slot: "fox_material", layers, tileSize: 5 });
      const result = draw();
      expect(result.draws.map((d) => result.words[d[4]! / 4 + 32])).toEqual(maps);
      for (const d of result.draws) {
        const at = d[4]! / 4;
        const tile = result.words[at + 32] === pageId;
        expect(result.words[at + 38]).toBe(render.spatialTexture(layers));
        expect(result.words[at + 40]).toBe(surfaceHandle(shader));
        expect(result.floats[at + 48]).toBe(tile ? 4 : 5);
        if (tile) {
          expect(result.floats.slice(at, at + 4)).toEqual(baseTint);
          expect(result.floats.slice(at + 12, at + 16)).toEqual(Float32Array.of(1, 3, 0.25, 0));
        }
      }
      world.add(model, Surface3D, { slot: "fox_material" });
      expect(draw).toThrow(/TerrainSurface3D.*fox_material/);
      world.remove(model, Surface3D);
      world.setField(hill, TerrainSurface3D, "layers", texture);
      expect(draw).toThrow(/TerrainSurface3D.*layers/);
      const short = assets.byPath("texture", "short.layers.png");
      yield* assets.whenLoaded([short]);
      world.setField(hill, TerrainSurface3D, "layers", short);
      expect(draw).toThrow(/TerrainSurface3D.*four RGBA8 layers/);
      world.setField(hill, TerrainSurface3D, "layers", layers);
      world.setField(hill, Surface3D, "alphaMode", "blend");
      expect(draw).toThrow(/TerrainSurface3D.*opaque lit/);
      expect(programs.filter((id) => id === surfaceHandle(shader))).toHaveLength(1);
    }),
  );
});

test("morphing terrain uses distance behind the camera and writes the transition weight in front", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, sun, draw, meshes } = yield* setup();
      sun();
      const tile = spawn(-50);
      world.add(tile, Terrain3D, { source: "hill", morphBand: 0.5, castShadow: true });
      const far = draw().draws[0]!;
      expect(far[5]! & 24).toBe(8);
      world.setField(tile, Transform3D, "z", 50);
      const behind = draw().draws[0]!;
      expect(behind[5]! & 24).toBe(24);
      expect(behind[1]).toBe(far[1]);
      world.setField(tile, Transform3D, "z", -20);
      const { draws, floats } = draw();
      const near = draws[0]!;
      expect(meshes.get(near[1]!)!.indexCount).toBeGreaterThan(meshes.get(far[1]!)!.indexCount);
      const factor = floats[near[4]! / 4 + 19]!;
      expect(factor).toBeGreaterThan(0);
      expect(factor).toBeLessThan(1);
    }),
  ));

test("both native terrain levels follow source paint, undo and deletion across views", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, world, spawn, draw, meshes } = yield* setup();
      const initial = terrainSource(app, "hill");
      replaceTerrainSource(app, "plain", initial);
      const hill = spawn(-50);
      world.add(hill, Terrain3D, { source: "hill", morphBand: 0.5 });
      world.add(hill, Surface3D, { kind: "basic", color: 0x808080 });
      world.add(spawn(-50), Terrain3D, { source: "plain", layer: 1 });
      const far = view3D({ ...main, layerMask: 1 });
      const near = view3D({ ...far, pose: { ...far.pose, m23: -40 } });
      render.setViews([near, far, view3D({ ...main, layerMask: 2 })]);
      const ids = () => draw().draws.map((command) => command[1]!);
      const old = ids();
      expect(old).toHaveLength(3);
      expect(old[0]).not.toBe(old[1]);
      expect(ids()).toEqual(old);
      replaceTerrainSource(app, "hill", {
        ...initial,
        density: new Float32Array(initial.heights.length).fill(0.75),
      });
      expect(ids()).toEqual(old);
      const heights = Array.from(initial.heights);
      heights[0] = 0.25;
      replaceTerrainSource(app, "hill", {
        ...initial,
        heights,
        colors: new Uint32Array(heights.length).fill(0x804020),
      });
      const { draws, floats } = draw();
      const painted = draws.map((command) => command[1]!);
      expect(ids()).toEqual(painted);
      expect(painted[2]).toBe(old[2]);
      expect(floats[draws[0]![4]! / 4]).toBeCloseTo(0.21586, 5);
      for (const i of [0, 1]) {
        expect(meshes.has(old[i]!)).toBe(false);
        const { vertices } = meshes.get(painted[i]!)!;
        expect(Array.from(vertices.subarray(32, 36))).toEqual([55, 13, 4, 255]);
      }
      const height = (id: number) => {
        const { vertices } = meshes.get(id)!;
        return new DataView(vertices.buffer, vertices.byteOffset).getFloat32(4, true);
      };
      expect(height(painted[0]!)).toBe(0.25);
      replaceTerrainSource(app, "hill", initial);
      const restored = ids();
      expect(height(restored[0]!)).toBe(0);
      for (const i of [0, 1]) {
        expect(meshes.has(painted[i]!)).toBe(false);
        const { vertices } = meshes.get(restored[i]!)!;
        expect(Array.from(vertices.subarray(32, 36))).toEqual([255, 255, 255, 255]);
      }
      replaceTerrainSource(app, "hill", undefined);
      expect(draw).toThrow("unknown Terrain3D.source hill");
      expect(meshes.has(restored[0]!)).toBe(false);
      expect(meshes.has(restored[1]!)).toBe(false);
      expect(meshes.has(old[2]!)).toBe(true);
      world.remove(hill, Terrain3D);
      expect(ids()).toEqual([old[2]!]);
    }),
  ));

test("switching a near roof to shadow-only keeps its own shadow reach", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, sun, draw } = yield* setup();
      sun();
      const roof = spawn(-0.25);
      world.add(roof, Primitive3D, { castShadow: true });
      world.add(roof, VisibilityRange3D, { shadowFar: 2 });
      const passes = () => draw().draws.map((command) => command[5]);
      expect(passes()).toEqual([CAST_SUN]);
      world.setField(roof, VisibilityRange3D, "shadowOnly", true);
      expect(passes()).toEqual([CAST_SUN | SHADOW_ONLY]);
      world.set(roof, Transform3D, { z: -2 });
      world.setField(roof, VisibilityRange3D, "shadowFade", 1);
      const fading = draw();
      expect(fading.draws).toHaveLength(1);
      const material = fading.draws[0]![4]! / 4;
      const origin = fading.words[material + 44]! * 4;
      expect(origin).toBeGreaterThan(0);
      expect(fading.floats[origin + 3]).toBeCloseTo(0.5);
      world.setField(roof, VisibilityRange3D, "shadowOnly", false);
      expect(passes()).toEqual([0, CAST_SUN | SHADOW_ONLY]);
      world.setField(roof, VisibilityRange3D, "shadowOnly", true);
      world.setField(roof, Transform3D, "z", -4);
      expect(passes()).toEqual([]);
      world.setField(roof, VisibilityRange3D, "shadowOnly", false);
      expect(passes()).toEqual([0]);
      world.setField(roof, VisibilityRange3D, "transition", 1.1);
      expect(draw).toThrow(/invalid VisibilityRange3D/);
    }),
  ));

test("a point and a spot submit their own shadow faces and retain off-camera casters", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, draw, render } = yield* setup();
      const point = spawn(-3);
      const spot = spawn(-1);
      for (const light of [point, spot]) {
        world.add(light, Light3D, {
          kind: light === point ? "point" : "spot",
          range: 12,
          castShadow: true,
          layer: 1,
        });
      }
      const wall = spawn(2);
      world.add(wall, Primitive3D, { castShadow: true });
      world.addTag(wall, StaticTransform3D);
      const door = spawn(-6);
      world.add(door, Primitive3D, { castShadow: true, receiveShadow: true });
      const { commands, draws, words, views, floats } = draw();
      const faces = commands.find(([kind]) => kind === 10);
      expect(faces?.slice(2, 4)).toEqual([7, (512 << 16) | 6]);
      const first = faces![1]! / 4;
      for (let i = 0; i < 7; i++) {
        const at = first + 64 * i;
        expect(words.slice(at + 60, at + 64)).toEqual(
          new Uint32Array([i === 6 ? spot : point, 1, i, 1]),
        );
        expect(floats[at + 57]).toBeCloseTo(0.1);
        expect(floats[at + 58]).toBe(12);
      }
      expect(floats[views[0]![1]! / 4 + 63]).toBe(0);
      // The +Z wall faces away from the camera. The door faces the spot and the point's -Z face.
      expect(draws.map((draw) => draw[5]!).sort((a, b) => a - b)).toEqual([
        (1 << 12) | 128 | 16,
        (1 << 13) | (1 << 14),
      ]);
      render.setViews([view3D({ ...main, layerMask: 1 })]);
      expect(draw().draws.map((draw) => draw[5])).toEqual([0]);
    }),
  ));

test("a collapsed spotlight drops only its own projection until the sampled axis recovers", () =>
  runTest(
    Effect.gen(function* () {
      const { app, assets, world, spawn, draw, render } = yield* setup();
      const texture = targetTexture(assets, "hud");
      yield* assets.whenLoaded([texture]);
      const spot = spawn(-2);
      const point = spawn(-3);
      for (const id of [point, spot])
        world.add(id, Light3D, {
          kind: id === spot ? "spot" : "point",
          range: 8,
          castShadow: true,
          occlusion: "required",
        });
      world.setField(point, Transform3D, "scaleZ", 0);
      world.add(spawn(-5), Primitive3D, { receiveShadow: true });
      const hud = app.world.spawn();
      addTransform(app.world, hud);
      app.world.add(hud, Sprite, { layer: 1, texture });
      const inspect = (scaleZ: number) => {
        render.requestFrameDiagnostic(undefined, {});
        const frame = draw();
        const lights = render.consumeFrameDiagnostic()!.spatial!.views[0]!.lighting!.lights;
        const row = lights.find((lamp) => lamp.entity === spot)!;
        const valid = scaleZ !== 0;
        expect(row).toMatchObject({
          domain: 1,
          decision: valid ? "admitted" : "invalid-direction",
        });
        expect(row.shadow).toBe(valid ? "mapped" : undefined);
        expect(lights.find((lamp) => lamp.entity === point)?.shadow).toBe("mapped");
        const descriptor = frame.commands.find(([kind]) => kind === 10)!;
        expect(descriptor[2]).toBe(valid ? 7 : 6);
        expect(frame.commands.some(([kind]) => kind === CMD_KIND_DRAW_INDEXED)).toBe(true);
        const block = frame.views[0]![1]! / 4;
        expect(frame.words[block + 43]).toBe(valid ? 2 : 1);
        if (valid) {
          const start = descriptor[1]! / 4 + 6 * 64;
          expect(frame.floats.slice(start + 44, start + 60).every(Number.isFinite)).toBe(true);
          expect(frame.floats[start + 54]).toBe(-Math.sign(scaleZ));
        }
      };
      for (const scaleZ of [1, -1, 0, 1]) {
        world.setField(spot, Transform3D, "scaleZ", scaleZ);
        inspect(scaleZ);
      }
      const parent = spawn(-2);
      world.relate(spot, ChildOf, parent);
      world.setField(spot, Transform3D, "z", 0);
      for (const scaleZ of [2, 0, -2]) {
        world.setField(parent, Transform3D, "scaleZ", scaleZ);
        inspect(scaleZ);
      }
    }),
  ));

test("stationary depth ignores painted color but tracks mask, discard and camera dependencies", () =>
  runTest(
    Effect.gen(function* () {
      const { compileSpatialShaderSource } = yield* Effect.promise(
        () => import("../../../tools/build/src/shaders/project"),
      );
      const { world, spawn, draw, spatial } = yield* setup();
      world.add(spawn(-1), Light3D, { kind: "point", range: 8, castShadow: true });
      const entity = spawn(-3);
      world.addTag(entity, StaticTransform3D);
      world.add(entity, Primitive3D, { castShadow: true });
      world.add(entity, Surface3D);
      for (const [source, opaque, masked] of [
        ["return vec4<f32>(uTime, 0.0, 0.0, 1.0);", 1, 2],
        ["return vec4<f32>(viewNormal, 1.0);", 1, 0],
        ["if (uv.y < uTime) { discard; } return vec4<f32>(1.0);", 2, 2],
        ["if (viewNormal.z < 0.0) { discard; } return vec4<f32>(1.0);", 0, 0],
      ] as const) {
        const material = compileSpatialShaderSource(
          `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> { ${source} }`,
          "paint.shader.wgsl",
        );
        world.setField(entity, Surface3D, "shader", surfaceHandle(material));
        const writer = spatial.bindUniforms({ world: "presentation", entity }, material);
        writer.commit({ time: 0.5 });
        for (const [alphaMode, expected] of [
          ["opaque", opaque],
          ["mask", masked],
        ] as const) {
          world.setField(entity, Surface3D, "alphaMode", alphaMode);
          const { draws, words } = draw();
          const command = draws[0]!;
          expect(words[command[4]! / 4 + 43]).toBe(expected);
          expect(!!(command[5]! & 128)).toBe(expected === 1);
        }
        writer.release();
      }
    }),
  ));

test("interleaved casters share each matching set of local shadow passes", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, draw } = yield* setup();
      world.add(spawn(-5), Light3D, { kind: "point", range: 12, castShadow: true });
      for (let row = 0; row < 4; row++) {
        for (const offset of [-3, 3]) {
          const caster = spawn(-5, offset);
          world.add(caster, Primitive3D, { castShadow: true });
          if (row % 2) world.addTag(caster, StaticTransform3D);
        }
      }
      const groups = draw().draws.map((entry) => [entry[5], entry[3]]);
      expect(groups.sort((a, b) => a[0]! - b[0]!)).toEqual([
        [256, 2],
        [384, 2],
        [512, 2],
        [640, 2],
      ]);
    }),
  ));

test("held shadow owners survive reordering and expire on restore and scene re-entry", () =>
  runTest(
    Effect.gen(function* () {
      const { app, assets, render, world, spawn, draw } = yield* setup();
      const room = defineScene({ id: "room" });
      registerScene(app, room);
      enterScene(app, room);
      const texture = targetTexture(assets, "mirror");
      yield* assets.whenLoaded([texture]);
      world.add(spawn(-4), Light3D, { kind: "point", range: 10, castShadow: true });
      const snapshot = world.snapshot();
      const mirror = { view: main, texture, everyFrames: 2, clearAlpha: 1 };
      const second = view3D({ ...main, seat: 1 });
      const owners = () =>
        draw()
          .commands.filter(([kind]) => kind === 10)
          .map((c) => c.slice(4));
      render.setViews([main, second], [mirror]);
      const [held, first, other] = owners();
      if (!held || !first || !other) throw new Error("Expected three shadow owners");
      expect(held).not.toEqual(first);
      expect(other).not.toEqual(first);
      render.setViews([second, main], [mirror]);
      render.requestFrameDiagnostic(undefined, {});
      expect(owners()).toEqual([other, first]);
      const heldTarget = render
        .consumeFrameDiagnostic()
        ?.spatial?.views.find((view) => view.target === texture);
      expect(heldTarget?.refreshed).toBe(false);
      expect(heldTarget?.draws).toBe(0);
      expect(heldTarget?.lighting).toBeUndefined();
      expect(owners()).toEqual([held, other, first]);
      world.restore(snapshot);
      const refreshed = owners()[0]!;
      expect(refreshed[1]).not.toBe(held[1]);
      enterScene(app, room);
      const reentered = owners();
      expect(reentered).toHaveLength(3);
      expect(reentered[0]![1]).not.toBe(refreshed[1]);
    }),
  ));

test("a frozen camera retains its depth only while the writer remains active", () =>
  runTest(
    Effect.gen(function* () {
      const { app, assets, render, world, spawn, draw, fake, device } = yield* setup();
      const texture = targetTexture(assets, "monitor");
      yield* assets.whenLoaded([texture]);
      const monitor = app.world.spawn();
      addTransform(app.world, monitor);
      app.world.add(monitor, Sprite, { texture });
      for (let i = 0; i < 4; i++)
        world.add(spawn(-4, i), Light3D, { kind: "point", range: 10, castShadow: true });
      const writer = { view: main, texture, everyFrames: 0, clearAlpha: 1 };
      render.setViews([flat], [writer]);
      const owner = draw().commands.find(([kind]) => kind === 10)!;
      const image = render.spatialImage(texture)!;
      const depth = 24 * 512 * 512 * 4;
      fake.bindings.spatialTargetBytes = (_host, bytes) => {
        bytes.set([0, 0, render.displayedTarget(texture) ? depth : 0]);
        return 0;
      };
      for (const code of [-2, 0, 0]) {
        device.result = code;
        render.requestFrameDiagnostic(undefined, {});
        const frame = draw();
        expect(frame.commands[0]).toEqual([12, owner[4]!, owner[5]!, 0, 0, 0]);
        const report = render.consumeFrameDiagnostic();
        expect(report?.spatial?.targetBytes).toBe(code ? undefined : depth);
      }
      render.setViews([flat]);
      render.requestFrameDiagnostic(undefined, {});
      const removed = draw();
      expect(removed.commands.some(([kind]) => kind === 12)).toBe(false);
      expect(removed.commands.at(-1)?.[2]).toBe(image.texId);
      expect(render.consumeFrameDiagnostic()?.spatial?.targetBytes).toBe(0);
      render.setViews([flat], [writer]);
      expect(draw().commands.find(([kind]) => kind === 10)?.[4]).not.toBe(owner[4]);
    }),
  ));

test("periodic cameras keep their cadence through offscreen-only frames and recovery", () =>
  runTest(
    Effect.gen(function* () {
      const { assets, render, draw, device } = yield* setup();
      const texture = targetTexture(assets, "monitor");
      yield* assets.whenLoaded([texture]);
      for (const [everyFrames, results, expected] of [
        [1, [0, 2, 0], [0, 1, 2]],
        [2, [0, 2, 0], [0, 0, 2]],
        [4, [2, 2, 2, 2, 2, 2, 2, 2, 0], [0, 0, 0, 0, 4, 4, 4, 4, 8]],
        [0, [0, 2, 2, 0], [0, 0, 0, 0]],
        [2, [0, -2, 1, 0, 0], [0, 0, 0, 0, 4]],
      ] as const) {
        render.setViews([flat]);
        const displayed = [];
        const commits: number[] = [];
        for (const [frame, status] of results.entries()) {
          const view = view3D({ ...main, clearColor: frame });
          render.setViews([flat], [{ view, texture, everyFrames, clearAlpha: 1 }]);
          render.onPresented(view, () => commits.push(frame));
          device.result = status;
          draw();
          displayed.push(render.displayedTarget(texture)?.clearColor);
          expect(render.lastFramePresents).toBe(status === 0 ? 1 : 0);
        }
        expect(displayed).toEqual([...expected]);
        expect(commits).toEqual([...new Set(expected)]);
      }
    }),
  ));

test("a skipped swapchain publishes only submitted targets and counts actual work", () =>
  runTest(
    Effect.gen(function* () {
      const { assets, render, world, spawn, draw, fake, device } = yield* setup();
      const texture = targetTexture(assets, "mirror");
      const shader = shaderHandle(
        assets,
        defineShader({
          name: "copy",
          uniforms: {},
          fragment: "vec4 effect(vec2 uv) { return source(uv); }",
        }),
      );
      yield* assets.whenLoaded([texture, shader]);
      const camera = spawn(0);
      world.add(camera, Camera3D);
      world.add(spawn(-5), Primitive3D);
      const canvas = view3D({ ...main, camera, cameraWorld: world });
      const target = { view: main, texture, everyFrames: 0, clearAlpha: 1 };
      const commits: string[] = [];
      render.onPresented(canvas, () => commits.push("canvas"));
      render.onPresented(main, () => commits.push("mirror"));
      device.result = 2;
      let submitted = 0;
      fake.bindings.spatialShadowStats = (_host, _offset, words) => {
        words.fill(0);
        return submitted-- > 0 ? 0 : 1;
      };
      const inspect = (views: number) => {
        submitted = views;
        render.requestFrameDiagnostic(undefined, {});
        draw();
        return render.consumeFrameDiagnostic()!;
      };
      render.setViews([canvas]);
      const absent = inspect(0);
      expect(absent.stats).toMatchObject({
        draws: 0,
        drawn: 0,
        passes: 0,
        vertices: 0,
        uploadBytes: 0,
      });
      expect(absent.spatial!.views[0]).toMatchObject({ refreshed: false, draws: 0, triangles: 0 });
      expect(absent.spatial!.views[0]!.lighting).toBeUndefined();
      expect(render.lastFramePresents).toBe(0);
      expect(render.displayedViews).toHaveLength(0);
      render.setViews([canvas], [target]);
      const partial = inspect(1);
      expect(commits).toEqual(["mirror"]);
      expect(render.lastFrameOffscreenWrites).toBe(1);
      expect(render.displayedTarget(texture)).toBe(main);
      expect(partial.stats).toMatchObject({ draws: 3, drawn: 1, passes: 2, vertices: 42 });
      expect(partial.spatial!.views.map((v) => v.refreshed)).toEqual([true, false]);
      world.add(camera, PostShader, { shader });
      // The portrait is held. A skipped surface does no shader or AA work.
      const post = inspect(0);
      expect(post.spatial!.views[0]).toMatchObject({ refreshed: false, draws: 0 });
      expect(post.stats).toMatchObject({ draws: 0, drawn: 0, passes: 0, vertices: 0 });
      expect(render.lastFramePresents).toBe(0);
      expect(commits).toEqual(["mirror"]);
      device.result = 0;
      expect(inspect(1).spatial!.views[0]!.refreshed).toBe(true);
      expect(render.lastFramePresents).toBe(1);
      expect(commits).toEqual(["mirror", "canvas"]);
    }),
  ));

test("an outside light cannot displace the required light illuminating the center", () =>
  runTest(
    Effect.gen(function* () {
      const { render, world, spawn, draw } = yield* setup();
      const camera = spawn(5);
      world.add(camera, Camera3D);
      world.add(camera, Environment3D);
      world.add(spawn(0), Primitive3D, { kind: "plane", receiveShadow: true });
      const center = spawn(3);
      world.add(center, Light3D, {
        kind: "point",
        range: 4,
        castShadow: true,
        occlusion: "required",
      });
      const outside = Array.from({ length: 4 }, () => spawn(3, 3.5));
      for (const entity of outside)
        world.add(entity, Light3D, {
          kind: "spot",
          angle: 0.1,
          range: 4,
          priority: 10,
          castShadow: true,
          occlusion: "required",
        });
      const shot = view3D({
        ...main,
        camera,
        cameraWorld: world,
        pose: { ...main.pose, m23: 5 },
        viewport: { ...viewport, width: 128, height: 64 },
        projection: { kind: "orthographic", height: 2, near: 0.1, far: 10 },
      });
      const perspective = view3D({
        ...shot,
        projection: { kind: "perspective", fovY: 0.4899573262537283, near: 0.1, far: 10 },
      });
      const inspect = () => {
        render.requestFrameDiagnostic(undefined, {});
        draw();
        return render.consumeFrameDiagnostic()!.spatial!.views.map((v) => v.lighting!.lights);
      };
      render.setViews([shot, perspective]);
      for (const tier of ["low", "medium", "high"] as const) {
        render.setQuality(tier);
        for (const mode of ["auto", "clustered", "direct"] as const) {
          world.setField(camera, Environment3D, "localLights", mode);
          for (const lights of inspect()) {
            expect(lights.find((l) => l.entity === center)?.shadow).toBe("mapped");
            expect(lights.filter((l) => l.decision === "frustum")).toHaveLength(4);
          }
        }
      }
      render.setQuality("low");
      render.setViews([shot]);
      const edge = outside[0]!;
      world.setField(edge, Transform3D, "x", 2.1);
      expect(inspect()[0]!.find((l) => l.entity === edge)?.shadow).toBe("mapped");
      world.set(edge, Light3D, { kind: "point", range: 1 });
      world.set(edge, Transform3D, { x: 2.8, y: 1.8 });
      expect(inspect()[0]!.find((l) => l.entity === edge)?.decision).toBe("frustum");
      world.set(edge, Transform3D, { x: 2.6, y: 1.6 });
      expect(inspect()[0]!.find((l) => l.entity === edge)?.shadow).toBe("mapped");
      for (const id of outside.slice(1)) world.destroyImmediate(id);
      // Rotate the camera 90 degrees about Y. The spot now has to shine
      // inward along world +Z to reach the right edge of the display.
      render.setViews([
        view3D({
          ...shot,
          pose: { ...main.pose, m00: 0, m02: 1, m03: 5, m20: -1, m22: 0 },
        }),
      ]);
      world.set(edge, Light3D, { kind: "spot", range: 4 });
      world.set(edge, Transform3D, { x: 3, y: 0, z: -3.5 });
      expect(inspect()[0]!.find((l) => l.entity === edge)?.decision).toBe("frustum");
      world.set(edge, Transform3D, { qy: 1, qw: 0 });
      expect(inspect()[0]!.find((l) => l.entity === edge)?.shadow).toBe("mapped");
    }),
  ));

test("finite spotlight edges keep distinct narrow penumbrae in the shader table", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, draw } = yield* setup();
      const spot = spawn(-1);
      world.add(spot, Light3D, { kind: "spot", range: 4, castShadow: true, penumbra: 0.5 });
      for (const angle of [0.0001, 0.0002, 0.0003, 0.01, 1e-42]) {
        world.setField(spot, Light3D, "angle", angle);
        const { views, commands, floats } = draw();
        const [outer, inner] = floats.slice(views[0]![1]! / 4 + 76, views[0]![1]! / 4 + 78);
        if (angle >= 0.0001) {
          expect(outer!).toBeGreaterThan(inner!);
          expect(inner!).toBeGreaterThan(0);
        }
        const projection = commands.find(([kind]) => kind === 10)!;
        const cotangent = floats[projection[1]! / 4 + 56]!;
        expect(cotangent).toBeGreaterThan(0);
        expect(Number.isFinite(cotangent)).toBe(true);
      }
    }),
  ));

test("presentation cancels only unclaimed native lighting readbacks", () =>
  runTest(
    Effect.gen(function* () {
      const { render, world, spawn, draw, fake } = yield* setup();
      const camera = spawn(0);
      world.add(camera, Camera3D);
      world.add(spawn(0), Light3D, { kind: "spot", range: 4 });
      world.add(spawn(-3), Primitive3D, { kind: "plane" });
      const view = view3D({ ...main, camera, cameraWorld: world });
      render.setViews([view]);
      const read: number[] = [];
      fake.bindings.readbackSpatialLighting = (_host, _offset, _lamp, x) => {
        read.push(x);
        return 0;
      };
      const request = (x: number) =>
        render.requestFrameDiagnostic(undefined, {
          pixel: { camera, world: "presentation", x, y: 5 },
        });
      const cancelOnPresentation = (x: number) => {
        const observer = request(x);
        render.onPresented(view, observer.cancel);
        return observer;
      };
      const only = cancelOnPresentation(20);
      draw();
      expect(only.consume()).toBeUndefined();
      cancelOnPresentation(30);
      const tables = render.requestFrameDiagnostic(undefined, {});
      const conflict = request(40);
      draw();
      cancelOnPresentation(50);
      const same = request(50);
      draw();
      expect(read).toEqual([50]);
      expect(tables.consume()?.spatial?.views[0]?.lighting).not.toHaveProperty("pixel");
      expect(conflict.consume()?.pixelError).toContain("differs");
      expect(same.consume()?.spatial?.views[0]?.lighting?.pixel).toMatchObject({
        x: 50,
        status: "measured",
      });
    }),
  ));

test("a pixel on a spotlight's outer edge is outside at the uploaded precision", () =>
  runTest(
    Effect.gen(function* () {
      const { render, world, spawn, draw, fake } = yield* setup();
      const camera = spawn(0);
      world.add(camera, Camera3D);
      const spot = spawn(0);
      world.add(spot, Light3D, { kind: "spot", range: 4 });
      const receiver = spawn(-3);
      world.add(receiver, Primitive3D, { kind: "plane" });
      world.setField(receiver, Transform3D, "scaleX", 4);
      fake.bindings.readbackSpatialLighting = (_host, _offset, _lamp, _x, _y, out) => {
        out.set([0, 0, 1, 3, 3], 9);
        return 0;
      };
      const at = (angle: number) => {
        render.setViews([
          view3D({
            ...main,
            camera,
            cameraWorld: world,
            viewport: { ...viewport, width: 129, height: 65 },
            pose: { ...main.pose, m03: 3 * Math.tan(angle) },
          }),
        ]);
        render.requestFrameDiagnostic(undefined, {
          pixel: { camera, world: "presentation", x: 64, y: 32 },
        });
        draw();
        const pixel = render.consumeFrameDiagnostic()!.spatial!.views[0]!.lighting!.pixel!;
        return pixel.status === "measured" && pixel.reference?.cone;
      };
      for (const angle of [0.35, 0.0001, 1e-9].map(Math.fround)) {
        world.setField(spot, Light3D, "angle", angle);
        expect(at(0.99 * angle)).toBe("inside");
        expect(at(angle)).toBe("outside");
        expect(at(1.01 * angle)).toBe("outside");
      }
      world.setField(spot, Light3D, "angle", 1e-25);
      expect(at(0)).toBe("inside");
      expect(at(2e-25)).toBe("outside");
    }),
  ));

test("native views identify rectangular emitters without submitting a substitute spot", () =>
  runTest(
    Effect.gen(function* () {
      const { render, world, spawn, draw } = yield* setup();
      const panel = spawn(-2);
      world.add(panel, Light3D, { kind: "rectArea", layer: 1 });
      world.add(spawn(-3), Light3D, { kind: "point" });
      render.setViews([view3D({ ...main, layerMask: 1 }), view3D({ ...main, layerMask: 3 })]);
      const inspect = () => {
        render.requestFrameDiagnostic(undefined, {});
        const frame = draw();
        for (const view of frame.views) expect(frame.words[view[1]! / 4 + 43]).toBe(1);
        const views = render.consumeFrameDiagnostic()!.spatial!.views;
        return views.map((view) => view.lighting!.lights.find((l) => l.entity === panel)?.decision);
      };
      render.setQuality("high");
      expect(inspect()).toEqual(["layer", "unsupported"]);
      render.setQuality("low");
      expect(inspect()).toEqual(["layer", "budget"]);
      world.setField(panel, Light3D, "intensity", 0);
      expect(inspect()).toEqual(["disabled", "disabled"]);
      world.set(panel, Light3D, { intensity: 1, width: 0 });
      expect(draw).toThrow("entity " + panel + " Light3D.width");
    }),
  ));

test("an expanded camera captures every local mask word, global lights and rejected candidates", () =>
  runTest(
    Effect.gen(function* () {
      const { render, world, spawn, draw } = yield* setup();
      const camera = spawn(0);
      world.add(camera, Camera3D);
      world.add(camera, Environment3D, { localLights: "clustered" });
      render.setViews([view3D({ ...main, camera, cameraWorld: world, layerMask: 1 })]);
      world.add(spawn(-3), Light3D, { kind: "ambient" });
      const points = Array.from({ length: 33 }, () => spawn(-3));
      for (const id of points) world.add(id, Light3D, { kind: "point", range: 6 });
      world.add(spawn(20), Light3D, { kind: "spot", angle: 0.3, range: 2, intensity: 100 });
      world.add(spawn(-3), Light3D, { kind: "point", layer: 2 });
      const inspect = () => {
        render.requestFrameDiagnostic(undefined, {});
        const frame = draw();
        const report = render.consumeFrameDiagnostic()?.spatial?.views[0]?.lighting;
        if (!report) throw new Error("Missing native lighting diagnostic");
        return { report, frame };
      };
      const { report, frame } = inspect();
      expect(report.lights.filter((lamp) => lamp.decision === "admitted")).toHaveLength(34);
      expect(report.lights.filter((lamp) => lamp.decision === "layer")).toHaveLength(1);
      expect(report.lights.filter((lamp) => lamp.decision === "frustum")).toHaveLength(1);
      expect(report.clusters?.words).toBe(2);
      expect(report.clusters?.slots).toHaveLength(33);
      const base = frame.views[0]![1]! / 4;
      expect(frame.words[base + 43]).toBe(0x20000022);
      const header = base + 64 + 34 * 16;
      expect(frame.floats[header]).toBe(1);
      expect(frame.words.slice(header + 8, header + 12)).toEqual(
        new Uint32Array([0xffffffff, 1, 0xffffffff, 1]),
      );
      world.setField(camera, Environment3D, "localLights", "direct");
      const direct = inspect();
      expect(direct.report.clusters).toBeUndefined();
      expect(direct.report.lights).toEqual(report.lights);
      world.setField(camera, Environment3D, "localLights", "auto");
      expect(inspect().report.lights.filter((lamp) => lamp.decision === "budget")).toHaveLength(17);
      world.setField(camera, Environment3D, "localLights", "clustered");
      for (const id of points) world.setField(id, Light3D, "range", 0);
      const dense = inspect();
      expect(dense.report.directReason).toBe("dense");
      expect(dense.report.clusters).toBeUndefined();
      expect(dense.report.cost.uploadBytes).toBe(direct.report.cost.uploadBytes);
      expect(dense.frame.words[dense.frame.views[0]![1]! / 4 + 43]).toBe(34);
      for (const id of points.slice(16)) world.setField(id, Light3D, "intensity", 0);
      const few = inspect();
      expect(few.report.directReason).toBe("few");
      expect(few.report.clusters).toBeUndefined();
      expect(few.report.lights.filter((light) => light.decision === "admitted")).toHaveLength(17);
    }),
  ));

test("interior sky and exterior openings follow each camera and the restored room transform", () =>
  runTest(
    Effect.gen(function* () {
      const { render, world, spawn, draw } = yield* setup();
      const room = spawn(-6);
      world.set(room, Transform3D, { scaleX: 6, scaleY: 4, scaleZ: 2 });
      world.add(room, Interior3D, { skyVisibility: 0.25 });
      world.add(world.spawn(), Opening3D, {
        from: room,
        face: "front",
        width: 0.5,
        height: 0.5,
        skyReach: 2,
      });
      world.add(world.spawn(), Opening3D, { from: room, to: spawn(-10), face: "back" });
      const elsewhere = view3D({ ...main, pose: { ...main.pose, m03: 100 } });
      render.setViews([main, elsewhere]);
      const snapshot = world.snapshot();
      const tables = () => {
        const { views, words, floats } = draw();
        return views.map((view) => {
          const offset = view[1]! / 4;
          if (!(words[offset + 43]! & 0x20000000)) return;
          const header = offset + 64;
          const start = floats[header + 4]! * 4;
          return floats.slice(start, start + 32);
        });
      };
      const [table, absent] = tables();
      expect(absent).toBeUndefined();
      expect(table?.[0]).toBe(1);
      expect(table?.slice(16, 22)).toEqual(new Float32Array([3, 2, 1, 0.25, 6, 8]));
      expect(table?.slice(24, 31)).toEqual(new Float32Array([0, 0, 1, 0.5, 1.5, 1, 0]));
      addTransform3D(world, room, { x: 100 });
      expect(tables()).toEqual([undefined, table]);
      world.restore(snapshot);
      expect(tables()).toEqual([table, undefined]);
    }),
  ));

test("camera costs account for cold decal conversion only on the submitted view", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, render, draw, fake, assets } = yield* setup();
      const texture = targetTexture(assets, "paint");
      yield* assets.whenLoaded([texture]);
      const wall = spawn(-4);
      world.add(wall, Primitive3D, { kind: "plane" });
      world.add(spawn(-3.9), Decal3D, { texture });
      render.setViews([main, view3D({ ...main, seat: 1 })]);
      let cold = true;
      fake.bindings.spatialShadowStats = (_host, _offset, words) => {
        words.fill(0);
        words[17] = cold ? 4 : 0;
        cold = false;
        return 0;
      };
      const sample = () => {
        const request = render.requestFrameDiagnostic();
        draw();
        return request.consume()!;
      };
      const first = sample();
      const warm = sample();
      const [a, b] = first.spatial!.views;
      expect(a!.draws).toBe(b!.draws + 4);
      expect(a!.triangles).toBe(b!.triangles! + 4);
      expect(first.stats.draws).toBe(warm.stats.draws + 4);
      expect(first.stats.passes).toBe(warm.stats.passes + 4);
      expect(first.stats.vertices).toBe(warm.stats.vertices + 12);
    }),
  ));

test("required paint reserves the array before optional projected normals", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, render, draw, assets } = yield* setup();
      const texture = targetTexture(assets, "paint");
      const normalMap = targetTexture(assets, "normal");
      yield* assets.whenLoaded([texture, normalMap]);
      render.ensureRenderTarget(render.spatialTexture(texture), 8192, 8192);
      world.add(spawn(-4), Primitive3D, { kind: "plane" });
      const id = spawn(-3.9);
      world.add(id, Decal3D, { texture, normalMap, fallback: "color" });
      const request = render.requestFrameDiagnostic();
      draw();
      expect(request.consume()!.spatial!.views[0]!.surfaces?.decals).toEqual([
        { world: "presentation", entity: id, status: "color", reason: "bytes" },
      ]);
      world.setField(id, Decal3D, "fallback", "require");
      expect(draw).toThrow("Decal3D entity " + id + " normalMap exceeds");
      render.ensureRenderTarget(render.spatialTexture(texture), 96, 96);
      const restored = render.requestFrameDiagnostic();
      draw();
      expect(restored.consume()!.spatial!.views[0]!.surfaces?.decals[0]?.status).toBe("normal");
    }),
  ));

test("projected normals require a lit receiver unless the author permits color only", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, render, draw, assets } = yield* setup();
      const texture = targetTexture(assets, "ink");
      const normalMap = targetTexture(assets, "ridge");
      yield* assets.whenLoaded([texture, normalMap]);
      const wall = spawn(-4);
      world.add(wall, Primitive3D, { kind: "plane" });
      world.add(wall, Surface3D, { kind: "basic" });
      const mark = spawn(-3.9);
      world.add(mark, Decal3D, { texture, normalMap, layer: 1, receiverMask: 1 });
      expect(draw).toThrow("Decal3D entity " + mark + " requires receiver normal support");
      world.setField(mark, Decal3D, "fallback", "color");
      const layers = () => {
        render.requestFrameDiagnostic();
        draw();
        const frame = render.consumeFrameDiagnostic()!;
        expect(frame.backend).toBe("native");
        return frame.spatial!.views.map((view) => view.surfaces?.decals);
      };
      const paint = {
        world: "presentation",
        entity: mark,
        status: "color",
        reason: "unlit",
      } as const;
      const normal = { world: "presentation", entity: mark, status: "normal" } as const;
      render.setViews([main, view3D({ ...main, layerMask: 1 })]);
      expect(layers()).toEqual([[paint], []]);
      world.setField(wall, Surface3D, "kind", "standard");
      expect(layers()).toEqual([[normal], []]);
      const snapshot = world.snapshot();
      world.setField(mark, Decal3D, "receiverMask", 2);
      expect(layers()).toEqual([[], []]);
      world.restore(snapshot);
      expect(layers()).toEqual([[normal], []]);
      world.setField(mark, Transform3D, "x", 2);
      expect(layers()).toEqual([[], []]);
      world.setField(mark, Transform3D, "x", 0);
      world.setField(mark, Decal3D, "visible", false);
      expect(layers()).toEqual([[], []]);
      world.setField(mark, Decal3D, "visible", true);
      render.setViews([main], [{ view: main, texture, everyFrames: 1, clearAlpha: 1 }]);
      expect(draw).toThrow("Decal3D entity " + mark + " cannot read writing attachment");
    }),
  ));

test("a baked sun follows the selected light through loading, shadow budgets and retirement", async () => {
  const textures = await runTest(
    Effect.gen(function* () {
      const file = "roof.layers.png";
      const bytes = new Uint8Array(8 + 32 * 32 * 2 * 4);
      new Uint32Array(bytes.buffer, 0, 2).set([32, 2]);
      const { assets, render, world, spawn, sun, draw, fake, fetches } = yield* setup({
        [file]: bytes,
      });
      const field = assets.declare("texture", file);
      const roof = sun();
      world.set(roof, Transform3D, { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
      world.set(roof, Light3D, { bakedShadow: field, layer: 1 });
      const camera = spawn(0);
      world.add(camera, Camera3D);
      world.add(camera, Environment3D, { shadows: false });
      const off = view3D({ ...main, camera, cameraWorld: world });
      const fieldIds = () => {
        const { views, words } = draw();
        return views.map((view) => words[view[1]! / 4 + 64 + 15]);
      };
      const waiting = draw();
      const start = waiting.views[0]![1]! / 4;
      expect(waiting.words[start + 79]).toBe(0);
      expect(waiting.floats[start + 63]).toBe(2048);
      expect(assets.status(field).state).toBe("pending");
      yield* assets.whenLoaded([field]);
      const id = render.spatialTexture(field);
      expect(fake.textures.has(id)).toBe(true);
      const loaded = draw();
      expect(loaded.words[start + 79]).toBe(id);
      expect(loaded.floats[start + 76]).toBeCloseTo(0.16);
      expect(loaded.floats[start + 77]).toBeCloseTo(0.01);
      render.setQuality("low");
      expect(draw().floats[start + 63]).toBe(0);
      render.setViews([main, off, main]);
      expect(fieldIds()).toEqual([id, 0, id]);
      expect(fetches.filter((path) => path === file)).toHaveLength(1);
      render.setQuality("high");
      render.setViews([main]);
      const other = sun();
      world.setField(other, Light3D, "priority", 3);
      const split = draw();
      expect(split.floats[start + 62]).toBe(0);
      expect(split.words[start + 79]).toBe(0);
      expect(split.words[start + 95]).toBe(id);
      world.setField(roof, Light3D, "castShadow", false);
      world.setField(other, Light3D, "intensity", 0);
      expect(fieldIds()).toEqual([id]);
      world.setField(roof, Light3D, "castShadow", true);
      render.setViews([
        view3D({
          ...main,
          range: {
            horizonStart: 200,
            horizonEnd: 300,
            shadowFadeStart: 5,
            shadowDistance: 10,
            shadowStrength: 0,
          },
        }),
      ]);
      const staticOnly = draw();
      expect(staticOnly.floats[start + 63]).toBe(0);
      expect(staticOnly.words[start + 79]).toBe(id);
      return fake.textures;
    }),
  );
  expect(textures.size).toBe(0);
});

test("baked shadow validation identifies bad lights and only counts visible sources per view", () =>
  runTest(
    Effect.gen(function* () {
      const { world, sun, render, draw } = yield* setup();
      const a = sun();
      world.set(a, Light3D, { castShadow: false, bakedShadow: 1 });
      expect(draw).toThrow(new RegExp("entity " + a + " .*bakedShadow"));
      const pose = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
      world.set(a, Transform3D, pose);
      world.setField(a, Light3D, "bakedTexelSize", 0);
      expect(draw).toThrow(/bakedTexelSize/);
      world.set(a, Light3D, { bakedTexelSize: 0.5, bakedHeightUnit: Infinity });
      expect(draw).toThrow(/bakedHeightUnit/);
      world.set(a, Light3D, { bakedHeightUnit: 0.01, kind: "point" });
      expect(draw).toThrow(/bakedShadow/);
      world.setField(a, Light3D, "kind", "directional");
      const b = sun();
      world.set(b, Transform3D, pose);
      world.set(b, Light3D, { layer: 1, bakedShadow: 1 });
      expect(draw).toThrow(/bakedShadow/);
      render.setViews([view3D({ ...main, layerMask: 1 }), view3D({ ...main, layerMask: 2 })]);
      expect(draw().views).toHaveLength(2);
    }),
  ));

test("invalid light volumes fail with the owning entity before submission, then recover with graded shadows", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, sun, draw, fake, render } = yield* setup();
      const camera = spawn(0);
      world.add(camera, Camera3D);
      world.add(camera, ColorAdjust, {
        exposure: 1,
        contrast: 1.2,
        saturation: 0.9,
        tonemap: Tonemap.AgX,
      });
      render.setViews([view3D({ ...main, camera, cameraWorld: world })]);
      const light = sun();
      for (const invalid of [
        { shadowSize: 0 },
        { shadowNear: 200 },
        { shadowFar: Infinity },
        { shadowCascadeBlend: NaN },
        { kind: "spot" as const, angle: 2 },
        { kind: "point" as const, range: -1 },
        { kind: "point" as const, range: 0.05 },
        { intensity: NaN },
      ]) {
        world.set(light, Light3D, invalid);
        expect(draw).toThrow(new RegExp("entity " + light + " .*Light3D"));
        world.remove(light, Light3D);
        world.add(light, Light3D, {
          kind: "directional",
          castShadow: true,
          shadowSize: 200,
          shadowFar: 200,
        });
      }
      world.setField(light, Transform3D, "x", 1e40);
      expect(draw).toThrow(new RegExp("entity " + light + " .*Light3D"));
      // Each matrix entry fits in f32, but the shadow origin is a projected dot product.
      world.set(light, Transform3D, { x: 1e30, scaleX: 1e15 });
      expect(draw).toThrow(new RegExp("entity " + light + " .*Light3D"));
      world.set(light, Transform3D, { x: 0, scaleX: 1 });
      expect(fake.submits).toHaveLength(0);
      const { floats, words, views } = draw();
      const at = views[0]![1]! / 4;
      expect(words[at + 43]! & 0x40000001).toBe(0x40000001);
      expect(floats[at + 63]).toBe(2048);
      expect(floats[at + 80]).toBe(2);
      expect(floats[at + 81]).toBeCloseTo(1.2);
      expect(floats[at + 82]).toBeCloseTo(0.9);
      expect(floats[at + 83]).toBe(Tonemap.AgX);
    }),
  ));

test("publishes one spatial target before canvas consumers, preserving holds and failed refreshes", async () => {
  const textures = await runTest(
    Effect.gen(function* () {
      const { app, assets, render, spawn, world, draw, fake, device } = yield* setup();
      render.resize(640, 480, 2);
      const texture = targetTexture(assets, "mirror");
      yield* assets.whenLoaded([texture]);
      const box = spawn(-5);
      world.add(box, Primitive3D);
      const panel = spawn(-3);
      world.add(panel, Billboard3D, { texture });
      const hud = app.world.spawn();
      addTransform(app.world, hud);
      app.world.add(hud, Sprite, { texture, layer: 1 });
      const target = view3D({ ...main, viewport: { x: 0, y: 0, width: 128, height: 64 } });
      const candidate = view3D({ ...target, clearColor: 0xab2198 });
      const set = (view = target, everyFrames = 2) =>
        render.setViews([main], [{ view, texture, everyFrames, clearAlpha: 0.25 }]);
      set();
      const commits: string[] = [];
      render.onPresented(target, () => commits.push("mirror"));
      render.onPresented(main, () => {
        expect(render.displayedTarget(texture)).toBe(target);
        commits.push("canvas");
      });
      expect(render.targetViewForFrame(texture)).toBe(target);
      const first = draw();
      const rt = fake.renderTargetCreates.at(-1)!;
      expect(rt).toMatchObject({ w: 128, h: 64 });
      expect(render.textureSize(texture)).toEqual({ width: 128, height: 64 });
      expect(first.commands[0]).toEqual([CMD_KIND_SET_RENDER_TARGET, rt.texId, 0, 1, 0, 0]);
      expect(first.views.map((view) => view.slice(2))).toEqual([
        [0, 0, 128, 64],
        [0, 0, 1280, 960],
      ]);
      expect(first.floats[first.views[0]![1]! / 4 + 23]).toBe(0.25);
      const surface = first.commands.findIndex(
        (cmd) => cmd[0] === CMD_KIND_SET_RENDER_TARGET && cmd[1] === 0,
      );
      expect(surface).toBeGreaterThan(first.commands.indexOf(first.draws[0]!));
      expect(
        first.commands.slice(0, surface).filter((cmd) => cmd[0] === CMD_KIND_DRAW_SPATIAL),
      ).toHaveLength(1);
      expect(first.draws.map((cmd) => first.words[cmd[4]! / 4 + 32])).toEqual([0, 0, rt.texId]);
      expect(first.commands.at(-1)?.slice(0, 3)).toEqual([CMD_KIND_DRAW_INDEXED, 1, rt.texId]);
      expect(commits).toEqual(["mirror", "canvas"]);
      expect(render.lastFrameOffscreenWrites).toBe(1);
      set(candidate);
      render.onPresented(candidate, () => commits.push("refresh"));
      expect(render.targetViewForFrame(texture)).toBe(target);
      device.result = 1;
      expect(draw().views).toHaveLength(1);
      expect(render.targetViewForFrame(texture)).toBe(target);
      device.result = 0;
      expect(draw().views).toHaveLength(1);
      expect(render.lastFrameOffscreenWrites).toBe(0);
      expect(render.targetViewForFrame(texture)).toBe(candidate);
      device.result = -2;
      expect(draw().views).toHaveLength(2);
      expect(render.lastFrameOffscreenWrites).toBe(0);
      expect(render.displayedTarget(texture)).toBe(target);
      expect(commits).toEqual(["mirror", "canvas"]);
      device.result = 0;
      expect(draw().views).toHaveLength(2);
      expect(render.displayedTarget(texture)).toBe(candidate);
      expect(commits).toEqual(["mirror", "canvas", "refresh"]);
      set(target, 0);
      expect(draw().views).toHaveLength(1);
      const resized = view3D({ ...target, viewport: { ...target.viewport, width: 200 } });
      set(resized, 0);
      device.result = -2;
      draw();
      expect(render.displayedTarget(texture)).toBeUndefined();
      device.result = 0;
      expect(draw().views).toHaveLength(2);
      expect(render.textureSize(texture)).toEqual({ width: 200, height: 64 });
      expect(render.displayedTarget(texture)).toBe(resized);
      const initial = app.world.snapshot();
      app.world.restore(initial);
      expect(draw().views).toHaveLength(2);
      expect(draw().views).toHaveLength(1);
      expect(fake.renderTargetCreates.map((t) => t.w)).toEqual([1, 128, 200]);
      expect([...fake.textures.values()].filter((t) => t.isRt).length).toBe(1);
      return fake.textures;
    }),
  );
  expect(textures.size).toBe(0);
});

test("2D cameras consume earlier writers, skip their own image and reject reads from later targets", () =>
  runTest(
    Effect.gen(function* () {
      const { assets, app, render, draw, fake } = yield* setup();
      const a = targetTexture(assets, "source");
      const b = targetTexture(assets, "monitor");
      yield* assets.whenLoaded([a, b]);
      const feed = app.world.spawn();
      addTransform(app.world, feed);
      app.world.add(feed, Sprite, { texture: a });
      const first = { view: main, texture: a, everyFrames: 1, clearAlpha: 1 };
      const second = { view: flat, texture: b, everyFrames: 1, clearAlpha: 0.5 };
      render.setViews([flat], [first, second]);
      const { commands } = draw();
      const ids = fake.renderTargetCreates.filter((t) => t.w === 640).map((t) => t.texId);
      const writes = commands.filter((cmd) => cmd[0] === CMD_KIND_SET_RENDER_TARGET);
      expect(writes.map((cmd) => cmd[1])).toEqual([...ids, 0]);
      expect(writes[1]![2]).toBe(packRgbaU32(flat.clearColor, 0.5));
      expect(
        commands.filter((cmd) => cmd[0] === CMD_KIND_DRAW_INDEXED).map((cmd) => cmd[2]),
      ).toEqual([ids[0], ids[0]]);
      expect(render.lastFrameOffscreenWrites).toBe(2);
      render.setViews([flat], [second, { ...first, everyFrames: 0 }]);
      expect(draw).toThrow(/later/);
      render.setViews([flat], [second, first]);
      expect(draw).toThrow(/later/);
      expect(fake.submits).toHaveLength(1);
      expect(() => render.setViews([flat], [first, first])).toThrow(/duplicate/);
      render.setViews([flat], [{ ...first, view: flat }]);
      expect(draw().commands.filter((cmd) => cmd[0] === CMD_KIND_DRAW_INDEXED)).toHaveLength(1);
    }),
  ));

test("a shape skips its own target as a source and rejects it as a material input", () =>
  runTest(
    Effect.gen(function* () {
      const { assets, app, render, draw } = yield* setup();
      const texture = targetTexture(assets, "shape");
      const shader = shaderHandle(
        assets,
        defineShader({
          name: "mask",
          uniforms: {},
          fragment: "vec4 effect(vec2 uv) { return source(uv) * map(uv); }",
        }),
      );
      yield* assets.whenLoaded([texture, shader]);
      const shape = app.world.spawn();
      addTransform(app.world, shape);
      app.world.add(shape, Primitive2D, { texture });
      render.setViews([flat], [{ view: flat, texture, everyFrames: 1, clearAlpha: 1 }]);
      expect(draw().commands.filter((cmd) => cmd[0] === CMD_KIND_DRAW_INDEXED)).toHaveLength(1);
      app.world.setField(shape, Primitive2D, "texture", 0);
      app.world.add(shape, Material, { shader, map: texture });
      expect(draw).toThrow(/Material.map cannot read writing attachment/);
    }),
  ));

test("a selected instance reuses its color draw and stays local to the admitted camera", () =>
  runTest(
    Effect.gen(function* () {
      const { world, render, draw, spawn } = yield* setup();
      const a = spawn(-3, -1);
      const b = spawn(-3, 1);
      world.add(a, Primitive3D);
      world.add(b, Primitive3D);
      world.add(b, Outline3D, { color: 0x00ff00, widthPixels: 2.5, occludedOpacity: 0.25 });
      render.setViews([main, view3D({ ...main, layerMask: 2 })]);
      const { commands, draws, floats, words } = draw();
      expect(draws.map((entry) => entry[3])).toEqual([2]);
      const ends = commands.filter(([kind]) => kind === CMD_KIND_END_SPATIAL);
      expect(ends[1]!.slice(1)).toEqual([0, 0, 0, 0, 0]);
      expect(ends[0]!.slice(2)).toEqual([1, 1, 2, 0]);
      const palette = ends[0]![1]! * 4;
      expect(Array.from(floats.slice(palette, palette + 6))).toEqual([0, 1, 0, 2.5, 1, 0.25]);
      const instance = words[palette + 8]!;
      expect(instance).toBe(draws[0]![2]! + 1);
      expect(floats[instance * 16 + 3]).toBe(1);
      world.remove(b, Outline3D);
      expect(
        draw()
          .commands.filter(([kind]) => kind === CMD_KIND_END_SPATIAL)
          .map((cmd) => cmd[1]),
      ).toEqual([0, 0]);
    }),
  ));

test("direct part selections diagnose missing targets while subtrees skip untagged members", async () => {
  const path = "ramp.glb";
  const ramp = await modelPacket(path, "../../../../tools/media/tests/fixtures/gangway.glb");
  await runTest(
    Effect.gen(function* () {
      const { world, spawn, assets, draw } = yield* setup({ [path]: ramp });
      const source = assets.byPath("model3d", path);
      yield* assets.whenLoaded([source]);
      const root = spawn(-3);
      world.add(root, Primitive3D);
      world.add(root, Outline3D, { part: "rail" });
      expect(draw).toThrow(/Outline3D.part.*Model3D/);
      world.setField(root, Outline3D, "scope", "subtree");
      const child = spawn(0);
      world.add(child, Model3D, { source });
      world.relate(child, ChildOf, root);
      const end = draw().commands.find(([kind]) => kind === CMD_KIND_END_SPATIAL)!;
      expect(end[1]).toBe(0);
      world.add(child, Outline3D, { part: "rail" });
      expect(draw).toThrow(/ramp.glb Outline3D.part.*rail/);
      world.remove(child, Outline3D);
      world.setField(root, Outline3D, "part", "");
      expect(
        draw()
          .commands.find(([kind]) => kind === CMD_KIND_END_SPATIAL)!
          .slice(2, 4),
      ).toEqual([1, 2]);
    }),
  );
});

test("a named selection follows the active model and releases its entity slot", async () => {
  const { openModel } = await import("../../../tools/media/src/models/compile");
  const bytes = await Bun.file(
    new URL("../../../tools/media/tests/fixtures/gangway.glb", import.meta.url),
  ).bytes();
  const { io, document, root } = await openModel(bytes);
  const primitive = root.listMeshes()[0]!.listPrimitives()[0]!;
  const tagged = async (path: string, start: number) => {
    primitive.setExtras({ taktenParts: [{ part: "rail", start, count: 3 }] });
    return modelPacket(path, await io.writeBinary(document));
  };
  const files = {
    "slope.glb": await tagged("slope.glb", 0),
    "stairs.glb": await tagged("stairs.glb", 3),
    "plain.glb": await modelPacket("plain.glb", bytes),
  };
  await runTest(
    Effect.gen(function* () {
      const { world, spawn, assets, draw } = yield* setup(files);
      const slope = assets.byPath("model3d", "slope.glb");
      const stairs = assets.byPath("model3d", "stairs.glb");
      const plain = assets.byPath("model3d", "plain.glb");
      yield* assets.whenLoaded([slope, stairs, plain]);
      world.add(spawn(-3, -1), Model3D, { source: slope });
      const selected = spawn(-3, 1);
      world.add(selected, Model3D, { source: slope });
      world.add(selected, Outline3D, { part: "rail" });
      const check = (start: number) => {
        const { commands, draws, floats, words } = draw();
        const end = commands.find(([kind]) => kind === CMD_KIND_END_SPATIAL)!;
        expect(end.slice(2, 4)).toEqual([1, 1]);
        const span = (end[1]! + 2) * 4;
        expect(Array.from(words.slice(span + 2, span + 4))).toEqual([start, 3]);
        expect(floats[words[span]! * 16 + 3]).toBe(1);
        return draws;
      };
      expect(check(0).map((cmd) => cmd[3])).toEqual([2]);
      world.setField(selected, Model3D, "source", stairs);
      check(3);
      world.setField(selected, Model3D, "source", plain);
      expect(draw).toThrow(/plain.glb Outline3D.part.*rail/);
      world.destroyImmediate(selected);
      world.add(spawn(-3, 1), Model3D, { source: slope });
      expect(draw().commands.find(([kind]) => kind === CMD_KIND_END_SPATIAL)![1]).toBe(0);
    }),
  );
});

test("outline work is charged only for selected opaque surfaces at the camera's physical size", () =>
  runTest(
    Effect.gen(function* () {
      const { world, render, draw, spawn } = yield* setup();
      const actor = spawn(-3);
      world.add(actor, Primitive3D);
      world.add(actor, Surface3D, { alphaMode: "mask" });
      const cost = () => {
        render.requestFrameDiagnostic();
        draw();
        return render.consumeFrameDiagnostic()!.resources!.views[0]!;
      };
      const idle = cost();
      const pixels = idle.physicalWidth * idle.physicalHeight;
      world.add(actor, Outline3D, { widthPixels: 1 });
      expect(cost()).toMatchObject({
        draws: idle.draws + 1,
        passes: idle.passes + 1,
        intermediateBytes: idle.intermediateBytes + 8 * pixels,
        depthBytes: idle.depthBytes! + 4 * pixels,
      });
      world.setField(actor, Outline3D, "widthPixels", 8);
      expect(cost()).toMatchObject({
        draws: idle.draws + 4,
        passes: idle.passes + 4,
        intermediateBytes: idle.intermediateBytes + 12 * pixels,
      });
      world.setField(actor, Surface3D, "alphaMode", "blend");
      expect(cost()).toMatchObject({
        draws: idle.draws,
        passes: idle.passes,
        intermediateBytes: idle.intermediateBytes,
      });
    }),
  ));

async function outfitPacket(path: string, optional = false) {
  const { openModel } = await import("../../../tools/media/src/models/compile");
  const { io, document, root } = await openModel(
    await Bun.file(new URL("../../../tools/media/tests/fixtures/Fox.glb", import.meta.url)).bytes(),
  );
  const primitive = root.listMeshes()[0]!.listPrimitives()[0]!;
  primitive.setExtras({
    taktenParts: optional
      ? [
          {
            part: "pack",
            start: 0,
            count: primitive.getAttribute("POSITION")!.getCount(),
            requires: 1,
          },
        ]
      : [
          { part: "shirt", start: 0, count: 3, coveredBy: 1 },
          { part: "coat", start: 3, count: 6, requires: 1 },
          { part: "straps", start: 9, count: 3, requires: 2 },
        ],
  });
  return modelPacket(path, await io.writeBinary(document));
}

test("native outfit views share vertex storage, keep poses and remap visible outline ranges", async () => {
  const path = "outfit.glb";
  const packet = await outfitPacket(path);
  const released = await runTest(
    Effect.gen(function* () {
      const { world, assets, spawn, meshes, draw, spatial, render } = yield* setup({
        [path]: packet,
      });
      const initial = meshes.size;
      const source = assets.asset("model3d", path);
      yield* assets.whenLoaded([source]);
      const ready = Array.from(meshes.keys());
      expect(ready.length - initial).toBe(4);
      const actor = spawn(-100);
      world.add(actor, Model3D, { source });
      world.add(actor, ModelAnimation3D, { clip: "Walk", playing: false, seconds: 0.3 });
      world.add(actor, Outline3D, { part: "straps" });
      const capture = () => spatial.modelSurface(world, actor, { alpha: 1, space: "local" });
      const held = capture();
      const location = held.attach(0.3, 0.1, 0.2);
      const position = held.at(location);
      const base = draw();
      const body = meshes.get(base.draws[0]![1]!)!;
      const palette = (frame: ReturnType<typeof draw>) => {
        const start = frame.floats[frame.draws[0]![2]! * 16 + 13]! * 4;
        return frame.floats.slice(start, start + 24 * 12);
      };
      const pose = palette(base);
      for (const outfit of [2, 3, 1, 0, 3, 2]) {
        world.setField(actor, Model3D, "outfit", outfit);
        const result = draw();
        expect(result.draws).toHaveLength(1);
        const mesh = meshes.get(result.draws[0]![1]!)!;
        expect(mesh.vertices).toBe(body.vertices);
        expect(mesh.indexCount).toBe(
          body.indexCount + 3 * Number(!!(outfit & 1)) + 3 * Number(!!(outfit & 2)),
        );
        expect(palette(result)).toEqual(pose);
        const end = result.commands.find(([kind]) => kind === CMD_KIND_END_SPATIAL)!;
        if (outfit & 2) {
          const span = (end[1]! + 2) * 4;
          expect(Array.from(result.words.slice(span + 2, span + 4))).toEqual([
            outfit & 1 ? 6 : 3,
            3,
          ]);
        } else expect(end[1]).toBe(0);
        expect(() => capture().at(location)).toThrow("stale");
      }
      expect(held.at(location)).toEqual(position);
      expect([...meshes.keys()]).toEqual(ready);
      render.setViews([main, view3D({ ...main, seat: 1 })]);
      const two = draw();
      expect(two.draws).toHaveLength(2);
      expect(two.draws[0]![1]).toBe(two.draws[1]![1]);
      const offsets = two.draws.map((d) => two.floats[d[2]! * 16 + 13]!);
      expect(offsets[0]).toBeGreaterThan(0);
      expect(offsets[0]).toBe(offsets[1]);
      world.remove(actor, ModelAnimation3D);
      expect(meshes.get(draw().draws[0]![1]!)!.indexCount).toBe(body.indexCount + 3);
      world.setField(actor, Model3D, "outfit", 4);
      expect(() => capture()).toThrow("Model3D.outfit");
      return meshes;
    }),
  );
  expect(released.size).toBe(0);
});

test("a completely hidden outfit batch submits no draws or empty index upload", async () => {
  const path = "piece.glb";
  const packet = await outfitPacket(path, true);
  await runTest(
    Effect.gen(function* () {
      const { assets, world, spawn, meshes, draw, spatial } = yield* setup({ [path]: packet });
      const prior = meshes.size;
      const source = assets.asset("model3d", path);
      yield* assets.whenLoaded([source]);
      expect(meshes.size).toBe(prior + 1);
      const actor = spawn(-100);
      world.add(actor, Model3D, { source });
      expect(draw().draws).toHaveLength(0);
      expect(() => spatial.modelSurface(world, actor, { alpha: 1 })).toThrow(
        "missing model surface",
      );
      world.setField(actor, Model3D, "outfit", 1);
      expect(draw().draws).toHaveLength(1);
      world.setField(actor, Model3D, "outfit", 0);
      expect(draw().draws).toHaveLength(0);
    }),
  );
});

test("a failed native outfit upload releases preceding views before retry", async () => {
  const path = "candidate.glb";
  const packet = await outfitPacket(path);
  await runTest(
    Effect.gen(function* () {
      const { assets, device, meshes } = yield* setup({ [path]: packet });
      setLogLevel("engine.assets", null);
      yield* Effect.addFinalizer(() => Effect.sync(() => setLogLevel("engine.assets", undefined)));
      const before = [...meshes.keys()];
      device.rejectIndexUpload = 2;
      const source = assets.asset("model3d", path);
      const fault = yield* Effect.flip(assets.whenLoaded([source]));
      expect(fault.message).toContain("upload indices");
      expect([...meshes.keys()]).toEqual(before);
      yield* assets.whenLoaded([source]);
      expect(meshes.size).toBe(before.length + 4);
    }),
  );
});

test("a prepared animated GLB shares geometry across poses and preserves detached surface samples", async () => {
  const path = "fox.glb";
  const fox = await modelPacket(path, "../../../../tools/media/tests/fixtures/Fox.glb");
  const meshes = await runTest(
    Effect.gen(function* () {
      const { render, spatial, app, assets, world, spawn, last, meshes } = yield* setup({
        [path]: fox,
      });
      const lease = yield* render.prepare({
        variants: [
          { kind: "model", path, id: "actor", revision: "1", passes: ["color", "shadow"] },
        ],
      });
      expect(lease.inspect()).toMatchObject({
        kind: "ready",
        evidence: [{ id: "actor", backend: "webgpu" }],
      });
      const source = assets.declare("model3d", path);
      const camera = spawn(0);
      world.add(camera, Camera3D, { far: 500 });
      const spawnFox = (seconds: number) => {
        const id = spawn(-100);
        world.add(id, Model3D, { source, edgeShadow: true });
        world.add(id, ModelAnimation3D, { clip: "Walk", seconds, playing: false });
        world.add(id, SurfaceOverride3D, { fields: SurfaceField.Tint, tint: 0xff0000 });
        return id;
      };
      const a = spawnFox(0);
      const b = spawnFox(0.3);
      world.add(b, Outline3D);
      app.frame(0);
      const { commands, draws, floats, words } = last();
      expect(draws.map((d) => d[3])).toEqual([2]);
      const instance = draws[0]![2]! * 16;
      const first = floats[instance + 13]! * 4,
        second = floats[instance + 29]! * 4;
      const end = commands.find(([kind]) => kind === CMD_KIND_END_SPATIAL)!;
      const selected = words[(end[1]! + end[2]! * 2) * 4]!;
      expect(floats[selected * 16 + 13]! * 4).toBe(second);
      expect(floats[instance + 15]! & 2).toBe(2);
      expect(first).toBeGreaterThan(0);
      expect(second).toBeGreaterThan(first);
      expect(floats.slice(first, second)).not.toEqual(
        floats.slice(second, second + second - first),
      );
      const base = draws[0]![4]! / 4;
      expect(floats[base + 1]).toBe(0);
      const capture = (id: typeof a) =>
        spatial.modelSurface(world, id, { alpha: 1, slot: "fox_material" });
      const surface = capture(a);
      const location = surface.attach(0.35, 0.2, 0.7);
      const point = surface.at(location);
      expect(() => capture(b).at(location)).toThrow(/stale/);
      world.setField(a, ModelAnimation3D, "seconds", 0.3);
      app.frame(0);
      expect(capture(a).at(location).position).not.toEqual(point.position);
      expect(surface.at(location)).toEqual(point);
      world.setField(b, SurfaceOverride3D, "tint", 0x00ff00);
      app.frame(0);
      expect(last().draws.map((d) => d[3])).toEqual([1, 1]);
      const saved = app.world.snapshot();
      app.world.restore(saved);
      expect(() => capture(a).at(location)).toThrow(/stale/);
      render.setQuality("medium");
      expect(lease.inspect().kind).toBe("invalidated");
      return meshes;
    }),
  );
  expect(meshes.size).toBe(0);
});

test("removing a never-drawn Model3D invalidates the generation of captured locations", async () => {
  const path = "plate.glb";
  const plate = await modelPacket(path, "../../../render-pixi/pixels/fixtures/vfx/fx/plate.glb");
  await runTest(
    Effect.gen(function* () {
      const { assets, spatial, world, spawn } = yield* setup({ [path]: plate });
      const source = assets.byPath("model3d", path);
      yield* assets.whenLoaded([source]);
      const entity = spawn(-3);
      const capture = () =>
        spatial.modelSurface(world, entity, { alpha: 1, space: "local", slot: "Shell" });
      world.add(entity, Model3D, { source, visible: false });
      const location = capture().attach(0.2, 0.25, 0.25);
      expect(capture().at(location).position.x).toBeFinite();
      world.remove(entity, Model3D);
      world.add(entity, Model3D, { source, visible: false });
      expect(() => capture().at(location)).toThrow(/stale/);
      world.destroyImmediate(entity);
    }),
  );
});

test("identical authored surfaces share a batch and diverge on field edits", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, draw } = yield* setup();
      const ids = Array.from({ length: 6 }, () => {
        const id = spawn(-3);
        world.add(id, Primitive3D);
        world.add(id, Surface3D, { color: 0xcc4422 });
        return id;
      });
      for (let i = 0; i < 3; i++) world.add(spawn(-2), Billboard3D, { width: i + 1, height: 1 });
      expect(draw().draws.map((d) => d[3])).toEqual([6, 3]);
      world.setField(ids[2]!, Surface3D, "opacity", 0.25);
      const split = draw();
      expect(split.draws.map((d) => d[3])).toEqual([5, 1, 3]);
      expect(split.floats[split.draws[1]![4]! / 4 + 3]).toBe(0.25);
    }),
  ));

const shader = {
  name: "pulse",
  sourceFile: "pulse.shader.wgsl",
  sourceHash: "1",
  lighting: "unlit",
  reads: [],
  uniforms: { gain: "float" },
  spatial: { stage: "opaque", uv: true, normal: false, color: false, depth: false, map: false },
  wgsl: "fn taktenSurface(uv:vec2f, p:vec3f, basis:mat3x3f, n:vec3f, d:vec3f, px:vec2f, size:vec2f, t:f32, gain:f32) -> vec4f { return vec4f(gain); }",
  fragment: "precision highp float;",
} as const;

test("rejected writers leave the pipeline cache cold and valid samples reach the material", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, draw, spatial, programs, device } = yield* setup();
      const entity = spawn(-4);
      const owner = { world: "presentation", entity } as const;
      world.add(entity, Primitive3D);
      world.add(entity, Surface3D, { shader: surfaceHandle(shader) });
      const invalid = {
        ...shader,
        sourceHash: "bad",
        lighting: "pbr",
        reads: ["opaqueColor"],
        spatial: { ...shader.spatial, color: true },
      } as const;
      const count = programs.length;
      expect(() => spatial.bindUniforms(owner, invalid)).toThrow(/PBR/);
      expect(programs).toHaveLength(count);
      device.prepareResult = -1;
      expect(() => spatial.bindUniforms(owner, shader)).toThrow(/prepare/);
      device.prepareResult = 0;
      const writer = spatial.bindUniforms(owner, shader);
      writer.set("gain", 0.4);
      writer.commit({ time: 0.75 });
      const { words, floats, draws } = draw();
      const at = draws[0]![4]! / 4;
      expect(words[at + 40]).toBe(surfaceHandle(shader));
      expect(floats[at + 22]).toBe(0.75);
      expect(floats[at + 48]).toBeCloseTo(0.4);
      world.remove(entity, Surface3D);
      expect(writer.isCurrent()).toBe(false);
      expect(() => writer.commit()).toThrow(/stale/);
    }),
  ));

test("a baked sun cannot sample its camera's writing attachment", () =>
  runTest(
    Effect.gen(function* () {
      const { render, assets, world, sun, draw, fake } = yield* setup();
      const texture = targetTexture(assets, "shadow");
      yield* assets.whenLoaded([texture]);
      const light = sun();
      world.set(light, Transform3D, { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
      world.set(light, Light3D, { bakedShadow: texture, layer: 1 });
      render.setViews([main], [{ view: main, texture, everyFrames: 1, clearAlpha: 1 }]);
      expect(draw).toThrow(/Light3D.bakedShadow cannot read writing attachment/);
      expect(fake.submits).toHaveLength(0);
      expect(render.displayedTarget(texture)).toBeUndefined();
    }),
  ));

test("a surface program cannot sample the target it is drawing into", () =>
  runTest(
    Effect.gen(function* () {
      const { render, assets, spawn, world, spatial, draw, fake } = yield* setup();
      const texture = targetTexture(assets, "feedback");
      yield* assets.whenLoaded([texture]);
      const source = {
        ...shader,
        sourceHash: "sample",
        reads: ["map"],
        spatial: { ...shader.spatial, map: true },
        wgsl: "fn taktenSurface(uv:vec2f, p:vec3f, basis:mat3x3f, n:vec3f, d:vec3f, px:vec2f, size:vec2f, t:f32, image:texture_2d<f32>, s:sampler, gain:f32) -> vec4f { return textureSample(image, s, uv) * gain; }",
      } as const;
      const entity = spawn(-3);
      world.add(entity, Primitive3D);
      world.add(entity, Surface3D, { shader: surfaceHandle(source), texture });
      const writer = spatial.bindUniforms({ world: "presentation", entity }, source);
      writer.commit({ uniforms: { gain: 1 } });
      render.setViews([main], [{ view: main, texture, everyFrames: 1, clearAlpha: 1 }]);
      expect(draw).toThrow(/pulse.shader.wgsl.*writing attachment/);
      expect(fake.submits).toHaveLength(0);
      expect(render.displayedTarget(texture)).toBeUndefined();
      render.setViews([main], [{ view: flat, texture, everyFrames: 1, clearAlpha: 1 }]);
      const { draws, words } = draw();
      expect(words[draws[0]![4]! / 4 + 32]).toBe(render.resolveTexture(texture)?.texId);
    }),
  ));

test("the cutaway fallback is checked on group match even when the focus misses the mesh", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, draw, spatial, render } = yield* setup();
      const entity = spawn(-5);
      world.add(entity, Primitive3D);
      world.add(entity, Cutaway3D, { mode: "stencil" });
      const camera = spawn(0);
      world.add(camera, Camera3D);
      render.setViews([view3D({ ...main, camera, cameraWorld: world })]);
      spatial.setCutaway(
        { world: "presentation", entity: camera, seat: 0 },
        {
          groups: 1,
          at: { x: 200, y: 0, z: -20 },
          radiusPixels: 10,
          fadeSeconds: 0,
        },
      );
      expect(draw).toThrow(/stencil/);
      world.setField(entity, Cutaway3D, "fallback", "dither");
      expect(draw().draws).toHaveLength(1);
    }),
  ));

const rows = {
  count: 4,
  worldPosition: (row: number) => ({ x: row - 1.5, y: 0, z: -4 }),
  value(key: string, row: number) {
    if (key === "color") return 0x990000 + row * 0x1000;
    if (key === "tile") return row;
    if (key === "segment") return Math.floor(row / 2);
    return 0;
  },
};

test("particle light inspection follows a logical birth across compacted rows and rejects a replaced binding", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, draw } = yield* setup();
      const ids = [8, 11];
      const emit = () =>
        bindParticles3D(app, { ...rows, emitter: "embers", birthId: (row) => ids[row]! }, [
          { kind: "light", limit: 2, range: 4, intensity: 2 },
        ]);
      const sample = () => {
        const request = render.requestFrameDiagnostic(undefined, {});
        draw();
        return request.consume()!.spatial!.views[0]!.lighting!.lights.filter((l) => l.domain === 2);
      };
      const release = emit();
      const initial = sample();
      expect(initial).toHaveLength(2);
      expect(new Set(initial.map((l) => l.birth))).toEqual(new Set([8, 11]));
      ids[0] = 11;
      ids[1] = 17;
      const next = sample();
      expect(next.find((l) => l.birth === 11)).toMatchObject({
        entity: initial[0]!.entity,
        birth: 11,
        emitter: "embers",
      });
      release();
      emit();
      expect(sample()[0]!.entity).not.toBe(initial[1]!.entity);
    }),
  ));

test("particle streams contain quads, disjoint trails, beams, soft depths and bounded lights", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, draw } = yield* setup();
      const release = bindParticles3D(app, rows, [
        { kind: "quad", color: "color", softDepthRange: 1.25 },
        { kind: "ribbon", width: 0.25, segment: "segment" },
        { kind: "beam", width: 0.1, to: { x: 0, y: 1, z: -4 } },
        { kind: "light", limit: 2, range: 4, intensity: 2 },
      ]);
      const request = render.requestFrameDiagnostic();
      const { views, words, floats, draws } = draw();
      const report = request.consume()!.spatial!;
      expect(report.particleOutputs).toEqual({
        particles: 4,
        trailPoints: 4,
        lights: 2,
        layers: [
          { kind: "quad", layer: 0, requested: 4, admitted: 4 },
          { kind: "ribbon", layer: 0, requested: 4, admitted: 4 },
          { kind: "beam", layer: 0, requested: 4, admitted: 4 },
          { kind: "light", layer: 0, requested: 4, admitted: 2, reason: "limit" },
        ],
      });
      expect(report.views[0]!.surfaces?.particles).toBe(9);
      const at = views[0]![1]! / 4;
      expect(words[at + 43]).toBe(2);
      expect(floats[at + 64 + 7]).toBe(3);
      const streams = draws.filter((cmd) => cmd[1]! >= 0x80000000);
      expect(streams.map((cmd) => words[cmd[1]! - 0x80000000 + 1]).sort((a, b) => a! - b!)).toEqual(
        [12, 24],
      );
      const soft = streams.find((cmd) => cmd[5]! & 64)!;
      expect(floats[soft[4]! / 4 + 41]).toBeCloseTo(1.25);
      expect(draws.filter((cmd) => cmd[1]! < 0x80000000).reduce((n, d) => n + d[3]!, 0)).toBe(4);
      release();
      expect(draw().draws).toHaveLength(0);
    }),
  ));

test("soft depth is shared per camera and the tier limit leaves regular particles visible", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, draw } = yield* setup();
      const cancel = bindParticles3D(app, rows, [
        { kind: "billboard", softDepthRange: 0.5 },
        { kind: "quad", softDepthRange: 0.25 },
      ]);
      render.setQuality("low");
      render.setViews([main, view3D({ ...main, seat: 1 }), view3D({ ...main, seat: 2 })]);
      const sample = () => {
        const request = render.requestFrameDiagnostic();
        draw();
        return request.consume()!;
      };
      const frame = sample();
      const low = frame.spatial!.views;
      expect(low.map((v) => v.captures)).toEqual([1, 1, 0]);
      expect(low.map((v) => v.surfaces?.particles)).toEqual([8, 8, 8]);
      expect(low[2]!.skippedSceneInputs).toEqual(["softParticles"]);
      expect(frame.resources!.views.map((view) => view.reasons)).toEqual([
        [],
        [],
        ["softParticles"],
      ]);
      render.setQuality("high");
      expect(sample().spatial!.views.map((v) => v.captures)).toEqual([1, 1, 1]);
      cancel();
      expect(sample().spatial!.views.map((v) => v.captures)).toEqual([0, 0, 0]);
    }),
  ));

test("per-particle mesh tint and atlas cells respect the remaining drawable budget", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, draw, assets } = yield* setup();
      render.effectUsage.batches = effectLimits.high.batches - 2;
      const release = bindParticles3D(app, rows, [{ kind: "mesh", color: "color" }]);
      const request = render.requestFrameDiagnostic();
      expect(draw().draws).toHaveLength(2);
      expect(request.consume()!.spatial!.particleOutputs?.layers).toEqual([
        { kind: "mesh", layer: 0, requested: 4, admitted: 2, reason: "batches" },
      ]);
      release();
      const texture = targetTexture(assets, "sheet");
      yield* assets.whenLoaded([texture]);
      bindParticles3D(app, rows, [
        { kind: "mesh", texture, flipbookCols: 2, flipbookRows: 2, flipbookFrame: "tile" },
      ]);
      const { draws, floats } = draw();
      expect(draws.map((d) => Array.from(floats.slice(d[4]! / 4 + 48, d[4]! / 4 + 52)))).toEqual([
        [2, 2, 1, 0],
        [2, 2, 3, 0],
      ]);
    }),
  ));

test("a camera component with a frozen destination refreshes only after a real publication or a new generation", () =>
  runTest(
    Effect.gen(function* () {
      const { app, assets, render, world, spawn, last, fake } = yield* setup();
      const texture = targetTexture(assets, "portrait");
      yield* assets.whenLoaded([texture]);
      const mainCamera = spawn(0);
      world.add(mainCamera, Camera3D);
      const camera = spawn(0);
      world.add(camera, Camera3D, { clearColor: 0x00ff00 });
      world.add(camera, RenderTarget2D, {
        texture,
        width: 120,
        height: 80,
        everyFrames: 0,
        clearAlpha: 0,
      });
      const id = spawn(-5);
      world.add(id, Primitive3D);
      app.frame(0);
      const original = render.displayedTarget(texture);
      expect(original?.camera).toBe(camera);
      expect(original?.cameraWorld).toBe(world);
      expect(last().views.map((cmd) => cmd.slice(4))).toEqual([
        [120, 80],
        [640, 480],
      ]);
      const id1 = render.resolveTexture(texture)!.texId;
      world.setField(camera, Camera3D, "clearColor", 0x0000ff);
      app.frame(0);
      expect(last().views).toHaveLength(1);
      expect(render.displayedTarget(texture)).toBe(original);
      world.setField(camera, RenderTarget2D, "everyFrames", 1);
      app.frame(0);
      expect(render.displayedTarget(texture)?.clearColor).toBe(0x0000ff);
      world.remove(camera, RenderTarget2D);
      app.frame(0);
      expect(render.displayedTarget(texture)).toBeUndefined();
      assets.advance(2);
      assets.advance(2);
      assets.releaseUnused(1);
      expect(fake.textures.has(id1)).toBe(false);
      world.add(camera, RenderTarget2D, { texture, width: 120, height: 80, everyFrames: 0 });
      yield* assets.whenLoaded([texture]);
      app.frame(0);
      expect(render.resolveTexture(texture)?.texId).not.toBe(id1);
      expect(render.displayedTarget(texture)?.camera).toBe(camera);
      expect(render.lastFrameOffscreenWrites).toBe(1);
    }),
  ));

test("a glyph atlas wrap publishes each spatial shader once and preserves a held target", () =>
  runTest(
    Effect.gen(function* () {
      const { world, spawn, assets, render, draw, device, fake } = yield* setup();
      const texture = targetTexture(assets, "thumbnail");
      const shader = shaderHandle(
        assets,
        defineShader({
          name: "copy",
          uniforms: {},
          fragment: "vec4 effect(vec2 uv) { return source(uv); }",
        }),
      );
      yield* assets.whenLoaded([texture, shader]);
      const camera = spawn(0);
      world.add(camera, Camera3D);
      world.add(camera, PostShader, { shader });
      const canvas = view3D({ ...main, camera, cameraWorld: world });
      const target = view3D({ ...canvas, viewport: { ...viewport, width: 140, height: 100 } });
      render.setViews([canvas], [{ view: target, texture, everyFrames: 2, clearAlpha: 0.25 }]);
      let emits = 0,
        commits = 0;
      render.addContributor({
        collect(_a, _dt, emit) {
          emit({
            layer: 1,
            zIndex: 0,
            ySort: 0,
            tie: 0,
            emit() {
              if (emits++ === 0) device.generation++;
            },
          });
        },
      });
      render.onPresented(target, () => commits++);
      render.requestFrameDiagnostic();
      const first = draw();
      expect(emits).toBe(2);
      expect(commits).toBe(1);
      expect(fake.submits).toHaveLength(1);
      expect(render.lastFrameOffscreenWrites).toBe(1);
      const ids = fake.renderTargetCreates.map((t) => t.texId);
      expect(
        first.commands.filter((cmd) => cmd[0] === CMD_KIND_SET_RENDER_TARGET).map((cmd) => cmd[1]),
      ).toEqual([ids[1], 0]);
      for (const view of render.consumeFrameDiagnostic()!.spatial!.views) {
        expect(view.quality!.effects).toEqual([{ kind: "shader", status: "applied" }]);
        expect(view.draws).toBe(4);
      }
      expect(draw().views).toHaveLength(1);
      expect(draw().views).toHaveLength(2);
      expect(fake.renderTargetCreates).toHaveLength(2);
      render.setViews([canvas]);
      render.requestFrameDiagnostic();
      draw();
      expect(render.consumeFrameDiagnostic()!.spatial!.views).toHaveLength(1);
      world.remove(camera, PostShader);
      render.requestFrameDiagnostic();
      draw();
      expect(render.consumeFrameDiagnostic()!.spatial!.views[0]).toMatchObject({
        quality: { effects: [] },
        draws: 2,
      });
    }),
  ));

test("the last color view releases a skinned detail only after all cameras leave it", async () => {
  const file = "../../../../tools/media/tests/fixtures/Fox.glb";
  const coarse = await modelPacket("coarse.glb", file);
  const fine = await modelPacket("detail.glb", file);
  await runTest(
    Effect.gen(function* () {
      const { world, spawn, assets, render, draw, meshes, device } = yield* setup({
        "coarse.glb": coarse,
        "detail.glb": fine,
      });
      const base = assets.byPath("model3d", "coarse.glb");
      const source = assets.byPath("model3d", "detail.glb");
      yield* assets.whenLoaded([base, source]);
      const actor = spawn(-100);
      world.set(actor, Transform3D, { scaleX: 0.01, scaleY: 0.01, scaleZ: 0.01 });
      world.add(actor, Model3D, { source });
      world.add(actor, ModelAnimation3D, { clip: "Walk", playing: false, seconds: 0.3 });
      world.add(actor, VisibilityRange3D, { base, minimumDistance: 10, residence: 2 });
      const near = view3D({ ...main, seat: 1, pose: { ...main.pose, m23: -95 } });
      const far = view3D({ ...main, seat: 1 });
      render.setViews([near, main]);
      const both = draw();
      const exact = both.draws[0]![1]!;
      const fallback = both.draws[1]![1]!;
      expect(exact).not.toBe(fallback);
      for (const cmd of both.draws) expect(both.floats[cmd[2]! * 16 + 13]).toBeGreaterThan(0);
      render.setViews([main, far]);
      device.result = -2;
      expect(draw().draws.map((d) => d[1])).toEqual([fallback, exact]);
      device.result = 0;
      expect(draw().draws.map((d) => d[1])).toEqual([fallback, exact]);
      expect(draw().draws.map((d) => d[1])).toEqual([fallback, fallback]);
      for (let i = 0; i < 3; i++) {
        assets.advance(2);
        draw();
      }
      assets.releaseUnused(1);
      expect(assets.status(source).state).toBe("released");
      expect(meshes.has(exact)).toBe(false);
      expect(meshes.has(fallback)).toBe(true);
      render.setViews([near]);
      expect(draw().draws[0]![1]).toBe(fallback);
      yield* assets.whenLoaded([source]);
      const replacement = draw().draws[0]![1]!;
      expect(replacement).not.toBe(fallback);
      world.destroyImmediate(actor);
      // A scene change can prepare its replacement before another camera renders.
      for (let i = 0; i < 3; i++) {
        assets.advance(2);
        yield* render.prepare();
      }
      assets.releaseUnused(1);
      expect(assets.status(source).state).toBe("released");
      expect(meshes.has(replacement)).toBe(false);
      expect(assets.status(base).state).toBe("released");
      expect(meshes.has(fallback)).toBe(false);
      expect(assets.retainedBytes()).toBe(0);
    }),
  );
});

test("a held texture camera counts residence in published pictures without pinning its detail", async () => {
  const coarse = await modelPacket("far.glb", "../../../../tools/media/tests/fixtures/gangway.glb");
  const fine = await modelPacket(
    "near.glb",
    "../../../render-pixi/pixels/fixtures/vfx/fx/plate.glb",
  );
  await runTest(
    Effect.gen(function* () {
      const { assets, world, spawn, draw, render, meshes } = yield* setup({
        "far.glb": coarse,
        "near.glb": fine,
      });
      const base = assets.byPath("model3d", "far.glb");
      const source = assets.byPath("model3d", "near.glb");
      const texture = targetTexture(assets, "camera");
      yield* assets.whenLoaded([base, source, texture]);
      const entity = spawn(-60);
      world.add(entity, Model3D, { source });
      world.add(entity, VisibilityRange3D, { base, minimumDistance: 5, residence: 2 });
      const near = view3D({ ...main, pose: { ...main.pose, m23: -57 } });
      render.setViews([main], [{ view: near, texture, everyFrames: 2, clearAlpha: 1 }]);
      const [close, distant] = draw().draws.map((cmd) => cmd[1]!);
      expect(close).not.toBe(distant);
      render.setViews([main], [{ view: main, texture, everyFrames: 2, clearAlpha: 1 }]);
      expect(draw().draws.map((cmd) => cmd[1])).toEqual([distant]);
      expect(draw().draws.map((cmd) => cmd[1])).toEqual([close, distant]);
      expect(draw().draws.map((cmd) => cmd[1])).toEqual([distant]);
      expect(draw().draws.map((cmd) => cmd[1])).toEqual([distant, distant]);
      render.setViews([main], [{ view: near, texture, everyFrames: 1, clearAlpha: 1 }]);
      expect(draw().draws[0]![1]).toBe(close);
      render.setViews([main], [{ view: near, texture, everyFrames: 0, clearAlpha: 1 }]);
      for (let i = 0; i < 3; i++) {
        assets.advance(2);
        draw();
      }
      assets.releaseUnused(1);
      expect(meshes.has(close!)).toBe(false);
      expect(render.displayedTarget(texture)).toBe(near);
    }),
  );
});
