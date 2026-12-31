import { Animations, SkinnedMesh2D, spawnBone } from "@takten/animation";
import { compileSkin } from "@takten/animation/documents";
import { Camera2D, Camera3D } from "@takten/camera";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  AmbientLight2D,
  DirectionalLight2D,
  LightOccluder2D,
  PointLight2D,
  SpriteNormal,
} from "@takten/light2d";
import type { GpuBackend, QualityTier } from "@takten/render";
import { NineSlice, TilingSprite } from "@takten/sprite";
import { packCell } from "@takten/tilemap";
import { addTransform, addTransform3D, Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { PLUGINS, tiles, type Cell } from "./normalChecks";
import { check, shots } from "./report";
import { makeApp, type Scene } from "./scene";

/** Of 255, in any channel of any pixel. */
const TOLERANCE = 2;
const [WIDTH, HEIGHT, DPR] = [400, 300, 2];
const TIERS: readonly QualityTier[] = ["low", "medium", "high"];

/**
 * The angle of a triangle with sides 3, 4 and 5. Edges turned by it, or by it and right angles, stay 0.1 pixels
 * away from the centre of every pixel if they start at whole pixels. At most other angles some centre is so close
 * to an edge that each GPU API gives the pixel to another side.
 */
const TILT = Math.atan2(3, 4);

const STRIP = compileSkin(
  {
    vertices: {
      a: { x: -32, y: -32, u: 0, v: 0, bones: { one: 1 } },
      b: { x: 0, y: -32, u: 0.5, v: 0, bones: { one: 0.5, two: 0.5 } },
      c: { x: 32, y: -32, u: 1, v: 0, bones: { two: 1 } },
      d: { x: -32, y: 32, u: 0, v: 1, bones: { one: 1 } },
      e: { x: 0, y: 32, u: 0.5, v: 1, bones: { one: 0.5, two: 0.5 } },
      f: { x: 32, y: 32, u: 1, v: 1, bones: { two: 1 } },
    },
    triangles: { p: "a b e", q: "a e d", r: "b c f", s: "b f e" },
  },
  "strip",
);

type Fill = (s: Scene, normals: boolean) => void;

const KINDS: Record<string, Fill> = {
  tiles(s, normals) {
    const cells = Array.from({ length: 144 }, (_, i): Cell => {
      const [x, y] = [i % 12, Math.floor(i / 12)];
      const transform = (i * 5) % 8;
      return [x, y, packCell({ source: 1, column: x % 4, row: y % 4, transform })];
    });
    const normal = normals ? { normal: "cobbleNormals" } : {};
    const def = {
      grid: { shape: "square", width: 16, height: 16 },
      sources: { 1: { texture: "cobbles", columns: 4, rows: 4, ...normal } },
    } as const;
    const { root } = tiles(s, def, [cells], { x: 190, y: -110 });
    s.world.set(root, Transform2D, { rotation: TILT, scaleX: 2, scaleY: 2 });
  },
  sprites(s, normals) {
    for (let i = 0; i < 6; i++) {
      const [x, y] = [70 + 130 * (i % 3), 80 + 140 * Math.floor(i / 3)];
      const flips = { flipX: i % 2 === 1, flipY: i > 3 };
      const e = s.sprite("cobbles", x, y, 110, 110, 0, flips);
      s.world.setField(e, Transform2D, "rotation", TILT + (i * Math.PI) / 2);
      if (normals) {
        const specular = i % 3 === 0 ? 0.5 : 0;
        s.world.add(e, SpriteNormal, { texture: s.assets.texture("cobbleNormals"), specular });
      }
    }
  },
  "nine-slices"(s, normals) {
    for (const [x, y, width, height, rotation] of [
      [110, 90, 180, 130, 0],
      [300, 90, 140, 130, TILT],
      [200, 225, 340, 110, 0],
    ] as const) {
      const e = s.sprite("cobbles", x, y, 64, 64);
      s.world.setField(e, Transform2D, "rotation", rotation);
      s.world.add(e, NineSlice, { width, height, left: 16, top: 16, right: 16, bottom: 16 });
      if (normals) s.world.add(e, SpriteNormal, { texture: s.assets.texture("cobbleNormals") });
    }
  },
  skins(s, normals) {
    const { world } = s;
    const skin = s.app.get(Animations).defineSkin("strip", STRIP);
    for (const [x, bend] of [
      [110, TILT],
      [290, -TILT],
    ] as const) {
      const skeleton = world.spawn();
      // The fraction keeps the edges between the bones off the centres of pixels.
      addTransform(world, skeleton, { x, y: 150.1875, scaleX: 2.5, scaleY: 2.5 });
      for (const [name, rotation] of [
        ["one", bend],
        ["two", -bend],
      ] as const) {
        const bone = spawnBone(world, { name, parent: skeleton });
        world.setField(bone, Transform2D, "rotation", rotation);
      }
      const e = world.spawn();
      addTransform(world, e);
      world.add(e, SkinnedMesh2D, { skin, texture: s.assets.texture("cobbles"), skeleton });
      if (normals) world.add(e, SpriteNormal, { texture: s.assets.texture("cobbleNormals") });
    }
  },
  tilings(s, normals) {
    for (const [x, rotation, mirror] of [
      [100, 0, false],
      [300, TILT, true],
    ] as const) {
      const e = s.sprite("cobbles", x, 150, 64, 64);
      s.world.setField(e, Transform2D, "rotation", rotation);
      const area = { width: 180, height: 260, scaleX: 1.5, scaleY: 1.5 };
      s.world.add(e, TilingSprite, { ...area, mirrorX: mirror, mirrorY: mirror });
      if (normals) s.world.add(e, SpriteNormal, { texture: s.assets.texture("cobbleNormals") });
    }
  },
};

/** Every kind of light, two of them with shadows. */
function lights({ world }: Scene): void {
  const at = (x: number, y: number, rotation = 0) => {
    const e = world.spawn();
    addTransform(world, e, { x, y, rotation });
    return e;
  };
  world.add(world.spawn(), AmbientLight2D, { color: 0x28283a });
  const lamp = { color: 0xffc080, range: 220, height: 30, energy: 1.1, castShadows: true };
  world.add(at(120, 110), PointLight2D, lamp);
  const spot = { color: 0x80b0ff, range: 300, height: 40, cone: 1.2, energy: 1.2 };
  world.add(at(380, 280, Math.PI * 1.2), PointLight2D, spot);
  const sun = { color: 0x60ff90, energy: 0.25, castShadows: true };
  world.add(at(0, 0, 0.8), DirectionalLight2D, sun);
  const points = [-8, -25, 8, -25, 8, 25, -8, 25];
  world.add(at(200, 150), LightOccluder2D, { pointCount: 4, points });
}

/** Every pixel of the canvas; `Scene.pixels` has only one for each unit. */
async function decoded(png: string): Promise<Uint8ClampedArray> {
  const image = new Image();
  image.src = png;
  await image.decode();
  const { naturalWidth: width, naturalHeight: height } = image;
  if (width !== WIDTH * DPR || height !== HEIGHT * DPR) {
    throw new Error(`[pixels] the picture is ${width}x${height}`);
  }
  const context = new OffscreenCanvas(width, height).getContext("2d");
  if (!context) throw new Error("[pixels] no 2D context to read pixels with");
  context.drawImage(image, 0, 0);
  return context.getImageData(0, 0, width, height).data;
}

/** One picture for each of `TIERS`. */
async function draw(kind: string, fill: Fill, normals: boolean, backend: GpuBackend) {
  const s = await makeApp(WIDTH, HEIGHT, { plugins: PLUGINS, dpr: DPR, backend });
  fill(s, normals);
  lights(s);
  await Effect.runPromise(s.assets.whenLoaded());
  const pictures: Uint8ClampedArray[] = [];
  for (const tier of TIERS) {
    s.render.setQuality(tier);
    s.frame();
    s.frame();
    const png = await Effect.runPromise(s.render.screenshot());
    shots[`compare-${kind}-${normals ? "normals" : "lights"}-${tier}-${backend}`] = png;
    pictures.push(await decoded(png));
  }
  s.dispose();
  return pictures;
}

/** The largest difference, where it is, and how many pixels differ by more than `TOLERANCE`. */
function difference(a: Uint8ClampedArray, b: Uint8ClampedArray, width = WIDTH * DPR) {
  let [largest, at, over] = [0, 0, 0];
  for (let i = 0; i < a.length; i += 4) {
    let d = 0;
    for (let k = i; k < i + 4; k++) d = Math.max(d, Math.abs((a[k] as number) - (b[k] as number)));
    if (d > largest) [largest, at] = [d, i];
    if (d > TOLERANCE) over++;
  }
  const pixel = at / 4;
  return {
    largest,
    over,
    x: pixel % width,
    y: Math.floor(pixel / width),
    webgl2: Array.from(a.subarray(at, at + 4)),
    webgpu: Array.from(b.subarray(at, at + 4)),
  };
}

async function compare(kind: string, fill: Fill) {
  for (const normals of [false, true]) {
    const webgl2 = await draw(kind, fill, normals, "webgl2");
    const webgpu = await draw(kind, fill, normals, "webgpu");
    TIERS.forEach((tier, i) => {
      const found = difference(webgl2[i] as Uint8ClampedArray, webgpu[i] as Uint8ClampedArray);
      check(
        `${tier}: lit ${kind} ${normals ? "with" : "without"} normal maps, largest difference ${found.largest}`,
        found.largest <= TOLERANCE,
        found,
      );
    });
  }
}

async function mixed(backend: GpuBackend, edges: boolean) {
  const s = await makeApp(WIDTH, HEIGHT, {
    graphics3D: true,
    dpr: DPR,
    backend,
    ...(edges && { aa: "auto" as const }),
  });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 3, clearColor: 0x183858 });
    const actors = [-1, 0, 1].map((x) => {
      const actor = world.spawn();
      addTransform3D(world, actor, {
        x,
        scaleX: 0.8,
        ...(edges && { qz: Math.sin(TILT / 2), qw: Math.cos(TILT / 2) }),
      });
      world.add(actor, Primitive3D, { kind: "box" });
      world.add(actor, Surface3D, { kind: "basic", color: 0x4080c0 });
      return actor;
    });
    const glass = world.spawn();
    addTransform3D(world, glass, { y: 0.5, z: 1, scaleX: 2.5 });
    world.add(glass, Primitive3D, { kind: "plane" });
    world.add(glass, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      opacity: 0.5,
      color: 0xc08040,
    });
    s.sprite("white", 200, 24, 160, 24, 3, { tint: 0x339955, alpha: 0.5 });
    await Effect.runPromise(s.assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    const pictures = [];
    for (const tier of TIERS) {
      render.setQuality(tier);
      s.frame();
      const { spatial, views } = render;
      const view = views[0]!;
      if (view.kind !== "3d" || spatial.kind !== "rendered")
        throw new Error("missing spatial view");
      const ids = [];
      for (const [x, y] of [
        [100, 175],
        [200, 175],
        [300, 175],
        [200, 120],
      ] as const) {
        const hit = await spatial.pick(view, x, y);
        ids.push(hit.kind === "hit" ? hit.entity : hit.kind);
      }
      const expected = [...actors, glass];
      check(
        `${backend} ${tier}: mixed view identities`,
        ids.every((id, i) => id === expected[i]),
        { ids, expected },
      );
      const png = await Effect.runPromise(render.screenshot());
      shots[`compare-${edges ? "spatial-aa" : "mixed"}-${tier}-${backend}`] = png;
      pictures.push(await decoded(png));
    }
    return pictures;
  } finally {
    s.dispose();
  }
}

/** Draw the same with WebGL2 and WebGPU and compare every pixel. Only with `--compare`. */
export const BACKEND_SUITES: Record<string, () => Promise<unknown>> = Object.fromEntries(
  Object.entries(KINDS).map(([kind, fill]) => [`compare-${kind}`, () => compare(kind, fill)]),
);

async function compareFrames(
  width: number,
  draw: (backend: GpuBackend) => Promise<Map<string, Uint8ClampedArray>>,
) {
  const gl = await draw("webgl2");
  const gpu = await draw("webgpu");
  if (!gl.size || gl.size !== gpu.size) throw new Error("Mismatched or empty frame sets");
  for (const [label, pixels] of gl) {
    const reference = gpu.get(label);
    if (!pixels.length || reference?.length !== pixels.length)
      throw new Error("Missing or mismatched WebGPU frame for " + label);
    const delta = difference(pixels, reference, width);
    check(
      label + " maximum channel difference " + delta.largest,
      delta.largest <= TOLERANCE,
      delta,
    );
  }
}

BACKEND_SUITES["compare-spatial-radiance"] = async () => {
  const { radiance, width } = await import("./radiance");
  await compareFrames(width, radiance);
};

BACKEND_SUITES["compare-spatial-volume-texture"] = async () => {
  const { volumeTexture, width } = await import("./volumeTexture");
  await compareFrames(width, volumeTexture);
};

BACKEND_SUITES["compare-spatial-lighting"] = async () => {
  const { distribute, field } = await import("./lightingClusters");
  const projections = ["orthographic", "perspective"] as const;
  async function drawField(backend: GpuBackend) {
    const s = await makeApp(WIDTH, HEIGHT, { graphics3D: true, dpr: DPR, backend });
    try {
      const { eye } = field(s);
      distribute(s, 256);
      const pictures = [];
      for (const projection of projections) {
        s.world.set(eye, Camera3D, { projection });
        s.frame();
        const png = s.canvas.toDataURL("image/png");
        shots[`compare-lighting-${projection}-${backend}`] = png;
        pictures.push(await decoded(png));
      }
      return pictures;
    } finally {
      s.dispose();
    }
  }
  const gl = await drawField("webgl2");
  const gpu = await drawField("webgpu");
  projections.forEach((projection, i) => {
    const found = difference(gl[i]!, gpu[i]!);
    const lit = gl[i]!.some((v, k) => k % 4 !== 3 && v > 64);
    check(`${projection} local lights at DPR ${DPR}`, lit && found.largest <= TOLERANCE, found);
  });
};

for (const edges of [false, true]) {
  const label = edges ? "spatial-aa" : "mixed";
  BACKEND_SUITES["compare-" + label] = async () => {
    const gl = await mixed("webgl2", edges);
    const gpu = await mixed("webgpu", edges);
    TIERS.forEach((tier, i) => {
      const found = difference(gl[i]!, gpu[i]!);
      check(
        `${tier}: ${label} spatial instances, transparent overlap and HUD`,
        found.largest <= TOLERANCE,
        found,
      );
    });
  };
}
