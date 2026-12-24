import type { Rect } from "@takten/math";
import type { IconShape } from "./icons";

export const DEFAULT_MAX_PATH_COMMANDS = 256;
export const DEFAULT_MAX_PATH_SEGMENTS = 1024;
export const DEFAULT_MAX_PATH_CHARS = 16384;
export const DEFAULT_ICON_CHORD_ERROR = 0.125;
export const DEFAULT_MAX_ICON_SEGMENTS = 64;

export interface VectorPathErrorDetails {
  readonly source: string;
  readonly command?: string;
  readonly charIndex?: number;
  readonly property?: string;
  readonly limit?: number;
  readonly actual?: number;
}

/** Located diagnostic error for invalid SVG path syntax, invalid vector parameters, or exceeded budgets. */
export class VectorPathError extends Error {
  readonly source: string;
  readonly command: string | undefined;
  readonly charIndex: number | undefined;
  readonly property: string | undefined;
  readonly limit: number | undefined;
  readonly actual: number | undefined;

  constructor(message: string, details: VectorPathErrorDetails) {
    const parts: string[] = [`[ui/vector] ${details.source}`];
    if (details.command !== undefined) parts.push(`command "${details.command}"`);
    if (details.charIndex !== undefined) parts.push(`char ${details.charIndex}`);
    if (details.property !== undefined) parts.push(`property "${details.property}"`);
    if (details.limit !== undefined) {
      parts.push(
        details.actual !== undefined
          ? `limit ${details.limit} (got ${details.actual})`
          : `limit ${details.limit}`,
      );
    }
    super(`${parts.join(" · ")}: ${message}`);
    this.name = "VectorPathError";
    this.source = details.source;
    this.command = details.command;
    this.charIndex = details.charIndex;
    this.property = details.property;
    this.limit = details.limit;
    this.actual = details.actual;
  }
}

export interface FlattenedSubpath {
  /** Interleaved `x0, y0, x1, y1, ...` vertices in path space. */
  readonly points: Float32Array;
  readonly closed: boolean;
}

/** Absolute path instructions retained for re-flattening at a higher display density. */
export type VectorCommand =
  | [0 | 1, number, number]
  | [2, number, number, number, number]
  | [3, number, number, number, number, number, number]
  | [4, number, number, number, 0 | 1, 0 | 1, number, number]
  | [5];
export interface CompiledVectorPath {
  readonly commands: readonly VectorCommand[];
  readonly subpaths: readonly FlattenedSubpath[];
  readonly bounds: readonly [minX: number, minY: number, maxX: number, maxY: number] | undefined;
  readonly commandCount: number;
  readonly segmentCount: number;
}

export interface ParseSvgPathOptions {
  readonly source?: string;
  /** Maximum chord error in path units for curve and arc flattening. Default 0.125. */
  readonly chordError?: number;
  readonly maxCommands?: number;
  readonly maxSegments?: number;
  readonly maxChars?: number;
}

function isWsOrComma(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 44;
}

function isCommandLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/;

interface Cursor {
  readonly d: string;
  readonly source: string;
  index: number;
}

function skipSeparators(c: Cursor): void {
  const { d } = c;
  while (c.index < d.length && isWsOrComma(d.charCodeAt(c.index))) c.index++;
}

function readNumber(c: Cursor, command: string): number {
  skipSeparators(c);
  const start = c.index;
  const slice = c.d.slice(start);
  const match = NUMBER_RE.exec(slice);
  if (!match) {
    throw new VectorPathError("expected finite number", {
      source: c.source,
      command,
      charIndex: start,
    });
  }
  const value = Number(match[0]);
  if (!Number.isFinite(Math.fround(value))) {
    throw new VectorPathError(`non-finite number "${match[0]}"`, {
      source: c.source,
      command,
      charIndex: start,
    });
  }
  c.index = start + match[0].length;
  return value;
}

function readFlag(c: Cursor, command: string): 0 | 1 {
  skipSeparators(c);
  const start = c.index;
  const ch = c.d[start];
  if (ch !== "0" && ch !== "1") {
    throw new VectorPathError(`expected arc flag "0" or "1", got "${ch ?? "EOF"}"`, {
      source: c.source,
      command,
      charIndex: start,
    });
  }
  c.index = start + 1;
  return ch === "1" ? 1 : 0;
}

function hasMoreParams(c: Cursor): boolean {
  skipSeparators(c);
  if (c.index >= c.d.length) return false;
  return !isCommandLetter(c.d.charCodeAt(c.index));
}

function distPointToSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 1e-12) return Math.hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lenSq));
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function flattenQuadratic(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  tol: number,
  depth: number,
  emit: (x: number, y: number) => void,
): void {
  // Exact max chord error of a quadratic Bezier is 0.5 * |P1 - (P0 + P2)/2|.
  const mx = (x0 + x2) * 0.5;
  const my = (y0 + y2) * 0.5;
  const err = 0.5 * Math.hypot(x1 - mx, y1 - my);
  if (err <= tol || depth >= 10) {
    emit(x2, y2);
    return;
  }
  const q0x = (x0 + x1) * 0.5;
  const q0y = (y0 + y1) * 0.5;
  const q1x = (x1 + x2) * 0.5;
  const q1y = (y1 + y2) * 0.5;
  const rx = (q0x + q1x) * 0.5;
  const ry = (q0y + q1y) * 0.5;
  flattenQuadratic(x0, y0, q0x, q0y, rx, ry, tol, depth + 1, emit);
  flattenQuadratic(rx, ry, q1x, q1y, x2, y2, tol, depth + 1, emit);
}

function flattenCubic(
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  x3: number,
  y3: number,
  tol: number,
  depth: number,
  emit: (x: number, y: number) => void,
): void {
  // Exact Wang bound: max curve deviation from chord P0-P3 is <= 0.75 * max(d(P1), d(P2)).
  const d1 = distPointToSegment(x1, y1, x0, y0, x3, y3);
  const d2 = distPointToSegment(x2, y2, x0, y0, x3, y3);
  if (0.75 * Math.max(d1, d2) <= tol || depth >= 10) {
    emit(x3, y3);
    return;
  }
  const x01 = (x0 + x1) * 0.5;
  const y01 = (y0 + y1) * 0.5;
  const x12 = (x1 + x2) * 0.5;
  const y12 = (y1 + y2) * 0.5;
  const x23 = (x2 + x3) * 0.5;
  const y23 = (y2 + y3) * 0.5;
  const x012 = (x01 + x12) * 0.5;
  const y012 = (y01 + y12) * 0.5;
  const x123 = (x12 + x23) * 0.5;
  const y123 = (y12 + y23) * 0.5;
  const x0123 = (x012 + x123) * 0.5;
  const y0123 = (y012 + y123) * 0.5;
  flattenCubic(x0, y0, x01, y01, x012, y012, x0123, y0123, tol, depth + 1, emit);
  flattenCubic(x0123, y0123, x123, y123, x23, y23, x3, y3, tol, depth + 1, emit);
}

/** W3C SVG 1.1 Appendix F.6.5/F.6.6 elliptical arc conversion with exact chord-error flattening. */
function flattenArc(
  x1: number,
  y1: number,
  rawRx: number,
  rawRy: number,
  xAxisRotationDeg: number,
  largeArc: 0 | 1,
  sweep: 0 | 1,
  x2: number,
  y2: number,
  tol: number,
  emit: (x: number, y: number) => void,
): void {
  if (Math.hypot(x2 - x1, y2 - y1) <= 1e-9) return;
  let rx = Math.abs(rawRx);
  let ry = Math.abs(rawRy);
  if (rx <= 1e-9 || ry <= 1e-9) {
    emit(x2, y2);
    return;
  }
  const phi = (xAxisRotationDeg * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);

  const dx2 = (x1 - x2) * 0.5;
  const dy2 = (y1 - y2) * 0.5;
  const x1p = cosPhi * dx2 + sinPhi * dy2;
  const y1p = -sinPhi * dx2 + cosPhi * dy2;

  let rxSq = rx * rx;
  let rySq = ry * ry;
  const x1pSq = x1p * x1p;
  const y1pSq = y1p * y1p;
  const lambda = x1pSq / rxSq + y1pSq / rySq;
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
    rxSq = rx * rx;
    rySq = ry * ry;
  }

  const num = Math.max(0, rxSq * rySq - rxSq * y1pSq - rySq * x1pSq);
  const den = rxSq * y1pSq + rySq * x1pSq;
  const coef = (largeArc === sweep ? -1 : 1) * (den > 1e-12 ? Math.sqrt(num / den) : 0);
  const cxp = coef * ((rx * y1p) / ry);
  const cyp = coef * (-(ry * x1p) / rx);

  const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) * 0.5;
  const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) * 0.5;

  const vecAngle = (ux: number, uy: number, vx: number, vy: number): number => {
    const dot = ux * vx + uy * vy;
    const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
    const cos = Math.max(-1, Math.min(1, len > 1e-12 ? dot / len : 1));
    const sign = ux * vy - uy * vx < 0 ? -1 : 1;
    return sign * Math.acos(cos);
  };

  const ux = (x1p - cxp) / rx;
  const uy = (y1p - cyp) / ry;
  const vx = (-x1p - cxp) / rx;
  const vy = (-y1p - cyp) / ry;

  const theta1 = vecAngle(1, 0, ux, uy);
  let dTheta = vecAngle(ux, uy, vx, vy);
  if (sweep === 0 && dTheta > 0) dTheta -= Math.PI * 2;
  else if (sweep === 1 && dTheta < 0) dTheta += Math.PI * 2;

  const rMax = Math.max(rx, ry);
  const ratio = Math.min(1, tol / Math.max(rMax, 1e-9));
  const maxStep = ratio >= 1 ? Math.PI * 0.5 : Math.min(Math.PI * 0.5, 2 * Math.acos(1 - ratio));
  const steps = Math.max(1, Math.ceil(Math.abs(dTheta) / Math.max(maxStep, 1e-4)));

  for (let i = 1; i <= steps; i++) {
    if (i === steps) {
      emit(x2, y2);
      break;
    }
    const a = theta1 + (dTheta * i) / steps;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    const px = cosPhi * rx * ca - sinPhi * ry * sa + cx;
    const py = sinPhi * rx * ca + cosPhi * ry * sa + cy;
    emit(px, py);
  }
}

/**
 * Strictly parses and adaptively flattens SVG path data supporting all 20 absolute and relative
 * commands (`M/m L/l H/h V/v C/c S/s Q/q T/t A/a Z/z`) within explicit command and segment budgets.
 */
export function parseAndFlattenSvgPath(
  d: string,
  options: ParseSvgPathOptions = {},
): CompiledVectorPath {
  const source = options.source ?? "path.d";
  const chordError = options.chordError ?? DEFAULT_ICON_CHORD_ERROR;
  const maxCommands = options.maxCommands ?? DEFAULT_MAX_PATH_COMMANDS;
  const maxSegments = options.maxSegments ?? DEFAULT_MAX_PATH_SEGMENTS;
  const maxChars = options.maxChars ?? DEFAULT_MAX_PATH_CHARS;

  if (typeof d !== "string") {
    throw new VectorPathError("path data must be a string", { source, property: "d" });
  }
  if (!(chordError > 0 && Number.isFinite(chordError))) {
    throw new VectorPathError("chordError must be finite and > 0", {
      source,
      property: "chordError",
    });
  }
  if (d.length > maxChars) {
    throw new VectorPathError("path string exceeds character budget", {
      source,
      property: "d",
      limit: maxChars,
      actual: d.length,
    });
  }

  const cursor: Cursor = { d, source, index: 0 };
  const commands: VectorCommand[] = [];
  const locations: { command: string; charIndex: number }[] = [];
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  skipSeparators(cursor);
  while (cursor.index < d.length) {
    const start = cursor.index;
    const letter = d[cursor.index++]!;
    const relative = letter === letter.toLowerCase();
    let op = letter.toUpperCase();
    const error = { source, command: letter, charIndex: start };
    if (!"MLHVCSQTAZ".includes(op)) throw new VectorPathError("unsupported SVG command", error);
    if (!commands.length && op !== "M") throw new VectorPathError("expected initial moveto", error);
    const x = () => readNumber(cursor, letter) + (relative ? curX : 0);
    const y = () => readNumber(cursor, letter) + (relative ? curY : 0);
    let at = start;
    do {
      const location = { command: letter, charIndex: at };
      locations.push(location);
      if (locations.length > maxCommands)
        throw new VectorPathError("command count exceeds budget", {
          source,
          ...location,
          property: "commands",
          limit: maxCommands,
          actual: locations.length,
        });
      const prev = commands.at(-1);
      let command: VectorCommand;
      switch (op) {
        case "M":
          startX = x();
          startY = y();
          command = [0, startX, startY];
          op = "L";
          break;
        case "L":
          command = [1, x(), y()];
          break;
        case "H":
          command = [1, x(), curY];
          break;
        case "V":
          command = [1, curX, y()];
          break;
        case "C":
          command = [3, x(), y(), x(), y(), x(), y()];
          break;
        case "S": {
          const cx = prev?.[0] === 3 ? 2 * curX - prev[3] : curX;
          const cy = prev?.[0] === 3 ? 2 * curY - prev[4] : curY;
          command = [3, cx, cy, x(), y(), x(), y()];
          break;
        }
        case "Q":
          command = [2, x(), y(), x(), y()];
          break;
        case "T": {
          const cx = prev?.[0] === 2 ? 2 * curX - prev[1] : curX;
          const cy = prev?.[0] === 2 ? 2 * curY - prev[2] : curY;
          command = [2, cx, cy, x(), y()];
          break;
        }
        case "A":
          command = [
            4,
            readNumber(cursor, letter),
            readNumber(cursor, letter),
            readNumber(cursor, letter),
            readFlag(cursor, letter),
            readFlag(cursor, letter),
            x(),
            y(),
          ];
          break;
        default:
          command = [5];
          break;
      }
      if (command.some((value) => !Number.isFinite(Math.fround(value))))
        throw new VectorPathError("coordinate exceeds Float32 range", { source, ...location });
      commands.push(command);
      curX = command[0] === 5 ? startX : command[command.length - 2]!;
      curY = command[0] === 5 ? startY : command[command.length - 1]!;
      skipSeparators(cursor);
      at = cursor.index;
    } while (op !== "Z" && hasMoreParams(cursor));
  }

  return flattenVectorCommands(commands, { source, chordError, maxSegments }, locations);
}

export function flattenVectorCommands(
  commands: readonly VectorCommand[],
  options: ParseSvgPathOptions = {},
  locations?: readonly { command: string; charIndex: number }[],
): CompiledVectorPath {
  const {
    source = "Vector",
    chordError = DEFAULT_ICON_CHORD_ERROR,
    maxSegments = DEFAULT_MAX_PATH_SEGMENTS,
  } = options;
  let curX = 0,
    curY = 0,
    startX = 0,
    startY = 0;
  let index = 0;
  const subpaths: FlattenedSubpath[] = [];
  let currentPts: number[] | undefined;
  let currentClosed = false;

  let segmentCount = 0;

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includePoint = (x: number, y: number): void => {
    if (!Number.isFinite(Math.fround(x)) || !Number.isFinite(Math.fround(y)))
      throw new VectorPathError("coordinate exceeds Float32 range", {
        source,
        property: "d",
        command: locations?.[index]?.command,
        charIndex: locations?.[index]?.charIndex ?? index,
      });
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  const flushSubpath = (): void => {
    if (currentPts && currentPts.length >= 2) {
      subpaths.push({ points: new Float32Array(currentPts), closed: currentClosed });
    }
    currentPts = undefined;
    currentClosed = false;
  };

  const beginSubpath = (x: number, y: number): void => {
    flushSubpath();
    currentPts = [x, y];
    currentClosed = false;
    includePoint(x, y);
  };

  const emitVertex = (x: number, y: number, cmd: string, cmdChar: number): void => {
    if (!currentPts) {
      beginSubpath(curX, curY);
    }
    const pts = currentPts!;
    const lastX = pts[pts.length - 2]!;
    const lastY = pts[pts.length - 1]!;
    if (Math.hypot(x - lastX, y - lastY) <= 1e-7) return;
    segmentCount++;
    if (segmentCount > maxSegments) {
      throw new VectorPathError("flattened segment count exceeds budget", {
        source,
        command: cmd,
        charIndex: cmdChar,
        property: "segments",
        limit: maxSegments,
        actual: segmentCount,
      });
    }
    pts.push(x, y);
    includePoint(x, y);
  };

  for (const command of commands) {
    const cmd = locations?.[index]?.command ?? "MLQCAZ"[command[0]]!;
    const cmdCharIndex = locations?.[index]?.charIndex ?? index;
    const emit = (x: number, y: number) => emitVertex(x, y, cmd, cmdCharIndex);
    switch (command[0]) {
      case 0:
        startX = command[1];
        startY = command[2];
        beginSubpath(startX, startY);
        break;
      case 1:
        emit(command[1], command[2]);
        break;
      case 2:
        flattenQuadratic(
          curX,
          curY,
          command[1],
          command[2],
          command[3],
          command[4],
          chordError,
          0,
          emit,
        );
        break;
      case 3:
        flattenCubic(
          curX,
          curY,
          command[1],
          command[2],
          command[3],
          command[4],
          command[5],
          command[6],
          chordError,
          0,
          emit,
        );
        break;
      case 4:
        flattenArc(
          curX,
          curY,
          command[1],
          command[2],
          command[3],
          command[4],
          command[5],
          command[6],
          command[7],
          chordError,
          emit,
        );
        break;
      case 5:
        if (currentPts && currentPts.length >= 2) {
          if (Math.hypot(startX - curX, startY - curY) > 1e-7) {
            segmentCount++;
            if (segmentCount > maxSegments) {
              throw new VectorPathError("flattened segment count exceeds budget", {
                source,
                command: cmd,
                charIndex: cmdCharIndex,
                property: "segments",
                limit: maxSegments,
                actual: segmentCount,
              });
            }
          }
          currentClosed = true;
          flushSubpath();
        }
        curX = startX;
        curY = startY;
        index++;
        continue;
    }
    curX = command[command.length - 2]!;
    curY = command[command.length - 1]!;
    index++;
  }
  flushSubpath();

  return {
    subpaths,
    bounds: Number.isFinite(minX) ? [minX, minY, maxX, maxY] : undefined,
    commands,
    commandCount: commands.length,
    segmentCount,
  };
}

export interface IconPathOptions {
  /** Stroke width in 24×24 icon coordinates. Default 2.5. */
  readonly width?: number;
  /** Maximum chord error in 24×24 icon units. Default 0.125. */
  readonly chordError?: number;
  readonly source?: string;
  readonly maxCommands?: number;
  readonly maxSegments?: number;
}

/**
 * Fits an SVG path string with an arbitrary (possibly non-square) `viewBox` uniformly into
 * a 24×24 stroke `IconShape` with guaranteed chord error `<= 0.125` UI units.
 */
export function fitIconPath(d: string, viewBox: Rect, options: IconPathOptions = {}): IconShape {
  const source = options.source ?? "iconPath";
  if (
    !Number.isFinite(viewBox.x) ||
    !Number.isFinite(viewBox.y) ||
    !(viewBox.width > 0 && Number.isFinite(viewBox.width)) ||
    !(viewBox.height > 0 && Number.isFinite(viewBox.height))
  ) {
    throw new VectorPathError("viewBox must have finite x/y and positive width/height", {
      source,
      property: "viewBox",
    });
  }
  const strokeWidth = options.width ?? 2.5;
  if (!(strokeWidth > 0 && Number.isFinite(strokeWidth))) {
    throw new VectorPathError("icon stroke width must be finite and > 0", {
      source,
      property: "width",
    });
  }
  const chordError = options.chordError ?? DEFAULT_ICON_CHORD_ERROR;
  const maxSegments = options.maxSegments ?? DEFAULT_MAX_ICON_SEGMENTS;
  const scale = Math.min(24 / viewBox.width, 24 / viewBox.height);
  const tx = (24 - viewBox.width * scale) * 0.5 - viewBox.x * scale;
  const ty = (24 - viewBox.height * scale) * 0.5 - viewBox.y * scale;

  const compiled = parseAndFlattenSvgPath(d, {
    source,
    chordError: chordError / scale,
    maxCommands: options.maxCommands,
    maxSegments,
  });

  const strokes: number[][] = [];
  let totalSegs = 0;
  for (const sub of compiled.subpaths) {
    const pts = sub.points;
    if (pts.length < 4) continue;
    const fitted: number[] = [];
    for (let i = 0; i < pts.length; i += 2) {
      fitted.push(pts[i]! * scale + tx, pts[i + 1]! * scale + ty);
    }
    if (sub.closed) {
      const fx = fitted[0]!;
      const fy = fitted[1]!;
      const lx = fitted[fitted.length - 2]!;
      const ly = fitted[fitted.length - 1]!;
      if (Math.hypot(fx - lx, fy - ly) > 1e-6) {
        fitted.push(fx, fy);
      }
    }
    const segs = Math.max(0, Math.floor((fitted.length - 2) / 2));
    totalSegs += segs;
    if (totalSegs > maxSegments) {
      throw new VectorPathError("fitted icon segment count exceeds budget", {
        source,
        property: "segments",
        limit: maxSegments,
        actual: totalSegs,
      });
    }
    strokes.push(fitted);
  }
  return { strokes, width: strokeWidth };
}
