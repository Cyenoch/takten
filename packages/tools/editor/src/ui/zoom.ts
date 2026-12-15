/** Pixels assumed per wheel line when `deltaMode === WheelEvent.DOM_DELTA_LINE`. */
const WHEEL_LINE_PX = 24;
/** Pixels assumed per wheel page when `deltaMode === WheelEvent.DOM_DELTA_PAGE`. */
const WHEEL_PAGE_PX = 120;
/** Exponential sensitivity per normalized pixel of wheel delta. */
const WHEEL_ZOOM_SENSITIVITY = 0.002;
/** Exponential sensitivity per pixel for trackpad pinch gestures (`ctrlKey` / `metaKey`). */
export const PINCH_ZOOM_SENSITIVITY = 0.008;
/** Exponential sensitivity per normalized pixel for discrete mouse-wheel zoom notches. */
export const DISCRETE_WHEEL_ZOOM_SENSITIVITY = 0.0025;
/** Minimum integer pixel magnitude treated as a discrete mouse-wheel notch when `deltaX === 0`. */
const DISCRETE_WHEEL_MIN_PX = 100;
/** Max gap (ms) keeping a continuous trackpad pan gesture in pan mode across velocity peaks. */
const TRACKPAD_STREAM_GAP_MS = 180;
/** Per-event exponent clamp so discrete notches and inertial pixel bursts stay smooth (~0.80x..1.25x). */
const MAX_WHEEL_STEP_EXPONENT = 0.22;

export type WheelBehavior = "zoom" | "pan";
export type WheelActionKind = "pinch" | "wheel-zoom" | "pan";

export interface WheelZoomInput {
  readonly deltaY: number;
  readonly deltaMode?: number;
}

export interface WheelEventLike extends WheelZoomInput {
  readonly deltaX?: number;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
}

export type TimedWheelEvent = WheelEventLike & { readonly timeStamp?: number };

/** Normalizes `WheelEvent` (`deltaMode` pixels/lines/pages) into pixel deltas, guarding non-finite values. */
export function normalizeWheelDelta({
  deltaX = 0,
  deltaY,
  deltaMode = 0,
}: Pick<WheelEventLike, "deltaX" | "deltaY" | "deltaMode">): {
  readonly x: number;
  readonly y: number;
} {
  const scale = deltaMode === 1 ? WHEEL_LINE_PX : deltaMode === 2 ? WHEEL_PAGE_PX : 1;
  return {
    x: Number.isFinite(deltaX) ? deltaX * scale : 0,
    y: Number.isFinite(deltaY) ? deltaY * scale : 0,
  };
}

function computeWheelZoomFactor(input: WheelZoomInput, sensitivity: number): number {
  const { y: normalizedPx } = normalizeWheelDelta(input);
  if (normalizedPx === 0) return 1;
  const exponent = Math.max(
    -MAX_WHEEL_STEP_EXPONENT,
    Math.min(MAX_WHEEL_STEP_EXPONENT, -normalizedPx * sensitivity),
  );
  return Math.exp(exponent);
}

/**
 * Normalizes `WheelEvent` (`deltaMode` pixels/lines/pages) and clamps per-event zoom delta
 * so discrete wheel notches, trackpad pixel bursts, and pinch gestures feel smooth and bounded.
 */
export function wheelZoomFactor(input: WheelZoomInput): number {
  return computeWheelZoomFactor(input, WHEEL_ZOOM_SENSITIVITY);
}

/**
 * True when the wheel event matches a discrete mouse-wheel notch rather than
 * continuous trackpad 2-finger scrolling.
 */
export function isDiscreteMouseWheel({
  deltaX = 0,
  deltaY,
  deltaMode = 0,
}: Pick<WheelEventLike, "deltaX" | "deltaY" | "deltaMode">): boolean {
  if (!Number.isFinite(deltaY) || deltaY === 0) return false;
  if (deltaMode !== 0) return true;
  return deltaX === 0 && Math.abs(deltaY) >= DISCRETE_WHEEL_MIN_PX && Number.isInteger(deltaY);
}

/**
 * Classifies a viewport wheel event into pinch-zoom, discrete wheel-zoom, or 2-finger pan.
 */
export function classifyViewportWheel(
  event: WheelEventLike,
  behavior: WheelBehavior = "zoom",
): WheelActionKind {
  if (event.ctrlKey || event.metaKey) return "pinch";
  if (behavior === "zoom" && isDiscreteMouseWheel(event)) return "wheel-zoom";
  return "pan";
}

/**
 * Creates a stateful viewport wheel classifier that keeps an active trackpad 2-finger pan stream
 * (including brisk vertical acceleration peaks and inertia decay) in `"pan"` mode across events.
 */
export function createViewportWheelClassifier(gestureGapMs = TRACKPAD_STREAM_GAP_MS) {
  let lastMode: "pan" | "wheel-zoom" | null = null;
  let lastTime = Number.NEGATIVE_INFINITY;

  return (event: TimedWheelEvent, behavior: WheelBehavior = "zoom"): WheelActionKind => {
    if (event.ctrlKey || event.metaKey) {
      lastMode = null;
      return "pinch";
    }
    if (behavior === "pan") {
      lastMode = "pan";
      return "pan";
    }
    const now =
      typeof event.timeStamp === "number" && Number.isFinite(event.timeStamp)
        ? event.timeStamp
        : performance.now();
    const inStream = lastMode !== null && now - lastTime <= gestureGapMs;
    lastTime = now;

    if ((event.deltaMode ?? 0) !== 0) {
      lastMode = "wheel-zoom";
      return "wheel-zoom";
    }
    if (inStream && lastMode === "pan") {
      return "pan";
    }
    const kind: "pan" | "wheel-zoom" = isDiscreteMouseWheel(event) ? "wheel-zoom" : "pan";
    lastMode = kind;
    return kind;
  };
}

/**
 * Computes a calibrated zoom factor for viewport pinch or discrete mouse-wheel zoom events.
 */
export function viewportWheelZoomFactor(
  event: WheelZoomInput,
  kind: "pinch" | "wheel-zoom",
): number {
  const sensitivity = kind === "pinch" ? PINCH_ZOOM_SENSITIVITY : DISCRETE_WHEEL_ZOOM_SENSITIVITY;
  return computeWheelZoomFactor(event, sensitivity);
}
