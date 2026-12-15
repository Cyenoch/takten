import { describe, expect, test } from "bun:test";

import {
  classifyViewportWheel,
  createViewportWheelClassifier,
  isDiscreteMouseWheel,
  normalizeWheelDelta,
  viewportWheelZoomFactor,
  wheelZoomFactor,
} from "./zoom";

describe("wheelZoomFactor", () => {
  test("returns neutral 1 for zero or non-finite deltas", () => {
    expect(wheelZoomFactor({ deltaY: 0 })).toBe(1);
    expect(wheelZoomFactor({ deltaY: -0 })).toBe(1);
    expect(wheelZoomFactor({ deltaY: Number.NaN })).toBe(1);
    expect(wheelZoomFactor({ deltaY: Number.POSITIVE_INFINITY })).toBe(1);
  });

  test("normalizes discrete line and page deltaModes consistently with pixel events", () => {
    const pixelOut = wheelZoomFactor({ deltaY: 72, deltaMode: 0 });
    const lineOut = wheelZoomFactor({ deltaY: 3, deltaMode: 1 });
    expect(lineOut).toBeCloseTo(pixelOut, 8);
    expect(lineOut).toBeGreaterThan(0.8);
    expect(lineOut).toBeLessThan(0.95);

    const lineIn = wheelZoomFactor({ deltaY: -3, deltaMode: 1 });
    expect(lineIn * lineOut).toBeCloseTo(1, 8);

    const pageOut = wheelZoomFactor({ deltaY: 1, deltaMode: 2 });
    const clampedPixelOut = wheelZoomFactor({ deltaY: 120, deltaMode: 0 });
    expect(pageOut).toBeCloseTo(clampedPixelOut, 8);
  });

  test("keeps smooth small trackpad pixel events responsive and clamps large bursts", () => {
    const smallPinchIn = wheelZoomFactor({ deltaY: -4, deltaMode: 0 });
    expect(smallPinchIn).toBeGreaterThan(1.005);
    expect(smallPinchIn).toBeLessThan(1.02);

    // One standard discrete mouse wheel notch (100px) zooms smoothly (~18-23%), not 2.7x.
    const notchIn = wheelZoomFactor({ deltaY: -100, deltaMode: 0 });
    expect(notchIn).toBeGreaterThan(1.15);
    expect(notchIn).toBeLessThan(1.25);

    // Extreme high-frequency trackpad bursts are bounded per event.
    const maxIn = wheelZoomFactor({ deltaY: -1000, deltaMode: 0 });
    const maxOut = wheelZoomFactor({ deltaY: 1000, deltaMode: 0 });
    expect(maxIn).toBeCloseTo(Math.exp(0.22), 8);
    expect(maxOut).toBeCloseTo(Math.exp(-0.22), 8);
    expect(wheelZoomFactor({ deltaY: -200, deltaMode: 0 })).toBe(maxIn);
    expect(wheelZoomFactor({ deltaY: 5, deltaMode: 1 })).toBe(maxOut);
  });
});

describe("viewport dual-device wheel classification & sensitivity", () => {
  test("distinguishes discrete mouse wheel notches from continuous trackpad 2-finger pan", () => {
    expect(isDiscreteMouseWheel({ deltaY: 3, deltaMode: 1 })).toBe(true);
    expect(isDiscreteMouseWheel({ deltaY: -1, deltaMode: 2 })).toBe(true);
    expect(isDiscreteMouseWheel({ deltaX: 0, deltaY: 100, deltaMode: 0 })).toBe(true);
    expect(isDiscreteMouseWheel({ deltaX: 0, deltaY: -120, deltaMode: 0 })).toBe(true);

    // Trackpad 2-finger scrolls (including vertical flick peaks < 100px, horizontal delta, or fractional deltas).
    expect(isDiscreteMouseWheel({ deltaX: 0, deltaY: 12, deltaMode: 0 })).toBe(false);
    expect(isDiscreteMouseWheel({ deltaX: 0, deltaY: -48, deltaMode: 0 })).toBe(false);
    expect(isDiscreteMouseWheel({ deltaX: 0, deltaY: 82, deltaMode: 0 })).toBe(false);
    expect(isDiscreteMouseWheel({ deltaX: 4, deltaY: 120, deltaMode: 0 })).toBe(false);
    expect(isDiscreteMouseWheel({ deltaX: 0, deltaY: 108.5, deltaMode: 0 })).toBe(false);
    expect(isDiscreteMouseWheel({ deltaX: 0, deltaY: 0, deltaMode: 0 })).toBe(false);

    // Default behavior ("zoom"): mouse wheel zooms, trackpad pans, pinch always pinches.
    expect(classifyViewportWheel({ deltaX: 0, deltaY: -100, deltaMode: 0 }, "zoom")).toBe(
      "wheel-zoom",
    );
    expect(classifyViewportWheel({ deltaX: 0, deltaY: 3, deltaMode: 1 }, "zoom")).toBe(
      "wheel-zoom",
    );
    expect(classifyViewportWheel({ deltaX: 6, deltaY: 18, deltaMode: 0 }, "zoom")).toBe("pan");
    expect(classifyViewportWheel({ deltaX: 0, deltaY: -4, ctrlKey: true }, "zoom")).toBe("pinch");

    // Pan preference ("pan"): mouse wheel pans while Ctrl/Cmd pinch still zooms.
    expect(classifyViewportWheel({ deltaX: 0, deltaY: -100, deltaMode: 0 }, "pan")).toBe("pan");
    expect(classifyViewportWheel({ deltaX: 0, deltaY: -4, metaKey: true }, "pan")).toBe("pinch");
  });

  test("keeps brisk vertical trackpad pan bursts and inertia in pan mode while zooming after gesture gap", () => {
    const classify = createViewportWheelClassifier(180);

    // Brisk macOS vertical trackpad flick accelerating past 100px stays "pan" throughout.
    const burst = [8, 21, 48, 110, 82, 35, 14];
    for (let i = 0; i < burst.length; i++) {
      expect(
        classify({ deltaX: 0, deltaY: burst[i]!, deltaMode: 0, timeStamp: i * 16 }, "zoom"),
      ).toBe("pan");
    }

    // After pausing beyond the gesture gap, a discrete mouse-wheel notch zooms cleanly.
    expect(classify({ deltaX: 0, deltaY: -120, deltaMode: 0, timeStamp: 400 }, "zoom")).toBe(
      "wheel-zoom",
    );
    expect(classify({ deltaX: 0, deltaY: 3, deltaMode: 1, timeStamp: 420 }, "zoom")).toBe(
      "wheel-zoom",
    );
  });

  test("normalizeWheelDelta scales line/page deltaModes and guards non-finite values", () => {
    expect(normalizeWheelDelta({ deltaX: 2, deltaY: 3, deltaMode: 1 })).toEqual({ x: 48, y: 72 });
    expect(normalizeWheelDelta({ deltaX: -1, deltaY: 1, deltaMode: 2 })).toEqual({
      x: -120,
      y: 120,
    });
    expect(
      normalizeWheelDelta({
        deltaX: Number.NaN,
        deltaY: Number.POSITIVE_INFINITY,
        deltaMode: 0,
      }),
    ).toEqual({ x: 0, y: 0 });
  });

  test("calibrates pinch zoom to feel crisp on small deltas while remaining bounded", () => {
    const pinchSmall = viewportWheelZoomFactor({ deltaY: -4, deltaMode: 0 }, "pinch");
    const wheelSmall = viewportWheelZoomFactor({ deltaY: -4, deltaMode: 0 }, "wheel-zoom");
    expect(pinchSmall).toBeGreaterThan(wheelSmall);
    expect(pinchSmall).toBeCloseTo(Math.exp(4 * 0.008), 8);

    // Discrete line notch (deltaMode = 1, deltaY = -3 -> 72px) zooms ~19.7%.
    const lineNotch = viewportWheelZoomFactor({ deltaY: -3, deltaMode: 1 }, "wheel-zoom");
    expect(lineNotch).toBeCloseTo(Math.exp(72 * 0.0025), 8);

    // Large pinch or wheel bursts never exceed the per-event clamp.
    expect(viewportWheelZoomFactor({ deltaY: -500, deltaMode: 0 }, "pinch")).toBeCloseTo(
      Math.exp(0.22),
      8,
    );
    expect(viewportWheelZoomFactor({ deltaY: 500, deltaMode: 0 }, "wheel-zoom")).toBeCloseTo(
      Math.exp(-0.22),
      8,
    );
  });
});
