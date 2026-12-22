import type { EntityId } from "@takten/ecs";
import { Camera2D } from "@takten/camera";
import { AmbientLight2D } from "@takten/light2d";
import { mat2d } from "@takten/math";
import { defineEffect, ParticleEmitter, Particles, particlesPlugin } from "@takten/particles";
import {
  BlendMode,
  defineLayers,
  Material,
  RenderTarget2D,
  requireView2D,
  SortGroup,
  targetTexture,
  type DrawnPart,
} from "@takten/render";
import {
  InstancedMesh2D,
  Instances,
  Line2D,
  Polygon2D,
  Primitive2D,
  Shapes,
  shapesPlugin,
} from "@takten/shapes";
import { NineSlice, Parallax, Sprite, SpriteOutline, TilingSprite } from "@takten/sprite";
import { spawnTilemap, TileLayer, tilemapPlugin, Tilemaps } from "@takten/tilemap";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { pixiParticles, pixiShapes, pixiTilemap } from "../src/index";
import { check, shots } from "./report";
import { makeApp, type Scene, type SceneOptions } from "./scene";

const LAYERS = defineLayers("ground", "actors", "above", { name: "ui", space: "screen" });
const ACTORS = 1;
const ABOVE = 2;
const UI = 3;

const TILES = {
  grid: { shape: "square", width: 16, height: 16 },
  sources: {
    "1": {
      texture: "white",
      columns: 1,
      rows: 1,
      tiles: { "0,0": { alternatives: { "1": { tint: "#408060" } } } },
    },
  },
};

const SPARKS = defineEffect({
  max: 12,
  lifetime: 60,
  loop: false,
  bursts: [{ at: 0, count: 12 }],
  shape: { kind: "circle", radius: 30 },
  speed: 0,
  blend: "add",
  color: [{ t: 0, color: "#0a0804" }],
  textures: ["ball"],
});

const options = (extra: SceneOptions = {}): SceneOptions => ({
  layers: LAYERS,
  plugins: [
    shapesPlugin(),
    pixiShapes(),
    particlesPlugin(),
    pixiParticles(),
    tilemapPlugin({ files: { fetchText: () => Effect.succeed(JSON.stringify(TILES)) } }),
    pixiTilemap(),
  ],
  ...extra,
});

/** One of every kind that has its own way to say how large it is, around (x, y) of the world. */
async function oneOfEach(s: Scene, x: number, y: number) {
  const { world, app, assets } = s;
  const at = (dx: number, dy: number, more: object = {}) => {
    const e = world.spawn();
    addTransform(world, e, { x: x + dx, y: y + dy, ...more });
    return e;
  };
  const sprite = s.sprite("halves", x - 60, y - 40, 40, 60, ACTORS, {
    anchorX: 0.2,
    flipX: true,
    tint: 0x909090,
  });
  const slice = at(60, -40, { rotation: 0.5 });
  world.add(slice, Sprite, { texture: assets.texture("quad"), layer: ACTORS, tint: 0x909090 });
  world.add(slice, NineSlice, { width: 60, height: 30, left: 8, right: 8, top: 8, bottom: 8 });
  const polygon = at(0, 0, { rotation: 0.3 });
  const points = [-30, -10, 40, -20, 10, 30];
  world.add(polygon, Polygon2D, { pointCount: 3, points, layer: ACTORS, tint: 0x908020 });
  const box = at(-50, 50, { rotation: -0.4 });
  world.add(box, Primitive2D, { width: 50, height: 20, radius: 6, layer: ACTORS, tint: 0x2060c0 });
  const copies = new Instances(3);
  copies.set(0, 0, 0);
  copies.set(1, 30, 5, 0.5, 1.5);
  copies.set(2, 10, 25, 0, 0.5, 2);
  const instanced = at(40, 40);
  const instances = app.get(Shapes).addInstances("copies", copies);
  world.add(instanced, InstancedMesh2D, {
    instances,
    texture: assets.texture("white"),
    tint: 0xa040a0,
    layer: ACTORS,
  });
  const sparks = at(0, 10);
  const effect = app.get(Particles).effects.inline(SPARKS);
  world.add(sparks, ParticleEmitter, { effect, layer: ACTORS });
  const map = app.get(Tilemaps).define({
    layers: [
      {
        name: "tiles",
        tileset: "t.tileset.json",
        chunks: { "0,0": [".", ". 3*1:0,0/1", ". 1:0,0/1"] },
      },
    ],
  });
  await Effect.runPromise(assets.whenLoaded());
  const { root, layers } = spawnTilemap(app, { map, layer: ACTORS, x: x - 40, y: y - 20 });
  const tiles = layers[0] as EntityId;
  return { parts: { sprite, slice, polygon, box, instanced, sparks, tiles }, map: root };
}

const background = (s: Scene) => {
  // No colour reaches 255 with the light of the sparks on it: the sum would be cut off, and the mean wrong.
  s.sprite("quad", 200, 150, 900, 900, 0, { tint: 0x606060 });
  s.sprite("halves", 230, 150, 60, 60, ACTORS, { zIndex: -5, tint: 0x808080 });
  // In front of the group, in its layer and above it.
  s.sprite("white", 190, 130, 30, 12, ACTORS, { zIndex: 5, tint: 0x111111 });
  s.sprite("white", 220, 180, 30, 12, ABOVE, { tint: 0xeeeeee });
};

/** Whether a picture of 400 px width changes next to a value. */
function atEdge(data: Uint8ClampedArray, i: number): boolean {
  for (let y = -1; y <= 1; y++) {
    for (let x = -1; x <= 1; x++) {
      const next = data[i + 4 * (x + 400 * y)];
      if (next !== undefined && Math.abs(next - (data[i] as number)) > 8) return true;
    }
  }
  return false;
}

/**
 * Compares a picture with `alpha` of the solid one over the empty one: `inside` and `edges` are how many values are off
 * by more than rounding, away from every edge of the two and next to one.
 */
function offBy(
  faded: Uint8ClampedArray,
  solid: Uint8ClampedArray,
  empty: Uint8ClampedArray,
  alpha: number,
): { worst: number; inside: number; edges: number; changed: number } {
  let worst = 0;
  let inside = 0;
  let edges = 0;
  let changed = 0;
  for (let i = 0; i < faded.length; i++) {
    const [f, a, b] = [faded[i], solid[i], empty[i]] as [number, number, number];
    const off = Math.abs(f - (a * alpha + b * (1 - alpha)));
    worst = Math.max(worst, off);
    if (off > 2.5 && (atEdge(solid, i) || atEdge(empty, i))) edges++;
    else if (off > 2.5) inside++;
    if (a !== b) changed++;
  }
  return { worst: Number(worst.toFixed(2)), inside, edges, changed };
}

/**
 * A group that fades as one picture is the mean of the picture with it and the picture without it, at every pixel.
 * That is also right for additive parts and smooth edges, and wrong as soon as parts show through each other.
 */
async function fadesAsOne(
  name: string,
  extra: SceneOptions,
  prepare: (s: Scene) => void,
  /** With antialiasing a texture has slightly other edges than the canvas: the share that may be off. */
  share = 0,
) {
  const s = await makeApp(400, 300, options(extra));
  const { world } = s;
  background(s);
  world.set(s.camera, Transform2D, { x: 215, y: 140, rotation: 0.2 });
  world.setField(s.camera, Camera2D, "zoom", 1.3);
  const group = world.spawn();
  addTransform(world, group, { x: 0, y: 0 });
  world.add(group, SortGroup);
  const { parts, map } = await oneOfEach(s, 200, 150);
  const { tiles: _, ...others } = parts;
  for (const part of [map, ...Object.values(others)]) world.relate(part, ChildOf, group);
  world.add(parts.sprite, SpriteOutline, { color: 0x909090, width: 3 });
  // Every camera sees this one somewhere else.
  const far = s.sprite("ball", 300, 200, 40, 40, ACTORS);
  world.add(far, Parallax, { factorX: 0.5, factorY: 0.5 });
  world.add(far, SortGroup);
  prepare(s);
  await Effect.runPromise(s.assets.whenLoaded());
  const picture = async (alpha: number) => {
    for (const e of [group, far]) world.setField(e, SortGroup, "alpha", alpha);
    s.frame();
    s.frame();
    const p = await s.pixels();
    shots[`fade-${name}-${alpha}`] = p.png;
    return p.all();
  };
  const solid = await picture(1);
  const empty = await picture(0);
  const results = [];
  for (const alpha of [0.5, 0.2, 0.9])
    results.push(offBy(await picture(alpha), solid, empty, alpha));
  const again = offBy(await picture(1), solid, empty, 1);
  check(
    `fading group (${name}): the mean of the picture with it and without it`,
    results.every(
      ({ inside, edges, changed }) => inside === 0 && edges <= share * changed && changed > 10_000,
    ) && again.worst <= 1,
    { results, again },
  );
  return { s, group };
}

async function fadingGroups() {
  const { s, group } = await fadesAsOne("one view", {}, () => {});
  const stop = s.render.collectStats();
  const costs = [1, 0.5].map((alpha) => {
    s.world.setField(group, SortGroup, "alpha", alpha);
    s.frame();
    s.frame();
    const { passes, draws, targetBytes } = s.render.stats;
    return { alpha, passes, draws, targetBytes };
  });
  stop();
  check(
    "fading group: one more picture to draw into, and back",
    (costs[1]?.passes ?? 0) - (costs[0]?.passes ?? 0) === 2,
    costs,
  );
  // Pixi loses the canvas when a filter draws to a part of it.
  s.render.resize(420, 310, 1);
  s.frame();
  check(
    "fading group: the canvas can still change its size",
    s.canvas.width === 420,
    s.canvas.width,
  );
  s.dispose();

  const sharp = await fadesAsOne("pixel ratio 2", { dpr: 2 }, () => {});
  sharp.s.dispose();
  const smooth = await fadesAsOne("antialias", { antialias: true }, () => {}, 0.05);
  smooth.s.dispose();

  const split = await fadesAsOne("split screen and render target", {}, (view) => {
    const { world } = view;
    world.setField(view.camera, Camera2D, "viewportWidth", 0.5);
    const right = world.spawn();
    addTransform(world, right, { x: 190, y: 160 });
    world.add(right, Camera2D, { order: 1, viewportX: 0.5, viewportWidth: 0.5, zoom: 0.8 });
    const texture = targetTexture(view.assets, "map");
    const map = world.spawn();
    addTransform(world, map, { x: 200, y: 150 });
    world.add(map, Camera2D, { order: -5, zoom: 0.5 });
    world.add(map, RenderTarget2D, { texture, width: 100, height: 80 });
    view.sprite("target:map", 60, 250, 100, 80, UI);
  });
  split.s.dispose();

  const lit = await fadesAsOne("lit", {}, ({ world }) => {
    world.add(world.spawn(), AmbientLight2D, { color: 0x8090a0 });
  });
  lit.s.dispose();
}

interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** How many pixels the box of a part may be larger than its picture. */
const LOOSE = {
  sprite: 2,
  slice: 2,
  polygon: 20,
  box: 8,
  instanced: 20,
  sparks: 12,
  tiles: 30,
  label: 2,
  far: 8,
} as const;

/** Around every pixel that is not black. */
function boxOf(data: Uint8ClampedArray, width: number): Box {
  const box = { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity };
  for (let i = 0; i < data.length; i += 4) {
    if ((data[i] as number) + (data[i + 1] as number) + (data[i + 2] as number) < 6) continue;
    const x = (i / 4) % width;
    const y = Math.floor(i / 4 / width);
    box.left = Math.min(box.left, x);
    box.top = Math.min(box.top, y);
    box.right = Math.max(box.right, x + 1);
    box.bottom = Math.max(box.bottom, y + 1);
  }
  return box;
}

/** Where a part says it is, in pixels of the canvas. */
function boxOfPart({ render }: Scene, part: DrawnPart): Box {
  const { x, y, width, height } = part.bounds;
  const [view] = render.views;
  const onScreen = render.layers.defs[part.layer]?.space === "screen";
  const m =
    onScreen || !view
      ? part.matrix
      : mat2d.multiply(mat2d.identity(), requireView2D(view).matrix, part.matrix);
  const points = [
    [x, y],
    [x + width, y],
    [x, y + height],
    [x + width, y + height],
  ].map(([px, py]) => mat2d.transformPoint({ x: 0, y: 0 }, m, px as number, py as number));
  return {
    left: Math.min(...points.map((p) => p.x)),
    top: Math.min(...points.map((p) => p.y)),
    right: Math.max(...points.map((p) => p.x)),
    bottom: Math.max(...points.map((p) => p.y)),
  };
}

/** `drawnParts` against the pixels: every entity alone on black, and the box around what is not black. */
async function partsAreWhereTheyAreDrawn() {
  const s = await makeApp(400, 300, options());
  const { world, render } = s;
  world.set(s.camera, Transform2D, { x: 190, y: 160, rotation: 0.35 });
  world.setField(s.camera, Camera2D, "zoom", 1.2);
  const { parts } = await oneOfEach(s, 200, 150);
  const label = s.sprite("white", 350, 20, 60, 20, UI);
  const far = s.sprite("ball", 100, 60, 40, 40, ACTORS);
  world.add(far, Parallax, { factorX: 0.5, factorY: 0.5 });
  const all = { ...parts, label, far };
  const rows: object[] = [];
  let good = true;
  const components = [Sprite, Polygon2D, Primitive2D, InstancedMesh2D, ParticleEmitter, TileLayer];
  const only = (shown: EntityId) => {
    for (const e of Object.values(all)) {
      for (const def of components) {
        if (world.has(e, def)) world.setField(e, def as typeof Sprite, "visible", e === shown);
      }
    }
  };
  for (const [kind, e] of Object.entries(all)) {
    only(e);
    s.frame();
    s.frame();
    const p = await s.pixels();
    shots[`parts-${kind}`] = p.png;
    const drawn = boxOf(p.all(), 400);
    const listed = render.drawnParts();
    const found = render.drawnPartsOf(e);
    const says = found[0] && boxOfPart(s, found[0]);
    // The box of a turned box is larger than the picture, and particles and tiles have room around them.
    const near = (a: number, b: number) => a - b < 2 && b - a < LOOSE[kind as keyof typeof all];
    const ok =
      listed.length === 1 &&
      found.length === 1 &&
      listed[0]?.entity === e &&
      says !== undefined &&
      near(says.left, drawn.left) &&
      near(says.top, drawn.top) &&
      near(drawn.right, says.right) &&
      near(drawn.bottom, says.bottom);
    good &&= ok;
    rows.push({ kind, ok, drawn, says, listed: listed.length });
  }
  check("drawn parts: each one is where its pixels are", good, rows);
  s.dispose();
}

async function partsForPicking() {
  const s = await makeApp(400, 300, options());
  const { world, render } = s;
  const endless = s.sprite("quad", 0, 0, 64, 64, 0);
  world.add(endless, TilingSprite, { width: 0, height: 0 });
  const front = s.sprite("white", 100, 100, 50, 50, ACTORS, { zIndex: 3 });
  const back = s.sprite("white", 110, 110, 50, 50, ACTORS, { zIndex: 1 });
  world.add(front, SpriteOutline, { width: 4 });
  const over = s.sprite("white", 120, 100, 50, 50, UI);
  // Two arms with nothing between them.
  const bent = world.spawn();
  addTransform(world, bent, { x: 300, y: 200 });
  const arms = [-60, 40, 0, -40, 60, 40];
  world.add(bent, Line2D, { pointCount: 3, points: arms, width: 6, layer: ABOVE, zIndex: 1 });
  const triangle = world.spawn();
  addTransform(world, triangle, { x: 200, y: 100 });
  const points = [0, 0, 60, 0, 0, 60];
  world.add(triangle, Polygon2D, { pointCount: 3, points, layer: ABOVE });
  const away = s.sprite("halves", 5000, 100, 32, 48, ACTORS);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const order = render.drawnParts().map(({ entity }) => entity);
  const [shape] = render.drawnPartsOf(triangle);
  const [line] = render.drawnPartsOf(bent);
  const hits = [
    shape?.hit?.(10, 10),
    !shape?.hit?.(50, 50),
    line?.hit?.(30, 0),
    !line?.hit?.(0, 20),
    !line?.hit?.(40, 0),
    line?.hit?.(40, 0, 8),
  ];
  const [hidden] = render.drawnPartsOf(away);
  // It is followed while nobody sees it.
  world.setField(away, Transform2D, "x", 6000);
  s.frame();
  s.frame();
  const [later] = render.drawnPartsOf(away);
  world.destroyImmediate(back);
  const gone = render.drawnPartsOf(back);
  check(
    "drawn parts: back to front, without outlines and endless tilings, and those out of view when asked",
    JSON.stringify(order) === JSON.stringify([back, front, triangle, bent, over]) &&
      hits.every((hit) => hit === true) &&
      hidden?.matrix.tx === 5000 &&
      hidden.bounds.width === 16 &&
      later?.matrix.tx === 6000 &&
      gone.length === 0,
    { order, expected: [back, front, triangle, bent, over], hits, hidden, later, gone },
  );
  s.dispose();
}

/** The editor shows the scene and the running game on one page, and each comes and goes without the other. */
async function twoRenderers() {
  const draw = (s: Scene, count: number) => {
    for (let i = 0; i < count; i++) {
      const e = s.sprite("white", 20 + i * 30, 100, 20, 20, ACTORS);
      // Every change of blending is a batch.
      if (i % 2) s.world.add(e, Material, { blend: BlendMode.Multiply });
      s.render.debug.line(0, i * 10, 400, i * 10);
    }
  };
  const stays = await makeApp(400, 300, options());
  draw(stays, 10);
  await Effect.runPromise(stays.assets.whenLoaded());
  stays.frame();
  stays.frame();
  // Building the layer again takes batches out of Pixi's pool, which still knows them.
  draw(stays, 11);
  stays.frame();
  stays.frame();
  const before = (await stays.pixels()).at(20, 100);
  const goes = await makeApp(400, 300, options());
  draw(goes, 4);
  await Effect.runPromise(goes.assets.whenLoaded());
  goes.frame();
  goes.frame();
  goes.dispose();
  draw(stays, 12);
  stays.frame();
  stays.frame();
  const after = (await stays.pixels()).at(20, 100);
  check("two renderers on a page: one goes, the other keeps drawing", after[0] === 255, {
    before,
    after,
  });
  stays.dispose();
}

export const GROUP_SUITES: Record<string, () => Promise<unknown>> = {
  "group-fade": fadingGroups,
  "two-renderers": twoRenderers,
  "parts-where": partsAreWhereTheyAreDrawn,
  "parts-picking": partsForPicking,
};
