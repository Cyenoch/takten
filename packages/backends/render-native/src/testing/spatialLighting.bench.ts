// Run from the repository root with TAKTEN_NATIVE_LIB set to the built native host.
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
  Interior3D,
  Light3D,
  LightProbeVolume3D,
  Model3D,
  ModelAnimation3D,
  Opening3D,
  Primitive3D,
  replaceLightProbeSource,
  Surface3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { nativePlatform, TAKTEN_NATIVE_ABI_VERSION } from "@takten/platform/native";
import {
  Render,
  surfaceHandle,
  targetTexture,
  view3D,
  type SpatialLightingRequest,
  type View3D,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import {
  addTransform3D,
  ChildOf,
  propagatePresentation3D,
  StaticTransform3D,
  Transform3D,
  transformPlugin,
} from "@takten/transform";
import { Effect } from "effect";
import { nativePrimitives } from "../../../../tools/build/src/nativeModel";
import { bakeLightProbeVolume } from "../../../../tools/media/src/models/bake";
import { signedProbe } from "../../../render-pixi/pixels/lightingBake";
import { NativeRender, nativeRender } from "../index";
import { modelPacket } from "./modelPacket";
import { checkHorizonCoverage, checkLightVolumes, checkShadowCoverage } from "./shadowCoverage";
import { masked } from "./spatialShaders";

const output = Bun.argv[2];
if (!output) throw new Error("Usage: bun spatialLighting.bench.ts <output-directory> [--perf]");
await mkdir(output, { recursive: true });
const assetRoot = await mkdtemp(join(output, "assets-"));

function distribution(frameMs: number[]) {
  const values = [...frameMs].sort((a, b) => a - b);
  const at = (fraction: number) => values[Math.ceil(values.length * fraction) - 1]!;
  return {
    count: values.length,
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    p50: at(0.5),
    p95: at(0.95),
    p99: at(0.99),
    max: at(1),
  };
}

function linear(byte: number) {
  const c = byte / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

const perf = Bun.argv.includes("--perf");
const verify = Effect.gen(function* () {
  const before = performance.now();
  const app = yield* buildApp(
    createApp({ maxEntities: 128, presentationEntities: 512 })
      .layer(
        nativePlatform({
          assetRoot,
          storageDir: assetRoot,
          title: "Spatial lighting",
          width: perf ? 960 : 480,
          height: perf ? 540 : 320,
          presentMode: "immediate",
        }),
      )
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D({ storage: "presentation" }))
      .use(nativeRender({ surfacePrograms: [{ shader: masked, modes: ["opaque", "normal"] }] })),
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
  const camera = create(0, 0, 10);
  world.add(camera, Camera3D);
  world.add(camera, Environment3D, { exposure: 1, toneMapping: "linear" });
  const view = view3D({
    camera,
    cameraWorld: world,
    viewport: { x: 0, y: 0, width, height },
    clearColor: 0,
    pose: { ...affine3D.identity(), m23: 10 },
    projection: { kind: "orthographic", height: 8, near: 0.1, far: 30 },
  });
  render.setViews([view]);
  const receiver = create(0, 0, 0, (8 * width) / height, 8);
  world.add(receiver, Primitive3D, { kind: "plane", receiveShadow: true });
  const empty = world.snapshot();
  const door = create(-0.5, 0, 2, 1.5, 2, 0.15);
  world.add(door, Primitive3D, { castShadow: true });
  const wall = create(-0.5, 1.8, 2, 1.5, 1.6, 0.15);
  world.add(wall, Primitive3D, { castShadow: true });
  world.addTag(wall, StaticTransform3D);
  const lamp = create(-3, 0, 4);
  world.add(lamp, Light3D, {
    kind: "point",
    intensity: 46,
    range: 12,
    angle: 1.12,
    castShadow: true,
  });
  yield* render.prepare("startup");
  const ready = performance.now();
  const draw = () => {
    propagatePresentation3D(world);
    render.frame(1, 1 / 60);
    if (render.lastFramePresents !== 1) throw new Error(host.lastError());
  };
  const observe = (request: SpatialLightingRequest = {}) => {
    render.requestFrameDiagnostic(undefined, request);
    draw();
    const frame = render.consumeFrameDiagnostic();
    assert(frame?.spatial, "Native frame diagnostic is missing");
    return {
      views: frame.spatial.views,
      resources: frame.resources?.views,
      stats: frame.stats,
      targets: frame.spatial.targetBytes,
      geometry: frame.spatial.geometryBytes,
      textures: frame.spatial.textureBytes,
      gpuUnavailable: frame.gpuUnavailable,
    };
  };
  const diagnose = (request?: SpatialLightingRequest) => observe(request).views;
  const inspect = (request?: SpatialLightingRequest) => {
    const report = diagnose(request)[0]?.lighting;
    assert(report, "Lighting report is missing");
    return report;
  };
  const gate = {
    pixel: {
      camera,
      world: "presentation" as const,
      light: { domain: 1, entity: lamp },
      x: Math.floor(width / 2 + height / 4),
      y: Math.floor(height / 2),
    },
  };
  const reset = () => {
    world.restore(empty);
    render.setQuality("high");
    render.setViews([view]);
  };
  const read = () => {
    const data = new Uint8Array(width * height * 4);
    const size = new Uint32Array(2);
    const status = host.bindings.readbackRgba(host.ptr, data, size);
    assert.equal(status, 0, host.lastError());
    assert.deepEqual([...size], [width, height]);
    return data;
  };
  const sample = (data: Uint8Array, x: number, y: number, channel = 0) => {
    const col = Math.floor(width / 2 + (x * height) / 8);
    const row = Math.floor(height / 2 - (y * height) / 8);
    return linear(data[4 * (row * width + col) + channel]!);
  };
  const save = Effect.fnUntraced(function* (name: string) {
    const png = yield* render.screenshot();
    yield* Effect.promise(() =>
      Bun.write(join(output, name + ".png"), Uint8Array.fromBase64(png.split(",")[1]!)),
    );
  });
  const write = (name: string, data: unknown) =>
    Effect.promise(() =>
      Bun.write(join(output, name + ".json"), JSON.stringify(data, null, 2) + "\n"),
    );
  const panel = {
    world: affine3D.identity(),
    doubleSided: true,
    positions: new Float32Array([0, -2, 1.5, 3, -2, 1.5, 3, 2, 1.5, 0, 2, 1.5]),
    indices: new Uint16Array([0, 2, 1, 0, 3, 2]),
  };
  const partition = {
    ...panel,
    color: 0,
    positions: new Float32Array([0, -3, -3, 0, 3, -3, 0, 3, 3, 0, -3, 3]),
  };
  const size = { x: 2, y: 2, z: 2 };
  const bake = (color: number) =>
    bakeLightProbeVolume({
      size,
      resolution: size,
      surfaces: [{ ...panel, color }, partition],
      lights: [{ kind: "point", position: { x: 1, y: 0, z: 0.75 }, intensity: 12, range: 6 }],
      samples: 512,
    });
  const lights = (count: number, dense: boolean) => {
    for (let i = 0; i < count; i++) {
      const x = (((i * 17) % 31) / 30) * 10 - 5;
      const y = (((i * 29) % 37) / 36) * 6 - 3;
      const z = 0.85 + 0.13 * (i % 3);
      const id = create(x, y, z);
      world.add(id, Light3D, {
        kind: i % 3 === 2 ? "spot" : "point",
        range: dense ? 50 : 1.6,
        angle: 0.95,
        penumbra: 0.5,
        intensity: dense ? 1.2 / count : i % 32 === 31 ? 3 : 0.25,
        color: i % 2 ? 0x3060ff : 0xf04f31,
        priority: count - i,
      });
    }
  };
  if (perf) {
    // Time submission and any host waits. Frame diagnostics, readbacks,
    // transform propagation and image comparisons stay outside this interval.
    type Series = { frameMs: number[]; intervalMs: number[] };
    const measure = (series: Series, change?: (index: number) => void) => {
      let previous = 0;
      for (let i = 0; i < 56; i++) {
        const frameStart = performance.now();
        if (i >= 6) series.intervalMs.push(frameStart - previous);
        previous = frameStart;
        change?.(i);
        propagatePresentation3D(world);
        const start = performance.now();
        render.frame(1, 1 / 60);
        const ms = performance.now() - start;
        if (render.lastFramePresents !== 1) throw new Error(host.lastError());
        if (i >= 6) series.frameMs.push(ms);
      }
    };
    const summaries = (series: Series) => ({
      summary: distribution(series.frameMs),
      intervals: distribution(series.intervalMs),
    });
    const profile = (name: string, change?: (index: number) => void) => {
      propagatePresentation3D(world);
      const coldStart = performance.now();
      render.frame(1, 1 / 60);
      const firstMs = performance.now() - coldStart;
      if (render.lastFramePresents !== 1) throw new Error(host.lastError());
      const series: Series = { frameMs: [], intervalMs: [] };
      measure(series, change);
      change?.(56);
      const { views, resources, stats, targets, textures, geometry, gpuUnavailable } = observe();
      const viewCost = resources?.[0];
      assert(
        viewCost?.hdr && viewCost.physicalWidth === width && viewCost.physicalHeight === height,
      );
      const { cost, shadows, directReason, clusters, lights } = views[0]!.lighting!;
      assert.equal(stats.programsCompiled, 0);
      const admitted = lights.filter((l) => l.decision === "admitted").length;
      const workload = {
        viewCost,
        targets,
        textures,
        geometry,
        gpuUnavailable,
        admitted,
        draws: stats.draws,
        passes: stats.passes,
        triangles: views[0]!.triangles,
        frameUploadBytes: stats.uploadBytes,
      };
      return {
        name,
        firstMs,
        cost,
        shadows,
        directReason,
        words: clusters?.words,
        ...series,
        workload,
      };
    };
    const shadowCases = [];
    for (const moving of [false, true]) {
      const change = moving
        ? (i: number) => world.setField(door, Transform3D, "x", -0.5 + (i % 20) / 10)
        : undefined;
      const pair = new Map<boolean, ReturnType<typeof profile>>();
      for (const cache of [false, true, true, false]) {
        world.setField(camera, Environment3D, "shadowCache", cache);
        const previous = pair.get(cache);
        if (previous) measure(previous, change);
        else
          pair.set(
            cache,
            profile((moving ? "moving" : "still") + (cache ? "-cached" : "-redraw"), change),
          );
      }
      for (const result of pair.values()) {
        shadowCases.push({ ...result, ...summaries(result) });
      }
    }
    reset();
    const field = create(0, 0, 0, 8, 8, 8);
    world.add(field, LightProbeVolume3D, { source: "panel", intensity: 0.4 });
    replaceLightProbeSource(app, "panel", bake(0xff2010));
    const probeCases = [];
    for (const enabled of [false, true]) {
      world.setField(field, LightProbeVolume3D, "enabled", enabled);
      const result = profile(enabled ? "probe" : "no-probe");
      measure(result);
      probeCases.push({ ...result, ...summaries(result) });
    }
    replaceLightProbeSource(app, "panel", undefined);
    const timings = [];
    for (const count of [8, 96, 256]) {
      for (const dense of [false, true]) {
        reset();
        lights(count, dense);
        const modes: { name: string; mode: "clustered" | "direct"; cameraView: View3D }[] = [
          { name: "direct", mode: "direct", cameraView: view },
          { name: "clustered", mode: "clustered", cameraView: view },
        ];
        // Extending only the far plane lowers occupied Z coverage, keeping the
        // same full set in the receiver's slice. Exercise the masked traversal
        // on the identical dense scene and compare the submitted image.
        if (dense && count > 16)
          modes.push({
            name: "dense-masked",
            mode: "clustered",
            cameraView: view3D({ ...view, projection: { ...view.projection, far: 120 } }),
          });
        const rows = new Map<string, ReturnType<typeof profile>>();
        let reference;
        for (const { name, mode, cameraView } of [...modes, ...modes.reverse()]) {
          render.setViews([cameraView]);
          world.setField(camera, Environment3D, "localLights", mode);
          const prev = rows.get(name);
          if (prev) {
            measure(prev);
            continue;
          }
          const row = profile(name);
          assert.equal(row.workload.admitted, count);
          const image = read();
          if (reference)
            assert.equal(Buffer.compare(reference, image), 0, "Perf reference mismatch " + name);
          else reference = image;
          if (name === "clustered")
            assert.equal(row.directReason, count <= 16 ? "few" : dense ? "dense" : undefined);
          if (name === "dense-masked") assert.equal(row.words, count / 32);
          rows.set(name, row);
        }
        for (const result of rows.values()) {
          const stats = summaries(result);
          timings.push({ count, dense, ...result, ...stats });
          console.log({ count, dense, mode: result.name, summary: stats.summary });
        }
        yield* write("perf", {
          abi: TAKTEN_NATIVE_ABI_VERSION,
          width,
          height,
          prepareMs: ready - before,
          metric:
            "render.frame wall time including submission and host waits, and frame start intervals including pose updates, both in ms",
          shadowCases,
          probeCases,
          timings,
        });
      }
    }
    return;
  }
  const capture = Effect.fnUntraced(function* (name: string, request?: SpatialLightingRequest) {
    const report = inspect(request);
    const data = read();
    yield* save(name);
    const patch = [];
    for (let y = -4; y <= 4; y++) {
      for (let x = -4; x <= 4; x++) patch.push(sample(data, 2 + x / 8, y / 8));
    }
    return {
      patch,
      gate: sample(data, 2, 0),
      reference: sample(data, -3, 0),
      wall: sample(data, 2, 3),
      report,
    };
  });
  const compareFull = (label: string) => {
    const image = read();
    world.setField(camera, Environment3D, "shadowCache", false);
    const redraw = inspect();
    assert.equal(Buffer.compare(read(), image), 0, "Depth cache mismatch at " + label);
    world.setField(camera, Environment3D, "shadowCache", true);
    return redraw;
  };
  const results = [];
  for (const kind of ["point", "spot"] as const) {
    world.set(lamp, Light3D, { kind, intensity: 0 });
    world.setField(door, Transform3D, "x", -0.5);
    const dark = yield* capture(kind + "-dark");
    world.setField(lamp, Light3D, "intensity", 46);
    const closed = yield* capture(kind + "-closed", gate);
    const warm = inspect();
    assert.equal(warm.cost.shadowDraws, 0);
    assert.equal(warm.shadows[0]?.static, "reused");
    assert.equal(warm.shadows[0]?.dynamic, "reused");
    const blocked = closed.report.pixel;
    assert(
      blocked?.status === "measured" && blocked.withoutLight && blocked.withoutShadow,
      JSON.stringify(blocked),
    );
    assert(
      blocked.withoutShadow[0] > 0.1 && blocked.color[0] < 0.001 && blocked.withoutLight[0] < 0.001,
    );
    assert.equal(blocked.reference?.range, "inside");
    assert.equal(blocked.reference?.receiveShadow, true);
    assert.equal(blocked.reference?.depth, 10);
    assert.equal(blocked.reference?.normal[2], 1);
    assert.equal(blocked.visibleFraction, 0);
    if (kind === "spot") assert.equal(blocked.reference?.cone, "inside");
    assert.equal(closed.report.shadows[0]?.faces, kind === "point" ? 6 : 1);
    const original = read();
    world.setField(lamp, Light3D, "intensity", 30);
    assert.equal(inspect().cost.shadowDraws, 0);
    world.setField(lamp, Light3D, "intensity", 46);
    assert.equal(inspect(gate).cost.shadowDraws, 0);
    assert.equal(Buffer.compare(read(), original), 0, "Pixel replay changed the submitted image");
    world.setField(door, Transform3D, "x", -1.35);
    const ajar = yield* capture(kind + "-ajar");
    assert.equal(ajar.report.shadows[0]?.static, "reused");
    assert(ajar.report.cost.shadowDraws! > 0);
    const partlyOpen = read();
    assert(sample(partlyOpen, 2.45, 0) > 0.03 && sample(partlyOpen, 0.95, 0) < 0.001);
    compareFull(kind + "-ajar");
    draw();

    world.setField(door, Transform3D, "x", -4.8);
    const open = yield* capture(kind + "-open", gate);
    const lit = open.report.pixel;
    assert(lit?.status === "measured" && lit.withoutLight && lit.withoutShadow);
    assert(
      lit.color[0] > 0.1 &&
        Math.abs(lit.color[0] - lit.withoutShadow[0]) < 0.001 &&
        lit.withoutLight[0] < 0.001,
    );
    assert.equal(open.report.shadows[0]?.static, "reused");
    const redraw = compareFull(kind + "-open");
    assert.equal(redraw.shadows[0]?.static, "uncached");
    world.setField(door, Transform3D, "x", -0.5);
    world.add(door, Cutaway3D, { mode: "clip", shadow: "keep", feather: 0 });
    const ref = { world: "presentation" as const, entity: camera, seat: 0 };
    spatial.setCutaway(ref, {
      at: { x: -0.5, y: 0, z: 0 },
      groups: 1,
      radiusPixels: height * 0.18,
      fadeSeconds: 0,
    });
    const keep = yield* capture(kind + "-keep");
    assert(keep.gate < 0.001);
    compareFull(kind + "-keep");
    draw();
    world.setField(door, Cutaway3D, "shadow", "match");
    const match = yield* capture(kind + "-match");
    assert(match.gate > 0.1);
    compareFull(kind + "-match");
    spatial.setCutaway(ref);
    world.remove(door, Cutaway3D);
    const constructed = world.snapshot();
    world.destroyImmediate(wall);
    world.destroyImmediate(door);
    const removed = yield* capture(kind + "-demolition");
    assert(removed.wall > 0.03 && removed.gate > 0.1);
    compareFull(kind + "-demolition");
    world.restore(constructed);
    const restored = yield* capture(kind + "-restored");
    assert(restored.wall < 0.001 && restored.gate < 0.001);
    assert.equal(restored.report.shadows[0]?.static, "redrawn");
    compareFull(kind + "-restored");

    const ratio = (closed.gate - dark.gate) / (open.gate - dark.gate);
    const leakage = distribution(
      closed.patch.map((value, i) => {
        const bright = open.patch[i]! - dark.patch[i]!;
        assert(bright > 0.03, "The open reference must illuminate the whole patch");
        return (value - dark.patch[i]!) / bright;
      }),
    );
    assert(leakage.p95 < 0.01, kind + " light crossed the receiver patch");
    results.push({
      leakage,
      kind,
      dark,
      closed,
      warm,
      ajar,
      open,
      redraw,
      keep,
      match,
      removed,
      restored,
      ratio,
    });
  }
  const result = {
    abi: TAKTEN_NATIVE_ABI_VERSION,
    width,
    height,
    prepareMs: ready - before,
    results,
  };
  yield* write("room", result);
  console.log(
    "Doors",
    results.map(({ kind, ratio }) => ({ kind, ratio })),
  );
  for (const { kind, open, closed, dark, ratio } of results) {
    assert(
      open.gate - dark.gate > 0.03 && closed.reference > 0.05,
      kind + " light must reach the open control",
    );
    assert(ratio < 0.01, kind + " light crossed the closed door: " + ratio);
    assert(open.wall < 0.001, kind + " light crossed the stationary wall");
  }
  reset();
  const faceChecks = [];
  // Rotate the receiver and the viewing camera together around a point
  // light. Its world-space cube axes stay fixed across all six views.
  const q = Math.SQRT1_2;
  const cube = create(0, 0, 0, 0.8, 0.8, 0.8);
  world.add(cube, Primitive3D, { castShadow: true });
  const source = create(0, 0, 0);
  world.add(source, Light3D, { kind: "point", range: 16, intensity: 46, castShadow: true });
  for (const [face, rotation] of [
    { qy: -q, qw: q },
    { qy: q, qw: q },
    { qx: q, qw: q },
    { qx: -q, qw: q },
    { qy: 1, qw: 0 },
    {},
  ].entries()) {
    const pose = affine3D.fromTRS(affine3D.identity(), {
      x: 0,
      y: 0,
      z: 0,
      qx: 0,
      qy: 0,
      qz: 0,
      qw: 1,
      scaleX: 1,
      scaleY: 1,
      scaleZ: 1,
      ...rotation,
    });
    const point = (x: number, z: number) =>
      affine3D.transformPoint({ x: 0, y: 0, z: 0 }, pose, { x, y: 0, z });
    world.set(receiver, Transform3D, { qx: 0, qy: 0, qz: 0, qw: 1, ...rotation });
    world.set(source, Transform3D, point(-1.8, 4));
    world.set(cube, Transform3D, point(-0.2, 2));
    render.setViews([
      view3D({
        ...view,
        pose: { ...pose, m03: 10 * pose.m02, m13: 10 * pose.m12, m23: 10 * pose.m22 },
      }),
    ]);
    draw();
    const occluded = sample(read(), 1.4, 0);
    world.set(cube, Transform3D, point(0.2, 2));
    draw();
    const edge = read();
    const seam = [2.1, 2.2, 2.3].map((x) => sample(edge, x, 0));
    world.setField(cube, Primitive3D, "visible", false);
    draw();
    const open = sample(read(), 1.4, 0);
    world.setField(cube, Primitive3D, "visible", true);
    assert(occluded < 0.001 && open > 0.1 && seam.every((c) => c < 0.001), "Point face " + face);
    faceChecks.push({ face, occluded, open, seam });
  }
  render.setViews([view]);
  world.set(source, Transform3D, { x: -9, z: 4 });
  world.set(cube, Transform3D, { x: -6.5, z: 2 });
  draw();
  assert(sample(read(), -4, 0) < 0.001, "An off-camera caster was culled");
  world.setField(cube, Primitive3D, "visible", false);
  draw();
  assert(sample(read(), -4, 0) > 0.05);
  yield* write("faces", faceChecks);
  console.log("Six faces, seams and off-camera casters passed");
  reset();
  const testLamp = create(-3, 0, 4);
  world.add(testLamp, Light3D, { kind: "point", intensity: 46, range: 12, castShadow: true });
  const mask = create(-0.5, 0, 2, 1.5, 2, 0.15);
  world.add(mask, Primitive3D, { kind: "plane", castShadow: true });
  world.add(mask, Surface3D, { shader: surfaceHandle(masked), alphaMode: "mask", side: "double" });
  const writer = spatial.bindUniforms({ world: "presentation", entity: mask }, masked);
  writer.commit({ uniforms: { threshold: 0.25 } });
  const maskPick = {
    pixel: {
      camera,
      world: "presentation" as const,
      x: Math.floor(width / 2 - height / 16),
      y: Math.floor(height / 2),
    },
  };
  const opaque = inspect(maskPick).pixel;
  assert(
    opaque?.status === "measured" &&
      opaque.reference?.material === "custom" &&
      opaque.reference.depth === 8,
  );
  assert(sample(read(), 2, 0) < 0.001, "Managed alpha must cover the door");
  writer.commit({ uniforms: { threshold: 0.75 } });
  const hole = inspect(maskPick).pixel;
  assert(
    hole?.status === "measured" &&
      hole.reference?.material === "lit" &&
      hole.reference.depth === 10,
  );
  assert(sample(read(), 2, 0) > 0.1, "Managed alpha must reopen the door");
  writer.release();
  reset();
  const pivot = create(-0.5, 0, 2, -1, 1, 1);
  const glass = create(0, 0, 0, 1.5, 2, 0.15);
  world.relate(glass, ChildOf, pivot);
  world.add(glass, Primitive3D);
  world.add(glass, Surface3D, { alphaMode: "blend", opacity: 0.35 });
  const angled = create(-3, 0, 4);
  world.add(angled, Light3D, {
    kind: "spot",
    intensity: 46,
    range: 12,
    angle: 1.12,
    castShadow: true,
  });
  draw();
  assert(sample(read(), 2, 0) > 0.1, "Default glass should transmit light");
  world.setField(glass, Primitive3D, "castShadow", true);
  draw();
  assert(sample(read(), 2, 0) < 0.001, "Explicitly shadow-casting glass must block light");
  world.setField(pivot, Transform3D, "x", -4.8);
  const movedParent = inspect();
  assert.equal(movedParent.shadows[0]?.dynamic, "redrawn");
  assert(sample(read(), 2, 0) > 0.1, "Moving the mirrored parent must open the door");
  compareFull("mirrored-parent");
  draw();
  world.set(angled, Transform3D, { qy: 0.3, qw: Math.sqrt(1 - 0.09) });
  const turned = inspect({ pixel: { ...gate.pixel, light: { domain: 1, entity: angled } } });
  assert(turned.pixel?.status === "measured" && turned.pixel.reference?.cone === "outside");
  assert(turned.shadows[0]?.reason?.includes("projection") && sample(read(), 2, 0) === 0);
  yield* write("transforms", { movedParent, turned });
  reset();
  const assets = app.get(Assets);
  const model = assets.byPath("model3d", "fox.glb");
  yield* assets.whenLoaded([model]);
  const actor = create(-0.7, -0.65, 2, 0.015, 0.015, 0.015);
  world.set(actor, Transform3D, { qy: q, qw: q });
  world.add(actor, Model3D, { source: model, castShadow: true, receiveShadow: true });
  world.add(actor, ModelAnimation3D, { clip: "Walk", playing: false, seconds: 0 });
  world.add(create(-4, 0, 4), Light3D, {
    kind: "point",
    intensity: 50,
    range: 15,
    shadowNormalBias: 0.015,
    castShadow: true,
  });
  const startPose = inspect();
  const still = read();
  yield* save("skin-start");
  const paused = inspect();
  assert.equal(paused.cost.shadowDraws, 0, "Paused animated caster missed its cached pose");
  world.setField(actor, ModelAnimation3D, "seconds", 0.3);
  const advanced = inspect();
  const walking = read();
  yield* save("skin-walk");
  assert.equal(advanced.shadows[0]?.dynamic, "redrawn");
  let changedShadowPixels = 0;
  // Only the receiver, well to the right of the visible skinned mesh.
  for (let y = 0; y < height; y++) {
    for (let x = Math.floor(width / 2 + height / 8); x < width; x++) {
      const at = (y * width + x) * 4;
      if (Math.abs(still[at]! - walking[at]!) > 8) changedShadowPixels++;
    }
  }
  assert(changedShadowPixels > 100, "Animation must change the cast silhouette");
  compareFull("skin-walk");
  world.setField(actor, ModelAnimation3D, "seconds", 0);
  draw();
  assert.equal(Buffer.compare(read(), still), 0, "Seek did not recover the first pose");
  yield* write("skin", { startPose, paused, advanced, changedShadowPixels });
  console.log("Skinned pose, cache and seek passed", changedShadowPixels);
  reset();
  const skyLight = create(0, 0, 0);
  world.add(skyLight, Light3D, { kind: "ambient", intensity: 1.5 });
  const room = create(0, 0, 0, 8, 6, 2);
  world.add(room, Interior3D, { skyVisibility: 0.05 });
  const window = world.spawn();
  world.add(window, Opening3D, {
    from: room,
    face: "front",
    width: 0.25,
    height: 0.5,
    skyReach: 2.5,
  });
  const windowPick = {
    pixel: {
      camera,
      world: "presentation" as const,
      x: Math.floor(width / 2),
      y: Math.floor(height / 2),
      light: { domain: 1, entity: skyLight },
    },
  };
  const skylit = inspect(windowPick).pixel;
  assert(skylit?.status === "measured" && skylit.reference?.skyVisibility !== undefined);
  assert(skylit.reference.skyVisibility > 0.5 && skylit.withoutLight?.[0] === 0);
  const exterior = read();
  const outside = sample(exterior, 5, 0);
  const inside = sample(exterior, 3.8, 0);
  const through = sample(exterior, 0, 0);
  assert(outside > 0.4 && inside < 0.04 && through > 0.25);
  yield* save("interior-window");
  world.setField(window, Opening3D, "skyReach", 0);
  const shade = inspect(windowPick).pixel;
  assert(shade?.status === "measured" && shade.reference?.skyVisibility !== undefined);
  assert(Math.abs(shade.reference.skyVisibility - 0.05) < 0.001);
  const shut = sample(read(), 0, 0);
  assert(Math.abs(shut - inside) < 0.002);
  yield* write("interior", { outside, inside, through, shut, skylit, shade });
  reset();
  const field = create(0, 0, 0);
  world.add(field, LightProbeVolume3D, { source: "panel", intensity: 0.4 });
  world.add(field, Interior3D, { skyVisibility: 0.2 });
  replaceLightProbeSource(app, "panel", bake(0xff2010));
  const probePick = {
    pixel: {
      camera,
      world: "presentation" as const,
      x: Math.floor(width / 2 + height / 80),
      y: Math.floor(height / 2),
    },
  };
  const active = inspect(probePick);
  const indirect = active.pixel;
  assert(indirect?.status === "measured" && indirect.reference?.probe?.entity === field);
  assert(Math.abs(indirect.reference.skyVisibility! - 0.2) < 0.001);
  assert(indirect.reference.probe.irradiance[0] > 0.1 && !indirect.withoutLight);
  assert(Math.abs(indirect.reference.probe.irradiance[0] / Math.PI - indirect.color[0]) < 0.002);
  assert(indirect.reference.probe.weights.every((w, i) => (i % 2 ? w > 0.2 : w === 0)));
  const red = read();
  yield* save("red-bounce");
  assert(sample(red, 0.1, 0) > 0.03 && sample(red, -0.1, 0) < 0.001, "Probe crossed the partition");
  assert(active.cost.probeUploadBytes! > 0);
  const resident = inspect();
  assert.equal(resident.cost.probeUploadBytes, 0);
  world.setField(field, Transform3D, "scaleX", 0);
  const degenerate = inspect(probePick);
  assert.equal(degenerate.probes.find((p) => p.entity === field)?.decision, "degenerate");
  assert.equal(sample(read(), 0.1, 0), 0);
  world.setField(field, Transform3D, "scaleX", 1);
  draw();
  assert.equal(Buffer.compare(read(), red), 0, "Restored probe placement");
  world.set(field, Transform3D, { scaleX: -1 });
  inspect();
  const mirrored = read();
  assert(sample(mirrored, 0.1, 0) < 0.001 && sample(mirrored, -0.1, 0) > 0.03);
  world.set(field, Transform3D, { scaleX: 1 });
  world.set(receiver, Transform3D, { x: 0.5, qy: 0.4, qw: Math.sqrt(1 - 0.16) });
  const rotated = inspect({
    pixel: { ...probePick.pixel, x: Math.floor(width / 2 + height / 16) },
  }).pixel;
  assert(rotated?.status === "measured" && rotated.reference?.probe);
  assert(Math.abs(rotated.reference.probe.irradiance[0] / Math.PI - rotated.color[0]) < 0.004);
  world.set(receiver, Transform3D, { x: 0, qy: 0, qw: 1 });
  replaceLightProbeSource(app, "panel", undefined);
  const revoked = inspect();
  assert.equal(sample(read(), 0.1, 0), 0);
  replaceLightProbeSource(app, "panel", bake(0x10ff20));
  const changed = inspect();
  const green = read();
  assert(sample(green, 0.1, 0, 1) > 0.03 && sample(green, 0.1, 0) < 0.01);
  world.add(create(0, 0, 0), Light3D, { kind: "ambient", intensity: 0.5 });
  replaceLightProbeSource(app, "panel", undefined);
  draw();
  const ambient = sample(read(), 0.1, 0);
  replaceLightProbeSource(app, "panel", signedProbe());
  const signed = inspect(probePick).pixel;
  assert(signed?.status === "measured" && signed.reference?.probe);
  assert(ambient > 0.02 && Math.abs(signed.color[0] - ambient) < 0.005);
  assert(signed.color[1] > ambient + 0.2 && signed.reference.probe.irradiance[0] === 0);
  const control = read();
  const rectangle = create(0, 0, 2);
  world.add(rectangle, Light3D, { kind: "rectArea", intensity: 10 });
  const panelDecision = inspect().lights.find((light) => light.entity === rectangle)?.decision;
  assert.equal(panelDecision, "unsupported");
  assert.equal(Buffer.compare(read(), control), 0, "A native panel altered the other lights");
  yield* write("probes", {
    panelDecision,
    ambient,
    signed,
    active,
    resident,
    degenerate,
    rotated,
    revoked,
    changed,
    red: sample(red, 0.1, 0),
    green: sample(green, 0.1, 0, 1),
  });
  replaceLightProbeSource(app, "panel", undefined);
  console.log("Managed masks, interior and probes passed");
  reset();
  for (let i = 0; i < 5; i++) {
    const lantern = create(-3, 0, 4);
    world.add(lantern, Light3D, {
      kind: "point",
      intensity: 6,
      range: 12,
      castShadow: true,
      occlusion: "required",
      priority: i,
    });
  }
  const accent = create(-3, 0, 4);
  world.add(accent, Light3D, {
    kind: "spot",
    intensity: 0.6,
    angle: 1.2,
    range: 12,
    castShadow: true,
    priority: 20,
  });
  const board = create(-0.5, 0, 2, 1.5, 2, 0.15);
  world.add(board, Primitive3D, { castShadow: true });
  const tiers = [];
  for (const [tier, faces, size] of [
    ["low", 1, 128],
    ["medium", 2, 256],
    ["high", 4, 512],
  ] as const) {
    render.setQuality(tier);
    const report = inspect();
    assert.equal(report.shadows.length, faces);
    assert(report.shadows.every((shadow) => shadow.faces === 6 && shadow.size === size));
    assert.equal(report.lights.filter((l) => l.decision === "occlusion").length, 5 - faces);
    assert.equal(report.lights.find((l) => l.entity === accent)?.shadow, "budget");
    const optional = sample(read(), 2, 0);
    assert(
      optional > 0.0005 && optional < 0.01,
      "Only the unshadowed accent should reach the wall",
    );
    world.setField(accent, Light3D, "intensity", 0);
    draw();
    const blocked = sample(read(), 2, 0);
    assert(blocked === 0, "Required lamps lost occlusion at " + tier);
    world.setField(receiver, Primitive3D, "receiveShadow", false);
    draw();
    assert(sample(read(), 2, 0) > 0.01, "A receiver can opt out of required shadow tests");
    world.setField(receiver, Primitive3D, "receiveShadow", true);
    world.setField(accent, Light3D, "intensity", 0.6);
    world.setField(camera, Environment3D, "shadows", false);
    const disabled = inspect();
    assert.equal(disabled.shadows.length, 0);
    const unshadowed = sample(read(), 2, 0);
    assert(unshadowed > 0.05, "Explicitly disabled shadows must preserve direct light");
    world.setField(camera, Environment3D, "shadows", true);
    tiers.push({ tier, optional, blocked, unshadowed, report });
  }
  yield* write("budgets", tiers);
  console.log("Required and optional shadow budgets passed");
  reset();
  render.setQuality("low");
  const downstairs = create(0, -2, 3);
  world.add(downstairs, Light3D, {
    kind: "point",
    intensity: 25,
    range: 10,
    castShadow: true,
    occlusion: "required",
  });
  const slab = create(0, 0, 1.5, 10, 0.15, 7);
  world.add(slab, Primitive3D, { castShadow: true });
  world.addTag(slab, StaticTransform3D);
  const upstairs = {
    pixel: {
      ...gate.pixel,
      light: { domain: 1, entity: downstairs },
      x: Math.floor(width / 2),
      y: Math.floor(height / 4),
    },
  };
  const sealedFloor = inspect(upstairs);
  const occupied = read();
  assert(sample(occupied, 0, -2) > 0.1 && sample(occupied, 0, 2) === 0);
  yield* save("floor-closed");
  render.setViews([
    view3D({
      ...view,
      range: {
        horizonStart: 28,
        horizonEnd: 30,
        shadowDistance: 25,
        shadowFadeStart: 20,
        shadowStrength: 0,
      },
    }),
  ]);
  const suppressed = inspect();
  assert.equal(suppressed.lights[0]?.decision, "occlusion");
  assert.equal(sample(read(), 0, -2), 0);
  render.setViews([view]);
  draw();
  world.destroyImmediate(slab);
  const exposedFloor = inspect(upstairs);
  assert(sample(read(), 0, 2) > 0.08, "Removing the floor must admit upward light");
  yield* save("floor-open");
  yield* write("floor", { sealedFloor, exposedFloor, suppressed });
  reset();
  const texture = targetTexture(assets, "camera-probe");
  yield* assets.whenLoaded([texture]);
  const another = create(0, 0, 10);
  world.add(another, Camera3D);
  world.add(another, Environment3D, {
    exposure: 0.65,
    localLights: "clustered",
    toneMapping: "linear",
  });
  world.setField(camera, Environment3D, "localLights", "clustered");
  const redLamp = create(-1, 0, 3);
  const greenLamp = create(1, 0, 3);
  world.add(redLamp, Light3D, {
    kind: "point",
    color: 0xff0000,
    layer: 1,
    intensity: 24,
    range: 9,
    castShadow: true,
  });
  world.add(greenLamp, Light3D, {
    kind: "spot",
    color: 0x00ff00,
    layer: 2,
    intensity: 24,
    range: 9,
    castShadow: true,
  });
  world.add(create(0, 0, 1.5, 0.4, 1, 0.3), Primitive3D, { castShadow: true });
  const split = Math.floor(width * 0.55);
  const left = view3D({ ...view, layerMask: 3, viewport: { ...view.viewport, width: split } });
  const right = view3D({
    ...view,
    camera: another,
    layerMask: 5,
    viewport: { ...view.viewport, x: split, width: width - split },
    projection: { kind: "perspective", fovY: 0.7, near: 0.1, far: 40 },
  });
  const offscreen = view3D({ ...left, viewport: { x: 0, y: 0, width: 144, height: 96 } });
  const target = { view: offscreen, texture, everyFrames: 2, clearAlpha: 1 };
  render.setViews([left, right], [target]);
  const screenA = diagnose({
    pixel: {
      camera,
      world: "presentation",
      target: texture,
      x: 55,
      y: 48,
      light: { domain: 1, entity: redLamp },
    },
  });
  assert.equal(screenA.length, 3);
  const pick = screenA[0]?.lighting?.pixel;
  assert(
    pick?.status === "measured" && pick.color[0] > 0.1 && pick.color[1] === 0,
    "Offscreen HDR sample",
  );
  const combined = read();
  yield* save("split");
  render.setViews([right, left], [target]);
  const screenB = diagnose();
  assert.equal(Buffer.compare(read(), combined), 0, "Reordering changed one camera");
  assert.equal(screenB.find((v) => v.target === texture)?.refreshed, false);
  const again = diagnose();
  assert.equal(again[0]?.lighting?.cost.shadowDraws, 0, "Held view lost shadow identity");
  const frozen = observe();
  assert.equal(frozen.views.find((v) => v.target === texture)?.refreshed, false);
  const retained = render.spatialImage(texture)!;
  render.setViews([right, left]);
  const retired = observe();
  assert.equal(
    frozen.targets - retired.targets,
    6 * 512 * 512 * 4,
    "Retired camera kept local depth",
  );
  assert.equal(render.spatialImage(texture), retained);
  assert.equal(
    Buffer.compare(read(), combined),
    0,
    "Retiring an offscreen camera changed the canvas",
  );
  for (const cameraView of [left, right]) {
    render.setViews([cameraView]);
    draw();
    const isolated = read();
    let lit = 0;
    for (let y = 0; y < height; y++) {
      for (
        let x = cameraView.viewport.x;
        x < cameraView.viewport.x + cameraView.viewport.width;
        x++
      ) {
        const at = (y * width + x) * 4;
        if (isolated[at + Number(cameraView === right)]! > 50) lit++;
        if (
          isolated[at] !== combined[at] ||
          isolated[at + 1] !== combined[at + 1] ||
          isolated[at + 2] !== combined[at + 2]
        )
          throw new Error("Isolated view mismatch at " + x + "," + y);
      }
    }
    assert(lit > 100, "A split camera was dark");
  }
  yield* write("views", { screenA, screenB, again, frozen, retired });
  console.log("Split and held cameras passed");
  reset();

  const comparisons = [];
  const counts = [0, 1, 8, 9, 16, 17, 31, 32, 33, 64, 96, 256, 257];
  for (const lens of [view.projection, right.projection]) {
    for (const count of counts) {
      reset();
      render.setViews([view3D({ ...view, projection: lens })]);
      const blended = create(-1.2, 0, 0.15, 2, 1, 0.05);
      world.add(blended, Primitive3D, { kind: "plane", receiveShadow: true });
      world.add(blended, Surface3D, {
        alphaMode: "blend",
        opacity: 0.6,
        metalness: 0.15,
        clearcoat: 0.6,
      });
      const custom = create(1.2, 0, 0.15, 2, 1, 0.05);
      world.add(custom, Primitive3D, { kind: "plane", receiveShadow: true });
      world.add(custom, Surface3D, { shader: surfaceHandle(masked), alphaMode: "mask" });
      const paint = spatial.bindUniforms({ world: "presentation", entity: custom }, masked);
      paint.commit({ uniforms: { threshold: 0.4 } });
      lights(count, false);
      world.setField(camera, Environment3D, "localLights", "direct");
      const reference = inspect();
      const expected = read();
      world.setField(camera, Environment3D, "localLights", "clustered");
      const actual = inspect();
      const pixels = read();
      assert.equal(
        actual.lights.filter((l) => l.decision === "admitted").length,
        Math.min(count, 256),
      );
      assert.equal(
        actual.lights.filter((l) => l.decision === "budget").length,
        Math.max(0, count - 256),
      );
      assert.equal(actual.cost.compilations, 0);
      assert.deepEqual(actual.lights, reference.lights);
      if (count >= 17) assert.equal(actual.clusters?.words, Math.ceil(Math.min(count, 256) / 32));
      let max = 0,
        different = 0,
        lit = 0;
      for (let i = 0; i < expected.length; i++) {
        const error = Math.abs(expected[i]! - pixels[i]!);
        if (error) different++;
        if (i % 4 !== 3 && pixels[i]! > 20) lit++;
        max = Math.max(max, error);
      }
      if (count > 0) assert(lit > 50, "Missing lit cells");
      assert(max <= 1, "Cluster mismatch " + lens.kind + " " + count + ": " + max);
      if (count === 96) yield* save("clusters-" + lens.kind);
      comparisons.push({
        projection: lens.kind,
        count,
        max,
        different,
        lit,
        words: actual.clusters?.words,
        cost: actual.cost,
      });
      paint.release();
    }
  }
  yield* write("clusters", comparisons);
  console.log("Clustered and direct images compared", comparisons.length);
  for (const lens of [view.projection, right.projection]) {
    reset();
    render.setViews([view3D({ ...view, projection: lens })]);
    world.add(create(-3, 0, 4), Light3D, {
      kind: "point",
      intensity: 46,
      range: 12,
      castShadow: true,
      occlusion: "required",
    });
    world.add(create(-0.5, 0, 2, 1.5, 2, 0.15), Primitive3D, { castShadow: true });
    world.add(create(2, 1, 10.2), Light3D, { kind: "point", range: 12, intensity: 15 });
    world.add(create(8, 0, 4), Light3D, { kind: "point", range: 0, intensity: 4 });
    world.add(create(0, 0, 0), Light3D, { kind: "ambient", intensity: 0.05 });
    world.add(create(0, 0, 0), LightProbeVolume3D, { source: "panel", intensity: 0.4 });
    replaceLightProbeSource(app, "panel", bake(0xff2010));
    lights(93, false);
    world.setField(camera, Environment3D, "localLights", "direct");
    draw();
    const baseline = read();
    world.setField(camera, Environment3D, "localLights", "clustered");
    const mixed = inspect();
    assert.equal(mixed.clusters?.words, 3);
    assert.equal(mixed.shadows.length, 1);
    assert.equal(mixed.cost.shadowDraws, 0);
    assert.equal(Buffer.compare(read(), baseline), 0, "Near-plane, unbounded and shadowed lights");
  }
  reset();
  // Interleave dynamic and static instances spatially so one material
  // covers several different combinations of visible cube faces.
  for (let i = 0; i < 4; i++) {
    world.add(create(i - 1.5, 0, 2), Light3D, {
      kind: i % 3 ? "point" : "spot",
      range: 5,
      castShadow: true,
      intensity: 4,
    });
  }
  for (let i = 0; i < 384; i++) {
    const cube = create(
      ((i * 13) % 29) / 3 - 5,
      ((i * 7) % 33) / 5 - 3,
      (i % 4) / 4,
      0.12,
      0.2,
      0.16,
    );
    world.add(cube, Primitive3D, { castShadow: true, receiveShadow: true });
    if (i % 2 === 0) world.addTag(cube, StaticTransform3D);
  }
  const populated = observe();
  const reused = observe();
  assert.equal(reused.views[0]?.instances, 385);
  assert.equal(reused.views[0]?.lighting?.cost.shadowDraws, 0);
  assert(
    reused.stats.draws < 256,
    "Interleaved casters must coalesce by their matching face masks",
  );
  compareFull("instancing");
  yield* write("instancing", { populated, reused });

  const fixture = {
    world,
    view,
    render,
    receiver,
    create,
    inspect,
    reset,
    compareFull,
  };
  const coverage = checkShadowCoverage(fixture);
  yield* write("coverage", coverage);
  console.log(
    "Shadow coverage and camera-independent material cache passed",
    coverage.samples.length,
  );
  const volumes = checkLightVolumes(fixture);
  yield* write("light-volumes", volumes);
  console.log("Finite light visibility and narrow cones passed", volumes.cones.length);
  const horizonProbe = create(0, 0, 0);
  world.add(horizonProbe, LightProbeVolume3D, { source: "panel", intensity: 0.01 });
  replaceLightProbeSource(app, "panel", bake(0xff2010));
  const horizon = checkHorizonCoverage(fixture, horizonProbe);
  yield* write("horizon", horizon);
  console.log("Camera-relative coverage and shadow reuse passed", horizon.length);
});

try {
  const primitives = nativePrimitives();
  await Bun.write(join(assetRoot, primitives.name), primitives.content);
  if (!perf)
    await Bun.write(
      join(assetRoot, "fox.glb"),
      await modelPacket("fox.glb", "../../../../tools/media/tests/fixtures/Fox.glb"),
    );
  await Effect.runPromise(Effect.scoped(verify));
} finally {
  await rm(assetRoot, { recursive: true, force: true });
}
