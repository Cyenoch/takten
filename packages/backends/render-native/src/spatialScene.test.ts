import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Assets, assetsPlugin, type AssetRegistry } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import {
  Billboard3D,
  bindParticles3D,
  Cutaway3D,
  Environment3D,
  graphics3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  Surface3D,
  SurfaceField,
  SurfaceOverride3D,
  Terrain3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { headlessPlatform } from "@takten/platform/headless";
import { NativeHost, type NativeHostHandle } from "@takten/platform/native";
import {
  ColorAdjust,
  defineShader,
  effectLimits,
  Material,
  PostShader,
  Render,
  RenderTarget2D,
  shaderHandle,
  surfaceHandle,
  targetTexture,
  Tonemap,
  view2D,
  view3D,
} from "@takten/render";
import { Primitive2D, shapesPlugin } from "@takten/shapes";
import { Sprite, spritePlugin } from "@takten/sprite";
import {
  addTransform,
  addTransform3D,
  propagatePresentation3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect, Layer } from "effect";

import { NativeRender } from "./backend";
import {
  CMD_KIND_BEGIN_SPATIAL,
  CMD_KIND_DRAW_INDEXED,
  CMD_KIND_DRAW_SPATIAL,
  CMD_KIND_END_SPATIAL,
  CMD_KIND_SET_RENDER_TARGET,
  CMD_KIND_SET_VIEWPORT,
  CMD_STRIDE_WORDS,
  packRgbaU32,
} from "./batch";
import { nativeRender, nativeShapes } from "./index";
import { makeFakeRenderBindings } from "./testing/nativeHost";

async function modelPacket(path: string, fixture: string) {
  const { compileModel } = await import("../../../tools/media/src/models/compile");
  const { compileNativeModel } = await import("../../../tools/build/src/nativeModel");
  const { descriptor, siblings, modelAnimation } = await compileModel(
    path,
    await Bun.file(new URL(fixture, import.meta.url)).bytes(),
    {},
  );
  const root = await mkdtemp(join(tmpdir(), "takten-spatial-"));
  try {
    const { content } = await compileNativeModel(root, path, {
      name: path,
      content: new Blob([JSON.stringify(descriptor)]),
      siblings,
      modelAnimation,
    });
    return content.bytes();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const viewport = { x: 0, y: 0, width: 640, height: 480 };
const main = view3D({
  viewport,
  clearColor: 0x142434,
  pose: affine3D.identity(),
  projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 300 },
});
const flat = view2D({ viewport, x: 0, y: 0, rotation: 0, zoom: 1, clearColor: 0x091827 });

function setup(files: Record<string, Uint8Array<ArrayBuffer>> = {}) {
  return Effect.gen(function* () {
    const { nativePrimitives } = yield* Effect.promise(
      () => import("../../../tools/build/src/nativeModel"),
    );
    const primitives = nativePrimitives();
    const fake = makeFakeRenderBindings();
    const meshes = new Map<number, number>();
    const fetches: string[] = [];
    const programs: number[] = [];
    const device = { result: 0, prepareResult: 0, generation: 1 };
    const { submitFrame } = fake.bindings;
    fake.bindings.submitFrame = (...args) => {
      submitFrame(...args);
      return device.result;
    };
    fake.bindings.prepareSpatial = (_host, id) => {
      programs.push(id);
      return device.prepareResult;
    };
    fake.bindings.uploadSpatialMesh = (_host, id, _vertices, indices) => {
      meshes.set(id, indices.length);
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
        .use(
          graphics3D({
            storage: "presentation",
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
        .use(nativeRender())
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
  const base = await modelPacket("base.glb", "../../../tools/media/tests/fixtures/gangway.glb");
  const fine = await modelPacket("fine.glb", "../../render-pixi/pixels/fixtures/vfx/fx/plate.glb");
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
      expect(meshes.get(near[1]!)!).toBeGreaterThan(meshes.get(far[1]!)!);
      const factor = floats[near[4]! / 4 + 19]!;
      expect(factor).toBeGreaterThan(0);
      expect(factor).toBeLessThan(1);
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

test("a prepared animated GLB shares geometry across poses and preserves detached surface samples", async () => {
  const path = "fox.glb";
  const fox = await modelPacket(path, "../../../tools/media/tests/fixtures/Fox.glb");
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
      app.frame(0);
      const { draws, floats } = last();
      expect(draws.map((d) => d[3])).toEqual([2]);
      const instance = draws[0]![2]! * 16;
      const first = floats[instance + 13]! * 4,
        second = floats[instance + 29]! * 4;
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
  const plate = await modelPacket(path, "../../render-pixi/pixels/fixtures/vfx/fx/plate.glb");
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

test("particle streams contain quads, disjoint trails, beams, soft depths and bounded lights", () =>
  runTest(
    Effect.gen(function* () {
      const { app, draw } = yield* setup();
      const release = bindParticles3D(app, rows, [
        { kind: "quad", color: "color", softDepthRange: 1.25 },
        { kind: "ribbon", width: 0.25, segment: "segment" },
        { kind: "beam", width: 0.1, to: { x: 0, y: 1, z: -4 } },
        { kind: "light", limit: 2, range: 4, intensity: 2 },
      ]);
      const { views, words, floats, draws } = draw();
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

test("per-particle mesh tint and atlas cells respect the remaining drawable budget", () =>
  runTest(
    Effect.gen(function* () {
      const { app, render, draw, assets } = yield* setup();
      render.effectUsage.drawables = effectLimits.high.drawables - 2;
      const release = bindParticles3D(app, rows, [{ kind: "mesh", color: "color" }]);
      expect(draw().draws).toHaveLength(2);
      release();
      const texture = targetTexture(assets, "sheet");
      yield* assets.whenLoaded([texture]);
      bindParticles3D(app, rows, [
        { kind: "mesh", texture, flipbookCols: 2, flipbookRows: 2, flipbookFrame: "tile" },
      ]);
      const { draws, floats } = draw();
      expect(draws.map((d) => Array.from(floats.slice(d[4]! / 4 + 12, d[4]! / 4 + 16)))).toEqual([
        [0.5, -0.5, 0.5, 0.5],
        [0.5, -0.5, 0.5, 1],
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

test("held target postprocessing reuses its own scratch image across a glyph atlas wrap", () =>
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
      const first = draw();
      expect(emits).toBe(2);
      expect(commits).toBe(1);
      expect(fake.submits).toHaveLength(1);
      expect(render.lastFrameOffscreenWrites).toBe(1);
      const ids = fake.renderTargetCreates.map((t) => t.texId);
      expect(
        first.commands.filter((cmd) => cmd[0] === CMD_KIND_SET_RENDER_TARGET).map((cmd) => cmd[1]),
      ).toEqual([ids[2], ids[1], ids[3], 0]);
      expect(draw().views).toHaveLength(1);
      expect(draw().views).toHaveLength(2);
      expect(fake.renderTargetCreates).toHaveLength(4);
      render.setViews([canvas]);
      draw();
      expect(fake.textures.has(ids[2]!)).toBe(false);
      expect(fake.textures.has(ids[3]!)).toBe(true);
      world.remove(camera, PostShader);
      draw();
      expect(fake.textures.has(ids[3]!)).toBe(false);
    }),
  ));

test("the last color view releases a skinned detail only after all cameras leave it", async () => {
  const file = "../../../tools/media/tests/fixtures/Fox.glb";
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
  const coarse = await modelPacket("far.glb", "../../../tools/media/tests/fixtures/gangway.glb");
  const fine = await modelPacket("near.glb", "../../render-pixi/pixels/fixtures/vfx/fx/plate.glb");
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
