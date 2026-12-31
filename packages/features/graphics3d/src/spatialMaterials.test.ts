import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { entitySlot } from "@takten/ecs";
import {
  defineShader,
  headlessRender,
  PostShader,
  shaderHandle,
  surfaceHandle,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";

import { Billboard3D, graphics3D, SpatialMaterials, Surface3D, Terrain3D } from "./index";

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

function builder() {
  return createApp({ maxEntities: 8 })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(graphics3D())
    .use(headlessRender());
}

test("rebound post writers inherit only the last committed sample, including after device loss", () => {
  const app = buildTestApp(builder());
  const { world } = app;
  const materials = new SpatialMaterials(app);
  const shader = defineShader({
    name: "tinted",
    fragment: "vec4 effect(vec2 uv) { return source(uv) * vec4(tint * gain, 1.0); }",
    uniforms: { gain: "float", tint: "vec3" },
  });
  const entity = world.spawn();
  const bind = () => materials.bind({ world: "game", entity }, shader);
  const handle = shaderHandle(app.get(Assets), shader);
  world.add(entity, PostShader, { shader: handle });
  const writer = bind();
  const tint: [number, number, number] = [1, 0, 0];
  writer.commit({ uniforms: { gain: 1, tint } });
  tint[0] = 0;
  writer.set("tint", [0, 1, 0]);
  const next = bind();
  expect(writer.isCurrent()).toBe(false);
  next.set("gain", 2);
  next.commit();
  expect(materials.postInputs(world, entity)).toEqual(new Float32Array([2, 1, 0, 0]));
  materials.invalidateWriters();
  expect(next.isCurrent()).toBe(false);
  const restored = bind();
  restored.set("tint", [0, 0, NaN]);
  expect(() => restored.commit()).toThrow(/tint/);
  restored.commit();
  expect(materials.postInputs(world, entity)).toEqual(new Float32Array([2, 1, 0, 0]));
  restored.set("tint", [0, 0, 1]);
  restored.commit();
  expect(materials.postInputs(world, entity)).toEqual(new Float32Array([2, 0, 0, 1]));
  world.remove(entity, PostShader);
  world.add(entity, PostShader, { shader: handle });
  expect(() => bind().commit()).toThrow(/gain/);
  materials.dispose();
});

test("a merged editor preview binds terrain materials in its single world", () => {
  const app = buildTestApp(builder().includePresentationComponentsInPreview());
  const materials = new SpatialMaterials(app);
  const { world } = app;
  const entity = world.spawn();
  world.add(entity, Terrain3D);
  world.add(entity, Surface3D, { shader: surfaceHandle(fieldProgram), texture: 12 });
  const writer = materials.bind({ world: "game", entity }, fieldProgram);
  writer.commit({ uniforms: { gain: 3 } });
  expect(materials.current(world)?.get(entity)?.values?.uniforms.gain).toBe(3);
  world.remove(entity, Terrain3D);
  world.add(entity, Terrain3D);
  expect(writer.isCurrent()).toBe(false);
  materials.dispose();
});

test("partial spatial writes retain vectors, fail atomically and isolate shared layouts", () => {
  const app = buildTestApp(builder());
  const { world } = app;
  const materials = new SpatialMaterials(app);
  const shader = {
    ...fieldProgram,
    uniforms: { gain: "float", wind: "vec3", weights: { type: "float[]", length: 1 } },
  } as const;
  const add = () => {
    const entity = world.spawn();
    world.add(entity, Billboard3D, { texture: 23 });
    world.add(entity, Surface3D, { shader: surfaceHandle(shader) });
    return { world: "game" as const, entity };
  };
  const a = add(),
    b = add();
  const first = materials.bind(a, shader);
  const other = materials.bind(b, shader);
  const wind: [number, number, number] = [0.3, -0.1, 1];
  const weights = new Float32Array([0.25]);
  first.commit({ uniforms: { gain: 2, wind, weights } });
  other.commit({ uniforms: { gain: 7, wind, weights } });
  weights[0] = 1;
  wind[0] = 5;
  first.set("gain", 3);
  first.set("wind", [1, 2, NaN]);
  expect(() => first.commit({ time: 5, map: 9 })).toThrow(/wind/);
  const read = (owner: typeof a) => materials.current(world)!.get(owner.entity)!.values;
  expect(read(a)).toEqual({
    time: 0,
    map: 23,
    uniforms: { gain: 2, wind: [0.3, -0.1, 1], weights: [0.25] },
  });
  first.set("wind", wind);
  first.commit();
  wind[2] = 9;
  const rebound = materials.bind(a, shader);
  rebound.set("gain", 8);
  rebound.commit();
  expect(read(a)?.uniforms).toEqual({ gain: 8, wind: [5, -0.1, 1], weights: [0.25] });
  expect(read(b)?.uniforms).toEqual({ gain: 7, wind: [0.3, -0.1, 1], weights: [0.25] });
  expect(() => rebound.commit({ uniforms: { gain: 5 } as never })).toThrow(/wind/);
  expect(read(a)?.uniforms.gain).toBe(8);
  expect(() => rebound.set("missing" as "gain", 0)).toThrow(/unknown uniform/);
  materials.dispose();
});

test("one typed writer publishes a complete sample and expires on rebind, loss or entity recycling", () => {
  const app = buildTestApp(builder());
  const { world } = app;
  const materials = new SpatialMaterials(app);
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
  expect(writer.isCurrent()).toBe(true);
  const next = materials.bind(owner, { ...shader });
  expect(writer.isCurrent()).toBe(false);
  expect(() => next.commit({ time: NaN })).toThrow(/field.shader.wgsl.*time/);
  expect(materials.current(world)?.get(id)?.values).toMatchObject({
    time: 2,
    map: 23,
    uniforms: { gain: 2 },
  });
  next.commit({ map: 26, time: 2 });
  expect(() => writer.set("gain", 3)).toThrow("stale");
  writer.release();
  expect(materials.current(world)?.get(id)?.values).toMatchObject({ map: 26, time: 2 });
  expect(next.isCurrent()).toBe(true);
  materials.invalidateWriters();
  expect(next.isCurrent()).toBe(false);
  expect(() => next.commit()).toThrow("stale");
  const fresh = materials.bind(owner, { ...shader });
  fresh.commit({ time: 3 });
  expect(() => next.set("gain", 4)).toThrow("stale");
  expect(materials.current(world)?.get(id)?.values).toMatchObject({
    time: 3,
    map: 26,
    uniforms: { gain: 2 },
  });
  world.setField(id, Surface3D, "shader", surfaceHandle({ ...shader, sourceHash: "reloaded" }));
  expect(() => fresh.commit()).toThrow("stale");
  const reloaded = materials.bind(owner, { ...shader, sourceHash: "reloaded" });
  expect(materials.current(world)?.get(id)?.values).toBeUndefined();
  world.destroyImmediate(id);
  const again = world.spawn();
  expect(entitySlot(again)).toBe(entitySlot(id));
  expect(reloaded.isCurrent()).toBe(false);
  expect(() => reloaded.commit()).toThrow("stale");
  materials.dispose();
});
