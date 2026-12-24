import { vfxMaterialValues, type VfxShader } from "@takten/animation/vfx";
import { Camera2D, Camera3D } from "@takten/camera";
import { bindParticles3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  BlendMode,
  surfaceHandle,
  RenderTarget2D,
  targetTexture,
  type SurfaceProgram,
} from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { compileParticleProgram, Particles, particlesPlugin } from "@takten/particles";
import { pixiParticles } from "../src/index";
import { configureLogging, ringSink } from "@takten/log";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_SHIELD: SurfaceProgram & VfxShader;
declare const TEST_SHARED_SPATIAL: SurfaceProgram;
declare const TEST_PATTERN: SurfaceProgram;
declare const TEST_LENS: SurfaceProgram;
declare const TEST_BLEND: SurfaceProgram;

export async function spatialBlends() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, render, assets } = s;
  try {
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    world.set(s.camera, Camera2D, { layerMask: 1 });
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, {
      order: -1,
      projection: "orthographic",
      height: 1,
      layerMask: 2,
      clearColor: 0x808080,
    });
    world.add(camera, RenderTarget2D, {
      texture: targetTexture(assets, "blends"),
      width: 64,
      height: 64,
      clearAlpha: 0,
    });
    s.sprite("white", 96, 32, 64, 64);
    for (const x of [32, 96]) s.sprite("target:blends", x, 32, 64, 64);
    const source = world.spawn();
    addTransform3D(world, source);
    world.add(source, Primitive3D, { kind: "plane", layer: 1 });
    world.add(source, Surface3D, { shader: surfaceHandle(TEST_BLEND), alphaMode: "blend" });
    const input = spatial.bindUniforms({ world: "game", entity: source }, TEST_BLEND);
    await Effect.runPromise(assets.whenLoaded());
    // Composite the same transparent picture over black and white to measure both RGB and coverage.
    for (const b of [1, 0.5]) {
      world.setField(camera, RenderTarget2D, "clearAlpha", b);
      const a = 0.5,
        S = 0.125,
        D = b * ((128 / 255 + 0.055) / 1.055) ** 2.4;
      const rgb = [
        S + D * (1 - a),
        S + D,
        S * D + S * (1 - b) + D * (1 - a),
        S + D - S * D,
        D * (1 - a),
        Math.max(0, D - S),
      ];
      for (const mode of Object.values(BlendMode)) {
        const coverage = mode === BlendMode.Erase ? b * (1 - a) : a + b * (1 - a);
        const linear = Math.min(1, rgb[mode]! / coverage);
        const encoded = linear < 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055;
        const expected = [0, 1].map((bg) => {
          const value = Math.round(255 * (encoded * coverage + bg * (1 - coverage)));
          return [value, value, value];
        });
        for (const sourceAlpha of ["straight", "premultiplied"] as const) {
          world.set(source, Surface3D, { blend: mode, sourceAlpha });
          const value = sourceAlpha === "straight" ? S / a : S;
          input.commit({ uniforms: { ink: [value, value, value, a] } });
          s.frame();
          const image = await s.pixels();
          const actual = [image.at(32, 32), image.at(96, 32)];
          check(`spatial blend ${mode} ${sourceAlpha} over alpha ${b}`, close(actual, expected), {
            actual,
            expected,
          });
        }
      }
    }
  } finally {
    s.dispose();
  }
}

export async function spatialLenses() {
  const s = await makeApp(640, 320, {
    graphics3D: true,
    antialias: true,
    plugins: [particlesPlugin(), pixiParticles()],
  });
  const { world, render } = s;
  try {
    const spatial = render.spatial;
    if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    function plane(x: number, y: number, z: number, color: number) {
      const entity = world.spawn();
      addTransform3D(world, entity, { x, y, z, scaleX: 2 });
      world.add(entity, Primitive3D, { kind: "plane" });
      world.add(entity, Surface3D, { kind: "basic", color });
      return entity;
    }
    plane(-1, 0.5, -2, 0xff0000);
    plane(-1, -0.5, -2, 0x00ff00);
    const background = plane(1, 0.5, -2, 0x0000ff);
    plane(1, -0.5, -2, 0xffffff);
    const lenses = Array.from({ length: 10 }, (_, index) => {
      const id = plane(0, 0, index * 0.01, 0);
      world.set(id, Surface3D, {
        shader: surfaceHandle(TEST_LENS),
        alphaMode: "blend",
        color: 0xffffff,
        sourceAlpha: "premultiplied",
        wrapU: "repeat",
        wrapV: "repeat",
      });
      spatial
        .bindUniforms({ world: "game", entity: id }, TEST_LENS)
        .commit({ time: 0, uniforms: { shift: [0.25, 0] } });
      return id;
    });
    s.sprite("white", 280, 120, 16, 16, 3, { tint: 0xff00ff });
    const map = s.assets.texture("quad");
    await Effect.runPromise(s.assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    function frame() {
      render.requestFrameDiagnostic();
      s.frame();
      return render.consumeFrameDiagnostic()?.spatial?.views[0]?.captures;
    }
    const count = frame();
    const p = await s.pixels();
    shots["spatial-lenses"] = p.png;
    const samples = [p.at(240, 120), p.at(240, 200), p.at(280, 120), p.at(80, 120)];
    check(
      "ten lenses share completed color and depth before the HUD",
      count === 1 &&
        close(samples, [
          [0, 0, 255],
          [255, 255, 255],
          [255, 0, 255],
          [255, 0, 0],
        ]),
      { count, samples },
    );
    world.setField(background, Transform3D, "x", 1.75);
    const moved = frame();
    const next = (await s.pixels()).at(240, 120);
    check(
      "all lenses read the moving background this frame",
      moved === 1 && close([next], [[0, 0, 0]]),
      { moved, next },
    );
    world.setField(background, Transform3D, "x", 1);
    for (const id of lenses) world.setField(id, Transform3D, "x", 30);
    const culled = frame();
    check("offscreen consumers release the capture", culled === 0, culled);
    const shell = lenses[0]!;
    world.set(shell, Transform3D, { x: 0, scaleX: 1.8, scaleY: 1.8, scaleZ: 1.8 });
    world.setField(shell, Primitive3D, "kind", "sphere");
    const age = 0.63;
    const impact = (step: number, elapsed: number, direction: number[]) => ({
      name: "impact",
      key: step,
      step,
      occurrence: 0,
      time: age - elapsed,
      age: elapsed,
      values: { direction, strength: 1 },
    });
    world.set(shell, Surface3D, {
      shader: surfaceHandle(TEST_SHIELD),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial.bindUniforms({ world: "game", entity: shell }, TEST_SHIELD).commit({
      map,
      ...vfxMaterialValues(TEST_SHIELD, {
        age,
        parameters: { layers: [1, 1, 1, 1], radius: 1.25 },
        events: [impact(27, 0.18, [0, 0, 1]), impact(35, 0.05, [0, 0.6, 0.8])],
      }),
    });
    await Effect.runPromise(render.prepare());
    const active = frame();
    const hit = await s.pixels();
    shots["spatial-shield"] = hit.png;
    const front = hit.at(420, 120);
    check("the authored shield draws a bright wave on the shell", active === 1 && front[1]! > 100, {
      active,
      front,
    });
    world.setField(shell, Primitive3D, "kind", "plane");
    world.set(shell, Transform3D, { z: -1.5, scaleX: 2, scaleY: 1 });
    world.set(shell, Surface3D, {
      shader: surfaceHandle(TEST_LENS),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial
      .bindUniforms({ world: "game", entity: shell }, TEST_LENS)
      .commit({ time: 0, uniforms: { shift: [0.25, 0] } });
    for (const projection of ["orthographic", "perspective"] as const) {
      const inset = projection === "perspective";
      world.set(camera, Camera3D, {
        projection,
        near: inset ? 1 : 0.05,
        far: 25,
        fovY: 0.36,
        viewportX: inset ? 0.5 : 0,
        viewportY: inset ? 0.5 : 0,
        viewportWidth: inset ? 0.5 : 1,
        viewportHeight: inset ? 0.5 : 1,
      });
      const captures = frame();
      const sample = (await s.pixels()).at(inset ? 440 : 240, inset ? 220 : 120);
      check(
        `${projection} half-unit fade after resize`,
        captures === 1 && close([sample], [[188, 0, 188]]),
        { captures, sample },
      );
    }
    world.set(camera, Camera3D, {
      projection: "orthographic",
      viewportX: 0,
      viewportY: 0,
      viewportWidth: 1,
      viewportHeight: 1,
    });
    const second = world.spawn();
    addTransform3D(world, second, { z: 4 });
    world.add(second, Camera3D, {
      order: 1,
      projection: "perspective",
      near: 1,
      far: 25,
      fovY: 0.36,
      viewportX: 0.5,
      viewportY: 0.5,
      viewportWidth: 0.5,
      viewportHeight: 0.5,
    });
    render.requestFrameDiagnostic();
    s.frame();
    const views = render.consumeFrameDiagnostic()?.spatial?.views;
    const both = await s.pixels();
    const fades = [both.at(240, 120), both.at(440, 220)];
    check(
      "two simultaneous cameras use their own capture and projection",
      views?.length === 2 &&
        views.every((view) => view.captures === 1) &&
        close(fades, [
          [188, 0, 188],
          [188, 0, 188],
        ]),
      { views, fades },
    );
    const third = world.spawn();
    addTransform3D(world, third, { z: 4 });
    world.add(third, Camera3D, { order: 2, projection: "orthographic", height: 2 });
    for (const tier of ["low", "high"] as const) {
      render.setQuality(tier);
      render.requestFrameDiagnostic();
      s.frame();
      const cameras = render.consumeFrameDiagnostic()?.spatial?.views;
      const last = cameras?.find((view) => view.camera === third);
      check(
        tier + " tier admits scene inputs per view and keeps ordinary geometry visible",
        cameras?.length === 3 &&
          last !== undefined &&
          last.draws > 0 &&
          (tier === "low"
            ? last.captures === 0 && !!last.skippedSceneInputs?.length
            : last.captures === 1 && !last.skippedSceneInputs),
        cameras,
      );
    }
    world.destroyImmediate(third);
    render.setQuality("auto");
    world.setField(shell, Primitive3D, "visible", false);
    world.set(camera, Camera3D, { near: 0.05, far: 50 });
    const plume = s.app.get(Particles).programScene();
    const play = plume.play(
      "plume",
      compileParticleProgram({
        emitters: [
          {
            id: "smoke",
            capacity: 1,
            lifetime: 2,
            bursts: [{ at: 0, count: 1 }],
            spawn: [
              { id: "start", write: "position", value: { x: 0, y: 0, z: -1.5 } },
              { id: "motion", write: "velocity", value: { x: 0, y: 0, z: -1 } },
            ],
          },
        ],
      }),
    );
    const release = bindParticles3D(s.app, play.view("smoke"), [
      {
        kind: "billboard",
        size: { x: 2, y: 1, z: 1 },
        material: { shader: TEST_LENS, uniforms: { shift: [0.25, 0] } },
      },
    ]);
    for (const [time, scale, color] of [
      [0, 0.5, [188, 0, 188]],
      [0.25, 0.25, [237, 0, 110]],
      [0.75, 0.25, [255, 0, 0]],
    ] as const) {
      world.set(second, Camera3D, { viewportWidth: scale, viewportHeight: scale });
      plume.sample(time);
      render.requestFrameDiagnostic();
      s.frame();
      const captures = render.consumeFrameDiagnostic()?.spatial?.views.map((v) => v.captures);
      const picture = await s.pixels();
      const colors = [picture.at(240, 120), picture.at(320 + 240 * scale, 160 + 120 * scale)];
      check(
        `soft billboard crossing a wall at ${time}s in both views`,
        captures?.join() === "1,1" && close(colors, [[...color], [...color]]),
        { colors, captures },
      );
    }
    release();
    plume.cancel();
    world.setField(shell, Primitive3D, "visible", true);
    world.setField(second, Camera3D, "active", false);
    world.set(shell, Surface3D, {
      shader: surfaceHandle(TEST_SHARED_SPATIAL),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial.bindUniforms({ world: "game", entity: shell }, TEST_SHARED_SPATIAL).commit({
      time: 0,
      map,
      uniforms: { intensity: 1, progress: 0, flow: 0 },
    });
    const shared = frame();
    const sharedImage = await s.pixels();
    const mapped = [sharedImage.at(200, 100), sharedImage.at(360, 100)];
    check(
      "the shared particle material samples local UV on a spatial primitive",
      shared === 0 &&
        close(mapped, [
          [255, 0, 0],
          [0, 255, 0],
        ]),
      { shared, mapped },
    );
    world.set(shell, Surface3D, {
      shader: surfaceHandle(TEST_PATTERN),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial
      .bindUniforms({ world: "game", entity: shell }, TEST_PATTERN)
      .commit({ time: 0, map, uniforms: {} });
    const uncaptured = frame();
    const repeated = await s.pixels();
    const tiles = [repeated.at(200, 100), repeated.at(360, 100), repeated.at(200, 140)];
    check(
      "repeated material texture uses local UV without capture",
      uncaptured === 0 &&
        close(tiles, [
          [255, 0, 0],
          [255, 0, 0],
          [0, 0, 255],
        ]),
      { tiles, uncaptured },
    );
    let rejected = "";
    try {
      spatial
        .bindUniforms({ world: "game", entity: shell }, TEST_PATTERN)
        .commit({ time: NaN, map, uniforms: {} });
    } catch (error) {
      rejected = String(error);
    }
    const retained = frame();
    check(
      "a bad uniform preserves the previously accepted material",
      rejected.includes("pattern.shader.wgsl") &&
        rejected.includes("time") &&
        retained === 0 &&
        close([(await s.pixels()).at(200, 100)], [[255, 0, 0]]),
      { rejected, retained },
    );
    world.set(shell, Surface3D, { shader: 0, alphaMode: "opaque", color: 0 });
    const particles = s.app.get(Particles);
    const sparks = particles.effects.inline({
      max: 2,
      lifetime: 1,
      loop: false,
      bursts: [{ at: 0, count: 2 }],
      speed: 0,
      scale: 16,
    });
    particles.burst(sparks, { x: 60, y: 80, layer: 3, tint: 0x00ffff });
    const idle = frame();
    const spark = (await s.pixels()).at(60, 80);
    check(
      "ordinary sparks need no opaque capture",
      idle === 0 && spark[1]! > 200 && spark[2]! > 200,
      { idle, spark },
    );
    const feedback = targetTexture(s.assets, "feedback");
    world.add(camera, RenderTarget2D, { texture: feedback, width: 64, height: 64 });
    world.set(shell, Surface3D, {
      shader: surfaceHandle(TEST_PATTERN),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial
      .bindUniforms({ world: "game", entity: shell }, TEST_PATTERN)
      .commit({ time: 0, map: feedback, uniforms: {} });
    const log = ringSink();
    configureLogging({ level: "warning", sinks: [log] });
    try {
      const error = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "self sampling fails during preparation with the material and target",
        /target.*pattern.shader.wgsl.*transparent.*itself/.test(error.detail),
        error.detail,
      );
      const later = targetTexture(s.assets, "later");
      world.set(second, Camera3D, { active: true, layerMask: 2 });
      world.add(second, RenderTarget2D, { texture: later, width: 64, height: 64 });
      world.set(shell, Surface3D, {
        shader: surfaceHandle(TEST_PATTERN),
        alphaMode: "blend",
        color: 0xffffff,
        sourceAlpha: "premultiplied",
        wrapU: "repeat",
        wrapV: "repeat",
      });
      spatial
        .bindUniforms({ world: "game", entity: shell }, TEST_PATTERN)
        .commit({ time: 0, map: later, uniforms: {} });
      const forward = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "a material reading a later view fails before drawing",
        /target.*pattern.shader.wgsl.*transparent.*later.*target/.test(forward.detail),
        forward.detail,
      );
      world.setField(camera, Camera3D, "layerMask", 1);
      const reverse = plane(0, 0, 0, 0);
      world.setField(reverse, Primitive3D, "layer", 1);
      world.set(reverse, Surface3D, {
        shader: surfaceHandle(TEST_PATTERN),
        alphaMode: "blend",
        color: 0xffffff,
        sourceAlpha: "premultiplied",
        wrapU: "repeat",
        wrapV: "repeat",
      });
      spatial
        .bindUniforms({ world: "game", entity: reverse }, TEST_PATTERN)
        .commit({ time: 0, map: feedback, uniforms: {} });
      const cycle = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "a material cycle names both links before drawing",
        /cycle.*target.*pattern.shader.wgsl.*target.*pattern.shader.wgsl.*target/.test(
          cycle.detail,
        ),
        cycle.detail,
      );
    } finally {
      configureLogging({ level: "warning" });
    }
  } finally {
    s.dispose();
  }
}

export async function spatialMaterialError() {
  const s = await makeApp(64, 64, { graphics3D: true });
  const { world, render } = s;
  try {
    const spatial = render.spatial;
    if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const shell = world.spawn();
    addTransform3D(world, shell, {});
    world.add(shell, Primitive3D, { kind: "plane" });
    const map = s.assets.texture("quad");
    await Effect.runPromise(s.assets.whenLoaded());
    const invalid = {
      ...TEST_PATTERN,
      sourceHash: "invalid-sample",
      fragment: TEST_PATTERN.fragment.replace("return map(", "return invalidSample("),
      wgsl: TEST_PATTERN.wgsl!.replace("return map(", "return invalidSample("),
    };
    world.add(shell, Surface3D, {
      shader: surfaceHandle(invalid),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial
      .bindUniforms({ world: "game", entity: shell }, invalid)
      .commit({ time: 0, map, uniforms: {} });
    configureLogging({ level: "warning", sinks: [ringSink()] });
    try {
      const failure = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "a driver-rejected expression names its backend, authored file and line",
        failure.detail.toLowerCase().includes(render.backend) &&
          failure.detail.includes("scratch/pattern.shader.wgsl:3"),
        failure.detail,
      );
      const badGraph = {
        ...TEST_SHIELD,
        sourceHash: "invalid-rim",
        fragment: TEST_SHIELD.fragment.replace("0.68;", "invalidRimGain;"),
        wgsl: TEST_SHIELD.wgsl!.replace("0.68;", "invalidRimGain;"),
      };
      world.set(shell, Surface3D, {
        shader: surfaceHandle(badGraph),
        alphaMode: "blend",
        color: 0xffffff,
        sourceAlpha: "premultiplied",
        wrapU: "repeat",
        wrapV: "repeat",
      });
      spatial.bindUniforms({ world: "game", entity: shell }, badGraph).commit({
        map,
        ...vfxMaterialValues(badGraph, {
          age: 0,
          parameters: { layers: [1, 1, 1, 1], radius: 1.25 },
          events: [],
        }),
      });
      const graphFailure = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "a driver-rejected graph names its backend, composition and offending node",
        graphFailure.detail.toLowerCase().includes(render.backend) &&
          graphFailure.detail.includes("shield.vfx.json") &&
          graphFailure.detail.includes("definitions.shield.nodes.rimGain"),
        graphFailure.detail,
      );
      world.set(shell, Surface3D, {
        shader: surfaceHandle(TEST_PATTERN),
        alphaMode: "blend",
        color: 0xffffff,
        sourceAlpha: "premultiplied",
        wrapU: "repeat",
        wrapV: "repeat",
      });
      spatial
        .bindUniforms({ world: "game", entity: shell }, TEST_PATTERN)
        .commit({ time: 0, map, uniforms: {} });
      await Effect.runPromise(render.prepare());
      s.frame();
      const recovered = (await s.pixels()).at(20, 20);
      check(
        "the next valid material prepares and displays on the same device",
        close([recovered], [[255, 0, 0]]),
        recovered,
      );
    } finally {
      configureLogging({ level: "warning" });
    }
  } finally {
    s.dispose();
  }
}
