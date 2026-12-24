import { expect, test } from "bun:test";
import { selectHitTime, type ViewTime } from "./index";

function measured(requested?: ViewTime) {
  return {
    kind: "measured",
    rttMs: 200,
    bufferMs: 0,
    waitMs: 0,
    jitterP95Ms: 0,
    requested,
  } as const;
}

test("the allowed age is rounded inwards and capped by placement, twelve steps and 200 ms", () => {
  const choose = (tick: number, fraction: number) =>
    selectHitTime(120, 0, 60, measured({ tick, fraction }));
  expect(choose(108, 0)).toEqual({ tick: 108, fraction: 0, reason: "requested" });
  expect(choose(107, 255)).toEqual({ tick: 108, fraction: 0, reason: "clipped" });
  expect(choose(120, 0)).toEqual({ tick: 109, fraction: 5, reason: "clipped" });
  expect(choose(109, 5)).toEqual({ tick: 109, fraction: 5, reason: "requested" });
  expect(selectHitTime(120, 109, 60, measured())).toEqual({
    tick: 109,
    fraction: 0,
    reason: "estimated",
  });
  expect(selectHitTime(120, 110, 60, measured())).toEqual({
    tick: 120,
    fraction: 0,
    reason: "latest",
  });
  expect(selectHitTime(120, 0, 30, measured())).toEqual({
    tick: 114,
    fraction: 0,
    reason: "estimated",
  });
  expect(selectHitTime(120, 0, 120, { ...measured(), rttMs: 100 })).toEqual({
    tick: 108,
    fraction: 0,
    reason: "estimated",
  });
});

test("only trusted measurements bound the view and an admissible request is used once", () => {
  const request = { tick: 110, fraction: 0 };
  const evidence = { ...measured(request), rttMs: 100, bufferMs: 50, waitMs: 1000 / 60 };
  expect(selectHitTime(120, 0, 60, evidence)).toEqual({ ...request, reason: "requested" });
  expect(
    selectHitTime(120, 0, 60, { ...measured({ tick: 120, fraction: 0 }), jitterP95Ms: 1000 }),
  ).toEqual({ tick: 110, fraction: 102, reason: "clipped" });
  for (const requested of [undefined, { tick: 120, fraction: 1 }, { tick: 110, fraction: -1 }]) {
    expect(selectHitTime(120, 0, 60, { ...measured(requested), rttMs: 0, waitMs: 500 })).toEqual({
      tick: 117,
      fraction: 0,
      reason: "estimated",
    });
  }
  expect(selectHitTime(120, 0, 60, { ...measured(), rttMs: NaN })).toEqual({
    tick: 120,
    fraction: 0,
    reason: "latest",
  });
  expect(selectHitTime(120, 0, 60, { kind: "unavailable" })).toEqual({
    tick: 120,
    fraction: 0,
    reason: "latest",
  });
  expect(selectHitTime(120, 0, 60, { kind: "server" })).toEqual({
    tick: 120,
    fraction: 0,
    reason: "server",
  });
  expect(selectHitTime(120, 0, 50, { ...measured(), rttMs: 10 / 256 })).toEqual({
    tick: 119,
    fraction: 255,
    reason: "estimated",
  });
});

test("full tick tags survive large times and sub-tick selection", () => {
  const tick = 2 ** 32 + 120;
  expect(selectHitTime(tick, tick - 16, 60, measured({ tick: tick - 12, fraction: 1 }))).toEqual({
    tick: tick - 12,
    fraction: 1,
    reason: "requested",
  });
  expect(() => selectHitTime(120, 121, 60, { kind: "server" })).toThrow(/committed/);
});
