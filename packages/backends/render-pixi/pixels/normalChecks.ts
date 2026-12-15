import type { EntityId } from "@takten/ecs";
import { Animations, animationPlugin, SkinnedMesh2D, spawnBone } from "@takten/animation";
import { compileSkin } from "@takten/animation/documents";
import type { PublishedAssets } from "@takten/build/runtime";
import { AmbientLight2D, DirectionalLight2D, PointLight2D, SpriteNormal } from "@takten/light2d";
import type { QualityTier } from "@takten/render";
import { NineSlice, Sprite, TilingSprite } from "@takten/sprite";
import {
  createLayer,
  EMPTY,
  packCell,
  spawnTilemap,
  tilemapPlugin,
  Tilemaps,
  TRANSPOSE,
  withChanges,
  writeTilemap,
  type TilemapLayer,
  type TileSetDef,
} from "@takten/tilemap";
import { addTransform, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { pixiSkinnedMeshes, pixiTilemap } from "../src/index";
import { SLOPES } from "./images";
import { check, median, shots } from "./report";
import { makeApp, type Scene, type SceneOptions } from "./scene";

export const PLUGINS = [tilemapPlugin(), pixiTilemap(), animationPlugin(), pixiSkinnedMeshes()];
const HEIGHT = 0.5;
/** Low enough that nothing reaches the limit of `LightExposure2D`. */
const ENERGY = 0.5;

/** Red light comes from the right and green light from above, so that a colour tells the direction of a surface. */
function suns({ world }: Scene): void {
  world.add(world.spawn(), AmbientLight2D, { color: 0 });
  for (const [color, rotation] of [
    [0xff0000, Math.PI],
    [0x00ff00, Math.PI / 2],
  ] as const) {
    const sun = world.spawn();
    addTransform(world, sun, { rotation });
    world.add(sun, DirectionalLight2D, { color, height: HEIGHT, energy: ENERGY });
  }
}

/** What `suns` make of a white surface with this slope in the world, y down. */
function litBy(x: number, y: number): number[] {
  const z = Math.sqrt(1 - x * x - y * y);
  const length = Math.hypot(1 - HEIGHT, HEIGHT);
  const towards = (along: number) =>
    Math.max(0, 1 + (along * (1 - HEIGHT) + (z - 1) * HEIGHT) / length);
  return [towards(x) * ENERGY * 255, towards(-y) * ENERGY * 255, 0];
}

const turned = ([x, y]: readonly number[], angle: number): [number, number] => [
  (x as number) * Math.cos(angle) - (y as number) * Math.sin(angle),
  (x as number) * Math.sin(angle) + (y as number) * Math.cos(angle),
];

/** Of a tile or picture, y down. */
const slope = (tile: number): [number, number] => {
  const [right, up] = SLOPES[tile] as readonly [number, number];
  return [right, -up];
};

const near = (a: readonly number[][], b: readonly number[][]): boolean =>
  a.every((c, i) => c.every((v, k) => Math.abs(v - ((b[i] as number[])[k] as number)) <= 5));

const rounded = (colors: readonly number[][]) => colors.map((c) => c.map(Math.round));

export type Cell = readonly [x: number, y: number, cell: number];

export function tiles(s: Scene, def: TileSetDef, layers: readonly (readonly Cell[])[], at: object) {
  const maps = s.app.get(Tilemaps);
  const tileset = maps.defineTileSet(def);
  const filled = layers.map((cells, i): TilemapLayer =>
    withChanges(
      createLayer(`layer${i}`, tileset),
      cells.map(([x, y, after]) => ({ x, y, before: EMPTY, after })),
    ),
  );
  return spawnTilemap(s.app, { map: maps.define(writeTilemap({ layers: filled })), ...at });
}

async function shown(s: Scene, shot: string) {
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  shots[shot] = p.png;
  return p;
}

/** All eight ways to turn a tile, for both tiles of the atlas, in a layer that is turned as well. */
async function tileTransforms(tier: QualityTier) {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const grid = { shape: "square", width: 16, height: 16 } as const;
  for (const [name, angle] of [
    ["straight", 0],
    ["turned", 0.5],
  ] as const) {
    const s = await makeApp(400, 300, { plugins: PLUGINS, published });
    s.render.setQuality(tier);
    suns(s);
    const cells = [0, 1].flatMap((column) =>
      Array.from({ length: 8 }, (_, transform): Cell => [
        transform,
        column,
        packCell({ source: 1, column, row: 0, transform }),
      ]),
    );
    const def = {
      grid,
      sources: { 1: { texture: "pair.png", normal: "slopes.png", columns: 2, rows: 1 } },
    };
    const { root } = tiles(s, def, [cells], { x: 80, y: 40 });
    s.world.set(root, Transform2D, { rotation: angle, scaleX: 2, scaleY: 2 });
    const p = await shown(s, `normals-tiles-${name}-${tier}`);
    const got: number[][] = [];
    const want: number[][] = [];
    for (const [x, y] of cells) {
      const [left, top] = turned([x * 32 + 16, y * 32 + 16], angle);
      got.push(p.at(Math.round(80 + left), Math.round(40 + top)));
      let [right, down] = slope(y);
      if (x & TRANSPOSE) [right, down] = [down, right];
      want.push(litBy(...turned([x & 1 ? -right : right, x & 2 ? -down : down], angle)));
    }
    check(
      `${tier}: normals turn with flipped and transposed tiles, ${name} layer`,
      near(got, want),
      {
        got,
        want: rounded(want),
      },
    );
    s.dispose();
  }
}

/** A flat tile above hides the slope, but not through its hole. */
async function tilesCover(tier: QualityTier) {
  const s = await makeApp(400, 300, { plugins: PLUGINS });
  s.render.setQuality(tier);
  suns(s);
  const cell = (source: number) => packCell({ source, column: 0, row: 0 });
  const def = {
    grid: { shape: "square", width: 16, height: 16 },
    sources: {
      1: { texture: "pair", normal: "slopes", columns: 2, rows: 1 },
      2: { texture: "frame", columns: 1, rows: 1 },
    },
  } as const;
  const { root } = tiles(s, def, [[[0, 0, cell(1)]], [[0, 0, cell(2)]]], { x: 100, y: 50 });
  s.world.set(root, Transform2D, { scaleX: 8, scaleY: 8 });
  const p = await shown(s, `normals-cover-${tier}`);
  const got = [p.at(164, 114), p.at(112, 114)];
  const want = [litBy(...slope(0)), litBy(0, 0)];
  check(`${tier}: a tile without a normal map covers one that has one`, near(got, want), {
    got,
    want: rounded(want),
  });
  s.dispose();
}

const PATCH = compileSkin(
  {
    vertices: {
      a: { x: -8, y: -8, u: 0, v: 0, bones: { tip: 1 } },
      b: { x: 8, y: -8, u: 0.5, v: 0, bones: { tip: 1 } },
      c: { x: 8, y: 8, u: 0.5, v: 1, bones: { tip: 1 } },
      d: { x: -8, y: 8, u: 0, v: 1, bones: { tip: 1 } },
    },
    triangles: { upper: "a b c", lower: "a c d" },
  },
  "patch",
);

/** Pictures with a `SpriteNormal` that are not tiles. Returns where each is, and the slope it has in the world. */
function pictures(s: Scene): { x: number; y: number; slope: [number, number] }[] {
  const { world, assets } = s;
  const normal = (e: EntityId) =>
    world.add(e, SpriteNormal, { texture: assets.texture("slopes.png") });
  const picture = (x: number, y: number, extra: object = {}) => {
    const e = s.sprite("pair.png", x, y, 64, 32, 0, extra);
    normal(e);
    return e;
  };
  const [right, down] = slope(0);
  picture(60, 40);
  picture(160, 40, { flipX: true });
  world.set(picture(260, 40), Transform2D, { rotation: 2, scaleX: 3 });
  const panel = picture(80, 130);
  world.add(panel, NineSlice, { width: 60, height: 40, left: 4, top: 4, right: 4, bottom: 4 });
  const body = world.spawn();
  addTransform(world, body, { x: 260, y: 130, scaleX: 4, scaleY: 4 });
  // Only the bone turns.
  world.setField(spawnBone(world, { name: "tip", parent: body }), Transform2D, "rotation", 1.3);
  const skinned = world.spawn();
  addTransform(world, skinned);
  const skin = s.app.get(Animations).defineSkin("patch", PATCH);
  const texture = assets.texture("pair.png");
  world.add(skinned, SkinnedMesh2D, { skin, texture, skeleton: body });
  normal(skinned);
  return [
    { x: 46, y: 40, slope: [right, down] },
    { x: 174, y: 40, slope: [-right, down] },
    {
      x: Math.round(260 + turned([-24, 0], 2)[0]),
      y: Math.round(40 + turned([-24, 0], 2)[1]),
      slope: turned([right, down], 2),
    },
    { x: 50, y: 130, slope: [right, down] },
    { x: 260, y: 130, slope: turned([right, down], 1.3) },
  ];
}

async function pictureNormals(tier: QualityTier) {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const s = await makeApp(400, 300, { plugins: PLUGINS, published });
  s.render.setQuality(tier);
  suns(s);
  const places = pictures(s);
  const p = await shown(s, `normals-pictures-${tier}`);
  const got = places.map(({ x, y }) => p.at(x, y));
  const want = places.map((place) => litBy(...place.slope));
  check(`${tier}: normals turn with sprites, nine-slices and the bones of skins`, near(got, want), {
    got,
    want: rounded(want),
  });
  s.dispose();
}

/** A floor that goes on for ever, and one that is turned and mirrors every second picture. */
async function tilingNormals(tier: QualityTier) {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const compare = async (
    name: string,
    tiling: Partial<Record<"width" | "height" | "scaleX" | "scaleY", number>> & { mirror: boolean },
    angle: number,
    places: readonly { x: number; y: number; slope: readonly [number, number] }[],
  ) => {
    const s = await makeApp(400, 300, { published });
    s.render.setQuality(tier);
    suns(s);
    const e = s.sprite("pair.png", 200, 150, 32, 32);
    s.world.set(e, Transform2D, { rotation: angle });
    const { mirror, ...shape } = tiling;
    s.world.add(e, TilingSprite, { ...shape, mirrorX: mirror, mirrorY: mirror });
    s.world.add(e, SpriteNormal, { texture: s.assets.texture("slopes.png") });
    const p = await shown(s, `normals-tiling-${name}-${tier}`);
    const got = places.map(({ x, y }) => {
      const [right, down] = turned([x, y], angle);
      return p.at(Math.round(200 + right), Math.round(150 + down));
    });
    const want = places.map((place) => litBy(...turned(place.slope, angle)));
    check(`${tier}: normals of a tiling, ${name}`, near(got, want), { got, want: rounded(want) });
    s.dispose();
  };
  const [first, second] = [slope(0), slope(1)];
  // A picture is 64 x 32 here. The endless one has its middle in the middle of the canvas.
  await compare("endless", { scaleX: 2, scaleY: 2, mirror: false }, 0, [
    { x: -16, y: 0, slope: first },
    { x: 16, y: 0, slope: second },
    { x: 48, y: 32, slope: first },
    { x: -176, y: -96, slope: second },
  ]);
  // The other starts with a whole picture at its corner.
  const area = { width: 128, height: 64, scaleX: 2, scaleY: 2, mirror: true };
  await compare("turned and mirrored", area, 0.4, [
    { x: -48, y: -16, slope: first },
    { x: -16, y: -16, slope: second },
    { x: 16, y: -16, slope: [-second[0], second[1]] },
    { x: 48, y: -16, slope: [-first[0], first[1]] },
    { x: -48, y: 16, slope: [first[0], -first[1]] },
    { x: 48, y: 16, slope: [-first[0], -first[1]] },
  ]);
}

/** Adding a normal map must not force a game to light its level again. */
async function levelMap(tier: QualityTier) {
  const range = 180;
  const draw = async (normal: string) => {
    const s = await makeApp(400, 300, { plugins: PLUGINS });
    s.render.setQuality(tier);
    const cells = Array.from({ length: 8 }, (_, x): Cell => [
      x,
      0,
      packCell({ source: 1, column: 0, row: 0 }),
    ]);
    const def = {
      grid: { shape: "square", width: 64, height: 64 },
      sources: { 1: { texture: "cobbles", normal, columns: 1, rows: 1 } },
    } as const;
    tiles(s, def, [cells], { y: 100 });
    s.world.add(s.world.spawn(), AmbientLight2D, { color: 0 });
    const lamp = s.world.spawn();
    addTransform(s.world, lamp, { x: 20, y: 132 });
    s.world.add(lamp, PointLight2D, { range, falloff: 0.5 });
    const p = await shown(s, `normals-level-${tier}-${normal}`);
    s.dispose();
    return [0, 0.25, 0.5, 0.75].map((share) => p.at(20 + share * range, 132));
  };
  const [without, level] = [await draw(""), await draw("level")];
  check(`${tier}: a flat normal map changes no light at any distance`, near(level, without), {
    without,
    level,
  });
}

/** Sizes of everything a frame draws into. */
function targetSizes(s: Scene): string[] {
  const sizes = new Set<string>();
  const seen = (width: number, height: number) => sizes.add(`${width}x${height}`);
  if (s.render.backend === "webgpu") {
    const pass = GPURenderPassEncoder.prototype;
    const { setViewport } = pass;
    pass.setViewport = function (x, y, width, height, near, far) {
      seen(width, height);
      setViewport.call(this, x, y, width, height, near, far);
    };
    s.frame();
    pass.setViewport = setViewport;
  } else {
    const gl = s.canvas.getContext("webgl2") as WebGL2RenderingContext;
    const { viewport } = gl;
    gl.viewport = (x, y, width, height) => {
      seen(width, height);
      viewport.call(gl, x, y, width, height);
    };
    s.frame();
    gl.viewport = viewport;
  }
  return [...sizes].sort();
}

/** Only a group of layers that shows a normal map has the large light buffer. */
async function onlyWhereShown() {
  const s = await makeApp(400, 300);
  s.render.setQuality("high");
  // Each lamp lights one layer, so the two are lit on their own.
  for (const layerMask of [1, 2]) {
    const lamp = s.world.spawn();
    addTransform(s.world, lamp, { x: 200, y: 150 });
    s.world.add(lamp, PointLight2D, { layerMask, range: 300 });
  }
  s.sprite("pair", 200, 150, 400, 200, 0);
  const actor = s.sprite("pair", 200, 150, 64, 32, 1);
  const normal = { texture: s.assets.texture("slopes") };
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  const before = targetSizes(s);
  s.world.add(actor, SpriteNormal, normal);
  s.world.setField(actor, Sprite, "visible", false);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  const hidden = targetSizes(s);
  s.world.setField(actor, Sprite, "visible", true);
  s.frame();
  const other = targetSizes(s);
  check(
    "a normal map that is hidden, or on layers lit on their own, leaves the light buffer small",
    before.includes("200x150") && `${hidden}` === `${before}` && other.includes("200x150"),
    { before, hidden, other },
  );
  s.dispose();
}

/** A floor over the whole canvas with lamps above it, a wall of flat tiles and sprites. */
async function cave(normals: boolean, size: readonly [number, number], options: SceneOptions) {
  const [width, height] = size;
  const s = await makeApp(width, height, { plugins: PLUGINS, ...options });
  const floor: Cell[] = [];
  for (let y = 0; y < height / 32; y++) {
    for (let x = 0; x < width / 32; x++) {
      floor.push([x, y, packCell({ source: 1, column: x % 4, row: y % 4 })]);
    }
  }
  const def = {
    grid: { shape: "square", width: 16, height: 16 },
    sources: {
      1: { texture: "cobbles", columns: 4, rows: 4, ...(normals && { normal: "cobbleNormals" }) },
    },
  } as const;
  const { root } = tiles(s, def, [floor], {});
  s.world.set(root, Transform2D, { scaleX: 2, scaleY: 2 });
  for (let i = 0; i < 6; i++) {
    s.sprite("ball", width * ((i + 0.5) / 6), height * (0.3 + 0.4 * (i % 2)), 48, 48, 1);
  }
  s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x28283a });
  const lamps = [0xffc080, 0x80b0ff, 0xffa060, 0xa0ffc0].map((color, i) => {
    const lamp = s.world.spawn();
    addTransform(s.world, lamp, { x: width * ((i + 0.5) / 4), y: height * (0.35 + 0.3 * (i % 2)) });
    s.world.add(lamp, PointLight2D, { color, range: height * 0.75, height: 30, energy: 1.2 });
    return lamp;
  });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  return { s, lamps };
}

export const NORMAL_SUITES: Record<string, () => Promise<unknown>> = {
  "normals-only-where-shown": onlyWhereShown,
  ...Object.fromEntries(
    (["low", "medium", "high"] as const).flatMap((tier) => [
      [`normals-tiles-${tier}`, () => tileTransforms(tier)],
      [`normals-cover-${tier}`, () => tilesCover(tier)],
      [`normals-pictures-${tier}`, () => pictureNormals(tier)],
      [`normals-tiling-${tier}`, () => tilingNormals(tier)],
      [`normals-level-${tier}`, () => levelMap(tier)],
    ]),
  ),
};

/** A phone in landscape, with as many pixels as the engine draws there. */
const PHONE = [844, 390] as const;

/** Milliseconds per frame, with the GPU's part, of a full-screen tile map under four lamps that move. */
export async function normalCost(): Promise<object> {
  const [frames, rounds] = [40, 5];
  const rows: object[] = [];
  for (const normals of [false, true]) {
    const { s, lamps } = await cave(normals, PHONE, { dpr: 2 });
    const gl = s.canvas.getContext("webgl2") as WebGL2RenderingContext;
    const px = new Uint8Array(4);
    /** Many frames at once: one is shorter than what the clock can tell. */
    const round = () => {
      const start = performance.now();
      for (let i = 0; i < frames; i++) {
        lamps.forEach((lamp, k) => {
          s.world.setField(lamp, Transform2D, "x", (k * 211 + i * 2) % PHONE[0]);
        });
        s.app.step();
        s.app.frame(0);
      }
      // Waits for the GPU.
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return (performance.now() - start) / frames;
    };
    for (const tier of ["low", "medium", "high"] as const) {
      s.render.setQuality(tier);
      round();
      const frame = median(Array.from({ length: rounds }, round));
      rows.push({ tier, normals, frame: frame.toFixed(2) });
      shots[`cave-${tier}-${normals ? "normals" : "flat"}`] = (await s.pixels()).png;
    }
    s.dispose();
  }
  return { canvas: PHONE.map((v) => v * 2), rows };
}
