import { expect, test } from "bun:test";
import { ShadowLayout } from "./shadowAtlas";

test("a compact cache reclaims exact-size tiles without relocating a live neighbour", () => {
  const cache = new ShadowLayout();
  cache.begin("high", 2048);
  const large = cache.claim(1024)!;
  const small = cache.claim(512)!;
  const rest = cache.allocate(1024, 2)!;
  expect(cache.claim(1024)).toBeUndefined();
  expect(cache.used).toBe(3 * 1024 ** 2 + 512 ** 2);
  cache.release(large);
  expect(cache.claim(1024)).toEqual(large);
  cache.release(large);
  cache.release(small);
  for (const tile of rest) cache.release(tile);
  expect(cache.used).toBe(0);
  expect(cache.claim(2048)).toMatchObject({ x: 0, y: 0, size: 2048 });
  expect(cache.claim(128)).toBeUndefined();
});

test("four cascades and four spots share disjoint guarded quadrants", () => {
  const layout = new ShadowLayout();
  layout.begin("high", 8192);
  const cascades = layout.allocate(1024, 4)!;
  const spots = Array.from({ length: 4 }, () => layout.allocate(1024, 1)![0]!);
  const tiles = [...cascades, ...spots];
  expect(layout.side).toBe(4096);
  expect(layout.used).toBe(8 * 1024 * 1024);
  for (const [index, tile] of tiles.entries()) {
    expect(tile.size).toBe(1024);
    expect(tile.guard).toBe(8);
    expect(tile.bounds.toArray().map((v) => v * 4096)).toEqual([
      tile.x + 8.5,
      tile.y + 8.5,
      tile.x + 1015.5,
      tile.y + 1015.5,
    ]);
    expect(tile.x + 1024).toBeLessThanOrEqual(4096);
    expect(tile.y + 1024).toBeLessThanOrEqual(4096);
    for (const other of tiles.slice(0, index))
      expect(
        Math.max(Math.abs(other.x - tile.x), Math.abs(other.y - tile.y)),
      ).toBeGreaterThanOrEqual(1024);
  }
});

test("an oversized point allocation steps down all six faces together without losing space", () => {
  const layout = new ShadowLayout();
  function pack() {
    layout.begin("high", 1536);
    expect(layout.side).toBe(1024);
    const sun = layout.allocate(512, 3)!;
    expect(sun).toHaveLength(3);
    const point = layout.allocate(512, 6)!;
    expect(point.map((t) => t.size)).toEqual([128, 128, 128, 128, 128, 128]);
    const spot = layout.allocate(512, 1)!;
    expect(spot[0]!.size).toBe(256);
    expect(layout.allocate(128, 7)).toBeUndefined();
    const fill = layout.allocate(128, 6)!;
    expect(layout.used).toBe(1024 * 1024);
    expect(layout.allocate(128, 1)).toBeUndefined();
    return [...sun, ...point, ...spot, ...fill].map(({ x, y, size }) => [x, y, size]);
  }
  const first = pack();
  expect(pack()).toEqual(first);
  const cells = new Set<string>();
  for (const [x, y, size] of first)
    for (let i = 0; i < size!; i += 128)
      for (let j = 0; j < size!; j += 128) cells.add([x! + i, y! + j].join("/"));
  expect(cells.size).toBe(64);
});
