/** A small painter: shapes are distance functions, so every edge is smooth. Writes PNG files. */
import { deflateSync } from "node:zlib";

/** Distance to the edge in pixels, negative inside. */
export type Shape = (x: number, y: number) => number;
export type Colour = number | ((x: number, y: number) => number);

export const circle =
  (cx: number, cy: number, r: number): Shape =>
  (x, y) =>
    Math.hypot(x - cx, y - cy) - r;

/** Good enough near the edge, which is all that is drawn. */
export const ellipse =
  (cx: number, cy: number, rx: number, ry: number): Shape =>
  (x, y) => {
    const u = (x - cx) / rx;
    const v = (y - cy) / ry;
    const k = Math.hypot(u, v);
    return k === 0 ? -Math.min(rx, ry) : ((k - 1) * k) / Math.hypot(u / rx, v / ry);
  };

export const rect =
  (cx: number, cy: number, width: number, height: number, r = 0): Shape =>
  (x, y) => {
    const dx = Math.abs(x - cx) - width / 2 + r;
    const dy = Math.abs(y - cy) - height / 2 + r;
    return Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - r;
  };

/** A line whose radius goes from `ra` to `rb`. */
export const limb =
  (ax: number, ay: number, bx: number, by: number, ra: number, rb = ra): Shape =>
  (x, y) => {
    const dx = bx - ax;
    const dy = by - ay;
    const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
    return Math.hypot(x - ax - dx * t, y - ay - dy * t) - (ra + (rb - ra) * t);
  };

export const polygon =
  (...points: readonly (readonly [number, number])[]): Shape =>
  (x, y) => {
    let best = Infinity;
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [ax, ay] = points[j]!;
      const [bx, by] = points[i]!;
      const dx = bx - ax;
      const dy = by - ay;
      const t = Math.min(1, Math.max(0, ((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy)));
      best = Math.min(best, Math.hypot(x - ax - dx * t, y - ay - dy * t));
      if (ay > y !== by > y && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) inside = !inside;
    }
    return inside ? -best : best;
  };

export const round =
  (shape: Shape, r: number): Shape =>
  (x, y) =>
    shape(x, y) - r;
export const union =
  (...shapes: readonly Shape[]): Shape =>
  (x, y) =>
    Math.min(...shapes.map((s) => s(x, y)));
export const both =
  (a: Shape, b: Shape): Shape =>
  (x, y) =>
    Math.max(a(x, y), b(x, y));
export const without =
  (a: Shape, b: Shape): Shape =>
  (x, y) =>
    Math.max(a(x, y), -b(x, y));
/** A union that flows together over `k` pixels. */
export const blend =
  (a: Shape, b: Shape, k: number): Shape =>
  (x, y) => {
    const p = a(x, y);
    const q = b(x, y);
    const h = Math.max(k - Math.abs(p - q), 0) / k;
    return Math.min(p, q) - (h * h * k) / 4;
  };

export function mix(a: number, b: number, t: number): number {
  const k = Math.min(1, Math.max(0, t));
  const channel = (shift: number) => {
    const from = (a >> shift) & 255;
    return Math.round(from + (((b >> shift) & 255) - from) * k) << shift;
  };
  return channel(16) | channel(8) | channel(0);
}

export class Canvas {
  /** Premultiplied, 0 to 1. */
  private readonly data: Float32Array;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.data = new Float32Array(width * height * 4);
  }

  /** `alpha` per pixel; `clip` is x, y, width, height. */
  private blit(
    alpha: (x: number, y: number) => number,
    colour: Colour,
    [left, top, w, h]: readonly [number, number, number, number],
  ): void {
    for (let py = Math.max(0, top); py < Math.min(this.height, top + h); py++) {
      for (let px = Math.max(0, left); px < Math.min(this.width, left + w); px++) {
        const x = px + 0.5 - left;
        const y = py + 0.5 - top;
        const a = alpha(x, y);
        if (a <= 0) continue;
        const c = typeof colour === "number" ? colour : colour(x, y);
        const i = (py * this.width + px) * 4;
        const keep = 1 - a;
        this.data[i] = this.data[i]! * keep + (((c >> 16) & 255) / 255) * a;
        this.data[i + 1] = this.data[i + 1]! * keep + (((c >> 8) & 255) / 255) * a;
        this.data[i + 2] = this.data[i + 2]! * keep + ((c & 255) / 255) * a;
        this.data[i + 3] = this.data[i + 3]! * keep + a;
      }
    }
  }

  /** A part of the canvas with its own origin; nothing is drawn outside of it. */
  area(left: number, top: number, width: number, height: number): Area {
    const clip = [left, top, width, height] as const;
    return {
      width,
      height,
      fill: (shape, colour, alpha = 1) =>
        this.blit((x, y) => Math.min(1, Math.max(0, 0.5 - shape(x, y))) * alpha, colour, clip),
      soft: (alpha, colour) => this.blit(alpha, colour, clip),
    };
  }

  async save(file: URL): Promise<void> {
    const raw = new Uint8Array((this.width * 4 + 1) * this.height);
    for (let y = 0; y < this.height; y++) {
      for (let x = 0; x < this.width; x++) {
        const from = (y * this.width + x) * 4;
        const to = y * (this.width * 4 + 1) + 1 + x * 4;
        const a = this.data[from + 3]!;
        for (let c = 0; c < 3; c++)
          raw[to + c] = a > 0 ? Math.round((this.data[from + c]! / a) * 255) : 0;
        raw[to + 3] = Math.round(a * 255);
      }
    }
    const header = new DataView(new ArrayBuffer(13));
    header.setUint32(0, this.width);
    header.setUint32(4, this.height);
    header.setUint8(8, 8); // bits per channel
    header.setUint8(9, 6); // RGBA
    await Bun.write(
      file,
      new Blob([
        new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
        chunk("IHDR", new Uint8Array(header.buffer)),
        chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
        chunk("IEND", new Uint8Array(0)),
      ]),
    );
  }
}

export interface Area {
  readonly width: number;
  readonly height: number;
  fill(shape: Shape, colour: Colour, alpha?: number): void;
  soft(alpha: (x: number, y: number) => number, colour: Colour): void;
}

function chunk(type: string, data: Uint8Array): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, Bun.hash.crc32(out.subarray(4, 8 + data.length)));
  return out;
}
