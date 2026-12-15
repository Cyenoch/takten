import { describe, expect, test } from "bun:test";
import { SmoothMesh, type MeshData } from "@takten/render";

import { LineCap, LineJoint, PrimitiveKind } from "./components";
import { lineMesh, type LineShape } from "./lineMesh";
import { polygonMesh, primitiveMesh } from "./polygonMesh";

const SIZE = 64;
const SAMPLES = 8;

/** Calls back with every triangle over a point in the pixel grid and the opacity it has there. */
function cover(
  mesh: MeshData,
  scale: number,
  per: number,
  hit: (pixel: number, alpha: number) => void,
) {
  const { positions, indices, colors, color } = mesh;
  const at = (v: number) => ({
    x: ((positions[2 * v] as number) * scale + SIZE / 2) * per,
    y: ((positions[2 * v + 1] as number) * scale + SIZE / 2) * per,
    alpha: ((colors?.[v] ?? color) & 0xff) / 0xff,
  });
  for (let i = 0; i < indices.length; i += 3) {
    const [a, b, c] = [0, 1, 2].map((k) => at(indices[i + k] as number)) as [
      ReturnType<typeof at>,
      ReturnType<typeof at>,
      ReturnType<typeof at>,
    ];
    const area = (b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y);
    if (Math.abs(area) < 1e-9) continue;
    const [left, right] = [Math.min(a.x, b.x, c.x), Math.max(a.x, b.x, c.x)];
    const [top, bottom] = [Math.min(a.y, b.y, c.y), Math.max(a.y, b.y, c.y)];
    for (let y = Math.max(0, Math.ceil(top - 0.5)); y + 0.5 <= bottom && y < SIZE * per; y++) {
      for (let x = Math.max(0, Math.ceil(left - 0.5)); x + 0.5 <= right && x < SIZE * per; x++) {
        const [px, py] = [x + 0.5, y + 0.5];
        const wa = ((b.x - px) * (c.y - py) - (c.x - px) * (b.y - py)) / area;
        const wb = ((c.x - px) * (a.y - py) - (a.x - px) * (c.y - py)) / area;
        const wc = 1 - wa - wb;
        if (wa < -1e-9 || wb < -1e-9 || wc < -1e-9) continue;
        hit(y * SIZE * per + x, wa * a.alpha + wb * b.alpha + wc * c.alpha);
      }
    }
  }
}

/** One sample in the middle of each pixel, as a GPU without MSAA takes it. */
function drawn(mesh: MeshData, scale: number): Float64Array {
  const out = new Float64Array(SIZE * SIZE);
  const smooth = new SmoothMesh(mesh);
  smooth.resize(scale, scale);
  cover(smooth.data, scale, 1, (i, alpha) => {
    out[i] = alpha + (out[i] as number) * (1 - alpha);
  });
  return out;
}

/** How much of each pixel the shape really covers. */
function exact(mesh: MeshData, scale: number): Float64Array {
  const fine = new Uint8Array((SIZE * SAMPLES) ** 2);
  cover(mesh, scale, SAMPLES, (i) => void (fine[i] = 1));
  const out = new Float64Array(SIZE * SIZE);
  fine.forEach((hit, i) => {
    const x = Math.floor((i % (SIZE * SAMPLES)) / SAMPLES);
    const y = Math.floor(i / (SIZE * SAMPLES) / SAMPLES);
    out[y * SIZE + x] = (out[y * SIZE + x] as number) + hit / SAMPLES ** 2;
  });
  return out;
}

const line = (points: number[], more: Partial<LineShape>): MeshData =>
  lineMesh({
    points,
    closed: false,
    width: 6,
    joint: LineJoint.Miter,
    beginCap: LineCap.Butt,
    endCap: LineCap.Butt,
    miterLimit: 4,
    roundPieces: 12,
    ...more,
  });
const ZIGZAG = [-22, 14.3, -8.2, -15, 7, 13, 21.4, -12];
/** Shorter pieces than the line is wide, so that they do not meet at the inside of their corners. */
const TIGHT = [-20, 10, 0, 10, 2, 5, 18, -12];

const SHAPES: Record<string, MeshData> = {
  "a turned square": polygonMesh({ points: [0, -20.3, 20.3, 0, 0, 20.3, -20.3, 0] }),
  "a concave polygon with a hole": polygonMesh({
    points: [-25, -20, 24, -17, 22, 21, 1.5, 5, -24, 22],
    holes: [[-8, -10, 8, -11, 2, 0]],
  }),
  "a circle with a stroke": primitiveMesh({
    kind: PrimitiveKind.Ellipse,
    width: 47,
    height: 35,
    radius: 0,
    fill: 0xffffffff,
    stroke: 0xff0000ff,
    strokeWidth: 4,
    pieces: 48,
  }),
  "a line with mitered corners": line(ZIGZAG, {}),
  "a round line": line(ZIGZAG, {
    joint: LineJoint.Round,
    beginCap: LineCap.Round,
    endCap: LineCap.Round,
  }),
  "a beveled, closed line": line(ZIGZAG.slice(0, 6), { joint: LineJoint.Bevel, closed: true }),
  "a tight round line": line(TIGHT, { joint: LineJoint.Round, width: 14 }),
  "a tight mitered line": line(TIGHT, { width: 14 }),
};

describe("smooth edges", () => {
  const cases = Object.entries(SHAPES).flatMap(([name, mesh]) =>
    [1, 0.5].map((scale) => ({ name, mesh, scale })),
  );
  for (const { name, mesh, scale } of cases) {
    test(`${name} at scale ${scale}: every pixel is about as opaque as it is covered`, () => {
      const [got, want] = [drawn(mesh, scale), exact(mesh, scale)];
      let worst = 0;
      let sum = 0;
      let rim = 0;
      got.forEach((alpha, i) => {
        const error = Math.abs(alpha - (want[i] as number));
        worst = Math.max(worst, error);
        sum += error;
        if (want[i] !== 0 && want[i] !== 1) rim++;
      });
      expect(worst).toBeLessThan(0.4);
      expect(sum / rim).toBeLessThan(0.05);
    });
  }
});
