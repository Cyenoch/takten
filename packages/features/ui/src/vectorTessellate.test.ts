import { expect, test } from "bun:test";

import {
  meshChunksGeometryBytes,
  parseAndFlattenSvgPath,
  tessellateFilledPath,
  VectorPathError,
} from "./index";

test("a many-sided fill shares the vertices along its two straight sides", () => {
  const points = new Float32Array(1024 * 2);
  // Two vertical sides subdivided into 511 bands, with exactly 1,024 distinct corners.
  for (let i = 0; i < 512; i++) {
    points[2 * i + 1] = i;
    points[2 * (1023 - i)] = 10;
    points[2 * (1023 - i) + 1] = i;
  }
  const chunks = tessellateFilledPath([{ points, closed: true }]);
  // A shared position, UV and color cost 20 bytes per vertex, and a band uses six Uint32 indices.
  expect(meshChunksGeometryBytes(chunks)).toBeLessThanOrEqual(1024 * 20 + 511 * 6 * 4);
  expect(area(chunks)).toBe(5110);
});

test("crossings between long edges survive intervening contours and mid-row chunk splits", () => {
  // The first two diagonals start at y=0 and y=2. They meet at (6, 6), with 22 + 16 + 36 units of ink.
  const bow = "M0 0L12 12H0L10 2H12V0Z";
  const strips = Array.from({ length: 16 }, (_, i) => "M" + (20 + 3 * i) + " 1h2v2h-2Z");
  const ring = "M80 0h10v10h-10Z M82 2h6v6h-6Z";
  const { subpaths } = parseAndFlattenSvgPath([bow, ...strips, ring].join(" "));
  for (const rule of ["evenodd", "nonzero"] as const) {
    for (const size of [3, 4, 12, 128]) {
      const chunks = tessellateFilledPath(subpaths, rule, { maxChunkVertices: size });
      expect(area(chunks)).toBe(74 + 16 * 4 + (rule === "evenodd" ? 64 : 100));
      expect(chunks.every((m) => m.positions.length <= size * 2)).toBe(true);
    }
  }
});

test("nested contours report the source and first span beyond the fill limit", () => {
  // The 259 bands of 130 nested squares have 1, 3, ..., 259, ..., 3, 1 nonzero spans.
  const paths = Array.from({ length: 130 }, (_, i) => {
    const end = 260 - i;
    return { points: new Float32Array([i, i, end, i, end, end, i, end]), closed: true };
  });
  try {
    tessellateFilledPath(paths, "nonzero", { source: "nested.svg" });
    expect.unreachable("the fill exceeds the span limit");
  } catch (err) {
    expect(err).toBeInstanceOf(VectorPathError);
    expect(err).toMatchObject({
      source: "nested.svg",
      property: "spans",
      actual: 16385,
      limit: 16384,
    });
  }
});

test("parallel contours with a single shared vertex preserve open fill coverage", () => {
  const { subpaths } = parseAndFlattenSvgPath("M0 0H4V4H0 M4 4H8V8H4 M0 0H4V4H0");
  for (const rule of ["evenodd", "nonzero"] as const) {
    const chunks = tessellateFilledPath(subpaths, rule, { maxChunkIndices: 6 });
    expect(area(chunks)).toBe(rule === "evenodd" ? 16 : 32);
    expect(chunks.every((chunk) => chunk.indices.length <= 6)).toBe(true);
  }
});

function area(chunks: ReturnType<typeof tessellateFilledPath>): number {
  let sum = 0;
  for (const { positions, indices } of chunks) {
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i]! * 2;
      const b = indices[i + 1]! * 2;
      const c = indices[i + 2]! * 2;
      sum += Math.abs(
        (positions[b]! - positions[a]!) * (positions[c + 1]! - positions[a + 1]!) -
          (positions[c]! - positions[a]!) * (positions[b + 1]! - positions[a + 1]!),
      );
    }
  }
  return sum * 0.5;
}
