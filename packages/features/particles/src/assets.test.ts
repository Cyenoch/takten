import { expect, test } from "bun:test";
import { parseData } from "@takten/commands";

import { particleKind } from "./authoring";

// What is missing here, `asset.rename` leaves with the old name.
test("an effect lists the files it names, also those of an effect inside it", () => {
  const spark = { max: 1, lifetime: 1, textures: ["spark.png"] };
  const raw = {
    max: 1,
    lifetime: 1,
    alpha: { min: 0, max: 1, curve: "fade.curve.json" },
    color: "fire.gradient.json",
    textures: ["fire.png#xywh=0,0,8,8"],
    onDeath: {
      effect: { ...spark, onDeath: { effect: "smoke.particle.json", count: 1 } },
      count: 1,
    },
  };
  const data = parseData(particleKind, JSON.stringify(raw), "fire.particle.json");
  expect(
    particleKind
      .assets?.(data)
      .map(({ asset }) => asset)
      .sort(),
  ).toEqual([
    "fade.curve.json",
    "fire.gradient.json",
    "fire.png#xywh=0,0,8,8",
    "smoke.particle.json",
    "spark.png",
  ]);
});

test.each([
  [{ speed: [5, 4], gravity: 20 }, "speed"],
  [{ speed: 4, gravity: 0 }, "gravity"],
  [{ speed: 4, gravity: 20, bounce: 1.1 }, "bounce"],
] as const)("an invalid lift identifies the file and field", (lift, field) => {
  expect(() =>
    parseData(particleKind, JSON.stringify({ max: 1, lifetime: 1, lift }), "debris.particle.json"),
  ).toThrow(`debris.particle.json#/lift/${field}:`);
});
