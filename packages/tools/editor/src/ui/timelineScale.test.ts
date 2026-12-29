import { expect, test } from "bun:test";

import { drawRuler, rulerStepTick } from "./timelineDraw";
import { EDGE, fitting, secondsAt, tickOf, ticksIn, xOf, zoomed } from "./timelineScale";

test("zooming keeps what is below the pointer, and never shows what is before the start", () => {
  const view = fitting(0.32, 600);
  expect(xOf(view, 0.32)).toBeLessThan(600 - EDGE);
  const near = zoomed(view, 4, 300);
  expect(secondsAt(near, 300)).toBeCloseTo(secondsAt(view, 300), 9);
  expect(zoomed(near, 0.01, 300).start).toBe(0);
});

test("ticks are round numbers of steps that leave room for their labels", () => {
  expect([40, 10, 1, 0.1].map((pixels) => tickOf(1, pixels, 44))).toEqual([2, 5, 50, 500]);
  expect(ticksIn({ start: 0.1, scale: 1000 }, 100 + EDGE, 0.05)).toEqual([2, 3, 4]);
});

test("rulerStepTick and drawRuler prevent adjacent step-label collisions on short clips", () => {
  const stepDt = 1 / 60;
  // On tight horizontal scale where perStep is 12px and "10 steps" needs ~70px, stride expands to >= 10 steps.
  const stride = rulerStepTick(stepDt, 12, 70);
  expect(Math.round(stride / stepDt)).toBeGreaterThanOrEqual(10);

  const drawn: {
    readonly text: string;
    readonly x: number;
    readonly y: number;
    readonly width: number;
  }[] = [];
  const fakeCtx = {
    font: "",
    textBaseline: "middle",
    fillStyle: "",
    measureText: (text: string) => ({ width: text.length * 7 }),
    fillRect: () => {},
    fillText: (text: string, x: number, y: number) => {
      drawn.push({ text, x, y, width: text.length * 7 });
    },
  } as unknown as CanvasRenderingContext2D;

  drawRuler(
    fakeCtx,
    {
      ink: "#fff",
      muted: "#aaa",
      line: "#333",
      accent: "#09f",
      accentSoft: "#09f2",
      onAccent: "#fff",
      field: "#111",
      panel: "#222",
      font: "11px sans-serif",
    },
    fitting(0.18, 220),
    { width: 220, height: 32 },
    stepDt,
    { seconds: (v) => `${v}s`, steps: (v) => `${v} steps` },
  );

  const stepLabels = drawn.filter((d) => d.text.endsWith("steps"));
  expect(stepLabels.length).toBeGreaterThanOrEqual(2);
  for (let i = 1; i < stepLabels.length; i++) {
    const prev = stepLabels[i - 1]!;
    const cur = stepLabels[i]!;
    expect(cur.x).toBeGreaterThanOrEqual(prev.x + prev.width + 8);
  }
});
