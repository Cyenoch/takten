import { expect, test } from "bun:test";
import { heightfieldMesh } from "./index";

test("the terrain tangent follows increasing X and its signed bitangent follows +Z", () => {
  const mesh = heightfieldMesh({ width: 2, depth: 4, columns: 1, rows: 1, heights: [0, 2, 2, 4] });
  expect(mesh.indices).toEqual([0, 1, 2, 1, 3, 2]);
  for (let i = 0; i < 4; i++) {
    const [nx, ny] = mesh.normals.subarray(3 * i, 3 * i + 2);
    const [x, y, z, sign] = mesh.tangents.subarray(4 * i, 4 * i + 4);
    expect(x).toBeCloseTo(Math.SQRT1_2);
    expect(y).toBeCloseTo(Math.SQRT1_2);
    expect(z).toBe(0);
    expect(x! * nx! + y! * ny!).toBeCloseTo(0);
    expect(sign! * (nx! * y! - ny! * x!)).toBeGreaterThan(0);
  }
});

test("the final morph lies on the coarser triangles, including partial tiles and stitched fans", () => {
  const field = {
    width: 64,
    depth: 40,
    columns: 32,
    rows: 40,
    heights: Array.from({ length: 33 * 41 }, (_, i) => ((i * 17) % 31) + (i % 7) ** 2),
  };
  const exact = heightfieldMesh(field, 2, 3, 31, 35, 2);
  let level = heightfieldMesh(field, 2, 3, 31, 35, 2, true);
  expect(level.positions).toEqual(exact.positions);
  expect(level.indices).toEqual(exact.indices);
  expect(level.morph).toBeDefined();
  while (level.morph) {
    const { positionDeltas, normalDeltas, next } = level.morph;
    const positions = level.positions.map((p, i) => p + positionDeltas[i]!);
    expect(next.indices.length).toBeLessThan(level.indices.length);
    const point = (i: number) =>
      [positions[3 * i]!, positions[3 * i + 1]!, positions[3 * i + 2]!] as const;
    for (let i = 0; i < positions.length / 3; i++) {
      const [x, y, z] = point(i);
      if (x === -28 || x === 30 || z === -17 || z === 15) {
        expect(y).toBe(level.positions[3 * i + 1]!);
        expect(normalDeltas.slice(3 * i, 3 * i + 3)).toEqual(new Float32Array(3));
      }
    }
    // A height query inside each finer triangle catches incompatible diagonals
    // even if every shared vertex agrees with the coarser tile.
    const p = next.positions;
    for (let i = 0; i < level.indices.length; i += 3) {
      const a = point(level.indices[i]!),
        b = point(level.indices[i + 1]!),
        c = point(level.indices[i + 2]!);
      const x = (a[0] + b[0] + c[0]) / 3,
        z = (a[2] + b[2] + c[2]) / 3;
      let height: number | undefined;
      for (let j = 0; j < next.indices.length; j += 3) {
        const u = 3 * next.indices[j]!,
          v = 3 * next.indices[j + 1]!,
          w = 3 * next.indices[j + 2]!;
        const dx = p[v]! - p[u]!,
          dz = p[v + 2]! - p[u + 2]!;
        const ex = p[w]! - p[u]!,
          ez = p[w + 2]! - p[u + 2]!;
        const area = dx * ez - dz * ex;
        const t = ((x - p[u]!) * ez - (z - p[u + 2]!) * ex) / area;
        const s = ((z - p[u + 2]!) * dx - (x - p[u]!) * dz) / area;
        if (t >= -1e-7 && s >= -1e-7 && s + t <= 1 + 1e-7) {
          height = (1 - s - t) * p[u + 1]! + t * p[v + 1]! + s * p[w + 1]!;
          break;
        }
      }
      expect(height).toBeCloseTo((a[1] + b[1] + c[1]) / 3, 4);
    }
    level = next;
  }
});
