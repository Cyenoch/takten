import { memoryPlugin, type AssetRegistry, type MemoryWarnings } from "@takten/assets";
import type { PublishedAssets } from "@takten/build/runtime";
import { AmbientLight2D, PointLight2D, SpriteNormal } from "@takten/light2d";
import { configureLogging, ringSink } from "@takten/log";
import { ColorAdjust, defineShader, Material, shaderHandle } from "@takten/render";
import { AfterImage2D } from "@takten/sprite";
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
import { addTransform, Transform2D } from "@takten/transform";
import { Image, UiApi, uiPlugin } from "@takten/ui";
import type { EntityId } from "@takten/ecs";
import { Effect } from "effect";

import { pixiText, pixiTilemap, pixiUi } from "../src/index";

import { createOracle } from "./gpuOracle";
import { imageAt } from "./images";
import { check, close, shots } from "./report";
import { makeApp, type SceneOptions } from "./scene";

const BLACK = [0, 0, 0];
const RED = [255, 0, 0];
const GREEN = [0, 255, 0];
const GREEN_RGB = 0x00ff00;

/** A scene that tells how many bytes of images the GPU holds; the engine's own count has to agree. */
async function watched(options: SceneOptions = {}) {
  const oracle = createOracle();
  let warn: Parameters<MemoryWarnings["onMemoryPressure"]>[0] = () => {};
  const memory = memoryPlugin({ onMemoryPressure: (listener) => ((warn = listener), () => {}) });
  const s = await makeApp(400, 300, {
    ...options,
    plugins: [memory, ...(options.plugins ?? [])],
  });
  const stop = s.render.collectStats();
  const imageBytes = () => {
    s.frame();
    const { textureBytes } = oracle.expected();
    const own = s.render.stats.textureBytes;
    if (own !== textureBytes) throw new Error(`stats say ${own}, the GPU has ${textureBytes}`);
    return textureBytes;
  };
  return {
    ...s,
    imageBytes,
    /** As the host does when a phone runs out of memory. */
    warn: (level: "low" | "critical") => warn(level),
    /** Frees them and draws on, as after a change of scene. */
    leave(entities: readonly EntityId[], handles: readonly number[]) {
      for (const e of entities) s.world.destroyImmediate(e);
      s.assets.release(handles);
      for (let i = 0; i < 3; i++) s.frame();
      return handles.map((h) => s.assets.status(h).state);
    },
    /** Draws until everything that is asked for is there. */
    async settle() {
      s.frame();
      await Effect.runPromise(s.assets.whenLoaded());
      s.frame();
      s.frame();
      return s.pixels();
    },
    end() {
      stop();
      s.dispose();
      oracle.stop();
    },
  };
}

async function scenes() {
  const s = await watched();
  const [quad, halves, dome] = ["quad", "halves", "dome"].map((p) => s.assets.texture(p)) as [
    number,
    number,
    number,
  ];
  const forest = [s.sprite("quad", 100, 100, 64, 64), s.sprite("dome", 100, 200, 64, 64)];
  const both = s.sprite("halves", 300, 100, 64, 64);
  await s.settle();
  const before = s.imageBytes();
  const states = s.leave(forest, [quad, halves, dome]);
  const after = s.imageBytes();
  check(
    "a scene that was left: its images leave the GPU, what is still drawn stays",
    states.join() === "released,loaded,released" && before - after === 2 * 64 * 64 * 4,
    { states, before, after },
  );
  let p = await s.pixels();
  check("what stays is drawn as before", close([p.at(285, 100), p.at(315, 100)], [RED, GREEN]), {
    left: p.at(285, 100),
    right: p.at(315, 100),
  });
  s.world.destroyImmediate(both);
  s.sprite("quad", 100, 100, 64, 64);
  p = await s.settle();
  shots["release-scenes"] = p.png;
  const corners = [p.at(85, 85), p.at(115, 85), p.at(300, 100)];
  check(
    "a released image is loaded again when it is drawn",
    close(corners, [RED, GREEN, BLACK]),
    corners,
  );
  s.end();
}

/** Images that were drawn together share what the GPU knows of them, also when one is not drawn any more. */
async function oneOfSeveral() {
  const s = await watched();
  const gone = s.sprite("quad", 100, 100, 64, 64);
  s.sprite("halves", 300, 100, 64, 64);
  await s.settle();
  const before = s.imageBytes();
  s.leave([gone], []);
  s.leave([], [s.assets.texture("quad")]);
  const after = s.imageBytes();
  const p = await s.pixels();
  check(
    "an image that others were drawn with leaves the GPU and stays away",
    before - after === 64 * 64 * 4 && close([p.at(285, 100), p.at(315, 100)], [RED, GREEN]),
    { before, after, left: p.at(285, 100), right: p.at(315, 100) },
  );
  s.end();
}

async function atlas() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const s = await watched({ published });
  const paths = ["halves.png", "ball.png"];
  const [halves, ball] = paths.map((p) => s.assets.texture(p)) as [number, number];
  const left = s.sprite("halves.png", 100, 100, 64, 64);
  const right = s.sprite("ball.png", 300, 100, 48, 48);
  await s.settle();
  const before = s.imageBytes();
  const one = s.leave([left], [halves, ball]);
  const page = s.imageBytes();
  const all = s.leave([right], [halves, ball]);
  const after = s.imageBytes();
  check(
    "an atlas page goes with its last region",
    one.join() === "loaded,loaded" &&
      page === before &&
      all.join() === "released,released" &&
      after < page,
    { one, all, before, page, after },
  );
  s.sprite("halves.png", 100, 100, 64, 64);
  const p = await s.settle();
  check("and comes back", close([p.at(85, 100), p.at(115, 100)], [RED, GREEN]), p.at(85, 100));
  s.end();
}

/** Nodes are used again, and still point to an image that is gone. */
async function reusedNodes() {
  const s = await watched();
  const show = defineShader({
    name: "release-map",
    uniforms: {},
    fragment: "vec4 effect(vec2 uv) { return map(uv) * source(uv).a; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return map(uv) * source(uv).a; }",
  });
  const mapped = (texture: string, map: string) => {
    const e = s.sprite(texture, 100, 100, 64, 64);
    s.world.add(e, Material, {
      shader: shaderHandle(s.assets, show),
      map: s.assets.texture(map),
    });
    return e;
  };
  const first = mapped("quad", "halves");
  await s.settle();
  let states = s.leave([first], [s.assets.texture("quad"), s.assets.texture("halves")]);
  mapped("white", "quad");
  let p = await s.settle();
  let got = [p.at(85, 85), p.at(115, 85)];
  check(
    "a sprite with a material after the images of the last one are gone",
    states.join() === "released,released" && close(got, [RED, GREEN]),
    { states, got },
  );
  s.end();

  const lit = await watched();
  lit.render.setQuality("high");
  lit.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  lit.world.add(lit.world.spawn(), AmbientLight2D, { color: 0x000000 });
  const lamp = (texture: string) => {
    const e = lit.world.spawn();
    addTransform(lit.world, e, { x: 100, y: 100 });
    lit.world.add(e, PointLight2D, { range: 64, falloff: 0, texture: lit.assets.texture(texture) });
    return e;
  };
  const bumpy = (texture: string) => {
    const e = lit.sprite("white", 300, 100, 64, 64);
    lit.world.add(e, SpriteNormal, { texture: lit.assets.texture(texture) });
    return e;
  };
  lit.world.add(lit.camera, ColorAdjust, { lut: lit.assets.texture("lut") });
  const old = [lamp("quad"), bumpy("dome")];
  await lit.settle();
  lit.world.remove(lit.camera, ColorAdjust);
  states = lit.leave(
    old,
    ["quad", "dome", "lut"].map((path) => lit.assets.texture(path)),
  );
  const others = [lamp("halves"), bumpy("quad")];
  p = await lit.settle();
  got = [p.at(80, 100), p.at(120, 100)];
  check(
    "lights, surfaces and a colour table after the images of the last ones are gone",
    states.join() === "released,released,released" &&
      close(got, [
        [128, 0, 0],
        [0, 128, 0],
      ]),
    { states, got },
  );
  lit.leave(others, []);
  lit.end();
}

/**
 * These build their meshes once and then keep the picture. It must not go while they show it, has to go with them, and
 * is there again for the next one.
 */
async function keeping(
  name: string,
  s: Awaited<ReturnType<typeof watched>>,
  show: () => () => void,
) {
  const quad = s.assets.texture("quad");
  const corners = async () => {
    const p = await s.settle();
    return [p.at(85, 85), p.at(115, 85)];
  };
  const hide = show();
  const first = await corners();
  /** What is left of the picture after `seconds` and a warning. */
  const after = (seconds: number, level: "low" | "critical") => {
    for (let i = 0; i < seconds * 10; i++) s.app.frame(0.1);
    s.warn(level);
    return s.assets.status(quad).state;
  };
  const held = [after(40, "low"), after(1, "critical")];
  const shown = await corners();
  hide();
  // Boxes of the interface fade out first.
  const left = [after(5, "low"), after(0, "critical")];
  const hideAgain = show();
  const again = await corners();
  hideAgain();
  left.push(after(40, "low"));
  check(
    `${name} keeps its picture through memory warnings while it is there, and no longer`,
    held.join() === "loaded,loaded" &&
      left.join() === "loaded,released,released" &&
      [first, shown, again].every((c) => close(c, [RED, GREEN])),
    { held, left, first, shown, again },
  );
  s.end();
}

const noText = {
  createCanvas: (width: number, height: number) =>
    Object.assign(document.createElement("canvas"), { width, height }),
  loadFont: () => Effect.succeed(""),
  fetchText: () => Effect.succeed(""),
};

async function texts() {
  const s = await watched({
    plugins: [textPlugin({ platform: noText }), pixiText()],
  });
  await keeping("a text with a picture", s, () => {
    const e = s.world.spawn();
    addTransform(s.world, e, { x: 100, y: 100 });
    s.world.add(e, Text2D, { markup: true, lineHeight: 1 });
    setText(s.world, e, "[img=quad width=64 height=64]");
    return () => s.world.destroyImmediate(e);
  });
}

/** One character, "A": the whole `quad` image, 64 units wide at size 64. */
const QUAD_FONT = `info face="quad" size=64 smooth=0
common lineHeight=64 base=64 scaleW=64 scaleH=64 pages=1
page id=0 file="quad"
char id=65 x=0 y=0 width=64 height=64 xoffset=0 yoffset=0 xadvance=64 page=0`;

/** Labels outside the view do not ask for their pictures, which may go, and be other objects afterwards. */
async function textsOutOfView() {
  const platform = { ...noText, fetchText: () => Effect.succeed(QUAD_FONT) };
  const s = await watched({ plugins: [textPlugin({ platform }), pixiText()] });
  const label = (text: string, x: number, extra: object) => {
    const e = s.world.spawn();
    addTransform(s.world, e, { x, y: 100 });
    s.world.add(e, Text2D, { size: 64, lineHeight: 1, ...extra });
    setText(s.world, e, text);
  };
  label("[img=halves width=64 height=64]", 100, { markup: true });
  // The page is set up for linear scaling, so the font has a copy of it, and only that is on the GPU.
  label("A", 300, { font: s.assets.byPath("font", "quad.fnt#filter=nearest"), color: 0xffffff });
  const look = async () => {
    const p = await s.settle();
    return [p.at(85, 100), p.at(115, 100), p.at(285, 85), p.at(315, 85)];
  };
  const colors = [RED, GREEN, RED, GREEN];
  const first = await look();
  const before = s.imageBytes();
  for (let i = 0; i < 5; i++) s.frame();
  const files = ["halves", "quad"].map((path) => s.assets.texture(path));
  const states = () => files.map((h) => s.assets.status(h).state).join();
  s.assets.releaseUnused(0);
  const shown = [states(), await look()] as const;
  s.world.setField(s.camera, Transform2D, "x", 5000);
  for (let i = 0; i < 5; i++) s.frame();
  s.assets.releaseUnused(0);
  const away = states();
  const after = s.imageBytes();
  s.world.setField(s.camera, Transform2D, "x", 200);
  // The picture is one step behind, so the labels ask in the frame after this one.
  s.frame();
  const again = await look();
  check(
    "texts in view keep their picture and font page; out of view both go, and they come back",
    shown[0] === "loaded,loaded" &&
      away === "released,released" &&
      before - after === (16 * 16 + 64 * 64) * 4 &&
      [first, shown[1], again].every((c) => close(c, colors)),
    { first, shown, away, before, after, again },
  );
  s.end();
}

async function tiles() {
  const s = await watched({ plugins: [tilemapPlugin(), pixiTilemap()] });
  await keeping("a tile map", s, () => {
    const maps = s.app.get(Tilemaps);
    const tileset = maps.defineTileSet({
      grid: { shape: "square", width: 64, height: 64 },
      sources: { 1: { texture: "quad", columns: 1, rows: 1 } },
    });
    const cell = packCell({ source: 1, column: 0, row: 0 });
    const change = { x: 0, y: 0, before: EMPTY, after: cell };
    const ground = withChanges(createLayer("ground", tileset), [change]);
    const map = maps.define(writeTilemap({ layers: [ground] }));
    const { root, layers } = spawnTilemap(s.app, { map, x: 68, y: 68 });
    return () => {
      for (const e of [...layers, root]) s.world.destroyImmediate(e);
    };
  });
}

/** With texts and an interface, which needs them. */
function withUi(plugins: SceneOptions["plugins"] = []) {
  const viewport = {
    width: 400,
    height: 300,
    devicePixelRatio: 1,
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    occluded: [],
  };
  const platform = {
    ...noText,
    input: { onEvent: () => () => {}, getGamepads: () => [], getViewport: () => viewport },
    getViewport: () => viewport,
    onResize: () => () => {},
  } as unknown as Parameters<typeof uiPlugin>[0]["platform"];
  return [
    textPlugin({ platform: noText }),
    pixiText(),
    uiPlugin({ platform }),
    pixiUi(),
    ...plugins,
  ];
}

async function interfaces() {
  const s = await watched({ plugins: withUi() });
  await keeping("an image of the interface", s, () =>
    s.app
      .get(UiApi)
      .mount(() =>
        Image({ src: "quad", position: "absolute", left: 68, top: 68, width: 64, height: 64 }),
      ),
  );
}

async function afterImages() {
  const s = await watched();
  const quad = s.assets.texture("quad");
  const e = s.sprite("quad", 100, 150, 64, 64);
  s.world.add(e, AfterImage2D, { color: GREEN_RGB, alpha: 1, seconds: 0.5, count: 1 });
  await s.settle();
  const [left] = s.leave([e], [quad]);
  const shown = (await s.pixels()).at(100, 150);
  for (let i = 0; i < 40; i++) s.frame();
  const faded = (await s.pixels()).at(100, 150);
  s.assets.releaseUnused(0);
  const { state } = s.assets.status(quad);
  check(
    "an after-image keeps the picture of a sprite that is gone until it has faded, and no longer",
    left === "loaded" &&
      (shown[1] as number) > 100 &&
      close([faded], [BLACK]) &&
      state === "released",
    { left, shown, faded, state },
  );
  s.end();
}

/** `takten dev` does this when somebody saves a picture. */
async function changedFile() {
  const magenta = new Uint8ClampedArray(64 * 64 * 4).map((_, i) => (i % 4 === 1 ? 0 : 255));
  let read = () => imageAt("quad");
  const images = (path: string) => (path === "quad" ? read() : imageAt(path));
  const s = await watched({ images, plugins: withUi([tilemapPlugin(), pixiTilemap()]) });
  s.sprite("quad", 50, 50, 64, 64);
  // Half as wide as the image it is scaled like.
  s.sprite("quad#xywh=0,0,32,32", 150, 50, 128, 128);
  const maps = s.app.get(Tilemaps);
  const tileset = maps.defineTileSet({
    grid: { shape: "square", width: 64, height: 64 },
    sources: { 1: { texture: "quad", columns: 1, rows: 1 } },
  });
  const cell = packCell({ source: 1, column: 0, row: 0 });
  const ground = withChanges(createLayer("ground", tileset), [
    { x: 0, y: 0, before: EMPTY, after: cell },
  ]);
  spawnTilemap(s.app, { map: maps.define(writeTilemap({ layers: [ground] })), x: 218, y: 18 });
  s.app
    .get(UiApi)
    .mount(() =>
      Image({ src: "quad", position: "absolute", left: 318, top: 18, width: 64, height: 64 }),
    );
  /** The right of the upper half of each. */
  const look = async () => {
    const p = await s.settle();
    return [65, 165, 265, 365].map((x) => p.at(x, 35));
  };
  const first = await look();
  const bytes = s.imageBytes();
  const change = async (to: typeof read) => {
    read = to;
    const isShown = (s.assets as AssetRegistry).reload("texture", "quad");
    // Nothing waits for the new image: the old one is drawn until then.
    for (let i = 0; i < 10; i++) {
      s.frame();
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    return isShown;
  };
  const isShown = await change(() => ({ width: 64, height: 64, data: magenta }));
  const second = await look();
  const after = s.imageBytes();
  const errors = ringSink();
  configureLogging({ level: "error", sinks: [errors] });
  try {
    await change(() => {
      throw new Error("half a file");
    });
  } finally {
    configureLogging({ level: "warning" });
  }
  const logged = errors.records().map(({ properties }) => ({
    path: properties.path,
    error: String(properties.error),
  }));
  const third = await look();
  const MAGENTA = [255, 0, 255];
  const all = (color: number[]) => [color, color, color, color];
  check(
    "a file that changed is shown by a sprite, a region, a tile and the interface, and the old image is gone",
    isShown &&
      close(first, [GREEN, RED, GREEN, GREEN]) &&
      close(second, all(MAGENTA)) &&
      after === bytes,
    { isShown, first, second, bytes, after },
  );
  check(
    "a file that cannot be read leaves the last image, and the log says so for each path",
    close(third, all(MAGENTA)) &&
      logged.length === 2 &&
      logged.some((record) => record.path === "quad") &&
      logged.some((record) => record.path === "quad#xywh=0,0,32,32") &&
      logged.every((record) => record.error.includes("half a file")),
    { third, logged },
  );
  s.end();
}

export const RELEASE_SUITES: Record<string, () => Promise<unknown>> = {
  "release-scenes": scenes,
  "release-one-of-several": oneOfSeveral,
  "release-atlas": atlas,
  "release-reused-nodes": reusedNodes,
  "release-text": texts,
  "release-text-out-of-view": textsOutOfView,
  "release-tilemap": tiles,
  "release-ui": interfaces,
  "release-after-images": afterImages,
  "release-changed-file": changedFile,
};
