import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { entitySlot } from "@takten/ecs";
import { headlessRender, surfaceHandle } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";

import { Billboard3D, graphics3D, SpatialMaterials, Surface3D } from "./index";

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

test("one typed writer publishes a complete sample and expires on rebind, loss or entity recycling", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D())
      .use(headlessRender()),
  );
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
