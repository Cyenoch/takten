import { expect, test } from "bun:test";
import { measureSpriteContacts } from "../src/models/bake";

function plant(trialTravel: number, outlier = false) {
  return {
    socket: "heel",
    support: "ground",
    normal: [0, 1, 0] as const,
    axis: [1, 0, 0] as const,
    trialTravel,
    tolerance: 0.01,
    condition: "straight" as const,
    observations: Array.from({ length: 10 }, (_, sample) => ({
      sample,
      phase: sample / 18,
      time: sample / 30,
      point: [(-14.25 * sample) / 18 + (outlier && sample === 7 ? 1.5 : 0), 0, 0] as const,
    })),
  };
}
const front = { right: [1, 0, 0], up: [0, 1, 0], pixelsPerMeter: 2.451 } as const;
test("confirmed contacts separate travel drift from a single bad pose", () => {
  const [short] = measureSpriteContacts([plant(6)], front);
  expect(short!.peak.projected.value).toBeCloseTo(10.11, 2);
  expect(short!.peak.projected.sample).toBe(9);
  expect(short!.suggestion?.travel).toBeCloseTo(14.25);
  const [spike] = measureSpriteContacts([plant(14.25, true)], front);
  expect(spike!.peak.projected.value).toBeCloseTo(3.68, 2);
  expect(spike!.peak.projected.sample).toBe(7);
  expect(spike!.peak.residual?.value).toBeCloseTo(1.5);
  expect(spike!.samples[8]!.tangential).toBeCloseTo(0);
  expect(spike!.suggestion?.travel).toBeCloseTo(14.25);
});

test("keep raw measurements for short, conflicting, curved and interrupted plants", () => {
  const first = plant(6);
  for (const condition of ["turn", "collision", "interrupted", "uncertain"] as const) {
    const [report] = measureSpriteContacts([{ ...first, condition }], front);
    expect(report!.reason).toBe(condition);
    expect(report!.suggestion).toBeUndefined();
    expect(report!.peak.projected.value).toBeCloseTo(10.11, 2);
  }
  expect(
    measureSpriteContacts([{ ...first, observations: first.observations.slice(0, 2) }], front)[0]!
      .reason,
  ).toContain("four");
  const second = {
    ...first,
    socket: "toe",
    observations: first.observations.map((s) => ({ ...s, point: [0, 0, 0] as const })),
  };
  for (const report of measureSpriteContacts([first, second], front))
    expect(report.reason).toContain("conflicting");
});

test("support-relative contacts retain height and camera-axis drift under occlusion", () => {
  const base = plant(6);
  const translation = (x: number, y: number, z: number) => [
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    0,
    0,
    0,
    1,
    0,
    x,
    y,
    z,
    1,
  ];
  const observations = base.observations.map((s) => ({
    ...s,
    point: [0, 0, 0] as const,
    actor: translation(s.sample, 0, s.sample),
    supportMatrix: translation(s.sample, 0, 0),
    occluded: s.sample === 9,
  }));
  const [report] = measureSpriteContacts([{ ...base, observations }], front);
  expect(report!.peak.projected.value).toBe(0);
  expect(report!.peak.tangential.value).toBe(9);
  expect(report!.coverage.visible).toBe(9);
  expect(report!.reason).toContain("applied movement");
  const [lift] = measureSpriteContacts(
    [
      {
        ...base,
        observations: observations.map((s) => ({ ...s, point: [0, -s.sample, 0] as const })),
      },
    ],
    front,
  );
  expect(lift!.peak.height.value).toBe(-9);
});
