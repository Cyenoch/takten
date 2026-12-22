import { defineComponent, f64, type EntityId } from "@takten/ecs";
import { Camera2D, CameraShake, LocalCamera } from "@takten/camera";
import type { Plugin } from "@takten/core";
import { AmbientLight2D, PointLight2D } from "@takten/light2d";
import { defineLayers, requireView2D, SortGroup } from "@takten/render";
import { Parallax } from "@takten/sprite";
import { setText, Text2D, textPlugin } from "@takten/text";
import { addTransform, ChildOf, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { pixiText } from "../src/index";

import { IMAGES } from "./images";
import { check, close, shots } from "./report";
import { makeApp, type SceneOptions } from "./scene";

const LAYERS = defineLayers(
  "back",
  "world",
  { name: "names", space: "world", fullResolution: true },
  { name: "ui", space: "screen" },
);
const [WIDTH, HEIGHT] = [400, 120];
/** A phone held sideways. Most have 3 pixels per unit, of which `pixiRender` uses 2 unless told otherwise. */
const PHONE = { width: 844, height: 390, dpr: 2 };

/** Moves every step, so that frames in between show it between two positions. */
const Walk = defineComponent("Walk", { vx: f64(0) });
const walking: Plugin = {
  name: "walking",
  build(b) {
    b.component(Walk).system("update", "walk", (a) => {
      const q = a.world.query(Transform2D, Walk);
      const [t, walk] = q.cursors;
      return (_world, dt) => {
        for (let i = 0, n = q.count(); i < n; i++) {
          q.seek(i);
          t.x += walk.vx * dt;
        }
      };
    });
  },
};

const platform = {
  createCanvas: (width: number, height: number) =>
    Object.assign(document.createElement("canvas"), { width, height }),
  loadFont: () => Effect.succeed(""),
  fetchText: () => Effect.succeed(""),
};

async function pixelScene(
  camera: object,
  options: SceneOptions = {},
  { width, height } = { width: WIDTH, height: HEIGHT },
) {
  const s = await makeApp(width, height, {
    layers: LAYERS,
    textureFilter: "nearest",
    plugins: [textPlugin({ platform }), pixiText(), walking],
    ...options,
  });
  s.world.set(s.camera, Camera2D, { pixelSize: 1, ...camera });
  s.world.set(s.camera, Transform2D, { x: 0, y: 0 });
  const load = async () => {
    s.frame();
    await Effect.runPromise(s.assets.whenLoaded());
    s.frame();
    s.frame();
  };
  /** One channel of a row of the picture, 0 to 1. */
  const row = async (y: number, channel = 0) => {
    const data = (await s.pixels()).all();
    return Array.from({ length: WIDTH }, (_, x) => data[(y * WIDTH + x) * 4 + channel]! / 255);
  };
  return { ...s, load, row };
}

/** Where the brightness crosses one half, to a fraction of a pixel: what is mixed in one pixel tells how far. */
function borders(row: readonly number[]): number[] {
  const found: number[] = [];
  for (let x = 1; x < row.length - 1; x++) {
    const [before, at, after] = [row[x - 1]!, row[x]!, row[x + 1]!];
    if (Math.abs(after - before) < 0.9) continue;
    // Between two plain colours, or the pixel that both share.
    if (Math.abs(at - before) < 0.02) continue;
    found.push(x + (after > before ? 1 - at : at));
    x++;
  }
  return found;
}

/** The columns of the `columns` image. */
const COLUMNS = Array.from(
  { length: 224 },
  (_, x) => (IMAGES.columns().data[x * 4] as number) / 255,
);

/** How much of device pixel `x` is white when the image's middle is `middle` units right of the view's. */
function idealColumn(x: number, zoom: number, middle: number, width: number): number {
  const from = (x - width / 2) / zoom - middle + 112;
  const to = from + 1 / zoom;
  let white = 0;
  for (let i = Math.floor(from); i < to; i++) {
    white += (COLUMNS[i] ?? 0) * (Math.min(to, i + 1) - Math.max(from, i));
  }
  return white * zoom;
}

/** The furthest any pixel of the row is from that. */
const offIdeal = (row: readonly number[], zoom: number, middle: number): number =>
  Math.max(...row.map((v, x) => Math.abs(v - idealColumn(x, zoom, middle, row.length))));

async function scrolling() {
  for (const zoom of [1.5, 2.37]) {
    const s = await pixelScene({ zoom });
    s.sprite("columns", 0, 0, 224, 64, 1);
    await s.load();
    let worst = 0;
    for (let frame = 0; frame < 60; frame++) {
      const x = frame * 0.3;
      s.world.setField(s.camera, Transform2D, "x", x);
      // The picture is one step behind.
      s.frame();
      s.frame();
      worst = Math.max(worst, offIdeal(await s.row(HEIGHT / 2), zoom, -x));
      if (frame === 7) shots[`pixel-camera-${zoom}`] = (await s.pixels()).png;
    }
    check(
      `pixel camera, ${zoom} times: scrolling 0.3 pixels a frame, every column is as wide, sharp and far along as it should be`,
      worst < 0.03,
      { worst },
    );
    s.dispose();
  }
}

async function zooming() {
  const s = await pixelScene({ zoom: 1.2, zoomSmoothing: 0.2 });
  s.sprite("columns", 0.4, 0, 224, 64, 1);
  await s.load();
  s.world.setField(s.camera, Camera2D, "zoom", 3.1);
  let worst = 0;
  const zooms = new Set<number>();
  for (let frame = 0; frame < 40; frame++) {
    s.app.frame(1 / 60);
    const zoom = requireView2D(s.render.views[0]!).matrix.a;
    zooms.add(zoom);
    worst = Math.max(worst, offIdeal(await s.row(HEIGHT / 2), zoom, 0));
  }
  check(
    "pixel camera: every pixel keeps its width in every frame of a smooth zoom",
    worst < 0.04 && zooms.size === 40,
    { worst, zooms: zooms.size },
  );
  s.dispose();
}

/** A pixel that is smaller than one of the device cannot be shown: all of it is drawn as without `pixelSize`. */
async function farAway() {
  const draw = async (pixelSize: number) => {
    const s = await pixelScene({ zoom: 0.8, pixelSize });
    s.sprite("odd", 10.37, 3.61, 15, 15, 1);
    s.sprite("columns", -90.4, 0.3, 224, 64, 0);
    await s.load();
    const data = (await s.pixels()).all();
    s.dispose();
    return data;
  };
  const [pixels, plain] = [await draw(1), await draw(0)];
  const different = plain.filter((v, i) => v !== pixels[i]).length;
  const inked = plain.filter((v, i) => i % 4 === 0 && v > 128).length;
  check(
    "pixel camera: zoomed out so far that a pixel is smaller than one of the device, nothing changes",
    different === 0 && inked > 1000,
    { different, inked },
  );
}

/** A head with a hat on it and a name below, between whole pixels of each other. The picture may not change at all. */
async function together() {
  const s = await pixelScene({ zoom: 3, pixelSnap: true });
  const { world } = s;
  const hero = world.spawn();
  addTransform(world, hero, { x: 0.2, y: 0 });
  world.add(hero, SortGroup);
  world.add(hero, Walk, { vx: 37 });
  const parts = [
    s.sprite("white", 0, 4.3, 16, 8, 1),
    s.sprite("odd", 3.4, -6.7, 15, 15, 1, { zIndex: 1 }),
  ];
  for (const part of parts) world.relate(part, ChildOf, hero);
  const name = world.spawn();
  addTransform(world, name, { x: 0.6, y: 14.2 });
  world.add(name, Text2D, { size: 10, layer: 1 });
  setText(world, name, "Watchman");
  world.relate(name, ChildOf, hero);
  world.set(s.camera, Camera2D, { follow: hero });
  await s.load();
  const first = (await s.pixels()).all();
  shots["pixel-camera-together"] = (await s.pixels()).png;
  let changed = 0;
  for (let frame = 0; frame < 90; frame++) {
    s.app.frame(1 / 144);
    const now = (await s.pixels()).all();
    changed = Math.max(changed, now.filter((v, i) => Math.abs(v - first[i]!) > 2).length);
  }
  const inked = first.filter((v, i) => i % 4 === 0 && v > 128).length;
  check(
    "pixel camera: the parts and the name of a group that moves stay exactly where they are on each other",
    changed === 0 && inked > 1000,
    { changed, inked },
  );
  s.dispose();
}

/** The left border of the red sprite on screen over a second at 144 fps, where most frames are between two steps. */
async function followed(image: "odd" | "white", pixelSnap: boolean) {
  const s = await pixelScene({ zoom: 3, pixelSnap });
  const hero = s.sprite(image, 0.2, 0, image === "odd" ? 15 : 16, image === "odd" ? 15 : 16, 1);
  s.world.add(hero, Walk, { vx: 37 });
  s.world.set(s.camera, Camera2D, { follow: hero });
  await s.load();
  const at: number[] = [];
  for (let frame = 0; frame < 144; frame++) {
    s.app.frame(1 / 144);
    at.push(borders(await s.row(HEIGHT / 2))[0] ?? Number.NaN);
  }
  s.dispose();
  return Math.max(...at) - Math.min(...at);
}

async function following() {
  const snapped = [await followed("white", true), await followed("odd", true)];
  const smooth = await followed("white", false);
  check(
    "pixel camera: with pixelSnap the followed sprite stands still on screen, of even and of odd size",
    snapped.every((moved) => moved < 0.01),
    { snapped },
  );
  check("pixel camera: without pixelSnap it moves by no more than a pixel", smooth <= 3.1, {
    smooth,
  });
}

async function content() {
  const s = await pixelScene({ zoom: 2.37 }, {});
  const { world } = s;
  s.sprite("white", 0, 0, 400, 200, 0, { tint: 0x404040 });
  const group = world.spawn();
  addTransform(world, group, { x: -60, y: 0 });
  world.add(group, SortGroup, { alpha: 0.5 });
  const member = s.sprite("quad", 0, 0, 32, 32, 1);
  world.relate(member, ChildOf, group);
  const name = (layer: number, x: number) => {
    const e = world.spawn();
    addTransform(world, e, { x, y: -12 });
    world.add(e, Text2D, { size: 10, layer });
    setText(world, e, "Watchman Lv3");
    return e;
  };
  name(1, 10);
  const sharp = name(2, 10);
  world.setField(sharp, Transform2D, "y", 10);
  await s.load();
  const p = await s.pixels();
  shots["pixel-camera-content"] = p.png;
  // Half of the quad's colours over half of the grey, 8 units to each side of its middle.
  const at = (dx: number, dy: number) =>
    p.at(200 + Math.round((-60 + dx) * 2.37), 60 + Math.round(dy * 2.37));
  const faded = [at(-8, -8), at(8, -8), at(-8, 8), at(8, 8)];
  check(
    "pixel camera: a fading group is see-through as one",
    close(faded, [
      [160, 32, 32],
      [32, 160, 32],
      [32, 32, 160],
      [160, 160, 160],
    ]),
    faded,
  );
  // The same names without pixels: on the sharp layer they have to be the same picture.
  const sharpOnly = async (pixelSize: number) => {
    world.set(s.camera, Camera2D, { pixelSize, layerMask: 0b100 });
    s.frame();
    s.frame();
    return (await s.pixels()).all();
  };
  const [pixels, plain] = [await sharpOnly(1), await sharpOnly(0)];
  let different = 0;
  let inked = 0;
  for (let i = 0; i < plain.length; i++) {
    if (Math.abs(plain[i]! - pixels[i]!) > 2) different++;
    if (i % 4 === 0 && plain[i]! > 128) inked++;
  }
  check(
    "pixel camera: a full-resolution layer is drawn exactly as without pixels",
    different === 0 && inked > 50,
    { different, inked },
  );
  s.dispose();
}

async function lightAndViewports() {
  const s = await pixelScene({
    zoom: 2.5,
    viewportX: 0.5,
    viewportWidth: 0.5,
    clearColor: 0x808080,
  });
  const { world } = s;
  s.sprite("quad", 0, 0, 24, 24, 1);
  // Only the two layers of pixels are darker.
  world.add(world.spawn(), AmbientLight2D, { color: 0x808080, layerMask: 0b011 });
  s.sprite("white", 0, -18, 8, 8, 2);
  await s.load();
  const p = await s.pixels();
  shots["pixel-camera-viewport"] = p.png;
  // The middle of the right half, quarters of the picture 15 pixels around it, the sharp square above, the background.
  const got = [
    p.at(285, 45),
    p.at(315, 45),
    p.at(285, 75),
    p.at(315, 75),
    p.at(300, 15),
    p.at(380, 60),
    p.at(100, 60),
  ];
  check(
    "pixel camera in half of the canvas: the right way up, with its light, which leaves the sharp layer alone",
    close(got, [
      [128, 0, 0],
      [0, 128, 0],
      [0, 0, 128],
      [128, 128, 128],
      [255, 255, 255],
      [64, 64, 64],
      [0, 0, 0],
    ]),
    got,
  );
  s.dispose();
}

async function turnedAndShaken() {
  const s = await pixelScene({ zoom: 3 });
  const { world } = s;
  s.sprite("white", 0, 0, 16, 16, 1, { tint: 0xff0000 });
  await s.load();
  const area = async () => {
    const data = (await s.pixels()).all();
    let sum = 0;
    for (let i = 0; i < data.length; i += 4) sum += data[i]! / 255;
    return sum / 9;
  };
  const areas: number[] = [];
  for (const rotation of [0, 0.02, 0.3, 1]) {
    world.set(s.camera, Camera2D, { rotation });
    s.frame();
    s.frame();
    areas.push(await area());
  }
  shots["pixel-camera-turned"] = (await s.pixels()).png;
  world.set(s.camera, Camera2D, { rotation: 0 });
  world.add(s.camera, CameraShake, { decay: 0, maxRotation: 0, maxOffset: 6 });
  s.app.get(LocalCamera).shake(1);
  const places = new Set<number>();
  for (let i = 0; i < 20; i++) {
    s.app.frame(1 / 60);
    const [left = Number.NaN, right = Number.NaN] = borders(await s.row(HEIGHT / 2));
    areas.push(((right - left) / 3) ** 2);
    places.add(Math.round(left * 3));
  }
  check(
    "pixel camera: turned and shaken, the picture keeps its size, and shake moves it by fractions of a pixel",
    areas.every((a) => Math.abs(a - 256) < 4) && places.size > 12,
    { areas, places: places.size },
  );
  s.dispose();
}

async function parallax() {
  const s = await pixelScene({ zoom: 2.37 });
  const { world } = s;
  const far = (e: EntityId) => world.add(e, Parallax, { factorX: 0.35, factorY: 1 });
  far(s.sprite("columns", 0, 0, 224, 64, 1));
  await s.load();
  let worst = 0;
  for (let frame = 0; frame < 30; frame++) {
    const x = frame * 0.3;
    s.world.setField(s.camera, Transform2D, "x", x);
    s.frame();
    s.frame();
    // Its pixels are on those of the world, so it goes from one to the next.
    const row = await s.row(HEIGHT / 2);
    const near = [Math.floor(0.65 * x), Math.ceil(0.65 * x)];
    worst = Math.max(worst, Math.min(...near.map((at) => offIdeal(row, 2.37, at - x))));
  }
  check(
    "pixel camera: a backdrop with Parallax keeps its pixels whole and goes with the camera",
    worst < 0.03,
    { worst },
  );
  s.dispose();
}

async function phone() {
  const { width, height, dpr } = PHONE;
  const zoom = 1.7;
  const s = await pixelScene({ zoom }, { dpr }, PHONE);
  s.sprite("columns", 0, 0, 224, 64, 1);
  await s.load();
  const across = new OffscreenCanvas(width * dpr, 1).getContext("2d", {
    willReadFrequently: true,
  })!;
  let worst = 0;
  for (let frame = 0; frame < 20; frame++) {
    const x = frame * 0.3;
    s.world.setField(s.camera, Transform2D, "x", x);
    s.frame();
    s.frame();
    const image = new Image();
    image.src = await Effect.runPromise(s.render.screenshot());
    await image.decode();
    across.drawImage(image, 0, (-height * dpr) / 2);
    const { data } = across.getImageData(0, 0, width * dpr, 1);
    const row = Array.from({ length: width * dpr }, (_, i) => data[i * 4]! / 255);
    worst = Math.max(worst, offIdeal(row, zoom * dpr, -x));
    if (frame === 7) shots["pixel-camera-phone"] = image.src;
  }
  check(
    "pixel camera on 844 x 390 at 2 pixels per unit: every column is right to the pixel of the device",
    worst < 0.03 && s.canvas.width === width * dpr,
    { worst, canvas: [s.canvas.width, s.canvas.height] },
  );
  s.dispose();
}

/**
 * A frame of a phone's size with and without `pixelSize`: 400 still and 500 moving sprites, 20 names and a moving view.
 * Milliseconds, the median of 6 pairs of rounds that show the same 150 steps, each the mean of 120 frames because
 * clocks of browsers are coarse. `whole` includes waiting for the GPU, `extra` is what `pixelSize` adds to it in a pair.
 */
export async function pixelCameraCost() {
  const rows: object[] = [];
  const pixel = new Uint8Array(4);
  for (const zoom of [1, 2]) {
    for (const lights of [0, 8]) {
      const s = await pixelScene({ zoom, pixelSize: 0 }, { dpr: PHONE.dpr }, PHONE);
      const gl = s.canvas.getContext("webgl2")!;
      const [w, h] = [PHONE.width / zoom, PHONE.height / zoom];
      const place = (i: number) => [((i * 67) % w) - w / 2, ((i * 31) % h) - h / 2] as const;
      for (let i = 0; i < 400; i++) s.sprite("quad", ...place(i), 32, 32, 0);
      const moving = Array.from({ length: 500 }, (_, i) =>
        s.sprite("white", ...place(i), 16, 16, 1),
      );
      for (let i = 0; i < 20; i++) {
        const name = s.world.spawn();
        const [x, y] = place(i * 7);
        addTransform(s.world, name, { x, y });
        s.world.add(name, Text2D, { size: 10, layer: 2 });
        setText(s.world, name, "Watchman");
      }
      if (lights > 0) s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x404040 });
      for (let i = 0; i < lights; i++) {
        const lamp = s.world.spawn();
        const [x, y] = place(i * 53);
        addTransform(s.world, lamp, { x, y });
        s.world.add(lamp, PointLight2D, { range: 120 });
      }
      await s.load();
      const round = (pixelSize: 0 | 1) => {
        s.world.setField(s.camera, Camera2D, "pixelSize", pixelSize);
        let [submit, whole] = [0, 0];
        for (let f = 0; f < 150; f++) {
          s.world.setField(s.camera, Transform2D, "x", Math.sin(f / 60) * 20);
          moving.forEach((e, i) =>
            s.world.setField(e, Transform2D, "x", place(i)[0] + (f / 60) * ((i % 5) - 2)),
          );
          s.app.step();
          const start = performance.now();
          s.app.frame(0);
          const submitted = performance.now();
          // Waits for the GPU.
          gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
          if (f < 30) continue;
          submit += submitted - start;
          whole += performance.now() - start;
        }
        return { submit: submit / 120, whole: whole / 120 };
      };
      const pairs = Array.from({ length: 6 }, (_, i) => {
        // Takes turns in going first.
        if (i % 2 === 0) return { 0: round(0), 1: round(1) };
        const second = round(1);
        return { 0: round(0), 1: second };
      });
      const median = (of: (pair: (typeof pairs)[number]) => number) => {
        const sorted = pairs.map(of).sort((x, y) => x - y);
        return Number(((sorted[2]! + sorted[3]!) / 2).toFixed(3));
      };
      for (const pixelSize of [0, 1] as const) {
        round(pixelSize);
        const stop = s.render.collectStats();
        s.frame();
        const { draws, textureBytes } = s.render.stats;
        stop();
        rows.push({
          zoom,
          lights,
          pixelSize,
          draws,
          textureBytes,
          submit: median((pair) => pair[pixelSize].submit),
          whole: median((pair) => pair[pixelSize].whole),
          ...(pixelSize === 1 ? { extra: median((pair) => pair[1].whole - pair[0].whole) } : {}),
        });
      }
      s.dispose();
    }
  }
  return rows;
}

export const PIXEL_CAMERA_SUITES: Record<string, () => Promise<unknown>> = {
  "pixel-camera-scrolling": scrolling,
  "pixel-camera-zooming": zooming,
  "pixel-camera-far-away": farAway,
  "pixel-camera-following": following,
  "pixel-camera-together": together,
  "pixel-camera-content": content,
  "pixel-camera-viewport": lightAndViewports,
  "pixel-camera-turned": turnedAndShaken,
  "pixel-camera-parallax": parallax,
  "pixel-camera-phone": phone,
};
