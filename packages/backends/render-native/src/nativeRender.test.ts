import { describe, expect, test } from "bun:test";
import { AssetLoadError, Assets, assetsPlugin, type AssetStatus } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp, Time, type App } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { defineBlueprint, entry, World } from "@takten/ecs";
import {
  Cutaway3D,
  graphics3D,
  Primitive3D,
  registerModelPoseSource3D,
  Surface3D,
  Terrain3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { headlessPlatform } from "@takten/platform/headless";
import {
  NativeHost,
  nativePlatform,
  type NativeHostBindings,
  type NativeHostHandle,
} from "@takten/platform/native";
import {
  BlendMode,
  DEFAULT_LAYERS,
  defineLayers,
  defineShader,
  Material,
  PostShader,
  PrefabPortraitNotReadyError as CanonicalPrefabPortraitNotReadyError,
  Render,
  setUniforms,
  ShaderParamData,
  SortOrigin,
  targetTexture,
  view2D,
  view3D,
} from "@takten/render";
import type { CompiledPrefab } from "@takten/scene/runtime";
import { Flash2D, NineSlice, SliceFill, Sprite, spritePlugin, TilingSprite } from "@takten/sprite";
import {
  CHUNK_SIZE,
  parseCell,
  spawnPresentationTilemap,
  spawnTilemap,
  TileLayer,
  tilemapPlugin,
  Tilemaps,
} from "@takten/tilemap";
import {
  addTransform,
  addTransform3D,
  ChildOf,
  DrawnOffsets,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "@takten/transform";
import { Effect, Layer } from "effect";

import { NativeRender, sortDrawItems, type NativeDrawItem } from "./backend";
import { nativeRender } from "./index";
import { nativeTilemap, visibleWorldRect } from "./tilemap";
import {
  BUILTIN_SHADER_ADDITIVE,
  BUILTIN_SHADER_BATCH,
  BUILTIN_SHADER_MATERIAL_ADD,
  BUILTIN_SHADER_MATERIAL_MULTIPLY,
  BUILTIN_SHADER_MATERIAL_NORMAL,
  BUILTIN_SHADER_MATERIAL_SCREEN,
  BUILTIN_SHADER_UI_SDF,
  CMD_KIND_CLEAR_SCISSOR,
  CMD_KIND_BEGIN_SPATIAL,
  CMD_KIND_DRAW_SPATIAL,
  CMD_KIND_END_SPATIAL,
  CMD_KIND_DRAW_INDEXED,
  CMD_KIND_SCISSOR,
  CMD_KIND_SET_CUSTOM,
  CMD_KIND_SET_GLOBALS,
  CMD_KIND_SET_RENDER_TARGET,
  CMD_KIND_SET_VIEWPORT,
  CMD_STRIDE_WORDS,
  CUSTOM_UBO_SLOTS,
  GLOBALS_ALIGN_BYTES,
  GLOBALS_UBO_BYTES,
  GLOBALS_UBO_FLOATS,
  NativeBatchBuffer,
  packRgbaU32,
  SDF_VERTEX_STRIDE_BYTES,
  SHADER_FLAG_ADDITIVE,
  SHADER_FLAG_BLEND_MULTIPLY,
  SHADER_FLAG_BLEND_SCREEN,
  SHADER_FLAG_CUSTOM_GLSL,
  VERTEX_STRIDE_BYTES,
  VERTEX_STRIDE_WORDS,
  writeGlobalUniforms,
} from "./batch";
import { batchWgsl } from "./batcher.wgsl";
import { buildCustomFragmentGlsl, customShaderFlagsForBlend } from "./customShader";
import {
  createPrefabPortraitSource,
  isPortraitTextureHandle,
  NativePrefabPortraitCache,
  PrefabPortraitNotReadyError,
} from "./prefabPortrait";

import { makeFakeRenderBindings } from "./testing/nativeHost";

describe("batcher.wgsl", () => {
  test("defines expected bindings and entry points", () => {
    const src = batchWgsl(1, false, false);
    expect(src).toContain("@group(0) @binding(0) var<uniform> globalUniforms: GlobalUniforms;");
    expect(src).toContain("@group(1) @binding(0) var uTexture0: texture_2d<f32>;");
    expect(src).toContain("@group(1) @binding(1) var uSampler0: sampler;");
    expect(src).toContain("@vertex fn mainVertex");
    expect(src).toContain("@fragment fn mainFragment");

    const flashing = batchWgsl(2, true, true);
    expect(flashing).toContain("@location(3) aTags: vec4<u32>");
    expect(flashing).toContain("@location(3) flash: vec3<f32>");
    expect(flashing).toContain("uTexture1");
  });
});

describe("writeGlobalUniforms", () => {
  test("writes std140 mat3x3 projection, view transform, color, and resolution into 128 bytes", () => {
    const ubo = new Float32Array(GLOBALS_UBO_FLOATS);
    expect(ubo.byteLength).toBe(GLOBALS_UBO_BYTES);

    writeGlobalUniforms(
      ubo,
      1280,
      720,
      { a: 2, b: 0, c: 0, d: 2, tx: 100, ty: 50 },
      0.5,
      0.75,
      1,
      0.9,
    );

    // Projection col0, col1, col2
    expect(ubo[0]).toBeCloseTo(2 / 1280, 6);
    expect(ubo[5]).toBeCloseTo(-2 / 720, 6);
    expect(ubo[8]).toBe(-1);
    expect(ubo[9]).toBe(1);
    expect(ubo[10]).toBe(1);

    // World transform col0, col1, col2
    expect(ubo[12]).toBe(2);
    expect(ubo[17]).toBe(2);
    expect(ubo[20]).toBe(100);
    expect(ubo[21]).toBe(50);
    expect(ubo[22]).toBe(1);

    // World color & resolution
    expect(Array.from(ubo.subarray(24, 28))).toEqual([
      Math.fround(0.5),
      Math.fround(0.75),
      1,
      Math.fround(0.9),
    ]);
    expect(ubo[28]).toBe(1280);
    expect(ubo[29]).toBe(720);
  });
});

describe("NativeBatchBuffer", () => {
  test("packs 48-byte vertices, indices, coalesces matching draws, and encodes scissors", () => {
    const batch = new NativeBatchBuffer(8, 8);
    // Two quads with same (shader, tex) coalesce into one draw command.
    batch.pushQuad(0, 0, 10, 0, 10, 10, 0, 10, 0, 0, 1, 0, 1, 1, 0, 1, 1, 0.5, 0.25, 1, 1, 7, 1, 0);
    batch.pushQuad(20, 0, 30, 0, 30, 10, 20, 10, 0, 0, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 7, 0, 0);
    // Different texture splits draw call.
    batch.pushQuad(0, 0, 5, 0, 5, 5, 0, 5, 0, 0, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 9, 0, 0);
    // Scissor commands break coalescing.
    batch.pushScissor(10, 20, 100, 50);
    batch.pushQuad(0, 0, 5, 0, 5, 5, 0, 5, 0, 0, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 9, 0, 0);
    batch.clearScissor();

    expect(batch.quadCount).toBe(4);
    expect(batch.vertexBytes).toBe(4 * 4 * VERTEX_STRIDE_BYTES);
    expect(batch.indexBytes).toBe(4 * 6 * 4);
    expect(batch.commandCount).toBe(5);
    expect(batch.drawCalls).toBe(3);

    // Check first vertex fields
    expect(batch.verticesF32[0]).toBe(0);
    expect(batch.verticesF32[1]).toBe(0);
    expect(batch.verticesF32[2]).toBe(0);
    expect(batch.verticesF32[3]).toBe(0);
    expect(batch.verticesF32[4]).toBe(1);
    expect(batch.verticesF32[5]).toBe(0.5);
    expect(batch.verticesF32[6]).toBe(0.25);
    expect(batch.verticesF32[7]).toBe(1);
    expect(batch.verticesU32[8]).toBe(0); // texture slot 0
    expect(batch.verticesU32[9]).toBe(1); // roundPixels

    // Check second vertex UV (top-right = 1, 0)
    expect(batch.verticesF32[VERTEX_STRIDE_WORDS + 2]).toBe(1);
    expect(batch.verticesF32[VERTEX_STRIDE_WORDS + 3]).toBe(0);

    // Indices: 0,1,2,0,2,3 then 4,5,6,4,6,7
    expect(Array.from(batch.indicesU32.subarray(0, 12))).toEqual([
      0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7,
    ]);

    // Command 0: draw_indexed shader=1 tex=7 first=0 count=12
    expect(Array.from(batch.commandsU32.subarray(0, 6))).toEqual([
      CMD_KIND_DRAW_INDEXED,
      1,
      7,
      0,
      12,
      0,
    ]);
    // Command 1: draw_indexed shader=1 tex=9 first=12 count=6
    expect(Array.from(batch.commandsU32.subarray(6, 12))).toEqual([
      CMD_KIND_DRAW_INDEXED,
      1,
      9,
      12,
      6,
      0,
    ]);
    // Command 2: scissor 10,20,100,50
    expect(Array.from(batch.commandsU32.subarray(12, 18))).toEqual([
      CMD_KIND_SCISSOR,
      10,
      20,
      100,
      50,
      0,
    ]);
    // Command 3: draw_indexed shader=1 tex=9 first=18 count=6
    expect(Array.from(batch.commandsU32.subarray(18, 24))).toEqual([
      CMD_KIND_DRAW_INDEXED,
      1,
      9,
      18,
      6,
      0,
    ]);
    // Command 4: clear_scissor
    expect(Array.from(batch.commandsU32.subarray(24, 30))).toEqual([
      CMD_KIND_CLEAR_SCISSOR,
      0,
      0,
      0,
      0,
      0,
    ]);
  });

  test("reuses backing typed arrays across frames with 5,000 quads in one submit call", () => {
    const fake = makeFakeRenderBindings();
    const batch = new NativeBatchBuffer(5000, 8);
    const initialVtxBuf = batch.verticesF32.buffer;
    const initialIdxBuf = batch.indicesU32.buffer;
    const initialCmdBuf = batch.commandsU32.buffer;

    for (let frame = 0; frame < 3; frame++) {
      batch.reset();
      for (let i = 0; i < 5000; i++) {
        batch.pushQuad(
          i,
          0,
          i + 16,
          0,
          i + 16,
          16,
          i,
          16,
          0,
          0,
          1,
          0,
          1,
          1,
          0,
          1,
          1,
          1,
          1,
          1,
          1,
          1,
        );
      }
      expect(batch.submitTo(fake.bindings, 1, 0, 0, 0, 1, 800, 600)).toBe(0);
    }

    expect(batch.verticesF32.buffer).toBe(initialVtxBuf);
    expect(batch.indicesU32.buffer).toBe(initialIdxBuf);
    expect(batch.commandsU32.buffer).toBe(initialCmdBuf);
    expect(fake.submits.length).toBe(3);
    expect(fake.submits[0]!.cmdCount).toBe(1);
    expect(fake.submits[0]!.cmds[4]).toBe(5000 * 6);
  });
});

describe("NativeRender", () => {
  test("prepares a spatial camera once, batches visible instances and recovers after a failed view", async () => {
    const { nativePrimitives } = await import("../../../tools/build/src/nativeModel");
    const primitives = nativePrimitives();
    const fake = makeFakeRenderBindings();
    const meshes = new Set<number>();
    let uploads = 0;
    const bindings: NativeHostBindings = {
      ...fake.bindings,
      prepareSpatial: () => 0,
      uploadSpatialMesh(_host, mesh) {
        meshes.add(mesh);
        uploads++;
        return 0;
      },
      destroySpatialMesh(_host, mesh) {
        meshes.delete(mesh);
      },
      disposeSpatial() {},
    };
    const host = {
      ptr: 1,
      bindings,
      atlasGeneration: () => 1,
    } as unknown as NativeHostHandle;
    const builder = createApp({ maxEntities: 8, presentationEntities: 6 })
      .layer(
        headlessPlatform({
          async readFile(path) {
            expect(path).toBe(primitives.name);
            return new Uint8Array(await primitives.content.arrayBuffer());
          },
        }),
      )
      .layer(Layer.succeed(NativeHost, host))
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(
        graphics3D({
          storage: "presentation",
          terrain: { hill: { columns: 1, rows: 1, width: 2, depth: 2, heights: [0, 1, 0, 0] } },
        }),
      )
      .use(nativeRender());
    expect(builder.serviceCapabilities(Render)?.extra?.graphics3D).toBe(true);
    expect(uploads).toBe(0);
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(builder);
        const world = app.presentation;
        const render = app.get(Render);
        const camera = world.spawn();
        addTransform3D(world, camera, { z: 5 });
        world.add(camera, Camera3D);
        const hill = world.spawn();
        addTransform3D(world, hill);
        world.add(hill, Terrain3D, { source: "hill" });
        const boxes = [0, 1, 1000, -1].map((x) => {
          const entity = world.spawn();
          addTransform3D(world, entity, { x });
          world.add(entity, Primitive3D);
          return entity;
        });
        const last = boxes[3]!;
        world.add(last, VisibilityRange3D, { far: 1 });
        yield* render.prepare("startup");
        const prepared = uploads;
        expect(meshes.size).toBe(5);
        const draw = () => {
          app.frame(0);
          const { cmds } = fake.submits.at(-1)!;
          const counts: number[] = [];
          for (let at = 0; at < cmds.length; at += CMD_STRIDE_WORDS)
            if (cmds[at] === CMD_KIND_DRAW_SPATIAL) counts.push(cmds[at + 3]!);
          expect(cmds[0]).toBe(CMD_KIND_BEGIN_SPATIAL);
          expect(cmds.at(-CMD_STRIDE_WORDS)).toBe(CMD_KIND_END_SPATIAL);
          return counts;
        };
        expect(draw()).toEqual([2, 1]);
        world.add(boxes[1]!, Surface3D, { slot: "missing" });
        expect(() => app.frame(0)).toThrow("material slot requires Model3D");
        world.remove(boxes[1]!, Surface3D);
        render.resize(640, 480, 1.5);
        expect(draw()).toEqual([2, 1]);
        expect(render.displayedViews[0]?.viewport.width).toBe(640);
        world.remove(hill, Terrain3D);
        world.set(boxes[0]!, Primitive3D, { visible: false });
        expect(draw()).toEqual([1]);
        world.setField(last, VisibilityRange3D, "far", 0);
        expect(draw()).toEqual([2]);
        if (render.spatial.kind !== "rendered") throw new Error("Expected a native spatial view");
        const ref = { world: "presentation", entity: camera, seat: 0 } as const;
        render.spatial.setCutaway(ref, {
          groups: 1,
          at: { x: 0, y: 0, z: -1 },
          radiusPixels: 300,
          fadeSeconds: 0,
        });
        world.add(last, Cutaway3D);
        expect(draw()).toEqual([1, 1]);
        world.add(boxes[1]!, Cutaway3D);
        expect(draw()).toEqual([2]);
        world.setField(last, Cutaway3D, "mode", "clip");
        expect(draw()).toEqual([1, 1]);
        render.spatial.setCutaway(ref);
        expect(draw()).toEqual([2]);
        registerModelPoseSource3D(world, {
          socket: () => undefined,
          sample: () => undefined,
          attachment: (entity) => (entity === last ? null : undefined),
        });
        expect(draw()).toEqual([1]);
        expect(meshes.size).toBe(4);
        expect(uploads).toBe(prepared);
      }),
    );
    expect(meshes.size).toBe(0);
  });

  test("registers built-in shaders, sorts/submits sprites, tracks stats, and rejects Canvas2D", async () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const e1 = world.spawn();
    addTransform(world, e1, { x: 10, y: 20 });
    world.add(e1, Sprite, { texture: 2, zIndex: 10, layer: 0, alpha: 1 });
    const e2 = world.spawn();
    addTransform(world, e2, { x: 30, y: 40 });
    world.add(e2, Sprite, { texture: 3, zIndex: 5, layer: 0, alpha: 0.5 });

    const fakeApp = { world, hasPresentation: false } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 2);
    render.setMaxPixelRatio(1.5);
    const spatial = view3D({
      camera: e1,
      pose: affine3D.identity(),
      clearColor: 0,
      viewport: render.views[0]!.viewport,
      projection: { kind: "orthographic", height: 10, near: 1, far: 100 },
    });
    expect(() => render.setViews([spatial])).toThrow(`camera ${e1}`);
    expect(() =>
      render.setViews([], [{ view: spatial, texture: 2, clearAlpha: 1, everyFrames: 1 }]),
    ).toThrow(`camera ${e1}`);
    render.registerBuiltinShaders();

    expect(fake.shaders.map((s) => s.id)).toEqual([
      BUILTIN_SHADER_BATCH,
      BUILTIN_SHADER_ADDITIVE,
      BUILTIN_SHADER_UI_SDF,
      BUILTIN_SHADER_MATERIAL_NORMAL,
      BUILTIN_SHADER_MATERIAL_ADD,
      BUILTIN_SHADER_MATERIAL_MULTIPLY,
      BUILTIN_SHADER_MATERIAL_SCREEN,
    ]);

    render.uploadTexture(2, new Uint8Array(16 * 16 * 4), 16, 16, true);
    render.uploadTexture(3, new Uint8Array(8 * 8 * 4), 8, 8, false);
    expect(render.textureSize(2)).toEqual({ width: 16, height: 16 });
    expect(render.textureSize(99)).toBeUndefined();

    const stopStats = render.collectStats();
    fake.bindings.spatialTargetBytes = (_host, bytes) => {
      const [width, height] = fake.submits.at(-1)!.canvas;
      const canvas = width === 1600 && height === 1200 ? 0 : width * height * 4;
      bytes.set([canvas, 0, 0, 0, canvas]);
      return 0;
    };
    render.requestFrameDiagnostic();
    render.frame(1, 1 / 60);
    expect(render.stats.draws).toBe(3);
    expect(render.stats.vertices).toBe(15);
    expect(render.stats.passes).toBe(2);
    expect(render.stats.targetBytes).toBe(4_320_000);
    expect(render.consumeFrameDiagnostic()?.stats).toEqual(render.stats);
    expect(render.stats.drawn).toBe(2);
    expect(render.stats.uploadBytes).toBeGreaterThan(0);

    expect(fake.submits.length).toBe(1);
    expect(fake.submits[0]!.canvas).toEqual([1200, 900]);
    // Cmd 0: SetGlobals(0), Cmd 1: DrawIndexed(tex=3), Cmd 2: DrawIndexed(tex=2)
    expect(fake.submits[0]!.cmdCount).toBe(3);
    expect(fake.submits[0]!.cmds[0]).toBe(CMD_KIND_SET_GLOBALS);
    // Lower zIndex (e2, tex 3) drawn first.
    expect(fake.submits[0]!.cmds[8]).toBe(3);
    expect(fake.submits[0]!.cmds[14]).toBe(2);
    expect(render.drawnParts().map((p) => p.entity)).toEqual([e2, e1]);

    // A skipped presentation retains its canvas but executes no resolve.
    const submit = fake.bindings.submitFrame;
    fake.bindings.submitFrame = () => 2;
    render.frame(1, 1 / 60);
    expect(render.stats).toMatchObject({
      draws: 0,
      vertices: 0,
      passes: 0,
      targetBytes: 4_320_000,
    });
    fake.bindings.submitFrame = submit;
    render.setMaxPixelRatio(2);
    render.frame(1, 1 / 60);
    expect(render.stats).toMatchObject({ draws: 2, vertices: 12, passes: 1, targetBytes: 0 });
    stopStats();

    // Canvas texture throws explicit error.
    expect(() => render.createCanvasTexture({ width: 10, height: 10 } as any)).toThrow(/Canvas2D/i);

    const url = await Effect.runPromise(render.screenshot());
    expect(url).toBe(
      "data:application/octet-stream;base64," + Buffer.alloc(16, 255).toString("base64"),
    );

    // A smaller readback must not include bytes left in the buffer by the previous frame.
    let png = Uint8Array.from({ length: 320_000 }, (_, i) => i & 255);
    fake.bindings.readbackPng = (_host, output) => {
      if (output.length < png.length) return -png.length;
      output.set(png);
      return png.length;
    };
    for (const length of [png.length, 9, 8, 7]) {
      png = png.subarray(0, length);
      expect(await Effect.runPromise(render.screenshot())).toBe(
        "data:image/png;base64," + Buffer.from(png).toString("base64"),
      );
    }

    render.destroyTexture(2);
    expect(render.textureSize(2)).toBeUndefined();
    render.dispose();
    expect(fake.textures.size).toBe(0);
  });

  test("encodes SDF quads, colored meshes, rotated view UBOs, and custom GLSL material uniforms", () => {
    const fake = makeFakeRenderBindings();
    const batch = new NativeBatchBuffer(16, 16);

    // Rotated view matrix uses column-major mat3x3 layout (col0=[a,b,0], col1=[c,d,0], col2=[tx,ty,1]).
    const ubo = new Float32Array(GLOBALS_UBO_FLOATS);
    writeGlobalUniforms(ubo, 1280, 720, { a: 0, b: 1, c: -1, d: 0, tx: 100, ty: 200 });
    expect(ubo[12]).toBe(0);
    expect(ubo[13]).toBe(1);
    expect(ubo[16]).toBe(-1);
    expect(ubo[17]).toBe(0);
    expect(ubo[20]).toBe(100);
    expect(ubo[21]).toBe(200);

    const gOff = batch.pushGlobals(1280, 720);
    batch.setGlobals(gOff);
    const params = new Float32Array([1.5, 2.5, 3.5, 4.5]);
    const cOff = batch.pushCustomUniforms(
      0.25,
      0.5,
      0.75,
      1.0,
      0.25,
      0.5,
      0.75,
      1.0,
      0,
      0,
      1,
      1,
      0,
      0,
      1,
      1,
      0,
      0,
      1,
      1,
      1,
      0.5,
      0.25,
      0.75,
      64,
      32,
      12.5,
      1,
      2,
      params,
      4,
    );
    expect(cOff).toBe(GLOBALS_ALIGN_BYTES);
    expect(batch.activeUboBytes).toBe((1 + CUSTOM_UBO_SLOTS) * GLOBALS_ALIGN_BYTES);
    batch.setCustom(cOff, 7);

    // Mesh with per-vertex 0xRRGGBBAA color modulation
    batch.pushMesh(
      new Float32Array([0, 0, 10, 0, 10, 10]),
      new Float32Array([0, 0, 1, 0, 1, 1]),
      new Uint32Array([0, 1, 2]),
      1,
      0,
      0,
      1,
      0,
      0,
      1,
      1,
      1,
      1,
      BUILTIN_SHADER_MATERIAL_NORMAL,
      2,
      new Uint32Array([0xff8040ff, 0x00ff0080, 0x0000ffff]),
      0,
    );

    // Analytical SDF UI quad (120B per vertex)
    batch.pushSdfQuad(
      0,
      0,
      100,
      0,
      100,
      40,
      0,
      40,
      -50,
      -20,
      50,
      -20,
      50,
      20,
      -50,
      20,
      50,
      20,
      8,
      8,
      8,
      8,
      2,
      2,
      2,
      2,
      0.2,
      0.3,
      0.4,
      1,
      0.2,
      0.3,
      0.4,
      1,
      1,
      1,
      1,
      1,
      0,
      1,
      0,
      0,
    );

    expect(batch.submitTo(fake.bindings, 1, 0, 0, 0, 1, 800, 600)).toBe(0);
    expect(fake.submits.length).toBe(1);
    const sub = fake.submits[0]!;
    // 3 mesh vertices (3*48) + 4 SDF vertices (4*120)
    expect(sub.vtxBytes).toBe(3 * VERTEX_STRIDE_BYTES + 4 * SDF_VERTEX_STRIDE_BYTES);
    // Cmd 0: SetGlobals, Cmd 1: SetCustom, Cmd 2: DrawIndexed(mesh), Cmd 3: DrawIndexed(SDF)
    expect(sub.cmdCount).toBe(4);
    expect(sub.cmds[0]).toBe(CMD_KIND_SET_GLOBALS);
    expect(sub.cmds[CMD_STRIDE_WORDS]).toBe(CMD_KIND_SET_CUSTOM);
    expect(sub.cmds[CMD_STRIDE_WORDS + 1]).toBe(cOff);
    expect(sub.cmds[CMD_STRIDE_WORDS + 2]).toBe(7);
    expect(sub.cmds[CMD_STRIDE_WORDS * 2]).toBe(CMD_KIND_DRAW_INDEXED);
    expect(sub.cmds[CMD_STRIDE_WORDS * 3]).toBe(CMD_KIND_DRAW_INDEXED);
    expect(sub.cmds[CMD_STRIDE_WORDS * 3 + 1]).toBe(BUILTIN_SHADER_UI_SDF);
  });

  test("builds valid GLSL 450 fragment wrappers for custom shaders with scalar and array uniforms", () => {
    const def = defineShader({
      name: "test-wave",
      uniforms: {
        uSpeed: "float",
        uTint: "vec3",
        uPoints: { type: "vec4[]", length: 4 },
      },
      fragment: `
vec4 effect(vec2 uv) {
  vec4 base = source(uv);
  return vec4(base.rgb * uTint * (0.5 + 0.5 * sin(uTime * uSpeed)) + uPoints[0].rgb, base.a);
}
`,
    });
    const glsl = buildCustomFragmentGlsl(def);
    expect(glsl).toContain("#version 450");
    expect(glsl).toContain("#define uSpeed float(uParams[0][0])");
    expect(glsl).toContain("#define uTint vec3(uParams[0][1], uParams[0][2], uParams[0][3])");
    expect(glsl).toContain("vec4 uPoints[4];");
    expect(glsl).toContain("_taktenInitParams();");
    expect(glsl).toContain("layout(set = 2, binding = 0, std140) uniform CustomValues");
    expect(glsl).toContain("layout(set = 3, binding = 0) uniform texture2D uMap;");

    expect(customShaderFlagsForBlend(BlendMode.Normal)).toBe(SHADER_FLAG_CUSTOM_GLSL);
    expect(customShaderFlagsForBlend(BlendMode.Add)).toBe(
      SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_ADDITIVE,
    );
    expect(customShaderFlagsForBlend(BlendMode.Multiply)).toBe(
      SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_BLEND_MULTIPLY,
    );
    expect(customShaderFlagsForBlend(BlendMode.Screen)).toBe(
      SHADER_FLAG_CUSTOM_GLSL | SHADER_FLAG_BLEND_SCREEN,
    );
  });

  test("re-emits frame once cleanly when glyph atlas generation increments mid-frame", () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false } as unknown as App;
    let atlasGen = 1;
    const fakeHost = {
      atlasGeneration: () => atlasGen,
      lastError: () => "",
    } as unknown as NativeHostHandle;

    const render = new NativeRender(
      fakeApp,
      fake.bindings,
      1,
      { layers: DEFAULT_LAYERS },
      fakeHost,
    );
    render.resize(800, 600, 1);

    let emitCalls = 0;
    render.addContributor({
      collect(_alpha, _dt, emit) {
        emit({
          layer: 0,
          zIndex: 0,
          ySort: 0,
          tie: 1,
          emit(batch) {
            emitCalls += 1;
            const u0 = emitCalls === 1 ? 0.125 : 0.75;
            if (emitCalls === 1) {
              atlasGen += 1;
            }
            batch.pushQuad(
              0,
              0,
              10,
              0,
              10,
              10,
              0,
              10,
              u0,
              0,
              1,
              0,
              1,
              1,
              u0,
              1,
              1,
              1,
              1,
              1,
              BUILTIN_SHADER_BATCH,
              1,
            );
          },
        });
      },
    });

    render.frame(1, 1 / 60);
    expect(emitCalls).toBe(2);
    expect(fake.submits.length).toBe(1);
    const sub = fake.submits[0]!;
    // Only the post-wrap quad (4 vertices) is submitted, never stale + retried quads combined.
    expect(sub.vtxBytes).toBe(4 * VERTEX_STRIDE_BYTES);
    expect(sub.vtxF32[2]).toBe(0.75);
    render.dispose();
  });

  test("honors NineSlice scale, fillX, fillY, and drawCenter when generating meshes", () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);
    render.uploadTexture(2, new Uint8Array(32 * 32 * 4), 32, 32, true);

    const e = world.spawn();
    addTransform(world, e, { x: 0, y: 0 });
    world.add(e, Sprite, { texture: 2, anchorX: 0, anchorY: 0, layer: 0 });
    world.add(e, NineSlice, {
      width: 100,
      height: 100,
      left: 8,
      right: 8,
      top: 8,
      bottom: 8,
      scale: 2,
      fillX: SliceFill.Stretch,
      fillY: SliceFill.Stretch,
      drawCenter: false,
    });

    render.frame(1, 1 / 60);
    expect(fake.submits.length).toBe(1);
    const sub = fake.submits[0]!;
    // drawCenter=false omits the center quad: 8 quads * 6 indices * 4 bytes = 192 bytes.
    expect(sub.idxBytes).toBe(8 * 6 * 4);
    // With scale=2 and left=8, the left border ends at x = 16 (vertex 1 of top-left corner quad).
    expect(sub.vtxF32[VERTEX_STRIDE_WORDS]).toBe(16);

    // Switching to SliceFill.Tile on X repeats middle tiles rather than stretching one quad.
    world.set(e, NineSlice, {
      width: 100,
      height: 100,
      left: 8,
      right: 8,
      top: 8,
      bottom: 8,
      scale: 1,
      fillX: SliceFill.Tile,
      fillY: SliceFill.Stretch,
      drawCenter: true,
    });
    render.frame(1, 1 / 60);
    expect(fake.submits[1]!.idxBytes).toBeGreaterThan(9 * 6 * 4);
    render.dispose();
  });

  async function renderTiles(
    define: (maps: Tilemaps["Service"], assets: Assets["Service"]) => number,
    draw: (app: App, map: number) => void,
    layers = DEFAULT_LAYERS,
  ) {
    const fake = makeFakeRenderBindings();
    fake.bindings.uploadImageBytes = (
      _host,
      _id,
      _bytes,
      _linear,
      _premul,
      _x,
      _y,
      _w,
      _h,
      size,
    ) => {
      size.set([256, 128]);
      return 0;
    };
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp({ maxEntities: 16, presentationEntities: 8, stepRate: 60 })
            .layer(
              headlessPlatform({
                readFile: async () => new Uint8Array(1),
                decodeImage: async (bytes) => ({
                  source: bytes as unknown as TexImageSource,
                  width: 256,
                  height: 128,
                }),
              }),
            )
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(spritePlugin)
            .use(nativeRender({ layers }))
            .use<never, never, Tilemaps>(tilemapPlugin())
            .use(nativeTilemap()),
        );
        const map = define(app.get(Tilemaps), app.get(Assets));
        yield* app.get(Assets).whenLoaded();
        draw(app, map);
      }),
      nativePlatform({ bindings: fake.bindings }),
    );
    return fake.submits.map(({ vtxF32 }) => vtxF32);
  }

  test("tilemap draws offset rectangular tiles with composed flips and half-pixel atlas insets", async () => {
    // Source corners in clockwise order, inset half a pixel within the atlas frame.
    const tl = [16.5 / 256, 32.5 / 128];
    const tr = [39.5 / 256, 32.5 / 128];
    const br = [39.5 / 256, 43.5 / 128];
    const bl = [16.5 / 256, 43.5 / 128];
    const cells = [
      ["1:0,0", [tl, tr, br, bl]],
      ["1:0,0x", [tr, tl, bl, br]],
      ["1:0,0y", [bl, br, tr, tl]],
      ["1:0,0xy", [br, bl, tl, tr]],
      ["1:0,0t", [tl, bl, br, tr]],
      ["1:0,0tx", [bl, tl, tr, br]],
      ["1:0,0ty", [tr, br, bl, tl]],
      ["1:0,0txy", [br, tr, tl, bl]],
      ["1:0,0/1t", [tr, br, bl, tl]], // The alternative flips X before the cell transposes.
    ] as const;
    const frames = await renderTiles(
      (maps) => {
        const tileset = maps.defineTileSet({
          grid: { shape: "square", width: 16, height: 16 },
          sources: {
            "1": {
              texture: "tiles.png",
              columns: 1,
              rows: 1,
              margin: [16, 32],
              tileSize: [24, 12],
              transposeAnchor: "bottomLeft",
              // Reach the viewport from a chunk two widths to the left.
              tiles: {
                "0,0": {
                  offset: [2 * CHUNK_SIZE * 16 + 3, -2],
                  alternatives: { "1": { flipX: true } },
                },
              },
            },
          },
        });
        const row = cells.map(([cell]) => cell).join(" ");
        return maps.define({
          layers: [{ name: "ground", tileset, offset: [5, -3], chunks: { "-2,0": [row] } }],
        });
      },
      (app, map) => {
        const { root } = spawnTilemap(app, { map, x: 10, y: 20 });
        app.world.set(root, Transform2D, { scaleX: 2, scaleY: 3 });
        app.get(Render).setViews([
          view2D({
            x: 160,
            y: 0,
            zoom: 1,
            rotation: 0,
            viewport: { x: 0, y: 0, width: 320, height: 128 },
            clearColor: 0,
          }),
        ]);
        app.step();
        app.step();
        app.frame(0);
      },
    );
    const vertices = frames[0]!;
    const vertex = (cell: number, corner: number) => {
      const start = (4 * cell + corner) * VERTEX_STRIDE_WORDS;
      return Array.from(vertices.subarray(start, start + 4));
    };
    expect(vertex(0, 0)).toEqual([18, 11, ...tl]);
    expect(vertex(0, 2)).toEqual([66, 47, ...br]);
    // Transposing a Tiled picture keeps its bottom-left corner fixed.
    expect(vertex(4, 0)).toEqual([146, -25, ...tl]);
    expect(vertex(4, 2)).toEqual([170, 47, ...br]);
    cells.forEach(([, corners], cell) => {
      corners.forEach((uv, corner) => expect(vertex(cell, corner).slice(2)).toEqual(uv));
    });
  });

  test("tilemap combines source and component visibility, tint, opacity and depth", async () => {
    const [first, second, bright, invalid] = await renderTiles(
      (maps) => {
        const tileset = maps.defineTileSet({
          grid: { shape: "square", width: 16, height: 16 },
          sources: {
            "1": {
              texture: "tiles.png",
              columns: 2,
              rows: 1,
              tiles: { "1,0": { tint: "#ff808080" } },
            },
          },
        });
        const base = { tileset, chunks: { "0,0": ["1:0,0"] } };
        return maps.define({
          layers: [
            { ...base, name: "front", tint: "#ff0000", zIndex: 3 },
            { ...base, name: "back", tint: "#0000ff" },
            { tileset, name: "glass", tint: "#8080ff41", chunks: { "0,0": ["1:1,0"] } },
            { ...base, name: "hidden", visible: false },
            { ...base, name: "transparent", tint: "#ffffff00" },
          ],
        });
      },
      (app, map) => {
        const { layers } = spawnTilemap(app, { map });
        app.world.set(layers[0]!, TileLayer, { zIndex: -1 });
        app.world.set(layers[1]!, TileLayer, { zIndex: 1 });
        app.world.set(layers[2]!, TileLayer, { tint: 0x81ff40, alpha: 0.5 });
        app.step();
        app.frame(0);
        app.world.set(layers[0]!, TileLayer, { zIndex: -3 });
        app.world.set(layers[2]!, TileLayer, { visible: false });
        app.frame(0);
        app.world.set(layers[2]!, TileLayer, { visible: true, alpha: 2 });
        app.frame(0);
        app.world.set(layers[2]!, TileLayer, { alpha: NaN });
        app.frame(0);
      },
    );
    const colors = (vertices: Float32Array) => {
      const stride = 4 * VERTEX_STRIDE_WORDS;
      return Array.from({ length: vertices.length / stride }, (_, i) =>
        Array.from(vertices.subarray(i * stride + 4, i * stride + 8)),
      );
    };
    const red = [1, 0, 0, 1];
    const blue = [0, 0, 1, 1];
    // Pixi packs the combined layer as #40804020 before the tile's own tint.
    const glass = [64 / 255, (128 / 255) ** 2, (64 * 128) / 255 ** 2, (32 * 128) / 255 ** 2];
    expect(colors(first!)).toEqual([glass.map(Math.fround), blue, red]);
    expect(colors(second!)).toEqual([red, blue]);
    expect(colors(bright!)[1]![3]).toBeCloseTo((65 * 128) / 255 ** 2, 6);
    expect(colors(invalid!)).toEqual([red, blue]);
  });

  test("tile rows and tile z offsets interleave with actors after movement and live edits", async () => {
    const frames = await renderTiles(
      (maps) => {
        const tileset = maps.defineTileSet({
          grid: { shape: "square", width: 32, height: 32 },
          sources: {
            "1": {
              texture: "tiles.png",
              columns: 4,
              rows: 1,
              tiles: {
                "0,0": { ySortOffset: -4 },
                "1,0": { ySortOffset: 1, zIndex: 3 },
                "2,0": { zIndex: -1 },
                "3,0": { zIndex: 1 },
              },
            },
          },
        });
        const base = { tileset, offset: [0, 6] as const };
        return maps.define({
          layers: [
            { ...base, name: "trees", ySort: true, chunks: { "0,0": ["1:0,0 1:1,0"] } },
            { ...base, name: "walls", chunks: { "0,0": [". . 1:2,0 1:3,0"] } },
          ],
        });
      },
      (app, map) => {
        const { layers } = spawnTilemap(app, { map, x: 16, y: 10 });
        const actor = app.world.spawn();
        addTransform(app.world, actor, { x: 80, y: 34 });
        app.world.add(actor, Sprite, { texture: app.get(Assets).byPath("texture", "tiles.png") });
        const drawAt = (y: number) => {
          app.world.set(actor, Transform2D, { y });
          app.step();
          app.step();
          app.frame(0);
        };
        drawAt(34);
        drawAt(27);
        drawAt(36);
        drawAt(37);
        const checkpoint = app.world.snapshot();
        app.get(Tilemaps).setCell(layers[0]!, 1, 0, parseCell("1:0,0"));
        drawAt(34);
        app.world.restore(checkpoint);
        drawAt(34);
        app.world.set(layers[0]!, Transform2D, { scaleY: 2 });
        drawAt(34);
      },
      defineLayers({ name: "world", sort: "y" }),
    );
    // Left edge of each quad in draw order. The tree bases are at y=28 and y=36.
    const actor = 80 - 256 / 2;
    expect(frames.map(quadLeftEdges)).toEqual([
      [80, 16, actor, 48, 112],
      [80, actor, 16, 48, 112],
      [80, 16, 48, actor, 112], // An equal line uses entity order, as it does for two sprites.
      [80, 16, 48, actor, 112],
      [80, 16, 48, actor, 112], // Both bases now stand at y=28.
      [80, 16, actor, 48, 112], // Restore the prior cell.
      [80, actor, 16, 48, 112], // Scale moves the lines without editing the cells.
    ]);
  });

  test("a quarter turn keeps local depth order when both rows project to the same Y", async () => {
    const [frame] = await renderTiles(
      (maps) => {
        const tileset = maps.defineTileSet({
          grid: { shape: "square", width: 16, height: 16 },
          sources: {
            1: {
              texture: "tiles.png",
              columns: 2,
              rows: 1,
              tiles: { "0,0": { ySortOffset: 20 } },
            },
          },
        });
        return maps.define({
          layers: [{ name: "trees", tileset, ySort: true, chunks: { "0,0": ["1:0,0", "1:1,0"] } }],
        });
      },
      (app, map) => {
        const { layers } = spawnTilemap(app, { map, x: 100, y: 100 });
        app.world.set(layers[0]!, Transform2D, { rotation: Math.PI / 2 });
        app.stepN(2);
        app.frame(0);
      },
      defineLayers({ name: "world", sort: "y" }),
    );
    expect(quadLeftEdges(frame!)).toEqual([84, 100]);
  });

  function quadLeftEdges(vertices: Float32Array) {
    const stride = 4 * VERTEX_STRIDE_WORDS;
    return Array.from({ length: vertices.length / stride }, (_, i) => vertices[i * stride]);
  }

  test("ordinary sprite commands use each view's clip, including rotated edges and held targets", async () => {
    const fake = makeFakeRenderBindings();
    await runTest(
      Effect.gen(function* () {
        const app = yield* buildApp(
          createApp({ maxEntities: 16 })
            .layer(headlessPlatform())
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(spritePlugin)
            .use(nativeRender()),
        );
        const render = app.get(Render);
        render.resize(256, 128, 1);
        const assets = app.get(Assets);
        const texture = targetTexture(assets, "source");
        const preview = targetTexture(assets, "preview");
        yield* assets.whenLoaded();
        const camera = (x: number, offset: number, rotation: number) =>
          view2D({
            x,
            y: 0,
            zoom: 1,
            rotation,
            clearColor: 0,
            viewport: { x: offset, y: 0, width: 128, height: 128 },
          });
        const near = camera(0, 0, 0);
        const far = camera(5000, 128, Math.PI / 2);
        const source = {
          texture,
          view: { ...near, layerMask: 0, viewport: { x: 0, y: 0, width: 16, height: 16 } },
          everyFrames: 0,
          clearAlpha: 1,
        };
        const held = { texture: preview, view: camera(5000, 0, 0), everyFrames: 0, clearAlpha: 1 };
        const actors = [];
        for (const x of [0, 5000, 84, 9999]) {
          const sprite = app.world.spawn();
          actors.push(sprite);
          const edge = x === 84;
          addTransform(app.world, sprite, {
            x,
            rotation: edge ? Math.PI / 2 : 0,
            scaleY: edge ? 4 : 1,
          });
          app.world.add(sprite, Sprite, { texture, flipX: edge, layer: x === 9999 ? 1 : 0 });
        }
        app.step();
        render.setViews([near, far], [source, held]);
        app.frame(0);
        app.frame(0);
        const split = fake.submits.at(-1)!;
        const counts = [];
        for (let i = 0; i < split.cmds.length; i += CMD_STRIDE_WORDS) {
          if (split.cmds[i] === CMD_KIND_DRAW_INDEXED) counts.push(split.cmds[i + 4]);
        }
        expect(counts).toEqual([12, 6, 6]);
        expect(quadLeftEdges(split.vtxF32)).toEqual([-8, 116, 4992, 9991]);
        render.setViews([near], [source, held]);
        render.requestFrameDiagnostic();
        app.frame(0);
        expect(quadLeftEdges(fake.submits.at(-1)!.vtxF32)).toEqual([-8, 116, 9991]);
        expect(render.consumeFrameDiagnostic()!.stats).toMatchObject({ drawn: 3, culled: 1 });
        expect(render.drawnParts().map((p) => p.entity)).toEqual([
          actors[0]!,
          actors[2]!,
          actors[3]!,
        ]);
        expect(render.drawnPartsOf(actors[1]!)[0]?.matrix.tx).toBe(5000);
      }),
      nativePlatform({ bindings: fake.bindings }),
    );
  });

  test("tilemap keeps camera, frozen target and screen depth lists separate", async () => {
    const frames = await renderTiles(
      (maps, assets) => {
        targetTexture(assets, "map");
        const tileset = maps.defineTileSet({
          grid: { shape: "square", width: 16, height: 16 },
          sources: {
            "1": {
              texture: "tiles.png",
              columns: 2,
              rows: 1,
              tiles: { "0,0": { ySortOffset: 4 } },
            },
          },
        });
        return maps.define({
          layers: [
            { name: "field", tileset, ySort: true, chunks: { "0,0": ["1:0,0"], "3,0": ["1:0,0"] } },
            { name: "hud", tileset, ySort: true, chunks: { "0,0": ["1:0,0 1:1,0"] } },
          ],
        });
      },
      (app, map) => {
        const { layers } = spawnPresentationTilemap(app, { map });
        app.presentation.set(layers[1]!, TileLayer, { layer: 1 });
        const render = app.get(Render);
        const camera = (x: number, layerMask = 1) =>
          view2D({
            x,
            y: 8,
            zoom: 1,
            rotation: 0,
            clearColor: 0,
            layerMask,
            viewport: { x: 0, y: 0, width: 128, height: 64 },
          });
        const near = camera(8);
        const far = camera(1544);
        const target = {
          view: far,
          texture: targetTexture(app.get(Assets), "map"),
          everyFrames: 0,
          clearAlpha: 1,
        };
        render.setViews([near, far], [target]);
        app.step();
        app.frame(0);
        render.setViews([near], [target]);
        app.frame(0);
        render.setViews([camera(8, 0)], [target]);
        app.frame(0);
        render.setScreenLayersHidden!(true);
        app.frame(0);
      },
      defineLayers({ name: "field", sort: "y" }, { name: "hud", space: "screen" }),
    );
    expect(frames.map(quadLeftEdges)).toEqual([[1536, 0, 1536, 16, 0], [0, 16, 0], [16, 0], []]);
  });

  test("tilemap samples Tiled and continuous animations between steps and across the loop", async () => {
    const frames = await renderTiles(
      (maps) => {
        const sequence = [
          { tile: [0, 0], seconds: 0.125 },
          { tile: [1, 0], seconds: 0.125 },
        ] as const;
        const tileset = maps.defineTileSet({
          grid: { shape: "square", width: 16, height: 16 },
          sources: {
            "1": {
              texture: "tiles.png",
              columns: 3,
              rows: 1,
              tiles: {
                "0,0": { animation: { frames: sequence, timing: "inclusiveMilliseconds" } },
                "1,0": { animation: { frames: sequence } },
                "2,0": { animation: { frames: sequence, phase: "random" } },
              },
            },
          },
        });
        return maps.define({
          layers: [{ name: "floor", tileset, chunks: { "0,0": ["1:0,0 1:1,0 2*1:2,0"] } }],
        });
      },
      (app, map) => {
        spawnPresentationTilemap(app, { map });
        for (let i = 0; i < 90; i++) app.step();
        app.frame(0); // 1500 ms, exactly six loops
        app.frame(0.001); // 1501 ms, between simulation steps
        for (let i = 0; i < 7; i++) app.step();
        app.frame(1 / 120 - 0.001); // 1625 ms
        app.frame(0.001);
        for (let i = 0; i < 7; i++) app.step();
        app.frame(1 / 120 - 0.001); // 1750 ms
        app.frame(0.001);
      },
    );
    const first = 0.5 / 256;
    const second = 16.5 / 256;
    const samples = frames.map((vertices) =>
      [0, 1, 2, 3].map((cell) => vertices[cell * 4 * VERTEX_STRIDE_WORDS + 2]),
    );
    // The last two cells start 7/8 and 3/8 of a loop ahead.
    expect(samples).toEqual([
      [second, first, second, first],
      [first, first, second, first],
      [first, second, first, second],
      [second, second, first, second],
      [second, first, second, first],
      [first, first, second, first],
    ]);
  });

  test("encodes CMD_KIND_SET_RENDER_TARGET and breaks draw batch coalescing across targets", () => {
    const batch = new NativeBatchBuffer(8, 8);
    const clear = packRgbaU32(0x102030, 1);
    expect(clear).toBe(0x102030ff);
    expect(packRgbaU32(0xff8040, 0.5)).toBe(0x80402080);

    batch.setRenderTarget(9, clear, true);
    batch.pushQuad(0, 0, 10, 0, 10, 10, 0, 10, 0, 0, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 2);
    batch.setRenderTarget(0, 0, false);
    batch.pushQuad(0, 0, 10, 0, 10, 10, 0, 10, 0, 0, 1, 0, 1, 1, 0, 1, 1, 1, 1, 1, 1, 2);

    expect(batch.commandCount).toBe(4);
    expect(batch.drawCalls).toBe(2);
    expect(Array.from(batch.commandsU32.subarray(0, 6))).toEqual([
      CMD_KIND_SET_RENDER_TARGET,
      9,
      clear,
      1,
      0,
      0,
    ]);
    expect(Array.from(batch.commandsU32.subarray(12, 18))).toEqual([
      CMD_KIND_SET_RENDER_TARGET,
      0,
      0,
      0,
      0,
      0,
    ]);
  });

  test("renders fullscreen PostShader via offscreen RenderTarget while keeping screen UI un-distorted", () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
        PostShader,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets, Time, ShaderParamData],
    });
    const postDef = defineShader({
      name: "test-post-shock",
      uniforms: {
        uScreen: "vec2",
        uHurt: "float",
        uPad: "float",
        uShocks: { type: "vec4[]", length: 4 },
      },
      fragment: `
vec4 effect(vec2 uv) {
  vec4 c = source(uv);
  return vec4(c.rgb + vec3(uHurt * 0.2) + uShocks[3].rgb * 0.01, c.a);
}
`,
    });

    const cam = world.spawn();
    world.add(cam, PostShader, { enabled: false, shader: 101, map: 5 });
    const hero = world.spawn();
    addTransform(world, hero, { x: 100, y: 100 });
    world.add(hero, Sprite, { texture: 4, layer: 0 });

    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 2);
    render.registerBuiltinShaders();
    render.uploadTexture(4, new Uint8Array(16 * 16 * 4), 16, 16, true);
    render.uploadTexture(5, new Uint8Array(8 * 8 * 4), 8, 8, true);

    // Expose shader 101 through resolveShader cleanly.
    const origResolveShader = render.resolveShader.bind(render);
    render.resolveShader = (h) => (h === 101 ? postDef : origResolveShader(h));

    // Add a screen-space UI contributor item to verify UI draws AFTER PostShader on target 0.
    const uiLayerIndex = DEFAULT_LAYERS.index("ui");
    render.addContributor({
      collect(_alpha, _dt, emit) {
        emit({
          layer: uiLayerIndex,
          zIndex: 10,
          ySort: 0,
          tie: 1,
          emit(batch) {
            batch.pushQuad(
              0,
              0,
              40,
              0,
              40,
              20,
              0,
              20,
              0,
              0,
              1,
              0,
              1,
              1,
              0,
              1,
              1,
              1,
              1,
              1,
              BUILTIN_SHADER_BATCH,
              4,
            );
          },
        });
      },
    });

    render.setViews([
      view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 800, height: 600 },
        clearColor: 0x203040,
        camera: cam,
      }),
    ]);

    // 1. Disabled PostShader: zero offscreen RT allocation, zero CMD_KIND_SET_RENDER_TARGET.
    render.frame(1, 1 / 60);
    expect(fake.renderTargetCreates.length).toBe(0);
    const cmdsDisabled: number[] = [];
    for (let i = 0; i < fake.submits[0]!.cmdCount; i++) {
      cmdsDisabled.push(fake.submits[0]!.cmds[i * CMD_STRIDE_WORDS]!);
    }
    expect(cmdsDisabled).not.toContain(CMD_KIND_SET_RENDER_TARGET);

    // 2. Enable PostShader with >16 extended uniform floats (vec4[4] array) + secondary map.
    world.mutate(cam, PostShader, (p) => {
      p.enabled = true;
    });
    const shocks = new Float32Array(16);
    shocks[12] = 0.25;
    shocks[13] = 0.5;
    shocks[14] = 0.75;
    shocks[15] = 1.0;
    setUniforms(world, cam, PostShader, postDef, {
      uScreen: [800, 600],
      uHurt: 0.9,
      uPad: 0,
      uShocks: shocks,
    });

    const stopStats = render.collectStats();
    render.frame(1, 1 / 60);
    expect(render.stats.passes).toBe(2);
    stopStats();

    // Offscreen RT created at physical pixel resolution (800*2 x 600*2 = 1600x1200).
    expect(fake.renderTargetCreates.length).toBe(1);
    const postRtId = fake.renderTargetCreates[0]!.texId;
    expect(fake.renderTargetCreates[0]).toEqual({ texId: postRtId, w: 1600, h: 1200 });

    const sub = fake.submits[1]!;
    const decoded: number[][] = [];
    for (let i = 0; i < sub.cmdCount; i++) {
      decoded.push(Array.from(sub.cmds.subarray(i * CMD_STRIDE_WORDS, (i + 1) * CMD_STRIDE_WORDS)));
    }
    // Pass 1: SetRenderTarget(postRtId, 0x203040ff, 1) -> world sprite draw(tex=4)
    expect(decoded[0]).toEqual([CMD_KIND_SET_RENDER_TARGET, postRtId, 0x203040ff, 1, 0, 0]);
    const worldDrawIdx = decoded.findIndex((c) => c[0] === CMD_KIND_DRAW_INDEXED && c[2] === 4);
    const backToSurfaceIdx = decoded.findIndex(
      (c) => c[0] === CMD_KIND_SET_RENDER_TARGET && c[1] === 0,
    );
    const setCustomIdx = decoded.findIndex((c) => c[0] === CMD_KIND_SET_CUSTOM);
    const postDrawIdx = decoded.findIndex(
      (c) => c[0] === CMD_KIND_DRAW_INDEXED && c[2] === postRtId,
    );
    const uiDrawIdx = decoded.findIndex(
      (c, idx) => idx > postDrawIdx && c[0] === CMD_KIND_DRAW_INDEXED && c[2] === 4,
    );

    expect(worldDrawIdx).toBeGreaterThan(0);
    expect(backToSurfaceIdx).toBeGreaterThan(worldDrawIdx);
    expect(setCustomIdx).toBeGreaterThan(backToSurfaceIdx);
    // Secondary map texture (5) bound in SetCustom.
    expect(decoded[setCustomIdx]![2]).toBe(5);
    expect(postDrawIdx).toBeGreaterThan(setCustomIdx);
    // Screen-space UI drawn AFTER PostShader on main surface.
    expect(uiDrawIdx).toBeGreaterThan(postDrawIdx);

    // Verify PostShader extended uniforms packed into CustomValues UBO (offset = c[1] bytes).
    const customFloatBase = decoded[setCustomIdx]![1]! / 4;
    // uMeta (sizeW, sizeH) at +28, +29; uWrap.z (clampEdge = 1) at +34; uParams start at +36.
    expect(sub.uboF32[customFloatBase + 28]).toBe(800);
    expect(sub.uboF32[customFloatBase + 29]).toBe(600);
    expect(sub.uboF32[customFloatBase + 34]).toBe(1);
    expect(sub.uboF32[customFloatBase + 36]).toBe(800); // uScreen.x
    expect(sub.uboF32[customFloatBase + 37]).toBe(600); // uScreen.y
    expect(sub.uboF32[customFloatBase + 38]).toBeCloseTo(0.9, 5); // uHurt
    expect(sub.uboF32[customFloatBase + 36 + 16]).toBeCloseTo(0.25, 5); // uShocks[3].x
    expect(sub.uboF32[customFloatBase + 36 + 19]).toBeCloseTo(1.0, 5); // uShocks[3].w

    // 3. Resizing viewport recreates the same RT ID at new physical dimensions; steady frames reuse it.
    render.frame(1, 1 / 60);
    expect(fake.renderTargetCreates.length).toBe(1);
    render.resize(640, 360, 1);
    render.setViews([
      view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 640, height: 360 },
        clearColor: 0x203040,
        camera: cam,
      }),
    ]);
    render.frame(1, 1 / 60);
    expect(fake.renderTargetCreates.length).toBe(2);
    expect(fake.renderTargetCreates[1]).toEqual({ texId: postRtId, w: 640, h: 360 });

    render.dispose();
    expect(fake.textures.has(postRtId)).toBe(false);
  });

  test("bakes offscreen PrefabPortraits with loading/error states, overrides, outlines, caching, and cleanup", () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);

    const heroPrefab: CompiledPrefab = {
      file: "hero.prefab.json",
      root: 0,
      partIds: [],
      entities: [
        {
          id: "root",
          parent: -1,
          blueprint: defineBlueprint("hero.root", [
            entry(Transform2D, { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }),
          ]),
          references: [],
          relations: [],
        },
        {
          id: "body",
          parent: 0,
          blueprint: defineBlueprint("hero.body", [
            entry(Transform2D, { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }),
            entry(Sprite, {
              texture: 10,
              anchorX: 0.5,
              anchorY: 0.5,
              tint: 0xffffff,
              alpha: 1,
              visible: true,
            }),
          ]),
          references: [],
          relations: [],
        },
        {
          id: "hat",
          parent: 0,
          blueprint: defineBlueprint("hero.hat", [
            entry(Transform2D, { x: 0, y: -20, rotation: 0, scaleX: 1, scaleY: 1 }),
            entry(Sprite, {
              texture: 11,
              anchorX: 0.5,
              anchorY: 0.5,
              tint: 0xff0000,
              alpha: 1,
              visible: true,
              zIndex: 2,
            }),
          ]),
          references: [],
          relations: [],
        },
      ],
    };

    const statuses = new Map<number, AssetStatus>([
      [10, { state: "pending" }],
      [11, { state: "pending" }],
    ]);
    const assetsStub = {
      status: (h: number): AssetStatus => statuses.get(h) ?? { state: "released" },
    };

    const source = createPrefabPortraitSource(render, assetsStub);

    // 1. Pending asset returns `{ status: "loading" }` without allocating any RT.
    expect(source.resolve({ prefab: heroPrefab, width: 64, height: 64 })).toEqual({
      status: "loading",
    });
    expect(fake.renderTargetCreates.length).toBe(0);

    // 2. Failed asset returns `{ status: "error" }`.
    const loadErr = new AssetLoadError({
      kind: "texture",
      path: "hero_body.png",
      failures: [
        { handle: 10, kind: "texture", path: "hero_body.png", reason: "missing texture 10" },
      ],
    });
    statuses.set(10, { state: "failed", error: loadErr });
    const failedSnap = source.resolve({ prefab: heroPrefab, width: 64, height: 64 });
    expect(failedSnap.status).toBe("error");
    if (failedSnap.status === "error") expect(failedSnap.error).toBe(loadErr);

    // 3. Once loaded, resolve returns `{ status: "ready" }` with negative handle and queues one-shot bake.
    render.uploadTexture(10, new Uint8Array(32 * 32 * 4), 32, 32, true);
    render.uploadTexture(11, new Uint8Array(16 * 16 * 4), 16, 16, true);
    statuses.set(10, { state: "loaded" });
    statuses.set(11, { state: "loaded" });

    const snap1 = source.resolve({
      prefab: heroPrefab,
      width: 64,
      height: 64,
      pixelRatio: 2,
      padding: 4,
      background: 0x112233,
      backgroundAlpha: 1,
    });
    expect(snap1.status).toBe("ready");
    if (snap1.status !== "ready") throw new Error("expected ready");

    const { portrait } = snap1;
    expect(isPortraitTextureHandle(portrait.textureHandle)).toBe(true);
    expect(portrait.width).toBe(64);
    expect(portrait.height).toBe(64);
    expect(render.textureSize(portrait.textureHandle)).toEqual({ width: 64, height: 64 });
    const resolvedEntry = render.resolveTexture(portrait.textureHandle);
    expect(resolvedEntry).toBeDefined();
    expect(resolvedEntry!.pageWidth).toBe(128);
    expect(resolvedEntry!.pageHeight).toBe(128);

    // Cache hit returns the exact same negative textureHandle without allocating a second RT.
    const snapHit = source.resolve({
      prefab: heroPrefab,
      width: 64,
      height: 64,
      pixelRatio: 2,
      padding: 4,
      background: 0x112233,
      backgroundAlpha: 1,
    });
    expect(snapHit.status).toBe("ready");
    if (snapHit.status === "ready") {
      expect(snapHit.portrait.textureHandle).toBe(portrait.textureHandle);
      snapHit.portrait.release();
    }
    expect(fake.renderTargetCreates.length).toBe(1);

    // First frame executes the queued offscreen bake pass before switching to main surface 0.
    render.frame(1, 1 / 60);
    const frame1Cmds: number[][] = [];
    for (let i = 0; i < fake.submits[0]!.cmdCount; i++) {
      frame1Cmds.push(
        Array.from(
          fake.submits[0]!.cmds.subarray(i * CMD_STRIDE_WORDS, (i + 1) * CMD_STRIDE_WORDS),
        ),
      );
    }
    expect(frame1Cmds[0]).toEqual([
      CMD_KIND_SET_RENDER_TARGET,
      resolvedEntry!.texId,
      0x112233ff,
      1,
      0,
      0,
    ]);
    // Both body (10) and hat (11) drawn into the portrait RT before returning to surface 0.
    const surfaceSwitch = frame1Cmds.findIndex(
      (c) => c[0] === CMD_KIND_SET_RENDER_TARGET && c[1] === 0,
    );
    expect(surfaceSwitch).toBeGreaterThan(2);
    const portraitDraws = frame1Cmds
      .slice(1, surfaceSwitch)
      .filter((c) => c[0] === CMD_KIND_DRAW_INDEXED)
      .map((c) => c[2]);
    expect(portraitDraws).toEqual([10, 11]);

    // Second frame does NOT re-bake the already-baked portrait!
    render.frame(1, 1 / 60);
    const frame2Kinds: number[] = [];
    for (let i = 0; i < fake.submits[1]!.cmdCount; i++) {
      frame2Kinds.push(fake.submits[1]!.cmds[i * CMD_STRIDE_WORDS]!);
    }
    expect(frame2Kinds).not.toContain(CMD_KIND_SET_RENDER_TARGET);

    // 4. Overrides (hiding hat) + portrait outline creates a distinct cache entry and runs 2 bake passes.
    const snapOutlined = source.resolve({
      prefab: heroPrefab,
      width: 64,
      height: 64,
      overrides: { hat: { Sprite: { visible: false } } },
      outline: { color: 0x000000, width: 2, alpha: 1 },
    });
    expect(snapOutlined.status).toBe("ready");
    if (snapOutlined.status !== "ready") throw new Error("expected outlined ready");
    expect(snapOutlined.portrait.textureHandle).not.toBe(portrait.textureHandle);
    const outlinedTex = render.resolveTexture(snapOutlined.portrait.textureHandle)!;

    render.frame(1, 1 / 60);
    const frame3RtCmds: number[][] = [];
    for (let i = 0; i < fake.submits[2]!.cmdCount; i++) {
      const cmd = Array.from(
        fake.submits[2]!.cmds.subarray(i * CMD_STRIDE_WORDS, (i + 1) * CMD_STRIDE_WORDS),
      );
      if (cmd[0] === CMD_KIND_SET_RENDER_TARGET) frame3RtCmds.push(cmd);
    }
    // Pass 1: scratch RT (transparent), Pass 2: outlinedTex.texId, Pass 3: main surface 0.
    expect(frame3RtCmds.length).toBe(3);
    expect(frame3RtCmds[1]![1]).toBe(outlinedTex.texId);
    expect(frame3RtCmds[2]![1]).toBe(0);

    // 5. Invalid override reports clean error snapshot.
    const badSnap = source.resolve({
      prefab: heroPrefab,
      width: 64,
      height: 64,
      overrides: { nonexistent: { Sprite: { visible: false } } },
    });
    expect(badSnap.status).toBe("error");

    // 6. Bounded LRU eviction destroys oldest unreferenced RT when cache exceeds maxUnusedEntries.
    const tinyCache = new NativePrefabPortraitCache(render, { maxUnusedEntries: 1 });
    const hA = tinyCache.acquire({ prefab: heroPrefab, width: 32, height: 32 });
    const hB = tinyCache.acquire({ prefab: heroPrefab, width: 48, height: 48 });
    hA.release();
    expect(fake.textures.has(hA.texId)).toBe(true); // kept in LRU (1 unused)
    hB.release();
    expect(fake.textures.has(hA.texId)).toBe(false); // evicted from LRU!
    expect(fake.textures.has(hB.texId)).toBe(true);
    tinyCache.dispose();
    expect(fake.textures.has(hB.texId)).toBe(false);

    // 7. Disposing NativeRender cleans up all cached portrait RTs and scratch outline RTs.
    portrait.release();
    snapOutlined.portrait.release();
    render.dispose();
    expect(fake.textures.size).toBe(0);
  });

  test("lazily registers builtin shaders on first frame and keys custom shaders by source content", () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);

    // Calling frame() without prepare()/registerBuiltinShaders() still registers all 7 builtins.
    render.frame(1, 1 / 60);
    expect(fake.shaders.length).toBe(7);

    // Two shaders with identical name, blend, and fragment.length must NOT collide.
    const defA = defineShader({
      name: "same",
      uniforms: {},
      fragment: "vec4 effect(vec2 uv) { return vec4(1.0, 0.0, 0.0, 1.0); }",
    });
    const defB = defineShader({
      name: "same",
      uniforms: {},
      fragment: "vec4 effect(vec2 uv) { return vec4(0.0, 1.0, 0.0, 1.0); }",
    });
    expect(defA.fragment.length).toBe(defB.fragment.length);
    const idA = render.compileCustomShader(defA, BlendMode.Normal);
    const idB = render.compileCustomShader(defB, BlendMode.Normal);
    expect(idA).toBeGreaterThan(0);
    expect(idB).toBeGreaterThan(0);
    expect(idA).not.toBe(idB);
    render.dispose();
  });

  test("subtracts viewport offset on non-PostShader views, restricts single sub-viewports, and offsets tilemap culling", () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const e = world.spawn();
    addTransform(world, e, { x: 0, y: 0 });
    world.add(e, Sprite, { texture: 4, layer: 0 });
    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);
    render.uploadTexture(4, new Uint8Array(16 * 16 * 4), 16, 16, true);

    // Single non-fullscreen letterboxed view at (100, 50, 400, 300)
    const subView = view2D({
      x: 0,
      y: 0,
      zoom: 1,
      rotation: 0,
      viewport: { x: 100, y: 50, width: 400, height: 300 },
      clearColor: 0x000000,
    });
    render.setViews([subView]);
    render.frame(1, 1 / 60);

    const sub = fake.submits[0]!;
    // UBO world transform tx/ty must be viewport-local (200, 150), NOT doubled (300, 200).
    expect(sub.uboF32[20]).toBeCloseTo(200, 4);
    expect(sub.uboF32[21]).toBeCloseTo(150, 4);
    const decoded: number[][] = [];
    for (let i = 0; i < sub.cmdCount; i++) {
      decoded.push(Array.from(sub.cmds.subarray(i * CMD_STRIDE_WORDS, (i + 1) * CMD_STRIDE_WORDS)));
    }
    expect(decoded).toContainEqual([CMD_KIND_SET_VIEWPORT, 100, 50, 400, 300, 0]);
    expect(decoded).toContainEqual([CMD_KIND_SCISSOR, 100, 50, 400, 300, 0]);

    // Tilemap visibleWorldRect must unproject [vx, vx+vw] x [vy, vy+vh], centered at (0, 0).
    const rect = visibleWorldRect(subView, 1, 0, 0, 1, 0, 0, 0);
    expect(rect.x + rect.width / 2).toBeCloseTo(0, 4);
    expect(rect.y + rect.height / 2).toBeCloseTo(0, 4);
    render.dispose();
  });

  test("retains pendingOffscreenPasses when submitFrame fails and clears once it succeeds", () => {
    const fake = makeFakeRenderBindings();
    let failSubmit = true;
    const origSubmit = fake.bindings.submitFrame;
    fake.bindings.submitFrame = (...args) => (failSubmit ? -2 : origSubmit(...args));

    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);

    let emitCount = 0;
    render.enqueueOffscreenPass({
      emit() {
        emitCount++;
        return 1;
      },
    });

    render.frame(1, 1 / 60);
    expect(emitCount).toBe(1);
    // Failed submit retained the pass so next frame retries it
    failSubmit = false;
    render.frame(1, 1 / 60);
    expect(emitCount).toBe(2);
    // Successful submit cleared the pass so third frame does not re-emit
    render.frame(1, 1 / 60);
    expect(emitCount).toBe(2);
    render.dispose();
  });

  test("bindAssets deduplicates loadImage across atlas regions, honours ?alphaMode=no-premultiply-alpha, and avoids UAF on dispose", async () => {
    const fake = makeFakeRenderBindings();
    const uploads: { texId: number; linear: boolean; premultiply: boolean }[] = [];
    fake.bindings.uploadImageBytes = (
      _host,
      texId,
      _bytes,
      linear,
      premultiply,
      _cx,
      _cy,
      _cw,
      _ch,
      outWH,
    ) => {
      uploads.push({ texId, linear, premultiply });
      outWH[0] = 64;
      outWH[1] = 64;
      return 0;
    };

    const loadCalls: string[] = [];
    const layers = new Uint8Array([1, 0, 0, 0, 2, 0, 0, 0, 1, 254, 3, 0, 5, 6, 7, 8]);
    const materialUploads: unknown[] = [];
    fake.bindings.uploadTexture = (_host, _id, bytes, width, height, _linear, material) => {
      materialUploads.push({ bytes, width, height, material });
      return 0;
    };
    const slowStarted = Promise.withResolvers<void>();
    let releaseSlow: ((bytes: Uint8Array) => void) | undefined;
    const platformStub = {
      texturePath: (path: string) => (path.endsWith(".layers.png") ? "packed/" + path : path),
      fetchBytes: (url: string) =>
        Effect.succeed(url === "packed/ground.layers.png" ? layers : layers.subarray(0, 9)),
      loadImage: (url: string) => {
        loadCalls.push(url);
        if (url === "slow.png") {
          slowStarted.resolve();
          return Effect.promise(
            () =>
              new Promise<{ width: number; height: number; source: TexImageSource }>((resolve) => {
                releaseSlow = (bytes) =>
                  resolve({ width: 0, height: 0, source: bytes as unknown as TexImageSource });
              }),
          );
        }
        return Effect.succeed({
          width: 0,
          height: 0,
          source: new Uint8Array([1, 2, 3, 4]) as unknown as TexImageSource,
        });
      },
      fetchText: () => Effect.succeed(""),
    };

    const loaders = new Map<
      string,
      { load: (path: string, ask: any) => Effect.Effect<any, any> }
    >();
    const assetsStub = {
      status: () => ({ state: "loaded" as const }),
      setLoader(kind: string, loader: any) {
        loaders.set(kind, loader);
        return { get: () => undefined, release() {} };
      },
    } as any;

    const world = new World({
      components: [Transform2D, GlobalTransform2D, PrevGlobalTransform2D, Inherit2D, Sprite],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.bindAssets(assetsStub, platformStub);

    const texLoader = loaders.get("texture")!;
    const ground = await Effect.runPromise(
      texLoader.load("ground.layers.png", (ask: any) => ask()),
    );
    expect(ground).toMatchObject({ width: 1, height: 1 });
    expect(materialUploads).toEqual([
      { bytes: layers.subarray(8), width: 1, height: 1, material: { kind: "layers", layers: 2 } },
    ]);
    const broken = await Effect.runPromiseExit(
      texLoader.load("bad.srgba.png", (ask: any) => ask()),
    );
    expect(broken._tag).toBe("Failure");
    expect(materialUploads).toHaveLength(1);
    expect(loadCalls).toHaveLength(0);
    // 1. Two concurrent regions of the same atlas call loadImage and uploadImageBytes ONLY ONCE.
    const [r1, r2] = await Effect.runPromise(
      Effect.all(
        [
          texLoader.load("atlas.png#xywh=0,0,16,16", (ask: any) => ask()),
          texLoader.load("atlas.png#xywh=16,0,16,16", (ask: any) => ask()),
        ],
        { concurrency: "unbounded" },
      ),
    );
    expect(r1.texId).toBe(r2.texId);
    expect(loadCalls.filter((u) => u === "atlas.png").length).toBe(1);
    expect(uploads.length).toBe(1);
    expect(uploads[0]!.premultiply).toBe(true);

    // 2. ?alphaMode=no-premultiply-alpha strips query before loadImage and passes premultiply=false.
    await Effect.runPromise(
      texLoader.load("lut.png?alphaMode=no-premultiply-alpha", (ask: any) => ask()),
    );
    expect(loadCalls).toContain("lut.png");
    expect(uploads[1]!.premultiply).toBe(false);

    // 3. Disposing while a load is in flight never calls uploadImageBytes (no FFI UAF).
    const slowPromise = Effect.runPromiseExit(texLoader.load("slow.png", (ask: any) => ask()));
    await slowStarted.promise;
    render.dispose();
    releaseSlow?.(new Uint8Array([9, 9, 9, 9]));
    const exit = await slowPromise;
    expect(exit._tag).toBe("Failure");
    expect(uploads.length).toBe(2);
  });

  test("sortDrawItems is stable across equal keys", () => {
    const items: NativeDrawItem[] = Array.from({ length: 50 }, (_, idx) => ({
      layer: 0,
      zIndex: 0,
      ySort: 0,
      tie: 0x700000,
      emit: Object.assign(() => {}, { order: idx }),
    }));
    sortDrawItems(items);
    expect(items.map((item) => (item.emit as any).order)).toEqual(
      Array.from({ length: 50 }, (_, idx) => idx),
    );
  });

  test("shares canonical PrefabPortraitNotReadyError, defaults maxUnusedEntries to 0, and tracks scaleMode/rendered", () => {
    expect(PrefabPortraitNotReadyError).toBe(CanonicalPrefabPortraitNotReadyError);

    const fake = makeFakeRenderBindings();
    const world = new World({
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);
    render.uploadTexture(10, new Uint8Array(16 * 16 * 4), 16, 16, true);

    const prefab: CompiledPrefab = {
      file: "unit.prefab.json",
      root: 0,
      partIds: [],
      entities: [
        {
          id: "root",
          parent: -1,
          blueprint: defineBlueprint("unit.root", [
            entry(Transform2D, { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1 }),
            entry(Sprite, { texture: 10, visible: true, alpha: 1 }),
          ]),
          references: [],
          relations: [],
        },
      ],
    };

    const hLinear = render.acquirePrefabPortrait({
      prefab,
      width: 32,
      height: 32,
      scaleMode: "linear",
    });
    const hNearest = render.acquirePrefabPortrait({
      prefab,
      width: 32,
      height: 32,
      scaleMode: "nearest",
    });
    expect(hLinear.key).not.toBe(hNearest.key);
    expect(hLinear.rendered).toBe(false);
    render.frame(1, 1 / 60);
    expect(hLinear.rendered).toBe(true);

    // Default maxUnusedEntries === 0 destroys RT immediately on final release per spec.
    const texId = hLinear.texId;
    hLinear.release();
    expect(fake.textures.has(texId)).toBe(false);
    hNearest.release();
    render.dispose();
  });

  test("lastFramePresents resets at each NativeRender frame boundary across publish, skip, and failure paths", () => {
    const fake = makeFakeRenderBindings();
    const world = new World({
      maxEntities: 16,
      components: [
        Transform2D,
        GlobalTransform2D,
        PrevGlobalTransform2D,
        Inherit2D,
        Sprite,
        NineSlice,
        TilingSprite,
        Flash2D,
        Material,
        SortOrigin,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets],
    });
    const fakeApp = { world, hasPresentation: false, stepDt: 1 / 60 } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);

    // Consecutive published frames must report 1 present each (never accumulating 1, 2, 3...).
    render.frame(1, 1 / 60);
    expect(render.lastFramePresents).toBe(1);
    render.frame(1, 1 / 60);
    expect(render.lastFramePresents).toBe(1);
    render.frame(1, 1 / 60);
    expect(render.lastFramePresents).toBe(1);

    // Failed submit (rc < 0) resets lastFramePresents to 0 without publishing canvas.
    const origSubmit = fake.bindings.submitFrame;
    fake.bindings.submitFrame = () => -1;
    render.frame(1, 1 / 60);
    expect(render.lastFramePresents).toBe(0);

    // Quit signal (rc === 1) skips publishing canvas and resets lastFramePresents to 0.
    fake.bindings.submitFrame = () => 1;
    render.frame(1, 1 / 60);
    expect(render.lastFramePresents).toBe(0);

    // Restoring submit returns to 1 present per frame.
    fake.bindings.submitFrame = origSubmit;
    render.frame(1, 1 / 60);
    expect(render.lastFramePresents).toBe(1);

    // Disposed skip path resets lastFramePresents to 0.
    render.dispose();
    render.frame(1, 1 / 60);
    expect(render.lastFramePresents).toBe(0);
  });
});
