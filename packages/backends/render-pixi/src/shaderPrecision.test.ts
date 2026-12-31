import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  DEFAULT_LAYERS,
  defineShader,
  headlessRender,
  Material,
  planPost,
  postChain,
  PostShader,
  setUniforms,
  type PostPass,
  type ShaderDef,
} from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import {
  Container,
  GlUboSystem,
  GpuUboSystem,
  Mesh,
  Texture,
  type Renderer,
  type UniformGroup,
} from "pixi.js";

import { isBatchedSpriteShader, paramUniformName, usesParamAttributes } from "./customUniforms";
import { DrawList } from "./drawList";
import { CANVAS_GROUP_FRAGMENT } from "./groupFade";
import { lightFragment } from "./lightShaders";
import { createMaterialSync } from "./materials";
import { meshFragment, MeshNode } from "./meshNode";
import { TargetPool } from "./pool";
import { PostRenderer } from "./post";
import { stageFragment } from "./postShaders";
import { stageWgsl, wgslParams } from "./postShaders.wgsl";
import { withHeadlessDomAdapter } from "./renderTestHarness";
import { ShadedSprite } from "./shadedSprites";
import { shadedFragment } from "./shadedShader";
import { UI_BLUR_COMPOSITE_GL_FRAGMENT, UI_BLUR_DOWN_GL, UI_BLUR_UP_GL } from "./uiBackdropBlur";
import { UI_SDF_GL_FRAGMENT } from "./uiSdfShader";
import { UI_TEXT_GL_FRAGMENT } from "./uiTextShader";

// Phones run mediump as fp16: distances above 256 px overflow and cut holes into the picture. Pixi only leaves
// a shader alone that starts with its precision, so nothing may come before it but the version.
const START = /^(#version 300 es\n)?precision highp float;/;
const LOW = /\bprecision\s+(mediump|lowp)\s+float\b/;

const bad = (sources: readonly (readonly [string, string])[]) =>
  sources.filter(([, glsl]) => !START.test(glsl) || LOW.test(glsl)).map(([name]) => name);

test("every fragment shader written in this package starts with highp", () => {
  const files = readdirSync(import.meta.dir).filter(
    (f) => f.endsWith(".ts") && !f.includes(".test."),
  );
  const shaders = files.flatMap((file) => {
    // Without interpolations: they may hold templates of their own.
    const source = readFileSync(join(import.meta.dir, file), "utf8").replace(
      /\$\{(?:[^{}]|\{[^{}]*\})*\}/g,
      "",
    );
    return [...source.matchAll(/`([^`]*\bout\s+vec4\s+\w+;[^`]*)`/g)]
      .map((m) => m[1] as string)
      .filter((glsl) => !glsl.includes("gl_Position"))
      .map((glsl) => [`${file}: ${glsl.slice(0, 60)}`, glsl] as const);
  });
  // Lights, light composite, copy, normals, materials, post stages and three for bloom.
  expect(shaders.length).toBeGreaterThanOrEqual(9);
  expect(bad(shaders)).toEqual([]);
});

test("shaders put together at run time start with highp as well, also around custom code", () => {
  const custom = defineShader({
    name: "custom",
    uniforms: { amount: "float" },
    fragment: "vec4 effect(vec2 uv) { return source(uv) * amount; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * amount; }",
  });
  const arrayCustom = defineShader({
    name: "liquid",
    uniforms: {
      uCount: "float",
      uWeights: { type: "float[]", length: 6 },
      uSegA: { type: "vec4[]", length: 8 },
    },
    fragment: "vec4 effect(vec2 uv) { return source(uv) + uSegA[0] * uWeights[0] * uCount; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uSegA[0] * uWeights[0] * uCount; }",
  });
  const kinds = ["pixelate", "aberration", "bloom", "crt", "shader", "color", "vignette"] as const;
  const stages = planPost(kinds.map((kind) => ({ kind }) as PostPass));
  expect(
    bad([
      ["material", meshFragment(custom)],
      ["material array", meshFragment(arrayCustom)],
      ["post array", stageFragment("shader", [], arrayCustom)],
      ["sprites with a material", shadedFragment(custom)],
      ["sprites with array/large material", shadedFragment(arrayCustom)],
      ["canvas group composite", CANVAS_GROUP_FRAGMENT],
      ["ui sdf fragment", UI_SDF_GL_FRAGMENT],
      ["ui text fragment", UI_TEXT_GL_FRAGMENT],
      ["ui blur down", UI_BLUR_DOWN_GL],
      ["ui blur up", UI_BLUR_UP_GL],
      ["ui blur composite", UI_BLUR_COMPOSITE_GL_FRAGMENT],
      ...stages.map(
        ({ reader, colors }) =>
          [
            `post ${reader?.kind}`,
            stageFragment(
              reader?.kind,
              colors.map((c) => c.kind),
              custom,
            ),
          ] as const,
      ),
      ...(["low", "medium", "high"] as const).flatMap((tier) =>
        [false, true].map((n) => [`light ${tier} ${n}`, lightFragment(tier, n)] as const),
      ),
    ]),
  ).toEqual([]);
});

test("array uniform shaders emit std140 UBO blocks in GLSL, private arrays in WGSL, and share identical packed UBO layout", () => {
  const shader = defineShader({
    name: "shockwave",
    uniforms: {
      uOrigin: "vec2",
      uSingle: { type: "float[]", length: 1 },
      uWeights: { type: "float[]", length: 5 },
      uShock: { type: "vec4[]", length: 6 },
    },
    fragment: "vec4 effect(vec2 uv) { return source(uv) + uShock[0] * uWeights[0] * uSingle[0]; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uShock[0] * uWeights[0] * uSingle[0]; }",
  });

  expect(usesParamAttributes(shader)).toBe(false);
  expect(isBatchedSpriteShader(shader)).toBe(true);
  const paramField = paramUniformName(shader);
  expect(paramField).toBe("uParams_8");

  const glsl = meshFragment(shader);
  expect(glsl).toContain("layout(std140) uniform meshValues");
  expect(glsl).toContain(`vec4 ${paramField}[8];`);
  expect(glsl).toContain("float uSingle[1];");
  expect(glsl).toContain("float uWeights[5];");
  expect(glsl).toContain("vec4 uShock[6];");
  expect(glsl).toContain("_taktenInitParams();");
  expect(glsl).not.toContain("uScalarParams");

  const postGlsl = stageFragment("shader", [], shader);
  expect(postGlsl).toContain("layout(std140) uniform passValues");
  expect(postGlsl).toContain(`vec4 ${paramField}[8];`);
  expect(postGlsl).toContain("vec4 uShock[6];");
  expect(postGlsl).toContain("_taktenInitParams();");
  expect(postGlsl).toMatch(START);

  const wgsl = stageWgsl("shader", [], shader);
  expect(wgsl).toContain("var<private> uOrigin: vec2<f32>;");
  expect(wgsl).toContain("var<private> uWeights: array<f32, 5>;");
  expect(wgsl).toContain("var<private> uShock: array<vec4<f32>, 6>;");
  expect(wgslParams(shader, (i) => `meshValues.${paramField}[${i}]`).assign).toContain(
    "uShock[_i]",
  );
});

test("WebGPU UBO serialization isolates short and long custom shader layouts across vec4 boundaries", () => {
  withHeadlessDomAdapter(() => {
    const shortShader = defineShader({
      name: "shortUbo",
      uniforms: { uGain: "float" },
      fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uGain; }",
    });
    // Crosses vec4 boundaries across float[], vec2[], vec3[], vec4[]:
    // fArr: 3 floats [0..2], v2Arr: 4 floats [3..6] (crosses 3->4),
    // v3Arr: 6 floats [7..12] (crosses 7->8 and 11->12), v4Arr: 8 floats [13..20] (crosses 15->16 and 19->20).
    // Total = 21 floats -> 6 vec4s (24 floats = 96 bytes of params).
    const longShader = defineShader({
      name: "longUbo",
      uniforms: {
        fArr: { type: "float[]", length: 3 },
        v2Arr: { type: "vec2[]", length: 2 },
        v3Arr: { type: "vec3[]", length: 2 },
        v4Arr: { type: "vec4[]", length: 2 },
      },
      fragment:
        "vec4 effect(vec2 uv) { return source(uv) + v4Arr[1] * fArr[0] + vec4(v2Arr[0], 0.0, 0.0) + vec4(v3Arr[0], 0.0); }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + v4Arr[1] * fArr[0] + vec4<f32>(v2Arr[0], 0.0, 0.0) + vec4<f32>(v3Arr[0], 0.0); }",
    });

    const ubo = new GpuUboSystem();
    const quad = {
      positions: new Float32Array([0, 0, 10, 0, 10, 10]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1]),
      indices: new Uint32Array([0, 1, 2]),
      colors: undefined,
      color: 0xffffffff,
    };

    const shortNode = new MeshNode();
    shortNode.update([1], () => quad);
    const shortParams = new Float32Array(16);
    shortParams[0] = 2.5;
    shortNode.draw(Texture.WHITE, 1, 2, 0xffffff, 1, {
      def: shortShader,
      map: Texture.WHITE,
      params: shortParams,
      time: 3.5,
    });
    const shortGroup = shortNode.mesh.shader!.resources.meshValues as UniformGroup;
    ubo.syncUniformGroup(shortGroup);
    // 48 (uTextureMatrix) + 16 (uClampFrame) + 8+8 (uWrap+pad) + 16 (uFlash) + 64 (uParams 4xvec4)
    // + 8 (uSize) + 4+4 (uTime+pad) + 48 (uMapMatrix) + 16 (uMapClamp) + 16 (uTrimBounds) + 16 (uSourceRect) = 272 bytes
    expect(shortGroup.buffer!.data.byteLength).toBe(272);

    const longNode = new MeshNode();
    longNode.update([1], () => quad);
    const longParams = Float32Array.from({ length: 21 }, (_, i) => i + 101);
    longNode.draw(Texture.WHITE, 1, 2, 0xffffff, 1, {
      def: longShader,
      map: Texture.WHITE,
      params: longParams,
      time: 7.25,
    });
    const longGroup = longNode.mesh.shader!.resources.meshValues as UniformGroup;
    ubo.syncUniformGroup(longGroup);
    // 96 bytes header + 96 bytes (6xvec4 params) + 112 bytes tail = 304 bytes
    expect(longGroup.buffer!.data.byteLength).toBe(304);
    const longFloats = longGroup.buffer!.data as Float32Array;
    // Params start at byte 96 -> float index 24, spanning 21 floats across vec4 boundaries.
    expect(Array.from(longFloats.slice(24, 45))).toEqual(Array.from(longParams));
    // Trailing uniforms after uParams (uSize at byte 192 -> float 48, uTime at float 50) stay at exact shifted offsets.
    expect(longFloats[48]).toBe(Texture.WHITE.width);
    expect(longFloats[49]).toBe(Texture.WHITE.height);
    expect(longFloats[50]).toBe(7.25);

    // Alternate back to short group on the same UboSystem to ensure neither corrupts the other.
    shortParams[0] = 9.5;
    shortNode.draw(Texture.WHITE, 1, 2, 0xffffff, 1, {
      def: shortShader,
      map: Texture.WHITE,
      params: shortParams,
      time: 4.5,
    });
    ubo.syncUniformGroup(shortGroup);
    expect(shortGroup.buffer!.data[24]).toBe(9.5);
    expect(shortGroup.buffer!.data[42]).toBe(4.5);

    // PostRenderer short -> long UBO isolation (previously 144 bytes collided with 176+ bytes).
    const app = buildTestApp(createApp({ maxEntities: 4 }).use(headlessRender()));
    const cam = app.world.spawn();
    const shaders = new Map<number, ShaderDef>([
      [1, shortShader],
      [2, longShader],
    ]);
    const pool = new TargetPool();
    const capturedGroups: UniformGroup[] = [];
    const fakeRenderer = {
      render({ container }: { container: { children: Mesh[] } }) {
        const group = container.children[0]!.shader!.resources.passValues as UniformGroup;
        ubo.syncUniformGroup(group);
        capturedGroups.push(group);
      },
    } as unknown as Renderer;
    const post = new PostRenderer(
      pool,
      () => Texture.WHITE,
      (h) => shaders.get(h),
      () => false,
      app.world,
    );

    app.world.add(cam, PostShader, { shader: 1 });
    setUniforms(app.world, cam, PostShader, shortShader, { uGain: 1.25 });
    post.run(
      fakeRenderer,
      planPost(postChain(app.world, cam, "high")),
      Texture.WHITE,
      Texture.WHITE,
      {
        width: 320,
        height: 180,
        pixelRatio: 1,
        time: 2.0,
        tier: "high",
        camera: cam,
      },
    );

    app.world.set(cam, PostShader, { shader: 2 });
    setUniforms(app.world, cam, PostShader, longShader, {
      fArr: [11, 12, 13],
      v2Arr: [21, 22, 23, 24],
      v3Arr: [31, 32, 33, 34, 35, 36],
      v4Arr: [41, 42, 43, 44, 45, 46, 47, 48],
    });
    post.run(
      fakeRenderer,
      planPost(postChain(app.world, cam, "high")),
      Texture.WHITE,
      Texture.WHITE,
      {
        width: 640,
        height: 360,
        pixelRatio: 1,
        time: 5.5,
        tier: "high",
        camera: cam,
      },
    );

    expect(capturedGroups).toHaveLength(2);
    // Short post UBO: uSize(8)+uTime(4)+pad(4)=16 + uParams_4(64) + uMapMatrix(48) + uMapClamp(16) = 144 bytes
    expect(capturedGroups[0]!.buffer!.data.byteLength).toBe(144);
    // Long post UBO: 16 + uParams_6(96) + 48 + 16 = 176 bytes
    expect(capturedGroups[1]!.buffer!.data.byteLength).toBe(176);
    const postLongFloats = capturedGroups[1]!.buffer!.data as Float32Array;
    expect(Array.from(postLongFloats.slice(4, 25))).toEqual([
      11, 12, 13, 21, 22, 23, 24, 31, 32, 33, 34, 35, 36, 41, 42, 43, 44, 45, 46, 47, 48,
    ]);
    // uMapClamp sits at byte 160 -> float 40..43 (not overwritten or truncated).
    expect(postLongFloats.length).toBe(44);

    shortNode.destroy();
    longNode.destroy();
    post.dispose();
    pool.dispose();
  });
});

test("WebGL2 std140 UBO and WebGPU WGSL UBO produce bit-identical layouts and isolate short vs long array shaders", () => {
  withHeadlessDomAdapter(() => {
    const shader1 = defineShader({
      name: "arrLen1",
      uniforms: {
        s0: "float",
        weights: { type: "float[]", length: 1 },
        pts: { type: "vec2[]", length: 1 },
        segs: { type: "vec4[]", length: 1 },
      },
      fragment:
        "vec4 effect(vec2 uv) { return source(uv) * weights[0] + vec4(pts[0], 0.0, 0.0) + segs[0] * s0; }",
    });
    const shader3 = defineShader({
      name: "arrLen3",
      uniforms: {
        s0: "vec4",
        s1: "float",
        weights: { type: "float[]", length: 3 },
        pts: { type: "vec2[]", length: 3 },
        segs: { type: "vec4[]", length: 3 },
      },
      fragment:
        "vec4 effect(vec2 uv) { return (source(uv) + s0) * (weights[2] + s1) + vec4(pts[2], 0.0, 0.0) + segs[2]; }",
    });

    const glUbo = new GlUboSystem();
    const gpuUbo = new GpuUboSystem();
    const quad = {
      positions: new Float32Array([0, 0, 10, 0, 10, 10]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1]),
      indices: new Uint32Array([0, 1, 2]),
      colors: undefined,
      color: 0xffffffff,
    };

    const n1 = new MeshNode();
    n1.update([1], () => quad);
    const n3 = new MeshNode();
    n3.update([1], () => quad);

    const p1 = new Float32Array([9, 0.25, 2, 3, 4, 5, 6, 7]);
    const p3 = new Float32Array([
      1, 2, 3, 4, 5, 0.1, 0.2, 0.3, 10, 11, 12, 13, 14, 15, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29,
      30, 31,
    ]);
    n1.draw(Texture.WHITE, 0, 0, 0xffffffff, 1, {
      def: shader1,
      map: Texture.WHITE,
      params: p1,
      time: 1.5,
    });
    n3.draw(Texture.WHITE, 0, 0, 0xffffffff, 1, {
      def: shader3,
      map: Texture.WHITE,
      params: p3,
      time: 2.5,
    });

    const g1 = n1.mesh.shader!.resources.meshValues as UniformGroup;
    const g3 = n3.mesh.shader!.resources.meshValues as UniformGroup;
    expect(g1.ubo).toBe(true);
    expect(g3.ubo).toBe(true);
    expect(n1.mesh.shader!.resources.glCustomUniforms).toBeUndefined();
    expect(n3.mesh.shader!.resources.glCustomUniforms).toBeUndefined();

    // Verify STD40 and WGSL UBO layout & serialized bytes match bit-for-bit on both shaders.
    for (const group of [g1, g3]) {
      const glData = glUbo.getUniformGroupData(group);
      const gpuData = gpuUbo.getUniformGroupData(group);
      expect(glData.layout.size).toBe(gpuData.layout.size);
      expect(glData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size])).toEqual(
        gpuData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size]),
      );
      const glBuf = new Float32Array(glData.layout.size / 4);
      const gpuBuf = new Float32Array(gpuData.layout.size / 4);
      glUbo.syncUniformGroup(group, glBuf, 0);
      gpuUbo.syncUniformGroup(group, gpuBuf, 0);
      expect(Array.from(glBuf)).toEqual(Array.from(gpuBuf));
    }

    // Verify PostRenderer UBOs across all reader/color combinations also have ubo: true and identical GL/GPU layout.
    const app = buildTestApp(createApp({ maxEntities: 4 }).use(headlessRender()));
    const cam = app.world.spawn();
    const pool = new TargetPool();
    const captured: UniformGroup[] = [];
    const fakeRenderer = {
      render({ container }: { container: { children: Mesh[] } }) {
        const group = container.children[0]!.shader!.resources.passValues as UniformGroup;
        if (group) captured.push(group);
      },
    } as unknown as Renderer;
    const shaders = new Map<number, ShaderDef>([
      [1, shader1],
      [2, shader3],
    ]);
    const post = new PostRenderer(
      pool,
      () => Texture.WHITE,
      (h) => shaders.get(h),
      () => false,
      app.world,
    );

    const stages = planPost([
      { kind: "crt", curvature: 0.2, scanlines: 0.5, lineSize: 2, mask: 0.3 },
      { kind: "pixelate", size: 4 },
      { kind: "aberration", offset: 2 },
      {
        kind: "color",
        exposure: 0.5,
        contrast: 1.1,
        saturation: 1.2,
        tonemap: 4,
        tint: 0xffeedd,
        lut: 0,
        lutStrength: 0,
      },
      { kind: "vignette", color: 0x112233, strength: 0.4, radius: 0.6 },
    ] as PostPass[]);
    post.run(fakeRenderer, stages, Texture.WHITE, Texture.WHITE, {
      width: 320,
      height: 180,
      pixelRatio: 1,
      time: 1.0,
      tier: "high",
      camera: cam,
    });
    expect(captured.length).toBeGreaterThanOrEqual(2);
    for (const group of captured) {
      expect(group.ubo).toBe(true);
      const glData = glUbo.getUniformGroupData(group);
      const gpuData = gpuUbo.getUniformGroupData(group);
      expect(glData.layout.size).toBe(gpuData.layout.size);
      expect(glData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size])).toEqual(
        gpuData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size]),
      );
      const glBuf = new Float32Array(glData.layout.size / 4);
      const gpuBuf = new Float32Array(gpuData.layout.size / 4);
      glUbo.syncUniformGroup(group, glBuf, 0);
      gpuUbo.syncUniformGroup(group, gpuBuf, 0);
      expect(Array.from(glBuf)).toEqual(Array.from(gpuBuf));
    }

    n1.destroy();
    n3.destroy();
    post.dispose();
    pool.dispose();
  });
});

test("hot-path material and post updates reuse backing Float32Array buffers with zero steady-state allocations", () => {
  withHeadlessDomAdapter(() => {
    const extShader = defineShader({
      name: "extZeroAlloc",
      uniforms: { uArr: { type: "vec4[]", length: 17 }, uGain: "float" },
      fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain + uArr[0]; }",
    });
    const app = buildTestApp(
      createApp({ maxEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const shaders = new Map<number, ShaderDef>([[1, extShader]]);
    const sync = createMaterialSync({
      app,
      drawList,
      layers: containers,
      textureOf: () => Texture.WHITE,
      shaderOf: (h) => shaders.get(h),
      renderer: () => undefined,
    });

    const e = world.spawn();
    addTransform(world, e, { x: 0, y: 0 });
    world.add(e, Sprite, { texture: 1 });
    world.add(e, Material, { shader: 1 });
    setUniforms(world, e, Material, extShader, {
      uArr: new Float32Array(68).fill(2),
      uGain: 1.5,
    });

    const cam = world.spawn();
    world.add(cam, PostShader, { shader: 1 });
    setUniforms(world, cam, PostShader, extShader, {
      uArr: new Float32Array(68).fill(3),
      uGain: 2.5,
    });

    const pool = new TargetPool();
    let capturedPostParams: Float32Array | undefined;
    const fakeRenderer = {
      render({ container }: { container: { children: Mesh[] } }) {
        const group = container.children[0]!.shader!.resources.passValues as UniformGroup;
        capturedPostParams = group.uniforms[paramUniformName(extShader)] as Float32Array;
      },
    } as unknown as Renderer;
    const post = new PostRenderer(
      pool,
      () => Texture.WHITE,
      (h) => shaders.get(h),
      () => false,
      world,
    );

    // Warm first frame
    app.step();
    drawList.begin(1);
    sync.update(1);
    drawList.finish();
    const meshNode = containers
      .flatMap((c) => c.children)
      .find((c): c is Mesh => c instanceof Mesh)!;
    const meshGroup = meshNode.shader!.resources.meshValues as UniformGroup;
    const meshParamsBuf = (meshGroup.uniforms[paramUniformName(extShader)] as Float32Array).buffer;

    const stages = planPost(postChain(world, cam, "high"));
    post.run(fakeRenderer, stages, Texture.WHITE, Texture.WHITE, {
      width: 320,
      height: 180,
      pixelRatio: 1,
      time: 1.0,
      tier: "high",
      camera: cam,
    });
    const postParamsBuf = capturedPostParams!.buffer;

    // Subsequent frames update values in place without replacing backing Float32Array buffers.
    setUniforms(world, e, Material, extShader, { uGain: 4.5 });
    setUniforms(world, cam, PostShader, extShader, { uGain: 6.5 });
    drawList.begin(1);
    sync.update(1);
    drawList.finish();
    post.run(fakeRenderer, stages, Texture.WHITE, Texture.WHITE, {
      width: 320,
      height: 180,
      pixelRatio: 1,
      time: 2.0,
      tier: "high",
      camera: cam,
    });

    const meshParamsAfter = meshGroup.uniforms[paramUniformName(extShader)] as Float32Array;
    expect(meshParamsAfter.buffer).toBe(meshParamsBuf);
    expect(meshParamsAfter[68]).toBe(4.5);
    expect(capturedPostParams!.buffer).toBe(postParamsBuf);
    expect(capturedPostParams![68]).toBe(6.5);

    sync.dispose();
    post.dispose();
    pool.dispose();
  });
});

test("createMaterialSync distinguishes extended Arena parameter links from inline small batched sprite shader parameters", () => {
  const bigShader = defineShader({
    name: "bigMaterialArray",
    uniforms: { uArr: { type: "vec4[]", length: 17 } },
    fragment: "vec4 effect(vec2 uv) { return source(uv) + uArr[0]; }",
  });
  const smallBatched = defineShader({
    name: "smallBatched16",
    uniforms: { uA: "vec4", uB: "vec4", uC: "vec4", uD: "vec4" },
    fragment: "vec4 effect(vec2 uv) { return source(uv) + uA + uD; }",
  });
  expect(isBatchedSpriteShader(smallBatched)).toBe(true);

  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender()),
  );
  const { world } = app;
  const containers = DEFAULT_LAYERS.defs.map(() => new Container());
  const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
  const shaders = new Map<number, ShaderDef>([
    [1, bigShader],
    [2, smallBatched],
  ]);
  const sync = createMaterialSync({
    app,
    drawList,
    layers: containers,
    textureOf: () => Texture.WHITE,
    shaderOf: (h) => shaders.get(h),
    renderer: () => undefined,
  });

  const e = world.spawn();
  addTransform(world, e, { x: 0, y: 0 });
  world.add(e, Sprite, { texture: 1 });
  world.add(e, Material, { shader: 1 });
  setUniforms(world, e, Material, bigShader, {
    uArr: new Float32Array(68).fill(5),
  });
  app.step();

  // Switch Material.shader directly to smallBatched without calling setUniforms yet:
  // params[12..15] still hold the live extended Arena link, which must NOT leak into ShadedSprite.params!
  world.set(e, Material, { shader: 2 });
  drawList.begin(1);
  sync.update(1);
  drawList.finish();

  const shadedNode = containers
    .flatMap((c) => c.children)
    .find((c): c is ShadedSprite => c instanceof ShadedSprite)!;
  expect(shadedNode).toBeDefined();
  expect(Array.from(shadedNode.params)).toEqual(Array.from({ length: 16 }, () => 0));

  // Once setUniforms writes real inline scalar values (even including 16777213 at slot 12), ShadedSprite receives them accurately.
  setUniforms(world, e, Material, smallBatched, {
    uA: [1, 2, 3, 4],
    uD: [16777213, 1, 1, 0],
  });
  drawList.begin(1);
  sync.update(1);
  drawList.finish();
  expect(Array.from(shadedNode.params)).toEqual([
    1, 2, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 16777213, 1, 1, 0,
  ]);

  sync.dispose();
});
