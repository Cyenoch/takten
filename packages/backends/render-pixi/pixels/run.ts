/**
 * Draws small scenes in a real browser and checks the colours:
 * bun packages/backends/render-pixi/pixels/run.ts [group] [--webgpu | --compare] [--chrome] [--perf] [--out <folder>]
 * `--webgpu` selects WebGPU. `--compare` compares WebGL2 and WebGPU pixel by pixel.
 * Both require hardware WebGPU. On macOS use WebKit or a hardware-enabled Chrome profile.
 * `group` matches a substring. `--out` keeps the pictures and the lighting or encounter report.
 */
import { basename, join } from "node:path";
import { cpus, release as osRelease } from "node:os";
import { parseArgs } from "node:util";
import {
  AssetsServiceKey,
  BuildServiceKey,
  buildTools,
  compileSpatialShaderSource,
  compilePlanarShaderSource,
  compileProjectShaders,
  totalBytes,
} from "@takten/build";
import { createHostEffect, loadProject, openWebView, temporaryFolder } from "@takten/tools-host";
import { affine3D } from "@takten/math";
import { Effect } from "effect";
import sharp from "sharp";

import { pixiStaticCode } from "../../../tools/build/src/pixiStatic";
import { IMAGES, PACKED, SWAP_SHADER } from "./images";
import type { Report } from "./page";

/** For one group. All of them together take three to four minutes in Chrome on a busy machine. */
const TIMEOUT_MS = 180_000;
const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    chrome: { type: "boolean", default: process.platform !== "darwin" },
    perf: { type: "boolean", default: false },
    webgpu: { type: "boolean", default: false },
    compare: { type: "boolean", default: false },
    out: { type: "string" },
    "particle-fixture": { type: "string" },
    "parity-size": { type: "string", default: "768x512" },
  },
});
const print = (line: string) => process.stdout.write(`${line}\n`);
const fixtureTexture = options["particle-fixture"];
const selected = (name: string) => !options.compare && name.includes(positionals[0] ?? "");
const measureEffects = options.perf && "spatial-perf-vfx".includes(positionals[0] ?? "");
const encounter = options.perf && "spatial-perf-encounter".includes(positionals[0] ?? "");
const lighting = options.perf && "spatial-perf-lighting".includes(positionals[0] ?? "");
const masks = selected("spatial-lighting-mask")
  ? await import("../../../tools/media/tests/maskCoverage")
  : undefined;
const hostInfo = () => ({
  cpu: cpus()[0]?.model,
  os: [process.platform, osRelease(), process.arch].join(" "),
  bun: Bun.version,
});

/** Publishes the `PACKED` images the way a game's are, onto an atlas page, which can have an ASTC form. */
async function publishAtlas(root: string, out: string, astc: boolean) {
  const fox =
    !astc &&
    (selected("spatial-pick-model-fox") ||
      selected("spatial-batching-skin") ||
      selected("spatial-batching-vat") ||
      selected("spatial-lighting-skin") ||
      selected("spatial-lighting-probes") ||
      selected("spatial-outlines"));
  const vfx = !astc && (measureEffects || selected("spatial-particles"));
  const gate = !astc && selected("spatial-occlusion");
  const streaming = !astc && selected("spatial-streaming");
  const landscape =
    streaming || (!astc && (selected("spatial-landscape") || selected("spatial-perf-stream")));
  const optics = !astc && selected("spatial-optics");
  const panoramas =
    !astc &&
    (selected("spatial-environment") ||
      selected("spatial-reflection-probes") ||
      selected("spatial-water"));
  const pbr = !astc && (selected("spatial-pbr") || selected("spatial-lighting-probes"));
  const transmission = !astc && selected("spatial-transparency");
  const sheet = !astc && selected("spatial-astc");
  const plugins = [
    {
      use: "@takten/build/atlas",
      ...((vfx || pbr || sheet) && {
        config: { groups: { main: { include: PACKED.map((name) => `${name}.png`) } } },
      }),
    },
    ...(optics ? [{ use: "@takten/media/luts" }] : []),
    ...(fox || gate || vfx || landscape || panoramas || pbr || transmission || (!astc && masks)
      ? [{ use: "@takten/media/models" }]
      : []),
    ...(sheet
      ? [
          {
            use: "@takten/media/textures",
            config: { astc: [{ include: ["sheet.png"], block: "8x8", mipmaps: true }] },
          },
        ]
      : []),
    ...(astc
      ? [{ use: "@takten/media/textures", config: { astc: [{ include: ["atlas/**"] }] } }]
      : []),
  ];
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "pixels", plugins }));
  await Bun.write(join(root, "src/main.ts"), "");
  if (sheet) {
    const data = new Uint8Array(16 * 16 * 4);
    const colors = [
      [192, 0, 0, 128],
      [0, 255, 0, 0],
      [0, 0, 255, 255],
      [255, 255, 255, 255],
    ];
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) data.set(colors[(y >> 3) * 2 + (x >> 3)]!, (y * 16 + x) * 4);
    const png = await sharp(data, { raw: { width: 16, height: 16, channels: 4 } })
      .png()
      .toBuffer();
    await Bun.write(join(root, "assets/sheet.png"), png);
    await Bun.write(join(root, "assets/plain-sheet.png"), png);
  }
  if (sheet || (!astc && selected("spatial-ground"))) {
    const { groundImages } = await import("./groundImages");
    await groundImages(join(root, "assets"));
  }
  if (!astc && "spatial-indoor".includes(positionals[0] ?? "")) {
    const { bakeDirectionalShadow } = await import("@takten/media/model-bake");
    const roof = {
      world: affine3D.identity(),
      positions: new Float32Array([-4, 2, -2, 0, 2, -2, 0, 2, 2, -4, 2, 2]),
      indices: new Uint16Array([0, 1, 2, 2, 3, 0]),
    };
    const field = await bakeDirectionalShadow([roof], { x: 0, y: 1, z: 0 }, { side: 32 });
    await Bun.write(join(root, "assets/roof.layers.png"), field);
  }
  if (
    !astc &&
    ["spatial-layers", "spatial-srgba", "spatial-landscape", "spatial-ground"].some((suite) =>
      suite.includes(positionals[0] ?? ""),
    )
  ) {
    const data = new Uint8Array(4 * 16 * 4);
    for (let pixel = 0; pixel < 16; pixel++) {
      data.set(pixel < 8 ? [73, 124, 143, 0] : [227, 43, 112, 8], 4 * pixel);
      data.set(pixel < 8 ? [38, 60, 135, 128] : [64, 99, 176, 32], 64 + 4 * pixel);
      data.set([pixel % 2 ? 255 : 0, 0, 128, 0], 128 + 4 * pixel);
      data.set([27, 201, 65, 0], 192 + 4 * pixel);
    }
    const png = sharp(data, { raw: { width: 4, height: 16, channels: 4 } }).png();
    await Bun.write(join(root, "assets/ground.layers.png"), await png.toBuffer());
    const next = sharp({ create: { width: 4, height: 16, channels: 4, background: "lime" } });
    await Bun.write(join(root, "assets/next.layers.png"), await next.png().toBuffer());
    const weights = new Uint8Array([
      // The first three texels differ only in alpha. The last marks the clamped edge.
      73, 124, 143, 0, 73, 124, 143, 9, 73, 124, 143, 255, 227, 43, 112, 0,
      // Opaque black and transparent white distinguish linear-light filtering from premultiplication.
      0,
      0, 0, 255, 255, 255, 255, 0, 0, 0, 0, 255, 255, 255, 255, 0,
    ]);
    const map = sharp(weights, { raw: { width: 4, height: 2, channels: 4 } });
    await Bun.write(join(root, "assets/weights.srgba.png"), await map.png().toBuffer());
    const updated = sharp({ create: { width: 4, height: 2, channels: 4, background: "lime" } });
    await Bun.write(join(root, "assets/next.srgba.png"), await updated.png().toBuffer());
    // One narrow PNG exceeds the test devices' layer count or image height, depending on import.
    const tall = await sharp({
      create: { width: 1, height: 65536, channels: 4, background: "red" },
    })
      .png()
      .toBuffer();
    await Bun.write(join(root, "assets/tall.layers.png"), tall);
    await Bun.write(join(root, "assets/tall.srgba.png"), tall);
  }
  if (!astc && selected("spatial-particles")) {
    if (fixtureTexture)
      await Bun.write(join(root, "assets", basename(fixtureTexture)), Bun.file(fixtureTexture));
    await Bun.write(
      join(root, "assets/gangway.glb"),
      Bun.file(join(import.meta.dir, "../../../tools/media/tests/fixtures/gangway.glb")),
    );
    const { width, height, data } = IMAGES.quad();
    const sheet = sharp(data, { raw: { width, height, channels: 4 } }).png();
    await Bun.write(join(root, "assets/particle-sheet.png"), await sheet.toBuffer());
  }
  if (vfx) {
    const source = join(import.meta.dir, "fixtures/vfx");
    for (const file of [
      "fx/elimination.vfx.json",
      "fx/plate.glb",
      "fx/fracture.png",
      "flare.png",
      "pulse.png",
      "glow.png",
      "mist.png",
    ]) {
      await Bun.write(join(root, "assets", file), Bun.file(join(source, file)));
    }
  }
  if (fox) {
    await Bun.write(
      join(root, "assets/Fox.glb"),
      Bun.file(join(import.meta.dir, "../../../tools/media/tests/fixtures/Fox.glb")),
    );
  }
  if (panoramas) {
    const { DataTexture, FloatType, RGBAFormat } = await import("three");
    const { EXRExporter } = await import("three/addons/exporters/EXRExporter.js");
    const scanline = [2, 2, 0, 8, 136, 128, 136, 64, 136, 32, 136, 131];
    const header = new TextEncoder().encode("#?RADIANCE\nFORMAT=32-bit_rle_rgbe\n\n-Y 4 +X 8\n");
    const hdr = new Uint8Array([...header, ...Array(4).fill(scanline).flat()]);
    await Bun.write(join(root, "assets/sun.hdr"), hdr);
    const rgba = Float32Array.from({ length: 8 * 4 * 4 }, (_, i) => [1, 2, 4, 1][i % 4]!);
    const texture = new DataTexture(rgba, 8, 4, RGBAFormat, FloatType);
    try {
      await Bun.write(join(root, "assets/room.exr"), await new EXRExporter().parse(texture));
    } finally {
      texture.dispose();
    }
    const walls = Buffer.alloc(128 * 64 * 3);
    for (let i = 0; i < 128 * 64; i++) {
      const u = ((i % 128) + 0.5) / 128;
      walls.set(u > 0.72 && u < 0.78 ? [255, 0, 0] : [0, 64, 255], i * 3);
    }
    await Bun.write(
      join(root, "assets/walls.png"),
      await sharp(walls, { raw: { width: 128, height: 64, channels: 3 } })
        .png()
        .toBuffer(),
    );
    // A linear term and a quadratic term with known cosine-convolved irradiance.
    const bands = new Float32Array(128 * 64 * 4);
    for (let y = 0; y < 64; y++) {
      const latitude = ((y + 0.5) / 64 - 0.5) * Math.PI;
      for (let x = 0; x < 128; x++) {
        const z = Math.cos(latitude) * Math.sin(((x + 0.5) / 128 - 0.5) * 2 * Math.PI);
        bands.set(
          [1 + 0.6 * z, 1 + 0.6 * (3 * z * z - 1), 1 + 0.6 * Math.sin(latitude), 1],
          (y * 128 + x) * 4,
        );
      }
    }
    const field = new DataTexture(bands, 128, 64, RGBAFormat, FloatType);
    try {
      await Bun.write(join(root, "assets/bands.exr"), await new EXRExporter().parse(field));
    } finally {
      field.dispose();
    }
  }
  if (optics) {
    for (const size of [16, 32]) {
      const rows = ["LUT_3D_SIZE " + size];
      for (let blue = 0; blue < size; blue++)
        for (let green = 0; green < size; green++)
          for (let red = 0; red < size; red++) {
            const rgb = size === 16 ? [red, green, blue] : [blue, red, green];
            rows.push(rgb.map((c) => c / (size - 1)).join(" "));
          }
      await Bun.write(join(root, "assets/grade" + size + ".cube"), rows.join("\n"));
    }
  }
  if (gate) {
    const { slidingGate } = await import("../../../tools/media/tests/gridFixture");
    await Bun.write(join(root, "assets/gate.glb"), await slidingGate());
  }
  if (landscape) {
    const { grove } = await import("../../../tools/media/tests/levelFixture");
    await Bun.write(join(root, "assets/grove.glb"), await grove());
    await Bun.write(
      join(root, "assets/grove.lod"),
      JSON.stringify({ source: "grove.glb", scene: "Bank", error: 0.01 }),
    );
  }
  if (streaming) {
    for (const [name, background] of [
      ["bank", "red"],
      ["next-bank", "lime"],
    ] as const) {
      const sheet = sharp({ create: { width: 4, height: 4, channels: 4, background } });
      await Bun.write(join(root, "assets", name + ".srgba.png"), await sheet.png().toBuffer());
    }
  }
  if (transmission) {
    const { transmissionGrid } = await import("../../../tools/media/tests/transmissionFixture");
    await Bun.write(join(root, "assets/glass.glb"), await transmissionGrid());
  }
  if (pbr) {
    const { physicalGrid } = await import("../../../tools/media/tests/pbrFixture");
    await Bun.write(join(root, "assets/film.glb"), await physicalGrid(32));
    await Bun.write(join(root, "assets/film-small.glb"), await physicalGrid(2));
    const row = async (name: string, rgb: number[]) => {
      const bytes = await sharp(Buffer.from(rgb), {
        raw: { width: rgb.length / 3, height: 1, channels: 3 },
      })
        .png()
        .toBuffer();
      await Bun.write(join(root, "assets", name + ".png"), bytes);
    };
    await row("material-rgb", [128, 151, 78]);
    await row("material-black", [0, 0, 0]);
    await row("two-lights", [48, 96, 240, 240, 64, 32]);
  }
  if (!astc && masks) {
    for (const test of masks.maskCases)
      await Bun.write(join(root, "assets", test.name + ".glb"), await masks.maskSheet(test));
  }
  for (const name of PACKED) {
    const { width, height, data } = IMAGES[name]();
    const png = sharp(data, { raw: { width, height, channels: 4 } }).png();
    await Bun.write(join(root, "assets", `${name}.png`), await png.toBuffer());
  }
  const { published } = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const assets = yield* host.service(AssetsServiceKey);
        if (gate) {
          yield* Effect.promise(async () => {
            const { bakeVertexAnimation3D } = await import("@takten/media/model-bake");
            const { file } = await assets.convert(
              "gate.glb",
              Bun.file(join(root, "assets/gate.glb")),
              {
                project,
                target: "web",
                readModelAnimation: true,
              },
            );
            const bake = await bakeVertexAnimation3D(file, { clips: ["Open"], fps: 2 });
            await Bun.write(join(temp, "gate.vat"), bake);
          });
        }
        if (fox) {
          const { file } = yield* Effect.promise(() =>
            assets.convert("Fox.glb", Bun.file(join(root, "assets/Fox.glb")), {
              project,
              target: "web",
              readModelAnimation: true,
            }),
          );
          yield* Effect.promise(() =>
            Bun.write(join(temp, "fox-pose.json"), JSON.stringify(file.modelAnimation)),
          );
          if (selected("spatial-batching-vat")) {
            yield* Effect.promise(async () => {
              const { bakeVertexAnimation3D } = await import("@takten/media/model-bake");
              const bake = await bakeVertexAnimation3D(file, {
                clips: ["Walk", "Run"],
                fps: 48,
                maxTextureSize: 1024,
              });
              await Bun.write(join(temp, "fox.vat"), bake);
            });
          }
        }
        return yield* Effect.promise(() =>
          assets.publish(project, "web", out, { hashNames: false }),
        );
      }),
    ),
  );
  for (const name of PACKED) {
    if (!published.regions[`${name}.png`])
      throw new Error(`"${name}" did not end up on an atlas page`);
  }
  const damagePanoramas = panoramas && selected("spatial-environment");
  if (!streaming && !damagePanoramas) return published;
  // Corrupt delivered copies only after the compiler has validated the originals.
  // A combined run needs all selected groups in the same manifest.
  const files = { ...published.files };
  if (streaming) {
    const source = await Bun.file(join(out, files["bank.srgba.png"]!)).bytes();
    const broken = "bad-bank.srgba.png";
    await Bun.write(join(out, broken), source.subarray(0, -1));
    files[broken] = broken;
  }
  if (damagePanoramas) {
    for (const name of ["sun.hdr", "room.exr"]) {
      const path = "damaged-" + name;
      const encoded = await Bun.file(join(out, files[name]!)).bytes();
      files[path] = path + ".bin";
      await Bun.write(join(out, files[path]), encoded.subarray(0, -1));
    }
  }
  return { ...published, files };
}

await using folder = await temporaryFolder("engine-pixels-");
const temp = folder.path;
const { promise: stuck, reject } = Promise.withResolvers<never>();
let timer: Timer | undefined;
const watch = (running: string) => {
  clearTimeout(timer);
  timer = setTimeout(
    () => reject(new Error(`no progress for ${TIMEOUT_MS / 1000} s, stuck in "${running}"`)),
    TIMEOUT_MS,
  );
};
const { promise: report, resolve } = Promise.withResolvers<Report>();
const release = encounter || options.compare || positionals[0]?.startsWith("spatial") === true;
async function spatialFixtures(): Promise<Record<string, string>> {
  const fixtures: Record<string, string> = {};
  if (selected("spatial-landscape")) {
    fixtures.TEST_VEIN = JSON.stringify(
      compileSpatialShaderSource(
        `// @spatial opaque
// @uniform gap: f32
fn effect(uv: vec2f) -> vec4f {
  let texel = map(uv);
  if (uv.x < gap) { discard; }
  return texel * vec4f(1.0, 0.0, 0.0, 1.0);
}`,
        "scratch/vein.shader.wgsl",
      ),
    );
    const names = Array.from({ length: 22 }, (_, i) => "band" + i);
    const fields = names.map((name) => "// @uniform " + name + ": f32").join("\n");
    const program = [
      "// @post scene",
      fields,
      "fn effect(uv: vec2f) -> vec4f {",
      "  let weight = (" + names.join(" + ") + ") / 22.0;",
      "  return vec4f(weight, 1.0 - weight, 0.0, 1.0);",
      "}",
    ].join("\n");
    fixtures.TEST_BANDS = JSON.stringify(
      compilePlanarShaderSource(program, "scratch/bands.shader.wgsl"),
    );
  }
  if (selected("spatial-astc")) {
    fixtures.TEST_POST_MAP = JSON.stringify(
      compilePlanarShaderSource(
        `// @post scene
fn effect(uv: vec2f) -> vec4f {
  let a = map(uv);
  let b = textureSampleLevel(uMap, uMapSampler, uv, 1.0);
  return vec4f(a.r, b.r, a.g, 1.0);
}`,
        "scratch/associated.shader.wgsl",
      ),
    );
  }
  if (selected("spatial-optics")) {
    fixtures.TEST_SCENE_FILTER = JSON.stringify(
      compilePlanarShaderSource(
        `// @post scene
// @uniform gain: f32
// @uniform bias: vec3f
fn effect(uv: vec2f) -> vec4f {
  let c = source(uv);
  return vec4f(c.rgb * gain + bias * c.a, c.a);
}`,
        "scratch/grade.shader.wgsl",
      ),
    );
    fixtures.TEST_SCENE_ROOF = JSON.stringify(
      compilePlanarShaderSource(
        `// @post scene
fn sampleRoof(uv: vec2f) -> DepthInput { return worldPosition(uv); }
fn effect(uv: vec2f) -> vec4f {
  let roof = sampleRoof(uv);
  if (!roof.valid) { return vec4f(0.0,0.0,1.0,1.0); }
  let reprojection = vec2f(roof.world.x,-roof.world.y) * 0.5 + 0.5;
  let delta = abs((reprojection - uv) * uSize);
  return vec4f(select(0.0,1.0,max(delta.x,delta.y) < 0.5),select(0.0,1.0, abs(roof.world.z) < 0.001),0.0,1.0);
}`,
        "scratch/roof.shader.wgsl",
      ),
    );
  }
  if (masks)
    fixtures.TEST_LIGHTING_MASKS = JSON.stringify(
      masks.maskCases.map(({ name, covered }) => ({ name, covered })),
    );
  if (
    selected("spatial-lighting-room") ||
    selected("spatial-outlines") ||
    selected("spatial-pick-batch") ||
    selected("spatial-landscape")
  ) {
    const shutter = (mode: "pbr" | "opaque") => `// @spatial ${mode}
// @uniform gap: f32
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let axis = normalize(normalMatrix * vec3<f32>(0.0, 0.0, 1.0));
  let facing = abs(viewNormal.z) > 0.99 && axis.z > 0.99 && viewDirection.z > 0.999;
  let onScreen = abs(screenUv.x - 0.55) < 0.04 && abs(screenUv.y - 0.5) < 0.15;
  let display = uSize.x == 240.0 && uSize.y == 160.0;
  let coverage = select(1.0, step(gap, abs(uv.y - 0.5)), facing && onScreen && display);
  return vec4<f32>(1.0, 1.0, 1.0, coverage * 0.5);
}`;
    fixtures.TEST_SHUTTER = JSON.stringify(
      compileSpatialShaderSource(shutter("pbr"), "scratch/shutter.shader.wgsl"),
    );
    fixtures.TEST_UNLIT_SHUTTER = JSON.stringify(
      compileSpatialShaderSource(shutter("opaque"), "scratch/unlit-shutter.shader.wgsl"),
    );
    const perforated = `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (abs(uv.y - 0.5) < 0.22) { discard; }
  return vec4<f32>(1.0);
}`;
    fixtures.TEST_PERFORATED = JSON.stringify(
      compileSpatialShaderSource(perforated, "scratch/perforated.shader.wgsl"),
    );
    fixtures.TEST_HORIZON_MASK = JSON.stringify(
      compileSpatialShaderSource(
        `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(0.0, 1.0, 0.0, horizonVisibility);
}`,
        "scratch/horizon-mask.shader.wgsl",
      ),
    );
  }
  if (selected("spatial-decals-terrain") || selected("spatial-terrain-morph")) {
    const terrain = `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(1.0); }
fn tangentNormal(uv: vec2<f32>) -> vec3<f32> {
  return vec3<f32>(-0.6, 0.0, 0.8);
}`;
    fixtures.TEST_DECAL_TERRAIN = JSON.stringify(
      compileSpatialShaderSource(terrain, "scratch/decal-terrain.shader.wgsl"),
    );
  }
  if (selected("spatial-landscape")) {
    const material = `// @spatial terrain
fn terrainWeights(paint: vec3f, elevation: f32, slope: f32) -> vec4f {
  return vec4f(0.0);
}`;
    fixtures.TEST_GROUND = JSON.stringify(
      compileSpatialShaderSource(material, "scratch/ground.shader.wgsl"),
    );
  }
  if (selected("spatial-ground")) {
    fixtures.TEST_BANK = JSON.stringify(
      compileSpatialShaderSource(
        `// @spatial terrain
fn terrainWeights(paint: vec3f, elevation: f32, slope: f32) -> vec4f {
  let wear = smoothstep(0.06, 0.34, paint.r);
  return vec4f(wear, 1.0 - wear, slope, max(elevation, 0.0));
}`,
        "scratch/bank.shader.wgsl",
      ),
    );
  }
  if (selected("spatial-shores")) {
    const water = `// @spatial shore
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return shoreSurface(vec3<f32>(0.12, 0.36, 0.5), 1.0, 1.0, vec2<f32>(0.0));
}`;
    fixtures.TEST_SHORE = JSON.stringify(
      compileSpatialShaderSource(water, "scratch/shore.shader.wgsl"),
    );
    const depths = `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let nearGap = sourceGap(screenUv + vec2<f32>(1.0 / 3.0, 0.0));
  let farGap = sourceGap(screenUv);
  let front = select(0.0, 1.0, abs(nearGap + 0.4) < 0.02);
  let back = select(0.0, 1.0, abs(farGap - 0.3) < 0.02);
  return vec4<f32>(surfaceTint.g, front, back, 1.0);
}`;
    fixtures.TEST_SHORE_DEPTH = JSON.stringify(
      compileSpatialShaderSource(depths, "scratch/shore-depth.shader.wgsl"),
    );
  }
  if (selected("spatial-srgba")) {
    const srgba = `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
fn emission(uv: vec2<f32>) -> vec3<f32> {
  let center = vec2<f32>(0.125, 0.75);
  let fine = vec2<f32>(0.0);
  let zero = map(center);
  let low = map(vec2<f32>(0.375, 0.75));
  let full = map(vec2<f32>(0.625, 0.75));
  let outside = vec2<f32>(1.125, 1.25);
  let repeated = detail(vec2<f32>(1.125, -0.25));
  if (uv.y > 0.75) {
    let edge = mapGrad(vec2<f32>(1.375, 0.25), fine, fine);
    return vec3<f32>(edge.x, repeated.y, layerGrad(0, center, fine, fine).x);
  }
  if (uv.x < 0.125) { return zero.rgb; }
  if (uv.x < 0.25) { return low.rgb; }
  if (uv.x < 0.375) { return full.rgb; }
  if (uv.x < 0.5) { return vec3<f32>(zero.a, low.a, full.a); }
  if (uv.x < 0.625) { return mapGrad(vec2<f32>(0.24, 0.25), fine, fine).rgb; }
  if (uv.x < 0.75) { return mapGrad(outside, fine, fine).rgb; }
  if (uv.x < 0.875) { return repeated.rgb; }
  return mapGrad(center, vec2<f32>(2.0, 0.0), vec2<f32>(0.0, 2.0)).rgb;
}`;
    fixtures.TEST_SRGBA = JSON.stringify(
      compileSpatialShaderSource(srgba, "scratch/srgba.shader.wgsl"),
    );
  }
  if (selected("spatial-layers")) {
    const layers = `// @spatial pbr
fn seam(i: i32) -> vec4<f32> {
  return layerGrad(i, vec2<f32>(1.0, -1.0), vec2<f32>(0.0), vec2<f32>(0.0));
}
fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
fn emission(uv: vec2<f32>) -> vec3<f32> {
  let p = vec2<f32>(-0.875, 1.875);
  let fine = vec2<f32>(0.0);
  let mask = map(uv).rgb * detail(uv).rgb;
  if (uv.y > 0.75) { return vec3<f32>(seam(2).x, seam(0).x, seam(0).y); }
  if (uv.x < 0.125) { return layerGrad(0, p, fine, fine).xyz * mask; }
  if (uv.x < 0.25) { return layerGrad(0, vec2<f32>(1.125, -0.875), fine, fine).xyz; }
  if (uv.x < 0.375) {
    let t = layerGrad(1, p, fine, fine);
    return vec3<f32>(t.x, t.y, t.w);
  }
  if (uv.x < 0.5) { return layerGrad(2, p, fine, fine).xyz; }
  if (uv.x < 0.75) {
    let layer = select(2i, 3i, uv.x >= 0.625);
    return layerGrad(layer, p, vec2<f32>(2.0, 0.0), vec2<f32>(0.0, 2.0)).xyz;
  }
  if (uv.x < 0.875) {
    return layerGrad(2, p, vec2<f32>(0.35355339, 0.0), vec2<f32>(0.0, 0.35355339)).xyz;
  }
  let t = layerGrad(0, vec2<f32>(1.125, -0.875), fine, fine);
  return vec3<f32>(t.x, t.y, t.w);
}`;
    fixtures.TEST_LAYERS = JSON.stringify(
      compileSpatialShaderSource(layers, "scratch/layers.shader.wgsl"),
    );
  }
  if (
    selected("spatial-device") ||
    selected("spatial-lenses") ||
    selected("spatial-particles") ||
    selected("spatial-reflections")
  ) {
    const lens = `// @spatial opaque
// @uniform shift: vec2<f32>
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let c = source(screenUv + shift);
  return c * smoothstep(0.0, 1.0, depthGap);
}`;
    fixtures.TEST_LENS = JSON.stringify(
      compileSpatialShaderSource(lens, "scratch/lens.shader.wgsl"),
    );
  }
  if (selected("spatial-device") || selected("spatial-lenses")) {
    const detail = `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(0.0, 0.0, 0.0, 1.0); }
fn emission(uv: vec2<f32>) -> vec3<f32> {
  let p = vec2<f32>(1.0 + 16.5 / 64.0, 1.0 + 44.5 / 64.0);
  let base = map(p);
  let fine = detail(p);
  let tile = uv * vec2<f32>(1.0, 2.0);
  let dx = dpdx(tile);
  let dy = dpdy(tile);
  var coarse = 0.0;
  if (uv.x > 0.5) { coarse = detailGrad(p, dx, dy).r; }
  return vec3<f32>(base.r, fine.r, coarse);
}`;
    fixtures.TEST_DETAIL = JSON.stringify(
      compileSpatialShaderSource(detail, "scratch/detail.shader.wgsl"),
    );
  }
  if (
    selected("spatial-shadows-local") ||
    selected("spatial-lighting-clusters") ||
    selected("spatial-shadows-cascades") ||
    selected("spatial-contact") ||
    selected("spatial-scattering") ||
    selected("spatial-blends") ||
    selected("spatial-startup") ||
    selected("spatial-scene-atmosphere")
  ) {
    const receiver = `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(0.8, 0.8, 0.8, 1.0);
}`;
    fixtures.TEST_SHADOW_RECEIVER = JSON.stringify(
      compileSpatialShaderSource(receiver, "scratch/shadow-receiver.shader.wgsl"),
    );
  }
  if (selected("spatial-shading") || selected("spatial-scattering")) {
    fixtures.TEST_SHADING = JSON.stringify(
      compileSpatialShaderSource(
        `// @spatial pbr
fn effect(uv:vec2<f32>)->vec4<f32>{return vec4<f32>(0.8,0.8,0.8,1.0);}
fn materialFactors(uv:vec2<f32>)->vec2<f32>{return vec2<f32>(0.08,1.0);}
fn tangentNormal(uv:vec2<f32>)->vec3<f32>{
  let p=uv*vec2<f32>(512.0,256.0);
  return vec3<f32>(0.18*sin(p.x*0.72)*cos(p.y*0.6),0.0,1.0);
}`,
        "scratch/shading.shader.wgsl",
      ),
    );
  }
  if (selected("spatial-device")) {
    fixtures.TEST_OPAQUE_COLOR = JSON.stringify(
      compileSpatialShaderSource(
        `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return source(screenUv + vec2<f32>(0.5, 0.0));
}`,
        "scratch/opaque-color.shader.wgsl",
      ),
    );
    const taps = `// @spatial opaque
fn tap(p: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>) -> vec4<f32> {
  return textureSampleGrad(uMap, uMapSampler, p, dx, dy);
}
fn levelAt(p: vec2<f32>) -> f32 {
  if (p.y < 0.05 && p.x < 0.125) { discard; }
  return 0.0;
}
fn gradientAt(p: vec2<f32>, dx: vec2<f32>) -> vec2<f32> {
  if (p.y < 0.05 && p.x > 0.875) { discard; }
  return dx;
}
fn indexAt(p: vec2<f32>) -> i32 {
  if (p.x < 0.125) { discard; }
  return 1i;
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let pos = vec2<f32>(16.5 / 64.0);
  let dx = dFdx(uv * 4.0);
  let dy = dFdy(uv * 4.0);
  let sx = dpdx(screenUv);
  let sy = dpdy(screenUv);
  let level = select(map(uv), textureSampleLevel(uMap, uMapSampler, uv, levelAt(uv)), uv.x > 0.5);
  let grad = select(mapGrad(uv, gradientAt(uv, dx), dy), level, uv.x > 0.5);
  if (uv.y < 0.05) { return (level + grad) * 0.5; }
  if (uv.y < 0.125) {
    let right = uv.x > 0.5;
    let mask = uv > vec2<f32>(0.5);
    let unit = select(1i, indexAt(uv), right);
    let ids = select(vec2<u32>(16777217u), vec2<u32>(0u), mask);
    let red = select(0u, 1u, ids.x == 16777217u);
    let green = select(vec2<i32>(0), vec2<i32>(unit), mask).x;
    let flags = select(vec2<bool>(false), vec2<bool>(true), !mask);
    let blue = select(flags.x, false, right);
    let rb = select(vec2<f32>(0.0), vec2<f32>(1.0), vec2<bool>(red == 1u, blue));
    return vec4<f32>(rb.x, f32(green), rb.y, 1.0);
  }
  if (uv.x < 0.25) { return textureSampleLevel(uMap, uMapSampler, pos, 0.0); }
  if (uv.x < 0.5) { return textureSampleLevel(uMap, uMapSampler, pos, 2.0); }
  if (uv.x < 0.75) {
    let wrapped = fract((uv - vec2<f32>(41.0 / 64.0, 0.0)) * 4.0);
    var result = mapGrad(wrapped, dx, dy);
    for (var i: i32 = 0; i < 2; i++) {
      result = result + tap(wrapped + vec2<f32>(f32(i) / 64.0, 0.0), dx, dy);
    }
    return result / 3.0;
  }
  return textureSampleGrad(uTexture, uTextureSampler, screenUv + vec2<f32>(0.0, 0.25), sx, sy);
}`;
    const footprint = `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let size = mapSize(0);
  let p = uv * 65536.0 / size;
  let dx = dpdx(p);
  let dy = dpdy(p);
  if (screenUv.x < 0.25) {
    let err = abs(size - vec2<f32>(3075.0, 2053.0))
      + abs(mapSize(1) - vec2<f32>(1537.0, 1026.0))
      + abs(mapSize(2) - vec2<f32>(768.0, 513.0))
      + abs(mapSize(20) - vec2<f32>(1.0));
    return vec4<f32>(err, 1.0, 1.0);
  }
  if (screenUv.x > 0.75) {
    return vec4<f32>(uvFootprint(vec2<f32>(0.0), vec2<f32>(0.0), size, 1.0), 1.0);
  }
  if (screenUv.x < 0.375) {
    // diag(2048, 256) times a rotation. The two columns are no longer orthogonal.
    let a = vec2<f32>(1228.8, 204.8) / size;
    let b = vec2<f32>(-1638.4, 153.6) / size;
    let axes = uvFootprint(a, b, size, 8.0);
    return vec4<f32>(axes / vec3<f32>(4096.0, 512.0, 512.0), 1.0);
  }
  if (screenUv.x > 0.625) {
    let a = vec2<f32>(1536.0, 0.0) / size;
    let b = vec2<f32>(2048.0, 0.0) / size;
    let axes = uvFootprint(a, b, size, 1.0);
    return vec4<f32>(axes / 5120.0, 1.0);
  }
  let axes = uvFootprint(dx, dy, size, 8.0);
  let reduced = uvFootprint(dx, dy, size, 4.0);
  return vec4<f32>(axes.xy / vec2<f32>(4096.0, 512.0), reduced.z / 1024.0, 1.0);
}`;
    fixtures.TEST_TAPS = JSON.stringify(
      compileSpatialShaderSource(taps, "scratch/taps.shader.wgsl"),
    );
    fixtures.TEST_FOOTPRINT = JSON.stringify(
      compileSpatialShaderSource(footprint, "scratch/footprint.shader.wgsl"),
    );
  }
  if (selected("spatial-transparency")) {
    fixtures.TEST_FROST = JSON.stringify(
      compileSpatialShaderSource(
        `// @spatial opaque
// @uniform lod: f32
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let gap = sourceGap(screenUv);
  return sceneColorLod(screenUv, lod) * clamp(gap * 2.0, 0.0, 1.0);
}`,
        "scratch/frost.shader.wgsl",
      ),
    );
  }
  if (selected("spatial-blends")) {
    fixtures.TEST_BLEND = JSON.stringify(
      compileSpatialShaderSource(
        `// @spatial opaque
// @uniform ink: vec4<f32>
fn effect(uv: vec2<f32>) -> vec4<f32> { return ink * horizonVisibility; }`,
        "scratch/blend.shader.wgsl",
      ),
    );
  }
  if (selected("spatial-particles")) {
    const energy = `// @spatial opaque
// @uniform power: f32
// @uniform dissolve: f32
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let p = uv - vec2<f32>(0.5);
  let phase = atan2(p.y, p.x) * 0.02 + uTime;
  let gradient = smoothstep(dissolve, dissolve + 0.1, uv.y);
  let emission = mix(0.25, 1.0, power) * abs(viewNormal.z);
  let texel = map(uv + vec2<f32>(phase, 0.0));
  return vec4<f32>(texel.rgb * emission, 1.0) * gradient;
}`;
    fixtures.TEST_ENERGY = JSON.stringify(
      compileSpatialShaderSource(energy, "scratch/energy.shader.wgsl"),
    );
  }
  if (
    selected("spatial-pick-model-fox") ||
    selected("spatial-pick-model-parts") ||
    selected("spatial-pick-model-multipart") ||
    selected("spatial-terrain-morph") ||
    selected("spatial-material-error") ||
    selected("spatial-lenses")
  ) {
    const pattern = `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return map(uv * 2.0);
}`;
    fixtures.TEST_PATTERN = JSON.stringify(
      compileSpatialShaderSource(pattern, "scratch/pattern.shader.wgsl"),
    );
  }
  if (
    !selected("spatial-lenses") &&
    !selected("spatial-material-error") &&
    !selected("particles-material") &&
    !selected("spatial-particles")
  )
    return fixtures;
  const project = await loadProject(join(import.meta.dir, "fixtures/encounter"));
  const compiled = compileProjectShaders(project, { cache: false })!;
  const module = join(temp, "shaders.gen.ts");
  await Bun.write(module, compiled.code);
  const { SHIELD_SHADER, ENERGY_SHADER, ENERGY_SPATIAL_SHADER } = await import(module);
  return {
    ...fixtures,
    TEST_SHIELD: JSON.stringify(SHIELD_SHADER),
    TEST_SHARED_PLANAR: JSON.stringify(ENERGY_SHADER),
    TEST_SHARED_SPATIAL: JSON.stringify(ENERGY_SPATIAL_SHADER),
  };
}
const fixture = encounter
  ? await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          const project = yield* host.project.open(join(import.meta.dir, "fixtures/encounter"));
          const build = yield* host.service(BuildServiceKey);
          const assets = yield* host.service(AssetsServiceKey);
          const web = yield* build.stage("web", join(temp, "web"), { release: true });
          if (web.problems.length) throw new Error(JSON.stringify(web.problems));
          const shaders = web.generatedModules?.get("shaders.gen");
          if (!shaders) throw new Error("Missing encounter shaders");
          yield* Effect.promise(() => Bun.write(join(temp, "encounter.ts"), shaders));
          const source = (name: string) => JSON.stringify(join(project.root, "src", name + ".ts"));
          yield* Effect.promise(() =>
            Bun.write(
              join(temp, "game.ts"),
              `
            export * as game from ${source("main")};
            export * as rules from ${source("rules")};
            export * as layers from ${source("layers")};
          `,
            ),
          );
          // Use the release compositions and the publisher's logical paths, including model siblings.
          const compiled = new Map<string, string>();
          for (const { asset, path } of web.files) {
            if (asset?.endsWith(".vfx.json"))
              compiled.set(
                asset,
                yield* Effect.promise(() => Bun.file(join(web.dir, path)).text()),
              );
          }
          const { published } = yield* Effect.promise(() =>
            assets.publish(project, "web", join(temp, "files/encounter"), {
              hashNames: true,
              graphics3D: true,
              scenes: web.scenes,
              compiled,
            }),
          );
          return {
            documents: web.scenes,
            published: {
              ...published,
              files: Object.fromEntries(
                Object.entries(published.files).map(([key, path]) => [
                  key,
                  "/files/encounter/" + path,
                ]),
              ),
            },
            release: {
              buildId: web.buildId,
              bytes: totalBytes(web.files),
              scripts: totalBytes(web.files.filter((file) => file.path.endsWith(".js"))),
              ...hostInfo(),
            },
          };
        }),
      ),
    )
  : undefined;
const paritySize = options["parity-size"].split("x").map(Number);
if (
  paritySize.length !== 2 ||
  paritySize.some((value) => !Number.isSafeInteger(value) || value <= 0)
)
  throw new Error("Expected --parity-size WIDTHxHEIGHT in physical pixels");
const built = await Bun.build({
  entrypoints: [join(import.meta.dir, "page.ts")],
  target: "browser",
  define: {
    TEST_PARTICLE_RECIPE: fixtureTexture
      ? JSON.stringify(JSON.parse(await Bun.stdin.text()))
      : "undefined",
    TEST_PARITY_SIZE: JSON.stringify(paritySize),
    TEST_FRAME_HOST: JSON.stringify(
      options.perf
        ? {
            ...hostInfo(),
            arch: process.arch,
            revision: Bun.spawnSync(["git", "rev-parse", "HEAD"]).stdout.toString().trim(),
            lockfileHash: new Bun.CryptoHasher("sha256")
              .update(await Bun.file(join(import.meta.dir, "../../../../bun.lock")).bytes())
              .digest("hex"),
          }
        : {},
    ),
    ...(await spatialFixtures()),
    TEST_ENCOUNTER: JSON.stringify(encounter),
    "import.meta.env.PLATFORM": JSON.stringify("web"),
    "process.env.NODE_ENV": JSON.stringify(release ? "production" : "development"),
  },
  plugins: [
    ...(release ? [pixiStaticCode()] : []),
    {
      name: "encounter",
      setup(builder) {
        builder.onResolve({ filter: /^fixture:encounter$/ }, () => ({
          path: join(temp, "game.ts"),
        }));
        builder.onResolve({ filter: /^@project\/shaders\.gen$/ }, () => ({
          path: join(temp, "encounter.ts"),
        }));
      },
    },
  ],
  ...(release ? { minify: true } : { sourcemap: "inline" as const }),
  // As in a release: the code of WebGPU runs after everything else.
  splitting: true,
  naming: { entry: "page.js", chunk: "[name]-[hash].js" },
});
if (!built.success) throw new AggregateError(built.logs, "[pixels] failed to bundle page.ts");
const scripts = new Map(built.outputs.map((output) => [basename(output.path), output]));
const published = await publishAtlas(join(temp, "project"), join(temp, "files"), false);
const atlasPlan = selected("work-atlas")
  ? await (await import("./atlasPlan")).atlasFixture(temp)
  : undefined;
const astc = await publishAtlas(join(temp, "astc-project"), join(temp, "files/astc"), true);
const probeChecks = selected("spatial-lighting-probes");
if (
  lighting ||
  probeChecks ||
  selected("spatial-lighting-views") ||
  selected("spatial-lighting-room") ||
  selected("spatial-batching-static")
) {
  const { bakePanel, bakeWall, signedProbe } = await import("./lightingBake");
  await Bun.write(join(temp, "files/red.probes"), bakePanel(0xff2010, true));
  if (probeChecks) {
    await Bun.write(join(temp, "files/signed.probes"), signedProbe());
    await Bun.write(join(temp, "files/wall.probes"), bakeWall());
    await Bun.write(join(temp, "files/open.probes"), bakePanel(0xff2010, false));
    await Bun.write(join(temp, "files/blue.probes"), bakePanel(0x1020ff, true));
  }
}
using server = Bun.serve({
  port: 0,
  hostname: "localhost",
  maxRequestBodySize: 2 ** 30,
  routes: {
    "/": new Response(`<!doctype html><body><script type="module" src="/page.js"></script>`, {
      headers: {
        "content-type": "text/html",
        ...(options.perf && {
          "Cross-Origin-Opener-Policy": "same-origin",
          "Cross-Origin-Embedder-Policy": "require-corp",
        }),
      },
    }),
    "/:script": ({ params }) => {
      const script = scripts.get(params.script);
      const type = params.script.endsWith(".wasm") ? "application/wasm" : "text/javascript";
      return script
        ? new Response(script, { headers: { "content-type": type } })
        : new Response("", { status: 404 });
    },
    "/published.json": Response.json(published),
    "/atlas-plan.json": Response.json(atlasPlan ?? null),
    "/fox-pose.json": () => new Response(Bun.file(join(temp, "fox-pose.json"))),
    "/fox.vat": () => new Response(Bun.file(join(temp, "fox.vat"))),
    "/gate.vat": () => new Response(Bun.file(join(temp, "gate.vat"))),
    "/encounter.json": Response.json(fixture ?? null),
    "/astc.json": Response.json({
      ...astc,
      files: Object.fromEntries(
        Object.entries(astc.files).map(([key, path]) => [key, `astc/${path}`]),
      ),
    }),
    "/files/swap.shader.json": Response.json(SWAP_SHADER),
    "/files/*": (req) => new Response(Bun.file(join(temp, new URL(req.url).pathname))),
    "/running": {
      POST: async (req) => {
        watch(await req.text());
        return new Response();
      },
    },
    "/report": {
      POST: async (req) => {
        resolve((await req.json()) as Report);
        return new Response();
      },
    },
  },
});

await using view = await openWebView({
  width: encounter ? 1280 : 1000,
  height: 800,
  chrome: options.chrome,
});
const url = new URL(server.url);
url.searchParams.set("only", positionals[0] ?? "");
if (options.perf) url.searchParams.set("perf", "");
if (options.webgpu) url.searchParams.set("webgpu", "");
if (options.compare) url.searchParams.set("compare", "");
watch("the page itself");
const result = await Promise.race([view.navigate(url.href).then(() => report), stuck]).finally(() =>
  clearTimeout(timer),
);
for (const { ok, name, detail } of result.checks) {
  print(ok ? `ok    ${name}` : `FAIL  ${name}\n      ${detail}`);
}
for (const error of result.errors) print(`FAIL  ${error}`);
const reportName = encounter
  ? "encounter"
  : positionals[0] === "spatial-streaming"
    ? "streaming"
    : lighting ||
        positionals[0]?.includes("lighting") ||
        positionals[0]?.startsWith("spatial-shadows")
      ? "lighting"
      : undefined;
if (result.perf && (!reportName || options.out === undefined))
  print(JSON.stringify(result.perf, undefined, 1));
if (options.out !== undefined) {
  if (result.parity)
    await Bun.write(join(options.out, "parity.json"), JSON.stringify(result.parity, null, 2));
  if (reportName) {
    const { checks, errors, perf } = result;
    const path = join(options.out, reportName + ".json");
    const host = encounter ? undefined : hostInfo();
    await Bun.write(path, JSON.stringify({ host, checks, errors, perf }, null, 2));
    print(`${reportName} report written to ${path}`);
  }
  for (const [name, png] of Object.entries(result.shots)) {
    await Bun.write(join(options.out, `${name}.png`), await (await fetch(png)).bytes());
  }
}
const bad = result.checks.filter((c) => !c.ok).length + result.errors.length;
print(`${result.checks.length} checks, ${bad} failures`);
process.exitCode = bad > 0 || result.checks.length === 0 ? 1 : 0;
