import { surfaceHandle } from "@takten/render";
import type { PublishedAssets } from "@takten/build/runtime";
import { VisualEffects, visualEffectsPlugin, type VfxDoc } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  bindParticles3D,
  createRibbon3D,
  Primitive3D,
  Surface3D,
  Billboard3D,
} from "@takten/graphics3d";
import type { SurfaceProgram } from "@takten/render";
import { Particles, particlesPlugin, compileParticleProgram } from "@takten/particles";
import { addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";
import { pixiParticles } from "../src/index";

declare const TEST_ENERGY: SurfaceProgram;
declare const TEST_SHARED_SPATIAL: SurfaceProgram;

export async function programMaterials() {
  for (const space of ["planar", "spatial"] as const) {
    const spatial = space === "spatial";
    const s = await makeApp(96, 96, {
      graphics3D: spatial,
      plugins: [
        particlesPlugin(),
        pixiParticles(),
        visualEffectsPlugin(spatial ? { spatial: spatialEffects } : {}),
      ],
    });
    try {
      if (spatial) {
        s.world.remove(s.camera, Camera2D);
        const camera = s.world.spawn();
        addTransform3D(s.world, camera, { z: 4 });
        s.world.add(camera, Camera3D, { projection: "orthographic", height: 3, clearColor: 0 });
      }
      const doc: VfxDoc = {
        formatVersion: 2,
        space,
        definitions: {
          flame: {
            kind: "emitter",
            space: "local",
            capacity: 2,
            lifetime: 1,
            bursts: [
              { at: 0, count: 1 },
              { at: 0.5, count: 1 },
            ],
            spawn: [{ id: "place", write: "position", graph: { id: "offset" } }],
          },
          offset: {
            kind: "behavior",
            nodes: {
              step: { op: "constant", value: [spatial ? 1.5 : 48, 0, 0] },
              id: { op: "attribute", attribute: "id" },
              position: {
                op: "multiply",
                left: { node: "step", port: "value" },
                right: { node: "id", port: "value" },
              },
            },
            output: { node: "position", port: "value" },
          },
          fade: {
            kind: "material",
            nodes: {
              start: { op: "constant", value: 0.3 },
              age: { op: "attribute", attribute: "age" },
              gain: {
                op: "add",
                left: { node: "start", port: "value" },
                right: { node: "age", port: "value" },
              },
            },
            output: { node: "gain", port: "value" },
          },
        },
        layers: [
          {
            id: "fire",
            start: 0,
            duration: 1,
            source: {
              program: { id: "flame" },
              output: { color: 0xff0000, size: spatial ? 1 : 32, opacity: 0.5 },
            },
            material: { id: "fade" },
          },
        ],
      };
      const fx = s.app.get(VisualEffects);
      const handle = await Effect.runPromise(fx.prepare(doc, "fire.vfx.json"));
      const play = fx.preview(handle, { seed: 1, ...(spatial ? { x: -0.75 } : { x: 24, y: 48 }) });
      const pixels = [];
      for (const t of [0, 0.5, 0.9]) {
        play.sample(t);
        s.frame();
        const image = await s.pixels();
        pixels.push(image.at(24, 48), image.at(48, 48), image.at(72, 48));
      }
      play.cancel();
      s.frame();
      pixels.push((await s.pixels()).at(24, 48));
      // Spatial blending happens in linear light before conversion to sRGB.
      const [start, middle, end, younger] = spatial
        ? ([108, 170, 188, 160] as const)
        : ([38, 102, 128, 89] as const);
      const black = [0, 0, 0];
      check(
        `${space} program material modulates opacity, clamps and retires`,
        close(pixels, [
          [start, 0, 0],
          black,
          black,
          [middle, 0, 0],
          black,
          [start, 0, 0],
          [end, 0, 0],
          black,
          [younger, 0, 0],
          black,
        ]),
        pixels,
      );
    } finally {
      s.dispose();
    }
  }
}

export async function spatialParticles() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const s = await makeApp(512, 256, { graphics3D: true, published, plugins: [particlesPlugin()] });
  const { app, world, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const cameras = [1, -1].map((direction, i) => {
      const camera = world.spawn();
      addTransform3D(world, camera, { z: direction * 4, qy: i, qw: 1 - i });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        clearColor: 0,
        viewportX: i / 2,
        viewportWidth: 0.5,
        order: i,
      });
      return camera;
    });
    function block(x: number, y: number, w: number, h: number) {
      const entity = world.spawn();
      addTransform3D(world, entity, { x, y, z: 1, scaleX: w, scaleY: h, scaleZ: 0.1 });
      world.add(entity, Primitive3D);
      world.add(entity, Surface3D, { kind: "basic", color: 0x00ff00 });
    }
    block(-0.43, 0, 0.16, 1);
    block(0.43, 0, 0.16, 1);
    block(0, 0.43, 1, 0.16);
    const program = app.get(Particles).programScene();
    const play = program.play(
      "swarm",
      compileParticleProgram({
        emitters: [
          {
            id: "near",
            capacity: 1,
            lifetime: 2,
            bursts: [{ at: 0, count: 1 }],
            spawn: [{ id: "p", write: "position", value: { x: 0, y: 0, z: 0.5 } }],
          },
          {
            id: "far",
            capacity: 1,
            lifetime: 2,
            bursts: [{ at: 0, count: 1 }],
            spawn: [{ id: "p", write: "position", value: { x: 0, y: 0, z: -0.5 } }],
          },
          {
            id: "lamp",
            capacity: 1,
            lifetime: 2,
            bursts: [{ at: 0, count: 1 }],
            spawn: [
              { id: "p", write: "position", value: { x: -0.78, y: 0, z: 0.3 } },
              { id: "v", write: "velocity", value: { x: 3.12, y: 0, z: 0 } },
            ],
          },
          {
            id: "lit",
            capacity: 2,
            lifetime: 2,
            bursts: [{ at: 0, count: 2 }],
            spawn: [
              {
                id: "p",
                write: "position",
                value: {
                  op: "add",
                  left: { x: -0.78, y: 0, z: 0 },
                  right: { op: "multiply", left: { x: 1.56, y: 0, z: 0 }, right: "id" },
                },
              },
            ],
          },
          {
            id: "shards",
            capacity: 2,
            lifetime: 2,
            bursts: [{ at: 0, count: 2 }],
            spawn: [
              {
                id: "p",
                write: "position",
                value: {
                  op: "add",
                  left: { x: -0.3, y: -0.62, z: 0 },
                  right: { op: "multiply", left: { x: 0.6, y: 0, z: 0 }, right: "id" },
                },
              },
              {
                id: "c",
                write: "tint",
                value: {
                  op: "add",
                  left: 0x0000ff,
                  right: { op: "multiply", left: 0xff0000, right: "id" },
                },
              },
            ],
          },
        ],
      }),
    );
    const sheet = { kind: "billboard", size: 1.1, opacity: 0.5 } as const;
    bindParticles3D(app, play.view("near"), [{ ...sheet, color: 0xff0000 }]);
    bindParticles3D(app, play.view("far"), [
      { ...sheet, color: 0x0000ff },
      {
        kind: "beam",
        from: { x: -2, y: -0.86, z: 0 },
        to: { x: 2, y: -0.86, z: 0 },
        width: 0.06,
        color: 0x00ffff,
      },
    ]);
    bindParticles3D(app, play.view("shards"), [{ kind: "mesh", size: 0.1, color: "tint" }]);
    bindParticles3D(app, play.view("lit"), [{ kind: "mesh", size: 0.18, lit: true }]);
    bindParticles3D(app, play.view("lamp"), [
      { kind: "light", limit: 1, intensity: 1, range: 0.5 },
    ]);
    const from = { x: -3, y: 0.72, z: 0 },
      to = { x: -3, y: 0.82, z: 0 };
    const texture = s.assets.texture("halves.png");
    await Effect.runPromise(s.assets.whenLoaded([texture]));
    const trail = createRibbon3D(app, { from, to, maxPoints: 8, seconds: 2, texture });
    trail.sample(0);
    from.x = to.x = 3;
    trail.sample(0.01);
    program.sample(0);
    render.requestFrameDiagnostic();
    s.frame();
    const diagnostic = render.consumeFrameDiagnostic();
    const stats = diagnostic?.spatial?.views;
    const outputs = diagnostic?.spatial?.particleOutputs;
    check(
      "two views share seven live particles, one lamp and two trail points",
      outputs?.particles === 7 &&
        outputs.lights === 1 &&
        outputs.trailPoints === 2 &&
        stats?.length === 2 &&
        stats.every((v) => (v.estimatedParticleCoveragePx ?? 0) > 0 && (v.triangles ?? 0) > 0) &&
        stats.reduce((sum, v) => sum + v.draws, 0) <= diagnostic!.stats.draws,
      { outputs, stats, frame: diagnostic?.stats },
    );
    const first = await s.pixels();
    shots["spatial-particles"] = first.png;
    const blended = [first.at(128, 128), first.at(384, 128)];
    check(
      "opposite views sort transparent particles independently",
      close(blended, [
        [188, 0, 137],
        [137, 0, 188],
      ]),
      blended,
    );
    const arch = [first.at(73, 128), first.at(128, 73), first.at(439, 128)];
    check(
      "a solid arch occludes particles only on its near side",
      close(arch, [
        [0, 255, 0],
        [0, 255, 0],
        [137, 137, 188],
      ]),
      arch,
    );
    const colors = [first.at(90, 207), first.at(166, 207), first.at(346, 207), first.at(422, 207)];
    // Three solid parts of the arch, two unlit shards and two lit instances.
    check(
      "opaque particle instances carry per-row colors",
      close(colors, [
        [0, 0, 255],
        [255, 0, 255],
        [255, 0, 255],
        [0, 0, 255],
      ]) &&
        stats?.length === 2 &&
        stats.every((v) => v.instances === 7),
      { colors, stats },
    );
    const crossing = [first.at(40, 30), first.at(296, 30), first.at(128, 238), first.at(384, 238)];
    check(
      "ribbons and beams cross both views with both endpoints off screen",
      close(crossing, [
        [255, 0, 0],
        [0, 255, 0],
        [0, 255, 255],
        [0, 255, 255],
      ]),
      crossing,
    );
    const previous = first.all();
    const illumination = [first.at(28, 128), first.at(228, 128)];
    cameras.forEach((camera, i) => world.setField(camera, Camera3D, "order", 1 - i));
    s.frame();
    const second = await s.pixels();
    check(
      "changing camera submission order preserves both images",
      second.all().every((channel, index) => channel === previous[index]),
      cameras,
    );
    program.sample(0.5);
    s.frame();
    const moved = await s.pixels();
    illumination.push(moved.at(28, 128), moved.at(228, 128));
    check(
      "a moving particle light illuminates only nearby lit instances",
      illumination[0]![0]! > 180 &&
        illumination[1]![0]! === 0 &&
        illumination[2]![0]! === 0 &&
        illumination[3]![0]! > 180,
      illumination,
    );
    trail.release();
    for (const camera of cameras) world.setField(camera, Camera3D, "layerMask", 2);
    const uniforms = { power: 1, dissolve: 0.2 };
    const material = { shader: TEST_ENERGY, uniforms };
    const surface = { layer: 1, texture, material };
    bindParticles3D(app, play.view("shards"), [
      {
        ...surface,
        kind: "mesh",
        size: 0.4,
        material: { shader: TEST_ENERGY, uniforms: { ...uniforms, power: "id" } },
      },
    ]);
    bindParticles3D(app, play.view("near"), [
      { ...surface, kind: "quad", size: 0.5, opacity: 0.5 },
      {
        ...surface,
        kind: "beam",
        width: 0.12,
        from: { x: -0.8, y: -0.33, z: 0 },
        to: { x: 0.8, y: -0.33, z: 0 },
      },
    ]);
    const tip = { x: -0.8, y: 0.6, z: 0 };
    const base = { x: -0.8, y: 0.4, z: 0 };
    const blade = createRibbon3D(app, {
      ...surface,
      from: base,
      to: tip,
      maxPoints: 8,
      seconds: 1,
    });
    blade.sample(0);
    base.x = tip.x = 0.8;
    blade.sample(0.01);
    const billboard = world.spawn();
    addTransform3D(world, billboard, { y: 0.83 });
    world.add(billboard, Billboard3D, { layer: 1, width: 1, height: 0.2 });
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    world.flush();
    world.add(billboard, Surface3D, {
      shader: surfaceHandle(TEST_ENERGY),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial
      .bindUniforms({ world: "game", entity: billboard }, TEST_ENERGY)
      .commit({ time: 0, map: texture, uniforms });
    program.sample(0);
    s.frame();
    const energy = await s.pixels();
    shots["spatial-energy"] = energy.png;
    const samples = [
      energy.at(77, 207),
      energy.at(153, 207),
      energy.at(112, 128),
      energy.at(77, 170),
      energy.at(77, 64),
      energy.at(96, 22),
      energy.at(352, 22),
      energy.at(112, 153),
    ];
    check(
      "one graph uses packed UVs, row intensity, quad opacity, beam, strip, billboard and dissolve",
      close(samples, [
        [137, 0, 0],
        [255, 0, 0],
        [188, 0, 0],
        [255, 0, 0],
        [254, 0, 0],
        [255, 0, 0],
        [255, 0, 0],
        [0, 0, 0],
      ]),
      samples,
    );
    program.sample(0.5);
    s.frame();
    const flowed = await s.pixels();
    const phases = [
      flowed.at(77, 207),
      flowed.at(153, 207),
      flowed.at(112, 128),
      flowed.at(77, 170),
      flowed.at(77, 64),
      flowed.at(96, 22),
    ];
    check(
      "polar flow advances only on the sampled particle clock",
      close(phases, [
        [0, 137, 0],
        [0, 255, 0],
        [0, 188, 0],
        [0, 255, 0],
        [254, 0, 0],
        [255, 0, 0],
      ]),
      phases,
    );
    blade.release();
    const unbind = bindParticles3D(app, play.view("shards"), [
      {
        ...surface,
        kind: "mesh",
        material: { shader: TEST_ENERGY, uniforms: { ...uniforms, power: "missingHeat" } },
      },
    ]);
    const error = await Effect.runPromise(Effect.flip(render.prepare()));
    check(
      "a missing particle input identifies its graph, attribute and row",
      /energy\.shader\.wgsl.*missingHeat.*row 0/.test(error.detail),
      error.detail,
    );
    unbind();
    for (const camera of cameras) world.setField(camera, Camera3D, "layerMask", 4);
    const shared = { layer: 2, texture };
    bindParticles3D(app, play.view("shards"), [
      {
        ...shared,
        kind: "mesh",
        size: 0.4,
        material: {
          shader: TEST_SHARED_SPATIAL,
          uniforms: { intensity: 1, progress: "age", flow: 0 },
        },
      },
    ]);
    base.x = tip.x = -0.8;
    const sharedBlade = createRibbon3D(app, {
      ...shared,
      from: base,
      to: tip,
      seconds: 1,
      maxPoints: 4,
      material: {
        shader: TEST_SHARED_SPATIAL,
        uniforms: { intensity: 0.25, progress: 0, flow: 0 },
      },
    });
    sharedBlade.sample(0);
    base.x = tip.x = 0.8;
    sharedBlade.sample(0.01);
    s.frame();
    const sharedImage = await s.pixels();
    const mapped = [sharedImage.at(77, 207), sharedImage.at(77, 64), sharedImage.at(179, 64)];
    check(
      "the planar energy graph fades mesh rows and a socket strip independently",
      close(mapped, [
        [188, 0, 0],
        [136, 0, 0],
        [0, 137, 0],
      ]),
      mapped,
    );
    sharedBlade.release();
    program.cancel();
  } finally {
    s.dispose();
  }
}
