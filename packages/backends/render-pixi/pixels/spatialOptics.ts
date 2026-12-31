import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import { Environment3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  Bloom,
  ColorAdjust,
  DepthOfField,
  Pixelate,
  PostShader,
  RenderTarget2D,
  Tonemap,
  Vignette,
  targetTexture,
  shaderHandle,
  type ShaderDef,
  screenRay3D,
} from "@takten/render";
import { setText, Text2D, textPlugin } from "@takten/text";
import { pixiText } from "../src/index";
import { addTransform, addTransform3D, ChildOf, Transform2D } from "@takten/transform";
import { Effect } from "effect";
import { imageAt, SWAP_SHADER } from "./images";
import { check, close, shots } from "./report";
import { makeApp, type Scene } from "./scene";

function frame({ render, app }: Scene) {
  render.requestFrameDiagnostic();
  app.frame(0);
  return render.consumeFrameDiagnostic()!;
}

// The vertical field at one metre spans half a metre. The camera sees a red
// foreground panel against alternating blue and black stripes four metres away.
const projection = { fovY: 2 * Math.atan(0.25), near: 0.2, far: 12 };
const lens = { focusDistance: 1, aperture: 0.5, maxBlurRadius: 6 };
function focusChart({ world }: Scene, width: number, height: number) {
  const panel = (x: number, w: number, distance: number, color: number) => {
    const unit = (distance * 0.5) / height;
    const id = world.spawn();
    addTransform3D(world, id, {
      z: -distance,
      x: (x + w / 2 - width / 2) * unit,
      scaleX: w * unit,
      scaleY: height * unit,
    });
    world.add(id, Primitive3D, { kind: "plane" });
    world.add(id, Surface3D, { kind: "basic", color });
  };
  panel(width / 4, width / 4, 1, 0xff0000);
  for (let x = 0; x < width; x += 8) panel(x, 4, 4, 0x0000ff);
}

async function rackFocus() {
  const width = 128,
    height = 96;
  const s = await makeApp(width, height, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, projection);
    world.add(eye, DepthOfField, lens);
    focusChart(s, width, height);
    await Effect.runPromise(render.prepare("startup"));
    const nearFrame = frame(s);
    const near = await s.pixels();
    shots["spatial-optics-near"] = near.png;
    const pixel = 4 * (48 * width + 63);
    const edge = Array.from(near.all().subarray(pixel, pixel + 3));
    const soft = [near.at(89, 48)[2]!, near.at(93, 48)[2]!];
    const view = nearFrame.spatial!.views[0]!;
    check(
      "a sharp foreground blocks defocused background light up to its last pixel",
      view.quality?.effects[0]?.status === "applied" &&
        view.captures === 0 &&
        close([edge], [[255, 0, 0]]) &&
        soft[0]! < 245 &&
        soft[1]! > 30,
      { edge, soft, quality: view.quality, captures: view.captures },
    );
    world.set(eye, DepthOfField, { focusDistance: 4 });
    const farFrame = frame(s);
    const far = await s.pixels();
    shots["spatial-optics-far"] = far.png;
    const spread = [far.at(65, 48)[0]!, far.at(72, 48)[0]!];
    const sharp = [far.at(89, 48), far.at(93, 48)];
    check(
      "changing the focus plane sharpens the chart and bounds the near disc in physical pixels",
      spread[0]! > 30 &&
        spread[1] === 0 &&
        close(sharp, [
          [0, 0, 255],
          [0, 0, 0],
        ]) &&
        farFrame.stats.programsCompiled === 0,
      { spread, sharp, compiled: farFrame.stats.programsCompiled },
    );
    world.set(eye, DepthOfField, { maxBlurRadius: 0 });
    const off = frame(s);
    const delta = nearFrame.spatial!.targetBytes - off.spatial!.targetBytes;
    check(
      "zero radius releases exactly one single-sample lens image",
      delta === width * height * (view.quality!.hdr ? 8 : 4) &&
        off.spatial!.views[0]!.quality?.effects.length === 0 &&
        (await s.pixels()).at(65, 48)[0] === 0,
      { delta, quality: view.quality },
    );
    world.set(eye, DepthOfField, lens);
    world.set(eye, Camera3D, { projection: "orthographic", height: 0.5 });
    const orthographic = frame(s).spatial!.views[0]!.quality!.effects[0]!;
    world.set(eye, Camera3D, { projection: "perspective" });
    render.setQuality("low");
    const low = frame(s).spatial!.views[0]!.quality!.effects[0]!;
    check(
      "projection and quality exclusions explain the first changed frame",
      orthographic.status === "skipped" &&
        orthographic.reason === "orthographic" &&
        low.status === "skipped" &&
        low.reason === "tier",
      { orthographic, low },
    );
    render.setQuality("high");
    frame(s);
    const again = await s.pixels();
    await s.loseGpu();
    await Effect.runPromise(render.prepare());
    const recovered = frame(s);
    check(
      "a restored camera reproduces the original image and resource bill",
      again.png === near.png &&
        (await s.pixels()).png === near.png &&
        recovered.spatial!.targetBytes === nearFrame.spatial!.targetBytes,
      [nearFrame.spatial!.targetBytes, recovered.spatial!.targetBytes],
    );
  } finally {
    s.dispose();
  }
}

async function competingViews() {
  const s = await makeApp(320, 64, { graphics3D: true, antialias: true, aa: "auto" });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("medium");
    const eyes = [];
    for (let i = 0; i < 5; i++) {
      const eye = world.spawn();
      addTransform3D(world, eye);
      world.add(eye, Camera3D, { ...projection, viewportX: i / 5, viewportWidth: 1 / 5, order: i });
      world.add(eye, DepthOfField, lens);
      world.add(eye, ColorAdjust, { tint: 0x80ffff });
      eyes.push(eye);
    }
    focusChart(s, 64, 64);
    const report = frame(s);
    const views = report.spatial!.views;
    const expected = await s.pixels();
    const shaded = eyes.map((_, i) => expected.at(64 * i + 45, 32)[2]!);
    const over = views[4]!.quality!.effects;
    check(
      "four MSAA cameras share their own resolved depth and only the fifth drops its lens",
      views
        .slice(0, 4)
        .every((v) => v.quality?.aa === "msaa" && v.quality.effects[0]?.status === "applied") &&
        over[0]?.status === "skipped" &&
        over[0].reason === "depth" &&
        over[1]?.status === "applied" &&
        shaded.slice(0, 4).every((value) => value === shaded[0] && value > 30) &&
        shaded[4] === 0 &&
        close([expected.at(280, 32)], [[128, 0, 0]]) &&
        (await s.pixels()).png === expected.png,
      { shaded, over, bytes: report.resources!.views.map((v) => v.intermediateBytes) },
    );
    world.set(eyes[0]!, DepthOfField, { enabled: false });
    const next = frame(s);
    const admitted = await s.pixels();
    check(
      "retiring the first lens admits the last on its next refresh",
      next.spatial!.views[4]?.quality?.effects[0]?.status === "applied" &&
        next.spatial!.targetBytes === report.spatial!.targetBytes &&
        admitted.at(45, 32)[2] === 0 &&
        admitted.at(301, 32)[2] === shaded[0],
      { first: admitted.at(45, 32), last: admitted.at(301, 32) },
    );
  } finally {
    s.dispose();
  }
}

async function stripAndCoverage() {
  const s = await makeApp(128, 64, {
    graphics3D: true,
    textureFilter: "nearest",
    images(path) {
      if (path !== "identity") return imageAt(path);
      const identity = imageAt("lut")!;
      for (let i = 0; i < identity.data.length; i++) {
        if (i % 4 !== 3) identity.data[i] = 255 - identity.data[i]!;
      }
      return identity;
    },
  });
  const { world, render, assets } = s;
  try {
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 3 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, order: -1 });
    const texture = targetTexture(assets, "table");
    world.add(eye, RenderTarget2D, { texture, width: 64, height: 64, clearAlpha: 0 });
    for (const [x, opacity, color] of [
      [-0.4, 0.25, 0xff005b],
      [0.4, 1, 0x11ff51],
    ] as const) {
      const panel = world.spawn();
      addTransform3D(world, panel, { x, scaleX: 0.75, scaleY: 0.8 });
      world.add(panel, Primitive3D, { kind: "plane" });
      world.add(panel, Surface3D, { kind: "basic", color, alphaMode: "blend", opacity });
    }
    // Two copies of the same texture over black and white expose lost or doubled alpha.
    s.sprite("white", 96, 32, 64, 64);
    for (const x of [32, 96]) s.sprite("target:table", x, 32, 64, 64);
    s.sprite("white", 64, 8, 16, 6, 3, { tint: 0x0000ff });
    const identity = assets.texture("identity");
    await Effect.runPromise(assets.whenLoaded());
    const lut = assets.declare("texture", "lut");
    world.add(eye, ColorAdjust, { lut });
    const pending = frame(s).spatial!.views[0]!.quality!.effects[0]!;
    assets.texture("lut");
    await Effect.runPromise(assets.whenLoaded([lut]));
    const first = frame(s);
    const inverted = await s.pixels();
    const colors = [
      inverted.at(19, 32),
      inverted.at(83, 32),
      inverted.at(45, 32),
      inverted.at(109, 32),
      inverted.at(4, 5),
      inverted.at(68, 14),
      inverted.at(64, 8),
    ];
    shots["spatial-optics-strip"] = inverted.png;
    check(
      "a newly loaded strip interpolates both outer rows and blue slices on a nearest sampler",
      pending.status === "skipped" &&
        pending.reason === "loading" &&
        first.spatial!.views[0]!.quality!.effects[0]?.status === "applied" &&
        close(colors, [
          [0, 64, 41],
          [191, 255, 232],
          [238, 0, 174],
          [238, 0, 174],
          [0, 0, 0],
          [255, 255, 255],
          [0, 0, 255],
        ]),
      { pending, colors },
    );
    world.set(eye, RenderTarget2D, { everyFrames: 0 });
    world.set(eye, ColorAdjust, { lutStrength: 0.5 });
    const held = frame(s).spatial!.views[0]!;
    const frozen = await s.pixels();
    world.set(eye, RenderTarget2D, { everyFrames: 1 });
    frame(s);
    const half = await s.pixels();
    const partial = [half.at(19, 32), half.at(83, 32)];
    check(
      "held output retains the last table and the next refresh mixes it in linear light",
      !held.refreshed &&
        !held.quality &&
        frozen.png === inverted.png &&
        close(partial, [
          [47, 47, 33],
          [238, 238, 224],
        ]),
      { held: held.refreshed, partial },
    );
    world.set(eye, ColorAdjust, { lutStrength: 0 });
    frame(s);
    const zero = await s.pixels();
    const before = [zero.at(19, 32), zero.at(45, 32)];
    world.set(eye, ColorAdjust, { lut: identity, lutStrength: 1 });
    frame(s);
    const plain = await s.pixels();
    const after = [plain.at(19, 32), plain.at(45, 32)];
    check(
      "identity and zero-strength strips preserve the original colors and coverage",
      close(before, [
        [64, 0, 23],
        [17, 255, 81],
      ]) && close(before, after),
      { before, after },
    );
    world.set(eye, ColorAdjust, { lut: assets.texture("white") });
    let failure = "";
    try {
      s.app.frame(0);
    } catch (error) {
      failure = String(error);
    }
    check(
      "an invalid strip identifies the owning camera and texture",
      failure.includes("camera " + eye) &&
        failure.includes("ColorAdjust.lut texture " + assets.texture("white")),
      failure,
    );
  } finally {
    s.dispose();
  }
}

async function displayOrder() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, assets, render } = s;
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const lut = assets.texture("lut");
    for (const i of [0, 1]) {
      const eye = world.spawn();
      addTransform3D(world, eye);
      world.add(eye, Camera3D, {
        order: i,
        viewportX: i / 2,
        viewportWidth: 0.5,
        clearColor: 0xffffff,
      });
      world.add(eye, ColorAdjust, { lut, order: 1 });
      world.add(eye, Vignette, { order: 2 * i, strength: 1, radius: 0.5, color: 0xff0000 });
    }
    await Effect.runPromise(assets.whenLoaded());
    frame(s);
    const image = await s.pixels();
    shots["spatial-optics-vignette"] = image.png;
    const first = image.at(2, 2);
    const second = image.at(66, 2);
    check(
      "moving a red vignette across an inverse LUT changes cyan corners to red in the same frame",
      first[0]! < 3 &&
        first[1]! > 150 &&
        first[2]! > 150 &&
        second[0]! > 230 &&
        second[1]! < 3 &&
        second[2]! < 3 &&
        close(
          [image.at(32, 32), image.at(96, 32)],
          [
            [0, 0, 0],
            [0, 0, 0],
          ],
        ),
      { first, second },
    );
  } finally {
    s.dispose();
  }
}

async function pendingPostShader() {
  let deband = true;
  const source = Promise.withResolvers<string>();
  const s = await makeApp(64, 64, {
    graphics3D: true,
    deband: () => deband,
    platform: { fetchText: () => Effect.promise(() => source.promise) },
  });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { clearColor: 0x0000ff });
    world.add(eye, Pixelate);
    const shader = assets.declare("shader", "swap.shader.json");
    world.add(eye, PostShader, { order: 10, shader, params: [1] });
    world.add(eye, Vignette, { strength: 1, color: 0x00ff00 });
    await Effect.runPromise(render.prepare("startup"));
    const first = frame(s);
    const image = await s.pixels("display");
    const corner = image.at(2, 2);
    const center = image.at(32, 32);
    const passes = first.passes.map((pass) => pass.id);
    const compiled = first.stats.programsCompiled;
    const effects = first.spatial!.views[0]!.quality!.effects;
    check(
      "a pending shader leaves its vignette ready on the first pixelated frame",
      compiled === 0 &&
        passes.join() === "world3D,postStage0,postStage1" &&
        effects.some(
          (e) => e.kind === "shader" && e.status === "skipped" && e.reason === "loading",
        ) &&
        corner[1]! > 230 &&
        close([center], [[0, 0, 255]]),
      { corner, center, compiled, passes, effects },
    );
    world.set(eye, Pixelate, { enabled: false });
    world.set(eye, Vignette, { enabled: false });
    world.add(eye, Environment3D, { toneMapping: "aces" });
    await Effect.runPromise(render.prepare());
    const only = frame(s);
    check(
      "a pending shader on its own keeps the camera's display output ready",
      only.stats.programsCompiled === 0,
      { compiled: only.stats.programsCompiled, passes: only.passes.map((pass) => pass.id) },
    );
    world.remove(eye, Environment3D);
    // The shader is still loading. Its fallback copy receives an already encoded image.
    render.setQuality("low");
    world.set(eye, Camera3D, { clearColor: 0x808080 });
    for (const enabled of [false, true]) {
      deband = enabled;
      world.set(eye, PostShader, { enabled: false });
      frame(s);
      const direct = await s.pixels("display");
      world.set(eye, PostShader, { enabled: true });
      frame(s);
      const pending = await s.pixels("display");
      check(
        "a pending display program preserves the camera transfer with debanding " + enabled,
        pending.png === direct.png,
        { pending: pending.at(32, 32), direct: direct.at(32, 32) },
      );
    }
    render.setQuality("high");
    world.set(eye, Camera3D, { clearColor: 0x0000ff });
    world.set(eye, Pixelate, { enabled: true });
    world.set(eye, Vignette, { enabled: true });
    source.resolve(JSON.stringify(SWAP_SHADER));
    await Effect.runPromise(assets.whenLoaded([shader]));
    await Effect.runPromise(render.prepare());
    const loaded = frame(s);
    const after = await s.pixels("display");
    check(
      "the loaded shader swaps the center and keeps the same vignette",
      loaded.stats.programsCompiled === 0 &&
        after.at(2, 2)[1]! > 230 &&
        close([after.at(32, 32)], [[255, 0, 0]]),
      { compiled: loaded.stats.programsCompiled, corner: after.at(2, 2), center: after.at(32, 32) },
    );
    world.set(eye, PostShader, { scale: 0.5 });
    await Effect.runPromise(render.prepare());
    const scaled = frame(s);
    const sizes = scaled.passes.map((p) => [p.width, p.height]);
    const result = await s.pixels("display");
    check(
      "scaled display shader runs at half resolution before the full-size transfer",
      scaled.stats.programsCompiled === 0 &&
        sizes.join() === "64,64,64,64,32,32,64,64" &&
        close([result.at(32, 32)], [[255, 0, 0]]),
      { sizes, compiled: scaled.stats.programsCompiled },
    );
  } finally {
    s.dispose();
  }
}

async function prepareColorAdjust(enabled: boolean) {
  const s = await makeApp(64, 64, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { clearColor: 0x4080c0 });
    world.add(eye, ColorAdjust, { enabled });
    await Effect.runPromise(render.prepare("startup"));
    const idle = frame(s);
    const plain = (await s.pixels("display")).at(32, 32);
    world.set(eye, ColorAdjust, { enabled: true, contrast: 1.2 });
    const first = frame(s);
    const adjusted = (await s.pixels("display")).at(32, 32);
    const compiled = [idle.stats.programsCompiled, first.stats.programsCompiled];
    const passes = [idle, first].map((d) => d.passes.map((pass) => pass.id).join());
    check(
      (enabled ? "neutral" : "disabled") +
        " ColorAdjust costs no draw and prepares the first contrast change",
      compiled.every((n) => n === 0) &&
        passes[0] === "world3D" &&
        passes[1] === "world3D,postStage0" &&
        close(
          [plain, adjusted],
          [
            [64, 128, 192],
            [37, 128, 202],
          ],
        ),
      { compiled, passes, plain, adjusted },
    );
    if (!enabled) {
      world.set(eye, ColorAdjust, { enabled: false, contrast: 1, tonemap: Tonemap.Reinhard });
      await Effect.runPromise(render.prepare());
      world.set(eye, ColorAdjust, { enabled: true });
      const mapped = frame(s);
      const rgb = (await s.pixels("display")).at(32, 32);
      check(
        "an explicitly disabled tone curve prepares without a color pass",
        mapped.stats.programsCompiled === 0 &&
          mapped.passes.length === 1 &&
          close([rgb], [[62, 118, 161]]),
        { compiled: mapped.stats.programsCompiled, passes: mapped.passes.map((p) => p.id), rgb },
      );
    }
  } finally {
    s.dispose();
  }
}

async function prepareExposureChain() {
  const s = await makeApp(64, 64, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { clearColor: 0x4080c0 });
    world.add(eye, Pixelate);
    world.add(eye, ColorAdjust, { exposure: -1 });
    world.add(eye, Vignette, { enabled: false, strength: 1, color: 0x00ff00 });
    await Effect.runPromise(render.prepare("startup"));
    const idle = frame(s);
    world.set(eye, Vignette, { enabled: true });
    const first = frame(s);
    const image = await s.pixels("display");
    const corner = image.at(2, 2);
    const center = image.at(32, 32);
    const compiled = [idle.stats.programsCompiled, first.stats.programsCompiled];
    check(
      "a camera using only exposure prepares the pixelated vignette without a display adjustment",
      compiled.every((n) => n === 0) && corner[1]! > 230 && close([center], [[44, 92, 140]]),
      { compiled, corner, center },
    );
  } finally {
    s.dispose();
  }
}

async function prepareDisplayTargets(antialias: boolean) {
  let selected: "both" | "screen" | "target" = "both";
  const s = await makeApp(128, 64, {
    graphics3D: true,
    antialias,
    deband: (_, destination) =>
      selected === "both" || selected === (destination === undefined ? "screen" : "target"),
    aa: (_, destination) => (destination === undefined ? "fxaa" : "off"),
  });
  const { world, assets, render } = s;
  try {
    render.setQuality(antialias ? "high" : "low");
    const named = world.spawn();
    const texture = targetTexture(assets, "grade");
    addTransform3D(world, named);
    world.add(named, Camera3D, { clearColor: 0x4080c0 });
    world.add(named, RenderTarget2D, {
      texture,
      width: 64,
      height: 64,
      samples: antialias ? 4 : 1,
    });
    world.add(named, ColorAdjust, { enabled: false });
    s.sprite("target:grade", 32, 32, 64, 64);
    const inset = world.spawn();
    addTransform3D(world, inset);
    world.add(inset, Camera3D, {
      clearColor: 0x4080c0,
      order: 1,
      viewportX: 0.5,
      viewportWidth: 0.5,
    });
    world.add(inset, Pixelate);
    // An empty shader slot never separates Pixelate from the color operations it can absorb.
    world.add(inset, PostShader, { order: 10 });
    world.add(inset, ColorAdjust);
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    world.set(named, ColorAdjust, { enabled: true, contrast: 1.2 });
    world.set(inset, ColorAdjust, { saturation: 0 });
    const first = frame(s);
    const image = await s.pixels("display");
    const colors = [image.at(32, 32), image.at(96, 32)];
    const passes = first.passes.map((pass) => pass.id);
    const compiled = first.stats.programsCompiled;
    const samples = first.spatial!.views.map((view) => view.quality!.samples);
    check(
      (antialias ? "4x" : "single-sample") + " views prepare both named and FXAA post outputs",
      compiled === 0 &&
        samples.length === 2 &&
        samples.every((n) => n === (antialias ? 4 : 1)) &&
        passes.filter((id) => id.startsWith("postStage")).length === 2 &&
        passes.includes("fxaa") &&
        close(colors, [
          [37, 128, 202],
          [125, 125, 125],
        ]),
      { colors, compiled, passes, samples },
    );
    const both = image.all();
    for (const output of ["screen", "target"] as const) {
      selected = output;
      frame(s);
      const pixels = (await s.pixels("display")).all();
      let changed = 0;
      let stable = true;
      for (let i = 0; i < pixels.length; i++) {
        if (pixels[i] === both[i]) continue;
        const screen = (i / 4) % 128 >= 64;
        if (screen === (output === "screen")) stable = false;
        else changed++;
      }
      check(
        output + " debanding is independent of the other view on " + render.quality,
        stable && changed > 100,
        { stable, changed },
      );
    }
  } finally {
    s.dispose();
  }
}

async function highlightRange() {
  const s = await makeApp(192, 64, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    world.add(eye, Environment3D, { toneMapping: "linear", exposure: 0.5 });
    world.add(eye, Bloom, { threshold: 1, knee: 0, intensity: 0.45, spread: 0 });
    world.add(eye, ColorAdjust, { tonemap: Tonemap.Reinhard, exposure: -1 });
    for (const [x, emissiveIntensity] of [
      [-2, 4],
      [2, 0.85],
    ] as const) {
      const panel = world.spawn();
      addTransform3D(world, panel, { x, scaleX: 0.75, scaleY: 0.75 });
      world.add(panel, Primitive3D, { kind: "plane" });
      world.add(panel, Surface3D, {
        kind: "standard",
        color: 0,
        emissive: 0xffffff,
        emissiveIntensity,
      });
    }
    await Effect.runPromise(render.prepare("startup"));
    const first = frame(s);
    const dim = await s.pixels();
    const low = [dim.at(47, 32)[0]!, dim.at(145, 32)[0]!];
    world.set(eye, ColorAdjust, { exposure: 2 });
    frame(s);
    const bright = await s.pixels();
    shots["spatial-optics-bloom"] = bright.png;
    const high = [bright.at(47, 32)[0]!, bright.at(145, 32)[0]!];
    check(
      "only the 4.0 patch seeds a halo at threshold 1 before either combined exposure",
      first.spatial!.views[0]!.quality!.hdr &&
        low[0]! > 15 &&
        high[0]! > low[0]! + 15 &&
        low[1]! <= 2 &&
        high[1]! <= 2,
      { low, high, quality: first.spatial!.views[0]!.quality },
    );
    render.setQuality("low");
    world.set(eye, ColorAdjust, { tonemap: Tonemap.None, exposure: 0 });
    const clipped = frame(s).spatial!.views[0]!.quality!.effects[0]!;
    const absent = (await s.pixels()).at(47, 32);
    world.set(eye, Bloom, { ldrThreshold: 0.5 });
    const report = frame(s).spatial!.views[0]!.quality!;
    const admitted = report.effects[0]!;
    const visible = (await s.pixels()).at(47, 32);
    check(
      "an LDR view explains a clipped threshold and draws the first reachable one",
      clipped.status === "skipped" &&
        clipped.reason === "hdr" &&
        report.hdrUnavailable === true &&
        admitted.status === "applied" &&
        absent[0]! <= 2 &&
        visible[0]! > 10,
      { clipped, admitted, absent, visible },
    );
  } finally {
    s.dispose();
  }
}

declare const TEST_SCENE_FILTER: ShaderDef<{ gain: "float"; bias: "vec3" }>;
declare const TEST_SCENE_ROOF: ShaderDef;

async function qualifyHdr() {
  const s = await makeApp(64, 64, { graphics3D: true, spatialHdr: false });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera);
    world.add(camera, Camera3D);
    world.add(camera, Bloom, { threshold: 1, ldrThreshold: 0.5, requireHdr: true });
    render.setQuality("high");
    const failure = await Effect.runPromise(Effect.flip(render.prepare("startup")));
    check(
      "mandatory HDR fails preparation on a linear RGBA8 target profile",
      String(failure).includes("hdrUnavailable"),
      String(failure),
    );
    world.set(camera, Bloom, { requireHdr: false });
    await Effect.runPromise(render.prepare("startup"));
    const quality = frame(s).spatial!.views[0]!.quality!;
    check(
      "an LDR target profile admits the authored fallback on high",
      quality.hdrUnavailable === true && quality.effects[0]?.status === "applied",
      quality,
    );
  } finally {
    s.dispose();
  }
}

async function retainedCamera() {
  const s = await makeApp(256, 256, { graphics3D: true });
  const { app, world, render, assets } = s;
  const stop = render.collectStats();
  try {
    const camera = world.spawn();
    addTransform3D(world, camera);
    world.add(camera, Camera3D, { clearColor: 0x4080cc });
    const texture = targetTexture(assets, "stable");
    world.add(camera, RenderTarget2D, { texture });
    const shader = shaderHandle(assets, SWAP_SHADER);
    world.add(camera, PostShader, { shader, params: [1] });
    s.sprite("target:stable", 128, 128, 64, 64);
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    for (let i = 0; i < 65; i++) app.frame(0);
    const baseline = render.renderResources();
    const snapshot = world.snapshot();
    let maxWrites = 0;
    let copies = 0;
    for (let i = 0; i < 600; i++) {
      app.frame(0);
      const view = render.renderResources().views.find((v) => v.view.destination === texture)!;
      maxWrites = Math.max(maxWrites, view.passes);
      copies += view.opaqueCopies;
    }
    const warmed = render.renderResources();
    check(
      "600 warmed spatial target frames retain framebuffers and use two graph writes",
      maxWrites === 2 &&
        copies === 0 &&
        baseline.framebuffers.created === warmed.framebuffers.created &&
        baseline.framebuffers.released === warmed.framebuffers.released,
      { maxWrites, copies, before: baseline.framebuffers, after: warmed.framebuffers },
    );
    for (let i = 0; i < 50; i++) {
      world.set(camera, RenderTarget2D, { width: 128 });
      app.frame(0);
      world.destroyImmediate(camera);
      app.frame(0);
      world.restore(snapshot);
      app.frame(0);
    }
    for (let i = 0; i < 65; i++) app.frame(0);
    const after = render.renderResources();
    check(
      "50 spatial resize, retirement and restore cycles return to warmed physical counts",
      after.targets.live === baseline.targets.live &&
        after.framebuffers.live === baseline.framebuffers.live,
      {
        targets: [baseline.targets, after.targets],
        framebuffers: [baseline.framebuffers, after.framebuffers],
      },
    );
  } finally {
    stop();
    s.dispose();
  }
}

async function tierCoverage() {
  const s = await makeApp(192, 64, { graphics3D: true });
  const { world, assets, render } = s;
  try {
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 2 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    const texture = targetTexture(assets, "coverage");
    world.add(eye, RenderTarget2D, { texture, width: 64, height: 64, clearAlpha: 0 });
    // 8-bit sRGB encodings of 0.006, 0.18 and 0.85 linear.
    const codes = [18, 118, 237];
    for (const [column, code] of codes.entries()) {
      for (const [row, opacity] of [0, 0.25, 1].entries()) {
        const id = world.spawn();
        addTransform3D(world, id, {
          x: (column - 1) * 0.625,
          y: (1 - row) * 0.625,
          scaleX: 0.5,
          scaleY: 0.5,
        });
        world.add(id, Primitive3D, { kind: "plane" });
        world.add(id, Surface3D, {
          kind: "basic",
          color: code * 0x010101,
          alphaMode: "blend",
          opacity,
        });
      }
    }
    s.sprite("white", 96, 32, 64, 64);
    s.sprite("target:coverage", 32, 32, 64, 64);
    const rotated = s.sprite("target:coverage", 96, 32, 64, 64);
    const flipped = s.sprite("target:coverage", 160, 32, 64, 64);
    world.set(rotated, Transform2D, { rotation: Math.PI / 2 });
    world.set(flipped, Transform2D, { scaleX: -1 });
    s.app.stepN(2);
    await Effect.runPromise(assets.whenLoaded());
    for (const tier of ["high", "medium", "low"] as const) {
      render.setQuality(tier);
      frame(s);
      const image = await s.pixels("display");
      let dark = 0,
        ordinary = 0;
      for (const [column, code] of codes.entries()) {
        for (const [row, alpha] of [0, 0.25, 1].entries()) {
          const x = 12 + 20 * column;
          const y = 12 + 20 * row;
          const values = [image.at(x, y), image.at(128 - y, x), image.at(192 - x, y)];
          for (const [index, channels] of values.entries()) {
            const expected = code * alpha + (index === 1 ? 255 * (1 - alpha) : 0);
            const diff = Math.max(...channels.map((channel) => Math.abs(channel - expected)));
            if (column === 0 && alpha > 0) dark = Math.max(dark, diff);
            else ordinary = Math.max(ordinary, diff);
          }
        }
      }
      world.set(eye, RenderTarget2D, { everyFrames: 0 });
      frame(s);
      const held = await s.pixels("display");
      check(
        tier +
          " preserves rotated, mirrored and held premultiplied gray at zero, quarter and full coverage",
        ordinary <= 3 && dark <= 6.46 && held.png === image.png,
        { dark, ordinary, held: held.png === image.png },
      );
      world.set(eye, RenderTarget2D, { everyFrames: 1 });
    }
  } finally {
    s.dispose();
  }
}

async function spatialScale() {
  const platform = {
    createCanvas: (width: number, height: number) =>
      Object.assign(document.createElement("canvas"), { width, height }),
    loadFont: () => Effect.succeed(""),
    fetchText: () => Effect.succeed(""),
  };
  const s = await makeApp(128, 64, {
    graphics3D: true,
    dpr: 2,
    plugins: [textPlugin({ platform }), pixiText()],
  });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 2 });
    world.add(camera, Camera3D, { clearColor: 0x4080c0 });
    const label = world.spawn();
    addTransform(world, label, { x: 32, y: 16 });
    world.add(label, Text2D, { layer: 3, size: 14, color: 0xffffff });
    setText(world, label, "Roof");
    s.app.stepN(2);
    frame(s);
    const bounds = (data: Uint8ClampedArray) => {
      let left = 128,
        top = 64,
        right = -1,
        bottom = -1;
      for (let y = 0; y < 64; y++)
        for (let x = 0; x < 128; x++) {
          if (data[4 * (128 * y + x)]! < 180) continue;
          left = Math.min(left, x);
          top = Math.min(top, y);
          right = Math.max(right, x);
          bottom = Math.max(bottom, y);
        }
      return [left, top, right, bottom];
    };
    const before = bounds((await s.pixels("display")).all());
    const view = render.views[0]!;
    if (render.spatial.kind !== "rendered" || !render.spatial.resolution || view.kind !== "3d")
      throw new Error("missing spatial resolution");
    const initial = screenRay3D(view, 73, 35);
    const hash = world.stateHash();
    const ref = { world: "game" as const, seat: 0, entity: camera };
    render.spatial.resolution(ref, { mode: "fixed", scale: 0.5, maxDpr: 2, maxPixels: 4_200_000 });
    const reduced = frame(s).resources!.views[0]!;
    const current = render.views[0]!;
    const image = await s.pixels("display");
    const after = bounds(image.all());
    check(
      "world scaling preserves screen label bounds",
      before[0]! < before[2]! && before[1]! < before[3]! && before.join() === after.join(),
      { before, after },
    );
    check(
      "world scaling preserves logical rays, UI density, color and simulation state",
      current.kind === "3d" &&
        JSON.stringify(screenRay3D(current, 73, 35)) === JSON.stringify(initial) &&
        render.size.pixelRatio === 2 &&
        world.stateHash() === hash &&
        reduced.physicalWidth === 128 &&
        reduced.physicalHeight === 64 &&
        close([image.at(70, 40)], [[64, 128, 192]]),
      { reduced, pixel: image.at(70, 40), size: render.size },
    );
    render.spatial.resolution(ref);
    const original = frame(s).resources!.views[0]!;
    check(
      "clearing the policy restores the original physical view",
      original.physicalWidth === 256 && original.physicalHeight === 128,
      original,
    );
  } finally {
    s.dispose();
  }
}

async function namedSamples() {
  const s = await makeApp(128, 64, { graphics3D: true, dpr: 2, aa: "auto" });
  const { world, render, assets } = s;
  try {
    render.setQuality("high");
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 2 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, order: -1 });
    const texture = targetTexture(assets, "sampled");
    world.add(camera, RenderTarget2D, {
      texture,
      width: 64,
      height: 64,
      samples: 4,
      clearAlpha: 0,
    });
    const shader = shaderHandle(assets, TEST_SCENE_ROOF);
    const reader = world.spawn();
    world.relate(reader, ChildOf, camera);
    world.add(reader, PostShader, { camera, shader, stage: "scene", enabled: false });
    const panel = world.spawn();
    addTransform3D(world, panel);
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, {
      kind: "basic",
      color: 0x808080,
      opacity: 0.5,
      alphaMode: "blend",
    });
    s.sprite("white", 96, 32, 64, 64);
    for (const x of [32, 96]) s.sprite("target:sampled", x, 32, 64, 64);
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    const read = () => frame(s).resources!.views.find((v) => v.view.destination === texture)!;
    const first = read();
    const image = await s.pixels("display");
    world.set(camera, RenderTarget2D, { everyFrames: 0 });
    world.set(panel, Surface3D, { color: 0xff0000 });
    const held = read();
    const frozen = await s.pixels("display");
    world.set(camera, RenderTarget2D, { everyFrames: 1 });
    world.set(reader, PostShader, { enabled: true });
    const depth = read();
    world.set(reader, PostShader, { enabled: false });
    world.set(panel, Surface3D, { color: 0x808080 });
    await s.loseGpu();
    await Effect.runPromise(render.prepare());
    const restored = read();
    const again = await s.pixels("display");
    const colors = [image.at(32, 32), image.at(96, 32), again.at(32, 32), again.at(96, 32)];
    check(
      "two consumers share one 4x resolve and held coverage survives recovery",
      [first, depth, restored].every(
        (v) =>
          v.samples === 4 && v.resolves === 1 && v.physicalWidth === 64 && v.opaqueCopies === 0,
      ) &&
        held.resolves === 0 &&
        frozen.png === image.png &&
        close(colors, [
          [64, 64, 64],
          [191, 191, 191],
          [64, 64, 64],
          [191, 191, 191],
        ]),
      { first, depth, held, restored, colors },
    );
  } finally {
    s.dispose();
  }
}

async function sceneEntries() {
  const s = await makeApp(64, 64, { graphics3D: true });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { clearColor: 0 });
    const shader = shaderHandle(assets, TEST_SCENE_FILTER);
    const add = (order: number) => {
      const child = world.spawn();
      world.relate(child, ChildOf, eye);
      world.add(child, PostShader, { camera: eye, stage: "scene", order, shader, params: [0.25] });
      return child;
    };
    const first = add(1);
    const last = add(2);
    if (render.spatial.kind !== "rendered") throw new Error("missing renderer");
    const writer = render.spatial.bindUniforms({ world: "game", entity: first }, TEST_SCENE_FILTER);
    writer.set("gain", 1);
    writer.set("bias", [1, 0, 0]);
    writer.commit();
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const read = async () => {
      const report = frame(s);
      const image = await s.pixels("display");
      return { rgb: image.at(32, 32), bytes: report.spatial!.targetBytes };
    };
    const dim = await read();
    world.set(first, PostShader, { order: 3 });
    const red = await read();
    writer.set("bias", [0, 1, 0]);
    const pending = await read();
    writer.commit();
    writer.commit();
    const green = await read();
    world.set(last, PostShader, { enabled: false });
    const single = await read();
    check(
      "two scene entries share a shader, order independently and publish only committed values",
      close(
        [dim.rgb, red.rgb, pending.rgb, green.rgb, single.rgb],
        [
          [137, 0, 0],
          [255, 0, 0],
          [255, 0, 0],
          [0, 255, 0],
          [0, 255, 0],
        ],
      ) && dim.bytes - single.bytes === 64 * 64 * 8,
      { dim, red, pending, green, single },
    );
    writer.release();
    world.set(first, PostShader, { params: [1, 0, 1, 0] });
    const inline = await read();
    let stale = "";
    try {
      writer.commit();
    } catch (error) {
      stale = String(error);
    }
    check(
      "a released writer returns to the equivalent static parameters and rejects a stale commit",
      inline.rgb.join() === single.rgb.join() &&
        stale.includes(String(first)) &&
        stale.includes("stale"),
      { inline, single, stale },
    );
  } finally {
    s.dispose();
  }
}

async function roofProjection(dpr: number) {
  const s = await makeApp(128, 64, { graphics3D: true, dpr });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const shader = shaderHandle(assets, TEST_SCENE_ROOF);
    const eyes = [];
    for (const i of [0, 1]) {
      const eye = world.spawn();
      eyes.push(eye);
      addTransform3D(world, eye, { z: 2 });
      world.add(eye, Camera3D, {
        projection: i ? "orthographic" : "perspective",
        fovY: 2 * Math.atan(0.5),
        height: 2,
        viewportX: i / 2,
        viewportWidth: 0.5,
        order: i,
      });
      world.add(eye, PostShader, { shader, stage: "scene", scale: 0.5 });
    }
    const roof = world.spawn();
    addTransform3D(world, roof, { y: 0.25 });
    world.add(roof, Primitive3D, { kind: "plane" });
    world.add(roof, Surface3D, { kind: "basic" });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare("startup"));
    const first = frame(s);
    const p = await s.pixels("display");
    const colors = [0, 64].flatMap((x) => [p.at(x + 20, 14), p.at(x + 32, 54)]);
    for (const eye of eyes) world.set(eye, PostShader, { enabled: false });
    const off = frame(s);
    check(
      "split perspective and orthographic depth reproject at half scale, DPR " + dpr,
      close(colors, [
        [255, 255, 0],
        [0, 0, 255],
        [255, 255, 0],
        [0, 0, 255],
      ]) &&
        first.spatial!.targetBytes - off.spatial!.targetBytes === 2 * 32 * 32 * dpr * dpr * 8 &&
        off.spatial!.views.every((view) => view.captures === 0),
      { colors, bytes: [first.spatial!.targetBytes, off.spatial!.targetBytes] },
    );
  } finally {
    s.dispose();
  }
}

async function displayDebanding() {
  let enabled = false;
  let aa: "off" | "fxaa" | "smaa" = "off";
  const s = await makeApp(96, 64, {
    graphics3D: true,
    transparent: true,
    aa: () => aa,
    deband: (view, destination) => view.camera === eye && destination === undefined && enabled,
  });
  const { world, render, app } = s;
  const eye = world.spawn();
  try {
    world.remove(s.camera, Camera2D);
    addTransform3D(world, eye, { z: 2 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, clearColor: 0 });
    world.add(eye, Pixelate, { size: 2 });
    for (const [x, opacity] of [
      [-1, 1],
      [0, 0.5],
    ] as const) {
      const panel = world.spawn();
      addTransform3D(world, panel, { x, scaleY: 2 });
      world.add(panel, Primitive3D, { kind: "plane" });
      world.add(panel, Surface3D, {
        kind: "basic",
        color: opacity === 1 ? 0x808080 : 0x00ff80,
        opacity,
        alphaMode: "blend",
      });
    }
    const read = async (dither: boolean) => {
      enabled = dither;
      app.frame(0);
      return (await s.pixels("display")).all();
    };
    for (const tier of ["high", "medium", "low"] as const) {
      render.setQuality(tier);
      for (const post of [false, true]) {
        world.setField(eye, Pixelate, "enabled", post);
        let direct: Uint8ClampedArray | undefined;
        for (const mode of ["off", "fxaa", "smaa"] as const) {
          aa = mode;
          const off = await read(false);
          const on = await read(true);
          const repeat = await read(true);
          const restored = await read(false);
          const values = new Set<number>();
          let changed = 0,
            bias = 0,
            invalid = 0;
          if (mode === "off") direct = on;
          for (let y = 4; y < 60; y++)
            for (let x = 4; x < 28; x++) {
              const i = (96 * y + x) * 4;
              values.add(off[i]!);
              const delta = on[i]! - off[i]!;
              changed += Number(delta !== 0);
              bias += delta;
              if (Math.abs(delta) > 1 || (!post && direct![i] !== on[i])) invalid++;
              const half = i + 32 * 4;
              if (
                on[half] !== 0 ||
                on[half + 1] !== 255 ||
                on[half + 3] !== off[half + 3] ||
                Math.abs(on[half + 3]! - 128) > 1 ||
                on[i + 64 * 4 + 3] !== 0
              )
                invalid++;
            }
          check(
            tier +
              " " +
              mode +
              (post ? " post" : " direct") +
              " dithers the 8-bit image once, keeps coverage and restores exact flat colors",
            values.size === 1 &&
              changed > 160 &&
              invalid === 0 &&
              Math.abs(bias) < 650 &&
              on.every((v, i) => v === repeat[i]) &&
              off.every((v, i) => v === restored[i]),
            { values: [...values], changed, bias, invalid, half: [...on.subarray(192, 196)] },
          );
        }
      }
    }
  } finally {
    s.dispose();
  }
}

async function emptyExposure() {
  const settings = { minEv: -3, maxEv: 2, speedUp: 3, speedDown: 3, snap: false };
  const s = await makeApp(32, 32, {
    graphics3D: true,
    transparent: true,
    autoExposure: settings,
    deband: false,
  });
  const { world, render, app } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 2 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 1, clearColor: 0 });
    const panel = world.spawn();
    addTransform3D(world, panel, { scaleX: 2, scaleY: 2 });
    world.add(panel, Primitive3D, { kind: "plane", visible: false });
    world.add(panel, Surface3D, { kind: "basic", color: 0x404040 });
    const draw = async (visible: boolean, snap: boolean, seconds: number) => {
      settings.snap = snap;
      world.setField(panel, Primitive3D, "visible", visible);
      app.frame(seconds);
      return (await s.pixels("display")).at(16, 16)[0]!;
    };
    await draw(false, true, 0);
    const neutral = await draw(true, false, 0);
    const metered = await draw(true, true, 0);
    await draw(false, false, 0.5);
    const held = await draw(true, false, 0);
    check(
      "zero coverage starts at neutral EV and preserves the last measured exposure",
      Math.abs(neutral - 64) <= 1 && Math.abs(metered - 118) <= 2 && held === metered,
      { neutral, metered, held },
    );
  } finally {
    s.dispose();
  }
}

async function adaptingExposure() {
  const settings = { minEv: -3, maxEv: 2, speedUp: 3, speedDown: 1, snap: false };
  let active = true;
  const s = await makeApp(65, 47, { graphics3D: true, autoExposure: () => active && settings });
  const { world, render, app } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye);
    world.add(eye, Camera3D, { clearColor: 0 });
    await Effect.runPromise(render.prepare("startup"));
    const first = frame(s);
    const pixel = async () => (await s.pixels("display")).at(32, 23)[0]!;
    const black = await pixel();
    if (render.backend === "webgl2") {
      // A 64² RGBA16F mip chain, two 1² histories and one full-size combine.
      const bytes = first.spatial!.views[0]!.targetBytes!.optics;
      check(
        "the GL meter uses only renderable RGBA16F targets including its mip chain",
        bytes === (5461 + 2 + 65 * 47) * 8,
        { bytes },
      );
    }
    world.set(eye, Camera3D, { clearColor: 0x404040 });
    frame(s);
    const held = await pixel();
    settings.snap = true;
    world.set(eye, Camera3D, { clearColor: 0xffffff });
    frame(s);
    const white = await pixel();
    check(
      "a black HDR view clamps to maxEv and a cut snaps straight to middle gray",
      black === 0 && Math.abs(held - 125) <= 2 && Math.abs(white - 118) <= 2,
      { black, held, white },
    );
    settings.snap = false;
    world.set(eye, Camera3D, { clearColor: 0x404040 });
    app.frame(0.2);
    const dim = await pixel();
    const replay = (await s.pixels()).at(32, 23)[0]!;
    app.frame(0.2);
    const brighter = await pixel();
    settings.snap = true;
    frame(s);
    const reset = await pixel();
    check(
      "adaptation advances once per display and a screenshot reuses its exposure",
      dim > 26 &&
        dim < brighter &&
        dim === replay &&
        brighter < reset &&
        Math.abs(reset - white) <= 2,
      { dim, replay, brighter, reset, white },
    );
    active = false;
    const off = frame(s);
    const original = await pixel();
    active = true;
    settings.snap = false;
    const restored = frame(s);
    const again = await pixel();
    check(
      "retiring and restoring the meter releases its history and resets the first frame",
      Math.abs(original - 64) <= 1 &&
        again === reset &&
        first.spatial!.targetBytes > off.spatial!.targetBytes &&
        restored.spatial!.targetBytes === first.spatial!.targetBytes,
      { original, again, reset, bytes: [first, off, restored].map((d) => d.spatial!.targetBytes) },
    );
    // The meter puts the uniform patch at 0.18. The two authored exposures cancel.
    world.add(eye, Environment3D, { toneMapping: "neutral", exposure: 0.5 });
    world.add(eye, ColorAdjust, { exposure: 1 });
    frame(s);
    const neutral = await pixel();
    world.set(eye, Environment3D, { toneMapping: "agx" });
    frame(s);
    const agx = await pixel();
    check(
      "the meter and both exposure controls precede one environment curve",
      Math.abs(neutral - 105) <= 2 && Math.abs(agx - 128) <= 2,
      { neutral, agx },
    );
  } finally {
    s.dispose();
  }
}

async function cubeGrading() {
  const grade = { lut: 0, intensity: 1 };
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(96, 32, { published, graphics3D: true, colorGrade: () => grade });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 3 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    for (const [x, color] of [
      [-2, 0xff0000],
      [0, 0x6688cc],
      [2, 0xffffff],
    ] as const) {
      const id = world.spawn();
      addTransform3D(world, id, { x });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, { kind: "basic", color });
    }
    grade.lut = assets.asset("lut3d", "grade16.cube");
    const rotated = assets.asset("lut3d", "grade32.cube");
    await Effect.runPromise(assets.whenLoaded([grade.lut, rotated]));
    await Effect.runPromise(render.prepare("startup"));
    const pixels = async () => {
      frame(s);
      const image = await s.pixels("display");
      return [16, 48, 80, 2].map((x) => image.at(x, 16));
    };
    const identity = await pixels();
    grade.lut = rotated;
    const permuted = await pixels();
    grade.intensity = 0.5;
    const half = await pixels();
    grade.intensity = 0;
    const plain = await pixels();
    check(
      "published 16³ and 32³ LUTs hit the endpoints and interpolate in linear light",
      identity.every((rgb, i) => rgb.every((v, k) => Math.abs(v - plain[i]![k]!) <= 1)) &&
        close(permuted, [
          [0, 255, 0],
          [204, 102, 136],
          [255, 255, 255],
          [0, 0, 0],
        ]) &&
        close([half[0]!], [[188, 188, 0]]) &&
        close(plain, [
          [255, 0, 0],
          [102, 136, 204],
          [255, 255, 255],
          [0, 0, 0],
        ]),
      { identity, permuted, half, plain },
    );
    // Doubling exposure puts blue above one before the mapped RGB is rotated to B, R, G.
    grade.intensity = 1;
    world.add(eye, Environment3D, { toneMapping: "neutral", exposure: 2 });
    const neutral = (await pixels())[1]!;
    world.set(eye, Environment3D, { toneMapping: "agx" });
    const agx = (await pixels())[1]!;
    world.add(eye, Vignette, { strength: 1, radius: 0.5 });
    const displayed = (await pixels())[1]!;
    await s.loseGpu();
    await Effect.runPromise(render.prepare());
    const restored = (await pixels())[1]!;
    check(
      "the 32³ LUT grades exposed PBR Neutral and AgX before display effects and after recovery",
      close(
        [neutral, agx, displayed, restored],
        [
          [245, 125, 164],
          [213, 154, 179],
          [213, 154, 179],
          [213, 154, 179],
        ],
      ),
      { neutral, agx, displayed, restored },
    );
  } finally {
    s.dispose();
  }
}

export async function spatialOptics() {
  await qualifyHdr();
  await retainedCamera();
  await tierCoverage();
  await spatialScale();
  await namedSamples();
  await sceneEntries();
  await roofProjection(1);
  await roofProjection(2);
  await displayDebanding();
  await emptyExposure();
  await adaptingExposure();
  await cubeGrading();
  await rackFocus();
  await competingViews();
  await stripAndCoverage();
  await displayOrder();
  await pendingPostShader();
  await prepareColorAdjust(false);
  await prepareColorAdjust(true);
  await prepareExposureChain();
  await prepareDisplayTargets(true);
  await prepareDisplayTargets(false);
  await highlightRange();
}
