import type { EntityId } from "@takten/ecs";
import { addTransform, Transform2D } from "@takten/transform";
import { NineSlice, Parallax, Sprite, TilingSprite } from "@takten/sprite";
import {
  buildScene,
  ComponentRegistry,
  compileScene,
  parseDocument,
  spawnScene,
} from "@takten/scene";
import { pinText, setText, Text, Text2D, textPlugin } from "@takten/text";
import { authoring as textAuthoring } from "@takten/text/authoring";
import { authoring as transformAuthoring } from "@takten/transform/authoring";
import { Camera2D } from "@takten/camera";
import {
  AmbientLight2D,
  DirectionalLight2D,
  LightBlend,
  LightExposure2D,
  LightOccluder2D,
  PointLight2D,
  SpriteNormal,
} from "@takten/light2d";
import {
  Bloom,
  BlendMode,
  ChromaticAberration,
  ColorAdjust,
  Crt,
  Tonemap,
  defineShader,
  Material,
  Pixelate,
  PostShader,
  RenderTarget2D,
  setUniforms,
  shaderHandle,
  targetTexture,
  Vignette,
  type QualityTier,
} from "@takten/render";
import { CanvasSource, Container, Mesh, MeshGeometry, Texture } from "pixi.js";
import { FloatingNumberLayer, FloatingNumbers, Text as UiText, UiApi, uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { PixiText, pixiText, pixiUi, type PixiRender } from "../src/index";
import { gpuCaps } from "../src/gpuCaps";
import type { PublishedAssets } from "@takten/build/runtime";

import { gpuIdle } from "./gpuWork";
import { SWAP_SHADER } from "./images";
import { check, close, shots } from "./report";
import { BACKEND, makeApp, type Scene } from "./scene";

const lum = (c: number[]) => (c[0] as number) + (c[1] as number) + (c[2] as number);

async function lights(tier: QualityTier) {
  const s = await makeApp(400, 300);
  s.render.setQuality(tier);
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  const amb = s.world.spawn();
  s.world.add(amb, AmbientLight2D, { color: 0x202020 });
  const lamp = s.world.spawn();
  addTransform(s.world, lamp, { x: 200, y: 150 });
  s.world.add(lamp, PointLight2D, { range: 180, castShadows: true, energy: 1.5, color: 0xffe0b0 });
  const wall = s.world.spawn();
  addTransform(s.world, wall, { x: 260, y: 150 });
  s.world.add(wall, LightOccluder2D, {
    pointCount: 4,
    points: [-10, -30, 10, -30, 10, 30, -10, 30],
  });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  shots[`lights-${tier}`] = p.png;
  // Same distance from the lamp (100): behind the wall and on the open side.
  const behind = p.at(300, 150),
    beside = p.at(100, 150),
    near = p.at(180, 150),
    corner = p.at(5, 5);
  check(`${tier}: occluded is darker than lit at equal distance`, lum(beside) > lum(behind) * 1.8, {
    behind,
    beside,
  });
  check(
    `${tier}: near the lamp is brightest, far corner is ambient`,
    lum(near) > lum(beside) && Math.abs(corner[0]! - 16) <= 3,
    { near, corner },
  );
  check(`${tier}: occluded place has only ambient light`, Math.abs(behind[0]! - 16) <= 4, behind);
  // A second lamp on the other side must light the first one's shadow.
  const lamp2 = s.world.spawn();
  addTransform(s.world, lamp2, { x: 380, y: 150 });
  s.world.add(lamp2, PointLight2D, { range: 150, castShadows: true });
  s.frame();
  s.frame();
  const q = (await s.pixels()).at(300, 150);
  check(`${tier}: another lamp lights that shadow`, lum(q) > lum(behind) * 2, {
    before: behind,
    after: q,
  });
  s.dispose();
}

async function masks() {
  const s = await makeApp(400, 300);
  s.render.setQuality("medium");
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  s.sprite("white", 200, 150, 60, 60, 1, { tint: 0x8080ff });
  const amb = s.world.spawn();
  s.world.add(amb, AmbientLight2D, { color: 0x404040, layerMask: 1 });
  s.frame();
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  shots.masks = p.png;
  check(
    "layer mask: the ground is darkened, the actor in front keeps its colour",
    Math.abs(p.at(50, 50)[0]! - 32) <= 2 && Math.abs(p.at(200, 150)[2]! - 255) <= 1,
    { ground: p.at(50, 50), actor: p.at(200, 150) },
  );
  s.dispose();
}

async function blendAndSun() {
  const s = await makeApp(400, 300);
  s.render.setQuality("high");
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x404040 });
  const sun = s.world.spawn();
  addTransform(s.world, sun, { rotation: Math.PI / 2 });
  s.world.add(sun, DirectionalLight2D, { castShadows: true });
  const wall = s.world.spawn();
  addTransform(s.world, wall, { x: 200, y: 100 });
  s.world.add(wall, LightOccluder2D, {
    pointCount: 4,
    points: [-40, -10, 40, -10, 40, 10, -40, 10],
  });
  const dark = s.world.spawn();
  addTransform(s.world, dark, { x: 60, y: 60 });
  s.world.add(dark, PointLight2D, { blend: LightBlend.Subtract, range: 50 });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  shots.sun = p.png;
  check(
    "sun: below the wall is in shadow, beside it is not",
    lum(p.at(350, 200)) > lum(p.at(200, 200)) * 2,
    { shadow: p.at(200, 200), open: p.at(350, 200), above: p.at(200, 50) },
  );
  check("subtractive light darkens", lum(p.at(60, 60)) < lum(p.at(350, 60)) * 0.7, {
    dark: p.at(60, 60),
    open: p.at(350, 60),
  });
  s.dispose();
}

async function normals() {
  const s = await makeApp(400, 300);
  s.render.setQuality("high");
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  const ball = s.sprite("white", 200, 150, 128, 128, 1);
  s.world.add(ball, SpriteNormal, { texture: s.assets.texture("dome") });
  s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x101010 });
  const lamp = s.world.spawn();
  addTransform(s.world, lamp, { x: 60, y: 150 });
  s.world.add(lamp, PointLight2D, { range: 350, height: 30, falloff: 1 });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  let p = await s.pixels();
  shots.normals = p.png;
  const left = p.at(155, 150),
    right = p.at(245, 150);
  check("normal map: the side that faces the lamp is brighter", lum(left) > lum(right) * 2, {
    left,
    right,
  });
  // Rotated by half a turn the picture must not change: normals turn with the sprite.
  s.world.setField(ball, Transform2D, "rotation", Math.PI);
  s.frame();
  s.frame();
  p = await s.pixels();
  check(
    "normal map: turning the sprite turns its normals",
    lum(p.at(155, 150)) > lum(p.at(245, 150)) * 2,
    { left: p.at(155, 150), right: p.at(245, 150) },
  );
  s.world.set(lamp, Transform2D, { x: 200, y: 20 });
  s.frame();
  s.frame();
  p = await s.pixels();
  check("normal map: green is up", lum(p.at(200, 105)) > lum(p.at(200, 195)) * 2, {
    top: p.at(200, 105),
    bottom: p.at(200, 195),
  });
  s.dispose();
}

async function post() {
  for (const tier of ["low", "high"] as const) {
    const s = await makeApp(400, 300);
    s.render.setQuality(tier);
    s.sprite("white", 200, 150, 40, 40);
    await Effect.runPromise(s.assets.whenLoaded());
    s.frame();
    s.frame();
    const before = (await s.pixels()).at(235, 150);
    s.world.add(s.camera, Bloom);
    s.frame();
    s.frame();
    const p = await s.pixels();
    shots[`bloom-${tier}`] = p.png;
    check(
      `${tier}: bloom spreads outside the sprite and fades`,
      lum(before) === 0 && p.at(226, 150)[0]! > 60 && lum(p.at(235, 150)) > lum(p.at(290, 150)),
      { before, edge: p.at(226, 150), near: p.at(235, 150), far: p.at(290, 150) },
    );
    s.dispose();
  }
  const s = await makeApp(400, 300);
  s.render.setQuality("high");
  s.sprite("quad", 200, 150, 400, 300);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.world.add(s.camera, ColorAdjust, { saturation: 0 });
  s.frame();
  s.frame();
  let p = await s.pixels();
  const c = p.at(100, 75);
  check(
    "colour: no saturation is grey, the picture is the right way up",
    c[0] === c[1] && c[1] === c[2] && p.at(300, 225)[0] === 255,
    { red: c, white: p.at(300, 225) },
  );
  s.world.set(s.camera, ColorAdjust, { saturation: 1, exposure: -1 });
  s.frame();
  s.frame();
  const halfLight = (await s.pixels()).at(300, 225);
  const linear = gpuCaps(s.pixi.renderer()!, "web").halfFloatTargets;
  const expected = Math.round(255 * 0.5 ** (linear ? 1 / 2.2 : 1));
  check("colour: one stop down halves the light", Math.abs(halfLight[0]! - expected) <= 1, {
    halfLight,
    expected,
  });
  s.world.remove(s.camera, ColorAdjust);
  s.world.add(s.camera, Vignette, { strength: 1 });
  s.world.add(s.camera, Pixelate, { size: 8 });
  s.world.add(s.camera, ChromaticAberration);
  s.world.add(s.camera, Crt);
  s.frame();
  s.frame();
  p = await s.pixels();
  shots.retro = p.png;
  check(
    "vignette and crt darken the corner, not the middle",
    lum(p.at(6, 6)) < 30 && lum(p.at(280, 190)) > 100,
    { corner: p.at(6, 6), middle: p.at(280, 190) },
  );
  for (const def of [Vignette, Pixelate, ChromaticAberration, Crt]) s.world.remove(s.camera, def);
  const swap = defineShader({
    name: "swap",
    uniforms: { amount: "float" },
    fragment: "vec4 effect(vec2 uv) { vec4 c = source(uv); return mix(c, c.bgra, amount); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { let c = source(uv); return mix(c, c.bgra, amount); }",
  });
  s.world.add(s.camera, PostShader, { shader: shaderHandle(s.assets, swap) });
  setUniforms(s.world, s.camera, PostShader, swap, { amount: 1 });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  p = await s.pixels();
  check(
    "custom post shader with a uniform: red becomes blue",
    p.at(100, 75)[2] === 255 && p.at(100, 75)[0] === 0,
    p.at(100, 75),
  );
  s.dispose();
}

async function targets() {
  const s = await makeApp(400, 300);
  s.render.setQuality("high");
  s.sprite("quad", 1000, 1000, 64, 64);
  const tex = targetTexture(s.assets, "minimap");
  const cam = s.world.spawn();
  addTransform(s.world, cam, { x: 1000, y: 1000 });
  s.world.add(cam, Camera2D, { order: -5, clearColor: 0x202020 });
  s.world.add(cam, RenderTarget2D, { texture: tex, width: 64, height: 64 });
  const shown = s.sprite("target:minimap", 100, 100, 64, 64);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  s.frame();
  let p = await s.pixels();
  shots.target = p.png;
  const corners = [p.at(80, 80), p.at(120, 80), p.at(80, 120), p.at(120, 120)];
  check(
    "render target: the sprite shows the other place, upright",
    JSON.stringify(corners) === "[[255,0,0],[0,255,0],[0,0,255],[255,255,255]]",
    corners,
  );
  check(
    "render target: screenToWorld still uses the canvas camera",
    s.render.screenToWorld(0, 0).x === 0,
    s.render.screenToWorld(0, 0),
  );
  // Post effects of the target camera apply to the target only.
  s.world.add(cam, ColorAdjust, { saturation: 0 });
  s.frame();
  s.frame();
  p = await s.pixels();
  check(
    "render target: effects of its camera apply there",
    p.at(80, 80)[0] === p.at(80, 80)[2] && p.at(80, 80)[0]! > 0,
    p.at(80, 80),
  );
  s.world.remove(cam, ColorAdjust);
  // Group opacity: two overlapping sprites fade as one.
  s.assets.texture("white");
  await Effect.runPromise(s.assets.whenLoaded());
  s.sprite("white", 2000, 2000, 40, 40, 2);
  s.sprite("white", 2010, 2000, 40, 40, 2);
  s.world.set(cam, Camera2D, { clearColor: 0, layerMask: 1 << 2 });
  s.world.set(cam, Transform2D, { x: 2000, y: 2000 });
  s.world.set(cam, RenderTarget2D, { clearAlpha: 0 });
  s.world.set(shown, Sprite, { alpha: 0.5 });
  s.sprite("white", 100, 100, 300, 200, 0, { tint: 0x000000, zIndex: -1 });
  s.frame();
  s.frame();
  p = await s.pixels();
  const single = p.at(82, 100),
    overlap = p.at(105, 100),
    outside = p.at(100, 72);
  check(
    "group opacity: overlap is not brighter, empty parts are transparent",
    single[0] === overlap[0] && Math.abs(single[0]! - 128) <= 1 && outside[0] === 0,
    { single, overlap, outside },
  );
  // A picture that contains itself.
  s.world.set(cam, Camera2D, { layerMask: 0xffffffff });
  s.world.set(cam, Transform2D, { x: 100, y: 100 });
  s.frame();
  s.frame();
  // Errors of WebGPU are in the console, where the page finds them.
  const gl = BACKEND === "webgl2" ? s.canvas.getContext("webgl2") : undefined;
  const glErrors = (): number[] => {
    const all: number[] = [];
    if (!gl) return all;
    for (let e = gl.getError(); e !== 0 && all.length < 8; e = gl.getError()) all.push(e);
    return all;
  };
  const plain = glErrors();
  const sliced = s.sprite("target:minimap", 100, 100, 64, 64);
  s.world.add(sliced, NineSlice, { width: 60, height: 60, left: 4, right: 4, top: 4, bottom: 4 });
  const tiled = s.sprite("target:minimap", 110, 110, 64, 64);
  s.world.add(tiled, TilingSprite, { width: 90, height: 90, offsetX: 13 });
  // Text and tilemaps keep their meshes one level down.
  (s.render as unknown as PixiRender).addSync((ctx) => {
    const group = new Container();
    let mesh: Mesh | undefined;
    ctx.layers[0]!.addChild(group);
    return {
      update() {
        const t = ctx.textureOf(tex);
        if (t && !mesh) {
          mesh = new Mesh({
            geometry: new MeshGeometry({
              positions: new Float32Array([80, 80, 120, 80, 120, 120, 80, 120]),
              uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
              indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
            }),
            texture: t,
          });
          group.addChild(mesh);
        }
      },
      dispose() {
        mesh?.destroy();
      },
    };
  });
  s.frame();
  s.frame();
  const meshes = glErrors();
  check(
    "render target: a camera may look at its own picture, also sliced and tiled",
    plain.length + meshes.length === 0,
    { plain, meshes },
  );
  s.dispose();
}

async function materials() {
  const s = await makeApp(400, 300);
  s.render.setQuality("high");
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x404040, zIndex: -1 });
  const modes = [
    BlendMode.Normal,
    BlendMode.Add,
    BlendMode.Multiply,
    BlendMode.Screen,
    BlendMode.Erase,
    BlendMode.Subtract,
  ];
  modes.forEach((blend, i) => {
    const e = s.sprite("white", 40 + i * 60, 60, 40, 40, 0, { tint: 0x202020 });
    s.world.add(e, Material, { blend });
  });
  const uvShader = defineShader({
    name: "uv",
    uniforms: { tint: "vec3", k: "float" },
    fragment:
      "vec4 effect(vec2 uv) { return vec4(uv * k, 0.0, 1.0) * source(uv).a + vec4(tint, 0.0) * 0.0; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(uv * k, 0.0, 1.0) * source(uv).a + vec4<f32>(tint, 0.0) * 0.0; }",
  });
  const e = s.sprite("white", 200, 200, 80, 80);
  s.world.add(e, Material, { shader: shaderHandle(s.assets, uvShader) });
  setUniforms(s.world, e, Material, uvShader, { k: 1, tint: [0, 0, 0] });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  shots.materials = p.png;
  const got = modes.map((_, i) => p.at(40 + i * 60, 60)[0]);
  check(
    "blend modes: normal, add, multiply, screen, erase, subtract",
    JSON.stringify(got) === JSON.stringify([32, 96, 8, 88, 0, 32]),
    got,
  );
  const tl = p.at(165, 165),
    br = p.at(235, 235),
    tr = p.at(235, 165);
  check(
    "shader material: uv starts top-left, uniforms arrive",
    tl[0]! < 40 && tl[1]! < 40 && br[0]! > 215 && br[1]! > 215 && tr[0]! > 215 && tr[1]! < 40,
    { tl, tr, br },
  );
  s.dispose();
}

async function conesAndCookies() {
  const s = await makeApp(400, 300);
  s.render.setQuality("medium");
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x000000 });
  // Points down on screen: a quarter turn clockwise.
  const spot = s.world.spawn();
  addTransform(s.world, spot, { x: 100, y: 100, rotation: Math.PI / 2 });
  s.world.add(spot, PointLight2D, { range: 100, cone: Math.PI / 2 });
  const cookie = s.world.spawn();
  addTransform(s.world, cookie, { x: 300, y: 150 });
  s.world.add(cookie, PointLight2D, { range: 64, falloff: 0, texture: s.assets.texture("quad") });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  let p = await s.pixels();
  shots.cones = p.png;
  check(
    "cone: lit along the axis, dark beside and behind",
    lum(p.at(100, 140)) > 100 && lum(p.at(140, 100)) === 0 && lum(p.at(100, 60)) === 0,
    { axis: p.at(100, 140), side: p.at(140, 100), back: p.at(100, 60) },
  );
  const corners = [p.at(280, 130), p.at(320, 130), p.at(280, 170), p.at(320, 170)];
  check(
    "light texture: upright, with its colours",
    JSON.stringify(corners) === "[[128,0,0],[0,128,0],[0,0,128],[128,128,128]]",
    corners,
  );
  s.world.setField(cookie, Transform2D, "rotation", Math.PI / 2);
  s.frame();
  s.frame();
  p = await s.pixels();
  check(
    "light texture: turns clockwise with its light",
    p.at(320, 130)[0]! > 120 && p.at(320, 170)[1]! > 120,
    { topRight: p.at(320, 130), bottomRight: p.at(320, 170) },
  );
  s.dispose();
}

async function lut() {
  const s = await makeApp(400, 300);
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x40a0e0 });
  s.world.add(s.camera, ColorAdjust, { lut: s.assets.texture("lut") });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const got = (await s.pixels()).at(200, 150),
    want = [0xff - 0x40, 0xff - 0xa0, 0xff - 0xe0];
  check(
    "colour table: an inverting one inverts",
    got.every((v, i) => Math.abs(v - want[i]!) <= 2),
    { got, want },
  );
  s.dispose();
}

async function splitScreen() {
  for (const antialias of [false, true]) {
    const s = await makeApp(401, 300, { dpr: 1.5, antialias });
    s.render.setQuality("high");
    s.sprite("white", 0, 0, 2000, 2000, 0, { tint: 0x808080 });
    s.world.set(s.camera, Transform2D, { x: 0, y: 0 });
    s.world.set(s.camera, Camera2D, { viewportWidth: 0.5 });
    const right = s.world.spawn();
    addTransform(s.world, right, { x: 500, y: 0 });
    s.world.add(right, Camera2D, { order: 1, viewportX: 0.5, viewportWidth: 0.5 });
    s.world.add(right, ColorAdjust, { saturation: 0 });
    s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x200000 });
    for (const x of [0, 500]) {
      const l = s.world.spawn();
      addTransform(s.world, l, { x, y: 0 });
      s.world.add(l, PointLight2D, { range: 60, color: 0xff0000 });
    }
    await Effect.runPromise(s.assets.whenLoaded());
    s.frame();
    s.frame();
    const p = await s.pixels();
    shots[`split-${antialias}`] = p.png;
    const l = p.at(100, 150),
      r = p.at(300, 150),
      lc = p.at(100, 20),
      seam = p.at(190, 150);
    check(
      `split screen, 1.5x, msaa ${antialias}: each half has its own light place and effects`,
      l[0]! > 120 &&
        l[1] === 0 &&
        r[0] === r[1] &&
        r[0]! > 20 &&
        Math.abs(lc[0]! - 16) <= 1 &&
        Math.abs(seam[0]! - 16) <= 1,
      { l, r, lc, seam },
    );
    s.dispose();
  }
}

/** Text with `Parallax` stays where the factor says while the camera moves, in each view of a split screen. */
/** What text needs from the platform: canvases to measure and draw characters on. */
export const textPlatform = {
  createCanvas: (width: number, height: number) =>
    Object.assign(document.createElement("canvas"), { width, height }) as HTMLCanvasElement,
  loadFont: () => Effect.succeed(""),
  fetchText: () => Effect.succeed(""),
};

/** Counts calls that upload texture pixels, which are glyphs here, apart from vertex buffers. */
function countTextureUploads() {
  const [prototype, names] =
    BACKEND === "webgpu"
      ? [GPUQueue.prototype, ["writeTexture", "copyExternalImageToTexture"]]
      : [WebGL2RenderingContext.prototype, ["texImage2D", "texSubImage2D"]];
  type Upload = (...args: unknown[]) => void;
  const methods = prototype as unknown as Record<string, Upload>;
  const originals = Object.fromEntries(names.map((name) => [name, methods[name] as Upload]));
  const counter = { calls: 0, stop: () => void Object.assign(methods, originals) };
  for (const [name, original] of Object.entries(originals)) {
    methods[name] = function (this: unknown, ...args: unknown[]) {
      counter.calls++;
      original.apply(this, args);
    };
  }
  return counter;
}

/** Characters warmed up ahead upload nothing when the screen that shows them appears. */
async function textWarmUp() {
  const platform = textPlatform;
  const s = await makeApp(400, 300, {
    plugins: [textPlugin({ platform }), pixiText()],
  });
  const uploads = countTextureUploads();
  try {
    const labels = [
      "开始游戏",
      "设置与帮助",
      "排行榜：第 1 名到第 10 名",
      "退出游戏回到主菜单",
      "蛋蛋的羁绊继续冒险",
    ];
    s.frame();
    let ready = false;
    const characters = [...new Set(labels.join(""))].join("");
    void Effect.runPromise(
      s.app.get(PixiText).warmUp(characters, { font: 0, size: 24 }, { outlineWidth: 2 }),
    ).then(() => (ready = true));
    let frames = 0;
    for (; !ready && frames < 60; frames++) {
      s.frame();
      await Promise.resolve();
    }
    const warming = uploads.calls;
    uploads.calls = 0;
    labels.forEach((label, i) => {
      const e = s.world.spawn();
      addTransform(s.world, e, { x: 200, y: 60 + 40 * i });
      s.world.add(e, Text2D, { size: 24, outlineWidth: 2 });
      setText(s.world, e, label);
    });
    s.frame();
    const shown = await s.pixels();
    shots["text-warm-up"] = shown.png;
    check(
      "text warmed up ahead uploads nothing in the frame that first shows it",
      ready &&
        warming > 0 &&
        uploads.calls === 0 &&
        lum(shown.at(200, 60)) + lum(shown.at(200, 100)) > 0,
      { ready, frames, warming, firstShown: uploads.calls },
    );
  } finally {
    uploads.stop();
    s.dispose();
  }
}

/** A built scene warmed up ahead: its texts in their sizes, with markup and scaled parents, upload nothing when shown. */
async function textWarmUpScene() {
  const platform = textPlatform;
  const s = await makeApp(400, 300, {
    plugins: [textPlugin({ platform }), pixiText()],
  });
  const registry = new ComponentRegistry({
    names: { layer: ["ground", "actors", "offscreen", "ui"] },
  });
  registry.use(transformAuthoring, textAuthoring);
  const file = "inn.scene";
  const source = JSON.stringify({
    entities: {
      house: { Transform2D: { x: 200, y: 100, scaleX: 1.5, scaleY: 1.5 } },
      sign: {
        parent: "house",
        Transform2D: {},
        Text2D: { text: "客栈 [size=30]今日有房[/size]", markup: true, outlineWidth: 2 },
      },
      wide: { Transform2D: { x: 90, y: 180, scaleX: 2 } },
      // Twice as large in both directions, not four times.
      tall: {
        parent: "wide",
        Transform2D: { scaleY: 2 },
        Text2D: { text: "地下酒窖", size: 11 },
      },
      hint: {
        Transform2D: { x: 200, y: 250 },
        Text2D: { text: "按键进入", layer: "ui", size: 17 },
      },
    },
  });
  const documents = new Map([[file, parseDocument(source, file, registry)]]);
  const zoom = 1.3;
  s.world.setField(s.camera, Camera2D, "zoom", zoom);
  s.frame();
  s.frame();
  let ready = false;
  void Effect.runPromise(
    s.app.get(PixiText).warmUpScene(buildScene(file, { documents, registry }), zoom),
  ).then(() => (ready = true));
  for (let i = 0; !ready && i < 60; i++) {
    s.frame();
    await Promise.resolve();
  }
  // This app has no catalog of messages.
  const broken = { Text2D: { text: { asset: "string", path: "menu.start" }, message: true } };
  const failed = Effect.runPromise(
    s.app.get(PixiText).warmUpScene({ entities: [{ parent: -1, components: broken }] }),
  ).then(
    () => "done",
    () => "rejected",
  );
  s.frame();
  const outcome = await failed;
  const uploads = countTextureUploads();
  const resolveAsset = (kind: string, path: string) =>
    kind === "string" ? pinText(s.world, path) : 0;
  spawnScene(s.world, compileScene(file, { documents, registry, resolveAsset }));
  s.frame();
  s.frame();
  uploads.stop();
  const p = await s.pixels();
  shots["text-warm-up-scene"] = p.png;
  const data = p.all();
  const inked = data.filter((v, i) => i % 4 === 0 && v > 128).length;
  check(
    "the texts of a scene warmed up ahead upload nothing in the first frames that show them",
    ready && uploads.calls === 0 && inked > 500 && outcome === "rejected",
    { ready, uploads: uploads.calls, inked, outcome },
  );
  s.dispose();
}

/** Damage numbers from a number font: 200 of them changing every frame add one draw call and upload no glyph. */
async function textNumbers() {
  const platform = textPlatform;
  const s = await makeApp(400, 300, {
    plugins: [textPlugin({ platform }), pixiText()],
  });
  let layer: Container | undefined;
  (s.render as PixiRender).addSync((ctx) => {
    layer = ctx.layers[3];
    return { update() {}, dispose() {} };
  });
  const stop = s.render.collectStats();
  s.frame();
  s.frame();
  const without = s.render.stats.draws;
  const font = s.app.get(PixiText).numbers({ font: 0, size: 18 }, { outlineWidth: 2 });
  if (!font) throw new Error("a scalable font has no page to wait for");
  const labels = Array.from({ length: 200 }, (_, i) => {
    const label = font.label();
    label.container.position.set(24 + (i % 10) * 40, 8 + Math.floor(i / 10) * 14.5);
    label.color = i % 2 === 0 ? 0xffee88 : 0xff4444;
    label.container.alpha = 0.5 + (i % 5) / 10;
    layer?.addChild(label.container);
    return label;
  });
  // The font's page goes to the GPU in the first frame.
  labels.forEach((label, i) => label.set(String(i)));
  s.frame();
  const uploads = countTextureUploads();
  const draws: number[] = [];
  try {
    for (let frame = 0; frame < 5; frame++) {
      labels.forEach((label, i) => label.set(String(-(frame * 37 + i))));
      s.frame();
      draws.push(s.render.stats.draws);
    }
  } finally {
    uploads.stop();
  }
  const shot = await s.pixels();
  shots["text-numbers"] = shot.png;
  stop();
  check(
    "200 damage numbers changing every frame: one more draw call than without them, and no glyph uploaded",
    !!layer &&
      draws.every((d) => d === without + 1) &&
      uploads.calls === 0 &&
      lum(shot.at(24, 8)) > 0,
    { without, draws, uploads: uploads.calls },
  );
  for (const label of labels) label.destroy();
  font.dispose();
  s.dispose();
}

/** A 400 x 300 scene with text in the world and an interface. */
export function withInterface(
  dpr = 1,
  text: Partial<Parameters<typeof textPlugin>[0]> = {},
  transparent = false,
) {
  const viewport = {
    width: 400,
    height: 300,
    devicePixelRatio: dpr,
    safeArea: { top: 0, right: 0, bottom: 0, left: 0 },
    occluded: [],
  };
  const platform = {
    ...textPlatform,
    input: { onEvent: () => () => {}, getGamepads: () => [], getViewport: () => viewport },
    getViewport: () => viewport,
    onResize: () => () => {},
  } as unknown as Parameters<typeof uiPlugin>[0]["platform"];
  return makeApp(400, 300, {
    dpr,
    transparent,
    plugins: [
      textPlugin({ platform: textPlatform, ...text }),
      pixiText(),
      uiPlugin({ platform }),
      pixiUi(),
    ],
  });
}

/** The last lines of Chinese paragraphs, measured by their ink, as a label and as interface text. */
async function textLineEnds() {
  const s = await withInterface();
  const size = 16;
  const text =
    "拾取：生命上限 +20，移动速度 +8%。受到伤害后 3 秒内，攻击速度提高 15%，最多叠加 4 层。\n" +
    "顺着石阶往下走每一步都能听见自己的回声灯亮。";
  const [left, top, below] = [20, 10, 155];
  const e = s.world.spawn();
  addTransform(s.world, e, { x: left, y: top });
  const look = { size, lineHeight: 1.5, maxWidth: 20 * size };
  s.world.add(e, Text2D, { ...look, anchorX: 0, anchorY: 0 });
  setText(s.world, e, text);
  s.app.get(UiApi).mount(() =>
    UiText(text, {
      position: "absolute",
      left,
      top: below,
      width: look.maxWidth,
      fontSize: size,
      lineHeight: look.lineHeight,
      color: 0xffffff,
    }),
  );
  s.frame();
  for (let i = 0; s.render.pending && i < 60; i++) s.app.frame(0);
  const shown = await s.pixels();
  shots["text-line-ends"] = shown.png;
  const data = shown.all();
  /** Where the ink of each of the five lines ends, in characters from the left. */
  const ends = (from: number) =>
    Array.from({ length: 5 }, (_, line) => {
      let end = 0;
      const y0 = from + line * size * look.lineHeight;
      for (let y = y0; y < y0 + size * look.lineHeight; y++) {
        for (let x = left; x < 400; x++) {
          if (data[(y * 400 + x) * 4]! > 100) end = Math.max(end, x + 1 - left);
        }
      }
      return end / size;
    });
  const [label, ui] = [ends(top), ends(below)];
  // "层。" and "亮。" alone would end at 1.4.
  check(
    "a paragraph does not end with a single ideograph, and breaks alike as a label and in the interface",
    [label, ui].every((of) => of[2]! > 1.8 && of[2]! < 4 && of[4]! > 1.8 && of[4]! < 4) &&
      label.every((end, i) => Math.abs(end - ui[i]!) < 0.15),
    { label, ui },
  );
  s.dispose();
}

/** `takten screenshot` draws the same state again until `pending` is false. */
async function textPending() {
  const s = await withInterface();
  s.frame();
  s.frame();
  const before = s.render.pending;
  const characters = (from: number) =>
    Array.from({ length: 40 }, (_, i) => String.fromCharCode(0x4e00 + from + i)).join("");
  const e = s.world.spawn();
  addTransform(s.world, e, { x: 200, y: 80 });
  s.world.add(e, Text2D, { size: 20, maxWidth: 300 });
  setText(s.world, e, characters(0));
  // The interface asks for its characters after the labels of the world.
  s.app
    .get(UiApi)
    .mount(() => UiText(characters(100), { position: "absolute", top: 180, width: 380 }));
  s.app.stepN(1);
  s.app.frame(0);
  const first = (await s.pixels()).all();
  const waiting = s.render.pending;
  let frames = 1;
  for (; s.render.pending && frames < 60; frames++) s.app.frame(0);
  const shown = await s.pixels();
  shots["text-pending"] = shown.png;
  const done = shown.all();
  for (let i = 0; i < 20; i++) s.app.frame(0);
  const later = (await s.pixels()).all();
  const differs = (a: Uint8ClampedArray) => a.filter((v, i) => v !== later[i]).length;
  const result = {
    before,
    waiting,
    frames,
    after: s.render.pending,
    missingAtFirst: differs(first),
    missingOnceDone: differs(done),
  };
  check(
    "80 new characters in the world and the interface: pending until the picture has all of them",
    !before &&
      waiting &&
      !result.after &&
      frames >= 4 &&
      result.missingAtFirst > 1000 &&
      result.missingOnceDone === 0,
    result,
  );
  s.dispose();
}

/** The pool of `@takten/ui` draws with a number font: the same bounds hold for it as a whole. */
async function floatingNumbers() {
  const s = await withInterface();
  const numbers = new FloatingNumbers({ max: 200, merge: 0 });
  s.app.get(UiApi).mount(() => FloatingNumberLayer(numbers), { safeArea: false });
  const stop = s.render.collectStats();
  const frame = () => s.app.frame(1 / 60);
  for (let i = 0; i < 3; i++) frame();
  const without = s.render.stats.draws;
  const hit = (round: number) => {
    for (let i = 0; i < 200; i++) {
      numbers.add({ value: 1000 * round + i, x: 20 + (i % 10) * 40, y: 40 + (i / 10) * 13 });
    }
  };
  // The page of the font goes to the GPU with the first numbers.
  hit(1);
  frame();
  const text = s.app.get(Text);
  const { layout } = text;
  let layouts = 0;
  Object.assign(text, {
    layout: (...args: Parameters<typeof layout>) => {
      layouts++;
      return layout.apply(text, args);
    },
  });
  const uploads = countTextureUploads();
  const draws: number[] = [];
  const sizes: number[] = [];
  for (let i = 0; i < 5; i++) {
    hit(2 + i);
    frame();
    draws.push(s.render.stats.draws);
    sizes.push(numbers.size);
  }
  uploads.stop();
  const p = await s.pixels();
  shots["text-floating-numbers"] = p.png;
  stop();
  const inked = p.all().filter((v, i) => i % 4 === 0 && v > 128).length;
  check(
    "200 numbers of the interface's pool, all new each frame: one more draw call, no layout and no glyph uploaded",
    draws.every((d) => d <= without + 1) &&
      sizes.every((n) => n === 200) &&
      layouts === 0 &&
      uploads.calls === 0 &&
      inked > 1000,
    { without, draws, sizes, layouts, uploads: uploads.calls, inked },
  );
  s.dispose();
}

/** Every digit is a solid block, so its ink tells it from the digits of any other font. */
const BLOCKS = `info face="blocks" size=10
common lineHeight=10 base=10 scaleW=64 scaleH=64 pages=1
page id=0 file="white.png"
${[..."0123456789"].map((c) => `char id=${c.charCodeAt(0)} x=1 y=1 width=8 height=10 xoffset=0 yoffset=0 xadvance=8 page=0`).join("\n")}`;

async function latePage() {
  const { createImageBitmap: decode } = window;
  const page = Promise.withResolvers<void>();
  window.createImageBitmap = (async (...args: Parameters<typeof decode>) => {
    await page.promise;
    return decode(...args);
  }) as typeof decode;
  try {
    const s = await withInterface(1, {
      platform: { ...textPlatform, fetchText: () => Effect.succeed(BLOCKS) },
      defaultFont: "blocks.fnt",
    });
    const numbers = new FloatingNumbers({ max: 20, merge: 0 });
    s.app.get(UiApi).mount(() => FloatingNumberLayer(numbers), { safeArea: false });
    const text = s.app.get(Text);
    const inked = async () =>
      (await s.pixels()).all().filter((v, i) => i % 4 === 0 && v > 128).length;
    for (let i = 0; i < 100 && text.version === 0; i++) await new Promise((r) => setTimeout(r, 5));
    const { version } = text;
    numbers.add({ value: 888, x: 200, y: 150 });
    for (let i = 0; i < 5; i++) s.app.frame(1 / 60);
    const before = await inked();
    page.resolve();
    await Effect.runPromise(s.assets.whenLoaded());
    // The same number, which is still in the air: nothing in the interface changed but the page.
    for (let i = 0; i < 2; i++) s.app.frame(1 / 60);
    const after = await inked();
    shots["text-late-page"] = (await s.pixels()).png;
    check(
      "numbers in a bitmap font whose page arrives late: nothing until then, then in that font",
      version > 0 && text.version === version && before === 0 && after > 500,
      { version, versionAfter: text.version, before, after },
    );
    s.dispose();
  } finally {
    window.createImageBitmap = decode;
  }
}

async function textParallax() {
  const platform = textPlatform;
  const s = await makeApp(400, 200, {
    plugins: [textPlugin({ platform }), pixiText()],
  });
  const label = (color: number, parallax: boolean) => {
    const e = s.world.spawn();
    // With factor 0 the origin is drawn in the middle of each view.
    addTransform(s.world, e, parallax ? {} : { x: 200, y: 100 });
    s.world.add(e, Text2D, { size: 48, color });
    setText(s.world, e, "■");
    if (parallax) s.world.add(e, Parallax, { factorX: 0, factorY: 0 });
    return e;
  };
  label(0xff0000, true);
  label(0x00ff00, false);
  /** Middle of the columns with red and with green pixels, between `from` and `to`. */
  const middles = async (from: number, to: number) => {
    s.frame();
    s.frame();
    const p = await s.pixels();
    const data = p.all();
    const sum = { red: [0, 0], green: [0, 0] };
    for (let i = 0; i < data.length; i += 4) {
      const x = (i / 4) % 400;
      if (x < from || x >= to) continue;
      const kind = data[i]! > 128 ? "red" : data[i + 1]! > 128 ? "green" : undefined;
      if (!kind) continue;
      sum[kind][0]! += x;
      sum[kind][1]! += 1;
    }
    return { red: sum.red[0]! / sum.red[1]!, green: sum.green[0]! / sum.green[1]!, png: p.png };
  };
  // The camera starts on the labels, then moves 60 units right.
  s.world.set(s.camera, Transform2D, { x: 260, y: 100 });
  const one = await middles(0, 400);
  shots["text-parallax"] = one.png;
  check(
    "text with Parallax 0 stays in the middle while the camera moves, plain text moves with the world",
    Math.abs(one.red - 200) <= 2 && Math.abs(one.green - 140) <= 2,
    one,
  );
  // Two halves: the left camera 60 units right of the green label, the right one 50 units left of it.
  s.world.set(s.camera, Transform2D, { x: 260, y: 100 });
  s.world.set(s.camera, Camera2D, { viewportWidth: 0.5 });
  const right = s.world.spawn();
  addTransform(s.world, right, { x: 150, y: 100 });
  s.world.add(right, Camera2D, { order: 1, viewportX: 0.5, viewportWidth: 0.5 });
  const [left, other] = [await middles(0, 200), await middles(200, 400)];
  check(
    "split screen: text with Parallax 0 is in the middle of each half",
    Math.abs(left.red - 100) <= 2 &&
      Math.abs(left.green - 40) <= 2 &&
      Math.abs(other.red - 300) <= 2 &&
      Math.abs(other.green - 350) <= 2,
    { left, other },
  );
  s.dispose();
}

async function letterboxWithTarget() {
  const s = await makeApp(400, 300);
  const tex = targetTexture(s.assets, "pip");
  s.world.set(s.camera, Camera2D, { viewportWidth: 0.5, clearColor: 0x004000 });
  const cam = s.world.spawn();
  addTransform(s.world, cam, { x: 1000, y: 1000 });
  s.world.add(cam, Camera2D, { order: -5, clearColor: 0xff0000 });
  s.world.add(cam, RenderTarget2D, { texture: tex, width: 64, height: 64 });
  s.sprite("target:pip", 100, 50, 64, 64, 3);
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  const got = { target: p.at(100, 50), view: p.at(100, 200), outside: p.at(300, 200) };
  check(
    "render target next to a view that does not cover the canvas",
    got.target[0] === 255 && got.view[1] === 64 && Math.max(...got.outside) <= 1,
    got,
  );
  s.dispose();
}

async function contextLoss() {
  const s = await makeApp(400, 300);
  s.render.setQuality("high");
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x202020 });
  const lamp = s.world.spawn();
  addTransform(s.world, lamp, { x: 200, y: 150 });
  s.world.add(lamp, PointLight2D, { range: 180, castShadows: true });
  const dark = s.world.spawn();
  addTransform(s.world, dark, { x: 330, y: 250 });
  s.world.add(dark, PointLight2D, { range: 60, blend: LightBlend.Subtract });
  const wall = s.world.spawn();
  addTransform(s.world, wall, { x: 260, y: 150 });
  s.world.add(wall, LightOccluder2D, {
    pointCount: 4,
    points: [-10, -30, 10, -30, 10, 30, -10, 30],
  });
  const tex = targetTexture(s.assets, "rare");
  const cam = s.world.spawn();
  addTransform(s.world, cam, { x: 1000, y: 1000 });
  s.world.add(cam, Camera2D, { order: -5, clearColor: 0xff00ff });
  s.world.add(cam, RenderTarget2D, { texture: tex, width: 32, height: 32, everyFrames: 100000 });
  s.sprite("target:rare", 30, 30, 64, 64, 3);
  s.world.add(s.camera, Bloom);
  s.world.add(s.camera, Vignette);
  // The text package's setup: a canvas page, uploaded once with update(), drawn by a batched mesh.
  const page = document.createElement("canvas");
  page.width = page.height = 512;
  const c2d = page.getContext("2d")!;
  c2d.fillStyle = "#0f0";
  c2d.fillRect(0, 0, 512, 512);
  (s.render as unknown as PixiRender).addSync((ctx) => {
    const source = new CanvasSource({ resource: page });
    const mesh = new Mesh({
      geometry: new MeshGeometry({
        positions: new Float32Array([0, 0, 20, 0, 20, 20, 0, 20]),
        uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
        indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      }),
      texture: new Texture({ source }),
    });
    mesh.position.set(370, 10);
    ctx.layers[3]!.addChild(mesh);
    let done = false;
    return {
      update() {
        if (!done) {
          source.update();
          done = true;
        }
      },
      dispose() {
        mesh.destroy();
        source.destroy();
      },
    };
  });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  s.frame();
  const points = [
    [300, 150],
    [100, 150],
    [330, 250],
    [30, 30],
    [380, 20],
  ] as const;
  const p = await s.pixels();
  const before = points.map(([x, y]) => p.at(x, y));
  shots.contextBefore = p.png;
  await s.loseGpu();
  s.frame();
  s.frame();
  s.frame();
  const q = await s.pixels();
  const after = points.map(([x, y]) => q.at(x, y));
  shots.contextAfter = q.png;
  check(
    "lost context: lights, shadows, subtract, post, a rare target and a canvas page all come back",
    before.every((b, i) => b.every((v, k) => Math.abs(v - after[i]![k]!) <= 1)) &&
      before[4]![1] === 255 &&
      before[3]![0]! > 25,
    { before, after },
  );
  s.dispose();
}

export async function perf() {
  const W = 1920,
    H = 1080;
  const s = await makeApp(W, H);
  s.sprite("white", W / 2, H / 2, W, H, 0, { tint: 0x808080 });
  for (let i = 0; i < 200; i++)
    s.sprite("white", (i * 97) % W, (i * 61) % H, 24, 24, 0, { tint: 0x9090a0 });
  for (let i = 0; i < 60; i++) {
    const o = s.world.spawn();
    addTransform(s.world, o, { x: (i * 331) % W, y: (i * 197) % H });
    s.world.add(o, LightOccluder2D, {
      pointCount: 4,
      points: [-12, -12, 12, -12, 12, 12, -12, 12],
    });
  }
  await Effect.runPromise(s.assets.whenLoaded());
  const rows: object[] = [];
  // CPU: time to submit a frame. Frame: the same and the wait until the GPU has finished.
  const measure = async (moving: boolean, lamps: EntityId[]) => {
    const cpu: number[] = [],
      full: number[] = [];
    for (let i = 0; i < 130; i++) {
      if (moving)
        lamps.forEach((l, k) => s.world.setField(l, Transform2D, "x", (k * 173 + i * 3) % W));
      s.app.step();
      const t0 = performance.now();
      s.app.frame(0);
      const t1 = performance.now();
      await gpuIdle(s);
      const t2 = performance.now();
      if (i >= 30) {
        cpu.push(t1 - t0);
        full.push(t2 - t0);
      }
    }
    const pick = (a: number[], q: number) =>
      +a.sort((x, y) => x - y)[Math.floor(a.length * q)]!.toFixed(2);
    return { cpuMedian: pick(cpu, 0.5), frameMedian: pick(full, 0.5), frameP95: pick(full, 0.95) };
  };
  rows.push({ what: "no lights, no post", ...(await measure(false, [])) });
  s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x303030 });
  const lamps: EntityId[] = [];
  for (const n of [8, 32, 64]) {
    while (lamps.length < n) {
      const l = s.world.spawn();
      const k = lamps.length;
      addTransform(s.world, l, { x: (k * 173) % W, y: (k * 251) % H });
      s.world.add(l, PointLight2D, {
        range: 260,
        castShadows: true,
        color: [0xffc080, 0x80c0ff, 0xff80c0][k % 3]!,
        energy: 0.8,
      });
      lamps.push(l);
    }
    for (const tier of ["low", "medium", "high"] as const) {
      s.render.setQuality(tier);
      rows.push({ what: `${n} moving shadow lights, ${tier}`, ...(await measure(true, lamps)) });
    }
  }
  s.render.setQuality("high");
  rows.push({ what: "64 still shadow lights, high", ...(await measure(false, lamps)) });
  const still = await s.pixels();
  shots.perf = still.png;
  s.world.add(s.camera, Bloom);
  s.world.add(s.camera, ColorAdjust, { contrast: 1.1 });
  s.world.add(s.camera, Vignette);
  for (const tier of ["low", "high"] as const) {
    s.render.setQuality(tier);
    rows.push({
      what: `64 moving lights + bloom + colour + vignette, ${tier}`,
      ...(await measure(true, lamps)),
    });
  }
  s.dispose();
  return { canvas: [s.canvas.width, s.canvas.height], rows };
}

const RED = [255, 0, 0];
const GREEN = [0, 255, 0];

/** Maps and colour tables that the build packed onto an atlas page read only their own region. */
async function atlasRegions() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const compare = async (
    name: string,
    setup: (s: Scene) => void,
    points: readonly (readonly [number, number])[],
    want: readonly number[][],
  ) => {
    const draw = async (packed: boolean) => {
      const s = await makeApp(400, 300, packed ? { published } : {});
      setup(s);
      await Effect.runPromise(s.assets.whenLoaded());
      s.frame();
      s.frame();
      const p = await s.pixels();
      shots[`atlas-${name}-${packed ? "packed" : "files"}`] = p.png;
      s.dispose();
      return { colors: points.map(([x, y]) => p.at(x, y)), all: p.all() };
    };
    const packed = await draw(true);
    const files = await draw(false);
    let difference = 0;
    let where = 0;
    packed.all.forEach((v, k) => {
      const d = Math.abs(v - (files.all[k] as number));
      if (d > difference) [difference, where] = [d, k];
    });
    check(
      `atlas region: ${name}, every pixel as from its own file`,
      difference <= 2 && close(files.colors, want),
      { difference, x: (where >> 2) % 400, y: Math.floor((where >> 2) / 400), ...files.colors },
    );
  };
  const show = defineShader({
    name: "show-map",
    uniforms: { repeat: "float" },
    fragment: "vec4 effect(vec2 uv) { return map(fract(uv * repeat)) * source(uv).a; }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return map(fract(uv * repeat)) * source(uv).a; }",
  });
  await compare(
    "Material.map, also repeated with fract",
    (s) => {
      [1, 2].forEach((repeat, i) => {
        const e = s.sprite("white.png", 100 + i * 200, 100, 80, 80);
        s.world.add(e, Material, {
          shader: shaderHandle(s.assets, show),
          map: s.assets.texture("halves.png"),
        });
        setUniforms(s.world, e, Material, show, { repeat });
      });
    },
    [
      [63, 100],
      [94, 100],
      [106, 100],
      [137, 100],
      [270, 100],
      [290, 100],
      [310, 100],
      [330, 100],
    ],
    [RED, RED, GREEN, GREEN, RED, GREEN, RED, GREEN],
  );
  await compare(
    "ColorAdjust.lut",
    (s) => {
      s.sprite("white.png", 200, 150, 400, 300, 0, { tint: 0x40a0e0 });
      s.world.add(s.camera, ColorAdjust, { lut: s.assets.texture("lut.png") });
    },
    [[200, 150]],
    [[191, 95, 31]],
  );
  const screenMap = defineShader({
    name: "screen-map",
    uniforms: {},
    fragment: "vec4 effect(vec2 uv) { return map(uv); }",
    wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return map(uv); }",
  });
  await compare(
    "PostShader.map",
    (s) => {
      s.sprite("white.png", 200, 150, 400, 300);
      s.world.add(s.camera, PostShader, {
        shader: shaderHandle(s.assets, screenMap),
        map: s.assets.texture("halves.png"),
      });
    },
    [
      [3, 150],
      [170, 150],
      [230, 150],
      [396, 150],
    ],
    [RED, RED, GREEN, GREEN],
  );
}

/** Two lamps in the dark, over a floor of two kinds of light stone. */
async function lampsOverlap(tier: QualityTier) {
  const s = await makeApp(400, 300);
  s.render.setQuality(tier);
  s.sprite("white", 100, 150, 200, 300, 0, { tint: 0xa8a8a8 });
  s.sprite("white", 300, 150, 200, 300, 0, { tint: 0xc0c0c0 });
  const look = async () => {
    s.frame();
    s.frame();
    const p = await s.pixels();
    return { p, stones: [p.at(150, 150), p.at(250, 150)] as const };
  };
  await Effect.runPromise(s.assets.whenLoaded());
  const unlit = (await look()).stones;
  const night = s.world.spawn();
  s.world.add(night, AmbientLight2D, { color: 0x404040 });
  for (const x of [195, 205]) {
    const lamp = s.world.spawn();
    addTransform(s.world, lamp, { x, y: 150 });
    s.world.add(lamp, PointLight2D, { range: 120, falloff: 0, color: 0xffd0a0 });
  }
  const lit = await look();
  shots[`lights-overlap-${tier}`] = lit.p.png;
  const [dark, light] = lit.stones;
  check(
    `${tier}: where lamps overlap the floor is brighter, keeps its drawing and is not white`,
    dark[0]! > unlit[0][0]! + 30 &&
      light[0]! > dark[0]! + 20 &&
      light[0]! < 250 &&
      light[2]! < light[0]!,
    { unlit, lit: lit.stones },
  );
  s.world.destroyImmediate(night);
  const beside = (await look()).p.at(20, 20);
  check(
    `${tier}: without ambient light, what lies beside lamps is as it was drawn`,
    close([beside], [unlit[0]]),
    {
      unlit: unlit[0],
      beside,
    },
  );
  const exposure = s.world.spawn();
  s.world.add(exposure, LightExposure2D, { exposure: -1 });
  const down = (await look()).p.at(20, 20);
  check(`${tier}: one stop less light halves the picture`, Math.abs(down[0]! - 84) <= 2, down);
  s.dispose();
}

/** A `Mix` light replaces the light below it by its own strength. */
async function mixLight() {
  const s = await makeApp(400, 300);
  s.sprite("white", 200, 150, 400, 300, 0, { tint: 0x808080 });
  s.world.add(s.world.spawn(), AmbientLight2D, { color: 0x000000 });
  const white = s.world.spawn();
  addTransform(s.world, white, { x: 200, y: 150 });
  s.world.add(white, PointLight2D, { range: 400, falloff: 0 });
  const red = s.world.spawn();
  addTransform(s.world, red, { x: 100, y: 150 });
  s.world.add(red, PointLight2D, { range: 50, falloff: 0, color: 0xff0000, blend: LightBlend.Mix });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const p = await s.pixels();
  shots.mix = p.png;
  const got = [p.at(100, 150), p.at(300, 150)];
  check(
    "Mix light: red where it shines, the white light elsewhere",
    close(got, [
      [128, 0, 0],
      [128, 128, 128],
    ]),
    got,
  );
  s.dispose();
}

/** A target with `everyFrames: 3` shows what its camera saw at frames 0 and 3. */
async function everyFrames() {
  const s = await makeApp(400, 300);
  const tex = targetTexture(s.assets, "slow");
  const cam = s.world.spawn();
  addTransform(s.world, cam, { x: 1000, y: 1000 });
  s.world.add(cam, Camera2D, { order: -5 });
  s.world.add(cam, RenderTarget2D, { texture: tex, width: 32, height: 32, everyFrames: 3 });
  const subject = s.sprite("white", 1000, 1000, 64, 64);
  s.sprite("target:slow", 100, 100, 64, 64, 3);
  await Effect.runPromise(s.assets.whenLoaded());
  const tints = [0xff0000, 0x00ff00, 0x0000ff, 0xffff00, 0x00ffff, 0xff00ff];
  const seen: number[][] = [];
  for (const tint of tints) {
    s.world.set(subject, Sprite, { tint });
    s.frame();
    seen.push((await s.pixels()).at(100, 100));
  }
  const rgb = (c: number) => [(c >> 16) & 255, (c >> 8) & 255, c & 255];
  const want = [0, 0, 0, 3, 3, 3].map((i) => rgb(tints[i] as number));
  check("render target: everyFrames 3 redraws at frames 0 and 3 only", close(seen, want), seen);
  s.dispose();
}

async function shaderFile() {
  const s = await makeApp(400, 300);
  const e = s.sprite("halves", 200, 150, 100, 100);
  s.world.add(e, Material, { shader: s.assets.asset("shader", "swap.shader.json") });
  setUniforms(s.world, e, Material, defineShader(SWAP_SHADER), { amount: 1 });
  await Effect.runPromise(s.assets.whenLoaded());
  s.frame();
  s.frame();
  const got = (await s.pixels()).at(170, 150);
  check("shader file loaded with fetchText: red becomes blue", close([got], [[0, 0, 255]]), got);
  s.dispose();
}

/** Hable's curve with the constants of his talk. */
const hable = (x: number) => {
  const [a, b, c, d, e, f] = [0.22, 0.3, 0.1, 0.2, 0.01, 0.3] as const;
  return (x * (a * x + c * b) + d * e) / (x * (a * x + b) + d * f) - e / f;
};

/** The curves of postShaders.ts, for one channel in 0 to 1. */
const CURVES: Record<number, (c: number) => number> = {
  [Tonemap.None]: (c) => c,
  [Tonemap.Reinhard]: (c) => {
    const l = c ** 2.2;
    return ((l * (1 + l / 16)) / (1 + l)) ** (1 / 2.2);
  },
  [Tonemap.Aces]: (c) => {
    const l = c ** 2.2 * 0.6;
    const t = (l * (2.51 * l + 0.03)) / (l * (2.43 * l + 0.59) + 0.14);
    return Math.min(1, Math.max(0, t)) ** (1 / 2.2);
  },
  [Tonemap.Filmic]: (c) => (hable(2 * c ** 2.2) / hable(2 * 4)) ** (1 / 2.2),
  [Tonemap.AgX]: (c) => {
    const x = (Math.log2(c ** 2.2) + 12.47393) / 16.5;
    const powers = [-0.00232, 0.1191, 0.4298, -6.868, 31.96, -40.14, 15.5];
    return powers.reduce((sum, k, i) => sum + k * x ** i, 0);
  },
};

/** What each curve makes of a strong red that is far brighter than the screen. */
async function brightRed() {
  const got: Record<string, number[]> = {};
  for (const [name, tonemap] of Object.entries(Tonemap)) {
    const s = await makeApp(400, 300);
    s.sprite("white", 200, 150, 400, 300, 0, { tint: 0xff2010 });
    s.world.add(s.camera, ColorAdjust, { exposure: 3, tonemap });
    await Effect.runPromise(s.assets.whenLoaded());
    s.frame();
    s.frame();
    got[name] = (await s.pixels()).at(200, 150);
    s.dispose();
  }
  const white = (name: string) => (got[name] as number[])[2] as number;
  check(
    "tonemap AgX turns very bright red towards white, more than the other curves",
    white("AgX") > 120 && white("AgX") > white("Reinhard") && white("AgX") > white("Filmic"),
    got,
  );
}

async function tonemaps() {
  for (const [tonemap, curve] of Object.entries(CURVES)) {
    const s = await makeApp(400, 300);
    s.sprite("white", 100, 150, 200, 300, 0, { tint: 0x404040 });
    s.sprite("white", 300, 150, 200, 300, 0, { tint: 0xffffff });
    s.world.add(s.camera, ColorAdjust, { exposure: 1, tonemap: Number(tonemap) });
    await Effect.runPromise(s.assets.whenLoaded());
    const hdr = gpuCaps(s.pixi.renderer()!, "web").halfFloatTargets;
    for (const tier of ["medium", "high"] as const) {
      s.render.setQuality(tier);
      s.frame();
      s.frame();
      const p = await s.pixels();
      const got = [p.at(100, 150), p.at(300, 150)];
      // CURVES accepts encoded colors. On a linear HDR target the renderer
      // doubles the decoded light, equivalent to a 2^(1/2.2) encoded gain.
      const gain = tier === "high" && hdr ? 2 ** (1 / 2.2) : 2;
      const want = [0x40, 0xff].map((v) => {
        const c = Math.round(Math.min(1, curve((v / 255) * gain)) * 255);
        return [c, c, c];
      });
      check(`${tier} tonemap ${tonemap}: brightness above 1 follows its curve`, close(got, want), {
        got,
        want,
      });
    }
    s.dispose();
  }
}

/** Groups of checks by name; a failure that throws is reported under the group's name. */
export const SUITES: Record<string, () => Promise<unknown>> = {
  "lights-low": () => lights("low"),
  "lights-medium": () => lights("medium"),
  "lights-high": () => lights("high"),
  masks,
  sun: blendAndSun,
  normals,
  post,
  targets,
  materials,
  "context-loss": contextLoss,
  letterbox: letterboxWithTarget,
  cones: conesAndCookies,
  lut,
  split: splitScreen,
  "text-parallax": textParallax,
  "text-warm-up": textWarmUp,
  "text-warm-up-scene": textWarmUpScene,
  "text-pending": textPending,
  "text-line-ends": textLineEnds,
  "text-numbers": textNumbers,
  "text-floating-numbers": floatingNumbers,
  "text-late-page": latePage,
  atlas: atlasRegions,
  mix: mixLight,
  "lights-overlap-low": () => lampsOverlap("low"),
  "lights-overlap-medium": () => lampsOverlap("medium"),
  "lights-overlap-high": () => lampsOverlap("high"),
  "every-frames": everyFrames,
  "shader-file": shaderFile,
  tonemaps,
  "tonemap-red": brightRed,
};
