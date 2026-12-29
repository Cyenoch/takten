import { expect, test } from "bun:test";
import { affine3D } from "@takten/math";
import { buildingSpaces3D, WeatherTracks3D, type SupportHit3D } from "./index";

const board: SupportHit3D = {
  point: { x: 4, y: 2, z: 1 },
  normal: { x: 0, y: 0.8, z: 0.6 },
  id: "upper",
  floor: 1,
  kind: "board",
  material: "wood",
};
const dry = { wetness: 0, puddle: 0, snow: 0 };
const plane = {
  id: board.id,
  material: board.material,
  floor: 1,
  kind: "board" as const,
  height: 2,
  contains: () => true,
};
const ground = { supports: [plane] };

test("prints point along the foot on a slope and fade or leave with their actual support", () => {
  const tracks = new WeatherTracks3D();
  tracks.step(2, board, { ...dry, snow: 0.8 }, Math.PI / 2);
  const [print] = tracks.sample(2, 1, ground);
  if (print?.kind !== "print") throw Error("Expected a print at the contacting foot");
  const pose = affine3D.fromTRS(affine3D.identity(), print.pose);
  expect(pose.m12).toBeCloseTo(0.8);
  expect(pose.m22).toBeCloseTo(0.6);
  expect(pose.m01).toBeCloseTo(-1);
  const before = print.strength;
  expect(tracks.sample(12, 1, ground)[0]!.strength).toBeLessThan(before);
  expect(tracks.sample(12, 1, { supports: [{ ...plane, id: "replacement" }] })).toHaveLength(0);
  expect(tracks.sample(12, 1, ground)).toHaveLength(0);
});

test("wet films and dry boards leave no spray, while a pooled contact splashes once", () => {
  const tracks = new WeatherTracks3D();
  tracks.step(1, board, dry, 0);
  tracks.step(1, board, { ...dry, wetness: 1 }, 0);
  expect(tracks.sample(1, 0, ground)).toHaveLength(0);
  tracks.step(2, board, { ...dry, wetness: 1, puddle: 0.75 }, 0);
  expect(tracks.sample(2.125, 0, ground)).toEqual([
    { kind: "splash", point: board.point, age: 0.125, strength: 0.75, water: false },
  ]);
  expect(tracks.sample(2.6, 0, ground)).toHaveLength(0);
  const water: SupportHit3D = { ...board, id: "lake", kind: "water", material: "water" };
  tracks.step(3, water, dry, 0);
  expect(
    tracks.sample(3, 0, {
      supports: [{ ...plane, id: "lake", kind: "water", material: "water" }],
    })[0],
  ).toMatchObject({
    kind: "splash",
    water: true,
    strength: 1,
  });
  tracks.clear();
  expect(tracks.sample(3, 0, ground)).toHaveLength(0);
});

test("a roof added over an existing snow print dries that floor even when the board stays", () => {
  const tracks = new WeatherTracks3D();
  tracks.step(2, board, { ...dry, snow: 1 }, 0);
  expect(tracks.sample(2, 1, ground)).toHaveLength(1);
  const spaces = buildingSpaces3D({
    slabs: [
      {
        id: "cover",
        kind: "roof",
        floor: 2,
        building: "house",
        basis: { ...affine3D.identity(), m03: 4, m13: 5, m23: 1 },
      },
    ],
  });
  expect(tracks.sample(2, 1, { ...ground, spaces })).toHaveLength(0);
  expect(tracks.sample(2, 1, ground)).toHaveLength(0);
});
