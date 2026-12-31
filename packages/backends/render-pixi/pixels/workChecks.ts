import { xxHash32Words, type EntityId } from "@takten/ecs";
import { Camera2D } from "@takten/camera";
import { AmbientLight2D, LightOccluder2D, PointLight2D, SpriteNormal } from "@takten/light2d";
import { ParticleEmitter, Particles, particlesPlugin } from "@takten/particles";
import {
  Bloom,
  BlendMode,
  ColorAdjust,
  defineLayers,
  defineShader,
  Material,
  RenderTarget2D,
  setUniforms,
  shaderHandle,
  targetTexture,
  Vignette,
} from "@takten/render";
import { Flash2D, Sprite } from "@takten/sprite";
import { CHUNK_SIZE, spawnTilemap, tilemapPlugin, Tilemaps } from "@takten/tilemap";
import { addTransform, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { PixiRender, pixiParticles, pixiTilemap } from "../src/index";
import { gpuIdle, measuredFrame, GpuWorkCounter, saltShaders, type GpuWork } from "./gpuWork";
import { check, close, shots } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";

const [WIDTH, HEIGHT] = [1280, 720];

/** Include the dependent pick or read in the first-use interval, while retaining the frame counters. */
export async function spatialFirstUse(s: Scene, read: () => Promise<void>) {
  const { app, render } = s;
  if (!(render instanceof PixiRender)) throw new Error("Missing Pixi device");
  const stop = render.collectStats();
  try {
    render.requestFrameDiagnostic(undefined, {});
    const start = performance.now();
    app.frame(0);
    const frameMs = performance.now() - start;
    const report = render.consumeFrameDiagnostic()!;
    await read();
    const { stats } = report;
    return {
      programs: render.compilationCount,
      backend: report.backend,
      tier: render.quality,
      generation: render.deviceGeneration,
      gpu: report.gpuMs ?? report.gpuUnavailable,
      colorPrograms: stats.programsCompiled,
      uploads: stats.uploadBytes,
      textures: stats.textureUploads?.length ?? 0,
      samples: report.spatial!.views[0]!.quality?.samples,
      shadowTriangles: report.spatial!.views[0]!.lighting?.cost.shadowTriangles,
      frameMs,
      completeMs: performance.now() - start,
    };
  } finally {
    stop();
  }
}

const PULSE = defineShader({
  name: "pulse",
  spriteBatch: "mixed",
  uniforms: { amount: "float", color: "vec3" },
  fragment: `vec4 effect(vec2 uv) {
  vec4 c = source(uv);
  return vec4(mix(c.rgb, color * c.a, amount * (0.5 + 0.5 * sin(uTime + uv.x * 6.0))), c.a);
}`,
  wgsl: `fn effect(uv: vec2<f32>) -> vec4<f32> {
  let c = source(uv);
  return vec4<f32>(mix(c.rgb, color * c.a, amount * (0.5 + 0.5 * sin(uTime + uv.x * 6.0))), c.a);
}`,
});

interface Stress {
  readonly sprites: number;
  /** How many of the sprites have a custom shader; with `mixed` they are spread evenly between the others. */
  readonly shaded?: number;
  readonly mixed?: boolean;
  readonly independent?: boolean;
  /** Those with a shader have two image files in turn, so that no two neighbours can be drawn together. */
  readonly twoImages?: boolean;
  /** 2,000 particles and bloom. */
  readonly effects?: boolean;
  readonly lights?: number;
  readonly tiles?: boolean;
}

/** A scene in which every sprite moves. */
async function stress(options: Stress) {
  const {
    sprites: count,
    shaded = 0,
    mixed = false,
    twoImages = false,
    effects = false,
    lights = 0,
    tiles = false,
  } = options;
  const plugins = [
    particlesPlugin(),
    pixiParticles(),
    ...(tiles ? [tilemapPlugin(), pixiTilemap()] : []),
  ];
  const s = await makeApp(WIDTH, HEIGHT, { plugins });
  s.render.setQuality("high");
  const every = shaded > 0 ? Math.floor(count / shaded) : 0;
  const x = (i: number, step: number) => (i * 67 + step * ((i % 5) + 1)) % WIDTH;
  const treatment = options.independent
    ? defineShader({ ...PULSE, name: "separate-pulse", spriteBatch: undefined })
    : PULSE;
  const handle = shaded ? shaderHandle(s.assets, treatment) : 0;
  const moving: EntityId[] = [];
  for (let i = 0; i < count; i++) {
    const custom = mixed ? i % every === 0 : i < shaded;
    const image = i % 2 && (!custom || twoImages) ? "white" : "quad";
    const e = s.sprite(image, x(i, 0), (i * 31) % HEIGHT, 16, 16, tiles ? 1 : 0);
    if (custom) {
      s.world.add(e, Material, { shader: handle });
      setUniforms(s.world, e, Material, treatment, { amount: (i % 10) / 10, color: [1, 0.5, 0] });
    }
    moving.push(e);
  }
  if (tiles) {
    const tilemaps = s.app.get(Tilemaps);
    const tileset = tilemaps.defineTileSet({
      grid: { shape: "square", width: 16, height: 16 },
      sources: {
        "1": { texture: "white", columns: 1, rows: 1, tiles: { "0,0": { tint: "#264864" } } },
      },
    });
    s.assets.texture("white");
    const rows = Array<string>(CHUNK_SIZE).fill(`${CHUNK_SIZE}*1:0,0`);
    const chunks = Object.fromEntries(
      Array.from({ length: 6 }, (_, i) => [`${i % 3},${(i / 3) | 0}`, rows]),
    );
    const map = tilemaps.define({ layers: [{ name: "floor", tileset, chunks }] });
    spawnTilemap(s.app, { map });
  }
  if (effects) {
    s.world.add(s.camera, Bloom, { threshold: 0.6 });
    const effect = s.app.get(Particles).effects.inline({
      max: 500,
      lifetime: 1,
      loop: true,
      rate: 500,
      spread: Math.PI,
      speed: [40, 160],
    });
    for (let i = 0; i < 4; i++) {
      const e = s.world.spawn();
      addTransform(s.world, e, { x: 200 + i * 280, y: HEIGHT / 2 });
      s.world.add(e, ParticleEmitter, { effect, layer: 1 });
    }
  }
  if (lights > 0) {
    s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x303030 });
    for (let i = 0; i < 20; i++) {
      const wall = s.world.spawn();
      addTransform(s.world, wall, { x: (i * 331) % WIDTH, y: (i * 197) % HEIGHT });
      const points = [-12, -12, 12, -12, 12, 12, -12, 12];
      s.world.add(wall, LightOccluder2D, { pointCount: 4, points });
    }
    for (let i = 0; i < lights; i++) {
      const lamp = s.world.spawn();
      addTransform(s.world, lamp, { x: x(i * 3, 0), y: (i * 251) % HEIGHT });
      s.world.add(lamp, PointLight2D, { range: 260, castShadows: true, energy: 0.8 });
      moving.push(lamp);
    }
  }
  await Effect.runPromise(s.assets.whenLoaded());
  let step = 0;
  return {
    s,
    moving: moving as readonly EntityId[],
    /** Moves everything; what drawing costs is in `s.app.frame(0)`. */
    move() {
      step++;
      moving.forEach((e, i) => s.world.setField(e, Transform2D, "x", x(i, step)));
      s.app.stepN(1);
    },
  };
}

type Running = Awaited<ReturnType<typeof stress>>;

/** The most of everything in any of 60 frames, after 90 in which buffers grow. */
function workOf({ s, move }: Running): GpuWork {
  const counter = new GpuWorkCounter();
  try {
    for (let i = 0; i < 90; i++) {
      move();
      s.app.frame(0);
    }
    counter.take(); // Drop the warmup calls.
    const most = counter.take();
    for (let i = 0; i < 60; i++) {
      move();
      s.app.frame(0);
      const work = counter.take();
      for (const key of Object.keys(most) as (keyof GpuWork)[]) {
        most[key] = Math.max(most[key], work[key]);
      }
    }
    return most;
  } finally {
    counter.stop();
  }
}

const created = ({ buffers, textures, bindGroups, pipelines, others }: GpuWork) =>
  buffers + textures + bindGroups + pipelines + others;

const mean = (values: readonly number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const ms = (value: number) => Number(value.toFixed(2));

/** Means, because clocks of browsers are coarse. Nothing is wrapped while the CPU is timed. */
async function timeOf({ s, move }: Running): Promise<{ cpuMs: number; gpuMs: number | string }> {
  const cpu: number[] = [];
  for (let i = 0; i < 360; i++) {
    move();
    const start = performance.now();
    s.app.frame(0);
    if (i >= 60) cpu.push(performance.now() - start);
    await gpuIdle(s);
  }
  const device = BACKEND === "webgpu" ? s.devices.at(-1) : undefined;
  if (!device?.features.has("timestamp-query")) {
    return { cpuMs: ms(mean(cpu)), gpuMs: "no timer" };
  }
  const gpu: number[] = [];
  for (let i = 0; i < 150; i++) {
    move();
    const handle = s.render.requestFrameDiagnostic();
    s.app.frame(0);
    const report = await measuredFrame(s.render, handle);
    if (report.gpuMs === undefined)
      return { cpuMs: ms(mean(cpu)), gpuMs: report.gpuUnavailable ?? "no timer" };
    if (i >= 30) gpu.push(report.gpuMs);
  }
  return { cpuMs: ms(mean(cpu)), gpuMs: ms(mean(gpu)) };
}

const EVERYTHING = { effects: true, lights: 4 } as const;

const SCENES: Record<string, Stress> = {
  "4000 sprites": { sprites: 4000 },
  "4000 sprites, 2000 particles, bloom": { sprites: 4000, effects: true },
  "the same, 1 sprite with a shader": { sprites: 4000, effects: true, shaded: 1 },
  "the same, 2000 with a shader": { sprites: 4000, effects: true, shaded: 2000 },
  "the same, all with a shader": { sprites: 4000, effects: true, shaded: 4000 },
  "the same, every 8th with a shader": {
    sprites: 4000,
    effects: true,
    shaded: 500,
    mixed: true,
  },
  "the same, 2000 with a shader, two images in turn": {
    sprites: 4000,
    effects: true,
    shaded: 2000,
    twoImages: true,
  },
  "500 sprites, 32 shadow lights, bloom": { sprites: 500, effects: true, lights: 32 },
};

/** A frame in which everything moves creates nothing, and sends as much with many sprites as with few. */
async function steadyFrames() {
  const work: GpuWork[] = [];
  for (const sprites of [80, 800]) {
    const running = await stress({ sprites, shaded: sprites / 8, mixed: true, ...EVERYTHING });
    work.push(workOf(running));
    running.s.dispose();
  }
  const [few, many] = work as [GpuWork, GpuWork];
  check("a steady frame creates no GPU objects", created(few) + created(many) === 0, work);
  check(
    "ten times as many sprites need no more buffer writes and submits",
    many.bufferWrites <= few.bufferWrites && many.submits <= few.submits,
    work,
  );
  if (BACKEND === "webgpu") {
    check(
      "a frame with bloom, lights and shaders is one submit and one buffer write",
      many.submits === 1 && many.bufferWrites === 1,
      work,
    );
  }
}

/** Images that pass each other, leave and come back are new to nobody, and each stays itself. */
async function reordered() {
  const s = await makeApp(300, 100);
  const images = ["magenta", "yellow", "white"] as const;
  const colors = [
    [255, 0, 255],
    [255, 255, 0],
    [255, 255, 255],
  ];
  const sprites = images.map((image, i) => s.sprite(image, 120 + i * 30, 50, 80, 80));
  const show = (order: readonly number[], hidden = -1) => {
    sprites.forEach((e, i) => {
      s.world.setField(e, Sprite, "zIndex", order.indexOf(i));
      s.world.setField(e, Sprite, "visible", i !== hidden);
    });
    s.frame();
  };
  await Effect.runPromise(s.assets.whenLoaded());
  for (let i = 0; i < 3; i++) s.frame();
  const orders = [
    [0, 1, 2],
    [2, 1, 0],
    [1, 2, 0],
    [2, 0, 1],
  ];
  const counter = new GpuWorkCounter();
  const seen: number[][] = [];
  const swapped: number[][] = [];
  const [first] = sprites as [EntityId];
  let made = 0;
  for (const order of orders) {
    counter.take();
    for (const hidden of [0, 1, 2, -1]) show(order, hidden);
    made += created(counter.take());
    // All three are there, and the last of the order is in front.
    seen.push((await s.pixels()).at(150, 50));
    // Pixi writes the new image into the batch that is there.
    s.world.setField(first, Sprite, "texture", s.assets.texture("white"));
    s.frame();
    swapped.push((await s.pixels()).at(107, 50));
    s.world.setField(first, Sprite, "texture", s.assets.texture("magenta"));
  }
  counter.stop();
  check(
    "images that change their order or are hidden for a while create nothing",
    made === 0,
    made,
  );
  const front = orders.map((order) => colors[order.at(-1) as number] as number[]);
  check("and the one in front is the one that is seen", close(seen, front), seen);
  check(
    "a sprite that changes to another image of its batch shows it",
    close(
      swapped,
      orders.map(() => [255, 255, 255]),
    ),
    swapped,
  );
  s.dispose();
}

const PLAIN = defineShader({
  name: "plain",
  uniforms: { unused: "vec4", strength: "float" },
  fragment: "vec4 effect(vec2 uv) { return source(uv) * strength; }",
  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * strength; }",
});

/**
 * Sprites with a shader that changes nothing look like those without: their order with plain ones between them, places,
 * mirrors, anchors, colours and parameters. A second camera, whose picture is drawn first, sees them from elsewhere.
 */
async function shadedLikePlain() {
  const pictures: Uint8ClampedArray[] = [];
  for (const shaded of [false, true]) {
    const s = await makeApp(400, 300);
    for (let i = 0; i < 60; i++) {
      const [x, y] = [30 + ((i * 47) % 340), 30 + ((i * 29) % 240)];
      const e = s.sprite("quad", x, y, 40 + (i % 3) * 20, 50, 0, {
        zIndex: i % 4,
        tint: [0xffffff, 0xff8040, 0x40c0ff][i % 3] as number,
        alpha: i % 5 ? 1 : 0.5,
        flipX: i % 2 === 0,
        flipY: i % 7 === 0,
        anchorX: (i % 3) / 2,
        anchorY: (i % 4) / 3,
      });
      s.world.setField(e, Transform2D, "rotation", i * 0.4);
      if (i % 6 === 0) s.world.add(e, Flash2D, { color: 0x00ff00, amount: 0.5 });
      if (!shaded || i % 5 === 1) continue;
      s.world.add(e, Material, { shader: shaderHandle(s.assets, PLAIN) });
      setUniforms(s.world, e, Material, PLAIN, { strength: 1 });
    }
    const camera = s.world.spawn();
    addTransform(s.world, camera, { x: 120, y: 90 });
    s.world.add(camera, Camera2D, { order: -5 });
    const texture = targetTexture(s.assets, "small");
    s.world.add(camera, RenderTarget2D, { texture, width: 100, height: 80 });
    s.sprite("target:small", 340, 250, 100, 80, 1);
    await Effect.runPromise(s.assets.whenLoaded());
    for (let i = 0; i < 3; i++) s.frame();
    const p = await s.pixels();
    shots[`shaded-${shaded}`] = p.png;
    pictures.push(p.all());
    s.dispose();
  }
  const [plain, custom] = pictures as [Uint8ClampedArray, Uint8ClampedArray];
  let most = 0;
  let over = 0;
  let colored = 0;
  plain.forEach((v, i) => {
    const off = Math.abs(v - (custom[i] as number));
    most = Math.max(most, off);
    if (off > 2) over++;
    if (i % 4 < 3 && v > 0) colored++;
  });
  check(
    "sprites with a shader that changes nothing look like plain ones",
    most <= 2 && colored > 1e4,
    { most, over, colored },
  );
}

/** Neighbours with one shader and image are one draw call and keep their own parameters; a plain sprite splits them. */
async function shadedRuns() {
  const s = await makeApp(400, 100);
  const strengths = [1, 0.5, 0.25, 1];
  strengths.forEach((strength, i) => {
    const e = s.sprite("white", 50 + i * 100, 50, 60, 60, 0, { zIndex: i < 3 ? 0 : 2 });
    s.world.add(e, Material, { shader: shaderHandle(s.assets, PLAIN) });
    setUniforms(s.world, e, Material, PLAIN, { strength });
  });
  const between = s.sprite("white", 350, 50, 80, 80, 0, { zIndex: 1, tint: 0xff0000 });
  await Effect.runPromise(s.assets.whenLoaded());
  const stop = s.render.collectStats();
  for (let i = 0; i < 3; i++) s.frame();
  const { draws } = s.render.stats;
  const p = await s.pixels();
  const seen = strengths.map((_, i) => p.at(50 + i * 100, 50)[0] as number);
  const rim = p.at(350 + 35, 50);
  // Without the plain one, the last joins the others.
  s.world.destroyImmediate(between);
  for (let i = 0; i < 3; i++) s.frame();
  const { draws: together } = s.render.stats;
  stop();
  check(
    "sprites with one shader are drawn together, in order, each with its own parameters",
    draws === 3 &&
      together === 1 &&
      seen.every((v, i) => Math.abs(v - 255 * (strengths[i] as number)) <= 2) &&
      close([rim], [[255, 0, 0]]),
    { draws, together, seen, rim },
  );
  s.dispose();
}

/** The ECS changes only Material, leaving the same texture, transform and sprite in place. */
async function switchTreatment() {
  const s = await makeApp(128, 64);
  const { world, assets } = s;
  try {
    const e = s.sprite("white", 64, 32, 80, 60);
    const white = assets.texture("white");
    const mask = assets.texture("frame");
    const full = shaderHandle(assets, PLAIN);
    const masked = shaderHandle(assets, maskProgram);
    world.add(e, Material, { shader: full, map: white });
    setUniforms(world, e, Material, PLAIN, { strength: 1 });
    await Effect.runPromise(assets.whenLoaded());
    const sample = async () => {
      s.frame();
      return (await s.pixels("display")).at(64, 32);
    };
    s.frame();
    const original = await sample();
    world.set(e, Material, { shader: masked });
    setUniforms(world, e, Material, maskProgram, { opacity: 1, tint: [1, 0, 0] });
    const changed = await sample();
    world.set(e, Material, { map: mask });
    const cut = await sample();
    check(
      "program and map edits take effect on the next frame",
      close(
        [original, changed, cut],
        [
          [255, 255, 255],
          [255, 0, 0],
          [0, 0, 0],
        ],
      ),
      { original, changed, cut },
    );
  } finally {
    s.dispose();
  }
}

async function mixedWork() {
  const measure = async (shaded: number, extra: Partial<Stress> = {}) => {
    const { s, move } = await stress({ sprites: 4000, effects: true, shaded, ...extra });
    const stop = s.render.collectStats();
    const counter = new GpuWorkCounter();
    try {
      for (let i = 0; i < 90; i++) {
        move();
        s.app.frame(0);
      }
      counter.take();
      s.render.requestFrameDiagnostic();
      move();
      s.app.frame(0);
      const calls = counter.take().draws;
      const { draws, drawn, vertices, uploadBytes } = s.render.stats;
      const report = s.render.consumeFrameDiagnostic()!;
      check(
        `mixed ${shaded} ${JSON.stringify(extra)}: backend draws`,
        calls === draws && calls > 0 && drawn >= 4000,
        { calls, draws, drawn, vertices, uploadBytes, breaks: report.batchBreaks.length },
      );
      const pixels = (await s.pixels()).all();
      return { draws, pixels };
    } finally {
      counter.stop();
      stop();
      s.dispose();
    }
  };
  const contiguous = await measure(500);
  const mixed = await measure(500, { mixed: true });
  const independent = await measure(500, { mixed: true, independent: true });
  const single = await measure(2000);
  const two = await measure(2000, { twoImages: true });
  const reference = await measure(2000, { twoImages: true, independent: true });
  const equal = (a: Uint8ClampedArray, b: Uint8ClampedArray) =>
    a.every((v, i) => Math.abs(v - b[i]!) <= 1);
  check(
    `every eighth: ${mixed.draws} vs ${contiguous.draws} draws`,
    mixed.draws <= contiguous.draws + 32,
    { independent: independent.draws },
  );
  check(`two sources: ${two.draws} vs ${single.draws} draws`, two.draws <= single.draws + 8, {
    independent: reference.draws,
  });
  check(
    "interleaved and alternating inputs match individual ordered shaders",
    equal(mixed.pixels, independent.pixels) && equal(two.pixels, reference.pixels),
    {},
  );
}

const maskProgram = defineShader({
  name: "ordered-mask",
  spriteBatch: "mixed",
  uniforms: { opacity: "float", tint: "vec3" },
  fragment: `vec4 effect(vec2 uv) {
    if (uv.y < 0.08) discard;
    return source(uv) * vec4(tint,1.0) * (opacity * map(uv).a);
  }`,
  wgsl: `fn effect(uv: vec2<f32>) -> vec4<f32> {
    if (uv.y < 0.08) { discard; }
    return source(uv) * vec4<f32>(tint,1.0) * (opacity * map(uv).a);
  }`,
});

export async function coverageCost() {
  const s = await makeApp(WIDTH, HEIGHT);
  const { world, assets } = s;
  s.render.setQuality("high");
  const floor = s.sprite("white", WIDTH / 2, HEIGHT / 2, WIDTH, HEIGHT);
  world.add(floor, SpriteNormal, { texture: assets.texture("slopes") });
  const lamp = world.spawn();
  addTransform(world, lamp, { x: 480, y: 360 });
  world.add(lamp, PointLight2D, { range: 660, energy: 0.6 });
  const front = s.sprite("white", WIDTH / 2, HEIGHT / 2, 640, 360, 0, { zIndex: 1, alpha: 0.75 });
  const shader = shaderHandle(assets, maskProgram);
  const map = assets.texture("frame");
  const rows = [];
  try {
    await Effect.runPromise(assets.whenLoaded());
    const moving = [front];
    let step = 0;
    const move = () => {
      world.setField(front, Transform2D, "x", 480 + (step++ % 300));
      s.app.stepN(1);
    };
    for (const cutout of [false, true]) {
      if (cutout) {
        world.add(front, Material, { shader, map });
        setUniforms(world, front, Material, maskProgram, { opacity: 1, tint: [1, 1, 1] });
      }
      step = 0;
      const scene = { s, moving, move };
      const { draws } = workOf(scene);
      rows.push({ cutout, draws, ...(await timeOf(scene)) });
    }
    check(
      "coverage costs include both visible surfaces",
      rows.every((row) => row.draws > 0),
      rows,
    );
    return rows;
  } finally {
    s.dispose();
  }
}

async function orderedBarriers() {
  const scene = async (mixed: boolean) => {
    const s = await makeApp(256, 192, {
      layers: defineLayers({ name: "actors", space: "world", sort: "y" }, "target"),
    });
    const { assets, world, render } = s;
    try {
      const camera = world.spawn();
      addTransform(world, camera, { x: 128, y: 96 });
      world.add(camera, Camera2D, { layerMask: 2, order: -2 });
      const target = targetTexture(assets, "mask-source");
      world.add(camera, RenderTarget2D, { texture: target, width: 64, height: 64, clearAlpha: 0 });
      world.set(s.camera, Camera2D, { layerMask: 1 });
      s.sprite("frame", 128, 96, 64, 64, 1);
      const mask = assets.texture("frame");
      const white = assets.texture("white");
      const shader = shaderHandle(
        assets,
        mixed ? maskProgram : { ...maskProgram, spriteBatch: undefined },
      );
      const custom = shaderHandle(assets, PLAIN);
      const images = [
        "white",
        "quad",
        "halves",
        "odd",
        "columns",
        "yellow",
        "ball",
        "magenta",
        "cobbles",
      ];
      const actors = images.map((image, i) => {
        const e = s.sprite(image, 24 + i * 25, 86 + i, 52, 56, 0, {
          alpha: 0.65,
          flipX: i % 2 === 0,
          zIndex: -1,
        });
        world.add(e, Material, { shader, map: mask });
        setUniforms(world, e, Material, maskProgram, {
          opacity: 0.5 + i * 0.05,
          tint: [0.8, 0.9, 0.4],
        });
        return e;
      });
      const overlapping = Array.from({ length: 10 }, (_, i) => {
        const e = s.sprite(i % 2 ? "white" : "quad", 100 + 6 * i, 75 + i * 5, 64, 66, 0, {
          alpha: 0.45,
          tint: i % 3 ? 0xffcccc : 0xcbceff,
        });
        if (i === 1 || i === 6) {
          world.add(e, Flash2D, { amount: 0.6, color: 0x00ff00 });
        } else if (i === 8) {
          world.add(e, Material, { shader: custom });
          setUniforms(world, e, Material, PLAIN, { strength: 0.7 });
        } else {
          world.add(e, Material, {
            shader,
            map: i === 3 ? white : i === 7 ? target : mask,
            blend: i === 5 ? BlendMode.Add : BlendMode.Normal,
          });
          setUniforms(world, e, Material, maskProgram, {
            opacity: 1 - i * 0.06,
            tint: [0.25 + i * 0.07, 0.7, 1],
          });
        }
        return e;
      });
      await Effect.runPromise(assets.whenLoaded());
      const frames: Uint8ClampedArray[] = [];
      for (const step of [0, 1, 2]) {
        if (step === 2) await s.loseGpu();
        if (step === 1) {
          world.setField(overlapping[1]!, Transform2D, "y", 109);
          world.setField(overlapping[6]!, Transform2D, "y", 78);
          world.setField(actors[0]!, Sprite, "texture", assets.texture("quad"));
        }
        s.frame();
        s.frame();
        render.requestFrameDiagnostic();
        s.frame();
        const diag = render.consumeFrameDiagnostic()!;
        if (mixed && step === 0) {
          const records = diag.batchBreaks.filter((row) => row.entity !== undefined);
          const reasons = new Set(records.map((r) => r.reason));
          const capacity = records.find((row) => row.reason === "texture_limit");
          check(
            `frame inspector: ${capacity?.sourceSlots} source slots, mask, blend, destination and independent program`,
            !!capacity &&
              capacity.entity === actors[capacity.sourceSlots!] &&
              capacity.world === "game" &&
              capacity.view?.entity === s.camera &&
              capacity.texture === world.getField(capacity.entity!, Sprite, "texture") &&
              capacity.material === maskProgram.name &&
              reasons.has("material_map") &&
              reasons.has("target_read") &&
              reasons.has("blend_mode") &&
              records.some(
                (r) => r.ineligible === "independent_program" && r.entity === overlapping[8],
              ),
            records,
          );
        }
        frames.push((await s.pixels()).all());
      }
      return frames;
    } finally {
      s.dispose();
    }
  };
  const reference = await scene(false);
  const batched = await scene(true);
  for (let i = 0; i < batched.length; i++) {
    const pixels = batched[i]!;
    let max = 0;
    for (let j = 0; j < pixels.length; j++)
      max = Math.max(max, Math.abs(pixels[j]! - reference[i]![j]!));
    check(
      `ordered treatment pixels across Y crossings and recovery ${i}`,
      max <= 1 && pixels.some((v, j) => j % 4 !== 3 && v > 40),
      { max },
    );
  }
  check(
    "the crossing changes the image, device recovery preserves it",
    batched[0]!.some((v, i) => v !== batched[1]![i]) &&
      batched[1]!.every((v, i) => v === batched[2]![i]),
    {},
  );
}

async function atlasReplay() {
  const {
    before,
    after,
    decisions,
  }: Awaited<ReturnType<typeof import("./atlasPlan").atlasFixture>> = await (
    await fetch("/atlas-plan.json")
  ).json();
  const measure = async ({ published }: typeof before) => {
    const s = await makeApp(320, 160, { published });
    const stop = s.render.collectStats();
    try {
      const shader = shaderHandle(s.assets, PLAIN);
      const sequence = ["ball", "magenta", "ball", "magenta", "ball", "white", "yellow"];
      for (const [i, image] of sequence.entries()) {
        const e = s.sprite(image + ".png", 18 + 43 * i, 96, 48, 48, 0, {
          anchorX: 0.27,
          anchorY: 0.68,
          flipX: i % 2 === 0,
        });
        s.world.add(e, Material, { shader });
        setUniforms(s.world, e, Material, PLAIN, { strength: 1 });
      }
      await Effect.runPromise(s.assets.whenLoaded());
      let uploadBytes = 0;
      for (let i = 0; i < 3; i++) {
        s.frame();
        uploadBytes += s.render.stats.uploadBytes;
      }
      const draws = s.render.stats.draws;
      const pixels = (await s.pixels()).all();
      return { draws, uploadBytes, pixels };
    } finally {
      stop();
      s.dispose();
    }
  };
  const a = await measure(before);
  const b = await measure(after);
  const reasons = new Set(decisions.map((d) => d.reason));
  const detail = { decisions, before: before.pages, after: after.pages };
  check(
    `repack: ${before.transitions} -> ${after.transitions} transitions, ${a.draws} -> ${b.draws} draws, ${a.uploadBytes} -> ${b.uploadBytes} upload bytes, ${before.residentBytes} -> ${after.residentBytes} resident bytes`,
    a.draws === 7 &&
      b.draws === 3 &&
      a.uploadBytes > 0 &&
      b.uploadBytes > 0 &&
      before.transitions > after.transitions &&
      after.residentBytes <= 65536 &&
      reasons.has("filter") &&
      reasons.has("residency"),
    detail,
  );
  check(
    "reloaded atlas matches ordered pivots, trim and filtered edges",
    a.pixels.some((v, i) => i % 4 !== 3 && v > 0) &&
      a.pixels.every((v, i) => Math.abs(v - b.pixels[i]!) <= 1),
    detail,
  );
}

async function shadedSurfaceCrowd() {
  const s = await makeApp(1024, 512, { maxEntities: 5000 });
  const stop = s.render.collectStats();
  try {
    const { world, assets, render } = s;
    render.setQuality("high");
    const floor = s.sprite("white", 512, 256, 1024, 512);
    world.add(floor, SpriteNormal, { texture: assets.texture("slopes") });
    world.add(world.spawn(), AmbientLight2D, { color: 0x101010 });
    const lamp = world.spawn();
    addTransform(world, lamp, { x: 512, y: 256 });
    world.add(lamp, PointLight2D, { range: 1024 });
    const shader = shaderHandle(assets, PLAIN);
    const mixedShader = shaderHandle(assets, {
      ...PLAIN,
      name: "mixedCoverage",
      spriteBatch: "mixed",
    });
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    s.frame();
    const control = (await s.pixels()).all();
    const crowd = [];
    for (let i = 0; i < 4096; i++) {
      const e = s.sprite("white", (i % 128) * 8 + 4, Math.floor(i / 128) * 16 + 8, 8, 16, 0, {
        zIndex: 1,
      });
      crowd.push(e);
      world.add(e, Material, { shader });
      setUniforms(world, e, Material, PLAIN, { strength: 0 });
    }
    await Effect.runPromise(render.prepare());
    s.frame();
    s.frame();
    const { draws, drawn } = render.stats;
    const actual = (await s.pixels()).all();
    check(
      `4,096 transparent materials over a normal map: ${draws} draws`,
      drawn >= 4097 && draws < 20 && actual.every((v, i) => v === control[i]),
      { draws, drawn },
    );
    for (let i = 0; i < crowd.length; i += 2) {
      world.remove(crowd[i]!, Material);
    }
    s.frame();
    s.frame();
    const { draws: count, drawn: alternatingDrawn } = render.stats;
    const alternating = (await s.pixels()).all();
    for (let i = 1; i < crowd.length; i += 2)
      world.set(crowd[i]!, Material, { shader: mixedShader });
    s.frame();
    s.frame();
    const { draws: mixedCount, drawn: mixedDrawn } = render.stats;
    const mixedPixels = (await s.pixels()).all();
    for (let i = 1; i < crowd.length; i += 2) world.set(crowd[i]!, Sprite, { visible: false });
    s.frame();
    s.frame();
    const reference = (await s.pixels()).all();
    check(
      `4,096 alternating independent and ordinary sprites: ${count} draws`,
      alternatingDrawn >= 4097 &&
        alternating.some((v, i) => v !== control[i]) &&
        alternating.every((v, i) => v === reference[i]),
      { count, alternatingDrawn },
    );
    check(
      `4,096 alternating mixed and ordinary sprites: ${mixedCount} draws`,
      mixedDrawn >= 4097 && mixedCount < 20 && mixedPixels.every((v, i) => v === reference[i]),
      { mixedCount, mixedDrawn },
    );
  } finally {
    stop();
    s.dispose();
  }
}

export const WORK_SUITES: Record<string, () => Promise<unknown>> = {
  "work-surface-crowd": shadedSurfaceCrowd,
  "work-switch": switchTreatment,
  "work-atlas": atlasReplay,
  "work-barriers": orderedBarriers,
  "work-mixed": mixedWork,
  "work-steady": steadyFrames,
  "work-reordered": reordered,
  "work-shaded-plain": shadedLikePlain,
  "work-shaded-runs": shadedRuns,
  "work-first-use": firstUsesArePrepared,
};

/** What every scene asks of the GPU per frame, and what it costs. */
export async function gpuWork() {
  const rows: object[] = [];
  for (const [what, options] of Object.entries(SCENES)) {
    await fetch("/running", { method: "POST", body: `measuring ${what}` });
    const running = await stress(options);
    try {
      const work = workOf(running);
      rows.push({ what, created: created(work), ...work, ...(await timeOf(running)) });
    } catch (error) {
      rows.push({ what, failed: String(error) });
    }
    running.s.dispose();
  }
  return rows;
}

/** The heavy batching scenes use the same geometry and motion on both graphics APIs. */
export async function batching() {
  const rows: object[] = [];
  for (const [what, options] of [
    ["4000 moving sprites", { sprites: 4000 }],
    ["6144 static tiles", { sprites: 0, tiles: true }],
    ["4000 moving sprites over 6144 static tiles", { sprites: 4000, tiles: true }],
  ] as const) {
    const running = await stress(options);
    const { s } = running;
    try {
      const work = workOf(running);
      check(
        `${BACKEND}: ${what} reached the GPU`,
        s.render.backend === BACKEND && work.draws > 0,
        work,
      );
      // Sample pixels before the backend-specific timestamp pass, at the same step on both APIs.
      const screenshot = await s.pixels();
      const pixels = screenshot.all();
      const pixelHash = xxHash32Words(new Uint32Array(pixels.buffer)).toString(16).padStart(8, "0");
      rows.push({ what, ...(await timeOf(running)), ...work, pixelHash });
    } finally {
      s.dispose();
    }
  }
  return rows;
}

interface FirstUse {
  /** What a game has in its scene before. */
  readonly ahead?: (s: Scene) => void;
  readonly use: (s: Scene, e: EntityId) => void;
}

/** Shows something in a scene of moving sprites that it has not drawn before. */
const FIRST_USES: Record<string, FirstUse> = {
  nothing: { use: () => {} },
  "a flash": { use: ({ world }, e) => world.add(e, Flash2D, { amount: 0.5 }) },
  "a sprite with a shader": {
    ahead: ({ assets }) => shaderHandle(assets, PULSE),
    use: ({ world, assets }, e) => world.add(e, Material, { shader: shaderHandle(assets, PULSE) }),
  },
  "a blend mode": {
    use: ({ world }, e) => world.add(e, Material, { blend: BlendMode.Multiply }),
  },
  bloom: {
    ahead: ({ world, camera }) => world.add(camera, Bloom, { enabled: false }),
    use: ({ world, camera }) => world.setField(camera, Bloom, "enabled", true),
  },
  "colour and vignette": {
    ahead({ world, camera }) {
      world.add(camera, ColorAdjust, { contrast: 1.1, enabled: false });
      world.add(camera, Vignette, { enabled: false });
    },
    use({ world, camera }) {
      world.setField(camera, ColorAdjust, "enabled", true);
      world.setField(camera, Vignette, "enabled", true);
    },
  },
  "a light": {
    use({ world }) {
      world.add(world.spawn(), AmbientLight2D, { color: 0x404040 });
      const lamp = world.spawn();
      addTransform(world, lamp, { x: 400, y: 300 });
      world.add(lamp, PointLight2D, { range: 300, castShadows: true });
    },
  },
};

/**
 * How long the first frame with an effect takes, until the GPU has drawn it, without and with `prepare`. The sources get
 * a number of their own, so that no cache of an earlier run has them.
 */
export async function firstUses() {
  const rows: object[] = [];
  for (const prepared of [false, true]) {
    for (const [what, effect] of Object.entries(FIRST_USES)) {
      const restore = saltShaders(Math.random() * 1e-6 + 1e-6);
      rows.push({ what, prepared, ...(await firstUse(effect, prepared)) });
      restore();
    }
  }
  return rows;
}

/** How long it takes, and the longest time in which the page did nothing else: a loading screen would stand still. */
async function prepare(s: Scene) {
  const start = performance.now();
  let last = start;
  let longest = 0;
  const tick = () => {
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
  };
  const timer = setInterval(tick, 1);
  await Effect.runPromise(s.render.prepare());
  await gpuIdle(s);
  tick();
  clearInterval(timer);
  return { prepareMs: ms(last - start), longestStopMs: ms(longest) };
}

/** A blend mode is the one thing that is not prepared: there are many, and the shader is there already. */
async function firstUsesArePrepared() {
  const compiled: Record<string, number> = {};
  for (const [what, { ahead, use }] of Object.entries(FIRST_USES)) {
    if (what === "a blend mode") continue;
    const { s, moving } = await stress({ sprites: 20 });
    ahead?.(s);
    await Effect.runPromise(s.assets.whenLoaded());
    await Effect.runPromise(s.render.prepare());
    const counter = new GpuWorkCounter();
    use(s, moving[0] as EntityId);
    await Effect.runPromise(s.assets.whenLoaded());
    s.app.frame(0);
    compiled[what] = counter.take().pipelines;
    counter.stop();
    s.dispose();
  }
  const all = Object.values(compiled);
  check(
    "nothing compiles in the first frame with an effect",
    all.every((n) => n === 0),
    compiled,
  );
}

async function firstUse({ ahead, use }: FirstUse, prepared: boolean) {
  const { s, move, moving } = await stress({ sprites: 200 });
  const compiled = new GpuWorkCounter();
  const frame = async () => {
    move();
    const start = performance.now();
    s.app.frame(0);
    const cpuMs = performance.now() - start;
    await gpuIdle(s);
    return { cpuMs, allMs: performance.now() - start, ...compiled.take() };
  };
  for (let i = 0; i < 60; i++) await frame();
  ahead?.(s);
  await Effect.runPromise(s.assets.whenLoaded());
  const { prepareMs, longestStopMs } = prepared ? await prepare(s) : {};
  const compiledAhead = compiled.take().pipelines;
  use(s, moving[0] as EntityId);
  await Effect.runPromise(s.assets.whenLoaded());
  const first = await frame();
  const second = await frame();
  const later = [];
  for (let i = 0; i < 60; i++) later.push((await frame()).allMs);
  compiled.stop();
  s.dispose();
  return {
    compiledAhead,
    prepareMs,
    longestStopMs,
    pipelines: first.pipelines,
    firstCpuMs: ms(first.cpuMs),
    firstMs: ms(first.allMs),
    secondMs: ms(second.allMs),
    laterMs: ms(mean(later)),
  };
}
