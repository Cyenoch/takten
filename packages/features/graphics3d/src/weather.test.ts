import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import {
  buildingPlane3D,
  buildingSpaces3D,
  weatherGround3D,
  advanceWeather3D,
  surfaceWeather3D,
  weatherDepression3D,
  windField3D,
} from "./index";

test("a thaw feeds wet ground only until the snow is gone, even across a long wait", () => {
  const rain = { wetness: 0.25, snowCover: 0 };
  const thaw = { wetness: -0.125, snowCover: -0.25 };
  const ground = { wetness: 0, snowCover: 0.5 };
  const wet = advanceWeather3D(ground, rain, 4);
  expect(wet).toEqual({ wetness: 1, snowCover: 0.5 });
  expect(advanceWeather3D(wet, thaw, 0)).toEqual(wet);
  const later = advanceWeather3D(wet, thaw, 6);
  expect(later).toEqual({ wetness: 0.5, snowCover: 0 });
  let stepped = wet;
  for (let i = 0; i < 24; i++) stepped = advanceWeather3D(stepped, thaw, 0.25);
  expect(stepped).toEqual(later);
  expect(advanceWeather3D(later, thaw, 30)).toEqual({ wetness: 0, snowCover: 0 });
  expect(advanceWeather3D(ground, thaw, 1)).toEqual({ wetness: 0.125, snowCover: 0.25 });
});

test("wind strength and heading agree at a shared time, including after a seek", () => {
  const first = windField3D(2, { x: -3, z: 4 }, 0.4);
  expect(first).toMatchObject({ directionX: -0.6, directionZ: 0.8, speed: 5, time: 2 });
  expect(Math.abs(first.gust)).toBeLessThanOrEqual(2);
  expect(windField3D(3, { x: -3, z: 4 }, 0.4).gust).not.toBe(first.gust);
  expect(windField3D(2, { x: -3, z: 4 }, 0.4)).toEqual(first);
  expect(windField3D(2, { x: 0, z: 0 }, 0.4)).toEqual({
    directionX: 0,
    directionZ: 0,
    speed: 0,
    gust: 0,
    time: 2,
  });
});

test("a sheltered deck stays dry and a shallow hollow pools before porous ground or a slope", () => {
  const wet = { wetness: 0.72, snowCover: 0 };
  const hollow = { normalY: 1, sheltered: false, depression: 1, porosity: 0 };
  expect(surfaceWeather3D(wet, hollow).puddle).toBeCloseTo(1);
  expect(surfaceWeather3D(wet, { ...hollow, porosity: 1 }).puddle).toBe(0);
  expect(surfaceWeather3D(wet, { ...hollow, depression: 0 }).puddle).toBe(0);
  expect(surfaceWeather3D(wet, { ...hollow, normalY: 0.8 }).puddle).toBe(0);
  const thaw = { ...wet, snowCover: 0.8 };
  expect(surfaceWeather3D(thaw, { ...hollow, sheltered: true })).toEqual({
    wetness: 0,
    puddle: 0,
    snow: 0,
  });
  expect(surfaceWeather3D(thaw, hollow).snow).toBe(0.8);
  expect(surfaceWeather3D(thaw, { ...hollow, normalY: 0.675 }).snow).toBeCloseTo(0.4);
  expect(surfaceWeather3D(thaw, { ...hollow, normalY: -1 }).snow).toBe(0);
});

test("a five-centimetre basin fills while the open side of a bridge drains", () => {
  const point = { x: -3, y: 1, z: 4 };
  const basin = (x: number, z: number) => 1 + 0.2 * ((x + 3) ** 2 + (z - 4) ** 2);
  expect(weatherDepression3D(point, basin)).toBeCloseTo(1);
  expect(weatherDepression3D(point, (x, z) => (x > -3 ? undefined : basin(x, z)))).toBe(0);
  expect(weatherDepression3D(point, (x, z) => (z > 4 ? 0.95 : basin(x, z)))).toBe(0);
  expect(weatherDepression3D(point, () => point.y)).toBe(0);
});

test("a roof blocks lower contacts while shared relief follows the top receiver and physical slopes", () => {
  const upper = buildingPlane3D(
    { id: "patio", building: "inn", floor: 1, material: "wood", kind: "board" },
    affine3D.identity(),
    { x: 0, z: 0, w: 3, d: 3 },
    3,
  );
  const spaces = buildingSpaces3D({ slabs: upper.slabs });
  const soil = {
    id: "field",
    kind: "terrain",
    material: "earth",
    floor: 0,
    local: affine3D.identity(),
    field: { width: 6, depth: 6, columns: 2, rows: 2, heights: [0, 0, 0, 0, 0, 0, 0, 0, 0] },
  } as const;
  const ground = weatherGround3D([upper, soil], spaces, {
    porosity: { wood: 0.64, earth: 0.75 },
    relief: (hit) => (hit.kind === "terrain" ? 0.45 : 0),
  });
  const cover = { wetness: 1, snowCover: 0.62 };
  const contact = { point: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 }, material: "earth" };
  expect(ground.sample(0, 0)).toEqual({ roof: 3, groundY: 3, depression: 0, porosity: 0.64 });
  expect(ground.at(cover, contact)).toEqual({ wetness: 0, puddle: 0, snow: 0 });
  expect(ground.at(cover, { ...contact, point: { x: 0, y: 3, z: 0 }, material: "wood" })).toEqual({
    wetness: 1,
    puddle: 0,
    snow: 0.62,
  });
  expect(ground.sample(2.5, 0).depression).toBe(0.45);
  expect(ground.at(cover, { ...contact, point: { x: 2.5, y: 0, z: 0 } }).puddle).toBe(0.45);
  expect(ground.at(cover, { ...contact, point: { x: 2.5, y: 1.4, z: 0 } }).puddle).toBe(0);
});

test("gusts stay finite at long simulation times and calm air has zero drift", () => {
  const last = 0xffffffff * 1440 * 3;
  const wind = windField3D(last, { x: -2, z: 1 }, 0.6);
  expect(wind.time).toBe(last);
  expect(Math.abs(wind.gust)).toBeLessThanOrEqual(wind.speed * 0.6);
  expect(windField3D(4, { x: 0, z: 0 }, 1).gust).toBe(0);
});

test("a water surface keeps its bed free of snow and exposes the height of the sheet", () => {
  const pond = {
    kind: "water",
    id: "pond",
    material: "water",
    floor: 0,
    height: -0.78,
    contains: (x: number) => x < 0,
  } as const;
  const ground = weatherGround3D([pond], buildingSpaces3D({}), { porosity: {} });
  expect(ground.sample(-1, 1)).toMatchObject({ waterY: -0.78, groundY: undefined, depression: 0 });
  const snow = (y: number) =>
    ground.at(
      { snowCover: 1, wetness: 0 },
      { point: { x: -1, y, z: 1 }, normal: { x: 0, y: 1, z: 0 }, material: "stone" },
    ).snow;
  expect(snow(-0.9)).toBe(0);
  expect(snow(-0.6)).toBe(1);
});
