import type { EntityId } from "@takten/ecs";
import { Camera2D } from "@takten/camera";
import { AmbientLight2D, PointLight2D, SpriteNormal } from "@takten/light2d";
import { defineLayers, RenderTarget2D, SortGroup, SortOrigin, targetTexture } from "@takten/render";
import { Parallax } from "@takten/sprite";
import { spawnTilemap, tilemapPlugin, Tilemaps } from "@takten/tilemap";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";
import { Effect } from "effect";
import type { Container } from "pixi.js";

import { pixiTilemap, type PixiRender } from "../src/index";
import { check, close, shots } from "./report";
import { makeApp, type Scene } from "./scene";

const LAYERS = defineLayers(
  "ground",
  { name: "actors", space: "world", sort: "y" },
  { name: "ui", space: "screen" },
);
const ACTORS = 1;
const UI = 2;
const BROWN = [128, 64, 0];
const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const BLUE = [0, 0, 255];
const hex = ([r, g, b]: readonly number[]) =>
  ((r as number) << 16) | ((g as number) << 8) | (b as number);

/** Stands at (x, y): a body, and a face with a higher zIndex. No zIndex of its own. */
function character(s: Scene, x: number, y: number, body: readonly number[]): EntityId {
  const root = s.world.spawn();
  addTransform(s.world, root, { x, y });
  s.world.add(root, SortGroup);
  const parts = [
    s.sprite("white", 0, -20, 30, 40, ACTORS, { tint: hex(body) }),
    s.sprite("white", 0, -30, 12, 12, ACTORS, { tint: hex(BLUE), zIndex: 1 }),
  ];
  for (const part of parts) s.world.relate(part, ChildOf, root);
  return root;
}

const TREES = {
  grid: { shape: "square", width: 16, height: 16 },
  sources: {
    "1": {
      texture: "white",
      columns: 1,
      rows: 1,
      tiles: { "0,0": { alternatives: { "1": { tint: "#804000" } } } },
    },
  },
};
const tiles = () => [
  tilemapPlugin({ files: { fetchText: () => Effect.succeed(JSON.stringify(TREES)) } }),
  pixiTilemap(),
];

async function spawnTiles(s: Scene, rows: readonly string[]) {
  const map = s.app.get(Tilemaps).define({
    layers: [
      { name: "trees", tileset: "trees.tileset.json", ySort: true, chunks: { "0,0": rows } },
    ],
  });
  await Effect.runPromise(s.assets.whenLoaded());
  return spawnTilemap(s.app, { map, layer: ACTORS });
}

/** Whether Pixi has to go through a layer again in the next draw. */
function watchRebuilds(s: Scene, layer: number): () => boolean {
  let rebuilt = false;
  (s.render as PixiRender).addSync(({ layers }) => ({
    update() {},
    beforeView() {
      const { renderGroup } = layers[layer] as Container;
      rebuilt ||= renderGroup?.structureDidChange === true;
    },
    dispose() {},
  }));
  return () => {
    const was = rebuilt;
    rebuilt = false;
    return was;
  };
}

async function behindAndInFront() {
  const s = await makeApp(400, 300, { layers: LAYERS, plugins: tiles() });
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  // The foot of the tree is at its lower edge, y = 200, like that of the row of tiles.
  const tree = s.sprite("white", 100, 150, 40, 100, ACTORS, { tint: hex(BROWN) });
  s.world.add(tree, SortOrigin, { offsetY: 8 });
  await spawnTiles(s, [...Array.from({ length: 12 }, () => "."), "16*. 4*1:0,0/1"]);
  const heroes = [character(s, 100, 0, RED), character(s, 288, 0, RED)];
  // A second camera draws the same place into a picture.
  const texture = targetTexture(s.assets, "map");
  const cam = s.world.spawn();
  addTransform(s.world, cam, { x: 100, y: 190 });
  s.world.add(cam, Camera2D, { order: -5 });
  s.world.add(cam, RenderTarget2D, { texture, width: 64, height: 64 });
  s.sprite("target:map", 32, 32, 64, 64, UI);
  const rows: unknown[] = [];
  for (const [y, inFront] of [
    [195, false],
    [214, true],
  ] as const) {
    for (const e of heroes) s.world.setField(e, Transform2D, "y", y);
    await Effect.runPromise(s.assets.whenLoaded());
    s.frame();
    s.frame();
    const p = await s.pixels();
    shots[`order-${inFront ? "front" : "behind"}`] = p.png;
    const got = [p.at(100, y - 5), p.at(288, y - 2), p.at(32, 32 + (y - 5 - 190))];
    const want = inFront ? [RED, RED, RED] : [BROWN, BROWN, BROWN];
    // In front, the lower part of the hero is below the tiles and the tree.
    const overlap = [p.at(108, 197), p.at(296, 197)];
    const wantOverlap = inFront ? [RED, RED] : [BROWN, BROWN];
    rows.push({ y, got, overlap });
    if (!close(got, want) || !close(overlap, wantOverlap)) {
      check("sort by y: behind and in front of a tree and of a row of tiles", false, rows);
      s.dispose();
      return;
    }
  }
  check(
    "sort by y: behind and in front of a tree and of a row of tiles, for every camera",
    true,
    rows,
  );
  s.dispose();
}

async function groupsStayWhole() {
  const s = await makeApp(400, 300, { layers: LAYERS });
  const back = character(s, 100, 100, RED);
  character(s, 110, 101, GREEN);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  // The face of the one behind has a higher zIndex than the body in front of it.
  const near = (await s.pixels()).at(99, 70);
  s.world.setField(back, SortGroup, "zIndex", 1);
  s.frame();
  const raised = (await s.pixels()).at(99, 70);
  check(
    "sort group: the one in front covers all of the other, a higher zIndex lifts all of it",
    close([near, raised], [GREEN, BLUE]),
    { near, raised },
  );
  s.dispose();
}

async function stillOrderCostsNothing() {
  const s = await makeApp(400, 300, { layers: LAYERS });
  const rebuilt = watchRebuilds(s, ACTORS);
  const movers = Array.from({ length: 100 }, (_, i) =>
    s.sprite("white", i * 4, i * 2, 8, 8, ACTORS),
  );
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  rebuilt();
  for (const e of movers)
    s.world.setField(e, Transform2D, "y", s.world.getField(e, Transform2D, "y") + 1.5);
  // Frames show the step before the last one.
  s.frame();
  s.frame();
  const together = rebuilt();
  s.world.setField(movers[0] as EntityId, Transform2D, "y", 50.1);
  s.frame();
  s.frame();
  const crossing = rebuilt();
  check("sort by y: moving makes Pixi rebuild only when the order changes", !together && crossing, {
    together,
    crossing,
  });
  s.dispose();
}

async function normalsFollowTheOrder() {
  const at: number[][][] = [];
  for (const withDome of [false, true]) {
    const s = await makeApp(400, 300, { layers: LAYERS });
    s.render.setQuality("high");
    // The dome comes first by slot and stands lower down in the second scene's order, but behind the wall by y.
    const wall = s.sprite("white", 200, 160, 100, 100, ACTORS, { tint: 0x808080 });
    const dome = s.sprite("white", 200, 150, 80, 80, ACTORS, { tint: 0x808080 });
    s.world.add(dome, SpriteNormal, { texture: s.assets.texture("dome"), strength: 1 });
    if (!withDome) s.world.set(dome, Transform2D, { x: 1000 });
    void wall;
    s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x101010 });
    const lamp = s.world.spawn();
    addTransform(s.world, lamp, { x: 60, y: 160 });
    s.world.add(lamp, PointLight2D, { range: 400, height: 40 });
    await Effect.runPromise(s.assets.whenLoaded());
    s.frame();
    s.frame();
    const p = await s.pixels();
    shots[`order-normals-${withDome}`] = p.png;
    at.push([p.at(170, 150), p.at(230, 150), p.at(200, 120)]);
    s.dispose();
  }
  check(
    "sort by y: a normal map behind a wall does not light the wall",
    close(at[0] as number[][], at[1] as number[][]),
    at,
  );
}

async function cullsWhatNobodySees() {
  const s = await makeApp(400, 300);
  // A 4000 x 3000 world on a canvas of 400 x 300.
  for (let i = 0; i < 2000; i++)
    s.sprite("white", ((i * 733) % 4000) - 1800, ((i * 431) % 3000) - 1350, 16, 16);
  await Effect.runPromise(s.assets.whenLoaded());
  const stop = s.render.collectStats();
  s.frame();
  s.frame();
  const { drawn, culled, vertices } = s.render.stats;
  const all = drawn + culled;
  // The canvas and 32 px around it, and half a sprite's diagonal.
  const share = ((400 + 87) * (300 + 87)) / (4000 * 3000);
  check(
    "culling: 2000 sprites in ten by ten views cost as much as those in view",
    all === 2000 && vertices === drawn * 6 && Math.abs(drawn / 2000 - share) < share / 3,
    { drawn, culled, vertices, share },
  );

  // A second camera far away, as a picture on the first one.
  const texture = targetTexture(s.assets, "far");
  const cam = s.world.spawn();
  addTransform(s.world, cam, { x: 5000, y: 5000 });
  s.world.add(cam, Camera2D, { order: -5 });
  s.world.add(cam, RenderTarget2D, { texture, width: 64, height: 64 });
  s.sprite("quad", 5000, 5000, 64, 64, 1);
  s.sprite("target:far", 32, 32, 64, 64, 3);
  s.frame();
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  const corners = [p.at(16, 16), p.at(48, 16)];
  check("culling: what only another camera sees is there", close(corners, [RED, GREEN]), corners);
  stop();
  s.dispose();
}

async function cullsAtTheEdge() {
  const s = await makeApp(400, 300);
  const rebuilt = watchRebuilds(s, 1);
  // 400 long, turned around one end that is far outside: only its tip reaches into the canvas.
  const bar = s.sprite("white", -300, 150, 400, 20, 1, { anchorX: 0 });
  const edge = s.sprite("white", -60, 30, 16, 16, 1);
  const missing: object[] = [];
  await Effect.runPromise(s.assets.whenLoaded());
  for (let degrees = -50; degrees <= 50; degrees += 5) {
    const angle = (degrees * Math.PI) / 180;
    s.world.setField(bar, Transform2D, "rotation", angle);
    s.frame();
    s.frame();
    const x = -300 + Math.cos(angle) * 390;
    const y = 150 + Math.sin(angle) * 390;
    if (x < 3 || y < 3 || y > 297) continue;
    const got = (await s.pixels()).at(x, y);
    if (!close([got], [[255, 255, 255]])) missing.push({ degrees, x, y, got });
  }
  check(
    "culling: a long turned sprite is there as long as its tip is",
    missing.length === 0,
    missing,
  );

  // Between the edge where sprites come and the one where they go, nothing changes.
  s.world.setField(edge, Transform2D, "x", -20);
  s.frame();
  s.frame();
  rebuilt();
  for (const x of [-50, -30, -60, -35, -55, -50]) {
    s.world.setField(edge, Transform2D, "x", x);
    s.frame();
  }
  const trembling = rebuilt();
  s.world.setField(edge, Transform2D, "x", -200);
  s.frame();
  s.frame();
  check(
    "culling: trembling at the edge does not rebuild the layer, leaving does",
    !trembling && rebuilt(),
    { trembling },
  );
  s.dispose();
}

/** Moving sprites in a layer sorted by z or y, with or without rows of trees between them. */
export async function crowd() {
  const rows: object[] = [];
  for (const [count, trees, sort] of [
    [500, false, "z"],
    [500, false, "y"],
    [500, true, "y"],
    [2000, false, "z"],
    [2000, false, "y"],
  ] as const) {
    const layers = defineLayers("ground", { name: "actors", space: "world", sort });
    const s = await makeApp(844, 390, { layers, plugins: tiles() });
    const row = "32*1:0,0/1";
    if (trees) {
      await spawnTiles(
        s,
        Array.from({ length: 32 }, (_, i) => (i % 3 ? "." : row)),
      );
    }
    const sprites = Array.from({ length: count }, (_, i) =>
      s.sprite("white", (i * 67) % 844, (i * 31) % 390, 16, 16, ACTORS),
    );
    await Effect.runPromise(s.assets.whenLoaded());
    let step = 0;
    /** Mean of 300 frames, because clocks of browsers are coarse. */
    const measure = () => {
      let total = 0;
      for (let f = 0; f < 360; f++) {
        step++;
        sprites.forEach((e, i) =>
          s.world.setField(e, Transform2D, "y", (i * 31 + step * ((i % 5) + 1)) % 390),
        );
        s.app.step();
        const start = performance.now();
        s.app.frame(0);
        if (f >= 60) total += performance.now() - start;
      }
      return Number((total / 300).toFixed(3));
    };
    const ms = measure();
    const stop = s.render.collectStats();
    const msWithStats = measure();
    const { draws, vertices } = s.render.stats;
    stop();
    rows.push({ count, trees, sort, draws, vertices, ms, msWithStats });
    s.dispose();
  }
  return rows;
}

/** What tools pay for asking: 3900 sprites and 100 with a `Parallax`. Milliseconds. */
export async function askingForParts() {
  const s = await makeApp(844, 390);
  const all = Array.from({ length: 4000 }, (_, i) => {
    const e = s.sprite("white", (i * 67) % 1600, (i * 31) % 780, 16, 16, 1);
    if (i % 40 === 0) s.world.add(e, Parallax, { factorX: 0.5 });
    return e;
  });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const time = (ask: () => void) => {
    let total = 0;
    for (let i = 0; i < 20; i++) {
      s.app.frame(0);
      const start = performance.now();
      ask();
      total += performance.now() - start;
    }
    return Number((total / 20).toFixed(3));
  };
  const parts = {
    all: time(() => s.render.drawnParts()),
    everyEntity: time(() => all.forEach((e) => s.render.drawnPartsOf(e))),
    oneEntity: time(() => s.render.drawnPartsOf(all[0] as EntityId)),
  };
  s.dispose();
  return parts;
}

async function tileFrameBoundary() {
  const s = await makeApp(32, 32, { layers: LAYERS, plugins: [tilemapPlugin(), pixiTilemap()] });
  try {
    const maps = s.app.get(Tilemaps);
    const frames = [
      { tile: [0, 0], seconds: 0.125 },
      { tile: [1, 0], seconds: 0.125 },
    ] as const;
    const tileset = maps.defineTileSet({
      grid: { shape: "square", width: 8, height: 8 },
      sources: {
        1: {
          texture: "halves",
          columns: 2,
          rows: 2,
          tiles: {
            "0,0": { animation: { frames, timing: "inclusiveMilliseconds" } },
            "1,0": { animation: { frames } },
          },
        },
      },
    });
    const map = maps.define({
      layers: [{ name: "loops", tileset, chunks: { "0,0": ["1:0,0 1:1,0"] } }],
    });
    await Effect.runPromise(s.assets.whenLoaded());
    spawnTilemap(s.app, { map, layer: ACTORS });
    s.app.stepN(90);
    const samples = [];
    for (const delta of [0, 0.001]) {
      s.app.frame(delta);
      const pixels = await s.pixels();
      samples.push(pixels.at(4, 4), pixels.at(12, 4));
    }
    check(
      "Tiled and continuous tiles at 1500 and 1501 ms",
      close(samples, [GREEN, RED, RED, RED]),
      samples,
    );
  } finally {
    s.dispose();
  }
}

export const ORDER_SUITES: Record<string, () => Promise<unknown>> = {
  "order-tile-time": tileFrameBoundary,
  "order-y": behindAndInFront,
  "order-groups": groupsStayWhole,
  "order-still": stillOrderCostsNothing,
  "order-normals": normalsFollowTheOrder,
  "cull-many": cullsWhatNobodySees,
  "cull-edge": cullsAtTheEdge,
};
