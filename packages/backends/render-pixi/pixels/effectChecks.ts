import { defineBlueprint, entry, type EntityId } from "@takten/ecs";
import { Animations, animationPlugin, SkinnedMesh2D, spawnBone } from "@takten/animation";
import { compileSkin } from "@takten/animation/documents";
import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D } from "@takten/camera";
import { AmbientLight2D, PointLight2D, SpriteNormal } from "@takten/light2d";
import {
  BlendMode,
  defineShader,
  Material,
  RenderTarget2D,
  shaderHandle,
  SortGroup,
  targetTexture,
} from "@takten/render";
import { InstancedMesh2D, Instances, Primitive2D, Shapes, shapesPlugin } from "@takten/shapes";
import {
  AfterImage2D,
  flash,
  NineSlice,
  Sprite,
  SpriteOutline,
  Squash2D,
  TilingSprite,
} from "@takten/sprite";
import { setText, Text2D, textPlugin } from "@takten/text";
import {
  createLayer,
  EMPTY,
  packCell,
  spawnTilemap,
  tilemapPlugin,
  Tilemaps,
  withChanges,
  writeTilemap,
} from "@takten/tilemap";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";
import { Effect } from "effect";
import { Container, Sprite as PixiSprite } from "pixi.js";

import {
  pixiShapes,
  pixiSkinnedMeshes,
  pixiText,
  pixiTilemap,
  type PixiRender,
} from "../src/index";
import { textPlatform } from "./checks";
import { createOracle } from "./gpuOracle";
import { check, shots } from "./report";
import { makeApp, type Scene, type SceneOptions } from "./scene";

type Drawing = Uint8ClampedArray;

const DPRS = [1, 2] as const;

/** Sets a scene up, lets it load, calls `act` and draws the step after it. */
async function draw(
  shot: string | undefined,
  options: SceneOptions,
  setup: (s: Scene) => void | (() => void),
): Promise<{ scene: Scene; pixels: Drawing }> {
  const scene = await makeApp(400, 300, options);
  const act = setup(scene);
  await Effect.runPromise(scene.assets.whenLoaded());
  scene.frame();
  act?.();
  scene.frame();
  const shown = await scene.pixels();
  if (shot !== undefined) shots[shot] = shown.png;
  return { scene, pixels: shown.all() };
}

function difference(a: Drawing, b: Drawing, width = 400) {
  let most = 0;
  let where = 0;
  a.forEach((v, i) => {
    const d = Math.abs(v - (b[i] as number));
    if (d > most) [most, where] = [d, i >> 2];
  });
  return { most, x: where % width, y: Math.floor(where / width) };
}

const published = async () =>
  (await (await fetch("/published.json")).json()) as unknown as PublishedAssets;

const SHOW = defineShader({
  name: "show",
  uniforms: {},
  fragment: "vec4 effect(vec2 uv) { return source(uv); }",
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }",
});

const ALL_KINDS = {
  plugins: [shapesPlugin(), pixiShapes(), animationPlugin(), pixiSkinnedMeshes()],
};

/** A square of 80 around the origin whose right half hangs on a bent bone. */
const FLAG = compileSkin(
  {
    vertices: Object.fromEntries(
      [0, 1, 2, 3, 4, 5].map((i) => {
        const [u, v] = [(i % 3) / 2, Math.floor(i / 3)];
        const bones = { [i % 3 === 2 ? "tip" : "root"]: 1 };
        return [`v${i}`, { x: u * 80 - 40, y: v * 80 - 40, u, v, bones }];
      }),
    ),
    triangles: { a: "v0 v1 v4", b: "v0 v4 v3", c: "v1 v2 v5", d: "v1 v5 v4" },
  },
  "flag",
);

/** Every kind of picture, drawn with `image`. */
function kinds(s: Scene, image: string, layer = 0): EntityId[] {
  const { world, assets } = s;
  const plain = s.sprite(image, 60, 60, 80, 80, layer);
  const turned = s.sprite(image, 170, 60, 80, 60, layer, { flipX: true });
  world.setField(turned, Transform2D, "rotation", 0.6);
  const panel = s.sprite(image, 300, 70, 48, 48, layer);
  world.add(panel, NineSlice, { width: 120, height: 70, left: 20, top: 20, right: 20, bottom: 20 });
  const tiles = s.sprite(image, 90, 200, 48, 48, layer);
  world.add(tiles, TilingSprite, { width: 150, height: 100 });
  const shaded = s.sprite(image, 230, 200, 80, 80, layer);
  world.add(shaded, Material, { shader: shaderHandle(assets, SHOW) });
  const body = world.spawn();
  addTransform(world, body, { x: 340, y: 200, rotation: 0.2 });
  const root = spawnBone(world, { name: "root", parent: body });
  const tip = spawnBone(world, { name: "tip", parent: root });
  world.setField(tip, Transform2D, "rotation", 0.3);
  const flag = world.spawn();
  addTransform(world, flag);
  const skin = s.app.get(Animations).defineSkin("flag", FLAG);
  world.add(flag, SkinnedMesh2D, { skin, texture: assets.texture(image), skeleton: body, layer });
  const shape = world.spawn();
  addTransform(world, shape, { x: 220, y: 270, rotation: 0.1 });
  const fill = image === "ballWhite.png" ? 0xffffffff : 0xe02820ff;
  // A soft edge is as wide as the transform's scale makes it, with or without squash.
  world.add(shape, Primitive2D, { width: 70, height: 30, fill, layer, smooth: false });
  const copies = world.spawn();
  addTransform(world, copies, { x: 330, y: 265 });
  const shapes = s.app.get(Shapes);
  const placed = new Instances(2);
  placed.set(0, -25, 0);
  placed.set(1, 25, 5);
  world.add(copies, InstancedMesh2D, {
    texture: assets.texture(image),
    instances: shapes.addInstances("copies", placed),
    layer,
  });
  return [plain, turned, panel, tiles, shaded, body, shape, copies];
}

/** Where the pictures are drawn: on the canvas, under lights, or in a texture that is then shown. */
const PLACES: Record<string, (s: Scene, image: string) => EntityId[]> = {
  plain: kinds,
  lit(s, image) {
    const { world } = s;
    s.sprite("white.png", 200, 150, 400, 300, 0, { tint: 0x406080, zIndex: -1 });
    world.add(world.spawn(), AmbientLight2D, { color: 0x606060 });
    const lamp = world.spawn();
    addTransform(world, lamp, { x: 200, y: 130 });
    world.add(lamp, PointLight2D, { range: 260, color: 0xffd0a0 });
    const all = kinds(s, image);
    const normal = s.assets.texture("dome.png");
    world.add(all[1] as EntityId, SpriteNormal, { texture: normal });
    return all;
  },
  target(s, image) {
    const { world, assets } = s;
    s.sprite("white.png", 200, 150, 400, 300, 0, { tint: 0x406080 });
    const texture = targetTexture(assets, "effects");
    const camera = world.spawn();
    addTransform(world, camera, { x: 200, y: 150 });
    world.add(camera, Camera2D, { order: -1, layerMask: 1 << 2 });
    world.add(camera, RenderTarget2D, { texture, width: 400, height: 300, clearAlpha: 0 });
    world.setField(s.camera, Camera2D, "layerMask", 0b11);
    const shown = world.spawn();
    addTransform(world, shown, { x: 200, y: 150 });
    world.add(shown, Sprite, { texture, layer: 1 });
    return kinds(s, image, 2);
  },
};

async function flashes() {
  await flashOutOfView();
  for (const dpr of DPRS) {
    for (const [place, show] of Object.entries(PLACES)) {
      for (const packed of place === "plain" ? [false, true] : [false]) {
        const options: SceneOptions = {
          ...ALL_KINDS,
          dpr,
          ...(packed && { published: await published() }),
        };
        const from = packed ? "atlas" : "files";
        const name = `flash, ${place}, ${from} @${dpr}`;
        const white = await draw(undefined, options, (s) => void show(s, "ballWhite.png"));
        const red = await draw(undefined, options, (s) => void show(s, "ball.png"));
        const hit = await draw(`flash-${place}-${from}-${dpr}`, options, (s) => {
          const all = show(s, "ball.png");
          return () => all.forEach((e) => flash(s.world, e));
        });
        const d = difference(hit.pixels, white.pixels);
        const change = difference(red.pixels, white.pixels).most;
        check(
          `${name}: in the frame of the hit every picture is its white shape`,
          d.most <= 2 && change > 80,
          { ...d, change },
        );
        hit.scene.app.stepN(3);
        hit.scene.app.frame(0);
        const after = difference((await hit.scene.pixels()).all(), red.pixels);
        check(`${name}: afterwards the picture is as before`, after.most === 0, after);
        for (const { scene } of [white, red, hit]) scene.dispose();
      }
    }
  }
}

/** The sprite is hidden while its flash ends, so nothing shows it without. */
async function flashOutOfView() {
  const { scene, pixels } = await draw(
    undefined,
    {},
    (s) => void s.sprite("ball", 200, 150, 80, 80),
  );
  const { world, app } = scene;
  const ball = world.query(Sprite).first();
  const moveTo = (x: number) => {
    world.setField(ball, Transform2D, "x", x);
    scene.frame();
  };
  flash(world, ball);
  scene.frame();
  moveTo(9000);
  app.stepN(10);
  app.frame(0);
  moveTo(200);
  scene.frame();
  const d = difference((await scene.pixels()).all(), pixels);
  check("a flash that ends out of view is gone when the sprite comes back", d.most === 0, d);
  scene.dispose();
}

/** A squashed picture is the one that a transform with the same scale would give. */
async function squashes() {
  await squashedTiles();
  await squashedBackdrop();
  await squashedText();
  const FLATTER = 0.3;
  for (const dpr of DPRS) {
    for (const [place, show] of Object.entries(PLACES)) {
      const options: SceneOptions = { ...ALL_KINDS, dpr };
      const hats = (s: Scene, all: readonly EntityId[]) =>
        all.forEach((e) => {
          const { layer } = s.world.has(e, Sprite)
            ? s.world.get(e, Sprite)
            : { layer: place === "target" ? 2 : 0 };
          const hat = s.sprite("quad", 0, -20, 12, 12, layer, { zIndex: 1 });
          s.world.relate(hat, ChildOf, e);
        });
      const calm = await draw(undefined, options, (s) => hats(s, show(s, "ball.png")));
      const scaled = await draw(undefined, options, (s) => {
        const all = show(s, "ball.png");
        hats(s, all);
        for (const e of all) {
          s.world.mutate(e, Transform2D, (t) => {
            t.scaleX /= 1 - FLATTER;
            t.scaleY *= 1 - FLATTER;
          });
        }
      });
      const squashed = await draw(`squash-${place}-${dpr}`, options, (s) => {
        const all = show(s, "ball.png");
        hats(s, all);
        for (const e of all) s.world.add(e, Squash2D, { value: FLATTER, frequency: 0 });
      });
      const d = difference(squashed.pixels, scaled.pixels);
      const change = difference(calm.pixels, scaled.pixels).most;
      check(
        `squash, ${place} @${dpr}: every picture and what is on it is as if scaled`,
        d.most <= 2 && change > 80,
        { ...d, change },
      );
      for (const { scene } of [calm, scaled, squashed]) scene.dispose();
    }
  }
}

/**
 * A map of bands that is larger than the view. Squashed, the view shows rows that it would not otherwise: the third
 * chunk starts at y 1024.
 */
async function squashedTiles() {
  const options = { plugins: [tilemapPlugin(), pixiTilemap()] };
  const show = async (name: string | undefined, change: (s: Scene, root: EntityId) => void) =>
    draw(name, options, (s) => {
      const tilemaps = s.app.get(Tilemaps);
      const tileset = tilemaps.defineTileSet({
        grid: { shape: "square", width: 16, height: 16 },
        sources: { 1: { texture: "halves", columns: 1, rows: 1 } },
      });
      const after = packCell({ source: 1, column: 0, row: 0 });
      const changes = Array.from({ length: 64 * 80 }, (_, i) => ({
        x: i % 64,
        y: i >> 6,
        before: EMPTY,
        after: (i >> 6) % 3 > 0 ? after : EMPTY,
      }));
      const ground = withChanges(createLayer("ground", tileset), changes);
      const map = tilemaps.define(writeTilemap({ layers: [ground] }));
      const { root } = spawnTilemap(s.app, { map });
      s.world.setField(s.camera, Transform2D, "y", 850);
      change(s, root);
    });
  const calm = await show(undefined, () => {});
  const scaled = await show(undefined, ({ world }, root) =>
    world.set(root, Transform2D, { scaleX: 1 / 0.7, scaleY: 0.7 }),
  );
  const squashed = await show("squash-tiles", ({ world }, root) =>
    world.add(root, Squash2D, { value: 0.3, frequency: 0 }),
  );
  const d = difference(squashed.pixels, scaled.pixels);
  const change = difference(calm.pixels, scaled.pixels).most;
  check(
    "squash, tiles: a map is as if scaled, up to the edges of the view",
    d.most <= 2 && change > 80,
    { ...d, change },
  );
  for (const { scene } of [calm, scaled, squashed]) scene.dispose();
}

/** A `TilingSprite` without a size covers the view. */
async function squashedBackdrop() {
  const show = async (change: (s: Scene, e: EntityId) => void) =>
    draw(undefined, {}, (s) => {
      const e = s.sprite("quad", 200, 150, 64, 64);
      s.world.add(e, TilingSprite, { width: 0, height: 0 });
      change(s, e);
    });
  const scaled = await show(({ world }, e) =>
    world.set(e, Transform2D, { x: 200, y: 150, scaleX: 1 / 0.7, scaleY: 0.7 }),
  );
  const squashed = await show(({ world }, e) =>
    world.add(e, Squash2D, { value: 0.3, frequency: 0 }),
  );
  const d = difference(squashed.pixels, scaled.pixels);
  check("squash, an endless backdrop still covers the view", d.most <= 2, d);
  for (const { scene } of [scaled, squashed]) scene.dispose();
}

/** Letters are drawn for the size without squash, so only where they are is compared. */
async function squashedText() {
  const platform = textPlatform;
  const options = { plugins: [textPlugin({ platform }), pixiText()] };
  const boxOf = async (name: string | undefined, change: (s: Scene, e: EntityId) => void) => {
    const { scene, pixels } = await draw(name, options, (s) => {
      const body = s.world.spawn();
      addTransform(s.world, body, { x: 200, y: 200, rotation: 0.3 });
      const label = s.world.spawn();
      addTransform(s.world, label, { y: -60 });
      s.world.add(label, Text2D, { size: 48 });
      setText(s.world, label, "■■■");
      s.world.relate(label, ChildOf, body);
      change(s, body);
    });
    scene.dispose();
    const [xs, ys]: [number[], number[]] = [[], []];
    for (let i = 0; i < pixels.length / 4; i++) {
      if ((pixels[4 * i] as number) < 128) continue;
      xs.push(i % 400);
      ys.push(Math.floor(i / 400));
    }
    const ends = (v: number[]) => [
      v.reduce((a, b) => Math.min(a, b)),
      v.reduce((a, b) => Math.max(a, b)),
    ];
    return [...ends(xs), ...ends(ys)] as number[];
  };
  const calm = await boxOf(undefined, () => {});
  const scaled = await boxOf(undefined, ({ world }, body) =>
    world.set(body, Transform2D, { scaleX: 1 / 0.7, scaleY: 0.7 }),
  );
  const squashed = await boxOf("squash-text", ({ world }, body) =>
    world.add(body, Squash2D, { value: 0.3, frequency: 0 }),
  );
  const off = (a: number[], b: number[]) =>
    Math.max(...a.map((v, i) => Math.abs(v - (b[i] as number))));
  check(
    "squash, text: a label on a squashed body is where a scaled one is",
    off(squashed, scaled) <= 2 && off(calm, scaled) > 10,
    { calm, scaled, squashed },
  );
}

/** Sprites, shapes and a panel with every kind of blending and flash, 200 of them. */
function mixture(s: Scene, layer: number) {
  for (let i = 0; i < 200; i++) {
    const x = 20 + (i % 20) * 19;
    const y = 25 + Math.floor(i / 20) * 27;
    const add = i % 2 === 1;
    if (i % 10 === 4) {
      const e = s.world.spawn();
      addTransform(s.world, e, { x, y, rotation: i });
      s.world.add(e, Primitive2D, {
        width: 26,
        height: 18,
        fill: 0x40c06080,
        layer,
        smooth: false,
      });
      if (i % 20 === 4) s.world.add(e, Material, { blend: BlendMode.Add });
      continue;
    }
    const e = s.sprite("ball", x, y, 34, 34, layer, {
      alpha: i % 5 === 0 ? 0.6 : 1,
      tint: i % 7 === 0 ? 0x80ff80 : 0xffffff,
    });
    if (add) s.world.add(e, Material, { blend: BlendMode.Add });
    if (i % 3 === 0) flash(s.world, e, { seconds: 100, amount: 0.7, color: 0xffe0c0 });
    if (i % 10 === 7)
      s.world.add(e, NineSlice, { width: 50, height: 40, left: 9, top: 9, right: 9, bottom: 9 });
  }
}

const shapes = { plugins: [shapesPlugin(), pixiShapes()] };

async function oneBatch() {
  const oracle = createOracle();
  const s = await makeApp(400, 300, shapes);
  mixture(s, 0);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  oracle.restart();
  s.app.frame(0);
  const { draws } = oracle.expected();
  check(
    "200 sprites and shapes, additive, flashing and neither, are one draw call",
    draws === 1,
    draws,
  );
  shots["one-batch"] = (await s.pixels()).png;
  s.dispose();
  oracle.stop();
}

/**
 * Additive sprites are merged into the batch only where that looks like the GPU's own additive blending. The reference
 * uses Pixi's sprites, which keep it.
 */
async function additive() {
  const place = (i: number) => ({ x: 24 + (i % 12) * 14, y: 24 + Math.floor(i / 12) * 22 });
  const COUNT = 60;
  const erasers = (s: Scene) => s.sprite("ball", 100, 75, 150, 60, 2, { zIndex: -1 });
  const show = async (native: boolean, clearAlpha: number, erase: boolean) =>
    draw(`additive-${native}-${clearAlpha}-${erase}`, {}, (s) => {
      const { world, assets } = s;
      s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x507090 });
      const texture = targetTexture(assets, "group");
      const camera = world.spawn();
      addTransform(world, camera, { x: 100, y: 75 });
      world.add(camera, Camera2D, { order: -1, layerMask: 1 << 2, clearColor: 0x203040 });
      world.add(camera, RenderTarget2D, { texture, width: 200, height: 150, clearAlpha });
      world.setField(s.camera, Camera2D, "layerMask", 0b11);
      const shown = world.spawn();
      addTransform(world, shown, { x: 200, y: 150, scaleX: 2, scaleY: 2 });
      world.add(shown, Sprite, { texture, layer: 1 });
      const eraser = erase ? erasers(s) : undefined;
      if (eraser !== undefined) {
        world.add(eraser, Material, { blend: BlendMode.Erase });
        world.setField(eraser, Sprite, "visible", false);
      }
      // Compared in the first frame that erases.
      const startErasing = () => {
        if (eraser !== undefined) world.setField(eraser, Sprite, "visible", true);
      };
      if (!native) {
        for (let i = 0; i < COUNT; i++) {
          const { x, y } = place(i);
          const e = s.sprite("ball", x, y, 48, 48, 2, { alpha: 0.6 });
          if (i % 2) world.add(e, Material, { blend: BlendMode.Add });
        }
        return startErasing;
      }
      const handle = assets.texture("ball");
      (s.render as PixiRender).addSync(({ layers, textureOf }) => {
        const root = new Container();
        root.zIndex = 1e9;
        layers[2]?.addChild(root);
        return {
          update() {
            const image = textureOf(handle);
            if (!image || root.children.length > 0) return;
            for (let i = 0; i < COUNT; i++) {
              const sprite = new PixiSprite({ texture: image, anchor: 0.5, alpha: 0.6 });
              sprite.position.copyFrom(place(i));
              sprite.blendMode = i % 2 ? "add" : "normal";
              root.addChild(sprite);
            }
          },
          dispose: () => root.destroy({ children: true }),
        };
      });
      return startErasing;
    });
  for (const clearAlpha of [1, 0]) {
    for (const erase of [false, true]) {
      const ours = await show(false, clearAlpha, erase);
      const native = await show(true, clearAlpha, erase);
      const d = difference(ours.pixels, native.pixels);
      check(
        `additive in a ${clearAlpha ? "filled" : "transparent"} target${erase ? " with erasing" : ""} is the GPU's`,
        d.most <= 2,
        d,
      );
      ours.scene.dispose();
      native.scene.dispose();
    }
  }
}

const GREEN = 0x00ff00;
const isGreen = (d: Drawing, x: number, y: number) => {
  const at = 4 * (y * 400 + x);
  return (d[at + 1] as number) > 128 && (d[at] as number) < 128 && (d[at + 2] as number) < 128;
};

async function outlines() {
  for (const dpr of DPRS) {
    for (const zoom of [0.5, 1, 2]) {
      const { scene, pixels } = await draw(`outline-${dpr}-${zoom}`, { dpr }, (s) => {
        s.world.setField(s.camera, Camera2D, "zoom", zoom);
        const e = s.sprite("white", 200, 150, 60, 60);
        s.world.add(e, SpriteOutline, { color: GREEN, width: 4 });
      });
      const row = Array.from({ length: 400 }, (_, x) => isGreen(pixels, x, 150));
      const column = Array.from({ length: 300 }, (_, y) => isGreen(pixels, 200, y));
      const got = [row, column].map((line) => line.filter(Boolean).length);
      check(
        `outline @${dpr}, zoom ${zoom}: 4 pixels on every side`,
        got.every((n) => Math.abs(n - 8) <= 1),
        got,
      );
      scene.dispose();
    }
  }
  await outlineOfKinds();
  await outlineOfGroup();
  await outlineInAtlas();
  await outlineVariants();
  await outlineDraws();
}

/** Tiles have none, because each would get its own. */
async function outlineOfKinds() {
  const { scene, pixels } = await draw("outline-kinds", ALL_KINDS, (s) => {
    for (const e of kinds(s, "ball.png")) {
      s.world.add(e, SpriteOutline, { color: GREEN, width: 4 });
      s.world.add(e, Squash2D, { value: 0.2, frequency: 0 });
    }
  });
  const greenAround = (x: number, y: number) => {
    let n = 0;
    for (let dy = -60; dy < 60; dy++) {
      for (let dx = -48; dx < 48; dx++) n += +isGreen(pixels, x + dx, y + dy);
    }
    return n;
  };
  const counts = [
    [60, 60],
    [170, 60],
    [300, 70],
    [230, 200],
    [340, 200],
  ].map(([x, y]) => greenAround(x as number, y as number));
  check(
    "every kind of picture has an outline",
    counts.every((n) => n > 200),
    counts,
  );
  scene.dispose();
}

/** A body and a hat that overlap. */
async function outlineOfGroup() {
  const { scene, pixels } = await draw("outline-group", {}, (s) => {
    const { world } = s;
    const body = s.sprite("white", 200, 170, 80, 80, 0, { tint: 0x0000ff });
    const hat = s.sprite("white", 0, 0, 16, 16, 0, { tint: 0xff0000, zIndex: 1 });
    world.mutate(hat, Transform2D, (t) => {
      t.y = -8;
      t.scaleX = 0.6;
      t.scaleY = 0.6;
    });
    world.relate(hat, ChildOf, body);
    world.add(body, SortGroup);
    world.add(body, SpriteOutline, { color: GREEN, width: 4 });
  });
  let inside = 0;
  for (let y = 132; y < 208; y++) for (let x = 162; x < 238; x++) inside += +isGreen(pixels, x, y);
  // The hat is 48 wide and its top is 24 above the centre of its row, at y 106.
  check(
    "outline of a group: none between its parts, one around all",
    inside === 0 && isGreen(pixels, 200, 104),
    {
      inside,
    },
  );
  scene.dispose();
}

// Twenty vec4s exceed the batched sprite limit, so this sprite draws through MeshNode.
const LARGE_OUTLINE = defineShader({
  name: "outlineMesh",
  uniforms: { uPalette: { type: "vec4[]", length: 20 } },
  fragment: "vec4 effect(vec2 uv) { return source(uv) + uPalette[19]; }",
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uPalette[19]; }",
});

async function outlineVariants() {
  const atlas = await published();
  const outline = { color: 0x0000ff, width: 5 };
  for (const dpr of DPRS) {
    const capture = async (published?: PublishedAssets) => {
      const { scene, pixels } = await draw(undefined, { dpr, published }, (s) => {
        const e = s.sprite("ball.png", 320, 150, 90, 70);
        s.world.setField(e, Transform2D, "rotation", 0.8);
        s.world.add(e, Material, { shader: shaderHandle(s.assets, LARGE_OUTLINE) });
        s.world.add(e, SpriteOutline, outline);
      });
      try {
        const blueprint = defineBlueprint("disc", [
          entry(Transform2D, { scaleX: 90 / 48, scaleY: 70 / 48, rotation: 0.8 }),
          entry(Sprite, { texture: scene.assets.texture("ball.png") }),
          entry(SpriteOutline, outline),
        ]);
        const portrait = (scene.render as PixiRender).acquirePrefabPortrait({
          prefab: {
            file: "disc.prefab",
            root: 0,
            partIds: ["disc"],
            entities: [{ id: "disc", parent: -1, blueprint, references: [], relations: [] }],
          },
          width: 400,
          height: 300,
          padding: 90,
          pixelRatio: dpr,
          background: 0,
          backgroundAlpha: 1,
          // Use the disc's opaque bounds so the two portraits have identical framing.
          opaqueBounds: () => ({ x: 3, y: 3, width: 42, height: 42 }),
        });
        try {
          const output = scene.pixi.renderer()!.extract.pixels({ target: portrait.texture });
          return { material: pixels, portrait: new Uint8ClampedArray(output.pixels) };
        } finally {
          portrait.release();
        }
      } finally {
        scene.dispose();
      }
    };
    const packed = await capture(atlas);
    const source = await capture();
    for (const path of ["material", "portrait"] as const) {
      const diff = difference(packed[path], source[path], path === "portrait" ? 400 * dpr : 400);
      const line = source[path].some((value, i) => i % 4 === 2 && value > 200);
      check(`rotated ${path} outline @${dpr} matches its own file`, diff.most <= 2 && line, {
        ...diff,
        line,
      });
    }
  }
}

async function outlineInAtlas() {
  const atlas = await published();
  for (const dpr of DPRS) {
    const setup = (s: Scene, outlined = true) => {
      ["halves.png", "white.png", "ball.png"].forEach((image, i) => {
        const e = s.sprite(image, 80 + i * 120, 150, 90, 70, 0, { flipX: i === 0 });
        s.world.setField(e, Transform2D, "rotation", i * 0.4);
        if (outlined) s.world.add(e, SpriteOutline, { color: 0x0000ff, width: 5 });
      });
    };
    const packed = await draw(`outline-atlas-${dpr}`, { dpr, published: atlas }, setup);
    const files = await draw(undefined, { dpr }, setup);
    const without = await draw(undefined, { dpr }, (s) => setup(s, false));
    const d = difference(packed.pixels, files.pixels);
    const line = difference(files.pixels, without.pixels).most;
    packed.scene.dispose();
    files.scene.dispose();
    const packedFill = await draw(undefined, { dpr, published: atlas }, (s) => setup(s, false));
    const fill = difference(packedFill.pixels, without.pixels);
    const ball = atlas.regions["ball.png"]!;
    check(
      `rotated fill @${dpr}: the trimmed soft edge matches its own file`,
      fill.most <= 2 && ball.width < ball.origWidth! && ball.height < ball.origHeight!,
      { ...fill, ball },
    );
    packedFill.scene.dispose();
    check(
      `outline @${dpr} of atlas regions: every pixel as from its own file`,
      d.most <= 2 && line > 200,
      { ...d, line },
    );
    without.scene.dispose();
  }
}

async function outlineDraws() {
  const oracle = createOracle();
  const s = await makeApp(400, 300);
  for (let i = 0; i < 100; i++) {
    const e = s.sprite("ball", 20 + (i % 20) * 19, 40 + Math.floor(i / 20) * 50, 30, 30);
    if (i % 5 === 0) s.world.add(e, SpriteOutline, { color: GREEN });
  }
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  oracle.restart();
  s.app.frame(0);
  const { draws, vertices } = oracle.expected();
  // A quad has 6 indices, and an outline is 8 of them.
  check(
    "20 outlines among 100 sprites are still one draw call",
    draws === 1 && vertices === (100 + 20 * 8) * 6,
    { draws, vertices },
  );
  s.dispose();
  oracle.stop();
}

/** Everything of this file, after the GPU has thrown all of it away. */
async function afterContextLoss() {
  const { scene } = await draw(undefined, shapes, (s) => {
    const { world } = s;
    mixture(s, 0);
    const e = s.sprite("ball", 200, 150, 120, 120, 1);
    world.add(e, SpriteOutline, { color: GREEN, width: 5 });
    world.add(e, Squash2D, { value: 0.3, frequency: 0 });
    const dasher = s.sprite("ball", 60, 80, 60, 60, 1);
    world.add(dasher, AfterImage2D, { color: 0x4080ff, alpha: 1, seconds: 10, count: 100 });
    return () => {
      flash(world, e, { seconds: 100 });
      for (let x = 60; x < 340; x += 10) {
        world.setField(dasher, Transform2D, "x", x);
        s.frame();
      }
    };
  });
  // Time stands still from here on, so that the after-images do not fade.
  const now = async () => {
    scene.app.frame(0);
    return scene.pixels();
  };
  const before = await now();
  shots["effects-before-loss"] = before.png;
  await scene.loseGpu();
  scene.app.frame(0);
  const after = await now();
  shots["effects-after-loss"] = after.png;
  const d = difference(after.all(), before.all());
  const blue = before.at(120, 80);
  check(
    "a lost context comes back with the same flashes, blending, outlines, squash and after-images",
    d.most <= 2 && (blue[2] as number) > 200,
    { ...d, blue },
  );
  scene.dispose();
}

/** A ball that dashes to the right, 10 pixels per step. */
async function afterImages() {
  const oracle = createOracle();
  const s = await makeApp(400, 300);
  const { world, app } = s;
  const ball = s.sprite("ball", 40, 150, 48, 48);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  // 12 steps at 60 Hz with one every 3.
  world.add(ball, AfterImage2D, { color: GREEN, alpha: 1, seconds: 0.2, count: 4 });
  const dash = (steps: number) => {
    for (let i = 0; i < steps; i++) {
      world.mutate(ball, Transform2D, (t) => {
        t.x += 10;
      });
      s.frame();
    }
  };
  dash(20);
  const start = world.snapshot();
  oracle.restart();
  app.frame(0);
  const { draws } = oracle.expected();
  const p = await s.pixels();
  shots["after-images"] = p.png;
  const green = (pixels: Drawing) => {
    let n = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      n += +((pixels[i + 1] as number) > 20 && (pixels[i] as number) < 20);
    }
    return n;
  };
  const [near, far, gone] = [p.at(205, 150), p.at(150, 150), p.at(90, 150)] as const;
  check(
    "after-images: in one draw call, behind the ball, fainter with age, then gone",
    draws === 1 &&
      (p.at(240, 150)[0] as number) > 200 &&
      (near[1] as number) > (far[1] as number) &&
      (far[1] as number) > 10 &&
      (gone[1] as number) === 0,
    { draws, near, far, gone },
  );
  dash(10);
  world.restore(start);
  app.frame(0);
  const ahead = (await s.pixels())
    .all()
    .filter((v, i) => i % 4 === 1 && (i >> 2) % 400 > 270 && v > 20);
  check("after-images of a future that did not happen are gone", ahead.length === 0, ahead.length);
  world.destroyImmediate(ball);
  s.frame();
  const left = green((await s.pixels()).all());
  for (let i = 0; i < 12; i++) s.frame();
  const later = green((await s.pixels()).all());
  check("after-images outlive their entity and then fade", left > 500 && later === 0, {
    left,
    later,
  });
  s.dispose();
  oracle.stop();
}

export const EFFECT_SUITES: Record<string, () => Promise<unknown>> = {
  flashes,
  squashes,
  "one-batch": oneBatch,
  additive,
  outlines,
  "after-images": afterImages,
  "effects-context-loss": afterContextLoss,
};
