import type { TimelineKey } from "./timeline";
import { secondsAt, tickOf, ticksIn, xOf, type TimeView } from "./timelineScale";

export function groupedKeys(keys: readonly TimelineKey[]) {
  const rows = new Map<string, Set<number>>();
  for (const { row, time } of keys) {
    let times = rows.get(row);
    if (!times) rows.set(row, (times = new Set()));
    times.add(time);
  }
  return rows;
}

/** A half-open span on a track, movable by its first frame. */
export interface TimelineSpan {
  readonly start: number;
  readonly end: number;
  readonly label?: string;
  /** Peak over a visible pixel, in seconds from the span start. */
  readonly waveform?: (from: number, to: number) => number;
}

export interface TimelineRow {
  readonly id: string;
  /** Seconds of its keys, in order. */
  readonly times: readonly number[];
  /** Non-overlapping spans in seconds. Each start is also a key. */
  readonly spans?: readonly TimelineSpan[];
  /** Its keys stand for those of the rows below it. */
  readonly summary?: boolean;
  /** Its keys are moments, and nothing goes from one to the next. */
  readonly moments?: boolean;
  readonly readOnly?: boolean;
  /** Makes it higher, to show the values over time. */
  readonly curve?: ((seconds: number) => number) | undefined;
}

export const TIMELINE_COLORS = [
  "ink",
  "muted",
  "line",
  "accent",
  "accentSoft",
  "onAccent",
  "field",
  "panel",
] as const;
export type TimelinePalette = Readonly<Record<(typeof TIMELINE_COLORS)[number], string>> & {
  readonly font: string;
};

export interface PlacedRow {
  readonly row: TimelineRow;
  readonly top: number;
  readonly height: number;
}

/** Half of the width of a key. */
export const KEY_RADIUS = 5;

/** Fits the canvas to its box, and returns it empty, in pixels of the page. */
export function clean(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
): CanvasRenderingContext2D | null {
  const dpr = canvas.ownerDocument.defaultView?.devicePixelRatio ?? 1;
  const [w, h] = [Math.round(width * dpr), Math.round(height * dpr)];
  if (canvas.width !== w || canvas.height !== h) Object.assign(canvas, { width: w, height: h });
  const context = canvas.getContext("2d");
  context?.setTransform(dpr, 0, 0, dpr, 0, 0);
  context?.clearRect(0, 0, width, height);
  return context;
}

/** Computes a step-tick interval that keeps adjacent step labels separated by at least `minLabelGapPx`. */
export function rulerStepTick(stepDt: number, perStepPx: number, minLabelGapPx: number): number {
  return tickOf(stepDt, perStepPx, Math.max(44, minLabelGapPx));
}

export function drawRuler(
  g: CanvasRenderingContext2D,
  palette: TimelinePalette,
  view: TimeView,
  size: { readonly width: number; readonly height: number },
  stepDt: number,
  words: { seconds(value: string): string; steps(value: string): string },
): void {
  const { width, height } = size;
  g.font = palette.font;
  g.textBaseline = "middle";
  const label = (text: string, x: number, y: number, lastRight: number): number => {
    const labelWidth = g.measureText(text).width;
    const half = labelWidth / 2;
    const left = Math.max(2, x - half);
    // Skip any label that would collide with the previous label or clip past the right edge.
    if (left < lastRight + 8 || x + half >= width) return lastRight;
    g.fillText(text, left, y);
    return left + labelWidth;
  };
  const perStep = stepDt * view.scale;
  g.fillStyle = palette.line;
  if (perStep >= 5) {
    for (const n of ticksIn(view, width, stepDt)) {
      g.fillRect(Math.round(xOf(view, n * stepDt)), height - 4, 1, 4);
    }
  }
  // Not finer than what people still read as a time.
  const second = tickOf(0.01, 0.01 * view.scale, 56);
  const digits = second < 0.1 ? 2 : second < 1 ? 1 : 0;
  g.fillStyle = palette.ink;
  let lastSecRight = -Infinity;
  for (const n of ticksIn(view, width, second)) {
    lastSecRight = label(
      words.seconds((n * second).toFixed(digits)),
      xOf(view, n * second),
      height * 0.26,
      lastSecRight,
    );
  }
  const maxVisibleStep = Math.max(0, Math.ceil(secondsAt(view, width) / stepDt));
  const widestStepLabel = g.measureText(words.steps(String(maxVisibleStep))).width;
  const step = rulerStepTick(stepDt, perStep, Math.ceil(widestStepLabel) + 16);
  g.fillStyle = palette.muted;
  let lastStepRight = -Infinity;
  for (const n of ticksIn(view, width, step)) {
    const x = xOf(view, n * step);
    g.fillRect(Math.round(x), height - 6, 1, 6);
    lastStepRight = label(
      words.steps(String(Math.round((n * step) / stepDt))),
      x,
      height * 0.66,
      lastStepRight,
    );
  }
}

/** Where the values of a curve are in its row. The whole clip decides, so that going along it changes nothing. */
function heightsIn(
  curve: (seconds: number) => number,
  length: number,
  { row, top, height }: PlacedRow,
): (seconds: number) => number {
  const samples = Array.from({ length: 129 }, (_, i) => curve((length * i) / 128));
  const values = [...samples, ...row.times.map(curve)];
  const [low, high] = [Math.min(...values), Math.max(...values)];
  const inset = KEY_RADIUS + 4;
  return (seconds) =>
    high === low
      ? top + height / 2
      : top + height - inset - ((curve(seconds) - low) / (high - low)) * (height - 2 * inset);
}

const diamond = (g: CanvasRenderingContext2D, x: number, y: number, r: number) => {
  g.moveTo(x, y - r);
  g.lineTo(x + r, y);
  g.lineTo(x, y + r);
  g.lineTo(x - r, y);
  g.closePath();
};
/** Points to its moment from above. */
const flag = (g: CanvasRenderingContext2D, x: number, y: number, r: number) => {
  g.moveTo(x - r + 1, y - r);
  g.lineTo(x + r - 1, y - r);
  g.lineTo(x + r - 1, y + 1);
  g.lineTo(x, y + r);
  g.lineTo(x - r + 1, y + 1);
  g.closePath();
};

/** The rows that are on the screen, moved up by `scroll`. */
export function drawRows(
  g: CanvasRenderingContext2D,
  palette: TimelinePalette,
  view: TimeView,
  size: { readonly width: number; readonly height: number },
  rows: readonly PlacedRow[],
  now: {
    readonly scroll: number;
    readonly length: number;
    readonly active: string | null;
    readonly selected: ReadonlyMap<string, ReadonlySet<number>>;
  },
): void {
  const { width, height } = size;
  const { scroll, length, active, selected } = now;
  const end = xOf(view, length);
  g.save();
  g.translate(0, -scroll);
  for (const placed of rows) {
    const { row, top } = placed;
    if (row.id === active) {
      g.fillStyle = palette.field;
      g.fillRect(0, top, width, placed.height);
    }
    g.fillStyle = palette.line;
    g.fillRect(0, top + placed.height - 1, width, 1);
  }
  for (const placed of rows) {
    const { row, top, height: rowHeight } = placed;
    const onCurve = row.curve && heightsIn(row.curve, length, placed);
    const middle = top + rowHeight / 2;
    if (onCurve) {
      g.strokeStyle = palette.muted;
      g.lineWidth = 1.5;
      g.beginPath();
      for (let x = Math.max(0, xOf(view, 0)); x <= Math.min(width, end); x += 2) {
        g.lineTo(x, onCurve(secondsAt(view, x)));
      }
      g.stroke();
    }
    const chosen = selected.get(row.id);
    const radius = row.summary ? KEY_RADIUS - 1.5 : KEY_RADIUS;
    const shown = row.times.filter((time) => {
      const x = xOf(view, time);
      return x > -KEY_RADIUS && x < width + KEY_RADIUS;
    });
    const [first, last] = [row.times[0], row.times.at(-1)];
    if (row.spans) {
      g.font = palette.font;
      g.textBaseline = "middle";
      for (const span of row.spans) {
        const left = xOf(view, span.start);
        const right = xOf(view, span.end);
        if (right <= 0 || left >= width) continue;
        const picked = chosen?.has(span.start);
        g.fillStyle = picked ? palette.accent : palette.accentSoft;
        g.beginPath();
        g.roundRect(left + 0.5, top + 3, Math.max(0, right - left - 1), rowHeight - 6, 4);
        g.fill();
        if (span.waveform) {
          g.fillStyle = picked ? palette.onAccent : palette.ink;
          const firstPixel = Math.max(0, Math.floor(left));
          const lastPixel = Math.min(width, Math.ceil(right));
          for (let pixel = firstPixel; pixel < lastPixel; pixel++) {
            const level = span.waveform(
              (Math.max(left, pixel) - left) / view.scale,
              (Math.min(right, pixel + 1) - left) / view.scale,
            );
            if (level > 0) {
              const amplitude = Math.max(0.5, Math.min(1, level) * (rowHeight / 2 - 4));
              g.fillRect(pixel, middle - amplitude, 1, amplitude * 2);
            }
          }
          continue;
        }
        const x = Math.max(left + KEY_RADIUS + 3, 3);
        if (span.label && g.measureText(span.label).width <= right - x - 3) {
          g.fillStyle = picked ? palette.onAccent : palette.ink;
          g.fillText(span.label, x, middle);
        }
      }
    } else if (
      !row.moments &&
      !row.curve &&
      first !== undefined &&
      last !== undefined &&
      last > first
    ) {
      g.fillStyle = palette.line;
      g.fillRect(xOf(view, first), middle - 1, (last - first) * view.scale, 2);
    }
    const shape = row.moments ? flag : diamond;
    const draw = (isChosen: boolean) => {
      g.beginPath();
      for (const time of shown) {
        if ((chosen?.has(time) ?? false) !== isChosen) continue;
        shape(g, xOf(view, time), onCurve?.(time) ?? middle, radius);
      }
      if (row.readOnly) {
        g.strokeStyle = isChosen ? palette.accent : palette.muted;
        g.lineWidth = 1.5;
        g.fillStyle = palette.panel;
        g.fill();
        g.stroke();
      } else {
        // Keys close to each other stay apart.
        g.strokeStyle = palette.panel;
        g.lineWidth = 2;
        g.stroke();
        g.fillStyle = isChosen ? palette.accent : row.summary ? palette.muted : palette.ink;
        g.fill();
      }
    };
    draw(false);
    if (chosen) draw(true);
  }
  g.restore();
  // The game never gets there.
  if (end < width) {
    g.fillStyle = palette.line;
    g.fillRect(Math.max(0, end), 0, width - end, height);
  }
}
