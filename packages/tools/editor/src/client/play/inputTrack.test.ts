import { expect, test } from "bun:test";
import { inputAtStep, visibleInputs } from "./inputTrack";

const spans = [
  { first: 5, end: 8, label: "move" },
  { first: 10, end: 10, label: "jump" },
  { first: 11, end: 30, label: "dash" },
];

test("input lookup and zoomed clips include both ends and leave idle steps empty", () => {
  expect(inputAtStep([], 5)).toBeUndefined();
  expect([4, 5, 8, 9, 10, 11, 30, 31].map((step) => inputAtStep(spans, step)?.label)).toEqual([
    undefined,
    "move",
    "move",
    undefined,
    "jump",
    "dash",
    "dash",
    undefined,
  ]);
  expect(visibleInputs(spans, 8, 10, 3)).toEqual(spans.slice(0, 2));
  expect(visibleInputs(spans, 9, 9, 3)).toEqual([]);
  expect(visibleInputs(spans, 20, 21, 3)).toEqual([spans[2]!]);
  expect(visibleInputs(spans, 31, 40, 3)).toEqual([]);
});

test("zooming out merges subpixel activity for drawing while hover keeps exact actions and gaps", () => {
  const rapid = Array.from({ length: 50_000 }, (_, index) => ({
    first: 2 * index + 1,
    end: 2 * index + 1,
    label: index % 2 ? "jump" : "dash",
  }));
  const clips = visibleInputs(rapid, 0, 100_000, 0.001);
  expect(clips.length).toBe(100);
  expect(clips[0]).toEqual({ first: 1, end: 999, label: "" });
  expect(clips.at(-1)).toEqual({ first: 99_001, end: 99_999, label: "" });
  expect(inputAtStep(rapid, 998)).toBeUndefined();
  expect(inputAtStep(rapid, 999)?.label).toBe("jump");
  expect(visibleInputs(rapid, 90_000, 90_010, 2)).toEqual(rapid.slice(45_000, 45_005));
  expect(visibleInputs(rapid, 0, 100_000, 0)).toEqual([]);
});
