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
} from "@takten/render";
import { addTransform3D } from "@takten/transform";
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
  const source = Promise.withResolvers<string>();
  const s = await makeApp(64, 64, {
    graphics3D: true,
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
  const s = await makeApp(128, 64, {
    graphics3D: true,
    antialias,
    aa: (_, destination) => (destination === undefined ? "fxaa" : "off"),
  });
  const { world, assets, render } = s;
  try {
    render.setQuality(antialias ? "high" : "low");
    const named = world.spawn();
    const texture = targetTexture(assets, "grade");
    addTransform3D(world, named);
    world.add(named, Camera3D, { clearColor: 0x4080c0 });
    world.add(named, RenderTarget2D, { texture, width: 64, height: 64 });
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
    world.add(eye, Environment3D, { toneMapping: "neutral", exposure: 0.5 });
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
    world.set(eye, Bloom, { threshold: 0.5 });
    const admitted = frame(s).spatial!.views[0]!.quality!.effects[0]!;
    const visible = (await s.pixels()).at(47, 32);
    check(
      "an LDR view explains a clipped threshold and draws the first reachable one",
      clipped.status === "skipped" &&
        clipped.reason === "hdr" &&
        admitted.status === "applied" &&
        absent[0]! <= 2 &&
        visible[0]! > 10,
      { clipped, admitted, absent, visible },
    );
  } finally {
    s.dispose();
  }
}

export async function spatialOptics() {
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
