import { vfxMaterialValues, type VfxShader } from "@takten/animation/vfx";
import type { AssetRegistry } from "@takten/assets";
import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import type { EntityId } from "@takten/ecs";
import {
  bindParticles3D,
  Environment3D,
  Light3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import {
  BlendMode,
  surfaceHandle,
  RenderTarget2D,
  targetTexture,
  type SurfaceProgram,
} from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { compileParticleProgram, Particles, particlesPlugin } from "@takten/particles";
import { Mesh, MeshBasicMaterial, PlaneGeometry } from "three";
import { pixiParticles, type PixiRender } from "../src/index";
import { gpuCaps } from "../src/gpuCaps";
import { configureLogging, ringSink } from "@takten/log";
import { Effect, Exit, Scope } from "effect";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_SHIELD: SurfaceProgram & VfxShader;
declare const TEST_SHARED_SPATIAL: SurfaceProgram;
declare const TEST_PATTERN: SurfaceProgram;
declare const TEST_DETAIL: SurfaceProgram;
declare const TEST_LAYERS: SurfaceProgram;
declare const TEST_SRGBA: SurfaceProgram;
declare const TEST_LENS: SurfaceProgram;
declare const TEST_BLEND: SurfaceProgram;
declare const TEST_SHADOW_RECEIVER: SurfaceProgram;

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
    const caps = gpuCaps(s.pixi.renderer()!, "web");
    const weighted = caps.halfFloatTargets && caps.drawBuffersIndexed;
    render.setQuality("high");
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
          if (mode === BlendMode.Normal) {
            world.setField(camera, Camera3D, "transparency", "wboit");
            if (b === 1 && sourceAlpha === "straight") await Effect.runPromise(render.prepare());
            render.requestFrameDiagnostic();
            s.frame();
            const view = render.consumeFrameDiagnostic()!.spatial!.views[0]!;
            const picture = await s.pixels("display");
            const colors = [picture.at(32, 32), picture.at(96, 32)];
            check(
              `weighted ${sourceAlpha} preserves RGB and coverage over alpha ${b}`,
              close(colors, expected) && view.targetBytes?.wboit === (weighted ? 64 * 64 * 9 : 0),
              { colors, expected, view },
            );
            world.setField(camera, Camera3D, "transparency", "sorted");
          }
        }
      }
    }
    const local = s.app.get(LocalCamera);
    const target = { destination: world.getField(camera, RenderTarget2D, "texture") };
    const range = {
      far: 10,
      horizonStart: 3,
      horizonEnd: 5,
      shadowFadeStart: 3,
      shadowDistance: 5,
      shadowStrength: 1,
    };
    world.setField(camera, RenderTarget2D, "clearAlpha", 0);
    world.set(source, Surface3D, { blend: BlendMode.Normal, sourceAlpha: "premultiplied" });
    input.commit({ uniforms: { ink: [1, 0, 0, 1] } });
    world.set(source, Transform3D, { scaleX: 12, scaleY: 12 });
    for (const projection of ["orthographic", "perspective"] as const) {
      world.set(camera, Camera3D, { projection, fovY: Math.PI / 3 });
      for (const [z, coverage] of [
        [2, 255],
        [0, 128],
        [-2, 0],
        [null, 255],
      ] as const) {
        local.setRange3D(camera, z === null ? null : range, target);
        world.setField(source, Transform3D, "z", z ?? -2);
        s.frame();
        const image = await s.pixels();
        const actual = [image.at(6, 32), image.at(96, 32)];
        const expected = [
          [coverage, 0, 0],
          [255, 255 - coverage, 255 - coverage],
        ];
        check(
          `${projection} surface horizon at ${z ?? "unbounded range"}`,
          close(actual, expected),
          {
            actual,
            expected,
          },
        );
      }
    }
    world.set(camera, Camera3D, { projection: "orthographic" });
    world.set(source, Transform3D, { scaleX: 1, scaleY: 1, z: 0 });
    input.release();
    world.set(source, Surface3D, {
      kind: "physical",
      shader: 0,
      transmission: 1,
      sourceAlpha: "straight",
      thickness: 1,
    });
    for (const distance of [0, 1]) {
      world.set(source, Surface3D, { attenuationColor: 0, attenuationDistance: distance });
      s.frame();
      const glass = await s.pixels();
      const colors = [glass.at(32, 32), glass.at(96, 32)];
      check(
        "glass over an empty target preserves background coverage at absorption distance " +
          distance,
        close(colors, [[0, 0, 0], distance ? [0, 0, 0] : [255, 255, 255]]),
        colors,
      );
    }
    world.setField(camera, RenderTarget2D, "clearAlpha", 1);
    world.set(camera, Camera3D, { clearColor: 0xffffff });
    world.set(source, Surface3D, {
      kind: "standard",
      transmission: 0,
      shader: surfaceHandle(TEST_SHADOW_RECEIVER),
      opacity: 0.5,
      sourceAlpha: "straight",
    });
    const reader = spatial.bindUniforms({ world: "game", entity: source }, TEST_SHADOW_RECEIVER);
    reader.commit({ uniforms: {} });
    const emission = async (emissive: number, emissiveIntensity = 1) => {
      world.set(source, Surface3D, { emissive, emissiveIntensity });
      s.frame();
      return (await s.pixels()).at(32, 32);
    };
    for (const blend of [BlendMode.Normal, BlendMode.Multiply, BlendMode.Subtract]) {
      world.setField(source, Surface3D, "blend", blend);
      const red = await emission(0xff0000);
      const green = await emission(0x00ff00);
      const dark = await emission(0x00ff00, 0);
      const restored = await emission(0xff0000);
      check(
        `changing PBR emission and intensity on a reused surface with blend ${blend}`,
        close([red], [restored]) && !close([red], [green]) && !close([green], [dark]),
        { red, green, dark, restored },
      );
    }
    reader.release();
  } finally {
    s.dispose();
  }
}

async function materialScene(
  shader: SurfaceProgram,
  owner: string,
  textureFilter: "linear" | "nearest" = "linear",
) {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const replacements = new Map<string, string>();
  const s = await makeApp(128, 128, {
    graphics3D: true,
    textureFilter,
    published,
    platform: {
      fetchBytes: (path) =>
        Effect.promise(async () =>
          (await fetch(`/files/${replacements.get(path) ?? path}`)).bytes(),
        ),
    },
  });
  const { world, assets, render } = s;
  const live = new Map<number, number>();
  const stop = render.traceResources((event) => {
    if (event.owner !== owner) return;
    if (event.kind === "create") live.set(event.id, event.bytes);
    if (event.kind === "release" || event.kind === "loss") live.delete(event.id);
  });
  const { spatial } = render;
  if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
  world.remove(s.camera, Camera2D);
  const camera = world.spawn();
  addTransform3D(world, camera, { z: 4 });
  world.add(camera, Camera3D, { projection: "orthographic", height: 1 });
  const entity = world.spawn();
  addTransform3D(world, entity);
  world.add(entity, Primitive3D, { kind: "plane" });
  world.add(entity, Surface3D, { shader: surfaceHandle(shader) });
  const writer = spatial.bindUniforms({ world: "game", entity }, shader);
  const draw = async () => {
    render.requestFrameDiagnostic();
    s.frame();
    const costs = render.consumeFrameDiagnostic()?.spatial;
    const image = await s.pixels();
    return {
      colors: Array.from({ length: 8 }, (_, i) => image.at(8 + i * 16, 64)),
      seam: image.at(32, 16),
      textureBytes: costs?.textureBytes,
      mipBytes: costs?.mipBytes,
      scratch: costs?.scratchBytes,
      conversion: costs?.conversionBytes,
      resident: [...live.values()],
    };
  };
  return {
    s,
    entity,
    writer,
    live,
    draw,
    async reload(path: string, replacement: string) {
      replacements.set(published.files[path]!, published.files[replacement]!);
      const ready = Promise.withResolvers<void>();
      const events: string[] = [];
      const accepted = (assets as AssetRegistry).reload("texture", path, {
        ready() {
          events.push("ready");
          ready.resolve();
        },
        failed(error) {
          events.push(error.message);
          ready.resolve();
        },
        commit() {
          events.push("commit");
          return true;
        },
      });
      if (!accepted) throw new Error(`reload rejected for ${path}`);
      await ready.promise;
      return { ...(await draw()), events };
    },
    async checkRejected(path: string, replacement: string, expected: number[][]) {
      const [id] = live.keys();
      const retained = assets.retainedBytes();
      const scope = Scope.makeUnsafe();
      const log = ringSink();
      configureLogging({ level: "warning", sinks: [log] });
      try {
        const version = await Effect.runPromise(
          assets
            .prefetch({ id: path, revision: "1", roots: [{ asset: "texture", path }] })
            .pipe(Scope.provide(scope)),
        );
        const frame = await this.reload(path, replacement);
        const [ready, failure] = frame.events;
        check(
          `${textureFilter} ${path} rejects an oversized reload and keeps the original version`,
          frame.events.length === 2 &&
            ready === "ready" &&
            failure?.includes(path) === true &&
            failure.includes("exceeds") &&
            log.records().some((record) => String(record.properties["error"]).includes(failure)) &&
            version.inspect().kind === "ready" &&
            assets.retainedBytes() === retained &&
            id !== undefined &&
            live.has(id) &&
            live.size === 1 &&
            close(frame.colors, expected),
          frame,
        );
      } finally {
        configureLogging({ level: "warning" });
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    },
    release() {
      writer.release();
      world.remove(entity, Surface3D);
      world.remove(entity, Primitive3D);
      s.frame();
      s.frame();
      assets.releaseUnused(0);
      return draw();
    },
    dispose() {
      stop();
      s.dispose();
    },
  };
}

export async function spatialLayers() {
  const fixture = await materialScene(TEST_LAYERS, "spatial.layers");
  const { s, writer, live, draw } = fixture;
  const { assets, render } = s;
  try {
    const map = assets.texture("white.png");
    await Effect.runPromise(assets.whenLoaded());
    const baseline = assets.retainedBytes();
    const layers = assets.texture("ground.layers.png");
    writer.commit({ map, detail: map, layers });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    const encode = (rgb: number[]) =>
      rgb.map((v) => (v === 0 ? 0 : Math.round(255 * (1.055 * (v / 255) ** (1 / 2.4) - 0.055))));
    const expected = [
      [73, 124, 143],
      [227, 43, 112],
      [38, 60, 128],
      [0, 0, 128],
      [128, 0, 128],
      [27, 201, 65],
      [64, 0, 128],
      [227, 43, 8],
    ].map(encode);
    const first = await draw();
    check(
      "RGBA8 layers repeat upright and independently select base, fractional and final mip levels",
      close(first.colors, expected) &&
        first.textureBytes === 336 &&
        first.mipBytes === 80 &&
        first.resident.length === 1 &&
        first.resident[0] === 336,
      { first, expected },
    );
    check(
      "repeating U and V interpolate across the same layer's edges",
      close([first.seam], [encode([127.5, 150, 83.5])]),
      first.seam,
    );
    const [array] = live.keys();
    await fixture.checkRejected("ground.layers.png", "tall.layers.png", expected);
    const repeated = await draw();
    check(
      "the same array stays resident across frames and counts each layer once",
      close(repeated.colors, expected) &&
        array !== undefined &&
        live.has(array) &&
        live.size === 1 &&
        assets.retainedBytes() - baseline === 256,
      { repeated, retained: assets.retainedBytes() - baseline },
    );
    const next = assets.texture("next.layers.png");
    await Effect.runPromise(assets.whenLoaded());
    writer.commit({ layers: next });
    writer.commit({ time: 2 });
    const replacement = await draw();
    check(
      "a layers-only commit replaces the shader binding and survives a clock update",
      close(
        replacement.colors,
        expected.map((_, i) => [0, 255, i === 2 || i === 7 ? 255 : 0]),
      ),
      replacement,
    );
    writer.commit({ layers });
    await s.loseGpu();
    const restored = await draw();
    check(
      "the restored device uploads only the active material array",
      close(restored.colors, expected) && restored.textureBytes === 336,
      restored,
    );
    const reloaded = await fixture.reload("ground.layers.png", "next.layers.png");
    check(
      "a file reload replaces the same handle and releases the previous GPU array",
      reloaded.events.join() === "ready,commit" &&
        close(reloaded.colors, replacement.colors) &&
        reloaded.textureBytes === 336 &&
        reloaded.resident.length === 1,
      reloaded,
    );
    const released = await fixture.release();
    check(
      "releasing the last user frees all material layers and mip levels",
      released.textureBytes === 0 && released.mipBytes === 0 && released.resident.length === 0,
      released,
    );
  } finally {
    fixture.dispose();
  }
}

export async function spatialSrgba() {
  for (const textureFilter of ["linear", "nearest"] as const) {
    const fixture = await materialScene(TEST_SRGBA, "spatial.srgba", textureFilter);
    const { s, entity, writer, live, draw } = fixture;
    const { assets, world, render } = s;
    try {
      const map = assets.texture("weights.srgba.png");
      world.set(entity, Surface3D, { texture: map, wrapU: "clamp", wrapV: "clamp" });
      // An ordinary surface shares the storage with both shader samplers.
      const backdrop = world.spawn();
      addTransform3D(world, backdrop, { z: -1 });
      world.add(backdrop, Primitive3D, { kind: "plane" });
      world.add(backdrop, Surface3D, { texture: map });
      writer.commit({ map, detail: map, layers: assets.texture("ground.layers.png") });
      await Effect.runPromise(assets.whenLoaded());
      await Effect.runPromise(render.prepare());
      const rgb = [73, 124, 143];
      const edge = [227, 43, 112];
      const linear = textureFilter === "linear";
      // Display-encoded values for alpha 9/255, 46% white at U=0.24 and the final linear-light mip.
      const expected = [
        rgb,
        rgb,
        rgb,
        [0, 53, 255],
        linear ? [181, 181, 181] : [0, 0, 0],
        edge,
        rgb,
        linear ? [164, 155, 164] : rgb,
      ];
      const first = await draw();
      check(
        `${textureFilter} sRGB weights keep alpha 0, 9 and 255 independent and sample upright`,
        close(first.colors, expected) && close([first.seam], [[255, 124, 146]]),
        { first, expected },
      );
      const bytes = linear ? 44 : 32;
      check(
        `${textureFilter} map and detail share native storage alongside the array`,
        first.resident.length === 1 &&
          first.resident[0] === bytes &&
          first.textureBytes === 336 + bytes &&
          first.mipBytes === 80 + bytes - 32 &&
          first.scratch === 0 &&
          first.conversion === 0,
        first,
      );
      const [id] = live.keys();
      world.set(entity, Surface3D, { wrapU: "repeat", wrapV: "repeat" });
      const tiled = await draw();
      world.set(entity, Surface3D, { wrapU: "mirror", wrapV: "clamp" });
      const mirrored = await draw();
      check(
        `${textureFilter} repeat and mirror reuse the map with independent address modes`,
        close(
          [tiled.colors[5]!, mirrored.colors[5]!, mirrored.seam],
          [[0, 0, 0], edge, [0, 124, 146]],
        ) &&
          id !== undefined &&
          live.has(id) &&
          live.size === 1,
        { tiled, mirrored },
      );
      world.set(entity, Surface3D, { wrapU: "clamp", uvOffsetX: 0.375 });
      const shifted = await draw();
      check(
        `${textureFilter} surface UV offsets reach the shader on the same texture`,
        close([shifted.colors[0]!], [[0, 53, 255]]) &&
          id !== undefined &&
          live.has(id) &&
          live.size === 1,
        shifted,
      );
      world.set(entity, Surface3D, { uvOffsetX: 0 });
      world.remove(backdrop, Surface3D);
      world.remove(backdrop, Primitive3D);
      await fixture.checkRejected("weights.srgba.png", "tall.srgba.png", expected);
      await s.loseGpu();
      const restored = await draw();
      check(
        `${textureFilter} device recovery restores independent channels and mip storage`,
        close(restored.colors, expected) && restored.textureBytes === 336 + bytes,
        restored,
      );
      const reloaded = await fixture.reload("weights.srgba.png", "next.srgba.png");
      check(
        `${textureFilter} file reload replaces both views of the same sRGB asset`,
        reloaded.events.join() === "ready,commit" &&
          close(
            reloaded.colors,
            expected.map((_, i) => (i === 3 ? [255, 255, 255] : [0, 255, 0])),
          ) &&
          reloaded.textureBytes === 336 + bytes,
        reloaded,
      );
      const released = await fixture.release();
      check(
        `${textureFilter} last user releases both material textures and all mips`,
        released.textureBytes === 0 && released.mipBytes === 0 && !live.size,
        released,
      );
    } finally {
      fixture.dispose();
    }
  }
}

async function refractedShadow() {
  const s = await makeApp(128, 64, { graphics3D: true });
  const { world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, near: 0.1, far: 20 });
    world.add(camera, Environment3D, { toneMapping: "linear" });
    const light = world.spawn();
    addTransform3D(world, light, {
      x: -3,
      z: 3,
      qy: -Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
    });
    world.add(light, Light3D, {
      kind: "directional",
      intensity: 3,
      castShadow: true,
      shadowCascades: 1,
      shadowSize: 5,
    });
    const wall = world.spawn();
    addTransform3D(world, wall, { scaleX: 4, scaleY: 2 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(wall, Surface3D, { kind: "standard", color: 0x0000ff });
    const box = world.spawn();
    addTransform3D(world, box, { x: 0.45, z: 0.55, scaleX: 0.45, scaleY: 0.45, scaleZ: 0.45 });
    world.add(box, Primitive3D, { kind: "box", castShadow: true });
    world.add(box, Surface3D, { kind: "basic", color: 0xffffff, alphaMode: "blend", opacity: 0.5 });
    // The lens covers the left half and samples the opaque wall on the right.
    const lens = world.spawn();
    addTransform3D(world, lens, { x: -1, z: 1, scaleX: 2, scaleY: 2 });
    world.add(lens, Primitive3D, { kind: "plane" });
    world.add(lens, Surface3D, {
      kind: "basic",
      shader: surfaceHandle(TEST_LENS),
      alphaMode: "blend",
      sourceAlpha: "premultiplied",
    });
    if (render.spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    render.spatial
      .bindUniforms({ world: "game", entity: lens }, TEST_LENS)
      .commit({ time: 0, uniforms: { shift: [0.5, 0] } });
    for (const blend of [BlendMode.Multiply, BlendMode.Subtract]) {
      world.setField(box, Surface3D, "blend", blend);
      s.frame();
      const { at } = await s.pixels();
      const lit = at(14, 32);
      const refracted = at(32, 32);
      const blended = at(78, 32);
      const shadow = at(96, 32);
      check(
        `the wall and its refracted image receive the shadow of destination blend ${blend}`,
        lit[2]! > 190 &&
          refracted[2]! < 10 &&
          shadow[2]! < 10 &&
          (blend === BlendMode.Multiply ? blended[2]! > 190 : blended[2]! < 130),
        { lit, refracted, blended, shadow },
      );
    }
  } finally {
    s.dispose();
  }
}

export async function spatialLenses() {
  await refractedShadow();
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
    function plane(x: number, y: number, z: number, color: number, scaleX = 2, scaleY = 1) {
      const entity = world.spawn();
      addTransform3D(world, entity, { x, y, z, scaleX, scaleY });
      world.add(entity, Primitive3D, { kind: "plane" });
      world.add(entity, Surface3D, { kind: "basic", color });
      return entity;
    }
    const blueTiles: { id: EntityId; x: number }[] = [];
    const quadrants = [
      [0xff0000, 0x0000ff],
      [0x00ff00, 0xffffff],
    ] as const;
    for (let row = 0; row < 10; row++) {
      for (let column = 0; column < 10; column++) {
        const color = quadrants[row < 5 ? 0 : 1][column < 5 ? 0 : 1];
        const x = (column - 4.5) * 0.4;
        const id = plane(x, (4.5 - row) * 0.2, -2, color, 0.4, 0.2);
        if (color === 0x0000ff) blueTiles.push({ id, x });
      }
    }
    const releasePlume = bindParticles3D(
      s.app,
      {
        emitter: "plume",
        count: 1,
        worldPosition: () => ({ x: 1.5, y: 0.5, z: -1.7 }),
        value: () => 0,
      },
      [{ kind: "billboard", size: 0.25, color: 0xff0000, softDepthRange: 0.6 }],
    );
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
    function cost() {
      render.requestFrameDiagnostic();
      s.frame();
      const diagnostic = render.consumeFrameDiagnostic()!;
      const { draws, instances, triangles, captures } = diagnostic.spatial!.views[0]!;
      const { samples, opaqueCopies, resolves, depthBytes, intermediateBytes } =
        diagnostic.resources!.views[0]!;
      return {
        draws,
        instances,
        triangles,
        captures,
        samples,
        opaqueCopies,
        resolves,
        depthBytes,
        intermediateBytes,
      };
    }
    const frame = () => cost().captures;
    const activeLenses = cost();
    const count = activeLenses.captures;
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
    check(
      "the plume fades into the same opaque depth used by the lenses",
      close([p.at(560, 80)], [[188, 0, 188]]),
      p.at(560, 80),
    );
    const helper = new Mesh(new PlaneGeometry(2, 1), new MeshBasicMaterial({ color: 0xff0000 }));
    helper.position.set(1, 0.5, -1);
    let helperDraws = 0;
    helper.onAfterRender = () => {
      helperDraws++;
    };
    const viewport = render as PixiRender;
    viewport.setSpatialOverlay((scene) => {
      scene.add(helper);
      return () => helper.removeFromParent();
    });
    try {
      const overlay = cost();
      const clean = await s.pixels();
      const replay = await s.pixels();
      const colors = [clean, replay].flatMap((shot) => [shot.at(240, 120), shot.at(560, 80)]);
      check(
        "screenshots omit the viewport helper from both refraction and particle depth",
        helperDraws === 1 &&
          overlay.captures === 1 &&
          close(colors, [
            [0, 0, 255],
            [188, 0, 188],
            [0, 0, 255],
            [188, 0, 188],
          ]),
        { helperDraws, colors },
      );
    } finally {
      viewport.setSpatialOverlay(undefined);
      helper.geometry.dispose();
      helper.material.dispose();
    }
    // This ordinary blend reads the current destination before the refracting
    // lenses. The lens must still sample the blue wall behind the darkened strip.
    const strip = plane(1, 0.25, -1, 0, 1.2, 0.2);
    world.set(strip, Surface3D, { alphaMode: "blend", opacity: 0.5, blend: BlendMode.Multiply });
    const mixed = cost();
    const blended = await s.pixels();
    const stripColors = [blended.at(240, 120), blended.at(560, 120)];
    check(
      "a destination blend and refraction use distinct inputs in one view",
      mixed.captures === 1 &&
        mixed.opaqueCopies === 1 &&
        close(stripColors, [
          [0, 0, 255],
          [0, 0, 188],
        ]),
      { mixed, stripColors },
    );
    world.destroyImmediate(strip);
    for (const { id, x } of blueTiles) world.setField(id, Transform3D, "x", x + 0.75);
    const moved = frame();
    const next = (await s.pixels()).at(240, 120);
    check(
      "all lenses read the moving background this frame",
      moved === 1 && close([next], [[0, 0, 0]]),
      { moved, next },
    );
    for (const { id, x } of blueTiles) world.setField(id, Transform3D, "x", x);
    for (const id of lenses) world.setField(id, Transform3D, "x", 30);
    const depthOnly = cost();
    const fade = (await s.pixels()).at(560, 80);
    releasePlume();
    const plain = cost();
    const depthResolve = render.backend === "webgpu" ? 1 : 0;
    check(
      "100 opaque props draw once with ten lenses and a depth-fading plume",
      plain.samples === 4 &&
        plain.resolves === 1 &&
        plain.opaqueCopies === 0 &&
        plain.instances === 100 &&
        plain.triangles! >= 200 &&
        activeLenses.samples === 4 &&
        activeLenses.opaqueCopies === 1 &&
        activeLenses.resolves === 2 + depthResolve &&
        activeLenses.instances === plain.instances + 1 &&
        activeLenses.draws === plain.draws + lenses.length + 1 + depthResolve &&
        activeLenses.triangles === plain.triangles! + 2 * (lenses.length + 1) + depthResolve,
      { activeLenses, plain },
    );
    check(
      "depth-only MSAA preserves the plume and releases the snapshot after cancellation",
      depthOnly.samples === 4 &&
        depthOnly.captures === 1 &&
        depthOnly.opaqueCopies === 1 &&
        depthOnly.resolves === activeLenses.resolves &&
        depthOnly.instances === activeLenses.instances &&
        depthOnly.draws === plain.draws + 1 + depthResolve &&
        depthOnly.triangles === plain.triangles! + 2 + depthResolve &&
        depthOnly.depthBytes === plain.depthBytes! + 640 * 320 * 4 &&
        depthOnly.intermediateBytes < activeLenses.intermediateBytes &&
        plain.intermediateBytes < depthOnly.intermediateBytes &&
        close([fade], [[188, 0, 188]]) &&
        plain.captures === 0,
      { depthOnly, plain, fade },
    );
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
            ? last.captures === 0 &&
              !!last.skippedSceneInputs?.length &&
              !last.surfaces?.materials.includes("managedUnlit")
            : last.captures === 1 &&
              !last.skippedSceneInputs &&
              !!last.surfaces?.materials.includes("managedUnlit")),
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
      shader: surfaceHandle(TEST_DETAIL),
      alphaMode: "opaque",
      wrapU: "clamp",
      wrapV: "clamp",
    });
    const terrain = spatial.bindUniforms({ world: "game", entity: shell }, TEST_DETAIL);
    terrain.commit({ map, detail: map, uniforms: {} });
    await Effect.runPromise(render.prepare());
    const captures = frame();
    const paired = await s.pixels();
    const clamped = [paired.at(200, 100), paired.at(360, 100)];
    terrain.commit({ map: s.assets.texture("white") });
    terrain.commit({ time: 2 });
    const changed = frame();
    const retainedDetail = (await s.pixels()).at(360, 100);
    check(
      "a PBR writer keeps repeated detail across primary-only and clock-only updates",
      captures === 0 &&
        changed === 0 &&
        close(
          [...clamped, retainedDetail],
          [
            [0, 255, 0],
            [0, 255, 255],
            [255, 255, 255],
          ],
        ),
      { captures, changed, clamped, retainedDetail },
    );
    terrain.release();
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
      world.set(shell, Surface3D, { shader: surfaceHandle(TEST_DETAIL), alphaMode: "opaque" });
      const reader = spatial.bindUniforms({ world: "game", entity: shell }, TEST_DETAIL);
      reader.commit({ map, detail: feedback, uniforms: {} });
      const detailError = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "a detail target reports feedback during preparation with the actual pass and input",
        /target.*detail.shader.wgsl \(opaque, detail\).*itself/.test(detailError.detail),
        detailError.detail,
      );
      const later = targetTexture(s.assets, "later");
      world.set(second, Camera3D, { active: true, layerMask: 2 });
      world.add(second, RenderTarget2D, { texture: later, width: 64, height: 64 });
      reader.commit({ detail: later });
      const detailForward = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "a detail-only update tracks the new target before drawing",
        /target.*detail.shader.wgsl \(opaque, detail\).*later.*target/.test(detailForward.detail),
        detailForward.detail,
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
