import { expect, test } from "bun:test";
import { Camera3D } from "@takten/camera";
import { createWorld } from "@takten/ecs";
import { bindWeatherSurface3D, sampleWeatherSurface3D } from "./weatherSurface";
import { windField3D } from "./weather";

const rain = { wetness: 1, rain: 1, snow: 0, snowCover: 0, wind: windField3D(1, { x: 1, z: -1 }) };
const origin = { x: -3, y: 0, z: 2 };
function cameras() {
  const world = createWorld({ maxEntities: 4, components: [Camera3D] });
  function add() {
    const id = world.spawn();
    world.add(id, Camera3D, {});
    return id;
  }
  return { world, left: add(), right: add() };
}

test("a moving weather volume keeps its world samples until support or shelter changes", () => {
  const { world, left } = cameras();
  const view = bindWeatherSurface3D(world, left);
  let sampled = 0;
  const ground = {
    revision: {},
    sample(x: number, z: number) {
      sampled++;
      const roof = x < 0 && z > 0 ? 3.25 : undefined;
      return {
        roof,
        groundY: roof === undefined ? -0.5 : undefined,
        depression: 0.9,
        porosity: 0.33,
      };
    },
  };
  view.update(rain, ground, origin);
  const cold = sampled;
  const initial = sampleWeatherSurface3D(world, left)!.slice();
  expect(initial.byteLength).toBeLessThan(16 * 1024);
  view.update(rain, ground, { ...origin, x: -3.11 });
  expect(sampled).toBe(cold);
  const next = { x: -2.5, y: 0.1, z: 1 };
  view.update(rain, ground, next);
  expect(sampled - cold).toBeGreaterThan(0);
  expect(sampled - cold).toBeLessThan(cold / 10);
  const shifted = sampleWeatherSurface3D(world, left)!.slice();
  const before = sampled;
  view.update(rain, { ...ground, revision: {} }, next);
  expect(sampled - before).toBe(cold);
  expect(sampleWeatherSurface3D(world, left)).toEqual(shifted);
  view.update(rain, ground, origin);
  expect(sampleWeatherSurface3D(world, left)).toEqual(initial);
  view.update(
    rain,
    {
      ...ground,
      revision: {},
      sample: () => ({ roof: undefined, groundY: 0, depression: 0.9, porosity: 0.33 }),
    },
    origin,
  );
  expect(sampleWeatherSurface3D(world, left)).not.toEqual(initial);
});

test("the active camera alone owns its weather, including replacement and removal", () => {
  const { world, left, right } = cameras();
  const ground = {
    revision: {},
    sample: () => ({ roof: undefined, groundY: undefined, depression: 0, porosity: 0 }),
  };
  const a = bindWeatherSurface3D(world, left);
  a.update(rain, ground, origin);
  const sample = sampleWeatherSurface3D(world, left)!.slice();
  expect(sampleWeatherSurface3D(world, right)).toBeUndefined();
  const b = bindWeatherSurface3D(world, right);
  b.update({ ...rain, wetness: 0, snowCover: 1 }, ground, origin);
  expect(sampleWeatherSurface3D(world, left)).toEqual(sample);
  expect(sampleWeatherSurface3D(world, right)).not.toEqual(sample);
  const fresh = bindWeatherSurface3D(world, left);
  fresh.update(rain, ground, origin);
  a.release();
  expect(a.isCurrent()).toBeFalse();
  expect(sampleWeatherSurface3D(world, left)).toEqual(sample);
  world.remove(left, Camera3D);
  world.add(left, Camera3D, {});
  expect(fresh.isCurrent()).toBeFalse();
  expect(sampleWeatherSurface3D(world, left)).toBeUndefined();
  b.release();
  expect(sampleWeatherSurface3D(world, right)).toBeUndefined();
});
