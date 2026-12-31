import { expect, test } from "bun:test";
import { meshVoxel } from "./index";
import type { VoxelGrid } from "../index";

function sample(size: [number, number, number], cells: Uint8Array): VoxelGrid {
  const owners = Uint16Array.from(cells, (c) => Number(c !== 0));
  return {
    doc: {
      version: 1,
      size,
      cellSize: 1,
      pivot: [0, 0, 0],
      palette: { red: "#ff0000", blue: "#0000ff" },
      parts: { body: { ops: [] } },
      order: ["body"],
      delivery: { mode: "exact" },
    },
    cells,
    owners,
    writers: owners,
    swatches: ["red", "blue"],
    operations: [{ part: "body", id: "fill" }],
  };
}

test("distant corners in a wide lattice do not subdivide each other's edges", () => {
  const width = 256;
  const cells = new Uint8Array(width * 3 * 2);
  for (let y = 0; y < 3; y++) cells[129 + width * y] = 1;
  cells[width * (1 + 3)] = 1;
  const mesh = meshVoxel(sample([width, 3, 2], cells));
  expect(mesh.indices.length).toBe(24 * 3);
});

test("a checker-painted solid spans edit regions with six rectangles and one shared chart", () => {
  const grid = sample(
    [32, 32, 32],
    Uint8Array.from({ length: 32768 }, (_, i) => 1 + ((i ^ (i >> 5) ^ (i >> 10)) & 1)),
  );
  const mesh = meshVoxel(grid);
  expect(mesh.indices.length).toBe(36);
  expect(mesh.patches.length).toBe(6);
  expect(mesh.charts.length).toBe(1);
  expect(mesh.faces).toBe(6144);
  expect(mesh.owners).toEqual([{ part: "body", faces: 6144, rectangles: 6 }]);
});

function checkSurface(grid: VoxelGrid, transposed: boolean) {
  const mesh = meshVoxel(grid, { transposed });
  const { size } = grid.doc;
  const point = (vertex: number) => Array.from(mesh.positions.subarray(3 * vertex, 3 * vertex + 3));
  const expected = new Set<string>();
  for (const [index, solid] of grid.cells.entries()) {
    if (!solid) continue;
    const p = [
      index % size[0],
      Math.floor(index / size[0]) % size[1],
      Math.floor(index / size[0] / size[1]),
    ];
    for (let axis = 0; axis < 3; axis++) {
      for (const sign of [-1, 1]) {
        const q = p.slice();
        q[axis] = q[axis]! + sign;
        if (
          q[axis]! < 0 ||
          q[axis]! >= size[axis]! ||
          !grid.cells[q[0]! + size[0] * (q[1]! + size[1] * q[2]!)]
        )
          expected.add([axis, sign, ...p].join());
      }
    }
  }
  const edges = new Map<string, number>();
  const seen = new Set<string>();
  let twiceArea = 0;
  for (let k = 0; k < mesh.indices.length; k += 3) {
    const first = mesh.indices[k]!;
    const normal = mesh.normals.subarray(3 * first, 3 * first + 3);
    const axis = normal.findIndex((n) => n !== 0),
      sign = normal[axis]!;
    const u = (axis + 1) % 3,
      v = (axis + 2) % 3;
    const points = [point(first), point(mesh.indices[k + 1]!), point(mesh.indices[k + 2]!)];
    const [a, b, c] = points as [number[], number[], number[]];
    const cross = (p: number[], q: number[], r: number[]) =>
      sign * ((q[u]! - p[u]!) * (r[v]! - p[v]!) - (q[v]! - p[v]!) * (r[u]! - p[u]!));
    expect(cross(a, b, c)).toBeGreaterThan(0);
    twiceArea += cross(a, b, c);
    for (const [j, p] of points.entries()) {
      const q = points[(j + 1) % 3]!;
      expect(p[axis]).toBe(a[axis]!);
      const forward = p.join() < q.join();
      const key = forward ? [...p, ...q].join() : [...q, ...p].join();
      edges.set(key, (edges.get(key) ?? 0) + (forward ? 1 : -1));
    }
    for (let i = 0; i < size[u]!; i++)
      for (let j = 0; j < size[v]!; j++) {
        const probe = a.slice();
        probe[u] = i + 0.5;
        probe[v] = j + 0.5;
        if (points.some((p, l) => cross(p, points[(l + 1) % 3]!, probe) < 0)) continue;
        probe[u] = i;
        probe[v] = j;
        probe[axis] = a[axis]! - Number(sign > 0);
        seen.add([axis, sign, ...probe].join());
      }
  }
  expect(twiceArea).toBe(expected.size * 2);
  expect(seen).toEqual(expected);
  expect([...edges.values()].every((balance) => balance === 0)).toBeTrue();
}

test("both sweeps cover every signed face, retain T junctions and close all edges on every 2³ occupancy", () => {
  for (let mask = 0; mask < 256; mask++) {
    const grid = sample(
      [2, 2, 2],
      Uint8Array.from({ length: 8 }, (_, i) => (mask >> i) & 1),
    );
    checkSurface(grid, false);
    checkSurface(grid, true);
  }
  const t = sample(
    [7, 3, 2],
    Uint8Array.from({ length: 42 }, (_, i) => Number(i < 21 || i % 7 === 3)),
  );
  checkSurface(t, false);
  checkSurface(t, true);
});

test("sealed cavity walls, an open passage and a partial preview crossing a region border", () => {
  const shell = sample(
    [5, 5, 5],
    Uint8Array.from({ length: 125 }, (_, i) =>
      Number(i % 5 === 0 || i % 5 === 4 || i % 25 < 5 || i % 25 >= 20 || i < 25 || i >= 100),
    ),
  );
  expect(meshVoxel(shell)).toMatchObject({ triangles: 24, faces: 204 });
  shell.cells[12] = 0;
  checkSurface(shell, false);
  const bars = sample([32, 1, 1], new Uint8Array(32).fill(1));
  expect(meshVoxel(bars, { region: { min: [0, 0, 0], max: [16, 1, 1] } }).faces).toBe(65);
});

test("a corner touch is a non-manifold vertex, but touching different moving partitions are closed separately", () => {
  const pair = sample([2, 2, 2], new Uint8Array([1, 0, 0, 0, 0, 0, 0, 1]));
  expect(meshVoxel(pair).nonManifoldVertices).toBe(1);
  const split = { ...pair, operations: [...pair.operations, { part: "other", id: "add" }] };
  split.owners[7] = 2;
  expect(meshVoxel(split, { partitions: new Map([["other", 1]]) }).nonManifoldVertices).toBe(0);
});

test("corner shading follows all eight neighbors and the brighter diagonal across both windings", () => {
  for (const sign of [-1, 1])
    for (const transposed of [false, true]) {
      for (let mask = 0; mask < 256; mask++) {
        const cells = new Uint8Array(18);
        const base = sign === 1 ? 0 : 9;
        cells[base + 4] = 1;
        for (const [bit, slot] of [0, 1, 2, 3, 5, 6, 7, 8].entries())
          cells[9 - base + slot] = (mask >> bit) & 1;
        const grid = sample([3, 3, 2], cells);
        const lit = {
          ...grid,
          doc: {
            ...grid.doc,
            delivery: { ...grid.doc.delivery, ambientOcclusion: { enabled: true } },
          },
        };
        const mesh = meshVoxel(lit, { transposed });
        const patch = mesh.patches.find((r) => r.axis === 2 && r.plane === 1 && r.sign === sign)!;
        const values = [];
        for (let i = patch.firstVertex; i < patch.firstVertex + 4; i++) {
          const right = mesh.positions[i * 3] === 2;
          const up = mesh.positions[i * 3 + 1] === 2;
          const horizontal = right ? 16 : 8;
          const vertical = up ? 64 : 2;
          const corner = up ? (right ? 128 : 32) : right ? 4 : 1;
          const sides = Number(!!(horizontal & mask)) + Number(!!(vertical & mask));
          const level = sides === 2 ? 0 : 3 - sides - Number(!!(mask & corner));
          const value = 85 * level;
          expect(Array.from(mesh.colors!.subarray(i * 4, i * 4 + 4))).toEqual([
            value,
            value,
            value,
            255,
          ]);
          values.push(value);
        }
        const triangles = mesh.indices.subarray(patch.firstIndex, patch.firstIndex + 6);
        const diagonal = Array.from(triangles.subarray(0, 3)).filter((v) =>
          triangles.subarray(3).includes(v),
        );
        const sum = diagonal.reduce((n, v) => n + mesh.colors![v * 4]!, 0);
        expect(sum).toBe(Math.max(values[0]! + values[2]!, values[1]! + values[3]!));
      }
    }
});

test("corner occlusion keeps flat faces merged, splits crevices and respects moving parts", () => {
  const floor = sample(
    [8, 3, 2],
    Uint8Array.from({ length: 48 }, (_, i) => Number(i < 24)),
  );
  expect(meshVoxel(floor).colors).toBeUndefined();
  const delivery = { mode: "exact", ambientOcclusion: { enabled: true, strength: 0.6 } } as const;
  const lit = { ...floor, doc: { ...floor.doc, delivery } };
  expect(meshVoxel(lit).triangles).toBe(12);
  lit.cells[25] = lit.owners[25] = 1;
  lit.cells[32] = lit.owners[32] = 1;
  checkSurface(lit, false);
  checkSurface(lit, true);
  const mesh = meshVoxel(lit);
  expect(
    mesh.patches.filter((r) => r.axis === 2 && r.sign === 1 && r.plane === 1).length,
  ).toBeGreaterThan(1);
  expect(Math.min(...mesh.colors!)).toBe(102);
  const split = { ...lit, operations: [...lit.operations, { part: "other", id: "add" }] };
  split.owners[25] = split.owners[32] = 2;
  const parts = meshVoxel(split, { partitions: new Map([["other", 1]]) });
  const end = parts.patches.find((r) => r.partition === 1)!.firstVertex;
  expect(parts.colors!.subarray(0, end * 4).every((v) => v === 255)).toBeTrue();
});

test("the index type reserves the restart sentinel and an alternating 128³ surface fails before encoding", () => {
  function boundary(cubes: number, rows: string[]) {
    const cells = new Uint8Array(128 * 128);
    for (let i = 0; i < cubes; i++) cells[(i % 64) * 2 + Math.floor(i / 64) * 256] = 1;
    for (const [y, row] of rows.entries())
      for (const [x, cell] of [...row].entries()) cells[(100 + y) * 128 + x] = Number(cell);
    return meshVoxel(sample([128, 128, 1], cells));
  }
  const small = boundary(2727, ["1010", "1111"]);
  expect(small.vertices).toBe(65532);
  expect(small.indices).toBeInstanceOf(Uint16Array);
  const large = boundary(2728, ["111", "101"]);
  expect(large.vertices).toBe(65536);
  expect(large.indices).toBeInstanceOf(Uint32Array);
  expect(large.indices.includes(65535)).toBeTrue();
  const checker = sample(
    [128, 128, 128],
    Uint8Array.from({ length: 128 ** 3 }, (_, i) => (i ^ (i >> 7) ^ (i >> 14)) & 1),
  );
  expect(() => meshVoxel(checker)).toThrow(/surface rectangles.*65537.*65536/);
});
