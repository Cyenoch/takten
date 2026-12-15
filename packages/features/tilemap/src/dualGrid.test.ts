import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { Physics2D, physics2dPlugin } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { transformPlugin } from "@takten/transform";

import {
  createDualGrid,
  defineDualGridTilemap,
  dualGridMaskTiles,
  EMPTY,
  linkDualGrid,
  packCell,
  spawnDualGridTilemap,
  spawnPresentationDualGrid,
  TileLayer,
  tilemapPhysics2dPlugin,
  tilemapPlugin,
  Tilemaps,
  unlinkDualGrid,
  writeTilemap,
  type DualGridMaskTiles,
  type TileSetDef,
} from "./index";

const makeMaskTiles = (source = 1): DualGridMaskTiles =>
  [
    packCell({ source, column: 0, row: 0 }),
    packCell({ source, column: 1, row: 0 }),
    packCell({ source, column: 2, row: 0 }),
    packCell({ source, column: 3, row: 0 }),
    packCell({ source, column: 0, row: 1 }),
    packCell({ source, column: 1, row: 1 }),
    packCell({ source, column: 2, row: 1 }),
    packCell({ source, column: 3, row: 1 }),
    packCell({ source, column: 0, row: 2 }),
    packCell({ source, column: 1, row: 2 }),
    packCell({ source, column: 2, row: 2 }),
    packCell({ source, column: 3, row: 2 }),
    packCell({ source, column: 0, row: 3 }),
    packCell({ source, column: 1, row: 3 }),
    packCell({ source, column: 2, row: 3 }),
    packCell({ source, column: 3, row: 3 }),
  ] as const;

test("a decorative dual grid has its own cells and leaves the simulation hash unchanged", () => {
  const app = buildTestApp(
    createApp({ rollback: true, presentationEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(tilemapPlugin()),
  );
  const tilemaps = app.get(Tilemaps);
  const tileset = tilemaps.defineTileSet({
    grid: { shape: "square", width: 16, height: 16 },
    sources: { 1: { columns: 4, rows: 4 } },
  });
  const maskTiles = makeMaskTiles();
  const simulation = app.world.spawn();
  const hash = app.world.stateHash();
  const entity = spawnPresentationDualGrid(app, {
    width: 1,
    height: 1,
    tileset,
    maskTiles,
    initial: [1],
  });
  expect(entity).toBe(simulation);
  expect(tilemaps.tryPresentationLayer(entity)?.get(0, 0)).toBe(maskTiles[1]!);
  expect(app.presentation.getField(entity, TileLayer, "collision")).toBe(false);
  expect(app.presentation.getField(entity, TileLayer, "occlusion")).toBe(false);
  tilemaps.replaceTileSet(tileset, {
    grid: { shape: "square", width: 24, height: 24 },
    sources: { 1: { columns: 4, rows: 4 } },
  });
  expect(tilemaps.tryPresentationLayer(entity)?.tileset.grid.width).toBe(24);
  expect(tilemaps.tryPresentationLayer(entity)?.source.offsetX).toBe(-12);
  expect(app.world.stateHash()).toBe(hash);
  app.presentation.destroyImmediate(entity);
  expect(tilemaps.tryPresentationLayer(entity)).toBeUndefined();
  expect(tilemaps.editCount).toBe(0);
  expect(app.world.stateHash()).toBe(hash);
});

describe("DualGrid", () => {
  test("computes visual dimensions, half-tile offset, and all 16 corner bitmasks (0..15)", () => {
    const maskTiles = makeMaskTiles();
    // 2x2 logical block around visual cell (1, 1):
    // TL=(0,0) weight 8, TR=(1,0) weight 4, BL=(0,1) weight 2, BR=(1,1) weight 1
    for (let expected = 0; expected < 16; expected++) {
      const tl = (expected >> 3) & 1;
      const tr = (expected >> 2) & 1;
      const bl = (expected >> 1) & 1;
      const br = expected & 1;
      const grid = createDualGrid({
        width: 2,
        height: 2,
        tileWidth: 16,
        tileHeight: 24,
        boundary: "empty",
        maskTiles,
        initial: [tl, tr, bl, br],
      });

      expect(grid.visualWidth).toBe(3);
      expect(grid.visualHeight).toBe(3);
      expect(grid.offsetX).toBe(-8);
      expect(grid.offsetY).toBe(-12);
      expect(grid.maskAt(1, 1)).toBe(expected);
      expect(grid.visualAt(1, 1)).toBe(maskTiles[expected]!);
    }
  });

  test("supports custom isFilled predicate on logical values", () => {
    const maskTiles = makeMaskTiles();
    const grid = createDualGrid({
      width: 2,
      height: 2,
      tileWidth: 16,
      tileHeight: 16,
      maskTiles,
      isFilled: (value) => value >= 2,
      initial: [1, 2, 0, 3],
    });

    // At (1, 1): TL=1(false), TR=2(true->4), BL=0(false), BR=3(true->1) => 5
    expect(grid.isFilledAt(0, 0)).toBe(false);
    expect(grid.isFilledAt(1, 0)).toBe(true);
    expect(grid.isFilledAt(0, 1)).toBe(false);
    expect(grid.isFilledAt(1, 1)).toBe(true);
    expect(grid.maskAt(1, 1)).toBe(5);
    expect(grid.visualAt(1, 1)).toBe(maskTiles[5]!);
  });

  test("applies boundary policies (empty, filled, clamp) on perimeter cells (0, 0) and (W, H)", () => {
    const maskTiles = makeMaskTiles();
    // 3x2 logical grid:
    // row 0: [1, 0, 0]
    // row 1: [0, 0, 1]
    const initial = [1, 0, 0, 0, 0, 1];

    const emptyGrid = createDualGrid({
      width: 3,
      height: 2,
      tileWidth: 16,
      tileHeight: 16,
      boundary: "empty",
      maskTiles,
      initial,
    });
    // (0,0): TL,TR,BL OOB->0, BR=(0,0)=1 => mask 1
    expect(emptyGrid.maskAt(0, 0)).toBe(1);
    // (3,2): TL=(2,1)=1, TR,BL,BR OOB->0 => mask 8
    expect(emptyGrid.maskAt(3, 2)).toBe(8);
    // (3,0): BL=(2,0)=0, others OOB->0 => mask 0
    expect(emptyGrid.maskAt(3, 0)).toBe(0);
    // (0,2): TR=(0,1)=0, others OOB->0 => mask 0
    expect(emptyGrid.maskAt(0, 2)).toBe(0);

    const filledGrid = createDualGrid({
      width: 3,
      height: 2,
      tileWidth: 16,
      tileHeight: 16,
      boundary: "filled",
      maskTiles,
      initial,
    });
    // (0,0): TL,TR,BL OOB->1 (8+4+2=14), BR=(0,0)=1 => mask 15
    expect(filledGrid.maskAt(0, 0)).toBe(15);
    // (3,0): TL,TR,BR OOB->1 (8+4+1=13), BL=(2,0)=0 => mask 13
    expect(filledGrid.maskAt(3, 0)).toBe(13);
    // (0,2): TL,BL,BR OOB->1 (8+2+1=11), TR=(0,1)=0 => mask 11
    expect(filledGrid.maskAt(0, 2)).toBe(11);
    // (3,2): TL=(2,1)=1, TR,BL,BR OOB->1 => mask 15
    expect(filledGrid.maskAt(3, 2)).toBe(15);

    // Arena with open rim: (0,0)=0, (2,1)=0 under "filled"
    const openRim = createDualGrid({
      width: 3,
      height: 2,
      tileWidth: 16,
      tileHeight: 16,
      boundary: "filled",
      maskTiles,
      initial: [0, 0, 0, 0, 0, 0],
    });
    expect(openRim.maskAt(0, 0)).toBe(14);
    expect(openRim.maskAt(3, 2)).toBe(7);

    const clampGrid = createDualGrid({
      width: 3,
      height: 2,
      tileWidth: 16,
      tileHeight: 16,
      boundary: "clamp",
      maskTiles,
      initial,
    });
    // (0,0): all clamp to (0,0)=1 => mask 15
    expect(clampGrid.maskAt(0, 0)).toBe(15);
    // (3,0): all clamp to (2,0)=0 => mask 0
    expect(clampGrid.maskAt(3, 0)).toBe(0);
    // (0,2): all clamp to (0,1)=0 => mask 0
    expect(clampGrid.maskAt(0, 2)).toBe(0);
    // (3,2): all clamp to (2,1)=1 => mask 15
    expect(clampGrid.maskAt(3, 2)).toBe(15);
    // (1,0): TL=(0,-1)->(0,0)=1, TR=(1,-1)->(1,0)=0, BL=(0,0)=1, BR=(1,0)=0 => 8+2=10
    expect(clampGrid.maskAt(1, 0)).toBe(10);
  });

  test("rejects invalid configuration and out-of-range coordinates", () => {
    const maskTiles = makeMaskTiles();
    expect(() =>
      createDualGrid({ width: 0, height: 2, tileWidth: 16, tileHeight: 16, maskTiles }),
    ).toThrow(/width/);
    expect(() =>
      createDualGrid({ width: 2, height: -1, tileWidth: 16, tileHeight: 16, maskTiles }),
    ).toThrow(/height/);
    expect(() =>
      createDualGrid({ width: 2, height: 2, tileWidth: 0, tileHeight: 16, maskTiles }),
    ).toThrow(/tileWidth/);
    expect(() =>
      createDualGrid({
        width: 2,
        height: 2,
        tileWidth: 16,
        tileHeight: 16,
        maskTiles: maskTiles.slice(0, 15),
      }),
    ).toThrow(/16/);
    expect(() =>
      createDualGrid({
        width: 2,
        height: 2,
        tileWidth: 16,
        tileHeight: 16,
        maskTiles,
        initial: [0, 1, 2],
      }),
    ).toThrow(/initial/);
    const grid = createDualGrid({ width: 2, height: 2, tileWidth: 16, tileHeight: 16, maskTiles });
    expect(() => grid.maskAt(3, 0)).toThrow(RangeError);
    expect(() => grid.maskAt(0, -1)).toThrow(RangeError);
  });

  test("selects deterministic seeded interior variants while preserving boundary masks", () => {
    const maskTiles = makeMaskTiles(1);
    const floorVariants = [
      packCell({ source: 2, column: 0, row: 0 }),
      packCell({ source: 2, column: 1, row: 0 }),
      packCell({ source: 2, column: 2, row: 0 }),
      packCell({ source: 2, column: 3, row: 0 }),
    ] as const;
    const wallVariants = [
      { tile: packCell({ source: 2, column: 0, row: 1 }), weight: 5 },
      { tile: packCell({ source: 2, column: 1, row: 1 }), weight: 2 },
      { tile: packCell({ source: 2, column: 2, row: 1 }), weight: 1 },
    ] as const;

    // 10x10 arena: outer 2-cell ring is filled walls (1), inner 6x6 is empty floor (0)
    const width = 10;
    const height = 10;
    const initial = Array.from({ length: width * height }, (_, i) => {
      const x = i % width;
      const y = Math.floor(i / width);
      return x < 2 || y < 2 || x >= width - 2 || y >= height - 2 ? 1 : 0;
    });

    const build = (visualSeed: number) =>
      createDualGrid({
        width,
        height,
        tileWidth: 16,
        tileHeight: 16,
        boundary: "filled",
        maskTiles,
        variants: { 0: floorVariants, 15: wallVariants },
        visualSeed,
        initial,
      });

    const a1 = build(101);
    const a2 = build(101);
    const b = build(202);

    const floorSet = new Set(floorVariants);
    const wallSet = new Set(wallVariants.map((v) => v.tile));
    const snapshot = (g: typeof a1) => {
      const out: number[] = [];
      for (let vy = 0; vy < g.visualHeight; vy++) {
        for (let vx = 0; vx < g.visualWidth; vx++) out.push(g.visualAt(vx, vy));
      }
      return out;
    };

    // Same seed -> byte-for-byte identical
    expect(snapshot(a1)).toEqual(snapshot(a2));

    // Different seed -> varies interior floor/wall tiles, preserves all boundary masks (1..14)
    let floorDiffs = 0;
    let wallDiffs = 0;
    const seenFloors = new Set<number>();
    const seenWalls = new Set<number>();
    for (let vy = 0; vy < a1.visualHeight; vy++) {
      for (let vx = 0; vx < a1.visualWidth; vx++) {
        const mask = a1.maskAt(vx, vy);
        const ta = a1.visualAt(vx, vy);
        const tb = b.visualAt(vx, vy);
        if (mask === 0) {
          expect(floorSet.has(ta)).toBe(true);
          expect(floorSet.has(tb)).toBe(true);
          seenFloors.add(ta);
          if (ta !== tb) floorDiffs++;
        } else if (mask === 15) {
          expect(wallSet.has(ta)).toBe(true);
          expect(wallSet.has(tb)).toBe(true);
          seenWalls.add(ta);
          if (ta !== tb) wallDiffs++;
        } else {
          expect(ta).toBe(maskTiles[mask]!);
          expect(tb).toBe(maskTiles[mask]!);
        }
      }
    }
    expect(seenFloors.size).toBeGreaterThan(1);
    expect(seenWalls.size).toBeGreaterThan(1);
    expect(floorDiffs).toBeGreaterThan(0);
    expect(wallDiffs).toBeGreaterThan(0);

    // Invalid variant config checks
    expect(() =>
      createDualGrid({
        width: 2,
        height: 2,
        tileWidth: 16,
        tileHeight: 16,
        maskTiles,
        variants: { 16: floorVariants },
      }),
    ).toThrow(/variants/);
    expect(() =>
      createDualGrid({
        width: 2,
        height: 2,
        tileWidth: 16,
        tileHeight: 16,
        maskTiles,
        variants: { 0: [{ tile: floorVariants[0], weight: 0 }] },
      }),
    ).toThrow(/weight/);
  });

  test("O(1) set() updates only the 4 affected visual cells and matches full rebuild across random edits", () => {
    const maskTiles = makeMaskTiles(1);
    const floorVariants = [
      packCell({ source: 2, column: 0, row: 0 }),
      packCell({ source: 2, column: 1, row: 0 }),
    ] as const;
    const wallVariants = [
      packCell({ source: 2, column: 0, row: 1 }),
      packCell({ source: 2, column: 1, row: 1 }),
    ] as const;

    for (const boundary of ["empty", "filled", "clamp"] as const) {
      const grid = createDualGrid({
        width: 12,
        height: 9,
        tileWidth: 16,
        tileHeight: 16,
        boundary,
        maskTiles,
        variants: { 0: floorVariants, 15: wallVariants },
        visualSeed: 77,
      });

      // Single edit at (5, 4) must only emit changes within the 4 surrounding visual coordinates
      const single = grid.set(5, 4, 1);
      expect(single.length).toBe(4);
      expect(single.map(({ x, y }) => `${x},${y}`).sort()).toEqual(["5,4", "5,5", "6,4", "6,5"]);

      // Deterministic PRNG sequence of single-cell edits and rectangular fills
      let rng = 0x12345678;
      const nextInt = (max: number) => {
        rng = (Math.imul(rng, 1664525) + 1013904223) >>> 0;
        return rng % max;
      };

      for (let step = 0; step < 120; step++) {
        if (step % 7 === 0) {
          const rx = nextInt(14) - 1;
          const ry = nextInt(11) - 1;
          const rw = nextInt(6);
          const rh = nextInt(5);
          const val = nextInt(2);
          const beforeVisual = grid.visualCells();
          const changes = grid.fillRect({ x: rx, y: ry, width: rw, height: rh }, val);
          const expectedBounds = new Set(changes.map((c) => `${c.x},${c.y}`));
          expect(expectedBounds.size).toBe(changes.length);
          for (const c of changes) {
            expect(c.before).toBe(beforeVisual[c.y * grid.visualWidth + c.x]!);
            expect(c.after).toBe(grid.visualAt(c.x, c.y));
          }
        } else {
          const lx = nextInt(12);
          const ly = nextInt(9);
          const val = nextInt(2);
          const changes = grid.set(lx, ly, val);
          const allowed = new Set([
            `${lx},${ly}`,
            `${lx + 1},${ly}`,
            `${lx},${ly + 1}`,
            `${lx + 1},${ly + 1}`,
          ]);
          for (const c of changes) {
            expect(allowed.has(`${c.x},${c.y}`)).toBe(true);
          }
        }
      }

      // Fresh rebuild from final logical cells must be byte-for-byte identical
      const fresh = createDualGrid({
        width: 12,
        height: 9,
        tileWidth: 16,
        tileHeight: 16,
        boundary,
        maskTiles,
        variants: { 0: floorVariants, 15: wallVariants },
        visualSeed: 77,
        initial: grid.logicalCells(),
      });
      expect(grid.visualCells()).toEqual(fresh.visualCells());
      expect(grid.rebuild()).toEqual([]);
    }
  });

  test("builds TilemapLayers with half-tile offset and (W+1)x(H+1) visual dimensions", () => {
    const maskTiles = makeMaskTiles(1);
    const grid = createDualGrid({
      width: 4,
      height: 3,
      tileWidth: 16,
      tileHeight: 20,
      boundary: "empty",
      maskTiles,
      initial: [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1],
    });
    const solid = packCell({ source: 1, column: 3, row: 3 });
    const logical = grid.buildLogicalLayer("logical", "tiles.tileset.json", solid);
    const visual = grid.buildVisualLayer("visual", "tiles.tileset.json");

    expect(logical.offsetX).toBe(0);
    expect(logical.offsetY).toBe(0);
    expect(logical.visible).toBe(false);
    expect(logical.get(0, 0)).toBe(solid);
    expect(logical.get(1, 0)).toBe(EMPTY);
    expect(logical.get(3, 2)).toBe(solid);

    expect(visual.offsetX).toBe(-8);
    expect(visual.offsetY).toBe(-10);
    expect(visual.visible).toBe(true);
    for (let vy = 0; vy <= 3; vy++) {
      for (let vx = 0; vx <= 4; vx++) {
        expect(visual.get(vx, vy)).toBe(grid.visualAt(vx, vy));
      }
    }
    expect(visual.get(5, 0)).toBe(EMPTY);
    expect(visual.get(0, 4)).toBe(EMPTY);
  });

  test("integrates with TileLayer, tilemapPhysics2dPlugin, incremental edits, and rollback", () => {
    const maskTiles = makeMaskTiles(1);
    const floorVariants = [
      packCell({ source: 2, column: 0, row: 0 }),
      packCell({ source: 2, column: 1, row: 0 }),
    ] as const;
    const solidTile = maskTiles[15]!;
    const tilesetDef: TileSetDef = {
      grid: { shape: "square", width: 16, height: 16 },
      collision: { walls: {} },
      sources: {
        1: {
          columns: 4,
          rows: 4,
          tiles: { "3,3": { collision: { walls: true } } },
        },
        2: { columns: 2, rows: 1 },
      },
    };

    const app = buildTestApp(
      createApp({ rollback: true, maxEntities: 128 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(physics2dPlugin({ backend: box2dForTests() }))
        .use(tilemapPlugin())
        .use(tilemapPhysics2dPlugin),
    );
    const tilemaps = app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet(tilesetDef);

    const dual = spawnDualGridTilemap(app, {
      width: 6,
      height: 5,
      tileset,
      boundary: "filled",
      maskTiles,
      variants: { 0: floorVariants },
      visualSeed: 123,
      solidTile,
      initial: [
        1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1,
      ],
    });

    app.step();

    // Logical vs visual TileLayer properties
    expect(app.world.getField(dual.logical, TileLayer, "visible")).toBe(false);
    expect(app.world.getField(dual.logical, TileLayer, "collision")).toBe(true);
    expect(app.world.getField(dual.visual, TileLayer, "visible")).toBe(true);
    expect(app.world.getField(dual.visual, TileLayer, "collision")).toBe(false);

    const visualLayer = tilemaps.layer(dual.visual);
    expect(visualLayer.source.offsetX).toBe(-8);
    expect(visualLayer.source.offsetY).toBe(-8);
    expect(visualLayer.drawnBox).toEqual({ x: 0, y: 0, width: 7, height: 6 });

    // Physics colliders come from logical grid at (0, 0) (no half-tile offset)
    const physics = app.get(Physics2D);
    // Cell (0,0) is filled -> [0..16] x [0..16]; cell (1,1) is empty -> [16..32] x [16..32]
    expect(physics.raycast(8, 24, 8, 4)).not.toBeNull();
    expect(physics.raycast(24, 24, 40, 24)).toBeNull();

    const snap = app.world.snapshot();
    const hashBefore = app.world.stateHash();

    // Incremental logical edit at (2, 2) updates Box2D and only the 4 visual corners
    const beforeVisual = Array.from({ length: 6 }, (_, vy) =>
      Array.from({ length: 7 }, (__, vx) => visualLayer.get(vx, vy)),
    );
    dual.set(2, 2, 1);
    app.step();
    const hashAfterEdit = app.world.stateHash();

    // Box2D collider now covers logical cell (2, 2) => [32..48] x [32..48]
    const hit = physics.raycast(24, 40, 48, 40);
    expect(hit).not.toBeNull();
    expect(hit!.x).toBeCloseTo(32, 3);

    const changedCoords: string[] = [];
    for (let vy = 0; vy <= 5; vy++) {
      for (let vx = 0; vx <= 6; vx++) {
        if (visualLayer.get(vx, vy) !== beforeVisual[vy]![vx]!) {
          changedCoords.push(`${vx},${vy}`);
        }
      }
    }
    expect(changedCoords).toEqual(["2,2", "3,2", "2,3", "3,3"]);

    // Direct tilemaps.setCell on logical layer also syncs visual layer automatically
    tilemaps.setCell(dual.logical, 3, 2, solidTile);
    expect(dual.maskAt(4, 2)).toBe(2); // BL=(3,2)=1
    expect(visualLayer.get(4, 2)).toBe(maskTiles[2]!);

    // Rollback restores logical collision, visual tiles, and exact stateHash
    app.world.restore(snap);
    expect(app.world.stateHash()).toBe(hashBefore);
    expect(physics.raycast(24, 40, 48, 40)).toBeNull();
    expect(tilemaps.layer(dual.visual).get(2, 2)).toBe(beforeVisual[2]![2]!);

    // Re-applying the same edit and stepping yields bit-identical stateHash
    dual.set(2, 2, 1);
    app.step();
    expect(app.world.stateHash()).toBe(hashAfterEdit);
    expect(physics.raycast(24, 40, 48, 40)).not.toBeNull();

    // Bulk fillRect matches a reference Pure DualGrid
    dual.fillRect({ x: 2, y: 1, width: 2, height: 3 }, 1);
    const ref = createDualGrid({
      width: 6,
      height: 5,
      tileWidth: 16,
      tileHeight: 16,
      boundary: "filled",
      maskTiles,
      variants: { 0: floorVariants },
      visualSeed: 123,
      initial: Array.from({ length: 30 }, (_, i) =>
        dual.isFilledAt(i % 6, Math.floor(i / 6)) ? 1 : 0,
      ),
    });
    for (let vy = 0; vy <= 5; vy++) {
      for (let vx = 0; vx <= 6; vx++) {
        expect(tilemaps.layer(dual.visual).get(vx, vy)).toBe(ref.visualAt(vx, vy));
      }
    }
  });

  test("linkDualGrid binds existing logical and visual TileLayer entities with custom isFilled", () => {
    const maskTiles = makeMaskTiles(1);
    const wall = packCell({ source: 1, column: 3, row: 3 });
    const floor = packCell({ source: 1, column: 0, row: 0 });

    const app = buildTestApp(
      createApp({ maxEntities: 64 }).use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()),
    );
    const tilemaps = app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16 },
      sources: { 1: { columns: 4, rows: 4 } },
    });

    const logicalBase = createDualGrid({
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      maskTiles,
    });
    const map = tilemaps.define(
      writeTilemap({
        layers: [
          logicalBase.buildLogicalLayer("logical", tileset, wall),
          logicalBase.buildVisualLayer("visual", tileset),
        ],
      }),
    );

    const logical = app.world.spawn();
    app.world.add(logical, TileLayer, { map, index: 0, visible: false });
    const visual = app.world.spawn();
    app.world.add(visual, TileLayer, { map, index: 1, visible: true, collision: false });

    linkDualGrid(app, {
      logical,
      visual,
      width: 4,
      height: 4,
      boundary: "empty",
      maskTiles,
      isFilled: (cell) => cell === wall,
    });

    tilemaps.setCell(logical, 1, 1, floor);
    expect(tilemaps.layer(visual).get(1, 1)).toBe(maskTiles[0]!);

    tilemaps.setCell(logical, 1, 1, wall);
    expect(tilemaps.layer(visual).get(1, 1)).toBe(maskTiles[1]!);
    expect(tilemaps.layer(visual).get(2, 1)).toBe(maskTiles[2]!);
    expect(tilemaps.layer(visual).get(1, 2)).toBe(maskTiles[4]!);
    expect(tilemaps.layer(visual).get(2, 2)).toBe(maskTiles[8]!);

    tilemaps.reset(logical);
    expect(tilemaps.layer(visual).get(1, 1)).toBe(maskTiles[0]!);
  });

  test("aligns world cell centres with half-tile offset when spawned at a non-zero root position", () => {
    const maskTiles = makeMaskTiles(1);
    const app = buildTestApp(
      createApp({ maxEntities: 64 }).use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()),
    );
    const tilemaps = app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 24 },
      sources: { 1: { columns: 4, rows: 4 } },
    });

    const dual = spawnDualGridTilemap(app, {
      width: 3,
      height: 2,
      tileset,
      maskTiles,
      x: 100,
      y: 200,
    });
    app.step();

    // Logical cell (0, 0) centre is at (100 + 8, 200 + 12) = (108, 212)
    expect(tilemaps.layer(dual.logical).cellToWorld(0, 0)).toEqual({ x: 108, y: 212 });
    // Visual dual cell (0, 0) has offset (-8, -12), so its centre sits on logical corner (100, 200)
    expect(tilemaps.layer(dual.visual).cellToWorld(0, 0)).toEqual({ x: 100, y: 200 });
    // Visual dual cell (1, 1) sits on the shared corner between logical (0,0)-(1,1) at (116, 224)
    expect(tilemaps.layer(dual.visual).cellToWorld(1, 1)).toEqual({ x: 116, y: 224 });
  });

  test("handles 1x1 grids under empty, filled, and clamp boundary policies", () => {
    const maskTiles = makeMaskTiles(1);
    const readMasks = (boundary: "empty" | "filled" | "clamp", value: number) => {
      const g = createDualGrid({
        width: 1,
        height: 1,
        tileWidth: 16,
        tileHeight: 16,
        boundary,
        maskTiles,
        initial: [value],
      });
      return [
        [g.maskAt(0, 0), g.maskAt(1, 0)],
        [g.maskAt(0, 1), g.maskAt(1, 1)],
      ];
    };

    expect(readMasks("empty", 0)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(readMasks("empty", 1)).toEqual([
      [1, 2],
      [4, 8],
    ]);
    expect(readMasks("filled", 0)).toEqual([
      [14, 13],
      [11, 7],
    ]);
    expect(readMasks("filled", 1)).toEqual([
      [15, 15],
      [15, 15],
    ]);
    expect(readMasks("clamp", 0)).toEqual([
      [0, 0],
      [0, 0],
    ]);
    expect(readMasks("clamp", 1)).toEqual([
      [15, 15],
      [15, 15],
    ]);
  });

  test("rejects invalid initial entries and non-integer isFilledAt coordinates", () => {
    const maskTiles = makeMaskTiles(1);
    for (const bad of [-1, 1.5, Number.NaN]) {
      expect(() =>
        createDualGrid({
          width: 2,
          height: 2,
          tileWidth: 16,
          tileHeight: 16,
          maskTiles,
          initial: [0, bad, 0, 0],
        }),
      ).toThrow(RangeError);
    }

    const grid = createDualGrid({
      width: 2,
      height: 2,
      tileWidth: 16,
      tileHeight: 16,
      boundary: "clamp",
      maskTiles,
    });
    expect(() => grid.isFilledAt(0.5, 0)).toThrow(RangeError);
    expect(() => grid.isFilledAt(0, Number.NaN)).toThrow(RangeError);
  });

  test("supports unlinkDualGrid, re-link, and rejects cycles, shared visuals, and invalid tilesets atomically", () => {
    const maskTiles = makeMaskTiles(1);
    const wall = packCell({ source: 1, column: 3, row: 3 });

    const app = buildTestApp(
      createApp({ maxEntities: 64 }).use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()),
    );
    const tilemaps = app.get(Tilemaps);
    const validTileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16 },
      sources: { 1: { columns: 4, rows: 4 } },
    });
    const emptyTileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16 },
      sources: {},
    });
    const isoTileset = tilemaps.defineTileSet({
      grid: { shape: "isometric", width: 32, height: 16 },
      sources: { 1: { columns: 4, rows: 4 } },
    });
    const staggeredTileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16, offset: "oddRows" },
      sources: { 1: { columns: 4, rows: 4 } },
    });

    const base = createDualGrid({
      width: 3,
      height: 3,
      tileWidth: 16,
      tileHeight: 16,
      maskTiles,
    });
    const makePair = (ts: string) => {
      const map = tilemaps.define(
        writeTilemap({
          layers: [
            base.buildLogicalLayer("logical", ts, wall),
            base.buildVisualLayer("visual", ts),
          ],
        }),
      );
      const l = app.world.spawn();
      const v = app.world.spawn();
      app.world.add(l, TileLayer, { map, index: 0, visible: false });
      app.world.add(v, TileLayer, { map, index: 1, visible: true, collision: false });
      return { l, v };
    };

    const a = makePair(validTileset);
    const b = makePair(validTileset);
    const badEmpty = makePair(emptyTileset);
    const badIso = makePair(isoTileset);
    const badStagger = makePair(staggeredTileset);

    // spawnDualGridTilemap rejects empty / non-square / staggered tilesets
    expect(() =>
      spawnDualGridTilemap(app, { width: 2, height: 2, tileset: emptyTileset, maskTiles }),
    ).toThrow(/does not exist/);
    expect(() =>
      spawnDualGridTilemap(app, { width: 2, height: 2, tileset: isoTileset, maskTiles }),
    ).toThrow(/square/);
    expect(() =>
      spawnDualGridTilemap(app, { width: 2, height: 2, tileset: staggeredTileset, maskTiles }),
    ).toThrow(/square/);

    // Valid link A -> V
    linkDualGrid(app, { logical: a.l, visual: a.v, width: 3, height: 3, maskTiles });

    // Rejects cyclic links (V -> A, V -> B then B -> V) and shared visual (B -> V)
    expect(() =>
      linkDualGrid(app, { logical: a.v, visual: a.l, width: 3, height: 3, maskTiles }),
    ).toThrow(/already linked/);
    expect(() =>
      linkDualGrid(app, { logical: b.l, visual: a.l, width: 3, height: 3, maskTiles }),
    ).toThrow(/already linked/);
    expect(() =>
      linkDualGrid(app, { logical: b.l, visual: a.v, width: 3, height: 3, maskTiles }),
    ).toThrow(/already linked/);

    // Failed re-link (both syncNow: true and syncNow: false) leaves prior A -> V link intact
    expect(() =>
      linkDualGrid(app, {
        logical: a.l,
        visual: badEmpty.v,
        width: 3,
        height: 3,
        maskTiles,
        syncNow: true,
      }),
    ).toThrow(/does not have/);
    expect(() =>
      linkDualGrid(app, {
        logical: a.l,
        visual: badIso.v,
        width: 3,
        height: 3,
        maskTiles,
        syncNow: false,
      }),
    ).toThrow(/square/);
    expect(() =>
      linkDualGrid(app, {
        logical: a.l,
        visual: badStagger.v,
        width: 3,
        height: 3,
        maskTiles,
        syncNow: false,
      }),
    ).toThrow(/square/);

    // Prior A -> V link still works after rejected link attempts
    tilemaps.setCell(a.l, 1, 1, wall);
    expect(tilemaps.layer(a.v).get(1, 1)).toBe(maskTiles[1]!);

    // Unlink detaches A -> V cleanly
    expect(unlinkDualGrid(app, a.l)).toBe(true);
    expect(unlinkDualGrid(app, a.l)).toBe(false);
    tilemaps.setCell(a.l, 0, 0, wall);
    expect(tilemaps.layer(a.v).get(0, 0)).toBe(maskTiles[0]!);

    // Re-link syncs immediately
    linkDualGrid(app, { logical: a.l, visual: a.v, width: 3, height: 3, maskTiles });
    expect(tilemaps.layer(a.v).get(0, 0)).toBe(maskTiles[1]!);
  });

  test("handles retarget(visual), replaceMap, replaceTileSet, and deferred visual load resync", () => {
    const maskTiles = makeMaskTiles(1);
    const wall = packCell({ source: 1, column: 3, row: 3 });
    const altMaskTiles = makeMaskTiles(2);

    const app = buildTestApp(
      createApp({ maxEntities: 64 }).use(transformPlugin).use(assetsPlugin).use(tilemapPlugin()),
    );
    const tilemaps = app.get(Tilemaps);
    const tilesetPath = "dual-live.tileset.json";
    tilemaps.replaceTileSet(tilesetPath, {
      grid: { shape: "square", width: 16, height: 16 },
      sources: {
        1: { columns: 4, rows: 4 },
        2: { columns: 4, rows: 4 },
      },
    });

    const base = createDualGrid({
      width: 3,
      height: 3,
      tileWidth: 16,
      tileHeight: 16,
      maskTiles,
    });
    const logicalPath = "dual-logical.tilemap.json";
    const visualPath = "dual-visual.tilemap.json";
    const otherPath = "dual-other.tilemap.json";
    tilemaps.replaceMap(logicalPath, {
      layers: [base.buildLogicalLayer("logical", tilesetPath, wall)],
    });
    tilemaps.replaceMap(visualPath, {
      layers: [base.buildVisualLayer("visual", tilesetPath)],
    });
    tilemaps.replaceMap(otherPath, {
      layers: [base.buildVisualLayer("other", tilesetPath)],
    });

    const logicalMap = tilemaps.file(logicalPath);
    const visualMap = tilemaps.file(visualPath);
    const otherMap = tilemaps.file(otherPath);
    const logical = app.world.spawn();
    const visual = app.world.spawn();
    app.world.add(logical, TileLayer, { map: logicalMap, index: 0, visible: false });
    app.world.add(visual, TileLayer, { map: visualMap, index: 0, visible: true, collision: false });
    app.step();

    linkDualGrid(app, {
      logical,
      visual,
      width: 3,
      height: 3,
      maskTiles: altMaskTiles,
    });
    expect(tilemaps.layer(visual).get(0, 0)).toBe(altMaskTiles[0]!);

    // Temporarily unload visual map while editing logical -> marks pendingSync -> resyncs when restored + stepped
    tilemaps.removeMap(visualPath);
    tilemaps.setCell(logical, 1, 1, wall);
    expect(tilemaps.tryLayer(visual)).toBeUndefined();
    tilemaps.replaceMap(visualPath, {
      layers: [base.buildVisualLayer("visual", tilesetPath)],
    });
    app.step();
    expect(tilemaps.layer(visual).get(1, 1)).toBe(altMaskTiles[1]!);

    // replaceTileSet on visual triggers resync on next step
    tilemaps.replaceTileSet(tilesetPath, {
      grid: { shape: "square", width: 16, height: 16 },
      sources: {
        1: { columns: 4, rows: 4 },
        2: { columns: 4, rows: 4 },
      },
    });
    app.step();
    expect(tilemaps.layer(visual).get(1, 1)).toBe(altMaskTiles[1]!);

    // Retargeting visual to another map unlinks logical -> visual before touching the new map
    app.world.set(visual, TileLayer, { map: otherMap });
    app.step();
    tilemaps.setCell(logical, 0, 0, wall);
    expect(tilemaps.layer(visual).get(0, 0)).toBe(maskTiles[0]!);
  });

  test("restores Arena links after destroy->restore and purges abandoned links across spawn->restore with reused EntityIds", () => {
    const maskTiles = makeMaskTiles(1);
    const wall = maskTiles[15]!;
    const app = buildTestApp(
      createApp({ rollback: true, maxEntities: 64 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(tilemapPlugin()),
    );
    const tilemaps = app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16 },
      sources: { 1: { columns: 4, rows: 4 } },
    });

    // (a) destroy -> world.restore(snap) preserves the dual-grid link
    const dual = spawnDualGridTilemap(app, {
      width: 4,
      height: 4,
      tileset,
      maskTiles,
    });
    app.step();
    const withDual = app.world.snapshot();

    app.world.destroyImmediate(dual.root);
    app.world.restore(withDual);

    tilemaps.setCell(dual.logical, 1, 1, wall);
    expect(tilemaps.layer(dual.visual).get(1, 1)).toBe(maskTiles[1]!);

    // (b) snap -> spawn+link -> world.restore(snap) -> spawn unrelated TileLayers (reusing EntityIds) must NOT inherit phantom link
    const base = createDualGrid({
      width: 4,
      height: 4,
      tileWidth: 16,
      tileHeight: 16,
      maskTiles,
    });
    const plainMap = tilemaps.define(
      writeTilemap({
        layers: [base.buildLogicalLayer("a", tileset, wall), base.buildVisualLayer("b", tileset)],
      }),
    );

    const beforeSpawn = app.world.snapshot();
    const doomedA = app.world.spawn();
    const doomedB = app.world.spawn();
    app.world.add(doomedA, TileLayer, { map: plainMap, index: 0, visible: false });
    app.world.add(doomedB, TileLayer, { map: plainMap, index: 1, visible: true });
    linkDualGrid(app, { logical: doomedA, visual: doomedB, width: 4, height: 4, maskTiles });

    app.world.restore(beforeSpawn);

    // Reuse exact same EntityIds for unrelated TileLayer entities before any step/tryLayer
    const reusedA = app.world.spawn();
    const reusedB = app.world.spawn();
    expect(reusedA).toBe(doomedA);
    expect(reusedB).toBe(doomedB);
    app.world.add(reusedA, TileLayer, { map: plainMap, index: 0, visible: false });
    app.world.add(reusedB, TileLayer, { map: plainMap, index: 1, visible: true });

    tilemaps.setCell(reusedA, 2, 2, wall);
    // Unlinked: reusedB must NOT be modified by edits to reusedA
    expect(tilemaps.layer(reusedB).get(2, 2)).toBe(maskTiles[0]!);
  });

  test("derives deterministic configId across rollback+replay and isolates colliding custom isFilled predicates", () => {
    const maskTiles = makeMaskTiles(1);
    const wall = maskTiles[15]!;
    const floor = maskTiles[0]!;
    const app = buildTestApp(
      createApp({ rollback: true, maxEntities: 64 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(tilemapPlugin()),
    );
    const tilemaps = app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16 },
      sources: { 1: { columns: 4, rows: 4 } },
    });

    const before = app.world.snapshot();
    const first = spawnDualGridTilemap(app, {
      width: 4,
      height: 4,
      tileset,
      maskTiles,
      visualSeed: 99,
    });
    app.step();
    const hash1 = app.world.stateHash();

    app.world.restore(before);
    const replayed = spawnDualGridTilemap(app, {
      width: 4,
      height: 4,
      tileset,
      maskTiles,
      visualSeed: 99,
    });
    app.step();
    expect(replayed.root).toBe(first.root);
    expect(app.world.stateHash()).toBe(hash1);

    // Two links with identical serializable config but distinct isFilled predicates must not collide/clobber
    const base = createDualGrid({ width: 3, height: 3, tileWidth: 16, tileHeight: 16, maskTiles });
    const map = tilemaps.define(
      writeTilemap({
        layers: [base.buildLogicalLayer("l", tileset, wall), base.buildVisualLayer("v", tileset)],
      }),
    );
    const l1 = app.world.spawn();
    const v1 = app.world.spawn();
    const l2 = app.world.spawn();
    const v2 = app.world.spawn();
    app.world.add(l1, TileLayer, { map, index: 0, visible: false });
    app.world.add(v1, TileLayer, { map, index: 1, visible: true });
    app.world.add(l2, TileLayer, { map, index: 0, visible: false });
    app.world.add(v2, TileLayer, { map, index: 1, visible: true });

    const alt = packCell({ source: 1, column: 2, row: 2 });
    linkDualGrid(app, {
      logical: l1,
      visual: v1,
      width: 3,
      height: 3,
      maskTiles,
      isFilled: (cell) => cell === wall,
    });
    linkDualGrid(app, {
      logical: l2,
      visual: v2,
      width: 3,
      height: 3,
      maskTiles,
      isFilled: (cell) => cell === alt,
    });

    tilemaps.setCell(l1, 1, 1, alt);
    tilemaps.setCell(l2, 1, 1, alt);
    expect(tilemaps.layer(v1).get(1, 1)).toBe(floor);
    expect(tilemaps.layer(v2).get(1, 1)).toBe(maskTiles[1]!);
  });
});

describe("dualGridMaskTiles", () => {
  // Two rows of eight on the sheet, starting at atlas cell (2, 5), in an order unlike the mask order.
  const layout = [6, 9, 0, 15, 1, 2, 4, 8, 14, 13, 11, 7, 3, 12, 5, 10];
  const sheet = { source: 3, column: 2, row: 5, columns: 8, layout };

  test("a grid shows the sheet tile drawn with each corner pattern", () => {
    const grid = createDualGrid({
      width: 2,
      height: 1,
      tileWidth: 16,
      tileHeight: 16,
      maskTiles: dualGridMaskTiles(sheet),
      initial: [1, 0],
    });
    // Around the filled cell (0, 0): bottom-right corner only is mask 1, the fifth tile of the first row ...
    expect(grid.visualAt(0, 0)).toBe(packCell({ source: 3, column: 6, row: 5 }));
    // ... bottom-left only is mask 2, the sixth, and top-right only is mask 4, the seventh.
    expect(grid.visualAt(1, 0)).toBe(packCell({ source: 3, column: 7, row: 5 }));
    expect(grid.visualAt(0, 1)).toBe(packCell({ source: 3, column: 8, row: 5 }));
    // Visual (1, 1): top-left filled, mask 8, the eighth tile; (2, 1) is empty, mask 0, the third tile.
    expect(grid.visualAt(1, 1)).toBe(packCell({ source: 3, column: 9, row: 5 }));
    expect(grid.visualAt(2, 1)).toBe(packCell({ source: 3, column: 4, row: 5 }));
    // Mask 3 (both bottom corners) sits on the second row.
    expect(dualGridMaskTiles(sheet)[3]).toBe(packCell({ source: 3, column: 2 + 4, row: 6 }));
  });

  test("a layout that misses or repeats a mask is rejected with the position", () => {
    const repeated = [...layout];
    repeated[5] = 6;
    expect(() => dualGridMaskTiles({ ...sheet, layout: repeated })).toThrow(
      /layout\[5\] repeats mask 6 of layout\[0\]/,
    );
    expect(() => dualGridMaskTiles({ ...sheet, layout: layout.slice(1) })).toThrow(/16 masks/);
    expect(() => dualGridMaskTiles({ ...sheet, columns: Infinity })).toThrow(/columns/);
    expect(() => dualGridMaskTiles({ ...sheet, layout: [...layout.slice(0, 15), 16] })).toThrow(
      /layout\[15\]/,
    );
  });
});

test("a snapshot with a dual grid goes into a fresh App once the tilemap is defined there, and both stay the same", () => {
  const maskTiles = makeMaskTiles(1);
  const tilesetDef: TileSetDef = {
    grid: { shape: "square", width: 16, height: 16 },
    collision: { walls: {} },
    sources: { 1: { columns: 4, rows: 4, tiles: { "3,3": { collision: { walls: true } } } } },
  };
  const makeApp = () => {
    const app = buildTestApp(
      createApp({ rollback: true, maxEntities: 64 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(physics2dPlugin({ backend: box2dForTests() }))
        .use(tilemapPlugin())
        .use(tilemapPhysics2dPlugin),
    );
    const options = {
      width: 4,
      height: 3,
      tileset: app.get(Tilemaps).defineTileSet(tilesetDef),
      boundary: "filled",
      maskTiles,
      visualSeed: 7,
      initial: [1, 1, 1, 1, 1, 0, 0, 1, 1, 1, 1, 1],
    } as const;
    return { app, options };
  };

  const { app, options } = makeApp();
  const dual = spawnDualGridTilemap(app, options);
  dual.set(1, 1, 1);
  app.step();
  const saved = app.world.snapshot();

  const fresh = makeApp();
  expect(defineDualGridTilemap(fresh.app, fresh.options)).toBe(dual.map);
  fresh.app.world.restore(saved);
  expect(fresh.app.world.stateHash()).toBe(app.world.stateHash());

  // Both edit the same cell: the link redraws the four tiles around it and the colliders follow
  for (const { app: each } of [{ app }, fresh]) {
    each.get(Tilemaps).setCell(dual.logical, 2, 1, maskTiles[15]!);
    each.step();
  }
  expect(fresh.app.world.stateHash()).toBe(app.world.stateHash());
  const visual = (each: typeof app) => {
    const layer = each.get(Tilemaps).layer(dual.visual);
    return Array.from({ length: 4 }, (_, vy) =>
      Array.from({ length: 5 }, (__, vx) => layer.get(vx, vy)),
    );
  };
  expect(visual(fresh.app)).toEqual(visual(app));
  expect(fresh.app.get(Physics2D).raycast(8, 24, 56, 24)?.x).toBeCloseTo(
    app.get(Physics2D).raycast(8, 24, 56, 24)!.x,
    3,
  );
});
