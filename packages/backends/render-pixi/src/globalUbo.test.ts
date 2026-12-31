import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Effect } from "effect";
import {
  DEFAULT_LAYERS,
  defineGlobalShaderParams,
  defineShader,
  headlessRender,
  loadShader,
  Material,
  MeshWriter,
  planPost,
  postChain,
  PostShader,
  setUniforms,
  shaderHandle,
  TextureWrap,
  type ShaderDef,
} from "@takten/render";
import { Instances } from "@takten/shapes";
import { Sprite, spritePlugin } from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import {
  BindGroup,
  Container,
  GlUboSystem,
  GpuProgram,
  GpuUboSystem,
  InstructionSet,
  Mesh,
  Texture,
  type Renderer,
  type UniformGroup,
  type WebGLRenderer,
} from "pixi.js";

import { DrawList } from "./drawList";
import { createLookOf } from "./drawn";
import { GlobalUboController, attachGlobalUbo, globalParamUniformName } from "./globalUbo";
import { createMaterialSync } from "./materials";
import { InstancedMeshNode, meshFragment, MeshNode } from "./meshNode";
import { TargetPool } from "./pool";
import { PostRenderer } from "./post";
import { stageFragment } from "./postShaders";
import { loadWebGPU } from "./programs";
import { createMockRunners, withHeadlessDomAdapter } from "./renderTestHarness";
import { shadedFragment } from "./shadedShader";
import { ShadedSprite, ShadedSpritePipe } from "./shadedSprites";

test("GlobalUboController aligns GlUboSystem & GpuUboSystem bit-identically and prevents UniformGroup signature collisions", () => {
  const shortGlobals = defineGlobalShaderParams({
    name: "shortGlobals",
    uniforms: { uGain: "float", uTint: "vec3" },
    defaults: { uGain: 1.5, uTint: [0.2, 0.4, 0.6] },
  });
  const longGlobals = defineGlobalShaderParams({
    name: "longGlobals",
    uniforms: {
      uWind: "vec2",
      uNight: "float",
      uWeights: { type: "float[]", length: 4 },
      uPalette: { type: "vec3[]", length: 2 },
    },
    defaults: {
      uWind: [3, -2],
      uNight: 0.75,
      uWeights: [0.1, 0.2, 0.3, 0.4],
      uPalette: [1, 2, 3, 4, 5, 6],
    },
  });

  expect(globalParamUniformName(shortGlobals)).toBe("uGlobalParams_2");
  expect(globalParamUniformName(longGlobals)).toBe("uGlobalParams_7");

  const glUbo = new GlUboSystem();
  const gpuUbo = new GpuUboSystem();

  const c1 = new GlobalUboController();
  const c2 = new GlobalUboController();
  const g1 = c1.sync(shortGlobals, new Float32Array([1.5, 0, 0, 0, 0.2, 0.4, 0.6, 0]), 1)!;

  const longBuf = new Float32Array(longGlobals.layout.floatLength);
  longBuf[0] = 3;
  longBuf[1] = -2;
  longBuf[2] = 0.75;
  longBuf[4] = 0.1;
  longBuf[8] = 0.2;
  longBuf[12] = 0.3;
  longBuf[16] = 0.4;
  longBuf[20] = 1;
  longBuf[21] = 2;
  longBuf[22] = 3;
  longBuf[24] = 4;
  longBuf[25] = 5;
  longBuf[26] = 6;
  const g2 = c2.sync(longGlobals, longBuf, 1)!;

  expect(g1.ubo).toBe(true);
  expect(g1.isStatic).toBe(true);
  expect(g1._signature).not.toBe(g2._signature);

  for (const group of [g1, g2]) {
    const glData = glUbo.getUniformGroupData(group);
    const gpuData = gpuUbo.getUniformGroupData(group);
    expect(glData.layout.size).toBe(gpuData.layout.size);
    expect(glData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size])).toEqual(
      gpuData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size]),
    );
    const glOut = new Float32Array(glData.layout.size / 4);
    const gpuOut = new Float32Array(gpuData.layout.size / 4);
    glUbo.syncUniformGroup(group, glOut, 0);
    gpuUbo.syncUniformGroup(group, gpuOut, 0);
    expect(Array.from(glOut)).toEqual(Array.from(gpuOut));
  }

  // Switching back to g1 on same UboSystem does not corrupt size.
  gpuUbo.syncUniformGroup(g1);
  expect(g1.buffer!.data.byteLength).toBe(shortGlobals.layout.byteLength);
  gpuUbo.syncUniformGroup(g2);
  expect(g2.buffer!.data.byteLength).toBe(longGlobals.layout.byteLength);

  c1.dispose();
  c2.dispose();
});

test("GLSL and WGSL emit contiguous bind groups and std140 global UBOs across ShadedSprite, MeshNode, and PostRenderer", async () => {
  await withHeadlessDomAdapter(async () => {
    const code = await loadWebGPU();
    const globals = defineGlobalShaderParams({
      name: "worldEnv",
      uniforms: {
        uWind: "vec2",
        uNight: "float",
        uWeights: { type: "float[]", length: 2 },
      },
      defaults: { uWind: [2, -1], uNight: 0.5, uWeights: [0.25, 0.75] },
    });

    const batchedShader = defineShader({
      name: "batchedGlobal",
      globals,
      uniforms: { uStrength: "float" },
      fragment:
        "vec4 effect(vec2 uv) { return source(uv + uWind * uStrength) * (1.0 - uNight * uWeights[0]); }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv + uWind * uStrength) * (1.0 - uNight * uWeights[0]); }",
    });

    const meshOnlyShader = defineShader({
      name: "meshGlobal",
      globals,
      uniforms: { uPalette: { type: "vec4[]", length: 17 } },
      fragment:
        "vec4 effect(vec2 uv) { return source(uv + uWind) + uPalette[0] * (uNight + uWeights[1]); }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv + uWind) + uPalette[0] * (uNight + uWeights[1]); }",
    });

    const START = /^#version 300 es\nprecision highp float;/;
    expect(meshFragment(meshOnlyShader)).toMatch(START);
    expect(meshFragment(meshOnlyShader)).toContain("layout(std140) uniform taktenGlobals");
    expect(meshFragment(meshOnlyShader)).toContain("_taktenInitGlobals();");
    expect(shadedFragment(batchedShader)).toMatch(START);
    expect(shadedFragment(batchedShader)).toContain("layout(std140) uniform taktenGlobals");
    expect(stageFragment("shader", [], meshOnlyShader)).toMatch(START);
    expect(stageFragment("shader", [], meshOnlyShader)).toContain(
      "layout(std140) uniform taktenGlobals",
    );

    const meshGpu = GpuProgram.from({
      name: "test-mesh-globals",
      vertex: {
        source: code.meshWgsl(false, { uTime: { value: 0, type: "f32" } }, meshOnlyShader),
        entryPoint: "mainVertex",
      },
      fragment: {
        source: code.meshWgsl(false, { uTime: { value: 0, type: "f32" } }, meshOnlyShader),
        entryPoint: "mainFragment",
      },
    });
    expect(meshGpu.gpuLayout[0]).toBeDefined();
    expect(meshGpu.gpuLayout[1]).toBeDefined();
    expect(meshGpu.gpuLayout[2]).toBeDefined();
    expect(meshGpu.gpuLayout[3]).toBeDefined();
    expect(meshGpu.layout[3]?.taktenGlobals).toBe(0);

    const shadedGpu = GpuProgram.from({
      name: "test-shaded-globals",
      vertex: {
        source: code.shadedWgsl(batchedShader, 4, {
          uTime: { value: 0, type: "f32" },
          uMapMatrix: { value: [1, 0, 0, 0, 1, 0, 0, 0, 1], type: "mat3x3<f32>" },
          uMapClamp: { value: new Float32Array(4), type: "vec4<f32>" },
        }),
        entryPoint: "mainVertex",
      },
      fragment: {
        source: code.shadedWgsl(batchedShader, 4, {
          uTime: { value: 0, type: "f32" },
          uMapMatrix: { value: [1, 0, 0, 0, 1, 0, 0, 0, 1], type: "mat3x3<f32>" },
          uMapClamp: { value: new Float32Array(4), type: "vec4<f32>" },
        }),
        entryPoint: "mainFragment",
      },
    });
    expect(shadedGpu.gpuLayout[0]).toBeDefined();
    expect(shadedGpu.gpuLayout[1]).toBeDefined();
    expect(shadedGpu.gpuLayout[2]).toBeDefined();
    expect(shadedGpu.layout[2]?.taktenGlobals).toBe(0);

    const postGpu = GpuProgram.from({
      name: "test-post-globals",
      vertex: {
        source: code.passWgsl(
          code.stageWgsl("shader", [], meshOnlyShader),
          { uSize: { value: new Float32Array(2), type: "vec2<f32>" } },
          ["uTexture", "uMap"],
        ),
        entryPoint: "mainVertex",
      },
      fragment: {
        source: code.passWgsl(
          code.stageWgsl("shader", [], meshOnlyShader),
          { uSize: { value: new Float32Array(2), type: "vec2<f32>" } },
          ["uTexture", "uMap"],
        ),
        entryPoint: "mainFragment",
      },
    });
    expect(postGpu.gpuLayout[0]).toBeDefined();
    expect(postGpu.gpuLayout[1]).toBeDefined();
    expect(postGpu.gpuLayout[2]).toBeDefined();
    expect(postGpu.layout[2]?.taktenGlobals).toBe(0);

    // Verify shared UniformGroup instance, zero steady-state reallocations/rekeying, and GC _touch across all 3 pipes.
    const app = buildTestApp(
      createApp({ maxEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const gpuUbo = new GpuUboSystem();
    const controller = new GlobalUboController();
    let gcNow = 1000;
    const renderer = {
      name: "webgpu",
      tick: 1,
      gc: { now: gcNow },
      runners: createMockRunners(),
      renderPipes: { batch: { break() {} } },
      globalUniforms: { bindGroup: new BindGroup() },
      encoder: { draw() {} },
    } as unknown as Renderer;
    attachGlobalUbo(renderer, controller);

    const globalBacking = new Float32Array(globals.layout.floatLength);
    globalBacking[0] = 2;
    globalBacking[1] = -1;
    globalBacking[2] = 0.5;
    globalBacking[4] = 0.25;
    globalBacking[8] = 0.75;
    const sharedGroup = controller.sync(globals, globalBacking, 1, gcNow)!;
    gpuUbo.syncUniformGroup(sharedGroup);
    sharedGroup._dirtyId = 0;

    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const shaders = new Map<number, ShaderDef>([
      [1, batchedShader],
      [2, meshOnlyShader],
    ]);
    const sync = createMaterialSync({
      app,
      drawList,
      layers: containers,
      textureOf: () => Texture.WHITE,
      shaderOf: (h) => shaders.get(h),
      renderer: () => renderer,
    });

    const eBatched = world.spawn();
    addTransform(world, eBatched, { x: 0, y: 0 });
    world.add(eBatched, Sprite, { texture: 1 });
    world.add(eBatched, Material, { shader: 1 });
    setUniforms(world, eBatched, Material, batchedShader, { uStrength: 1 });

    const eMesh = world.spawn();
    addTransform(world, eMesh, { x: 10, y: 0 });
    world.add(eMesh, Sprite, { texture: 1 });
    world.add(eMesh, Material, { shader: 2 });
    setUniforms(world, eMesh, Material, meshOnlyShader, { uPalette: new Float32Array(68).fill(1) });

    const cam = world.spawn();
    world.add(cam, PostShader, { shader: 2 });

    app.step();
    drawList.begin(1);
    sync.update(1);
    drawList.finish();

    const shadedSprite = containers
      .flatMap((c) => c.children)
      .find((c): c is ShadedSprite => c instanceof ShadedSprite)!;
    const meshNode = containers
      .flatMap((c) => c.children)
      .find((c): c is Mesh => c instanceof Mesh)!;

    const pipe = new ShadedSpritePipe(renderer as unknown as WebGLRenderer);
    const iset = new InstructionSet();
    pipe.addRenderable(shadedSprite, iset);
    pipe.execute(iset.instructions[0] as never);
    const shadedShader = shadedSprite.run!.quads!.shader;

    const pool = new TargetPool();
    let postShaderGroup: UniformGroup | undefined;
    let postBindGroup: BindGroup | undefined;
    const postRenderer = new PostRenderer(
      pool,
      () => Texture.WHITE,
      (h) => shaders.get(h),
      () => false,
      world,
      (g) => controller.groupFor(g),
    );
    const postFakeRenderer = {
      render({ container }: { container: { children: Mesh[] } }) {
        const sh = container.children[0]!.shader!;
        postShaderGroup = sh.resources.taktenGlobals as UniformGroup;
        postBindGroup = sh.groups[2];
      },
    } as unknown as Renderer;
    const stages = planPost(postChain(world, cam, "high"));
    postRenderer.run(postFakeRenderer, stages, Texture.WHITE, Texture.WHITE, {
      width: 320,
      height: 180,
      pixelRatio: 1,
      time: 1,
      tier: "high",
      camera: cam,
    });

    expect(meshNode.shader!.resources.taktenGlobals).toBe(sharedGroup);
    expect(shadedShader.resources.taktenGlobals).toBe(sharedGroup);
    expect(postShaderGroup).toBe(sharedGroup);

    const backingBuffer = sharedGroup.buffer!.data.buffer;
    const meshKeyLow = meshNode.shader!.groups[3]!._keyLow;
    const shadedKeyLow = shadedShader.groups[2]!._keyLow;
    const postKeyLow = postBindGroup!._keyLow;

    // Steady-state frame (version unchanged): 0 dirty updates, 0 buffer reallocs, 0 BindGroup rekeys, GC _touch advances.
    gcNow = 2000;
    controller.sync(globals, globalBacking, 1, gcNow);
    expect(sharedGroup._dirtyId).toBe(0);
    expect(sharedGroup._gcLastUsed).toBe(2000);
    expect(sharedGroup.buffer!._gcLastUsed).toBe(2000);

    renderer.tick = 2;
    drawList.begin(1);
    sync.update(1);
    drawList.finish();
    pipe.execute(iset.instructions[0] as never);
    postRenderer.run(postFakeRenderer, stages, Texture.WHITE, Texture.WHITE, {
      width: 320,
      height: 180,
      pixelRatio: 1,
      time: 2,
      tier: "high",
      camera: cam,
    });

    expect(sharedGroup.buffer!.data.buffer).toBe(backingBuffer);
    expect(meshNode.shader!.groups[3]!._keyLow).toBe(meshKeyLow);
    expect(shadedShader.groups[2]!._keyLow).toBe(shadedKeyLow);
    expect(postBindGroup!._keyLow).toBe(postKeyLow);

    // Dirty update (version increments): updates in-place and marks UniformGroup dirty once.
    globalBacking[2] = 0.9;
    controller.sync(globals, globalBacking, 2, 3000);
    expect(sharedGroup._dirtyId).toBe(1);
    gpuUbo.syncUniformGroup(sharedGroup);
    expect(sharedGroup.buffer!.data[2]).toBeCloseTo(0.9, 6);
    expect(sharedGroup.buffer!.data.buffer).toBe(backingBuffer);

    pipe.destroy();
    sync.dispose();
    postRenderer.dispose();
    pool.dispose();
    controller.dispose();
  });
});

test("GlobalUboController reuses shared UniformGroup for structurally equal shaderHandle/loadShader globals and rejects incompatible schemas", async () => {
  const globals = defineGlobalShaderParams({
    name: "worldEnv",
    uniforms: {
      uWind: "vec2",
      uNight: "float",
      uWeights: { type: "float[]", length: 2 },
    },
    defaults: { uWind: [1, -1], uNight: 0.25, uWeights: [0.4, 0.6] },
  });
  const shader = defineShader({
    name: "loadedEnvShader",
    globals,
    uniforms: { uGain: "float" },
    fragment:
      "vec4 effect(vec2 uv) { return source(uv + uWind) * uGain * (1.0 - uNight * uWeights[0]); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv + uWind) * uGain * (1.0 - uNight * uWeights[0]); }",
  });

  const app = buildTestApp(createApp({ maxEntities: 4 }).use(assetsPlugin).use(headlessRender()));
  const assets = app.get(Assets);
  const handle = shaderHandle(assets, shader);
  const loaded = await runTest(
    loadShader(assets.nameOf(handle), () => Effect.fail(new Error("inline should not fetch"))),
  );
  expect(loaded.globals).toBeDefined();
  expect(loaded.globals).not.toBe(globals);

  // Case 1: sync(original) runs first, then groupFor(loaded) & sync(loaded) reuse the same UniformGroup.
  const c1 = new GlobalUboController();
  const initialBuf = new Float32Array(globals.layout.floatLength);
  initialBuf[2] = 0.25;
  const shared1 = c1.sync(globals, initialBuf, 1)!;
  expect(c1.groupFor(loaded.globals!)).toBe(shared1);

  const updatedBuf = new Float32Array(globals.layout.floatLength);
  updatedBuf[2] = 0.85;
  expect(c1.sync(loaded.globals, updatedBuf, 2)).toBe(shared1);
  expect((shared1.uniforms[globalParamUniformName(globals)] as Float32Array)[2]).toBeCloseTo(
    0.85,
    6,
  );

  // Incompatible schemas (different name or different field layout under the same name) still throw.
  const wrongName = defineGlobalShaderParams({
    name: "otherEnv",
    uniforms: { uWind: "vec2", uNight: "float", uWeights: { type: "float[]", length: 2 } },
  });
  const wrongLayout = defineGlobalShaderParams({
    name: "worldEnv",
    uniforms: { uWind: "vec3", uNight: "float" },
  });
  expect(() => c1.groupFor(wrongName)).toThrow(/conflicts with registered/);
  expect(() => c1.groupFor(wrongLayout)).toThrow(/conflicts with registered/);
  c1.dispose();

  // Case 2: groupFor(loaded) runs before sync(original); sync(original) updates the same group in place.
  const c2 = new GlobalUboController();
  const shared2 = c2.groupFor(loaded.globals!);
  expect(c2.sync(globals, updatedBuf, 1)).toBe(shared2);
  expect((shared2.uniforms[globalParamUniformName(globals)] as Float32Array)[2]).toBeCloseTo(
    0.85,
    6,
  );
  c2.dispose();
});

test("createLookOf binds the renderer shared GlobalUboController UniformGroup onto MeshNode and InstancedMeshNode", async () => {
  await withHeadlessDomAdapter(async () => {
    await loadWebGPU();
    const globals = defineGlobalShaderParams({
      name: "lookGlobals",
      uniforms: { uNight: "float", uTint: "vec3" },
      defaults: { uNight: 0.2, uTint: [1, 1, 1] },
    });
    const withGlobals = defineShader({
      name: "lookWithGlobals",
      globals,
      uniforms: { uGain: "float" },
      fragment:
        "vec4 effect(vec2 uv) { return source(uv) * vec4(uTint, 1.0) * (1.0 - uNight) * uGain; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * vec4<f32>(uTint, 1.0) * (1.0 - uNight) * uGain; }",
    });
    const withoutGlobals = defineShader({
      name: "lookWithoutGlobals",
      uniforms: { uGain: "float" },
      fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uGain; }",
    });

    const app = buildTestApp(
      createApp({ maxEntities: 8 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const assets = app.get(Assets);
    const hWith = shaderHandle(assets, withGlobals);
    const hWithout = shaderHandle(assets, withoutGlobals);
    const loadedWith = await runTest(
      loadShader(assets.nameOf(hWith), () => Effect.fail(new Error("inline should not fetch"))),
    );
    const loadedWithout = await runTest(
      loadShader(assets.nameOf(hWithout), () => Effect.fail(new Error("inline should not fetch"))),
    );

    const renderer = {} as Renderer;
    const controller = new GlobalUboController();
    attachGlobalUbo(renderer, controller);
    const buf = new Float32Array(globals.layout.floatLength);
    buf[0] = 0.9;
    const sharedGroup = controller.sync(globals, buf, 1)!;

    const eWith = world.spawn();
    world.add(eWith, Material, { shader: hWith });
    setUniforms(world, eWith, Material, loadedWith, { uGain: 1.5 });

    const eWithout = world.spawn();
    world.add(eWithout, Material, { shader: hWithout });
    setUniforms(world, eWithout, Material, loadedWithout, { uGain: 2.0 });

    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const shaders = new Map<number, ShaderDef>([
      [hWith, loadedWith],
      [hWithout, loadedWithout],
    ]);
    const lookOf = createLookOf({
      app,
      drawList,
      layers: containers,
      textureOf: () => Texture.WHITE,
      shaderOf: (h) => shaders.get(h),
      renderer: () => renderer,
    });

    const lookWith = lookOf(eWith, 0);
    expect(lookWith?.custom?.globalGroup).toBe(sharedGroup);

    const writer = new MeshWriter();
    writer.rect(-4, -4, 4, 4, 0, 0, 1, 1);
    const meshData = writer.build();
    const meshNode = new MeshNode();
    meshNode.update([1], () => meshData);
    meshNode.draw(
      Texture.WHITE,
      TextureWrap.Clamp,
      TextureWrap.Clamp,
      0xffffff,
      1,
      lookWith!.custom,
    );
    expect(meshNode.mesh.shader!.resources.taktenGlobals).toBe(sharedGroup);

    const instancedNode = new InstancedMeshNode();
    const instances = new Instances(2);
    instancedNode.update(meshData, instances);
    instancedNode.draw(Texture.WHITE, TextureWrap.Clamp, 0xffffff, 1, lookWith!.custom);
    expect(instancedNode.mesh!.shader!.resources.taktenGlobals).toBe(sharedGroup);

    // Subsequent lookOf call without globals must clear globalGroup on the reused scratch object.
    const lookWithout = lookOf(eWithout, 0);
    expect(lookWithout?.custom?.globalGroup).toBeUndefined();

    meshNode.destroy();
    instancedNode.destroy();
    controller.dispose();
  });
});
