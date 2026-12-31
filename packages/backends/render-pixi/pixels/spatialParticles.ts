import { spatialParticles as configureSpatialParticles } from "@takten/particles/spatial";
import type { Effect3DRecipe } from "@takten/particles";
import { RenderTarget2D, surfaceHandle, targetTexture } from "@takten/render";
import type { PublishedAssets } from "@takten/build/runtime";
import type { AssetRegistry } from "@takten/assets";
import { VisualEffects, visualEffectsPlugin, type VfxDoc } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { Camera2D, Camera3D } from "@takten/camera";
import {
  bindParticles3D,
  createRibbon3D,
  Light3D,
  Primitive3D,
  Surface3D,
  Billboard3D,
} from "@takten/graphics3d";
import type { SurfaceProgram } from "@takten/render";
import { Particles, particlesPlugin, compileParticleProgram } from "@takten/particles";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";
import { pixiParticles } from "../src/index";
import { gpuCaps } from "../src/gpuCaps";
import {
  interleavedParticleBatches,
  particleCaptureOverlays,
  sharedParticleGeometry,
} from "./spatialParticleBatches";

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

async function blendedBatches() {
  const s = await makeApp(256, 128, { graphics3D: true });
  const { app, world, render } = s;
  const buffers = new Set<number>();
  let allocations = 0;
  let opaqueTargets = 0;
  const stop = render.traceResources(({ owner, kind, id }) => {
    if (owner === "spatial.view.opaque" && kind === "create") opaqueTargets++;
    if (owner !== "spatial.particles:smoke") return;
    if (kind === "create") {
      allocations++;
      buffers.add(id);
    } else if (kind === "release" || kind === "loss") buffers.delete(id);
  });
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("low");
    const cameras = [1, -1].map((direction, index) => {
      const camera = world.spawn();
      addTransform3D(world, camera, { z: direction * 4, qy: index, qw: 1 - index });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        clearColor: 0,
        viewportX: index / 2,
        viewportWidth: 0.5,
        order: index,
      });
      return camera;
    });
    const rows = {
      emitter: "smoke",
      count: 200,
      worldPosition(row: number) {
        if (row < 2) return { x: 0, y: 0, z: row ? -0.25 : 0.25 };
        return { x: ((row % 20) - 10) / 12, y: 0.35 + Math.floor(row / 20) / 20, z: -0.5 };
      },
      value(attribute: string, row: number) {
        switch (attribute) {
          case "opacity":
            return row < 2 ? 0.5 : (row + 1) / this.count;
          case "color":
            return row < 2 ? (row ? 0xff0000 : 0x0000ff) : 0x00ff00;
          case "size":
            return row < 2 ? 0.4 : 0.02 + row * 0.0001;
          case "angle":
            return row / 20;
          default:
            throw new Error(attribute);
        }
      },
    };
    const release = bindParticles3D(app, rows, [
      { kind: "billboard", color: "color", opacity: "opacity", size: "size" },
    ]);
    render.requestFrameDiagnostic();
    s.frame();
    const initial = render.consumeFrameDiagnostic()?.spatial;
    const picture = await s.pixels();
    const center = [picture.at(64, 64), picture.at(192, 64)];
    check(
      "200 translucent billboards use one draw per view with opposite tint and opacity order",
      initial?.particleOutputs?.layers[0]?.admitted === 200 &&
        initial.views.length === 2 &&
        initial.views.every(
          (view) =>
            view.instances === 200 &&
            view.surfaces?.particles === 200 &&
            view.captures === 0 &&
            view.batches?.length === 1 &&
            view.batches[0]!.draws === 1,
        ) &&
        close(center, [
          [137, 0, 188],
          [188, 0, 137],
        ]),
      { center, initial },
    );
    const glass = world.spawn();
    addTransform3D(world, glass);
    world.add(glass, Primitive3D, { kind: "plane", layer: 1 });
    world.add(glass, Surface3D, {
      kind: "basic",
      side: "double",
      color: 0x00ff00,
      opacity: 0.5,
      alphaMode: "blend",
    });
    render.requestFrameDiagnostic();
    s.frame();
    const mixed = render.consumeFrameDiagnostic()?.spatial;
    const image = await s.pixels();
    const throughGlass = [image.at(64, 64), image.at(192, 64)];
    check(
      "a transparent scene plane splits the smoke in the correct order for each camera",
      mixed?.views.length === 2 &&
        mixed.views.every(
          (view) =>
            view.instances === 200 &&
            view.surfaces?.particles === 200 &&
            view.batches?.filter((batch) => !batch.fallback).length === 2,
        ) &&
        close(throughGlass, [
          [99, 137, 188],
          [188, 137, 99],
        ]),
      { throughGlass, mixed },
    );
    const caps = gpuCaps(s.pixi.renderer()!, "web");
    const supported = caps.halfFloatTargets && caps.drawBuffersIndexed;
    for (const camera of cameras)
      world.set(camera, Camera3D, { transparency: "wboit", layerMask: 3 });
    for (const tier of ["high", "low"] as const) {
      render.setQuality(tier);
      render.requestFrameDiagnostic();
      s.frame();
      const views = render.consumeFrameDiagnostic()!.spatial!.views;
      const result = await s.pixels();
      const colors = [result.at(64, 64), result.at(192, 64)];
      const weighted = tier === "high" && supported;
      check(
        tier + " merges the two smoke spans only when weighted transparency runs",
        views.length === 2 &&
          views.every(
            (v) =>
              v.instances === 200 &&
              v.surfaces?.particles === 200 &&
              v.batches?.filter((batch) => !batch.fallback).length === (weighted ? 1 : 2) &&
              v.targetBytes?.wboit === (weighted ? 128 * 128 * 9 : 0) &&
              !!v.skippedSceneInputs?.includes("wboit") === !weighted,
          ) &&
          close(
            colors,
            weighted
              ? [
                  [138, 147, 156],
                  [156, 147, 138],
                ]
              : throughGlass,
          ),
        { colors, views },
      );
    }
    for (const camera of cameras) world.setField(camera, Camera3D, "transparency", "sorted");
    const { spatial } = render;
    const view = render.views[0]!;
    if (spatial.kind !== "rendered" || view.kind !== "3d") throw new Error("missing 3D view");
    const picked = await spatial.pick(view, 64, 64);
    check(
      "instanced smoke leaves the glass pickable",
      picked.kind === "hit" && picked.entity === glass,
      picked.kind === "hit" ? picked.entity : picked.kind,
    );
    const created = allocations;
    world.setField(cameras[1]!, Camera3D, "layerMask", 1);
    render.requestFrameDiagnostic();
    s.frame();
    const masked = render.consumeFrameDiagnostic()?.spatial?.views;
    const partial = await s.pixels();
    const filtered = [partial.at(64, 64), partial.at(192, 64)];
    check(
      "different barrier counts reuse the same two buffers and allocate no depth targets",
      masked?.map((v) => v.batches?.filter((b) => !b.fallback).length).join() === "2,1" &&
        masked.every((v) => v.instances === 200 && v.captures === 0) &&
        created === allocations &&
        buffers.size === 2 &&
        opaqueTargets === 0 &&
        close(filtered, [
          [99, 137, 188],
          [188, 0, 137],
        ]),
      { masked, filtered, created, allocations, buffers: buffers.size, opaqueTargets },
    );
    release();
    world.setField(cameras[1]!, Camera3D, "layerMask", 3);
    const clearAdd = bindParticles3D(app, { ...rows, count: 2, emitter: "embers" }, [
      { kind: "billboard", color: "color", opacity: 0.5, blend: "add" },
    ]);
    s.frame();
    check("cancelling a split emitter releases every tracked instance buffer", buffers.size === 0, [
      ...buffers,
    ]);
    const additive = await s.pixels();
    const throughAdd = [additive.at(64, 64), additive.at(192, 64)];
    check(
      "additive sparks stay on their own side of transparent glass",
      close(throughAdd, [
        [137, 188, 188],
        [188, 188, 137],
      ]),
      throughAdd,
    );
    clearAdd();
    const embers = [0xff0000, 0x0000ff].map((color, index) =>
      bindParticles3D(
        app,
        {
          emitter: "sparks-" + index,
          count: 4,
          worldPosition: (row) => ({ x: 0, y: 0, z: (row - 1.5) * 0.4 + index * 0.1 }),
          value: () => 0,
        },
        [{ kind: "billboard", blend: "add", opacity: 0.125, color }],
      ),
    );
    render.requestFrameDiagnostic();
    s.frame();
    const grouped = render.consumeFrameDiagnostic()?.spatial?.views;
    const crossed = await s.pixels();
    const results = [crossed.at(64, 64), crossed.at(192, 64)];
    check(
      "compatible additive emitters share one draw on either side of glass",
      grouped?.length === 2 &&
        grouped.every(
          (v) => v.instances === 8 && v.batches?.filter((b) => !b.fallback).length === 2,
        ) &&
        close(results, [
          [165, 188, 165],
          [165, 188, 165],
        ]),
      { results, grouped },
    );
    for (const clear of embers) clear();
    world.set(glass, Surface3D, { opacity: 1, alphaMode: "opaque" });
    world.setField(glass, Transform3D, "scaleX", 2);
    const shards = bindParticles3D(
      app,
      {
        emitter: "shards",
        count: 2,
        worldPosition: (row) => ({ x: row - 0.5, y: 0, z: 0 }),
        value: (name, row) => (name === "size" ? { x: row ? -0.75 : 0.75, y: 0.75, z: 0.75 } : 0),
      },
      [{ kind: "mesh", size: "size", color: 0xff0000, opacity: 0.5 }],
    );
    s.frame();
    const meshImage = await s.pixels();
    const nearSides = [32, 96, 160, 224].map((x) => meshImage.at(x, 64));
    check(
      "ordinary and mirrored blended boxes keep their near faces against an opaque plane",
      close(nearSides, Array(4).fill([188, 188, 0])),
      nearSides,
    );
    shards();
    world.destroyImmediate(glass);
    const releaseRolled = bindParticles3D(
      app,
      {
        count: 1,
        value: () => 0,
        worldPosition: () => ({ x: 0, y: 0, z: 0 }),
      },
      [{ kind: "billboard", size: { x: 0.8, y: 0.2, z: 1 }, rotation: Math.PI / 2 }],
    );
    for (const [i, camera] of cameras.entries()) {
      const sign = i ? -1 : 1;
      world.setField(camera, Transform3D, "x", sign * 4);
      world.setField(camera, Transform3D, "z", 0);
      world.setField(camera, Transform3D, "qy", sign * Math.SQRT1_2);
      world.setField(camera, Transform3D, "qw", Math.SQRT1_2);
    }
    s.frame();
    const turned = await s.pixels();
    const edges = [turned.at(64, 46), turned.at(192, 46), turned.at(82, 64), turned.at(210, 64)];
    check(
      "rolled billboards face side cameras",
      close(edges, [
        [255, 255, 255],
        [255, 255, 255],
        [0, 0, 0],
        [0, 0, 0],
      ]),
      edges,
    );
    releaseRolled();
    const releaseSparks = bindParticles3D(
      app,
      {
        emitter: "sparks",
        count: 2,
        worldPosition: (row) => ({ x: 0, y: row ? -0.4 : 0.4, z: 0 }),
        value: (name, row) =>
          name === "velocity" ? (row ? { x: 2, y: 0, z: 0 } : { x: 0, y: 0, z: 2 }) : 0,
      },
      [
        {
          kind: "billboard",
          billboardMode: "velocityStretched",
          stretchScale: 0.4,
          minLength: 0.5,
          size: 0.1,
          color: 0xff0000,
          blend: "add",
        },
      ],
    );
    s.frame();
    const sparks = await s.pixels();
    const projected = [
      sparks.at(44, 38),
      sparks.at(212, 38),
      sparks.at(64, 103),
      sparks.at(192, 103),
      sparks.at(44, 90),
      sparks.at(192, 111),
    ];
    check(
      "sparks elongate across each view and have finite minimum height head-on",
      close(projected, [
        [255, 0, 0],
        [255, 0, 0],
        [255, 0, 0],
        [255, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ]),
      projected,
    );
    releaseSparks();
    world.set(cameras[0]!, Transform3D, { x: 0, z: 4, qy: 0, qw: 1 });
    const heights = [-0.9, -0.65, -0.65, -0.4, 0.4, 0.65, 0.9];
    const releaseRibbon = bindParticles3D(
      app,
      {
        emitter: "trail",
        count: heights.length,
        worldPosition: (row) => ({ x: 0, y: heights[row]!, z: 0 }),
        value: (field, row) => {
          if (field === "width") return row < 4 ? 0.4 : 0.12;
          throw new Error(field);
        },
      },
      [{ kind: "ribbon", width: "width", breakDistance: 0.3 }],
    );
    s.frame();
    const ribbon = await s.pixels();
    const samples = [64, 192].flatMap((x) => [
      ribbon.at(x + 8, 105),
      ribbon.at(x + 8, 22),
      ribbon.at(x, 22),
      ribbon.at(x, 64),
    ]);
    const expected = [
      [255, 255, 255],
      [0, 0, 0],
      [255, 255, 255],
      [0, 0, 0],
    ];
    check(
      "centerline width follows both cameras across repeated points and a break",
      close(samples, [...expected, ...expected]),
      samples,
    );
    releaseRibbon();
    const emitter = { x: 0, y: -0.7, z: 0 };
    const trail = createRibbon3D(app, { from: emitter, width: 0.3, seconds: 2, maxPoints: 8 });
    trail.sample(0);
    emitter.y = 0.7;
    trail.sample(0.01);
    s.frame();
    const socket = await s.pixels();
    const pixels = [socket.at(58, 64), socket.at(198, 64), socket.at(80, 64), socket.at(208, 64)];
    check(
      "a moving point draws a constant-width trail facing both cameras",
      close(pixels, [
        [255, 255, 255],
        [255, 255, 255],
        [0, 0, 0],
        [0, 0, 0],
      ]),
      pixels,
    );
    trail.release();
  } finally {
    stop();
    s.dispose();
  }
}

async function flipbookParticles() {
  const s = await makeApp(256, 64, { graphics3D: true });
  const { app, render, world } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 1, clearColor: 0 });
    const texture = s.assets.texture("quad");
    await Effect.runPromise(s.assets.whenLoaded([texture]));
    const frames = [-1, 3.4, 8, 99];
    const rows = {
      emitter: "sheet",
      count: frames.length,
      worldPosition: (row: number) => ({ x: row - 1.5, y: 0, z: 0 }),
      value: (name: string, row: number) => (name === "frame" ? frames[row]! : 0),
    };
    const sheet = { texture, flipbookCols: 4, flipbookRows: 4, flipbookFrame: "frame" };
    const release = bindParticles3D(app, rows, [
      { ...sheet, kind: "billboard", flipbookBlend: true },
    ]);
    render.requestFrameDiagnostic();
    s.frame();
    const first = render.consumeFrameDiagnostic()?.spatial?.views[0];
    const picture = await s.pixels();
    const expected = [
      [255, 0, 0],
      [170, 203, 0],
      [0, 0, 255],
      [255, 255, 255],
    ];
    const centers = frames.map((_, i) => picture.at(i * 64 + 32, 32));
    const pixels = picture.all();
    let outside = 0;
    for (let i = 0; i < 256 * 64; i++) {
      const color = expected[Math.floor((i % 256) / 64)]!;
      if (color.some((channel, j) => Math.abs(pixels[i * 4 + j]! - channel) > 2)) outside++;
    }
    check(
      "one sheet draw clamps and blends independent frames 3 and 4 without edge bleed",
      first?.instances === 4 &&
        first.surfaces?.particles === 4 &&
        first.captures === 0 &&
        first.batches?.length === 1 &&
        close(centers, expected) &&
        outside === 0,
      { centers, outside, first },
    );
    release();
    const releaseQuad = bindParticles3D(app, rows, [{ ...sheet, kind: "quad" }]);
    s.frame();
    const discrete = (await s.pixels()).at(96, 32);
    check(
      "a discrete quad keeps frame 3 until frame 4",
      close([discrete], [[0, 255, 0]]),
      discrete,
    );
    releaseQuad();
    // The lower half of tile 0 is blue (motion -1,-1). Warping crosses
    // the red/blue boundary in tile 0 and clamps tile 1 to its white corner.
    const releaseFlow = bindParticles3D(app, rows, [
      {
        kind: "billboard",
        texture,
        flipbookCols: 2,
        flipbookFrame: 0.5,
        flipbookBlend: true,
        flowMap: texture,
      },
    ]);
    s.frame();
    const flow = (await s.pixels()).at(16, 48);
    check(
      "flow data warps both frames and stays inside each tile",
      close([flow], [[255, 188, 188]]),
      flow,
    );
    releaseFlow();
    const sun = world.spawn();
    addTransform3D(world, sun, { qy: 1, qw: 0 });
    world.add(sun, Light3D, { kind: "directional", intensity: 1 });
    const releaseSmoke = bindParticles3D(app, rows, [
      { kind: "billboard", lit: true, wrap: 0.75, forwardScatter: 0.4 },
    ]);
    s.frame();
    const back = (await s.pixels()).at(96, 32);
    world.set(sun, Transform3D, { qy: Math.SQRT1_2, qw: Math.SQRT1_2 });
    s.frame();
    const side = (await s.pixels()).at(96, 32);
    check(
      "backlit smoke scatters forward and remains lit from the side",
      back[0]! > 140 && side[0]! > 65 && side[0]! < back[0]! - 30,
      { back, side },
    );
    releaseSmoke();
    world.remove(sun, Light3D);
    const streaks = [0, 1].map((i) =>
      bindParticles3D(
        app,
        {
          count: 1,
          worldPosition: () => ({ x: i - 0.5, y: 0, z: 0 }),
          worldVelocity: () => ({ x: 1 - i, y: i, z: 0 }),
          value: () => 0,
        },
        [
          {
            ...sheet,
            kind: "billboard",
            size: 0.125,
            billboardMode: "velocityStretched",
            stretchScale: 0.5,
            flipbookFrame: i * 8,
          },
        ],
      ),
    );
    render.requestFrameDiagnostic();
    s.frame();
    const combined = render.consumeFrameDiagnostic()?.spatial?.views[0]?.batches;
    const pair = await s.pixels();
    const endpoints = [pair.at(110, 32), pair.at(96, 18), pair.at(174, 32), pair.at(160, 18)];
    check(
      "merged streaks retain each emitter's sheet cell and velocity",
      combined?.length === 1 &&
        combined[0]!.instances === 2 &&
        combined[0]!.uploadedBytes === 192 &&
        close(endpoints, [
          [255, 0, 0],
          [0, 0, 0],
          [0, 0, 0],
          [0, 0, 255],
        ]),
      { combined, endpoints },
    );
    streaks[0]!();
    render.requestFrameDiagnostic();
    s.frame();
    const remaining = render.consumeFrameDiagnostic()?.spatial?.views[0]?.batches;
    const single = await s.pixels();
    const surviving = [single.at(110, 32), single.at(160, 18)];
    check(
      "releasing the merged buffer owner keeps the other emitter visible",
      remaining?.length === 1 &&
        remaining[0]!.instances === 1 &&
        remaining[0]!.uploadedBytes === 96 &&
        close(surviving, [
          [0, 0, 0],
          [0, 0, 255],
        ]),
      { remaining, surviving },
    );
    streaks[1]!();
    const ambient = world.spawn();
    world.add(ambient, Light3D, { kind: "ambient", intensity: Math.PI });
    const releaseLit = bindParticles3D(
      app,
      { ...rows, worldVelocity: () => ({ x: 0, y: 1, z: 0 }) },
      [
        {
          ...sheet,
          kind: "billboard",
          billboardMode: "velocityStretched",
          stretchScale: 0.2,
          lit: true,
          opacity: 0.5,
          flipbookBlend: true,
          softDepthRange: 0.6,
        },
      ],
    );
    s.frame();
    const lit = await s.pixels();
    const tinted = frames.map((_, i) => lit.at(i * 64 + 32, 32));
    releaseLit();
    // Use the same incident radiance and dielectric specular response as standard lit planes.
    for (const [i, color] of [0xff0000, 0xaacb00, 0x0000ff, 0xffffff].entries()) {
      const plane = world.spawn();
      addTransform3D(world, plane, rows.worldPosition(i));
      world.add(plane, Primitive3D, { kind: "plane" });
      world.add(plane, Surface3D, { kind: "standard", color, alphaMode: "blend", opacity: 0.5 });
    }
    s.frame();
    const reference = await s.pixels();
    const planes = frames.map((_, i) => reference.at(i * 64 + 32, 32));
    check(
      "lit stretched sheets match lit planes at the interpolated colors and opacity",
      close(planes, [
        [188, 21, 21],
        [125, 149, 21],
        [21, 21, 188],
        [188, 188, 188],
      ]) && close(tinted, planes),
      { tinted, planes },
    );
  } finally {
    s.dispose();
  }
}

async function flowTargets() {
  const s = await makeApp(128, 64, { graphics3D: true, aa: "off", deband: false });
  const { app, assets, world, render } = s;
  try {
    world.setField(s.camera, Camera2D, "layerMask", 1);
    const flowMap = targetTexture(assets, "flow");
    const color = targetTexture(assets, "color");
    const source = world.spawn();
    const destination = world.spawn();
    for (const [camera, texture, order] of [
      [source, flowMap, 0],
      [destination, color, 1],
    ] as const) {
      addTransform3D(world, camera, { z: 3 });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 1,
        clearColor: 0x0000ff,
        layerMask: 2,
        order,
      });
      world.add(camera, RenderTarget2D, { texture, width: 64, height: 64 });
    }
    s.sprite("target:flow", 32, 32, 64, 64);
    s.sprite("target:color", 96, 32, 64, 64);
    const texture = assets.texture("quad");
    await Effect.runPromise(assets.whenLoaded());
    const rows = { count: 1, worldPosition: () => ({ x: 0, y: 0, z: 0 }), value: () => 0 };
    const release = bindParticles3D(app, rows, [
      {
        kind: "billboard",
        layer: 1,
        texture,
        flipbookCols: 2,
        flipbookFrame: 0.5,
        flipbookBlend: true,
        flowMap,
      },
    ]);
    render.requestFrameDiagnostic();
    s.frame();
    const views = render.consumeFrameDiagnostic()!.spatial!.views;
    const image = await s.pixels("display");
    const colors = [image.at(16, 48), image.at(80, 48)];
    const counts = views.map((v) => v.surfaces?.particles ?? 0);
    check(
      "a flow-map reader skips its own target and warps the same particle in the next view",
      counts.join() === "0,1" &&
        close(colors, [
          [0, 0, 255],
          [255, 188, 188],
        ]),
      { counts, colors },
    );
    world.setField(source, Camera3D, "order", 2);
    const error = await Effect.runPromise(Effect.flip(render.prepare()));
    check(
      "preparation identifies the two cameras when a particle flow map is written too late",
      error.detail.includes("camera " + destination) &&
        error.detail.includes("reads later") &&
        error.detail.includes("camera " + source),
      error.detail,
    );
    release();
  } finally {
    s.dispose();
  }
}

async function softIntersections() {
  const s = await makeApp(384, 128, { graphics3D: true });
  const { app, world, render } = s;
  const targets = new Set<number>();
  const stop = render.traceResources(({ owner, kind, id }) => {
    if (owner !== "spatial.view.opaque") return;
    if (kind === "create") targets.add(id);
    else if (kind === "release" || kind === "loss") targets.delete(id);
  });
  try {
    world.remove(s.camera, Camera2D);
    const rotation = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
    const cameras = [0, 1, 2].map((i) => {
      const camera = world.spawn();
      addTransform3D(world, camera, { y: 4, ...rotation });
      world.add(camera, Camera3D, {
        order: i,
        projection: i === 1 ? "perspective" : "orthographic",
        height: 2,
        near: i === 1 ? 1 : 0.05,
        far: 25,
        fovY: 0.5,
        viewportX: i / 3,
        viewportWidth: 1 / 3,
        layerMask: 3,
      });
      return camera;
    });
    const floor = world.spawn();
    addTransform3D(world, floor, { ...rotation, scaleX: 4, scaleY: 4 });
    world.add(floor, Primitive3D, { kind: "plane" });
    world.add(floor, Surface3D, { kind: "basic", color: 0x0000ff });
    const center = { x: 0, y: 0, z: 0 };
    const rows = { emitter: "dust", count: 1, worldPosition: () => center, value: () => 0 };
    const output = { kind: "billboard", layer: 1, color: 0xff0000, softDepthRange: 0.6 } as const;
    function frame() {
      render.requestFrameDiagnostic();
      s.frame();
      return render.consumeFrameDiagnostic()?.spatial?.views;
    }
    render.setQuality("low");
    const hard = bindParticles3D(app, rows, [{ ...output, softDepthRange: 0 }]);
    center.y = 0.15;
    const simple = frame();
    const crisp = await s.pixels();
    const hardPixels = [crisp.at(64, 64), crisp.at(192, 64), crisp.at(320, 64)];
    check(
      "zero range keeps all three views on the regular depth test",
      simple?.length === 3 &&
        simple.every((v) => v.captures === 0 && !v.skippedSceneInputs) &&
        targets.size === 0 &&
        close(hardPixels, [
          [255, 0, 0],
          [255, 0, 0],
          [255, 0, 0],
        ]),
      { simple, hardPixels, targets: targets.size },
    );
    hard();
    const release = bindParticles3D(app, rows, [output]);
    for (const [gap, color] of [
      [-0.1, [0, 0, 255]],
      [0.15, [110, 0, 237]],
      [0.3, [188, 0, 188]],
      [0.65, [255, 0, 0]],
    ] as const) {
      center.y = gap;
      const views = frame();
      const picture = await s.pixels();
      const samples = [picture.at(64, 64), picture.at(192, 64), picture.at(320, 64)];
      check(
        `soft billboard at ${gap} m above a floor with the last view over budget`,
        targets.size === 2 &&
          views?.length === 3 &&
          views.map((v) => v.captures).join() === "1,1,0" &&
          views.every((v, i) => (i === 2 ? v.captureBytes === 0 : (v.captureBytes ?? 0) > 0)) &&
          views[2]!.skippedSceneInputs?.includes("softParticles") === true &&
          close(samples, [[...color], [...color], gap < 0 ? [0, 0, 255] : [255, 0, 0]]),
        { views, samples },
      );
      if (gap === 0.3) {
        const second = await s.pixels();
        check(
          "repeated screenshots preserve each camera's depth admission",
          second.png === picture.png,
          [second.at(64, 64), second.at(192, 64), second.at(320, 64)],
        );
        await Effect.runPromise(render.prepare());
        const prepared = await s.pixels();
        check(
          "preparing replacement shaders preserves the displayed frame's depth inputs",
          prepared.png === picture.png,
          [prepared.at(64, 64), prepared.at(192, 64), prepared.at(320, 64)],
        );
      }
    }
    center.y = 0.3;
    world.setField(cameras[0]!, Camera3D, "layerMask", 1);
    world.setField(cameras[1]!, Camera3D, "viewportHeight", 0.5);
    const filtered = frame();
    const resized = await s.pixels();
    const colors = [resized.at(64, 64), resized.at(192, 32), resized.at(320, 64)];
    check(
      "only visible consumers capture depth, including a resized perspective view",
      filtered?.map((v) => v.captures).join() === "0,1,1" &&
        close(colors, [
          [0, 0, 255],
          [188, 0, 188],
          [188, 0, 188],
        ]),
      { filtered, colors },
    );
    release();
    for (const sourceAlpha of ["straight", "premultiplied"] as const) {
      const clear = bindParticles3D(app, rows, [{ ...output, blend: "add", sourceAlpha }]);
      frame();
      const pixel = (await s.pixels()).at(320, 64);
      check(
        `soft additive ${sourceAlpha} attenuates RGB exactly once`,
        close([pixel], [[188, 0, 255]]),
        pixel,
      );
      clear();
    }
    center.x = 10;
    const detach = bindParticles3D(app, rows, [output]);
    const outside = frame();
    check(
      "offscreen soft particles release depth in all views",
      targets.size === 0 &&
        outside?.length === 3 &&
        outside.every((v) => v.captures === 0 && !v.skippedSceneInputs),
      outside,
    );
    for (const camera of cameras) world.destroyImmediate(camera);
    const fresh = world.spawn();
    addTransform3D(world, fresh, { y: 4, ...rotation });
    world.add(fresh, Camera3D, { projection: "orthographic", height: 2, near: 0.1, far: 12 });
    center.x = 0;
    world.setField(floor, Transform3D, "y", 0.15);
    const added = frame();
    const first = (await s.pixels()).at(192, 64);
    check(
      "a new camera captures its floor on the first frame",
      added?.length === 1 && added[0]!.captures === 1 && close([first], [[110, 0, 237]]),
      { first, added },
    );
    world.setField(floor, Transform3D, "y", -0.5);
    frame();
    const next = (await s.pixels()).at(192, 64);
    check(
      "newly published floor depth supersedes all previous screenshots",
      close([next], [[255, 0, 0]]),
      next,
    );
    await s.loseGpu();
    world.setField(floor, Transform3D, "y", 0);
    const restored = frame();
    const recovered = (await s.pixels()).at(192, 64);
    check(
      "a replacement device rebuilds soft particle inputs and instance buffers",
      restored?.[0]?.captures === 1 &&
        restored[0].instances === 1 &&
        close([recovered], [[188, 0, 188]]),
      { restored, recovered },
    );
    detach();
    // The raised half of the floor exposes a flipped depth lookup on either backend.
    const step = world.spawn();
    addTransform3D(world, step, { ...rotation, y: 0.15, z: -0.5, scaleX: 4 });
    world.add(step, Primitive3D, { kind: "plane" });
    world.add(step, Surface3D, { kind: "basic", color: 0x0000ff });
    const fade = { color: 0xff0000, softDepthRange: 0.6 };
    const removeShapes = bindParticles3D(
      app,
      { ...rows, worldPosition: () => ({ ...center, x: -1 }) },
      [
        { ...fade, kind: "quad", rotation: { x: -Math.PI / 2, y: 0, z: 0 } },
        {
          ...fade,
          kind: "beam",
          width: 0.8,
          from: { ...center, x: -0.4 },
          to: { ...center, x: 0.4 },
        },
      ],
    );
    const tip = { ...center, x: 1, z: -0.4 };
    const strip = createRibbon3D(app, {
      ...fade,
      from: tip,
      width: 0.8,
      seconds: 10,
      maxPoints: 4,
    });
    strip.sample(0);
    tip.z = 0.4;
    strip.sample(0.01);
    const shared = frame();
    const ramp = await s.pixels();
    const faces = [128, 192, 256].flatMap((x) => [ramp.at(x, 48), ramp.at(x, 80)]);
    const halves = [
      [110, 0, 237],
      [188, 0, 188],
    ];
    check(
      "a quad, beam and centerline strip share one correctly oriented depth capture",
      shared?.length === 1 &&
        shared[0]!.captures === 1 &&
        targets.size === 1 &&
        close(faces, [...halves, ...halves, ...halves]),
      { shared, faces },
    );
    removeShapes();
    strip.release();
    world.destroyImmediate(step);
    bindParticles3D(app, rows, [{ kind: "billboard", color: 0xff0000 }]);
    const ordinary = frame();
    const solid = (await s.pixels()).at(192, 64);
    check(
      "a single default billboard releases the previous depth target",
      ordinary?.length === 1 &&
        ordinary[0]!.captures === 0 &&
        !ordinary[0]!.skippedSceneInputs &&
        targets.size === 0 &&
        close([solid], [[255, 0, 0]]),
      { ordinary, solid, targets: targets.size },
    );
  } finally {
    stop();
    s.dispose();
  }
}

declare const TEST_PARTICLE_RECIPE: Effect3DRecipe | undefined;
async function dormantColumn(published: PublishedAssets, column: Effect3DRecipe, prepare: boolean) {
  const s = await makeApp(256, 128, {
    graphics3D: true,
    published,
    aa: "off",
    plugins: [particlesPlugin({ spatial: configureSpatialParticles({ column }) })],
  });
  const { render, world, app, assets } = s;
  const scope = Scope.makeUnsafe();
  try {
    render.setQuality("low");
    world.remove(s.camera, Camera2D);
    const api = app.get(Particles);
    const before = world.snapshot();
    const usage = { ...render.effectUsage };
    const variant = {
      id: "column",
      path: "column",
      kind: "particle",
      revision: "1",
      projection: "orthographic",
      passes: ["color"],
      samples: 1,
    } as const;
    const qualify = () =>
      Effect.runPromise(render.prepare({ variants: [variant] }).pipe(Scope.provide(scope)));
    const lease = prepare ? await qualify() : undefined;
    if (lease) {
      const after = world.snapshot();
      const status = lease.inspect();
      check(
        "dormant particle preparation qualifies every output without spending a live slot or tick",
        status.kind === "ready" &&
          status.evidence[0]?.particle?.outputs.join() === "billboard,plane,mesh,beam,ribbon" &&
          status.evidence[0].particle.execution === "cpu" &&
          !render.displayedViews.length &&
          JSON.stringify(usage) === JSON.stringify(render.effectUsage) &&
          before.length === after.length &&
          before.every((byte, i) => byte === after[i]),
        { status, usage, current: render.effectUsage },
      );
    }
    for (const i of [0, 1]) {
      const eye = world.spawn();
      addTransform3D(world, eye, { z: i ? -7 : 7, qy: i, qw: 1 - i });
      world.add(eye, Camera3D, {
        projection: "orthographic",
        height: 3.2,
        viewportX: i / 2,
        viewportWidth: 0.5,
        order: i,
      });
    }
    await Effect.runPromise(
      assets.whenLoaded(
        column.outputs.flatMap((output) => {
          if (output.kind === "mesh") return [assets.asset("model3d", output.model)];
          return output.texture ? [assets.texture(output.texture)] : [];
        }),
      ),
    );
    const events: unknown[] = [];
    const play = api.burst3D(api.effect3D("column"), { x: 0, y: 0, z: 0 }, 11, {
      onEvent: (event) => events.push(event),
    });
    const draw = (seconds: number) => {
      render.requestFrameDiagnostic(undefined, {});
      app.frame(seconds);
      const { stats, spatial } = render.consumeFrameDiagnostic()!;
      return {
        programs: stats.programsCompiled,
        uploads: stats.uploadBytes,
        textures: stats.textureUploads?.length ?? 0,
        views: spatial!.views.map((view) => view.lighting?.cost.compilations),
        layers: spatial!.particleOutputs!.layers,
      };
    };
    const first = draw(0.25);
    const rows = Array.from({ length: play.rows.count }, (_, i) =>
      play.rows.inspect(play.rows.birthId(i)),
    );
    const state = JSON.stringify({
      rows,
      events,
      cost: play.cost,
      usage: render.effectUsage,
      layers: first.layers,
    });
    const image = (await s.pixels()).all();
    const repeated = draw(0);
    if (lease) {
      const sheet = column.outputs[0];
      if (sheet?.kind !== "billboard") throw new Error("Missing column texture");
      const ready = Promise.withResolvers<void>();
      const accepted = (assets as AssetRegistry).reload("texture", sheet.texture, {
        ready: ready.resolve,
        commit: () => true,
        failed: ready.reject,
      });
      if (!accepted) throw new Error("Cannot stage the particle output texture");
      await ready.promise;
      // The second consumer is still pending when the frame commits the new material revision.
      const late = await Effect.runPromise(
        render
          .prepare(
            {
              variants: [variant, { ...variant, id: "attached", space: "local" }],
            },
            (progress) => {
              if (progress === 0.5) app.frame(0);
            },
          )
          .pipe(Effect.flip, Effect.scoped),
      );
      const replaced = await qualify();
      check(
        "a particle texture replaced during preparation retires both old and late evidence",
        late._tag === "PreparationFailure" &&
          late.reason === "invalidated" &&
          lease.inspect().kind === "invalidated" &&
          replaced.inspect().kind === "ready" &&
          play.rows.value("age", 0) === rows[0]?.age,
        { late: late.message, original: lease.inspect(), renewed: replaced.inspect().kind },
      );
      await s.loseGpu();
      const next = await qualify();
      const requalified = draw(0);
      check(
        "device restoration revokes the old particle proof and a new one primes both cameras",
        replaced.inspect().kind === "invalidated" &&
          next.inspect().kind === "ready" &&
          requalified.programs === 0 &&
          requalified.textures === 0,
        { old: replaced.inspect(), next: next.inspect(), requalified },
      );
    }
    play.cancel();
    return { first, repeated, state, image };
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    s.dispose();
  }
}

async function texturedShards(published: PublishedAssets) {
  const s = await makeApp(128, 64, { graphics3D: true, published, aa: "off", deband: false });
  const { app, world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 0.256 });
    const model = assets.asset("model3d", "fx/plate.glb");
    const noUv = assets.asset("model3d", "gangway.glb");
    const texture = assets.texture("halves.png");
    const sheet = assets.texture("particle-sheet.png");
    await Effect.runPromise(assets.whenLoaded([model, noUv, texture, sheet]));
    const rows = { count: 1, worldPosition: () => ({ x: 0, y: 0, z: 0 }), value: () => 0 };
    const shard = { kind: "mesh", model, slot: "Shell" } as const;
    const plain = bindParticles3D(app, rows, [shard]);
    s.frame();
    plain();
    for (const { surface, expected } of [
      {
        surface: { texture },
        expected: [
          [255, 0, 0],
          [0, 255, 0],
        ],
      },
      {
        surface: { texture: sheet, flipbookRows: 2, flipbookFrame: 0.5, flipbookBlend: true },
        expected: [
          [188, 0, 188],
          [188, 255, 188],
        ],
      },
    ]) {
      const release = bindParticles3D(app, rows, [{ ...shard, ...surface }]);
      s.frame();
      const image = await s.pixels("display");
      const colors = [image.at(26, 44), image.at(102, 44)];
      check(
        "a rigid particle keeps the slot's UVs for " +
          (surface.texture === sheet ? "a blended sheet" : "a packed texture"),
        close(colors, expected),
        { colors, expected, surface },
      );
      release();
    }
    const release = bindParticles3D(app, { ...rows, emitter: "planks" }, [
      { kind: "mesh", model: noUv, texture },
    ]);
    const error = await Effect.runPromise(Effect.flip(s.render.prepare()));
    check(
      "a textured rigid particle reports missing UVs during preparation",
      /planks.*gangway[.]glb.*TEXCOORD_0/.test(error.detail),
      error.detail,
    );
    release();
  } finally {
    s.dispose();
  }
}

async function pairedBursts(published: PublishedAssets) {
  const embers: Effect3DRecipe = TEST_PARTICLE_RECIPE ?? {
    space: "spatial",
    seed: 17,
    maximum: 25,
    spawn: { kind: "burst", count: 25 },
    shape: { kind: "sphere", radius: 0.5 },
    lifetime: [1, 1],
    speed: [1, 2],
    gravity: { x: 0, y: 0, z: 0 },
    drag: 0,
    ground: { kind: "none" },
    size: [[0, 0.13]],
    opacity: [[0, 1]],
    tint: 0xffffff,
    priority: "impact",
    outputs: [{ kind: "billboard", texture: "white.png", blend: "add" }],
  };
  const output = embers.outputs[0];
  if (output?.kind !== "billboard")
    throw new Error("The paired burst fixture needs a billboard texture");
  const texture = output.texture;
  const column: Effect3DRecipe = {
    ...embers,
    maximum: 4,
    spawn: { kind: "burst", count: 4 },
    outputs: [
      { kind: "billboard", texture },
      { kind: "plane", texture },
      { kind: "mesh", model: "fx/plate.glb", slot: "Shell", lit: false },
      { kind: "beam", width: 0.04, endAttribute: "origin" },
      { kind: "ribbon", width: 0.1, length: 4, edgeAttribute: "origin" },
    ],
  };
  const cold = await dormantColumn(published, column, false);
  const warm = await dormantColumn(published, column, true);
  check(
    "the prepared five-output burst matches cold births, clocks, events and both pictures at first use",
    cold.first.programs > 0 &&
      cold.repeated.programs === 0 &&
      warm.first.programs === 0 &&
      warm.repeated.programs === 0 &&
      warm.first.textures === 0 &&
      warm.first.layers.length === 5 &&
      warm.first.layers.every((row) => row.admitted === 4) &&
      warm.state === cold.state &&
      warm.image.some((byte) => byte > 0) &&
      warm.image.every((v, i) => v === cold.image[i]),
    {
      cold: cold.first,
      warm: warm.first,
      coldRepeat: cold.repeated.programs,
      warmRepeat: warm.repeated.programs,
      sameState: warm.state === cold.state,
      differentPixel: warm.image.findIndex((v, i) => v !== cold.image[i]),
    },
  );
  const s = await makeApp(512, 256, {
    graphics3D: true,
    published,
    plugins: [
      particlesPlugin({
        spatial: configureSpatialParticles({ embers, column }),
      }),
    ],
  });
  const { app, world, assets, render } = s;
  try {
    render.setQuality("low");
    world.remove(s.camera, Camera2D);
    for (const i of [0, 1]) {
      const camera = world.spawn();
      addTransform3D(world, camera, { z: i ? -7 : 7, qy: i, qw: 1 - i });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 6.4,
        clearColor: 0,
        viewportX: i / 2,
        viewportWidth: 0.5,
        order: i,
      });
    }
    await Effect.runPromise(
      assets.whenLoaded([
        assets.byPath("texture", texture),
        assets.byPath("model3d", "fx/plate.glb"),
      ]),
    );
    const api = app.get(Particles);
    function launch() {
      return [-1, 1].map((sign) =>
        api.burst3D(api.effect3D("embers"), { x: sign * 1.95, y: -1.15, z: 0 }, 17 + sign),
      );
    }
    function frame(dt = 0) {
      render.requestFrameDiagnostic();
      app.frame(dt);
      return render.consumeFrameDiagnostic()!.spatial!;
    }
    for (let run = 0; run < 2; run++) {
      const plays = launch();
      const stats = frame(0.23);
      const pixels = (await s.pixels()).all();
      const lit = [0, 0, 0, 0];
      for (let x = 0; x < 512; x++)
        for (let y = 0; y < 256; y++) {
          if (pixels[(y * 512 + x) * 4 + 1]! > 10) lit[x >> 7]!++;
        }
      check(
        "two complete banks fit in one draw per opposing camera " + run,
        stats.views.length === 2 &&
          stats.views.every(
            (v) =>
              v.batches?.length === 1 &&
              v.batches[0]!.instances === 50 &&
              v.batches[0]!.draws === 1 &&
              v.batches[0]!.triangles === 100 &&
              v.surfaces?.particleDraws?.length === 1 &&
              v.surfaces.particleDraws[0]!.triangles === 100 &&
              v.surfaces.particleDraws[0]!.emitters.length === 2,
          ) &&
          plays.every((play) => play.cost.admitted === 25) &&
          lit.every((n) => n > 15),
        { views: stats.views.map((v) => v.batches), lit },
      );
      for (const play of plays) play.cancel();
      const retired = frame();
      check(
        "reset releases both particle tails " + run,
        retired.particleOutputs?.particles === 0 && retired.views.every((v) => !v.batches?.length),
        retired.particleOutputs,
      );
    }
    const marker = world.spawn();
    addTransform3D(world, marker);
    world.add(marker, Primitive3D, { kind: "plane" });
    world.add(marker, Surface3D, {
      kind: "basic",
      side: "double",
      alphaMode: "blend",
      opacity: 0.35,
    });
    const picked = async () => {
      const { spatial } = render;
      if (spatial.kind !== "rendered") throw new Error("Missing spatial renderer");
      for (const view of render.views) {
        if (view.kind !== "3d") throw new Error("Expected a spatial view");
        const hit = await spatial.pick(view, view.viewport.x + 128, 128);
        if (hit.kind !== "hit" || hit.entity !== marker) return false;
      }
      return true;
    };
    const play = api.burst3D(api.effect3D("column"), { x: 0, y: 0, z: 0 }, 11);
    const before = frame(0.25);
    const pickedBefore = await picked();
    const age = play.rows.value("age", 0);
    const image = (await s.pixels()).all();
    await s.loseGpu();
    const after = frame();
    const restored = (await s.pixels()).all();
    check(
      "all five forms preserve both displayed picks across replacement",
      pickedBefore && (await picked()),
      { pickedBefore },
    );
    check(
      "five outputs share one tick and restore both camera images",
      before.particleOutputs?.particles === 4 &&
        before.particleOutputs.layers.length === 5 &&
        before.particleOutputs.layers.every((l) => l.admitted === 4) &&
        after.views.every((v) => (v.surfaces?.particles ?? 0) >= 13) &&
        typeof age === "number" &&
        Math.abs(age - 0.25) < 1e-9 &&
        age === play.rows.value("age", 0) &&
        image.every((v, i) => Math.abs(v - restored[i]!) <= 1),
      { outputs: before.particleOutputs, views: after.views.map((v) => v.surfaces), age },
    );
    play.cancel();
  } finally {
    s.dispose();
  }
}

export async function spatialParticles() {
  await particleCaptureOverlays();
  await sharedParticleGeometry();
  await interleavedParticleBatches();
  await blendedBatches();
  await flipbookParticles();
  await flowTargets();
  await softIntersections();
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  await texturedShards(published);
  await pairedBursts(published);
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
    // Three arch parts, two shards, two lit instances and both translucent billboards.
    check(
      "opaque particle instances carry per-row colors",
      close(colors, [
        [0, 0, 255],
        [255, 0, 255],
        [255, 0, 255],
        [0, 0, 255],
      ]) &&
        stats?.length === 2 &&
        stats.every((v) => v.instances === 9),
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
    const origin = { x: -0.8, y: 0.5, z: 0 };
    const stroke = createRibbon3D(app, {
      ...surface,
      from: origin,
      width: 0.2,
      maxPoints: 8,
      seconds: 1,
    });
    stroke.sample(0);
    origin.x = 0.8;
    stroke.sample(0.01);
    s.frame();
    const centerline = (await s.pixels()).at(77, 64);
    check(
      "the existing spatial graph also shades a centerline ribbon",
      close([centerline], [[254, 0, 0]]),
      centerline,
    );
    stroke.release();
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
