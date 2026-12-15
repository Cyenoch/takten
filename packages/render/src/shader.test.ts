import { expect, test } from "bun:test";
import { createAssets } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Effect } from "effect";

import {
  defineGlobalShaderParams,
  defineShader,
  hasArrayUniforms,
  headlessRender,
  loadShader,
  Material,
  MAX_GLOBAL_SHADER_PARAMS_BYTES,
  MAX_GLOBAL_SHADER_PARAMS_VECTORS,
  MAX_SHADER_UNIFORM_VECTORS,
  PostShader,
  readShaderParams,
  readShaderParamsInto,
  Render,
  setUniforms,
  shaderHandle,
  ShaderParamData,
  shaderParamSize,
  shaderUniformVectors,
  uniformSlots,
  writeGlobalShaderParamsInto,
} from "./index";

const dissolve = defineShader({
  name: "dissolve",
  uniforms: { amount: "float", edge: "vec3", offset: "vec2" },
  fragment: "vec4 effect(vec2 uv) { return source(uv + offset) * amount; }",
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv + offset) * amount; }",
});

const hazardLiquid = defineShader({
  name: "hazardLiquid",
  uniforms: {
    uOrigin: "vec2",
    uCount: "float",
    uWeights: { type: "float[]", length: 6 },
    uSegA: { type: "vec4[]", length: 8 },
  },
  fragment: "vec4 effect(vec2 uv) { return source(uv) + uSegA[0] * uWeights[0]; }",
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uSegA[0] * uWeights[0]; }",
});

test("uniforms keep their place when only some are set", () => {
  const { world } = buildTestApp(createApp({ maxEntities: 4 }).use(headlessRender()));
  const e = world.spawn();
  world.add(e, Material);
  setUniforms(world, e, Material, dissolve, { amount: 0.5, edge: [1, 2, 3], offset: [4, 5] });
  setUniforms(world, e, Material, dissolve, { edge: [7, 8, 9] });
  expect(world.get(e, Material).params.slice(0, 7)).toEqual([0.5, 7, 8, 9, 4, 5, 0]);
  // @ts-expect-error a vec2 takes two numbers
  const wrong = () => setUniforms(world, e, Material, dissolve, { offset: [1, 2, 3] });
  expect(wrong).toBeFunction();
});

test("array uniforms exceed 16 floats, update cleanly on Material and PostShader, and round-trip via loadShader", async () => {
  expect(hasArrayUniforms(dissolve)).toBe(false);
  expect(hasArrayUniforms(hazardLiquid)).toBe(true);
  // 2 + 1 + 6 + 32 = 41 floats (> 16), ceil(3/4) + 6 + 8 = 15 vec4 slots
  expect(shaderParamSize(hazardLiquid)).toBe(41);
  expect(shaderUniformVectors(hazardLiquid)).toBe(15);
  expect(
    uniformSlots(hazardLiquid.uniforms).map((s) => [s.name, s.offset, s.size, s.isArray]),
  ).toEqual([
    ["uOrigin", 0, 2, false],
    ["uCount", 2, 1, false],
    ["uWeights", 3, 6, true],
    ["uSegA", 9, 32, true],
  ]);

  const { world } = buildTestApp(createApp({ maxEntities: 8 }).use(headlessRender()));
  const matEntity = world.spawn();
  world.add(matEntity, Material);
  const weights = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  const segA = new Float32Array(32);
  segA[0] = 10;
  segA[31] = 99;
  setUniforms(world, matEntity, Material, hazardLiquid, {
    uOrigin: [12, 34],
    uCount: 4,
    uWeights: weights,
    uSegA: segA,
  });
  // Partial update preserves previously written arrays.
  setUniforms(world, matEntity, Material, hazardLiquid, { uCount: 5 });

  // Also readable when loaded as a fresh deserialized ShaderDef copy (as render-pixi's shaderLoader does).
  const loadedCopy = await runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const handle = shaderHandle(assets, hazardLiquid);
      return yield* loadShader(assets.nameOf(handle), () => Effect.fail(new Error("no file")));
    }),
  );
  expect(loadedCopy).toEqual(hazardLiquid);
  const readMat = readShaderParams(world, matEntity, Material, loadedCopy);
  expect(readMat.length).toBe(41);
  expect(readMat[0]).toBe(12);
  expect(readMat[1]).toBe(34);
  expect(readMat[2]).toBe(5);
  expect(readMat[3]).toBeCloseTo(0.1, 5);
  expect(readMat[8]).toBeCloseTo(0.6, 5);
  expect(readMat[9]).toBe(10);
  expect(readMat[40]).toBe(99);

  // PostShader uses its own bucket independent from Material on the same entity.
  const postShader = defineShader({
    name: "shockPost",
    uniforms: { uShock: { type: "vec4[]", length: 6 }, uGain: "float" },
    fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain + uShock[0]; }",
  });
  world.add(matEntity, PostShader);
  const shocks = new Float32Array(24);
  shocks[23] = 0.75;
  setUniforms(world, matEntity, PostShader, postShader, { uShock: shocks, uGain: 1.5 });
  const readPost = readShaderParams(world, matEntity, PostShader, postShader);
  expect(readPost[23]).toBe(0.75);
  expect(readPost[24]).toBe(1.5);
  expect(readShaderParams(world, matEntity, Material, hazardLiquid)[40]).toBe(99);
});

test("array uniform length mismatch throws with shader and uniform names", () => {
  const { world } = buildTestApp(createApp({ maxEntities: 4 }).use(headlessRender()));
  const e = world.spawn();
  world.add(e, Material);
  expect(() => setUniforms(world, e, Material, hazardLiquid, { uWeights: [1, 2, 3] })).toThrow(
    /hazardLiquid.*uWeights/,
  );
  expect(() =>
    setUniforms(world, e, Material, hazardLiquid, { uSegA: new Float32Array(16) }),
  ).toThrow(/hazardLiquid.*uSegA/);
});

test("a shader from code and one from a file load as the same definition", async () => {
  await runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const handle = shaderHandle(assets, dissolve);
      expect(shaderHandle(assets, { ...dissolve })).toBe(handle);
      const noFile = () => Effect.fail(new Error("no file"));
      expect(yield* loadShader(assets.nameOf(handle), noFile)).toEqual(dissolve);
      const file = () => Effect.succeed(JSON.stringify(dissolve));
      expect(yield* loadShader("dissolve.shader.json", file)).toEqual(dissolve);
    }),
  );
});

test("a bad shader is rejected with its name and uniform name before it reaches the GPU", () => {
  const { fragment } = dissolve;
  const define = (
    uniforms: Parameters<typeof defineShader>[0]["uniforms"],
    source = fragment,
    wgsl?: string,
  ) =>
    defineShader({ name: "bad", uniforms, fragment: source, ...(wgsl !== undefined && { wgsl }) });

  expect(() =>
    define({
      bigA: { type: "vec4[]", length: MAX_SHADER_UNIFORM_VECTORS },
      overflow: "float",
    }),
  ).toThrow(/"bad".*"overflow"/);
  expect(() => define({ zero: { type: "float[]", length: 0 } })).toThrow(/"bad".*"zero"/);
  expect(() => define({ frac: { type: "vec2[]", length: 2.5 } })).toThrow(/"bad".*"frac"/);
  expect(() => define({ uTime: "vec4" })).toThrow('"uTime"');
  expect(() => define({ uParams: "vec4" })).toThrow('"uParams"');
  expect(() => define({}, `precision mediump float;\n${fragment}`)).toThrow("precision");
  expect(() => define({}, "void main() {}")).toThrow("effect");
  expect(() => define({}, fragment, "")).toThrow("wgsl");
});

test("extended shader params follow entity component removal, World snapshot/restore, and cross-World restore", () => {
  const app1 = buildTestApp(createApp({ maxEntities: 8 }).use(headlessRender()));
  const { world } = app1;
  const e = world.spawn();
  world.add(e, Material);
  const snapAt0 = world.snapshot();

  const weights1 = new Float32Array([1, 2, 3, 4, 5, 6]);
  const seg1 = new Float32Array(32).fill(1);
  setUniforms(world, e, Material, hazardLiquid, {
    uOrigin: [10, 20],
    uCount: 1,
    uWeights: weights1,
    uSegA: seg1,
  });
  expect(readShaderParams(world, e, Material, hazardLiquid)[2]).toBe(1);
  expect(readShaderParams(world, e, Material, hazardLiquid)[9]).toBe(1);

  // Snapshot at value = 1, mutate to value = 2, then restore back to 1 in the same World.
  const snapAt1 = world.snapshot();
  const seg2 = new Float32Array(32).fill(2);
  setUniforms(world, e, Material, hazardLiquid, { uCount: 2, uSegA: seg2 });
  expect(readShaderParams(world, e, Material, hazardLiquid)[2]).toBe(2);
  expect(readShaderParams(world, e, Material, hazardLiquid)[9]).toBe(2);

  world.restore(snapAt1);
  expect(readShaderParams(world, e, Material, hazardLiquid)[0]).toBe(10);
  expect(readShaderParams(world, e, Material, hazardLiquid)[2]).toBe(1);
  expect(readShaderParams(world, e, Material, hazardLiquid)[9]).toBe(1);
  expect(readShaderParams(world, e, Material, hazardLiquid)[40]).toBe(1);

  // Restoring the snapshot into a fresh World preserves exact extended uniform values.
  const app2 = buildTestApp(createApp({ maxEntities: 8 }).use(headlessRender()));
  app2.world.restore(snapAt1);
  const restoredOther = readShaderParams(app2.world, e, Material, hazardLiquid);
  expect(restoredOther[0]).toBe(10);
  expect(restoredOther[1]).toBe(20);
  expect(restoredOther[2]).toBe(1);
  expect(Array.from(restoredOther.slice(3, 9))).toEqual([1, 2, 3, 4, 5, 6]);
  expect(restoredOther[9]).toBe(1);
  expect(restoredOther[40]).toBe(1);

  // Removing and re-adding the component on the same live entity clears stale extended params.
  world.remove(e, Material);
  world.add(e, Material);
  expect(Array.from(readShaderParams(world, e, Material, hazardLiquid))).toEqual(
    Array.from(new Float32Array(41)),
  );
  setUniforms(world, e, Material, hazardLiquid, { uCount: 7 });
  const afterReadd = readShaderParams(world, e, Material, hazardLiquid);
  expect(afterReadd[2]).toBe(7);
  expect(afterReadd[0]).toBe(0);
  expect(afterReadd[9]).toBe(0);

  // Destroying and spawning in the same slot reuses Arena space without leaking stale values or growing bytes.
  const bytesAfterOne = world.rawResource(ShaderParamData).byteLength;
  for (let i = 0; i < 20; i++) {
    world.destroyImmediate(world.entityAtSlot(world.slotOf(e)));
    const next = world.spawn();
    world.add(next, Material);
    expect(readShaderParams(world, next, Material, hazardLiquid)[2]).toBe(0);
    setUniforms(world, next, Material, hazardLiquid, { uCount: i + 10 });
    expect(readShaderParams(world, next, Material, hazardLiquid)[2]).toBe(i + 10);
  }
  expect(world.rawResource(ShaderParamData).byteLength).toBe(bytesAfterOne);

  // Restoring back to before any extended uniforms were written resets everything to 0 bytes / 0 values.
  world.restore(snapAt0);
  expect(world.rawResource(ShaderParamData).byteLength).toBe(0);
  expect(readShaderParams(world, e, Material, hazardLiquid)[2]).toBe(0);
});

test("shaderHandle synchronously validates raw ShaderDef objects without defineShader", async () => {
  await runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      expect(() =>
        shaderHandle(assets, {
          name: "rawZeroLen",
          uniforms: { uBad: { type: "float[]", length: 0 } },
          fragment: dissolve.fragment,
        }),
      ).toThrow(/"rawZeroLen".*"uBad"/);

      expect(() =>
        shaderHandle(assets, {
          name: "rawOverBudget",
          uniforms: {
            uHuge: { type: "vec4[]", length: MAX_SHADER_UNIFORM_VECTORS },
            uExtra: "float",
          },
          fragment: dissolve.fragment,
        }),
      ).toThrow(/"rawOverBudget".*"uExtra"/);

      expect(() =>
        shaderHandle(assets, {
          name: "rawBadType",
          uniforms: { uWeird: "mat4" as unknown as "float" },
          fragment: dissolve.fragment,
        }),
      ).toThrow(/"rawBadType".*"uWeird"/);
    }),
  );
});

test("switching extended shader when Arena is full of 84 max records fails atomically without losing old values or altering stateHash", () => {
  const maxShader = defineShader({
    name: "max192Vec4",
    uniforms: { uHuge: { type: "vec4[]", length: MAX_SHADER_UNIFORM_VECTORS } },
    fragment: "vec4 effect(vec2 uv) { return source(uv) + uHuge[0]; }",
  });
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true }).use(headlessRender()),
  );
  const { world } = app;
  const maxValues = new Float32Array(MAX_SHADER_UNIFORM_VECTORS * 4).fill(3);

  // Also leave one dead small record to ensure a failing switch does not even compact/mutate ShaderParamData.
  const transient = world.spawn();
  world.add(transient, Material);
  setUniforms(world, transient, Material, hazardLiquid, { uCount: 99 });
  world.destroyImmediate(transient);

  // Target entity holds an existing extended record with value 7.
  const target = world.spawn();
  world.add(target, Material);
  setUniforms(world, target, Material, hazardLiquid, { uCount: 7 });

  // Fill Arena with 84 maximum-size (768-float = 3,092-byte) live records (84 * 3092 = 259,728 bytes / 262,144 max).
  for (let i = 0; i < 84; i++) {
    const filler = world.spawn();
    world.add(filler, Material);
    setUniforms(world, filler, Material, maxShader, { uHuge: maxValues });
  }

  expect(readShaderParams(world, target, Material, hazardLiquid)[2]).toBe(7);
  const hashBefore = world.stateHash();

  expect(() => setUniforms(world, target, Material, maxShader, { uHuge: maxValues })).toThrow(
    /Arena capacity exceeded/,
  );

  expect(readShaderParams(world, target, Material, hazardLiquid)[2]).toBe(7);
  expect(world.stateHash()).toBe(hashBefore);
});

test("readShaderParamsInto writes small and extended params in place at offset, guards bounds, and matches readShaderParams", () => {
  const { world } = buildTestApp(createApp({ maxEntities: 8 }).use(headlessRender()));
  const e = world.spawn();
  world.add(e, Material);
  setUniforms(world, e, Material, dissolve, { amount: 0.75, edge: [1, 2, 3], offset: [4, 5] });

  const buffer = new Float32Array(64).fill(-999);
  const writtenSmall = readShaderParamsInto(world, e, Material, dissolve, buffer, 5);
  expect(writtenSmall).toBe(6);
  expect(Array.from(buffer.subarray(5, 11))).toEqual(
    Array.from(readShaderParams(world, e, Material, dissolve).subarray(0, 6)),
  );
  expect(buffer[4]).toBe(-999);
  expect(buffer[11]).toBe(-999);

  // Extended Material shader (> 16 floats) writes into the same buffer without allocating a new backing store.
  const backing = buffer.buffer;
  const weights = new Float32Array([0.1, 0.2, 0.3, 0.4, 0.5, 0.6]);
  const segA = new Float32Array(32).map((_, i) => i + 10);
  setUniforms(world, e, Material, hazardLiquid, {
    uOrigin: [12, 34],
    uCount: 4,
    uWeights: weights,
    uSegA: segA,
  });
  const writtenExt = readShaderParamsInto(world, e, Material, hazardLiquid, buffer, 12);
  expect(writtenExt).toBe(41);
  expect(buffer.buffer).toBe(backing);
  expect(Array.from(buffer.subarray(12, 53))).toEqual(
    Array.from(readShaderParams(world, e, Material, hazardLiquid)),
  );
  expect(buffer[11]).toBe(-999);
  expect(buffer[53]).toBe(-999);

  // Extended PostShader writes cleanly into its own component slot.
  const postShader = defineShader({
    name: "postInto",
    uniforms: { uShock: { type: "vec4[]", length: 5 }, uGain: "float" },
    fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain + uShock[0]; }",
  });
  world.add(e, PostShader);
  setUniforms(world, e, PostShader, postShader, {
    uShock: new Float32Array(20).fill(2.5),
    uGain: 3.5,
  });
  const postTarget = new Float32Array(24);
  expect(readShaderParamsInto(world, e, PostShader, postShader, postTarget)).toBe(21);
  expect(Array.from(postTarget.subarray(0, 21))).toEqual(
    Array.from(readShaderParams(world, e, PostShader, postShader)),
  );

  // Active extended Arena link on Material must zero out small-shader slots rather than leaking link metadata.
  const small16 = defineShader({
    name: "small16",
    uniforms: { a: "vec4", b: "vec4", c: "vec4", d: "vec4" },
    fragment: "vec4 effect(vec2 uv) { return source(uv) + a + d; }",
  });
  const smallTarget = new Float32Array(16).fill(42);
  expect(readShaderParamsInto(world, e, Material, small16, smallTarget)).toBe(16);
  expect(Array.from(smallTarget)).toEqual(Array.from({ length: 16 }, () => 0));

  // Missing extended link zeroes target cleanly.
  const emptyEntity = world.spawn();
  world.add(emptyEntity, Material);
  buffer.fill(777);
  expect(readShaderParamsInto(world, emptyEntity, Material, hazardLiquid, buffer, 2)).toBe(41);
  expect(Array.from(buffer.subarray(2, 43))).toEqual(Array.from({ length: 41 }, () => 0));
  expect(buffer[1]).toBe(777);
  expect(buffer[43]).toBe(777);

  // Invalid offset or undersized target fails explicitly with shader name context.
  expect(() => readShaderParamsInto(world, e, Material, dissolve, new Float32Array(5))).toThrow(
    /dissolve/,
  );
  expect(() => readShaderParamsInto(world, e, Material, dissolve, buffer, -1)).toThrow(/dissolve/);
  expect(() => readShaderParamsInto(world, e, Material, dissolve, buffer, 1.5)).toThrow(/dissolve/);
  expect(() => readShaderParamsInto(world, e, Material, hazardLiquid, buffer, 30)).toThrow(
    /hazardLiquid/,
  );
});

test("defineGlobalShaderParams computes strict std140/WGSL 16-byte aligned layout and enforces 16 KB limit", () => {
  expect(MAX_GLOBAL_SHADER_PARAMS_BYTES).toBe(16384);
  expect(MAX_GLOBAL_SHADER_PARAMS_VECTORS).toBe(1024);

  const globals = defineGlobalShaderParams({
    name: "worldGlobals",
    uniforms: {
      a: "vec3", // bytes 0..12, align 16
      b: "float", // bytes 12..16, packs into vec4[0].w
      c: "float", // bytes 16..20, align 4
      d: "vec2", // bytes 24..32, align 8 (skips 20..24)
      e: { type: "float[]", length: 2 }, // bytes 32..64, align 16, stride 16
      f: { type: "vec3[]", length: 2 }, // bytes 64..96, align 16, stride 16
    },
  });

  expect(globals.layout.byteLength).toBe(96);
  expect(globals.layout.floatLength).toBe(24);
  expect(globals.layout.vectorCount).toBe(6);
  expect(
    globals.layout.slots.map((s) => [
      s.name,
      s.byteOffset,
      s.byteSize,
      s.floatOffset,
      s.elementStrideBytes,
    ]),
  ).toEqual([
    ["a", 0, 12, 0, 12],
    ["b", 12, 4, 3, 4],
    ["c", 16, 4, 4, 4],
    ["d", 24, 8, 6, 8],
    ["e", 32, 32, 8, 16],
    ["f", 64, 32, 16, 16],
  ]);

  // Exact 16384-byte block (1024 vec4s) succeeds; 1025th vec4 fails explicitly.
  const exactMax = defineGlobalShaderParams({
    name: "exact16k",
    uniforms: { block: { type: "vec4[]", length: 1024 } },
  });
  expect(exactMax.layout.byteLength).toBe(16384);
  expect(() =>
    defineGlobalShaderParams({
      name: "over16k",
      uniforms: { block: { type: "vec4[]", length: 1024 }, overflow: "float" },
    }),
  ).toThrow(/over16k.*overflow.*16384/);

  // Rejects invalid/reserved/empty names and definitions.
  expect(() => defineGlobalShaderParams({ name: "", uniforms: { x: "float" } })).toThrow(
    /non-empty/,
  );
  expect(() => defineGlobalShaderParams({ name: "empty", uniforms: {} })).toThrow(/at least one/);
  expect(() => defineGlobalShaderParams({ name: "badName", uniforms: { uTime: "float" } })).toThrow(
    /"uTime"/,
  );
  expect(() =>
    defineGlobalShaderParams({ name: "badGlobal", uniforms: { uGlobalParams_1: "vec4" } }),
  ).toThrow(/"uGlobalParams_1"/);
  expect(() =>
    defineGlobalShaderParams({
      name: "badDefaults",
      uniforms: { wind: "vec2" },
      defaults: { wind: [1, 2, 3] as unknown as readonly [number, number] },
    }),
  ).toThrow(/badDefaults.*wind/);
});

test("writeGlobalShaderParamsInto writes in-place without replacing buffer, and Render manages global params safely", () => {
  const globals = defineGlobalShaderParams({
    name: "envGlobals",
    uniforms: {
      wind: "vec2",
      night: "float",
      weights: { type: "float[]", length: 2 },
      tint: "vec3",
    },
    defaults: {
      wind: [1, -0.5],
      night: 0.25,
      weights: [0.4, 0.8],
      tint: [0.9, 0.8, 0.7],
    },
  });

  // Layout: wind[0..2), night[2], pad[3], weights[4, 8], tint[12..15), pad[15] -> 16 floats (64 bytes)
  const target = new Float32Array(24).fill(-1);
  const backing = target.buffer;
  const written = writeGlobalShaderParamsInto(
    globals,
    { wind: [3, 4], weights: [10, 20] },
    target,
    2,
  );
  expect(written).toBe(16);
  expect(target.buffer).toBe(backing);
  expect(Array.from(target.subarray(0, 18))).toEqual([
    -1, -1, 3, 4, -1, -1, 10, -1, -1, -1, 20, -1, -1, -1, -1, -1, -1, -1,
  ]);
  expect(() => writeGlobalShaderParamsInto(globals, { night: 1 }, new Float32Array(8))).toThrow(
    /envGlobals/,
  );

  // RenderApi integration (defaults, partial updates, dirty version, conflict detection)
  const app = buildTestApp(createApp({ maxEntities: 4 }).use(headlessRender()));
  const render = app.get(Render);
  render.registerGlobalShaderParams(globals);
  expect(render.globalShaderParams).toBe(globals);
  const v0 = render.globalShaderParamsVersion;
  expect(render.getGlobalShaderParam(globals, "wind")).toEqual([1, -0.5]);
  expect(render.getGlobalShaderParam(globals, "night")).toBe(0.25);

  // Idempotent re-registration preserves current values.
  render.setGlobalShaderParams(globals, { night: 0.75 });
  expect(render.globalShaderParamsVersion).toBe(v0 + 1);
  render.registerGlobalShaderParams(globals);
  expect(render.getGlobalShaderParam(globals, "night")).toBe(0.75);

  const readBuf = new Float32Array(16);
  expect(render.readGlobalShaderParamsInto(globals, readBuf)).toBe(16);
  expect(readBuf[2]).toBe(0.75);
  expect(readBuf[4]).toBeCloseTo(0.4, 5);
  expect(readBuf[8]).toBeCloseTo(0.8, 5);
  expect(readBuf[12]).toBeCloseTo(0.9, 5);

  // Registering or writing a conflicting GlobalShaderParamsDef fails explicitly.
  const otherGlobals = defineGlobalShaderParams({
    name: "otherGlobals",
    uniforms: { x: "float" },
  });
  expect(() => render.registerGlobalShaderParams(otherGlobals)).toThrow(/envGlobals.*otherGlobals/);
  expect(() => render.setGlobalShaderParams(otherGlobals, { x: 1 })).toThrow(
    /envGlobals.*otherGlobals/,
  );

  // ShaderDef rejects uniform names colliding with its globals block and validates optional aotLayout.
  expect(() =>
    defineShader({
      name: "collidingShader",
      globals,
      uniforms: { wind: "vec2" },
      fragment: "vec4 effect(vec2 uv) { return source(uv); }",
    }),
  ).toThrow(/collidingShader.*wind.*global/);

  const validWithMeta = defineShader({
    name: "withMeta",
    globals,
    uniforms: { uGain: "float" },
    fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain * (1.0 - night); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uGain * (1.0 - night); }",
    aotLayout: {
      floatLength: 1,
      vectorCount: 1,
      hasArrays: false,
      slots: uniformSlots({ uGain: "float" }),
    },
  });
  expect(shaderParamSize(validWithMeta)).toBe(1);
});

test("shaderHandle and loadShader round-trip def.globals across inline and .shader.json assets", async () => {
  const globals = defineGlobalShaderParams({
    name: "worldEnv",
    uniforms: {
      uWind: "vec2",
      uNight: "float",
      uWeights: { type: "float[]", length: 2 },
    },
    defaults: {
      uWind: [2, -1],
      uNight: 0.5,
      uWeights: new Float32Array([0.25, 0.75]),
    },
  });
  const shader = defineShader({
    name: "envLit",
    globals,
    uniforms: { uGain: "float" },
    fragment:
      "vec4 effect(vec2 uv) { return source(uv + uWind) * uGain * (1.0 - uNight * uWeights[0]); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv + uWind) * uGain * (1.0 - uNight * uWeights[0]); }",
  });

  await runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const handle = shaderHandle(assets, shader);
      const path = assets.nameOf(handle);
      const loadedInline = yield* loadShader(path, () => Effect.die("inline must not fetch"));

      expect(loadedInline.globals).toBeDefined();
      expect(loadedInline.globals!.name).toBe("worldEnv");
      expect(loadedInline.globals!.layout.byteLength).toBe(globals.layout.byteLength);
      expect(loadedInline.globals!.layout.vectorCount).toBe(globals.layout.vectorCount);
      expect(loadedInline.globals!.layout.slots).toEqual(globals.layout.slots);
      expect(loadedInline.globals!.defaults).toEqual({
        uWind: [2, -1],
        uNight: 0.5,
        uWeights: [0.25, 0.75],
      });

      // .shader.json file loading with globals also reconstructs GlobalShaderParamsDef.
      const jsonText = JSON.stringify({
        name: "fileEnvShader",
        uniforms: { uGain: "float" },
        globals: {
          name: "worldEnv",
          uniforms: { uWind: "vec2", uNight: "float", uWeights: { type: "float[]", length: 2 } },
          defaults: { uWind: [1, 0], uNight: 0.25, uWeights: [0.1, 0.9] },
        },
        fragment: shader.fragment,
        wgsl: shader.wgsl,
      });
      const loadedFile = yield* loadShader("env.shader.json", () => Effect.succeed(jsonText));
      expect(loadedFile.globals).toBeDefined();
      expect(loadedFile.globals!.layout.byteLength).toBe(globals.layout.byteLength);
      expect(loadedFile.globals!.layout.slots).toEqual(globals.layout.slots);

      // RenderBase accepts deserialized GlobalShaderParamsDef with identical schema, while rejecting conflicts.
      const app = buildTestApp(createApp({ maxEntities: 4 }).use(headlessRender()));
      const render = app.get(Render);
      render.registerGlobalShaderParams(globals);
      render.setGlobalShaderParams(loadedInline.globals!, { uNight: 0.8 });
      expect(render.getGlobalShaderParam(globals, "uNight")).toBeCloseTo(0.8, 6);

      const badOther = defineGlobalShaderParams({
        name: "worldEnv",
        uniforms: { uWind: "vec3" },
      });
      expect(() => render.setGlobalShaderParams(badOther, { uWind: [1, 2, 3] })).toThrow(
        /mismatch/,
      );
    }),
  );
});
