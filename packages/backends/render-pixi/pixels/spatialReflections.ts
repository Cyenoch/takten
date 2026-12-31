import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  Render,
  effectLimits,
  RenderTarget2D,
  surfaceHandle,
  targetTexture,
  type SurfaceProgram,
} from "@takten/render";
import { Transform3D, addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { measuredFrame } from "./gpuWork";
import { check, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_LENS: SurfaceProgram;

async function polishedFloor() {
  let enabled = true;
  let selections = 0;
  let maxDistance = 24;
  let inspect = false;
  const s = await makeApp(193, 129, {
    graphics3D: true,
    aa: "auto",
    plugins: [
      {
        name: "reflection-inspector",
        build(builder) {
          builder.presentationFrame("reflection-inspection", (app) => () => {
            if (!inspect) return;
            const render = app.get(Render);
            render.setViews(
              render.views.map((view) =>
                view.kind === "3d" ? { ...view, debugView: "ssr" } : view,
              ),
            );
          });
        },
      },
    ],
    ssr: () => {
      selections++;
      return enabled && { maxDistance };
    },
  });
  const { app, world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    const pitch = -Math.atan(0.5) / 2;
    addTransform3D(world, camera, { y: 2.5, z: 5, qx: Math.sin(pitch), qw: Math.cos(pitch) });
    world.add(camera, Camera3D, { far: 100 });
    const mirror = world.spawn();
    addTransform3D(world, mirror, {
      qx: -Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 14,
      scaleY: 14,
    });
    world.add(mirror, Primitive3D, { kind: "plane" });
    world.add(mirror, Surface3D, { kind: "physical", roughness: 0.06, metalness: 1 });
    const panel = world.spawn();
    addTransform3D(world, panel, { y: 1, scaleX: 2, scaleY: 2 });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "basic", color: 0xff0000 });
    s.sprite("white", 10, 8, 10, 4, 3);
    const sky = s.assets.texture("white");
    await Effect.runPromise(s.assets.whenLoaded());
    render.setQuality("high");
    await Effect.runPromise(render.prepare("startup"));
    const measure = () => {
      render.requestFrameDiagnostic();
      app.frame(0);
      const { resources, stats } = render.consumeFrameDiagnostic()!;
      const { depthBytes, intermediateBytes, opaqueCopies, resolves, samples, draws, passes } =
        resources!.views[0]!;
      return {
        depth: depthBytes!,
        bytes: intermediateBytes,
        opaqueCopies,
        resolves,
        samples,
        draws,
        passes,
        compiled: stats.programsCompiled,
      };
    };
    const first = measure();
    const on = await s.pixels();
    shots["spatial-reflection-on"] = on.png;
    const hit = on.at(96, 81);
    const face = on.at(96, 45);
    const repeat = measure();
    enabled = false;
    check(
      "the prepared reflection reads one opaque snapshot and repeats without recompiling",
      first.compiled === 0 &&
        repeat.compiled === 0 &&
        first.opaqueCopies === 1 &&
        first.bytes === repeat.bytes &&
        on.png === (await s.pixels()).png,
      { first, repeat },
    );
    const disabled = measure();
    const off = await s.pixels();
    shots["spatial-reflection-off"] = off.png;
    // The reflected panel centre projects from (0, -1, 0) to (96, 81).
    check(
      "a polished floor reflects the nearby panel without any transparent draw",
      hit[0]! > 160 && off.at(96, 81)[0]! === 0 && face[0] === 255,
      { hit, off: off.at(96, 81), panel: face },
    );
    // The 193x129 color chain has 8191 texels after level zero. The two
    // physical depth targets also include the unused native levels between writes.
    const depthBytes = first.depth - disabled.depth - 193 * 129 * 4;
    const predicted = 8 * (193 * 129 * 2 + 8191 + 97 * 65) + depthBytes;
    check(
      "off retires the shared inputs, half-size hits and every allocated depth mip",
      disabled.opaqueCopies === 0 &&
        depthBytes === (8191 + 2046) * 4 &&
        first.bytes - disabled.bytes === predicted,
      { first, disabled, depthBytes, predicted },
    );
    check(
      "the seven Hi-Z levels, shared surface, trace and resolve each count as one pass",
      first.passes - disabled.passes === 10 && repeat.passes === first.passes,
      { first, repeat, disabled },
    );
    inspect = true;
    app.frame(0);
    for (let i = 0; i < 60 && render.pending; i++) {
      await new Promise(requestAnimationFrame);
      app.frame(0);
    }
    const trace = await s.pixels("display");
    shots["spatial-reflection-inspect"] = trace.png;
    const reflection = trace.at(96, 81);
    check(
      "SSR inspection exposes the reflected red panel without changing the camera policy",
      !render.pending && reflection[0]! > 100 && reflection[1]! < 10 && trace.png !== on.png,
      reflection,
    );
    inspect = false;
    enabled = true;
    const capture = render.requestFrameDiagnostic();
    app.frame(0);
    const report = await measuredFrame(render, capture);
    const view = report.spatial!.views[0]!;
    const timing = report.passes.find((pass) => pass.gpuTimings?.hizSsr !== undefined)?.gpuTimings;
    check(
      "reflection telemetry matches the allocated targets and supported native stages",
      view.targetBytes!.ssr > 0 &&
        view.targetBytes!.hiz > 0 &&
        view.targetBytes!.surface > 0 &&
        view.peakSamplers! > 0 &&
        view.peakSamplers! <= report.spatial!.caps!.maxTextureImageUnits &&
        (report.spatial!.caps!.timestampQuery
          ? timing?.depthNormalPrepass !== undefined &&
            timing.opaque !== undefined &&
            timing.postProcess !== undefined
          : report.gpuUnavailable === "unsupported" && !timing),
      {
        targets: view.targetBytes,
        peak: view.peakSamplers,
        timing,
        unavailable: report.gpuUnavailable,
      },
    );
    const beforeLoss = measure();
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const restored = measure();
    const recovered = await s.pixels();
    check(
      "device restoration warms a fresh hierarchy and reproduces the reflection",
      beforeLoss.opaqueCopies === 1 &&
        restored.compiled === 0 &&
        recovered.png === on.png &&
        restored.bytes === beforeLoss.bytes,
      { beforeLoss, restored, hit: recovered.at(96, 81) },
    );
    for (const tier of ["medium", "low"] as const) {
      render.setQuality(tier);
      const before = selections;
      const reduced = measure();
      const plain = await s.pixels();
      check(
        tier + " leaves the mirror to material lighting without a capture",
        selections === before && reduced.opaqueCopies === 0 && plain.at(96, 81)[0] === 0,
        reduced,
      );
    }
    render.setQuality("high");
    maxDistance = 2;
    measure();
    const far = await s.pixels();
    check("distant receivers keep the material lighting", far.png === off.png, far.at(96, 81));
    maxDistance = 24;
    const original = world.snapshot();
    world.setField(panel, Transform3D, "scaleX", 18);
    measure();
    const wide = await s.pixels();
    const edge = [2, 18, 32, 96].map((x) => wide.at(x, 81)[0]!);
    check(
      "reflection weight fades to zero near the viewport edge",
      edge[0]! < 8 && edge[1]! > 10 && edge[1]! < edge[2]! && edge[2]! > 180,
      edge,
    );
    const stripe = world.spawn();
    addTransform3D(world, stripe, { y: 1, z: 0.02, scaleX: 0.24, scaleY: 2 });
    world.add(stripe, Primitive3D, { kind: "plane" });
    world.add(stripe, Surface3D, { kind: "basic", color: 0x0000ff });
    measure();
    const sharp = (await s.pixels()).at(96, 81);
    world.setField(mirror, Surface3D, "roughness", 0.4);
    measure();
    const soft = (await s.pixels()).at(96, 81);
    check(
      "roughness broadens the sampled radiance across a narrow blue stripe",
      sharp[2]! > 180 && soft[2]! > 70 && soft[0]! > sharp[0]! + 35,
      { sharp, soft },
    );
    world.restore(original);
    const rebuilt = measure();
    const rebuiltImage = await s.pixels();
    check(
      "a restored world replaces the previous camera inputs and trace",
      rebuiltImage.png === on.png && rebuilt.bytes === first.bytes,
      { rebuilt, hit: rebuiltImage.at(96, 81) },
    );
    world.setField(mirror, Surface3D, "roughness", 0.61);
    measure();
    const faded = (await s.pixels()).at(96, 81);
    world.setField(mirror, Surface3D, "roughness", 0.8);
    measure();
    const matte = await s.pixels();
    check(
      "the roughness cutoff fades continuously into the environment",
      faded[0]! > 0 && faded[0]! < hit[0]! / 2 && matte.png === off.png,
      { faded, matte: matte.at(96, 81) },
    );
    world.set(mirror, Surface3D, { roughness: 0.06, emissive: 0x00ff00 });
    measure();
    const glow = (await s.pixels()).at(96, 81);
    check("a glossy emitter remains green", glow.join() === "0,255,0", glow);
    world.setField(mirror, Surface3D, "emissive", 0);
    world.set(panel, Surface3D, { alphaMode: "blend", opacity: 0.75 });
    measure();
    const transparent = await s.pixels();
    check(
      "transparent panels draw after the reflection and never enter the hit color",
      transparent.at(96, 45)[0]! > 120 && transparent.at(96, 81)[0] === 0,
      { face: transparent.at(96, 45), hit: transparent.at(96, 81) },
    );
    world.set(panel, Surface3D, { alphaMode: "opaque", opacity: 1 });
    // Halfway between the camera and the reflected panel's virtual centre.
    const glass = world.spawn();
    addTransform3D(world, glass, { y: 0.75, z: 2.5 });
    world.add(glass, Primitive3D, { kind: "plane" });
    world.add(glass, Surface3D, {
      kind: "basic",
      color: 0x0000ff,
      alphaMode: "blend",
      opacity: 0.5,
    });
    measure();
    const covered = (await s.pixels()).at(96, 81);
    check(
      "foreground glass attenuates the already reflected panel",
      covered[0]! > 120 && covered[0]! < hit[0]! - 35 && covered[2]! > 170,
      { hit, covered },
    );
    world.destroyImmediate(glass);
    world.add(camera, Environment3D, {
      image: sky,
      toneMapping: "linear",
      intensity: 0.4,
      aoStrength: 0.5,
      aoRadius: 0.5,
    });
    const shared = measure();
    const lit = await s.pixels();
    const reflected = lit.at(96, 81);
    const miss = lit.at(41, 95);
    enabled = false;
    const ambient = measure();
    const fallback = await s.pixels();
    check(
      "the environment stays intact on a miss and yields to red on the floor",
      miss[1]! > 50 &&
        miss.join() === fallback.at(41, 95).join() &&
        reflected[0]! > reflected[1]! + 100 &&
        reflected[1]! < fallback.at(96, 81)[1]!,
      { reflected, miss, fallback: fallback.at(96, 81), elsewhere: fallback.at(41, 95) },
    );
    check(
      "ambient occlusion and reflections share one full-resolution surface",
      shared.depth - ambient.depth === depthBytes &&
        shared.bytes - ambient.bytes === predicted - 193 * 129 * 8,
      { shared, ambient, depthBytes },
    );
  } finally {
    s.dispose();
  }
}

async function splitViews(antialias: boolean) {
  let screen = false;
  const s = await makeApp(256, 96, {
    graphics3D: true,
    dpr: 2,
    antialias,
    ssr: (view, destination) =>
      (screen
        ? view.camera === inset && destination === undefined
        : view.camera === target && destination === texture) && {},
  });
  const { app, world, assets, render } = s;
  const texture = targetTexture(assets, "mirror");
  const target = world.spawn();
  const inset = world.spawn();
  try {
    render.setQuality("high");
    world.set(s.camera, Camera2D, { layerMask: 1 });
    const pitch = -Math.atan(0.5) / 2;
    for (const eye of [target, inset]) {
      addTransform3D(world, eye, { y: 2.5, z: 5, qx: Math.sin(pitch), qw: Math.cos(pitch) });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 5,
        layerMask: 2,
        order: eye === target ? -1 : 1,
      });
    }
    world.add(target, RenderTarget2D, {
      texture,
      width: 128,
      height: 96,
      samples: antialias ? 4 : 1,
    });
    world.set(inset, Camera3D, { viewportX: 0.5, viewportWidth: 0.5 });
    // Target handles have no image metadata. The fixture uses 64 for unit scale.
    s.sprite("target:mirror", 64, 48, 64, 64);
    const floor = world.spawn();
    addTransform3D(world, floor, { qx: -Math.SQRT1_2, qw: Math.SQRT1_2, scaleX: 16, scaleY: 16 });
    world.add(floor, Primitive3D, { kind: "plane", layer: 1 });
    world.add(floor, Surface3D, { kind: "standard", metalness: 1, roughness: 0.06 });
    const panel = world.spawn();
    addTransform3D(world, panel, { y: 1, scaleX: 2, scaleY: 2 });
    world.add(panel, Primitive3D, { kind: "plane", layer: 1 });
    world.add(panel, Surface3D, { kind: "basic", color: 0xff0000 });
    const lens = world.spawn();
    addTransform3D(world, lens, { x: 2, y: 1.6, z: 1, scaleX: 0.8, scaleY: 0.8 });
    world.add(lens, Primitive3D, { kind: "plane", layer: 1 });
    world.add(lens, Surface3D, { shader: surfaceHandle(TEST_LENS), alphaMode: "blend" });
    if (render.spatial.kind !== "rendered") throw new Error("Expected a spatial renderer");
    render.spatial
      .bindUniforms({ world: "game", entity: lens }, TEST_LENS)
      .commit({ time: 0, uniforms: { shift: [-0.3, 0] } });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    for (screen of [false, true]) {
      if (screen) world.set(target, RenderTarget2D, { width: 127, height: 95 });
      render.requestFrameDiagnostic();
      app.frame(0);
      const views = render.consumeFrameDiagnostic()!.resources!.views;
      const named = views.find((v) => v.view.destination === texture)!;
      const other = views.find((v) => v.view.entity === inset)!;
      const image = await s.pixels();
      const colors = [image.at(64, 65), image.at(192, 65), image.at(102, 29), image.at(230, 29)];
      if (antialias) shots[screen ? "reflection-dpr" : "reflection-target"] = image.png;
      check(
        "independent orthographic reflection on " +
          (screen ? "a 2x screen after resize" : "a named target"),
        colors[screen ? 1 : 0]![0]! > 150 &&
          colors[screen ? 0 : 1]![0] === 0 &&
          named.physicalWidth === (screen ? 127 : 128) &&
          other.physicalWidth === 256,
        { colors, named, other },
      );
      const lensResolves = render.backend === "webgpu" ? 3 : 2;
      check(
        "a depth-reading lens shares one opaque capture with " +
          (antialias ? "4x MSAA" : "a single sample"),
        colors[2]![0]! > 100 &&
          colors[3]![0]! > 100 &&
          [named, other].every((v) => v.samples === (antialias ? 4 : 1) && v.opaqueCopies === 1) &&
          named.resolves === (antialias ? lensResolves + Number(!screen) : 0) &&
          other.resolves === (antialias ? lensResolves + Number(screen) : 0),
        { colors, named, other },
      );
    }
  } finally {
    s.dispose();
  }
}

async function admission() {
  const slots = effectLimits.high.scenePasses;
  const count = slots + 1;
  const s = await makeApp(count * 32, 32, { graphics3D: true, ssr: {} });
  const { app, world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    for (let i = 0; i < count; i++) {
      const camera = world.spawn();
      addTransform3D(world, camera, { z: 4 });
      world.add(camera, Camera3D, { order: i, viewportX: i / count, viewportWidth: 1 / count });
      world.add(camera, Environment3D, { aoStrength: 0.5, aoRadius: 1, toneMapping: "linear" });
    }
    const sphere = world.spawn();
    addTransform3D(world, sphere);
    world.add(sphere, Primitive3D, { kind: "sphere" });
    world.add(sphere, Surface3D, { metalness: 1, roughness: 0.1 });
    await Effect.runPromise(s.assets.whenLoaded());
    render.requestFrameDiagnostic();
    app.frame(0);
    const views = render.consumeFrameDiagnostic()!.resources!.views;
    const denied = views.at(-1)!;
    const first = await s.pixels();
    const second = await s.pixels();
    check(
      "AO and SSR share one slot per view and screenshots respect the displayed decisions",
      views.length === count &&
        views.slice(0, slots).every((v) => v.opaqueCopies === 1) &&
        denied.opaqueCopies === 0 &&
        denied.reasons.includes("ssr") &&
        first.png === second.png,
      views.map((v) => [v.opaqueCopies, v.reasons]),
    );
  } finally {
    s.dispose();
  }
}

export async function spatialReflections() {
  await polishedFloor();
  await splitViews(true);
  await splitViews(false);
  await admission();
}
