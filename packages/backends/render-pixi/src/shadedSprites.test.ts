import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  DEFAULT_LAYERS,
  defineShader,
  headlessRender,
  Material,
  setUniforms,
  type ShaderDef,
} from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import {
  Container,
  GlUboSystem,
  GpuUboSystem,
  InstructionSet,
  Mesh,
  Texture,
  TextureSource,
  type Renderer,
  type UniformGroup,
} from "pixi.js";

import { isBatchedSpriteShader, usesParamAttributes } from "./customUniforms";
import { DrawList } from "./drawList";
import { createMaterialSync } from "./materials";
import { loadWebGPU } from "./programs";
import {
  createMockShadedWebGLRenderer,
  createMockShadedWebGPURenderer,
  withHeadlessDomAdapter,
} from "./renderTestHarness";
import { shadedUniforms } from "./shadedShader";
import { shadedWgsl } from "./shadedShader.wgsl";
import { ShadedSprite, ShadedSpritePipe } from "./shadedSprites";

test("<= 16 scalar shader keeps aParams attribute fast path while 32-float array shader batches 100 sprites into 1 WebGL2/WebGPU draw call", async () => {
  await loadWebGPU();
  withHeadlessDomAdapter(() => {
    const smallShader = defineShader({
      name: "smallFast16",
      uniforms: { uA: "vec4", uB: "vec4", uC: "vec4", uD: "vec4" },
      fragment: "vec4 effect(vec2 uv) { return source(uv) + uA + uD; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uA + uD; }",
    });
    const array32Shader = defineShader({
      name: "array32",
      uniforms: {
        uScale: "float",
        uBias: "vec2",
        uWeights: { type: "float[]", length: 5 },
        uStops: { type: "vec4[]", length: 6 },
      },
      fragment:
        "vec4 effect(vec2 uv) { return source(uv) * uScale + vec4(uBias, uWeights[4], 1.0) + uStops[5]; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uScale + vec4<f32>(uBias, uWeights[4], 1.0) + uStops[5]; }",
    });
    const tooLargeShader = defineShader({
      name: "huge80",
      uniforms: { uBig: { type: "vec4[]", length: 20 } },
      fragment: "vec4 effect(vec2 uv) { return source(uv) + uBig[0]; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uBig[0]; }",
    });

    expect(usesParamAttributes(smallShader)).toBe(true);
    expect(isBatchedSpriteShader(smallShader)).toBe(true);
    expect(usesParamAttributes(array32Shader)).toBe(false);
    expect(isBatchedSpriteShader(array32Shader)).toBe(true);
    expect(isBatchedSpriteShader(tooLargeShader)).toBe(false);

    const app = buildTestApp(
      createApp({ maxEntities: 256 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const shaders = new Map<number, ShaderDef>([[1, array32Shader]]);
    const sync = createMaterialSync({
      app,
      drawList,
      layers: containers,
      textureOf: () => Texture.WHITE,
      shaderOf: (h) => shaders.get(h),
      renderer: () => undefined,
    });

    for (let i = 0; i < 100; i++) {
      const e = world.spawn();
      addTransform(world, e, { x: i * 4, y: 0 });
      world.add(e, Sprite, { texture: 1 });
      world.add(e, Material, { shader: 1 });
      setUniforms(world, e, Material, array32Shader, {
        uScale: i + 1,
        uBias: [i * 2, i * 3],
        uWeights: [1, 2, 3, 4, i + 0.5],
        uStops: Float32Array.from({ length: 24 }, (_, k) => i * 100 + k),
      });
    }

    app.step();
    drawList.begin(1);
    sync.update(1);
    drawList.finish();

    const sprites = containers
      .flatMap((c) => c.children)
      .filter((c): c is ShadedSprite => c instanceof ShadedSprite);
    const meshes = containers
      .flatMap((c) => c.children)
      .filter((c): c is Mesh => c instanceof Mesh);
    expect(sprites).toHaveLength(100);
    expect(meshes).toHaveLength(0);

    // WebGL2: 100 sprites * 8 vec4s = 800 vec4s <= 1024 vec4s (16 KB UBO) -> 1 single instanced draw call!
    const glMock = createMockShadedWebGLRenderer();
    const glPipe = new ShadedSpritePipe(glMock.renderer as unknown as Renderer);
    const glSet = new InstructionSet();
    for (const s of sprites) glPipe.addRenderable(s, glSet);
    expect(glSet.instructionSize).toBe(1);
    glPipe.execute(glSet.instructions[0] as never);
    expect(glMock.draws).toHaveLength(1);
    expect(glMock.draws[0]!.instanceCount).toBe(100);
    expect(glMock.draws[0]!.baseInstance).toBe(0);
    // Sprite 99 starts at 99 * 32 floats in the std140 UBO array.
    const glSnap = glMock.draws[0]!.uboDataSnapshot!;
    expect(glSnap[99 * 32 + 0]).toBe(100); // uScale
    expect(glSnap[99 * 32 + 7]).toBe(99.5); // uWeights[4]
    expect(glSnap[99 * 32 + 31]).toBe(99 * 100 + 23); // uStops[5].w

    // WebGPU: 100 sprites -> 1 single instanced draw call with storage buffer matching std140 layout bit-for-bit!
    const gpuMock = createMockShadedWebGPURenderer();
    const gpuPipe = new ShadedSpritePipe(gpuMock.renderer as unknown as Renderer);
    const gpuSet = new InstructionSet();
    for (const s of sprites) gpuPipe.addRenderable(s, gpuSet);
    expect(gpuSet.instructionSize).toBe(1);
    gpuPipe.execute(gpuSet.instructions[0] as never);
    expect(gpuMock.draws).toHaveLength(1);
    expect(gpuMock.draws[0]!.instanceCount).toBe(100);
    expect(gpuMock.draws[0]!.firstInstance).toBe(0);
    const gpuSnap = gpuMock.draws[0]!.storageFloats!;
    expect(Array.from(gpuSnap.subarray(0, 100 * 32))).toEqual(
      Array.from(glSnap.subarray(0, 100 * 32)),
    );

    glPipe.destroyInstructionSet(glSet);
    glPipe.destroy();
    gpuPipe.destroyInstructionSet(gpuSet);
    gpuPipe.destroy();
    sync.dispose();
  });
});

test("WebGL2 16 KB UBO chunks cleanly via uBaseInstance when exceeding 1024 vec4 capacity and reuses buffers with zero steady-state allocations", async () => {
  await loadWebGPU();
  withHeadlessDomAdapter(() => {
    // 64 floats = 16 vec4s per instance -> 1024 / 16 = 64 instances per 16 KB UBO chunk.
    const shader64 = defineShader({
      name: "shader64",
      uniforms: { uTable: { type: "vec4[]", length: 16 } },
      fragment: "vec4 effect(vec2 uv) { return source(uv) + uTable[0] + uTable[15]; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uTable[0] + uTable[15]; }",
    });
    expect(isBatchedSpriteShader(shader64)).toBe(true);
    expect(usesParamAttributes(shader64)).toBe(false);

    const sprites: ShadedSprite[] = [];
    for (let i = 0; i < 150; i++) {
      const s = new ShadedSprite();
      s.texture = Texture.WHITE;
      s.shade(shader64, Texture.EMPTY);
      s.params[0] = i + 1;
      s.params[63] = (i + 1) * 10;
      sprites.push(s);
    }

    // Verify zero steady-state Float32Array allocations on ShadedSprite.params across shade() / frames
    const firstParamBuf = sprites[0]!.params.buffer;
    sprites[0]!.shade(shader64, Texture.EMPTY);
    expect(sprites[0]!.params.buffer).toBe(firstParamBuf);

    // Run 1: 100 sprites [0..100), Run 2 (different texture source -> separate Run): 50 sprites [100..150)
    const altTex = new Texture({ source: new TextureSource({ width: 1, height: 1 }) });
    for (let i = 100; i < 150; i++) sprites[i]!.texture = altTex;

    const glMock = createMockShadedWebGLRenderer();
    const glPipe = new ShadedSpritePipe(glMock.renderer as unknown as Renderer);
    const glSet = new InstructionSet();
    for (const s of sprites) glPipe.addRenderable(s, glSet);
    expect(glSet.instructionSize).toBe(2);

    // Execute both Runs in tick 1
    glPipe.execute(glSet.instructions[0] as never);
    glPipe.execute(glSet.instructions[1] as never);

    // Run 1 (0..100): chunk 0 [0..64) (base=0, count=64), chunk 1 [64..100) (base=0, count=36)
    // Run 2 (100..150): chunk 1 [100..128) (base=36, count=28 — reuses chunk 1!), chunk 2 [128..150) (base=0, count=22)
    expect(glMock.draws).toHaveLength(4);
    expect(glMock.draws.map((d) => [d.instanceCount, d.baseInstance])).toEqual([
      [64, 0],
      [36, 0],
      [28, 36],
      [22, 0],
    ]);
    // Verify vertex attribute byte offset advances in lockstep with UBO baseInstance (stride = 28 words * 4 = 112 bytes).
    expect(glMock.draws.map((d) => d.firstAttrOffset)).toEqual([0, 64 * 112, 100 * 112, 128 * 112]);
    // Chunk 0 slot 63 holds sprite 63; Chunk 1 slot 0 holds sprite 64 and slot 36+27=63 holds sprite 127; Chunk 2 slot 21 holds sprite 149.
    expect(glMock.draws[0]!.uboDataSnapshot![63 * 64 + 63]).toBe(640);
    expect(glMock.draws[1]!.uboDataSnapshot![0]).toBe(65);
    expect(glMock.draws[2]!.uboDataSnapshot![63 * 64 + 63]).toBe(1280);
    expect(glMock.draws[3]!.uboDataSnapshot![21 * 64 + 63]).toBe(1500);
    // Chunk indices never exceed 1024 vec4s (64 * 16 = 1024).
    expect(glMock.draws[3]!.uboDataSnapshot!.length).toBe(1024 * 4);

    // WebGL2 std140 UBO and WebGPU WGSL storage layout parity check for RunQuads shader resources
    const gpuUbo = new GpuUboSystem();
    const glUbo = new GlUboSystem();
    const firstShader = (
      sprites[0]!.run as { quads?: { shader?: { resources: Record<string, UniformGroup> } } }
    ).quads?.shader;
    if (firstShader?.resources.shadedValues) {
      const g = firstShader.resources.shadedValues;
      expect(glUbo.getUniformGroupData(g).layout.size).toBe(
        gpuUbo.getUniformGroupData(g).layout.size,
      );
    }

    // Frame 2: RunQuads reuses internal Float32Array backing buffer without reallocating
    glPipe.renderEnd();
    const runQuads = (
      sprites[0]!.run as { quads?: { floatsBuffer?: ArrayBuffer; paramFloatsBuffer?: ArrayBuffer } }
    ).quads;
    const prevFloatsBuf = runQuads?.floatsBuffer;
    const prevParamBuf = runQuads?.paramFloatsBuffer;
    glMock.renderer.tick = 2;
    glMock.draws.length = 0;
    glPipe.execute(glSet.instructions[0] as never);
    glPipe.execute(glSet.instructions[1] as never);
    expect(runQuads?.floatsBuffer).toBe(prevFloatsBuf);
    expect(runQuads?.paramFloatsBuffer).toBe(prevParamBuf);
    expect(glMock.draws).toHaveLength(4);

    glPipe.destroyInstructionSet(glSet);
    glPipe.destroy();
  });
});

test("shadedWgsl parenthesizes bit-shift array indices so vInstanceIndex >= 1 does not shift instance offset", () => {
  const array32Shader = defineShader({
    name: "wgslShiftPrec",
    uniforms: {
      uScale: "float",
      uWeights: { type: "float[]", length: 5 },
      uStops: { type: "vec4[]", length: 6 },
    },
    fragment: "vec4 effect(vec2 uv) { return source(uv) * uScale * uWeights[0] + uStops[0]; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uScale * uWeights[0] + uStops[0]; }",
  });

  const wgsl = shadedWgsl(array32Shader, 8, shadedUniforms());
  expect(wgsl).toContain("+ ((_b) >> 2u)");
  expect(wgsl).toContain("+ (((_b + 1u)) >> 2u)");
  expect(wgsl).not.toMatch(/\+\s*\(_b\)\s*>>\s*2u/);
  expect(wgsl).not.toMatch(/\+\s*\(\(_b\s*\+\s*1u\)\)\s*>>\s*2u/);
});

test("RunQuads.uploadGlChunk handles optimized-out shadedInstanceParams UBO (undefined buffer) across chunks without throwing", () => {
  withHeadlessDomAdapter(() => {
    const shader64 = defineShader({
      name: "strippedUbo64",
      uniforms: { uTable: { type: "vec4[]", length: 16 } },
      fragment: "vec4 effect(vec2 uv) { return source(uv); }",
    });

    const sprites: ShadedSprite[] = [];
    for (let i = 0; i < 150; i++) {
      const s = new ShadedSprite();
      s.texture = Texture.WHITE;
      s.shade(shader64, Texture.EMPTY);
      sprites.push(s);
    }

    const glMock = createMockShadedWebGLRenderer();
    // Simulate WebGL driver optimizing out unused `shadedInstanceParams`, so `gl.ubo.updateUniformGroup` never creates `uboGroup.buffer`.
    glMock.renderer.ubo.updateUniformGroup = () => false;

    const glPipe = new ShadedSpritePipe(glMock.renderer as unknown as Renderer);
    const glSet = new InstructionSet();
    for (const s of sprites) glPipe.addRenderable(s, glSet);

    expect(() => glPipe.execute(glSet.instructions[0] as never)).not.toThrow();
    expect(glMock.draws).toHaveLength(3);
    expect(glMock.draws.map((d) => [d.instanceCount, d.baseInstance])).toEqual([
      [64, 0],
      [64, 0],
      [22, 0],
    ]);

    glPipe.destroyInstructionSet(glSet);
    glPipe.destroy();
  });
});
