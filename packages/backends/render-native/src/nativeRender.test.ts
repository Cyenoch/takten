import { describe, expect, test } from "bun:test";
import { Assets } from "@takten/assets";
import { CurrentApp, Time, type App } from "@takten/core";
import { World } from "@takten/ecs";
import type { NativeHostBindings, NativeHostHandle } from "@takten/platform/native";
import {
  BlendMode,
  DEFAULT_LAYERS,
  defineShader,
  Material,
  Render,
  SortOrigin,
} from "@takten/render";
import { Flash2D, NineSlice, SliceFill, Sprite, TilingSprite } from "@takten/sprite";
import { CHUNK_SIZE, TileLayer, Tilemaps, type LiveLayer } from "@takten/tilemap";
import {
  addTransform,
  ChildOf,
  DrawnOffsets,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
} from "@takten/transform";
import { Effect, Layer } from "effect";

import { NativeRender } from "./backend";
import { nativeTilemap } from "./tilemap";
import {
  BUILTIN_SHADER_ADDITIVE,
  BUILTIN_SHADER_BATCH,
  BUILTIN_SHADER_MATERIAL_ADD,
  BUILTIN_SHADER_MATERIAL_MULTIPLY,
  BUILTIN_SHADER_MATERIAL_NORMAL,
  BUILTIN_SHADER_MATERIAL_SCREEN,
  BUILTIN_SHADER_UI_SDF,
  CMD_KIND_CLEAR_SCISSOR,
  CMD_KIND_DRAW_INDEXED,
  CMD_KIND_SCISSOR,
  CMD_KIND_SET_CUSTOM,
  CMD_KIND_SET_GLOBALS,
  CMD_STRIDE_WORDS,
  CUSTOM_UBO_SLOTS,
  GLOBALS_ALIGN_BYTES,
  GLOBALS_UBO_BYTES,
  GLOBALS_UBO_FLOATS,
  NativeBatchBuffer,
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

function makeFakeRenderBindings() {
  const shaders: { id: number; wgsl: string; flags: number }[] = [];
  const textures = new Map<number, { w: number; h: number; linear: boolean }>();
  const submits: {
    clear: [number, number, number, number];
    uboBytes: number;
    vtxBytes: number;
    vtxF32: Float32Array;
    idxBytes: number;
    cmds: Uint32Array;
    cmdCount: number;
  }[] = [];

  const bindings: NativeHostBindings = {
    init: () => 1,
    lastError: () => 0,
    windowInfo() {},
    setTitle() {},
    setFullscreen() {},
    setPresentMode() {},
    pollEvents: () => 0,
    setTextInput() {},
    clipboardGet: () => 0,
    clipboardSet() {},
    registerShader(_host, id, wgslBytes, flags) {
      shaders.push({ id, wgsl: new TextDecoder().decode(wgslBytes), flags });
      return 0;
    },
    uploadTexture(_host, texId, _rgba, width, height, linear) {
      textures.set(texId, { w: width, h: height, linear });
      return 0;
    },
    destroyTexture(_host, texId) {
      textures.delete(texId);
    },
    submitFrame(_host, clearR, clearG, clearB, clearA, ubo, vtx, idx, cmds, cmdCount) {
      const vtxCopy = vtx.slice();
      submits.push({
        clear: [clearR, clearG, clearB, clearA],
        uboBytes: ubo.byteLength,
        vtxBytes: vtx.byteLength,
        vtxF32: new Float32Array(vtxCopy.buffer, vtxCopy.byteOffset, vtxCopy.byteLength / 4),
        idxBytes: idx.byteLength,
        cmds: cmds.slice(0, cmdCount * CMD_STRIDE_WORDS),
        cmdCount,
      });
      return 0;
    },
    readbackRgba(_host, outBuf, outWH) {
      outWH[0] = 2;
      outWH[1] = 2;
      outBuf.fill(255, 0, 16);
      return 0;
    },
    free() {},
    audioInit: () => 0,
    audioLoadBytes: () => 0,
    audioUnload() {},
    audioPlay: () => 0,
    audioSetVoice() {},
    audioStopVoice() {},
    audioSeekVoice() {},
    audioVoicePos: () => 0,
    audioSetBusGain() {},
    audioSetSuspended() {},
  };

  return { bindings, shaders, textures, submits };
}

describe("batcher.wgsl", () => {
  test("defines expected bindings and entry points with zero pixi references", () => {
    const src = batchWgsl(1, false, false);
    expect(src).toContain("@group(0) @binding(0) var<uniform> globalUniforms: GlobalUniforms;");
    expect(src).toContain("@group(1) @binding(0) var uTexture0: texture_2d<f32>;");
    expect(src).toContain("@group(1) @binding(1) var uSampler0: sampler;");
    expect(src).toContain("@vertex fn mainVertex");
    expect(src).toContain("@fragment fn mainFragment");
    expect(src.toLowerCase()).not.toContain("pixi");

    const flashing = batchWgsl(2, true, true);
    expect(flashing).toContain("@location(4) aFlash: vec4<f32>");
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
      expect(batch.submitTo(fake.bindings, 1, 0, 0, 0, 1)).toBe(0);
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
    render.frame(1, 1 / 60);
    expect(render.stats.draws).toBe(2);
    expect(render.stats.vertices).toBe(12);
    expect(render.stats.passes).toBe(1);
    expect(render.stats.drawn).toBe(2);
    expect(render.stats.uploadBytes).toBeGreaterThan(0);
    stopStats();

    expect(fake.submits.length).toBe(1);
    // Cmd 0: SetGlobals(0), Cmd 1: DrawIndexed(tex=3), Cmd 2: DrawIndexed(tex=2)
    expect(fake.submits[0]!.cmdCount).toBe(3);
    expect(fake.submits[0]!.cmds[0]).toBe(CMD_KIND_SET_GLOBALS);
    // Lower zIndex (e2, tex 3) drawn first.
    expect(fake.submits[0]!.cmds[8]).toBe(3);
    expect(fake.submits[0]!.cmds[14]).toBe(2);
    expect(render.drawnParts().map((p) => p.entity)).toEqual([e2, e1]);

    // Canvas texture throws explicit error.
    expect(() => render.createCanvasTexture({ width: 10, height: 10 } as any)).toThrow(/Canvas2D/i);

    // Screenshot calls readback
    const url = await Effect.runPromise(render.screenshot());
    expect(url.startsWith("data:application/octet-stream;base64,")).toBe(true);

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

    expect(batch.submitTo(fake.bindings, 1, 0, 0, 0, 1)).toBe(0);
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

  test("tilemap contributor applies a genuine 0.5-pixel UV inset without double division", async () => {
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
        TileLayer,
      ],
      relations: [ChildOf],
      resources: [DrawnOffsets, Time],
    });
    const tileEntity = world.spawn();
    addTransform(world, tileEntity, { x: 0, y: 0 });
    world.add(tileEntity, TileLayer, {
      visible: true,
      alpha: 1,
      layer: 0,
      zIndex: 0,
      tint: 0xffffff,
    });

    const fakeApp = { world, hasPresentation: false } as unknown as App;
    const render = new NativeRender(fakeApp, fake.bindings, 1, { layers: DEFAULT_LAYERS });
    render.resize(800, 600, 1);
    render.uploadTexture(2, new Uint8Array(256 * 128 * 4), 256, 128, true);

    const cells = new Uint32Array(CHUNK_SIZE * CHUNK_SIZE);
    cells[0] = 1;
    const fakeLayer = {
      tileset: {
        grid: {
          cellToLocal(out: { x: number; y: number }, col: number, row: number) {
            out.x = col * 16;
            out.y = row * 16;
          },
        },
        tile: () => ({
          source: { texture: "tiles.png" },
          frame: { x: 16, y: 32, width: 16, height: 16 },
          offsetX: 0,
          offsetY: 0,
          transform: 0,
          tint: 0xffffffff,
        }),
      },
      chunksIn: () => [{ cx: 0, cy: 0, cells }],
    } as unknown as LiveLayer;

    let pluginLayer: Layer.Layer<never, never, Assets | CurrentApp | Render | Tilemaps> | undefined;
    nativeTilemap().build({
      layer(l: Layer.Layer<never, never, Assets | CurrentApp | Render | Tilemaps>) {
        pluginLayer = l;
      },
    } as any);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          yield* Layer.build(
            pluginLayer!.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(CurrentApp, fakeApp),
                  Layer.succeed(Render, render),
                  Layer.succeed(Tilemaps, {
                    tryLayer: (e: unknown) => (e === tileEntity ? fakeLayer : undefined),
                    tryPresentationLayer: () => undefined,
                  } as any),
                  Layer.succeed(Assets, {
                    byPath: () => 2,
                  } as any),
                ),
              ),
            ),
          );
          render.frame(1, 1 / 60);
        }),
      ),
    );

    expect(fake.submits.length).toBe(1);
    const vtx = fake.submits[0]!.vtxF32;
    // Top-left vertex UV = ((16 + 0.5) / 256, (32 + 0.5) / 128)
    expect(vtx[2]).toBeCloseTo(16.5 / 256, 6);
    expect(vtx[3]).toBeCloseTo(32.5 / 128, 6);
    // Bottom-right vertex (vertex 2) UV = ((16 + 16 - 0.5) / 256, (32 + 16 - 0.5) / 128)
    expect(vtx[2 * VERTEX_STRIDE_WORDS + 2]).toBeCloseTo(31.5 / 256, 6);
    expect(vtx[2 * VERTEX_STRIDE_WORDS + 3]).toBeCloseTo(47.5 / 128, 6);
    render.dispose();
  });
});
