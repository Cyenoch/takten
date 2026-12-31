// Run with TAKTEN_NATIVE_LIB set to the matching native host and a writable output directory.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { Assets, assetsPlugin } from "@takten/assets";
import { Camera3D, cameraPlugin } from "@takten/camera";
import { buildApp, createApp } from "@takten/core";
import {
  Cutaway3D,
  Environment3D,
  graphics3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Outline3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { nativePlatform, TAKTEN_NATIVE_ABI_VERSION } from "@takten/platform/native";
import { ColorAdjust, Render, surfaceHandle, targetTexture, view3D } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform3D,
  ChildOf,
  propagatePresentation3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";
import { nativePrimitives } from "../../../../tools/build/src/nativeModel";
import { NativeRender, nativeRender } from "../index";
import { modelPacket } from "./modelPacket";
import { masked } from "./spatialShaders";

const output = Bun.argv[2];
if (!output) throw new Error("Usage: bun spatialOutlines.bench.ts <output-directory>");
await mkdir(output, { recursive: true });
const assetRoot = await mkdtemp(join(output, "assets-"));

function near(actual: number, expected: number, label: string) {
  assert(Math.abs(actual - expected) <= 2, label + ": expected " + expected + ", got " + actual);
}

const verify = Effect.gen(function* () {
  const start = performance.now();
  const app = yield* buildApp(
    createApp({ maxEntities: 32, presentationEntities: 64 })
      .layer(
        nativePlatform({
          assetRoot,
          storageDir: assetRoot,
          title: "Spatial outlines",
          width: 640,
          height: 360,
          presentMode: "immediate",
        }),
      )
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage: "presentation" }))
      .use(
        nativeRender({
          aa: (view) => (view.seat === 2 ? "auto" : "off"),
          surfacePrograms: [{ shader: masked, modes: ["opaque"] }],
        }),
      ),
  );
  const render = app.get(Render);
  assert(render instanceof NativeRender && render.host);
  const host = render.host;
  const spatial = render.spatial;
  assert(spatial.kind === "rendered");
  const { pixelWidth: width, pixelHeight: height } = host.windowInfo();
  render.resize(width, height, 1);
  render.setQuality("high");
  const world = app.presentation;
  const create = (x: number, y: number, z: number, scaleX = 1, scaleY = 1, scaleZ = 1) => {
    const entity = world.spawn();
    addTransform3D(world, entity, { x, y, z, scaleX, scaleY, scaleZ });
    return entity;
  };
  const plane = (x: number, z: number, size: number, color: number) => {
    const id = create(x, 0, z, size, 2);
    world.add(id, Primitive3D, { kind: "plane" });
    world.add(id, Surface3D, { kind: "basic", color });
    return id;
  };
  const camera = create(0, 0, 10);
  world.add(camera, Camera3D);
  world.add(camera, Environment3D, { shadows: false, toneMapping: "linear" });
  world.add(create(0, 0, 0), Light3D, { kind: "ambient", intensity: 1.5 });
  const view = view3D({
    camera,
    cameraWorld: world,
    viewport: { x: 0, y: 0, width, height },
    layerMask: 1,
    clearColor: 0,
    pose: { ...affine3D.identity(), m23: 10 },
    projection: { kind: "orthographic", height: 8, near: 0.1, far: 30 },
  });
  render.setViews([view]);
  const empty = world.snapshot();
  const actor = plane(0, 0, 2, 0x00ff00);
  yield* render.prepare("startup");
  const startupMs = performance.now() - start;
  const draw = () => {
    propagatePresentation3D(world);
    render.frame(1, 1 / 60);
    if (render.lastFramePresents !== 1)
      throw new Error(host.lastError() || "Spatial outline camera did not present");
  };
  const inspect = () => {
    render.requestFrameDiagnostic();
    draw();
    const frame = render.consumeFrameDiagnostic();
    assert(frame?.spatial);
    return frame.spatial;
  };
  const read = () => {
    const data = new Uint8Array(width * height * 4);
    const size = new Uint32Array(2);
    assert.equal(host.bindings.readbackRgba(host.ptr, data, size), 0, host.lastError());
    assert.deepEqual([...size], [width, height]);
    return data;
  };
  const capture = Effect.fnUntraced(function* (name: string) {
    const png = yield* render.screenshot();
    yield* Effect.promise(() =>
      Bun.write(join(output, name + ".png"), Uint8Array.fromBase64(png.split(",")[1]!)),
    );
  });
  // Wall time includes submission and host waits. Readbacks and diagnostics are separate.
  const measure = () => {
    const sample = () => {
      const before = performance.now();
      draw();
      return performance.now() - before;
    };
    const firstMs = sample();
    for (let i = 0; i < 6; i++) draw();
    const ms = Array.from({ length: 60 }, sample).sort((a, b) => a - b);
    return { firstMs, p50Ms: ms[29], p95Ms: ms[56], targetBytes: inspect().targetBytes };
  };
  const cx = Math.floor(width / 2);
  const cy = Math.floor(height / 2);
  const pixel = (image: Uint8Array, x: number, y = cy, channel = 0) =>
    image[(y * width + x) * 4 + channel]!;
  // Find the submitted green surface's edge without assuming any projection rounding.
  const checkWidth = (image: Uint8Array, pixels: number, center = cx) => {
    let edge = center;
    while (pixel(image, edge, cy, 1) > 128) edge++;
    assert(edge > center && edge < width - pixels, "Expected a bounded green surface");
    near(pixel(image, edge - 1), 0, "interior");
    for (let i = 0; i < Math.floor(pixels); i++) near(pixel(image, edge + i), 255, "stroke");
    if (!Number.isInteger(pixels))
      near(pixel(image, edge + Math.floor(pixels)), 188, "half coverage");
    near(pixel(image, edge + Math.ceil(pixels)), 0, "outside");
    return edge;
  };

  const idle = measure();
  const original = read();
  const style = { color: 0xff0000, widthPixels: 2 };
  world.add(actor, Outline3D, style);
  const selected = measure();
  const reference = read();
  const edge = checkWidth(reference, 2);
  const bottom = cy + edge - cx;
  near(pixel(reference, edge, bottom), 255, "corner");
  near(pixel(reference, edge + 1, bottom), 226, "rounded falloff");
  near(pixel(reference, edge + 2, bottom), 0, "outside corner");
  assert.equal(selected.targetBytes - idle.targetBytes, width * height * 12);
  for (const widthPixels of [0.5, 1, 2.5, 8, 12, 127]) {
    world.setField(actor, Outline3D, "widthPixels", widthPixels);
    assert.equal(
      inspect().targetBytes - idle.targetBytes,
      width * height * (widthPixels <= 1 ? 8 : 12),
    );
    checkWidth(read(), widthPixels);
  }
  // Logical pixels shrink, but the destination raster and the line stay identical.
  world.setField(actor, Outline3D, "widthPixels", 2);
  render.resize(width / 2, height / 2, 2);
  render.setViews([
    view3D({ ...view, viewport: { x: 0, y: 0, width: width / 2, height: height / 2 } }),
  ]);
  draw();
  assert.equal(Buffer.compare(read(), reference), 0, "DPR changed physical width");
  render.resize(width, height, 1);
  for (const projection of [
    { kind: "orthographic", height: 4 },
    { kind: "perspective", fovY: 0.6 },
    { kind: "perspective", fovY: 1.2 },
  ] as const) {
    render.setViews([view3D({ ...view, projection: { ...projection, near: 0.1, far: 30 } })]);
    draw();
    checkWidth(read(), 2);
  }
  render.setViews([view]);
  const snapshot = world.snapshot();
  const blocker = plane(0, 0.001, 2, 0);
  draw();
  near(pixel(read(), edge), 0, "1 mm source occlusion");
  world.set(actor, Outline3D, { opacity: 0.5, occludedOpacity: 0.25 });
  draw();
  near(pixel(read(), edge), 137, "absolute hidden opacity");
  world.set(blocker, Transform3D, { x: 2 });
  draw();
  const partial = read();
  near(pixel(partial, edge), 137, "1 mm destination occlusion");
  near(pixel(partial, width - edge - 1), 188, "visible opacity");
  world.set(blocker, Transform3D, { z: -1 });
  draw();
  near(pixel(read(), edge), 188, "background depth");
  world.restore(snapshot);
  draw();
  assert.equal(Buffer.compare(read(), reference), 0, "Restoring selection changed the frame");
  world.add(camera, ColorAdjust, { saturation: 0 });
  draw();
  const gray = read();
  for (const channel of [0, 1, 2]) near(pixel(gray, edge, cy, channel), 127, "display grade");
  world.remove(camera, ColorAdjust);
  render.setViews([view3D({ ...view, seat: 2 })]);
  for (const tier of ["high", "low"] as const) {
    render.setQuality(tier);
    const report = inspect();
    assert.equal(report.views[0]!.quality!.aa, tier === "high" ? "smaa" : "fxaa");
    const smoothed = read();
    assert(pixel(smoothed, edge) > 128, "AA lost the line");
    near(pixel(smoothed, edge + 4), 0, "AA exceeded the outline");
  }
  render.setQuality("high");
  render.setViews([view]);
  assert.equal(inspect().targetBytes, selected.targetBytes, "Retained AA scratch");

  const focus = { world: "presentation" as const, entity: camera, seat: 0 };
  world.add(actor, Cutaway3D, { mode: "clip", feather: 0 });
  spatial.setCutaway(focus, {
    groups: 1,
    at: { x: 0, y: 0, z: -1 },
    radiusPixels: 24,
    fadeSeconds: 0,
  });
  draw();
  const clipped = read();
  near(pixel(clipped, cx + 22), 255, "cutaway boundary");
  near(pixel(clipped, cx + 21), 0, "cutaway interior");
  near(pixel(clipped, cx + 24, cy, 1), 255, "retained surface");
  spatial.setCutaway(focus);
  world.remove(actor, Cutaway3D);

  const other = plane(2 + 8 / height, 0, 2, 0x00ff00);
  world.add(other, Outline3D, { ...style, color: 0x0000ff, priority: 1 });
  draw();
  near(pixel(read(), edge, cy, 2), 255, "higher priority at equal distance");
  world.setField(other, Outline3D, "priority", -1);
  draw();
  near(pixel(read(), edge), 255, "priority change");
  world.setField(other, Outline3D, "priority", 0);
  draw();
  near(pixel(read(), edge), 255, "lower owner ID");
  world.setField(other, Transform3D, "x", 2);
  draw();
  near(pixel(read(), edge), 0, "internal seam");
  world.setField(other, Transform3D, "x", 0);
  world.setField(other, Outline3D, "priority", 1);
  draw();
  near(pixel(read(), edge, cy, 2), 255, "coplanar conflict");
  world.restore(snapshot);

  const half = Math.floor(width / 2);
  const left = view3D({ ...view, viewport: { x: 0, y: 0, width: half, height } });
  const right = view3D({
    ...view,
    seat: 1,
    layerMask: 2,
    viewport: { x: half, y: 0, width: width - half, height },
  });
  const sibling = plane(0, 0, 2, 0x00ff00);
  world.setField(sibling, Primitive3D, "layer", 1);
  render.setViews([left, right]);
  const split = measure();
  const both = read();
  checkWidth(both, 2, Math.floor(half / 2));
  checkWidth(both, 0, half + Math.floor((width - half) / 2));
  world.setField(actor, Transform3D, "x", ((half / 2 - 2) * 8) / height - 1);
  world.setField(actor, Outline3D, "widthPixels", 12);
  draw();
  const boundary = read();
  near(pixel(boundary, half - 1), 255, "last pixel of selected view");
  near(pixel(boundary, half), 0, "first pixel of adjacent view");
  world.setField(actor, Transform3D, "x", 0);
  world.setField(actor, Outline3D, "widthPixels", 2);
  render.setViews([right, left]);
  draw();
  assert.equal(Buffer.compare(read(), both), 0, "Reordering views changed the picture");
  world.add(sibling, Outline3D, { ...style, color: 0x0000ff });
  draw();
  const two = read();
  near(pixel(two, Math.floor(half / 2) + edge - cx), 255, "left view");
  near(pixel(two, half + Math.floor((width - half) / 2) + edge - cx, cy, 2), 255, "right view");
  yield* capture("split");
  world.remove(sibling, Outline3D);
  world.remove(actor, Outline3D);
  const splitIdle = measure();
  assert.equal(split.targetBytes - splitIdle.targetBytes, half * height * 12);
  render.setViews([view]);
  const removed = measure();
  assert.equal(removed.targetBytes, idle.targetBytes);
  assert.equal(Buffer.compare(read(), original), 0, "Selection removal changed the picture");

  const assets = app.get(Assets);
  const texture = targetTexture(assets, "monitor");
  yield* assets.whenLoaded([texture]);
  world.add(actor, Outline3D, style);
  world.set(sibling, Transform3D, { scaleX: (8 * width) / height, scaleY: 8 });
  world.set(sibling, Surface3D, { texture, color: 0xffffff, alphaMode: "blend" });
  const monitor = view3D({ ...view, seat: 1, layerMask: 2 });
  render.setViews([monitor], [{ view, texture, everyFrames: 2, clearAlpha: 0 }]);
  const refreshed = inspect();
  const published = read();
  checkWidth(published, 2);
  world.remove(actor, Outline3D);
  const held = inspect();
  assert.equal(held.views.find((v) => v.target === texture)?.refreshed, false);
  assert.equal(Buffer.compare(published, read()), 0, "Holding the camera lost the published line");
  assert.equal(refreshed.targetBytes - held.targetBytes, width * height * 12);
  draw();
  checkWidth(read(), 0);
  world.add(actor, Outline3D, { ...style, opacity: 0.5 });
  const portrait = { view, texture, everyFrames: 1, clearAlpha: 0 };
  for (const clearColor of [0, 0xffffff]) {
    render.setViews([view3D({ ...monitor, clearColor })], [portrait]);
    draw();
    const composited = read();
    near(pixel(composited, edge), clearColor ? 255 : 188, "transparent line");
    near(pixel(composited, edge, cy, 1), clearColor ? 188 : 0, "transparent background");
  }

  world.restore(snapshot);
  render.setViews([view]);
  world.set(actor, Surface3D, { shader: surfaceHandle(masked), alphaMode: "mask" });
  const writer = spatial.bindUniforms({ world: "presentation", entity: actor }, masked);
  writer.commit({ uniforms: { threshold: 0.5 } });
  draw();
  const cut = read();
  const rows = [cy - Math.floor(height / 16), cy + Math.floor(height / 16)];
  for (const y of rows) near(pixel(cut, edge, y), pixel(cut, cx, y, 1) > 128 ? 255 : 0, "cutout");
  assert.notEqual(pixel(cut, edge, rows[0]), pixel(cut, edge, rows[1]));
  yield* capture("cutout");
  writer.release();

  world.restore(empty);
  const source = assets.byPath("model3d", "fox.glb");
  yield* assets.whenLoaded([source]);
  const parent = create(0, 0, 0);
  world.add(parent, Outline3D, { ...style, scope: "subtree" });
  const fox = (x: number) => {
    const id = create(x, -0.65, 2, 0.015, 0.015, 0.015);
    world.set(id, Transform3D, { qy: Math.SQRT1_2, qw: Math.SQRT1_2 });
    world.add(id, Model3D, { source });
    world.add(id, ModelAnimation3D, { clip: "Walk", playing: false });
    return id;
  };
  const moving = fox(-2.5);
  world.relate(moving, ChildOf, parent);
  fox(2.5);
  const pose = inspect();
  const still = read();
  yield* capture("pose");
  world.remove(parent, Outline3D);
  draw();
  const bare = read();
  world.add(parent, Outline3D, { ...style, scope: "subtree" });
  world.setField(moving, ModelAnimation3D, "seconds", 0.3);
  assert.equal(
    inspect().geometryBytes,
    pose.geometryBytes,
    "Animation duplicated resident geometry",
  );
  const walking = read();
  yield* capture("walk");
  let changed = 0;
  const red = (data: Uint8Array, i: number) =>
    data[i]! > 250 && data[i + 1]! < 4 && data[i + 2]! < 4;
  for (let i = 0; i < still.length; i += 4) {
    const from = red(still, i);
    const to = red(walking, i);
    if ((from || to) && (i / 4) % width >= cx) assert.fail("Sibling acquired a line");
    if (from && (bare[i] || bare[i + 1] || bare[i + 2]))
      assert.fail("Outline entered the skinned surface");
    if (from !== to) changed++;
  }
  assert(changed > 100, "The line did not follow the sampled pose");
  world.setField(moving, ModelAnimation3D, "seconds", 0);
  draw();
  assert.equal(Buffer.compare(read(), still), 0, "Seeking changed the first pose");
  world.destroyImmediate(parent);
  assert.equal(inspect().targetBytes, idle.targetBytes, "Removed subtree retained its mask");

  const results = {
    abi: TAKTEN_NATIVE_ABI_VERSION,
    width,
    height,
    startupMs,
    idle,
    selected,
    split,
    splitIdle,
    removed,
    changed,
    geometryBytes: pose.geometryBytes,
  };
  yield* Effect.promise(() =>
    Bun.write(join(output, "outlines.json"), JSON.stringify(results, null, 2) + "\n"),
  );
  console.log(results);
});

try {
  const primitives = nativePrimitives();
  await Bun.write(join(assetRoot, primitives.name), primitives.content);
  await Bun.write(
    join(assetRoot, "fox.glb"),
    await modelPacket("fox.glb", "../../../../tools/media/tests/fixtures/Fox.glb"),
  );
  await Effect.runPromise(Effect.scoped(verify));
} finally {
  await rm(assetRoot, { recursive: true, force: true });
}
