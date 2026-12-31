import { expect, test } from "bun:test";
import { compareSpriteReplay } from "../src/models/bake";
import { mat2d } from "@takten/math";

const texture = "sprites/owl/0-0/0.png";
const next = "sprites/owl/0-0/1.png";
const reference = {
  texture,
  heading: 0,
  anchor: [32, 48] as const,
  contact: [30, 48] as const,
  opaque: { x: 4, y: 6, width: 40, height: 43 },
};
const intended = [reference, { ...reference, texture: next, contact: [28, 48] as const }];
const samples = [0, 1, 2, 3].map((frame) => ({
  frame,
  step: Math.floor(frame / 2),
  timestampMs: (frame * 1000) / 120,
  sprites: [
    {
      texture: frame < 2 ? texture : next,
      entity: 8,
      world: "game" as const,
      matrix: { ...mat2d.identity(), tx: frame },
      anchor: [32, 48] as const,
      trim: [4, 6, 40, 43] as const,
      camera: frame === 3 ? undefined : mat2d.identity(),
    },
  ],
}));

test("held textures expose cadence, missing projection and a one pixel packing offset independently", () => {
  const options = { entity: 8, world: "game" as const, support: "fixed" as const };
  const report = compareSpriteReplay(intended, samples, options);
  expect(report.atChanges?.value).toBe(0);
  expect(report.displayed).toMatchObject({ value: 1, frame: 1, step: 0 });
  expect(report.missing).toEqual([{ frame: 3, reason: "screen" }]);
  const shifted = samples.map((s, i) =>
    i !== 2 ? s : { ...s, sprites: [{ ...s.sprites[0]!, trim: [5, 6, 40, 43] as const }] },
  );
  const changed = compareSpriteReplay(intended, shifted, options);
  expect(changed.delivery).toMatchObject({ frame: 2, x: 1, y: 0 });
  expect(changed.atChanges?.value).toBe(0);
  expect(changed.samples[2]!.screen).toEqual({ x: -1, y: 0 });
});
