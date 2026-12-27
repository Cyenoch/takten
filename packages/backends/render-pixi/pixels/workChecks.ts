import { xxHash32Words, type EntityId } from "@takten/ecs";
import { Camera2D } from "@takten/camera";
import { AmbientLight2D, LightOccluder2D, PointLight2D } from "@takten/light2d";
import { ParticleEmitter, Particles, particlesPlugin } from "@takten/particles";
import {
  Bloom,
  BlendMode,
  ColorAdjust,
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

import { pixiParticles, pixiTilemap } from "../src/index";
import { gpuIdle, GpuTimer, GpuWorkCounter, saltShaders, type GpuWork } from "./gpuWork";
import { check, close, shots } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";

const [WIDTH, HEIGHT] = [1280, 720];

const PULSE = defineShader({
  name: "pulse",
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
  const moving: EntityId[] = [];
  for (let i = 0; i < count; i++) {
    const custom = mixed ? i % every === 0 : i < shaded;
    const image = i % 2 && (!custom || twoImages) ? "white" : "quad";
    const e = s.sprite(image, x(i, 0), (i * 31) % HEIGHT, 16, 16, tiles ? 1 : 0);
    if (custom) {
      s.world.add(e, Material, { shader: shaderHandle(s.assets, PULSE) });
      setUniforms(s.world, e, Material, PULSE, { amount: (i % 10) / 10, color: [1, 0.5, 0] });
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
  const timer = new GpuTimer(device);
  const gpu: number[] = [];
  try {
    for (let i = 0; i < 150; i++) {
      move();
      s.app.frame(0);
      const time = await timer.take();
      if (i >= 30) gpu.push(time);
    }
  } finally {
    timer.stop();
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

export const WORK_SUITES: Record<string, () => Promise<unknown>> = {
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
