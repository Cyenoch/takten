import { expect, test } from "bun:test";
import type { EntityId } from "@takten/ecs";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import {
  BodyType,
  box,
  Collider2D,
  ContactBegin2D,
  Physics2D,
  physics2dPlugin,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { addTransform, ChildOf, Transform2D, transformPlugin } from "@takten/transform";

import {
  EMPTY,
  parseCell,
  spawnTilemap,
  TileFocus,
  TileLayer,
  tileLayerOf,
  tilemapPhysics2dPlugin,
  tilemapPlugin,
  Tilemaps,
  type TileSetDef,
} from "./index";

const SIZE = 16;
const WALL = parseCell("1:0,0");
const SLOPE = [-8, 8, 8, -8, 8, 8];
const tiles: TileSetDef = {
  grid: { shape: "square", width: SIZE, height: SIZE },
  collision: { walls: {}, ice: { friction: 0 } },
  sources: {
    1: {
      columns: 5,
      rows: 2,
      tiles: {
        "0,0": { collision: { walls: true } },
        "1,0": { collision: { walls: [{ polygon: SLOPE }] } },
        "2,0": {
          collision: { walls: [{ polygon: [-8, -8, 8, -8, 8, 0, -8, 0], oneWay: true }] },
        },
        "3,0": { collision: { ice: true } },
        "4,0": { collision: { walls: [{ polygon: [-8, -8, 8, -8, 8, 8, -8, 8], oneWay: true }] } },
      },
    },
  },
};
/** Walls, a slope, a ledge and ice, at the border between two chunks. */
const HILL = ["28*. 1:0,0 1:1,0 . 1:2,0", "28*1:0,0 4*1:3,0"];
const HILL_RIGHT = ["1:2,0 . 1:1,0x 1:0,0", "4*1:3,0 4*1:0,0"];
const FLOOR = ["", "", "", "", "8*1:0,0"];

function game({ maxGroundChunks }: { maxGroundChunks?: number } = {}) {
  const app = buildTestApp(
    createApp({ rollback: true, maxEntities: 256 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        physics2dPlugin({ backend: box2dForTests(), maxGroundChunks, settings: { gravityY: 600 } }),
      )
      .use(tilemapPlugin())
      .use(tilemapPhysics2dPlugin),
  );
  const { world } = app;
  const tilemaps = app.get(Tilemaps);
  const tileset = tilemaps.defineTileSet(tiles);
  const define = (chunks: Record<string, string[]>) =>
    tilemaps.define({ layers: [{ name: "walls", tileset, chunks }] });
  const maps = {
    hill: define({ "0,0": HILL, "1,0": HILL_RIGHT }),
    floor: define({ "0,0": FLOOR }),
  };
  return {
    app,
    world,
    tilemaps,
    maps,
    define,
    spawn(map: number, place: { x?: number; y?: number } = {}) {
      const { root, layers } = spawnTilemap(app, { map, ...place });
      return { root, layer: layers[0] as EntityId };
    },
    crate(x: number, y: number): EntityId {
      const e = world.spawn();
      addTransform(world, e, { x, y });
      world.add(e, Collider2D, box(6, 6));
      world.add(e, RigidBody2D, { fixedRotation: true });
      world.add(e, Velocity2D);
      return e;
    },
    giveBody(e: EntityId, type: number, vx = 0): void {
      world.add(e, Velocity2D, { vx });
      world.add(e, RigidBody2D, { type });
    },
    at: (e: EntityId) => world.get(e, Transform2D),
    /** What rays from above and from the left meet, to a tenth of a pixel. */
    look(x: number, y: number, size: number, filter = {}): string[] {
      const seen: string[] = [];
      const physics = app.get(Physics2D);
      for (let d = 1.5; d < size; d += 5) {
        for (const ray of [
          [x + d, y, x + d, y + size],
          [x, y + d, x + size, y + d],
        ] as const) {
          const hit = physics.raycast(...ray, filter);
          seen.push(hit ? [hit.x, hit.y, hit.nx, hit.ny].map((n) => n.toFixed(1)).join() : "-");
        }
      }
      return seen;
    },
  };
}

type Game = ReturnType<typeof game>;

type Place = Partial<Record<"x" | "y" | "rotation" | "scaleX" | "scaleY", number>>;
const places: [string, Place][] = [
  ["as it is", {}],
  ["turned", { rotation: 0.3 }],
  ["mirrored and stretched", { x: 900, scaleX: -1.5, scaleY: 2 }],
  ["upside down and turned", { y: 200, rotation: -0.2, scaleY: -1 }],
];

test.each(places)(
  "a layer that is %s is solid in the same places on its own and in a body",
  (_, place) => {
    const look = (inBody: boolean) => {
      const g = game();
      const { root, layer } = g.spawn(g.maps.hill);
      if (inBody) g.giveBody(root, BodyType.Static);
      // Solid before it gets there.
      g.app.step();
      g.world.set(root, Transform2D, place);
      g.app.step();
      expect(g.world.query(Collider2D).count() > 0).toBe(inBody);
      g.tilemaps.setCell(layer, 30, 0, WALL);
      g.app.step();
      return g.look(-200, -200, 1200);
    };
    const seen = look(false);
    expect(new Set(seen).size).toBeGreaterThan(50);
    expect(look(true)).toEqual(seen);
  },
);

const changes: [string, (g: Game, layer: EntityId, root: EntityId) => void][] = [
  ["a tile breaks", (g, layer) => g.tilemaps.setCell(layer, 3, 1, EMPTY)],
  [
    "the last tiles of a chunk break",
    (g, layer) => {
      for (const { x, y } of g.tilemaps.layer(layer).findCells({ source: 1 })) {
        if (x >= 32) g.tilemaps.setCell(layer, x, y, EMPTY);
      }
    },
  ],
  ["a tile comes where nothing was", (g, layer) => g.tilemaps.setCell(layer, 70, 1, WALL)],
  ["the changes are taken back", (g, layer) => g.tilemaps.reset(layer)],
  ["it moves", (g, _layer, root) => g.world.set(root, Transform2D, { x: 5, rotation: 0.1 })],
  ["it is stretched", (g, _layer, root) => g.world.set(root, Transform2D, { scaleX: 2 })],
  ["it shows another map", (g, layer) => g.world.set(layer, TileLayer, { map: g.maps.floor })],
  [
    "it shows another map, and a tile of that breaks",
    (g, layer) => {
      g.world.set(layer, TileLayer, { map: g.maps.floor });
      g.tilemaps.setCell(layer, 2, 4, EMPTY);
    },
  ],
  ["it is no layer any more", (g, layer) => g.world.remove(layer, TileLayer)],
  ["it is gone", (g, _layer, root) => g.world.destroyImmediate(root)],
  ["it gets a body", (g, _layer, root) => g.giveBody(root, BodyType.Static)],
];

test.each(changes)(
  "%s: a machine that is restored before the next step goes on the same",
  (_, change) => {
    const a = game();
    const { layer, root } = a.spawn(a.maps.hill);
    a.crate(40, 0);
    a.app.step();
    a.tilemaps.setCell(layer, 5, 1, EMPTY);
    a.app.stepN(3);
    const before = a.world.snapshot();
    const seenBefore = a.look(-50, -50, 800);
    change(a, layer, root);
    const changed = a.world.snapshot();
    /** Queries before the step, and the state after it. */
    const goOn = (g: Game) => {
      const now = g.look(-50, -50, 800);
      g.app.step();
      const next = g.look(-50, -50, 800);
      g.app.stepN(30);
      return { now, next, hash: g.world.stateHash() };
    };
    const expected = goOn(a);
    const b = game();
    b.world.restore(changed);
    expect(goOn(b)).toEqual(expected);
    // The prediction was wrong.
    a.world.restore(before);
    expect(a.look(-50, -50, 800)).toEqual(seenBefore);
    change(a, layer, root);
    expect(goOn(a)).toEqual(expected);
  },
);

test("a broken tile is open at once, also for a ray in the same step", () => {
  const g = game();
  const { layer } = g.spawn(g.maps.floor);
  g.app.step();
  const hit = () => g.app.get(Physics2D).raycast(24, 0, 24, 200);
  expect(hit()?.y).toBe(64);
  g.tilemaps.setCell(layer, 1, 4, EMPTY);
  expect(hit()).toBeNull();
});

test("the first solid tile where nothing was is there at once, also on a machine that is restored before the step", () => {
  const far = { x: 70 * SIZE, y: 0 };
  const edited = (options: { cell?: string; place?: Place; focusX?: number; off?: boolean }) => {
    const g = game();
    const { layer, root } = g.spawn(g.maps.floor, options.place);
    if (options.focusX !== undefined) {
      g.world.add(g.crate(options.focusX, 10), TileFocus, { chunks: 0 });
    }
    if (options.off) g.world.set(layer, TileLayer, { collision: false });
    g.app.step();
    g.tilemaps.setCell(layer, 70, 4, parseCell(options.cell ?? "1:0,0"));
    const [x, y] = [far.x + 8 + g.at(root).x, g.at(root).y];
    const seen = ({ app }: Game) => app.get(Physics2D).raycast(x, y, x, y + 100)?.y;
    const restored = game();
    restored.world.restore(g.world.snapshot());
    const now = seen(g);
    expect(seen(restored)).toBe(now);
    g.app.step();
    restored.app.step();
    expect(seen(g)).toBe(now);
    expect(restored.world.stateHash()).toBe(g.world.stateHash());
    return now;
  };
  expect(edited({})).toBe(64);
  expect(edited({ place: { x: 5, y: 7 } })).toBe(71);
  expect(edited({ focusX: far.x + 100 })).toBe(64);
  expect(edited({ focusX: 0 })).toBeUndefined();
  expect(edited({ off: true })).toBeUndefined();
  // A picture without collision.
  expect(edited({ cell: "1:1,1" })).toBeUndefined();
});

test("two layers can swap what they show where maxGroundChunks leaves no room for more", () => {
  const g = game({ maxGroundChunks: 3 });
  const wide = g.define({ "0,0": ["1:0,0"], "1,0": ["1:0,0"] });
  const layers = [g.spawn(g.maps.floor).layer, g.spawn(wide, { y: 500 }).layer];
  g.app.step();
  for (const [first, second] of [
    [wide, g.maps.floor],
    [g.maps.floor, wide],
  ]) {
    g.world.set(layers[0]!, TileLayer, { map: first });
    g.world.set(layers[1]!, TileLayer, { map: second });
    g.app.step();
    const seen = [0, 500].map((y) => g.app.get(Physics2D).raycast(520, y - 10, 520, y + 100)?.y);
    expect(seen).toEqual(first === wide ? [0, undefined] : [undefined, 500]);
  }
  // The same with cells, in one step: the last of a chunk makes room for the first of another.
  g.tilemaps.setCell(layers[1]!, 32, 0, EMPTY);
  g.tilemaps.setCell(layers[0]!, 70, 4, WALL);
  const seen = (x: number, y: number) => g.app.get(Physics2D).raycast(x, y - 10, x, y + 100)?.y;
  expect([seen(520, 500), seen(70 * SIZE + 8, 0)]).toEqual([undefined, 64]);
});

test.each([BodyType.Static, undefined])(
  "a layer that is drawn skewed is refused by name (body type %p)",
  (type) => {
    const g = game();
    const { root, layer } = g.spawn(g.maps.floor);
    const stretched = g.world.spawn();
    addTransform(g.world, stretched, { scaleX: 2 });
    if (type !== undefined) g.giveBody(stretched, type);
    g.world.relate(root, ChildOf, stretched);
    g.app.step();
    for (const rotation of [0.3, Math.PI / 2]) {
      g.world.set(root, Transform2D, { rotation });
      expect(() => g.app.step()).toThrow(`entity ${layer}: this tile layer is turned inside`);
    }
    // Turned by itself it is only stretched.
    g.world.set(root, Transform2D, { rotation: 0 });
    g.world.set(stretched, Transform2D, { rotation: 0.3 });
    g.app.step();
  },
);

test("a layer that shows a map again after another one, or none, has it without the old changes", () => {
  for (const other of [0, 1]) {
    const g = game();
    const { layer } = g.spawn(g.maps.floor);
    g.app.step();
    g.tilemaps.setCell(layer, 1, 4, EMPTY);
    g.app.step();
    g.world.set(layer, TileLayer, { map: other === 0 ? 0 : g.maps.hill });
    g.app.step();
    g.world.set(layer, TileLayer, { map: g.maps.floor });
    g.app.step();
    expect(g.tilemaps.layer(layer).get(1, 4)).toBe(WALL);
    expect(g.app.get(Physics2D).raycast(24, 0, 24, 200)?.y).toBe(64);
  }
});

/** For ledges in the cells from 0,4 to 2,6: the middle of the side that they are solid from, and where that faces. */
const ledges: [string, Place, readonly [number, number], readonly [number, number]][] = [
  ["", {}, [24, 64], [0, -1]],
  ["y", {}, [24, 112], [0, 1]],
  ["t", {}, [0, 88], [-1, 0]],
  ["tx", {}, [48, 88], [1, 0]],
  ["", { scaleX: -1 }, [-24, 64], [0, -1]],
  ["", { scaleY: -1 }, [24, -64], [0, 1]],
  ["y", { scaleY: -1 }, [24, -112], [0, -1]],
  ["t", { scaleX: -1 }, [0, 88], [1, 0]],
  ["", { rotation: Math.PI / 2 }, [-64, 24], [1, 0]],
  ["t", { rotation: Math.PI / 2, scaleY: -1 }, [88, 0], [0, -1]],
];

test.each(ledges)(
  "ledges flipped as %p in a layer at %p are solid from the side that is up in the picture",
  (flips, place, [x, y], [nx, ny]) => {
    // The upper half of a cell, and a whole one.
    for (const tile of ["1:2,0", "1:4,0"]) {
      for (const inBody of [false, true]) {
        const g = game();
        const row = `3*${tile}${flips}`;
        const { root } = g.spawn(g.define({ "0,0": ["", "", "", "", row, row, row] }));
        g.world.set(root, Transform2D, place);
        if (inBody) g.giveBody(root, BodyType.Static);
        g.app.step();
        /** Both ends and the result say how far in front of the ledges. */
        const ray = (from: number, to: number) => {
          const at = (d: number) => [x + d * nx, y + d * ny] as const;
          const hit = g.app.get(Physics2D).raycast(...at(from), ...at(to));
          if (!hit) return null;
          expect(hit.nx * nx + hit.ny * ny).toBeCloseTo(1);
          return Math.round((hit.x - x) * nx + (hit.y - y) * ny) + 0;
        };
        expect([ray(30, -60), ray(-4, -60), ray(-60, 30)]).toEqual([0, -16, null]);

        const shoot = (from: number, speed: number) => {
          const e = g.crate(x + from * nx, y + from * ny);
          g.world.set(e, RigidBody2D, { gravityScale: 0 });
          g.world.set(e, Velocity2D, { vx: speed * nx, vy: speed * ny });
          g.app.stepN(40);
          const at = g.at(e);
          g.world.destroyImmediate(e);
          return (at.x - x) * nx + (at.y - y) * ny;
        };
        expect(shoot(30, -150)).toBeCloseTo(6, 0);
        expect(shoot(-60, 150)).toBeCloseTo(40, 0);
      }
    }
  },
);

test("hits and contacts name the layer, and their tag the collision layer of the tile", () => {
  const g = game();
  const { layer } = g.spawn(g.maps.hill);
  const crate = g.crate(34 * SIZE + 8, -6);
  g.app.step();
  const hit = g.app.get(Physics2D).raycast(40, -50, 40, 50);
  const nameOf = (tag = -1) => g.tilemaps.layer(layer).tileset.collision[tag]?.name;
  expect([hit?.entity, nameOf(hit?.part?.tag)]).toEqual([layer, "walls"]);
  expect(tileLayerOf(g.world, hit!.entity)).toBe(layer);
  expect(tileLayerOf(g.world, crate)).toBeUndefined();
  const tags: number[] = [];
  g.app.onStepEvent(ContactBegin2D, (ev) => {
    expect([ev.a, ev.b]).toContain(layer);
    tags.push(ev.a === layer ? ev.tagA : ev.tagB);
  });
  g.world.set(crate, Transform2D, { x: 33 * SIZE + 8, y: 5 });
  g.app.stepN(20);
  expect(tags.map(nameOf)).toEqual(["ice"]);
});

test("a platform of tiles carries a crate, breaks under it, and stands still again without its body", () => {
  const g = game();
  const { layer, root } = g.spawn(g.maps.floor);
  const crate = g.crate(40, 64 - 6);
  g.app.stepN(5);
  // In the middle of a step, with a ray after it.
  g.giveBody(root, BodyType.Kinematic, 60);
  g.app.get(Physics2D).raycast(0, 0, 0, 200);
  g.app.stepN(60);
  expect(g.at(root).x).toBeCloseTo(60, 0);
  expect(g.at(crate).x).toBeGreaterThan(85);
  expect(g.at(crate).y).toBeCloseTo(64 - 6, 0);
  const hit = g.app.get(Physics2D).raycast(150, 0, 150, 200);
  expect(tileLayerOf(g.world, hit!.entity)).toBe(layer);
  expect(hit?.body).toBe(root);

  const before = g.world.snapshot();
  const breakAll = () => {
    for (let x = 0; x < 8; x++) g.tilemaps.setCell(layer, x, 4, EMPTY);
    g.app.stepN(30);
    return g.world.stateHash();
  };
  const broken = breakAll();
  expect(g.at(crate).y).toBeGreaterThan(90);
  g.world.restore(before);
  expect(breakAll()).toBe(broken);

  // What is no layer any more has no tiles, while the body lives on.
  g.world.restore(before);
  g.world.remove(layer, TileLayer);
  expect(g.world.query(Collider2D).count()).toBe(1);
  g.app.stepN(30);
  expect(g.at(crate).y).toBeGreaterThan(90);

  g.world.restore(before);
  g.world.remove(root, RigidBody2D);
  g.app.stepN(30);
  expect(g.world.query(Collider2D).count()).toBe(1);
  expect(g.at(crate).y).toBeCloseTo(64 - 6, 0);
});

test("a layer that is hung below a body moves with it", () => {
  const g = game();
  const { root } = g.spawn(g.maps.floor);
  g.app.step();
  const ship = g.world.spawn();
  addTransform(g.world, ship);
  g.giveBody(ship, BodyType.Kinematic, 60);
  g.world.relate(root, ChildOf, ship);
  g.app.stepN(60);
  const hit = g.app.get(Physics2D).raycast(-50, 70, 400, 70);
  expect(hit?.body).toBe(ship);
  expect(hit?.x).toBeCloseTo(60, 0);
});
