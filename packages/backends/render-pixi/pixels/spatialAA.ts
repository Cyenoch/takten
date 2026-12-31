import { Camera2D, Camera3D, spatialViewsForPreparation } from "@takten/camera";
import { Primitive3D, Surface3D } from "@takten/graphics3d";
import { BlendMode, ColorAdjust, RenderTarget2D, targetTexture } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";

import type { PixiRender, SpatialAA } from "../src";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

const width = 129;
const height = 97;
// A 3:4:5 rotation with whole-pixel corners keeps silhouette samples off rasterization ties.
const tilt = { qz: Math.sqrt(0.1), qw: Math.sqrt(0.9) };

async function diagonal(antialias: boolean) {
  let mode: SpatialAA = "auto";
  const s = await makeApp(width, height, {
    graphics3D: true,
    antialias,
    aa: () => mode,
    deband: false,
  });
  const { app, world, render } = s;
  try {
    world.setField(s.camera, Camera2D, "active", false);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const panel = world.spawn();
    addTransform3D(world, panel, {
      ...tilt,
      x: 1 / height,
      y: 1 / height,
      scaleX: 160 / height,
      scaleY: 80 / height,
    });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "basic", color: 0xffffff });
    s.sprite("white", 10, 8, 10, 4, 3);
    await Effect.runPromise(s.assets.whenLoaded());
    const measure = () => {
      render.requestFrameDiagnostic();
      app.frame(0);
      const diagnostic = render.consumeFrameDiagnostic()!;
      const passes = diagnostic.passes.map((p) => p.id);
      const { samples, intermediateBytes, resolves, resolveBytes } =
        diagnostic.resources!.views[0]!;
      const quality = diagnostic.spatial!.views[0]!.quality!;
      return {
        samples,
        resolves,
        resolveBytes,
        intermediateBytes,
        passes,
        compiled: diagnostic.stats.programsCompiled,
        quality,
      };
    };
    render.setQuality("high");
    await Effect.runPromise(render.prepare());
    const first = measure();
    const initial = await s.pixels();
    if (antialias) {
      check(
        "auto leaves a 4x view on the direct path",
        first.samples === 4 && first.quality.aa === "msaa" && first.passes.join() === "world3D,ui",
        first,
      );
      const reader = world.spawn();
      addTransform3D(world, reader, { z: 1, scaleX: 0.1, scaleY: 0.1 });
      world.add(reader, Primitive3D, { kind: "plane" });
      world.add(reader, Surface3D, {
        kind: "basic",
        color: 0x808080,
        alphaMode: "blend",
        blend: BlendMode.Multiply,
      });
      const silhouette = (image: typeof initial) =>
        image.all().filter((_, i) => {
          const pixel = i >> 2;
          return Math.abs((pixel % width) - 64) > 4 || Math.abs(Math.floor(pixel / width) - 48) > 4;
        });
      const baseline = silhouette(initial);
      const captureReader = async () => {
        const cost = measure();
        const image = await s.pixels();
        const unaffected = silhouette(image).every((v, i) => v === baseline[i]);
        return { ...cost, unaffected, color: image.at(64, 48) };
      };
      const multiply = await captureReader();
      world.set(reader, Surface3D, { blend: BlendMode.Subtract });
      const subtract = await captureReader();
      const front = world.spawn();
      addTransform3D(world, front, { z: 1.2, scaleX: 0.1, scaleY: 0.1 });
      world.add(front, Primitive3D, { kind: "plane" });
      world.add(front, Surface3D, {
        kind: "basic",
        color: 0x808080,
        alphaMode: "blend",
        blend: BlendMode.Multiply,
      });
      const overlap = await captureReader();
      world.destroyImmediate(front);
      world.setField(reader, Transform3D, "x", 10);
      const outside = await captureReader();
      check(
        "an off-camera destination reader releases its resolve image",
        outside.samples === first.samples &&
          outside.resolves === first.resolves &&
          outside.resolveBytes === first.resolveBytes &&
          outside.intermediateBytes === first.intermediateBytes &&
          outside.unaffected,
        { first, outside },
      );
      world.setField(reader, Transform3D, "x", 0);
      world.setField(reader, Primitive3D, "visible", false);
      const restored = measure();
      const bytes = width * height * 8;
      check(
        "successive readers share one image and see the previous resolved color",
        overlap.samples === 4 &&
          overlap.resolves === 3 &&
          overlap.unaffected &&
          close([overlap.color], [[114, 114, 114]]) &&
          first.resolveBytes === bytes &&
          restored.resolveBytes === bytes &&
          [multiply, subtract, overlap].every(
            (c) =>
              c.intermediateBytes === first.intermediateBytes + bytes &&
              c.resolveBytes === 2 * bytes,
          ) &&
          multiply.resolves === 2 &&
          subtract.resolves === 2 &&
          restored.resolves === 1 &&
          restored.intermediateBytes === first.intermediateBytes,
        { first, multiply, subtract, overlap, restored },
      );
      check(
        "destination readers preserve hardware MSAA and every unaffected silhouette pixel",
        [multiply, subtract, restored].every(
          (cost) =>
            cost.samples === 4 &&
            cost.quality.aa === "msaa" &&
            cost.passes.join() === first.passes.join(),
        ) &&
          multiply.unaffected &&
          subtract.unaffected &&
          close(
            [multiply.color, subtract.color],
            [
              [128, 128, 128],
              [229, 229, 229],
            ],
          ) &&
          initial.png === (await s.pixels()).png,
        { multiply, subtract, restored },
      );
      for (const forced of ["fxaa", "smaa"] as const) {
        mode = forced;
        const cost = measure();
        check(
          forced + " can be forced with hardware MSAA",
          cost.samples === 4 &&
            cost.quality.aa === forced &&
            cost.passes.includes(forced === "fxaa" ? "fxaa" : "smaaBlend") &&
            cost.intermediateBytes - first.intermediateBytes ===
              width * height * (forced === "fxaa" ? 4 : 10),
          cost,
        );
      }
      return;
    }
    const level = (data: Uint8ClampedArray) =>
      data.reduce((n, v, i) => n + Number(i % 4 === 0 && v > 0 && v < 255), 0);
    const smoothed = level(initial.all());
    shots["spatial-aa-smaa"] = initial.png;
    check(
      "single-sample edges receive three SMAA passes and intermediate coverage",
      first.samples === 1 &&
        first.compiled === 0 &&
        first.passes.join() === "world3D,smaaEdges,smaaWeights,smaaBlend,ui" &&
        smoothed > 100,
      { first, smoothed },
    );
    const repeat = measure();
    check(
      "SMAA repeats bit-for-bit without compiling again",
      repeat.compiled === 0 && (await s.pixels()).png === initial.png,
      repeat,
    );
    mode = "off";
    const off = measure();
    const plain = await s.pixels();
    shots["spatial-aa-off"] = plain.png;
    const plainEdges = level(plain.all());
    check(
      "off removes the passes and restores the binary edges",
      plainEdges === 0 && off.quality.aa === "off" && off.passes.join() === "world3D,ui",
      { off, plainEdges },
    );
    check(
      "the view charges display, edge and weight targets only while SMAA runs",
      first.intermediateBytes - off.intermediateBytes === width * height * (4 + 2 + 4) &&
        repeat.intermediateBytes === first.intermediateBytes &&
        render.renderResources().views[0]!.intermediateBytes === off.intermediateBytes,
      { first, repeat, off },
    );
    mode = "auto";
    world.add(camera, ColorAdjust, { saturation: 0 });
    for (const tier of ["low", "medium", "high"] as const) {
      render.setQuality(tier);
      const cost = measure();
      const image = await s.pixels();
      const filtered = level(image.all());
      const again = measure();
      const chain = tier === "low" ? "fxaa" : "smaaEdges,smaaWeights,smaaBlend";
      check(
        tier + " filters display color before UI with no frame history",
        cost.quality.requestedAA === "auto" &&
          cost.quality.tier === tier &&
          cost.quality.aa === (tier === "low" ? "fxaa" : "smaa") &&
          cost.passes.join() === "world3D,postStage0," + chain + ",ui" &&
          filtered > 100 &&
          again.compiled === 0 &&
          (await s.pixels()).png === image.png,
        { cost, filtered, again },
      );
      shots["spatial-aa-" + tier] = image.png;
      const positions = new Set<string>();
      const coverage = [];
      for (const offset of [0.25, 0.5, 0.75, 1]) {
        world.setField(camera, Transform3D, "x", (2 * offset) / height);
        app.frame(0);
        const moved = await s.pixels();
        positions.add(moved.png);
        coverage.push(level(moved.all()));
        if (offset === 0.5) shots["spatial-aa-moving-" + tier] = moved.png;
      }
      world.setField(camera, Transform3D, "x", 4);
      app.frame(0);
      const cut = await s.pixels();
      const empty = cut.at(64, 48);
      world.setField(camera, Transform3D, "x", 0);
      app.frame(0);
      check(
        tier + " smooths moving edges and returns to the same pose without a trail after a cut",
        positions.size > 1 &&
          coverage.every((count) => count > 100) &&
          empty.every((channel) => channel === 0) &&
          (await s.pixels()).png === image.png,
        { positions: positions.size, coverage, empty },
      );
    }
    world.remove(camera, ColorAdjust);
    // A UI backdrop switches the view from the canvas to a single-sample RGBA texture.
    let backdrop = false;
    (render as PixiRender).addSync(() => ({
      update() {},
      dispose() {},
      needsBackdropTarget: () => backdrop,
    }));
    await Effect.runPromise(render.prepare());
    backdrop = true;
    const offscreen = measure();
    check(
      "prepared SMAA handles a newly visible UI backdrop on the same frame",
      offscreen.compiled === 0 && (await s.pixels()).png === initial.png,
      offscreen,
    );
    await s.loseGpu();
    await Effect.runPromise(render.prepare());
    const recovered = measure();
    check(
      "the first restored SMAA frame has the same lookup tables and output",
      recovered.compiled === 0 && (await s.pixels()).png === initial.png,
      recovered,
    );
  } finally {
    s.dispose();
  }
}

async function targetCoverage() {
  let mode: SpatialAA = "fxaa";
  const s = await makeApp(192, 64, {
    graphics3D: true,
    aa: (view, destination) => (view.camera === camera && destination === texture ? mode : "off"),
  });
  const { app, world, assets, render } = s;
  const camera = world.spawn();
  const texture = targetTexture(assets, "coverage");
  try {
    render.setQuality("high");
    world.set(s.camera, Camera2D, { layerMask: 1 });
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, {
      order: -1,
      projection: "orthographic",
      height: 2,
      layerMask: 2,
    });
    world.add(camera, RenderTarget2D, { texture, width: 64, height: 64, clearAlpha: 0 });
    const panel = world.spawn();
    addTransform3D(world, panel, { ...tilt, scaleX: 1.25, scaleY: 0.625 });
    world.add(panel, Primitive3D, { kind: "plane", layer: 1 });
    world.add(panel, Surface3D, {
      kind: "basic",
      color: 0x808080,
      alphaMode: "blend",
      opacity: 0.5,
    });
    // Composite the same target over black and white to recover premultiplied RGB and coverage.
    s.sprite("white", 96, 32, 64, 64);
    for (const x of [32, 96]) s.sprite("target:coverage", x, 32, 64, 64);
    const inset = world.spawn();
    addTransform3D(world, inset, { z: 4 });
    world.add(inset, Camera3D, {
      order: 1,
      projection: "orthographic",
      height: 2,
      layerMask: 2,
      viewportX: 2 / 3,
      viewportWidth: 1 / 3,
      clearColor: 0xff0000,
    });
    s.sprite("white", 128, 8, 16, 6, 3, { tint: 0x0000ff });
    await Effect.runPromise(assets.whenLoaded());
    for (mode of ["fxaa", "smaa", "off"] as const) {
      render.requestFrameDiagnostic();
      app.frame(0);
      const diagnostic = render.consumeFrameDiagnostic()!;
      const passes = diagnostic.passes.map((p) => p.id);
      const views = diagnostic.resources!.views;
      const named = views.find((v) => v.view.destination === texture)!;
      const neighbor = views.find((v) => v.view.entity === inset)!;
      const bytes = { fxaa: 4, smaa: 10, off: 0 };
      check(
        mode + " charges only the selected 64px target for its filter",
        named.intermediateBytes - neighbor.intermediateBytes === 64 * 64 * bytes[mode],
        { named, neighbor },
      );
      const image = await s.pixels();
      shots["spatial-aa-target-" + mode] = image.png;
      const pixels = image.all();
      let mixed = 0;
      let maxError = 0;
      for (let y = 0; y < 64; y++) {
        for (let x = 0; x < 64; x++) {
          if (x >= 56 && y >= 5 && y < 11) continue;
          const offset = 4 * (192 * y + x);
          const black = pixels[offset]!;
          const white = pixels[offset + 4 * 64]!;
          const coverage = 255 - (white - black);
          if (coverage > 3 && coverage < 124) mixed++;
          maxError = Math.max(maxError, Math.abs(black - (coverage * 128) / 255));
        }
      }
      const expected =
        mode === "smaa"
          ? ["smaaEdges", "smaaWeights", "smaaBlend"]
          : mode === "off"
            ? []
            : ["fxaa"];
      const observed = passes.filter((id) => id === "fxaa" || id.startsWith("smaa"));
      check(
        mode + " filters only the selected camera target and preserves translucent grey edges",
        observed.join() === expected.join() &&
          (mode === "off" ? mixed === 0 : mixed > 45) &&
          maxError <= 2 &&
          close(
            [image.at(32, 32), image.at(96, 32), image.at(2, 2), image.at(66, 2)],
            [
              [64, 64, 64],
              [191, 191, 191],
              [0, 0, 0],
              [255, 255, 255],
            ],
          ),
        { mixed, maxError, passes, samples: [image.at(32, 32), image.at(96, 32)] },
      );
      check(
        mode + " preserves the separate viewport and sharp UI across its boundary",
        close(
          [image.at(129, 16), image.at(126, 8), image.at(130, 8)],
          [
            [255, 0, 0],
            [0, 0, 255],
            [0, 0, 255],
          ],
        ),
        [image.at(129, 16), image.at(126, 8), image.at(130, 8)],
      );
    }
  } finally {
    s.dispose();
  }
}

async function prepareTarget(tier: "high" | "low", selectedSamples?: 1 | 2 | 4) {
  const s = await makeApp(64, 64, {
    graphics3D: true,
    aa: "auto",
    antialias: selectedSamples !== undefined,
  });
  const { app, world, assets, render } = s;
  try {
    render.setQuality(tier);
    world.setField(s.camera, Camera2D, "active", false);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    // A declared asset can still be unloaded when the camera is prepared.
    const texture =
      tier === "low"
        ? assets.declare("texture", "target:delayed")
        : targetTexture(assets, "loaded");
    world.add(camera, RenderTarget2D, {
      texture,
      width: 64,
      height: 64,
      ...(selectedSamples && { samples: selectedSamples }),
    });
    const panel = world.spawn();
    addTransform3D(world, panel, tilt);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "basic", color: 0xffffff });
    await Effect.runPromise(assets.whenLoaded());
    const filter = tier === "low" ? "fxaa" : "smaaBlend";
    const phases = selectedSamples ? ["selected"] : ["startup", "recovery"];
    for (const phase of phases) {
      if (phase === "recovery") await s.loseGpu();
      if (phase === "selected") {
        const target = spatialViewsForPreparation(app, render.size).find(
          (entry) => entry.destination === texture,
        );
        if (!target || render.spatial.kind !== "rendered" || !render.spatial.warmupView)
          throw new Error("Missing named camera warmup");
        await Effect.runPromise(render.spatial.warmupView(target.view, texture));
      } else {
        await Effect.runPromise(phase === "startup" ? render.prepare("startup") : render.prepare());
      }
      await Effect.runPromise(assets.whenLoaded([texture]));
      render.requestFrameDiagnostic();
      app.frame(0);
      const diagnostic = render.consumeFrameDiagnostic()!;
      const passes = diagnostic.passes.map((p) => p.id);
      const compiled = diagnostic.stats.programsCompiled;
      const samples = diagnostic.resources!.views.find(
        (view) => view.view.destination === texture,
      )!.samples;
      const requested = selectedSamples ?? 1;
      // WebGPU and GL contexts without a 2x attachment use the 1x post-filter path.
      const fallback = requested === 2 && samples === 1;
      check(
        `${phase} prepares ${requested}x ${tier} target with ${samples}x effective sampling and ${samples === 1 ? filter : "MSAA"}`,
        render.displayedTarget(texture)?.camera === camera &&
          (samples === requested || fallback) &&
          passes.includes(filter) === (samples === 1) &&
          compiled === 0,
        { requested, samples, passes, compiled },
      );
    }
  } finally {
    s.dispose();
  }
}

async function prepareScreenCamera() {
  const s = await makeApp(64, 64, { graphics3D: true, aa: "off", deband: false });
  const { app, world, render } = s;
  try {
    render.setQuality("high");
    world.setField(s.camera, Camera2D, "active", false);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    world.add(camera, ColorAdjust, { enabled: false, saturation: 0 });
    const panel = world.spawn();
    addTransform3D(world, panel);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "basic", color: 0xff0000 });
    world.flush();
    const { view } = spatialViewsForPreparation(app, render.size)[0]!;
    if (render.spatial.kind !== "rendered" || !render.spatial.warmupView)
      throw new Error("Missing screen camera warmup");
    await Effect.runPromise(render.spatial.warmupView(view));
    const draw = async () => {
      const request = render.requestFrameDiagnostic();
      app.frame(0);
      const compiled = request.consume()!.stats.programsCompiled;
      const rgb = (await s.pixels("display")).at(32, 32);
      return { compiled, rgb };
    };
    const direct = await draw();
    world.setField(camera, ColorAdjust, "enabled", true);
    const graded = await draw();
    check(
      "selected screen warmup covers the direct output and its dormant display adjustment",
      direct.compiled === 0 &&
        graded.compiled === 0 &&
        direct.rgb[0]! > 200 &&
        direct.rgb[1]! < 10 &&
        graded.rgb[1]! > 30 &&
        Math.abs(graded.rgb[0]! - graded.rgb[1]!) <= 1,
      { direct, graded },
    );
  } finally {
    s.dispose();
  }
}

async function prepareBehindLoadingScreen() {
  let onSelect: (() => void) | undefined;
  const s = await makeApp(64, 64, {
    graphics3D: true,
    aa: () => {
      if (onSelect) queueMicrotask(onSelect);
      onSelect = undefined;
      return "auto";
    },
  });
  const { app, world, assets, render } = s;
  try {
    world.setField(s.camera, Camera2D, "active", false);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    world.add(camera, ColorAdjust, { saturation: 0 });
    render.setQuality("high");
    const texture = targetTexture(assets, "preparing");
    world.add(camera, RenderTarget2D, { texture, width: 64, height: 64 });
    await Effect.runPromise(assets.whenLoaded());
    // Delay publication until the device and its offscreen targets have been replaced.
    const device = s.devices.at(-1);
    if (device) {
      const compile = device.createRenderPipelineAsync;
      device.createRenderPipelineAsync = async (descriptor) => {
        const pipeline = await compile.call(device, descriptor);
        if (Array.from(descriptor.fragment?.targets ?? [])[0]?.format === "rgba16float") {
          await s.loseGpu();
        }
        return pipeline;
      };
      try {
        await Effect.runPromise(render.prepare("startup"));
      } finally {
        device.createRenderPipelineAsync = compile;
      }
      check(
        "a pipeline returning after device loss leaves the replacement renderer ready",
        s.devices.at(-1) !== device && render.backend === "webgpu",
        render.deviceGeneration,
      );
    }
    let presents = 0;
    const showLoadingScreen = () => {
      world.setField(camera, Camera3D, "active", false);
      world.setField(s.camera, Camera2D, "active", true);
      for (let i = 0; i < 65; i++) {
        app.frame(0);
        presents += render.lastFramePresents;
      }
      world.setField(s.camera, Camera2D, "active", false);
      world.setField(camera, Camera3D, "active", true);
    };
    // Keep presenting past pool expiry once during camera effects, then again when
    // the selected filter yields to the browser for its first asynchronous compile.
    onSelect = showLoadingScreen;
    await Effect.runPromise(
      render.prepare("startup", () => {
        if (presents === 0) showLoadingScreen();
      }),
    );
    render.requestFrameDiagnostic();
    app.frame(0);
    const diagnostic = render.consumeFrameDiagnostic()!;
    const compiled = diagnostic.stats.programsCompiled;
    const passes = diagnostic.passes.map((p) => p.id);
    check(
      "a long loading screen keeps the pending post and AA pipelines ready for the first draw",
      presents === 130 &&
        render.displayedTarget(texture)?.camera === camera &&
        passes.includes("smaaEdges") &&
        compiled === 0,
      { presents, passes, compiled },
    );
  } finally {
    s.dispose();
  }
}

export async function spatialAA() {
  await diagonal(false);
  await diagonal(true);
  await targetCoverage();
  await prepareTarget("high");
  await prepareTarget("low");
  await prepareTarget("high", 1);
  await prepareTarget("low", 1);
  await prepareTarget("high", 2);
  await prepareTarget("high", 4);
  await prepareScreenCamera();
  await prepareBehindLoadingScreen();
}
