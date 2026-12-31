// Run from the repository root with TAKTEN_NATIVE_LIB pointing to the matching host.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Assets, assetsPlugin } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import { Environment3D, graphics3D, Outline3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { nativePlatform, TAKTEN_NATIVE_ABI_VERSION } from "@takten/platform/native";
import {
  Bloom,
  ChromaticAberration,
  ColorAdjust,
  Crt,
  defineShader,
  DepthOfField,
  Pixelate,
  PostShader,
  Render,
  shaderHandle,
  targetTexture,
  Tonemap,
  view2D,
  view3D,
  Vignette,
  type SpatialAA,
} from "@takten/render";
import { Sprite, spritePlugin } from "@takten/sprite";
import {
  addTransform,
  addTransform3D,
  propagatePresentation3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";
import { nativePrimitives } from "../../../../tools/build/src/nativeModel";
import { encodePng } from "../../../../tools/media/src/models/evidence/image";
import { NativeRender, nativeRender } from "../index";

const output = Bun.argv[2];
if (!output) throw new Error("Usage: bun spatialCamera.bench.ts <output-directory> [--smoke]");
await mkdir(output, { recursive: true });
const assetRoot = await mkdtemp(join(output, "assets-"));
const smoke = Bun.argv.includes("--smoke");

// n=2, (r,g,b) -> (b,r,g). The saturated orange border catches sampling outside the atlas frame.
async function lutPage() {
  const page = new Uint8Array(6 * 4 * 4);
  for (let i = 0; i < page.length; i += 4) page.set([255, 128, 0, 255], i);
  for (let g = 0; g < 2; g++) {
    for (let b = 0; b < 2; b++) {
      for (let r = 0; r < 2; r++) {
        page.set([255 * b, 255 * r, 255 * g, 255], 4 * ((g + 1) * 6 + 1 + r + 2 * b));
      }
    }
  }
  return encodePng(page, 6, 4);
}

const verify = Effect.gen(function* () {
  const start = performance.now();
  let mode: SpatialAA = "auto";
  const app = yield* buildApp(
    createApp({ maxEntities: 32, presentationEntities: 64 })
      .layer(
        nativePlatform({
          assetRoot,
          storageDir: assetRoot,
          title: "Spatial camera",
          width: 400,
          height: 240,
          presentMode: "immediate",
        }),
      )
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage: "presentation" }))
      .use(nativeRender({ aa: (view) => (view.seat === 2 ? "off" : mode) })),
  );
  const render = app.get(Render);
  assert(render instanceof NativeRender && render.host);
  const host = render.host;
  const { pixelWidth: width, pixelHeight: height } = host.windowInfo();
  render.resize(width, height, 1);
  render.setQuality("high");
  const world = app.presentation;
  const camera = world.spawn();
  addTransform3D(world, camera);
  world.add(camera, Camera3D);
  world.add(camera, Environment3D, { shadows: false, toneMapping: "linear" });
  const viewport = { x: 0, y: 0, width, height };
  const view = view3D({
    camera,
    cameraWorld: world,
    viewport,
    layerMask: 1,
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "perspective", fovY: Math.PI / 2, near: 0.1, far: 50 },
  });
  const plane = (x: number, z: number, scale: number, color: number) => {
    const id = world.spawn();
    addTransform3D(world, id, { x, z, scaleX: scale, scaleY: scale });
    world.add(id, Primitive3D, { kind: "plane" });
    world.add(id, Surface3D, { kind: "basic", color });
    return id;
  };
  const assets = app.get(Assets);
  const lut = assets.byPath("texture", "grade.png#xywh=1,1,4,2");
  const monitor = targetTexture(assets, "post");
  const shader = shaderHandle(
    assets,
    defineShader({
      name: "linearHalf",
      uniforms: {},
      fragment: "vec4 effect(vec2 uv) { vec4 c = source(uv); return vec4(c.rgb * 0.5, c.a); }",
    }),
  );
  yield* assets.whenLoaded([lut, monitor, shader]);
  const reset = world.snapshot();
  const square = plane(0, -2, 2, 0xffffff);
  world.set(square, Transform3D, { qz: Math.sin(0.175), qw: Math.cos(0.175) });
  world.add(square, Outline3D, { widthPixels: 2, color: 0x30ff30 });
  world.add(camera, DepthOfField, { focusDistance: 2, aperture: 0.5 });
  world.add(camera, Bloom, { threshold: 0.8, spread: 0.4, intensity: 0.35 });
  world.add(camera, ColorAdjust, { tonemap: Tonemap.AgX, lut, order: 4 });
  world.add(camera, Pixelate, { size: 2, order: 1 });
  world.add(camera, ChromaticAberration, { offset: 1, order: 2 });
  world.add(camera, Crt, { curvature: 0.02, order: 3 });
  world.add(camera, PostShader, { shader, order: 5 });
  world.add(camera, Vignette, { strength: 0.8, order: 6 });
  render.setViews([view]);
  yield* render.prepare("startup");
  const ready = performance.now();
  const draw = () => {
    propagatePresentation3D(world);
    render.frame(1, 1 / 60);
    if (render.lastFramePresents !== 1)
      throw new Error(host.lastError() || "camera did not present");
  };
  function inspect() {
    const request = render.requestFrameDiagnostic();
    draw();
    const frame = request.consume();
    assert(frame?.spatial && frame.resources?.views);
    return { ...frame.spatial, costs: frame.resources.views, stats: frame.stats };
  }
  function read() {
    const bytes = new Uint8Array(width * height * 4);
    const size = new Uint32Array(2);
    assert.equal(host.bindings.readbackRgba(host.ptr, bytes, size), 0, host.lastError());
    assert.deepEqual([...size], [width, height]);
    return bytes;
  }
  const save = (name: string, bytes: Uint8Array) =>
    Effect.promise(async () => {
      await Bun.write(join(output, name + ".png"), await encodePng(bytes, width, height));
    });
  function rgb(buffer: Uint8Array, x = width / 2, y = height / 2) {
    const p = 4 * (Math.floor(y) * width + Math.floor(x));
    return Array.from(buffer.subarray(p, p + 3));
  }
  function match(actual: number[], expected: number[], label: string, tolerance = 2) {
    assert(
      actual.length === 3 &&
        actual.every((value, i) => Math.abs(value - expected[i]!) <= tolerance),
      label + ": " + actual.join(",") + " expected " + expected.join(","),
    );
  }
  const first = inspect();
  const firstFrameMs = performance.now() - ready;
  const combined = read();
  yield* save("combined", combined);
  assert.equal(first.views[0]?.quality?.aa, "smaa");
  assert.equal(first.views[0]?.quality?.effects.length, 9);
  assert.equal(first.targetBytes, first.costs[0]!.intermediateBytes);
  const tableBytes = 160 * 80 * 2 + 64 * 16;
  const lutBytes = (6 * 4 + 3 * 2 + 1) * 4;
  assert.equal(first.textureBytes, tableBytes + lutBytes);
  assert.equal(first.stats.textureBytes, first.textureBytes);
  const targets = new Float64Array(3);
  assert.equal(host.bindings.spatialTargetBytes?.(host.ptr, targets), 0);
  assert.equal(targets[0]! + targets[1]! + targets[2]!, first.targetBytes);
  assert(rgb(combined).every((c) => c > 60));
  const warm = [];
  for (let i = 0; i < (smoke ? 4 : 72); i++) {
    const before = performance.now();
    draw();
    warm.push(performance.now() - before);
  }
  assert.equal(Buffer.compare(combined, read()), 0, "stationary camera changed between frames");
  warm.sort((a, b) => a - b);
  const timing = {
    startupMs: ready - start,
    firstFrameMs,
    frames: warm.length,
    p50: warm[Math.floor(warm.length * 0.5)],
    p95: warm[Math.floor(warm.length * 0.95)],
  };
  console.log("camera chain", {
    width,
    height,
    timing,
    cost: first.costs[0],
    quality: first.views[0]?.quality,
  });
  render.setQuality("low");
  const low = inspect();
  assert.equal(low.views[0]?.quality?.aa, "fxaa");
  assert(
    low.views[0]?.quality?.effects.some(
      (e) => e.kind === "dof" && e.status === "skipped" && e.reason === "tier",
    ),
  );
  assert(low.targetBytes < first.targetBytes);
  yield* save("low", read());
  render.setQuality("high");
  if (smoke) return;
  world.restore(reset);
  mode = "off";
  const moving = plane(0, -2, 2, 0xffffff);
  world.set(moving, Transform3D, { qz: Math.sin(0.175), qw: Math.cos(0.175) });
  const emptyCost = inspect();
  const pixels = width * height;
  assert.equal(emptyCost.targetBytes, 13 * pixels);
  assert.equal(emptyCost.costs[0]?.passes, 2);
  const motion: Record<string, { intermediate: number; variation: number; targetBytes: number }> =
    {};
  for (const aa of ["off", "fxaa", "smaa"] as const) {
    mode = aa;
    let prior: Uint8Array | undefined;
    let frames = 0;
    let intermediate = 0;
    let variation = 0;
    let targetBytes = 0;
    for (let step = 0; step <= 8; step++) {
      const dx = (step * 0.25 * 4) / height;
      world.setField(moving, Transform3D, "x", dx);
      const diagnostics = inspect();
      targetBytes = diagnostics.targetBytes;
      assert.equal(diagnostics.views[0]?.quality?.aa, aa);
      assert.equal(targetBytes, pixels * (aa === "off" ? 13 : aa === "fxaa" ? 21 : 27));
      const bytes = read();
      if (!step) yield* save(aa, bytes);
      if (step === 3) yield* save(aa + "-moving", bytes);
      for (let i = 0; i < bytes.length; i += 4) {
        const c = bytes[i]!;
        if (c > 2 && c < 253) intermediate++;
        if (prior) variation += (c - prior[i]!) ** 2;
      }
      prior = bytes;
      frames++;
    }
    motion[aa] = {
      intermediate: intermediate / frames,
      variation: variation / (frames - 1),
      targetBytes,
    };
    const final = prior!;
    world.setField(moving, Transform3D, "x", 12);
    draw();
    match(rgb(read()), [0, 0, 0], "cut");
    world.setField(moving, Transform3D, "x", 8 / height);
    draw();
    assert.equal(Buffer.compare(read(), final), 0, aa + " retained history after a cut");
  }
  for (const aa of ["fxaa", "smaa"]) {
    assert(
      motion[aa]!.intermediate > motion.off!.intermediate,
      aa + " did not filter geometry edges",
    );
    assert(motion[aa]!.variation < motion.off!.variation, aa + " increased moving edge shimmer");
  }
  console.log("moving edges", motion);

  world.restore(reset);
  mode = "off";
  const painted = view3D({ ...view, clearColor: 0x4080bf });
  render.setViews([painted]);
  const initial = inspect();
  match(rgb(read()), [64, 128, 191], "sRGB round trip");
  world.add(camera, ColorAdjust, { lut });
  const graded = inspect();
  assert.equal(initial.targetBytes, graded.targetBytes);
  assert.equal(initial.costs[0]?.passes, graded.costs[0]?.passes);
  assert.deepEqual(graded.views[0]?.quality?.effects, [{ kind: "lut", status: "applied" }]);
  match(rgb(read()), [191, 64, 128], "trilinear atlas LUT");
  for (const [input, expected] of [
    [0xff0000, [0, 255, 0]],
    [0x00ff00, [0, 0, 255]],
    [0x0000ff, [255, 0, 0]],
  ] as const) {
    render.setViews([view3D({ ...view, clearColor: input })]);
    draw();
    match(rgb(read()), [...expected], "LUT endpoint");
  }
  render.setViews([painted]);
  world.add(camera, Vignette, { color: 0xff0000, radius: 0.05, strength: 1 });
  draw();
  const after = read();
  match(rgb(after), [191, 64, 128], "LUT center");
  match(rgb(after, 0, 0), [255, 0, 0], "vignette after LUT");
  yield* save("lut-then-vignette", after);
  world.setField(camera, Vignette, "order", 0);
  draw();
  const beforeGrade = read();
  match(rgb(beforeGrade, 0, 0), [0, 255, 0], "vignette before LUT");
  yield* save("vignette-then-lut", beforeGrade);
  world.remove(camera, Vignette);
  world.set(camera, ColorAdjust, { lut: 0, exposure: 1 });
  world.setField(camera, Environment3D, "exposure", 0.5);
  draw();
  match(rgb(read()), [64, 128, 191], "combined exposure");
  world.add(camera, PostShader, { shader });
  const custom = inspect();
  match(rgb(read()), [44, 92, 140], "linear shader before transfer");
  assert.equal(custom.costs[0]?.passes, 4);
  assert.equal(custom.targetBytes - initial.targetBytes, 16 * pixels);

  world.restore(reset);
  render.setViews([view]);
  const hot = plane(0, -2, 0.4, 0);
  world.set(hot, Surface3D, { emissive: 0xff3800, emissiveIntensity: 12 });
  const highlights: Record<string, number[]> = {};
  for (const [toneMapping, expected] of [
    ["neutral", [254, 209, 206]],
    ["agx", [255, 218, 196]],
    ["aces", [255, 233, 180]],
    ["linear", [255, 183, 0]],
  ] as const) {
    world.setField(camera, Environment3D, "toneMapping", toneMapping);
    draw();
    const output = rgb(read());
    highlights[toneMapping] = output;
    match(output, [...expected], toneMapping + " HDR highlight");
  }
  world.set(hot, Surface3D, { emissive: 0xffffff, emissiveIntensity: 4 });
  world.setField(camera, Environment3D, "exposure", 0.125);
  world.add(camera, Bloom, { threshold: 5, knee: 0.01, spread: 0.5, intensity: 0.8 });
  draw();
  const x = width / 2 + height * 0.05 + 3;
  match(rgb(read(), x), [0, 0, 0], "below Bloom threshold");
  world.setField(camera, Bloom, "threshold", 2);
  const bloom = inspect();
  const glow = read();
  assert(
    rgb(glow, x).every((c) => c > 8),
    "Bloom lost high radiance before exposure",
  );
  yield* save("bloom", glow);
  render.setQuality("low");
  assert(inspect().targetBytes < bloom.targetBytes);
  render.setQuality("high");

  world.restore(reset);
  // Two equal-size panels at different depths, separated by clear background.
  plane(-0.65, -2, 0.8, 0xff0000);
  plane(2.6, -8, 3.2, 0x00ff00);
  const sharp = inspect();
  const inFocus = read();
  world.add(camera, DepthOfField, { focusDistance: 2, aperture: 0.05, maxBlurRadius: 8 });
  const lens = inspect();
  assert.equal(lens.targetBytes - sharp.targetBytes, 8 * pixels);
  const focused = read();
  const leftEdge = Math.floor(width / 2 - 0.0625 * height);
  const rightEdge = Math.ceil(width / 2 + 0.0625 * height);
  let farChange = 0;
  for (let dx = -8; dx <= 8; dx++) {
    match(rgb(focused, leftEdge + dx), rgb(inFocus, leftEdge + dx), "sharp foreground");
    farChange += Math.abs(rgb(focused, rightEdge + dx)[1]! - rgb(inFocus, rightEdge + dx)[1]!);
  }
  assert(farChange > 100, "unfocused panel stayed sharp");
  yield* save("focus-near", focused);
  world.setField(camera, DepthOfField, "focusDistance", 8);
  draw();
  const reversed = read();
  assert(rgb(reversed, leftEdge + 1)[0]! > 8, "near disc did not cover background");
  yield* save("focus-far", reversed);
  world.restore(reset);
  mode = "smaa";
  const other = world.spawn();
  addTransform3D(world, other);
  world.add(other, Camera3D);
  const half = Math.floor(width / 2);
  const left = view3D({ ...painted, viewport: { ...viewport, width: half } });
  const right = view3D({
    ...view,
    camera: other,
    seat: 2,
    clearColor: 0x804020,
    viewport: { ...viewport, x: half, width: width - half },
  });
  world.add(camera, ColorAdjust, { lut });
  render.setViews([left, right]);
  const split = inspect();
  assert.deepEqual(
    split.views.map((v) => v.quality?.aa),
    ["smaa", "off"],
  );
  const both = read();
  match(rgb(both, half / 2), [191, 64, 128], "left camera");
  match(rgb(both, width - half / 2), [128, 64, 32], "right camera");
  render.setViews([right, left]);
  draw();
  assert.equal(Buffer.compare(read(), both), 0, "camera order changed a disjoint viewport");
  yield* save("split", both);

  // Simulate a capped high-density window even on a 1x monitor.
  render.setViews([left, right]);
  const cappedRatio = 0.751;
  render.setMaxPixelRatio(cappedRatio);
  const scaled = inspect();
  const cw = Math.round(width * cappedRatio);
  const ch = Math.round(height * cappedRatio);
  const canvas = new Uint8Array(cw * ch * 4);
  const canvasSize = new Uint32Array(2);
  assert.equal(host.bindings.readbackRgba(host.ptr, canvas, canvasSize), 0, host.lastError());
  assert.deepEqual([...canvasSize], [cw, ch]);
  match(Array.from(canvas.subarray(0, 3)), [191, 64, 128], "scaled left camera");
  match(Array.from(canvas.subarray(-4, -1)), [128, 64, 32], "scaled right camera");
  assert.equal(scaled.stats.passes, split.stats.passes + 1);
  const storage = new Float64Array(5);
  assert.equal(host.bindings.spatialTargetBytes?.(host.ptr, storage), 0);
  assert.equal(storage[4], cw * ch * 4);
  render.setMaxPixelRatio(1);
  const restored = inspect();
  assert.equal(restored.targetBytes, split.targetBytes);
  assert.equal(Buffer.compare(both, read()), 0, "restored split viewport");

  const hud = app.world.spawn();
  addTransform(app.world, hud);
  app.world.add(hud, Sprite, { texture: monitor });
  const base = (clearColor: number) =>
    view2D({ viewport, x: 0, y: 0, rotation: 0, zoom: 1, clearColor });
  for (const alpha of [0, 0.25, 1]) {
    const image = {
      view: painted,
      texture: monitor,
      clearAlpha: alpha,
      everyFrames: 1,
      samples: 2,
    };
    render.setViews([base(0)], [image]);
    const live = inspect();
    assert.equal(live.costs[0]?.samples, 1);
    assert.deepEqual(live.costs[0]?.reasons, ["samplesReduced"]);
    const black = read();
    match(
      rgb(black),
      [191, 64, 128].map((c) => c * alpha),
      "premultiplied camera over black",
    );
    render.setViews([base(0xffffff)], [{ ...image, everyFrames: 0 }]);
    const held = inspect();
    const white = read();
    match(
      rgb(white),
      [191, 64, 128].map((c) => c * alpha + 255 * (1 - alpha)),
      "held camera over white",
    );
    assert.equal(held.views[0]?.refreshed, false);
    assert.equal(held.views[0]?.quality, undefined);
    assert.equal(held.costs.length, 0);
    assert(live.targetBytes > 0);
    assert.equal(held.targetBytes, 0);
    if (alpha === 0.25) yield* save("fractional-coverage", white);
  }
  // The screen overlay samples a held image after this frame's spatial camera.
  // Screen positions start at the upper left. The world sprite was centered at (0, 0).
  app.world.set(hud, Sprite, { layer: 1, anchorX: 0, anchorY: 0 });
  world.setField(camera, ColorAdjust, "tint", 0);
  render.setViews([view], [{ view: painted, texture: monitor, clearAlpha: 1, everyFrames: 0 }]);
  draw();
  const overlay = read();
  match(rgb(overlay), [191, 64, 128], "overlay was graded twice");
  match(rgb(overlay, width - 1, height - 1), [191, 64, 128], "overlay extent");
  app.world.remove(hud, Sprite);
  const small = view3D({ ...view, viewport: { ...viewport, width: 137, height: 79 } });
  render.setViews([base(0)], [{ view: small, texture: monitor, clearAlpha: 1, everyFrames: 1 }]);
  assert.equal(inspect().targetBytes, 137 * 79 * 27);
  render.setViews([base(0)]);
  assert.equal(inspect().targetBytes, 0);
  world.restore(reset);
  mode = "off";
  render.setViews([painted]);
  assert.equal(inspect().targetBytes, initial.targetBytes);
  match(rgb(read()), [64, 128, 191], "restore");
  const results = {
    abi: TAKTEN_NATIVE_ABI_VERSION,
    width,
    height,
    timing,
    motion,
    highlights,
    farChange,
    first,
    low,
    initial,
    graded,
    custom,
    bloom,
    lens,
    split,
  };
  yield* Effect.promise(() =>
    Bun.write(join(output, "camera.json"), JSON.stringify(results, null, 2) + "\n"),
  );
});

try {
  const primitives = nativePrimitives();
  await Bun.write(join(assetRoot, primitives.name), primitives.content);
  await Bun.write(join(assetRoot, "grade.png"), await lutPage());
  await Effect.runPromise(Effect.scoped(verify));
  if (smoke) await Effect.runPromise(Effect.scoped(verify));
} finally {
  await rm(assetRoot, { recursive: true, force: true });
}
