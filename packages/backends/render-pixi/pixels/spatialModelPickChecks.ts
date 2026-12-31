import { project3D, summarizeRenderDiagnostic, surfaceHandle } from "@takten/render";
import {
  Animations,
  animationPlugin,
  AnimationStateMachine,
  ANIMATION_DATA_VERSION,
  seek,
  type ModelAnimationData,
} from "@takten/animation";
import type { AssetRegistry, ModelDescriptor3D } from "@takten/assets";
import { compileSpatialShaderSource } from "@takten/build" with { type: "macro" };
import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import { MAX_CAPACITY, entitySlot, type EntityId, type World } from "@takten/ecs";
import {
  Cutaway3D,
  Decal3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  replaceTerrainSource,
  Surface3D,
  Terrain3D,
  SurfaceField,
  SurfaceOverride3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { RenderTarget2D, targetTexture, type SurfaceProgram } from "@takten/render";
import { Sprite } from "@takten/sprite";
import { addTransform, addTransform3D, Transform3D } from "@takten/transform";
import { Deferred, Effect } from "effect";

import { check, close, shots } from "./report";
import { GpuWorkCounter, measuredFrame } from "./gpuWork";
import { makeApp, type Scene } from "./scene";
import { decalReceivers, decalTerrain, decalViews } from "./spatialDecalChecks";

declare const TEST_PATTERN: SurfaceProgram;
declare const TEST_DECAL_TERRAIN: SurfaceProgram;

function pick(s: Scene, x: number, y: number) {
  const { spatial, views } = s.render;
  const view = views[0];
  if (spatial.kind !== "rendered" || view?.kind !== "3d") throw new Error("Missing 3D view");
  return spatial.pick(view, x, y);
}

async function sameColor(s: Scene, label: string, before: Uint8ClampedArray) {
  const after = (await s.pixels()).all();
  const changed = before.findIndex((value, i) => value !== after[i]);
  check(label, changed === -1, { changed, before: before[changed], after: after[changed] });
}

// Capture both sides of the ID pass in one task. WebKit can present different swapchain
// images on consecutive toDataURL calls, and Render.screenshot redraws the entire scene.
async function displayed(s: Scene) {
  const { canvas } = s;
  const { width, height } = canvas;
  const device = s.devices.at(-1);
  function image(bytes: Uint8Array, bgra: boolean) {
    return {
      bytes,
      at(x: number, y: number) {
        const row = device ? y : height - y - 1;
        const offset = 4 * (row * width + x);
        const rgb = Array.from(bytes.subarray(offset, offset + 3));
        return bgra ? rgb.reverse() : rgb;
      },
    };
  }
  if (!device) {
    const gl = canvas.getContext("webgl2")!;
    const pixels = new Uint8Array(width * height * 4);
    gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
    return image(pixels, false);
  }
  const texture = canvas.getContext("webgpu")!.getCurrentTexture();
  // The 128-pixel row is already aligned for a texture-to-buffer copy.
  const bytesPerRow = width * 4;
  const buffer = device.createBuffer({
    size: bytesPerRow * height,
    usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
  });
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow }, { width, height });
    device.queue.submit([encoder.finish()]);
    await buffer.mapAsync(GPUMapMode.READ);
    return image(new Uint8Array(buffer.getMappedRange()).slice(), texture.format === "bgra8unorm");
  } finally {
    buffer.destroy();
  }
}

async function fox() {
  const published = (await (await fetch("/published.json")).json()) as PublishedAssets;
  const s = await makeApp(128, 128, { graphics3D: true, published, plugins: [animationPlugin()] });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    // Aim the 33-degree camera at the Fox bounds from (2, .25, .35) diagonals away.
    function camera() {
      const entity = world.spawn();
      addTransform3D(world, entity, {
        x: 351.102,
        y: 83.281,
        z: 50.708,
        qx: -0.046870206,
        qy: 0.642074009,
        qz: 0.039380207,
        qw: 0.764194576,
      });
      world.add(entity, Camera3D, { fovY: (33 * Math.PI) / 180 });
      return entity;
    }
    camera();
    const portrait = camera();
    world.add(portrait, RenderTarget2D, {
      texture: targetTexture(assets, "fox"),
      width: 128,
      height: 128,
      everyFrames: 0,
    });
    const ambient = world.spawn();
    addTransform3D(world, ambient, {});
    world.add(ambient, Light3D, { kind: "ambient", intensity: 2 });
    const actor = world.spawn();
    addTransform3D(world, actor, {});
    world.add(actor, Model3D, { source: assets.asset("model3d", "Fox.glb") });
    world.add(actor, ModelAnimation3D, { clip: "Walk", playing: false });
    await Effect.runPromise(assets.whenLoaded());
    const x = 24;
    const y = 42;
    const sample = async (seconds: number, label: string, covered: boolean) => {
      world.set(actor, ModelAnimation3D, { seconds });
      s.frame();
      // A cold model can span multiple upload frames, including after device loss.
      if (render.pending) {
        render.requestFrameDiagnostic();
        s.frame();
        check(
          label + " finishes staged image and geometry uploads",
          !render.pending,
          render.pending,
        );
      }
      const [before, selected, after] = await Promise.all([
        displayed(s),
        pick(s, x, y),
        displayed(s),
      ]);
      const changed = before.bytes.findIndex((v, i) => v !== after.bytes[i]);
      const rgb = before.at(x, y);
      const colored = before.bytes.some((v, i) => i % 4 !== 3 && v > 0);
      check(label + " leaves the visible canvas intact", colored && changed === -1, {
        colored,
        changed,
      });
      const image = await s.pixels();
      shots[label] = image.png;
      check(
        label,
        rgb.some((v) => v > 0) === covered &&
          (covered
            ? selected.kind === "hit" && selected.world === world && selected.entity === actor
            : selected.kind === "miss"),
        { rgb, selected: selected.kind },
      );
      return image.all();
    };
    render.requestFrameDiagnostic();
    const initial = await sample(0, "spatial-pick-fox-start", false);
    const batches = render
      .consumeFrameDiagnostic()
      ?.spatial?.views.flatMap((view) => view.batches ?? []);
    check(
      "the posed model reports its individual skinned draw",
      batches?.some((batch) => batch.fallback === "skinning" && batch.draws > 0) === true,
      batches,
    );
    const stride = await sample(0.25, "spatial-pick-fox-stride", true);
    let visible = 0;
    let changed = 0;
    for (let i = 0; i < initial.length; i += 4) {
      const atStart = initial[i]! + initial[i + 1]! + initial[i + 2]! > 0;
      const atStride = stride[i]! + stride[i + 1]! + stride[i + 2]! > 0;
      if (atStart) visible++;
      if (atStart !== atStride) changed++;
    }
    // WebKit covers 1797 pixels and changes 797. Chrome rounds a few triangle edges differently.
    check(
      "Walk changes the Fox silhouette",
      Math.abs(visible - 1797) <= 4 && Math.abs(changed - 797) <= 4,
      { visible, changed },
    );
    const held = render.targetViews[0]?.view;
    if (held?.kind !== "3d" || render.spatial.kind !== "rendered")
      throw new Error("Missing Fox portrait");
    const prior = await render.spatial.pick(held, x, y);
    check(
      "the frozen Fox portrait uses the original joint positions",
      prior.kind === "miss",
      prior.kind,
    );
    await sameColor(s, "portrait selection preserves the animated Fox", stride);
    const [interrupted] = await Promise.all([pick(s, x, y), s.loseGpu()]);
    check(
      "device loss retires an in-flight Fox pick",
      interrupted.kind === "stale",
      interrupted.kind,
    );
    const empty = await pick(s, x, y);
    check(
      "a restored device needs a new frame before picking",
      empty.kind === "unavailable",
      empty.kind,
    );
    const restored = await sample(0.25, "spatial-pick-fox-restored", true);
    check(
      "recovery redraws the same animated pose",
      restored.every((v, i) => v === stride[i]),
      {},
    );
    const reset = await sample(0, "spatial-pick-fox-reset", false);
    check(
      "returning to Walk at zero reproduces the Fox",
      reset.every((v, i) => v === initial[i]),
      {},
    );
    const map = assets.texture("halves.png");
    await Effect.runPromise(assets.whenLoaded([map]));
    world.add(actor, Surface3D, { slot: "fox_material" });
    world.flush();
    world.set(actor, Surface3D, {
      shader: surfaceHandle(TEST_PATTERN),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    render.spatial
      .bindUniforms({ world: "game", entity: actor }, TEST_PATTERN)
      .commit({ time: 0, map, uniforms: {} });
    for (const [seconds, pose] of [
      [0, initial],
      [0.25, stride],
    ] as const) {
      world.set(actor, ModelAnimation3D, { seconds });
      s.frame();
      const image = (await s.pixels()).all();
      let mismatches = 0;
      let red = 0;
      let green = 0;
      for (let i = 0; i < image.length; i += 4) {
        if (image[i]! > 240) red++;
        if (image[i + 1]! > 240) green++;
        const expected = pose[i]! + pose[i + 1]! + pose[i + 2]! > 0;
        if (image[i]! + image[i + 1]! > 0 !== expected) mismatches++;
      }
      check(
        `a programmed slot preserves the Walk silhouette at ${seconds}s`,
        mismatches <= 4 && red > 100 && green > 100,
        { mismatches, red, green },
      );
    }
    world.remove(actor, Surface3D);
    s.frame();
    await sameColor(s, "clearing the slot restores the original material", stride);
    const data = (await (await fetch("/fox-pose.json")).json()) as ModelAnimationData;
    const scene = data.scenes.find((item) => item.name === data.defaultScene)!;
    const walk = data.clips.find((item) => item.name === "Walk")!;
    const library = s.app.get(Animations);
    const version = ANIMATION_DATA_VERSION;
    library.defineClip("walk", {
      version,
      kind: "clip",
      model: { source: "Fox.glb", scene, take: walk },
    });
    library.defineClip("idle", {
      version,
      kind: "clip",
      model: { source: "Fox.glb", scene, take: data.clips.find((item) => item.name === "Survey")! },
    });
    const state = {
      version,
      kind: "machine",
      start: "stride",
      states: { stride: { clip: "walk" } },
    } as const;
    library.defineMachine("overlay", state);
    const machine = library.defineMachine("actor", {
      ...state,
      states: { stride: { clip: "idle" } },
      layers: [
        { id: "reach", machine: "overlay", mode: "override", speed: 1, weight: 1, events: "none" },
      ],
    });
    world.remove(actor, ModelAnimation3D);
    world.add(actor, AnimationStateMachine, { machine, playing: false });
    seek(s.app, actor, 0.25, { sampleNow: true });
    s.frame();
    const layered = (await s.pixels()).all();
    const diff = layered.reduce((n, v, i) => n + Number(Math.abs(v - stride[i]!) > 2), 0);
    check("One composed actor matches the direct Walk pose", diff <= 16, { diff });
    const hit = await pick(s, x, y);
    check(
      "The ID pass sees the layered stride",
      hit.kind === "hit" && hit.entity === actor,
      hit.kind,
    );
    const second = camera();
    world.add(second, RenderTarget2D, {
      texture: targetTexture(assets, "active"),
      width: 128,
      height: 128,
      everyFrames: 1,
    });
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    render.requestFrameDiagnostic();
    s.frame();
    const cost = render.consumeFrameDiagnostic()!.spatial!;
    const live = cost.views.filter((view) => view.refreshed);
    check(
      "Two live cameras share one pose and charge both primitive draws",
      cost.posedModels === 1 &&
        cost.skeletons === 1 &&
        live.length === 2 &&
        live.every((view) => view.draws > 0 && view.triangles! >= 576) &&
        cost.views.some((view) => !view.refreshed && view.draws === 0),
      cost,
    );
    check(
      "Palette uploads reflect actual transfers",
      cost.paletteUploads !== undefined && cost.paletteUploads > 0 && cost.paletteUploadBytes! > 0,
      cost,
    );
    // Move the pivot past the right edge along the camera's local X axis.
    const edge = { x: 22.4094, y: 0, z: -128.054 };
    addTransform3D(world, actor, edge);
    s.frame();
    const view = render.views[0];
    if (view?.kind !== "3d") throw new Error("missing Fox view");
    const clipped = await s.pixels();
    shots["spatial-pick-fox-edge"] = clipped.png;
    const nose = clipped.at(104, 56);
    const limb = await pick(s, 104, 56);
    check(
      "a posed Fox reaching into the view remains visible and pickable past its pivot",
      project3D(view, edge).kind === "clipped" &&
        nose.some((v) => v > 0) &&
        limb.kind === "hit" &&
        limb.entity === actor,
      { nose, limb: limb.kind },
    );
    addTransform3D(world, actor, { z: -1000 });
    render.requestFrameDiagnostic();
    s.frame();
    const outside = render.consumeFrameDiagnostic()!.spatial!;
    const culled = outside.views.filter((item) => item.refreshed);
    check(
      "both live cameras cull the offscreen Fox without uploading its palette",
      outside.skeletons === 1 &&
        outside.paletteUploads === 0 &&
        culled.length === 2 &&
        culled.every((item) =>
          item.batches?.some((b) => b.fallback === "skinning" && b.draws === 0),
        ),
      outside,
    );
    world.setField(actor, Model3D, "visible", false);
    render.requestFrameDiagnostic();
    s.frame();
    const hidden = render.consumeFrameDiagnostic()!.spatial!;
    check(
      "A dormant Fox retains its private pose without skinning or uploading it",
      hidden.dormantActors === 1 &&
        hidden.dormantBytes! > 0 &&
        hidden.posedModels === 0 &&
        hidden.sampledChannels === 0 &&
        hidden.skeletons === 0 &&
        hidden.skinnedVertices === 0 &&
        hidden.paletteUploads === 0 &&
        hidden.paletteUploadBytes === 0,
      hidden,
    );
    addTransform3D(world, actor, { x: 0, z: 0 });
    world.setField(actor, Model3D, "visible", true);
    render.requestFrameDiagnostic();
    s.frame();
    const awake = render.consumeFrameDiagnostic()!.spatial!;
    const bytes = ["geometryBytes", "textureBytes", "mipBytes"] as const;
    check(
      "Fox geometry, textures and mip levels stay resident across a visibility round trip",
      bytes.every((key) => cost[key]! > 0 && hidden[key] === cost[key] && awake[key] === cost[key]),
      bytes.map((key) => ({ key, active: cost[key], dormant: hidden[key], awake: awake[key] })),
    );
    check(
      "The reactivated Fox resumes posing and palette uploads",
      awake.dormantActors === 0 &&
        awake.dormantBytes === 0 &&
        awake.skeletons === 1 &&
        awake.skinnedVertices === cost.skinnedVertices &&
        awake.posedModels === 1 &&
        awake.paletteUploads! > 0,
      awake,
    );
  } finally {
    s.dispose();
  }
}

// A morphed triangle on the upper row and an imported pair on the lower row.
// The base triangle sits in a gap so ignoring either deformation is visible.
async function modelParts() {
  const path = "triangles.glb";
  const data = new Float32Array([
    -0.4, -0.4, 0, 0.4, -0.4, 0, 0, 0.4, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, -1, 0, 0, 1, 0, 0,
  ]);
  function model(weight: number): ModelDescriptor3D {
    return {
      version: 1,
      bufferBytes: data.byteLength,
      decodedBufferBytes: 2 * 3 * 3 * Float32Array.BYTES_PER_ELEMENT,
      scenes: ["Main"],
      defaultScene: "Main",
      materials: ["Green"],
      clips: [],
      nodeNames: ["Morph", "Pair"],
      bounds: null,
      resources: [{ uri: "0.bin", path: path + ".parts/" + weight + "/0.bin" }],
      gltf: {
        asset: { version: "2.0" },
        extensionsUsed: ["KHR_materials_unlit", "EXT_mesh_gpu_instancing"],
        scenes: [{ name: "Main", nodes: [0, 1] }],
        nodes: [
          {
            name: "Morph",
            mesh: 0,
            translation: [-1, 0.5, 0],
            extras: { world: "meadow", modelInstance: "Fox" },
          },
          {
            name: "Pair",
            mesh: 1,
            translation: [0, -0.5, 0],
            extensions: { EXT_mesh_gpu_instancing: { attributes: { TRANSLATION: 2 } } },
          },
        ],
        meshes: [
          {
            weights: [weight],
            primitives: [{ attributes: { POSITION: 0 }, material: 0, targets: [{ POSITION: 1 }] }],
          },
          { primitives: [{ attributes: { POSITION: 0 }, material: 0 }] },
        ],
        materials: [
          {
            name: "Green",
            extensions: { KHR_materials_unlit: {} },
            pbrMetallicRoughness: { baseColorFactor: [0, 1, 0, 1] },
          },
        ],
        accessors: [
          {
            componentType: 5126,
            type: "VEC3",
            count: 3,
            bufferView: 0,
            min: [-0.4, -0.4, 0],
            max: [0.4, 0.4, 0],
          },
          {
            componentType: 5126,
            type: "VEC3",
            count: 3,
            bufferView: 0,
            byteOffset: 36,
            min: [1, 0, 0],
            max: [1, 0, 0],
          },
          { componentType: 5126, type: "VEC3", count: 2, bufferView: 0, byteOffset: 72 },
        ],
        bufferViews: [{ buffer: 0, byteLength: data.byteLength }],
        buffers: [{ uri: "0.bin", byteLength: data.byteLength }],
      },
    };
  }
  let descriptor = model(1);
  const requested = Deferred.makeUnsafe<void>();
  const resume = Deferred.makeUnsafe<void>();
  const bytes = Effect.succeed(new Uint8Array(data.buffer));
  const delayed = Deferred.succeed(requested, undefined).pipe(
    Effect.andThen(Deferred.await(resume)),
    Effect.andThen(bytes),
  );
  let read = bytes;
  const s = await makeApp(128, 64, {
    graphics3D: true,
    platform: {
      fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
      fetchBytes: () => read,
    },
  });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = () => {
      const entity = world.spawn();
      addTransform3D(world, entity, { z: 3 });
      world.add(entity, Camera3D, { projection: "orthographic", height: 2 });
      return entity;
    };
    camera();
    const texture = targetTexture(assets, "pair");
    world.add(camera(), RenderTarget2D, {
      texture,
      width: 128,
      height: 64,
      everyFrames: 0,
      clearAlpha: 0,
    });
    // The HUD's red backing is visible through the empty part of the frozen target.
    s.sprite("white", 108, 10, 32, 16, 3, { tint: 0xff0000 });
    const inset = world.spawn();
    addTransform(world, inset, { x: 108, y: 10, scaleX: 0.25, scaleY: 0.25 });
    world.add(inset, Sprite, { texture, layer: 3, zIndex: 1 });
    const source = assets.asset("model3d", path);
    const actor = world.spawn();
    addTransform3D(world, actor, {});
    world.add(actor, Model3D, { source });
    await Effect.runPromise(assets.whenLoaded());
    render.requestFrameDiagnostic();
    s.frame();
    const cost = render.consumeFrameDiagnostic()!.spatial!;
    check("both cameras submit two imported instances", cost.instances === 4, cost.instances);
    check(
      "each camera counts the morph and imported batch once for the same actor",
      cost.views.length === 2 &&
        cost.views.every(
          ({ batches }) =>
            batches?.length === 2 &&
            batches.every((item) => item.draws === 1 && item.key === String(actor)) &&
            batches.some((item) => item.fallback === "morph targets") &&
            batches.some((item) => item.fallback === "imported instances"),
        ),
      cost.views.map((view) => view.batches),
    );
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("Missing spatial renderer");
    async function verify(label: string, morphed: number, empty: number) {
      const picture = await s.pixels();
      const centers = [
        [morphed, 16],
        [empty, 16],
        [32, 48],
        [64, 48],
        [96, 48],
      ] as const;
      const colors = centers.map(([x, y]) => picture.at(x, y));
      const before = picture.all();
      const results = [];
      for (const [x, y] of centers) {
        const hit = await pick(s, x, y);
        results.push(
          hit.kind === "hit" && hit.entity === actor && hit.world === world ? "actor" : hit.kind,
        );
      }
      const green = [0, 255, 0];
      const black = [0, 0, 0];
      check(
        label,
        close(colors, [green, black, green, black, green]) &&
          results.join() === "actor,miss,actor,miss,actor",
        { colors, results },
      );
      await sameColor(s, "model picks preserve the main picture at x=" + morphed, before);
    }
    await verify("the morphed triangle and both imported slots select their model", 64, 32);
    world.add(actor, Surface3D, { slot: "Green" });
    world.flush();
    world.set(actor, Surface3D, {
      shader: surfaceHandle(TEST_PATTERN),
      alphaMode: "blend",
      color: 0xffffff,
      sourceAlpha: "premultiplied",
      wrapU: "repeat",
      wrapV: "repeat",
    });
    spatial.bindUniforms({ world: "game", entity: actor }, TEST_PATTERN).commit({
      time: 0,
      map: assets.texture("white"),
      uniforms: {},
    });
    const invalid = await Effect.runPromise(Effect.flip(render.prepare()));
    check(
      "a missing model attribute identifies the material, slot and input",
      /pattern\.shader\.wgsl.*Green.*missing uv/.test(invalid.detail),
      invalid.detail,
    );
    world.remove(actor, Surface3D);
    world.flush();
    function reload(weight: number) {
      descriptor = model(weight);
      if (!(assets as AssetRegistry).reload("model3d", path))
        throw new Error("Model reload failed");
    }
    // Reload publishes at a frame boundary. Straddle that boundary with a real GPU read.
    const swap = async (x: number) => {
      const original = spatial.model(source);
      const deadline = performance.now() + 5000;
      for (;;) {
        if (performance.now() > deadline) throw new Error("Model replacement never published");
        const pending = pick(s, x, 16);
        (assets as AssetRegistry).advance(0);
        const result = await pending;
        if (spatial.model(source) !== original) {
          const interrupted = await Effect.runPromiseExit(render.screenshot());
          s.frame();
          const recovered = await Effect.runPromiseExit(render.screenshot());
          check(
            "a model swap at x=" + x + " blocks capture until the first complete frame",
            interrupted._tag === "Failure" && recovered._tag === "Success",
            [interrupted._tag, recovered._tag],
          );
          check(
            "the read at x=" + x + " spanning the model swap becomes stale",
            result.kind === "stale",
            result.kind,
          );
          return;
        }
        if (result.kind !== "hit" || result.entity !== actor || result.world !== world) {
          throw new Error("The current model became unpickable before replacement: " + result.kind);
        }
      }
    };
    reload(0);
    await swap(64);
    const portrait = render.targetViews[0]?.view;
    if (portrait?.kind !== "3d") throw new Error("Missing model portrait");
    const stale = await spatial.pick(portrait, 64, 16);
    check(
      "a frozen picture cannot select a replacement source",
      stale.kind === "stale",
      stale.kind,
    );
    await verify("a new source swaps the morph while retaining imported slots", 32, 64);

    const current = spatial.model(source);
    read = delayed;
    reload(1);
    await Effect.runPromise(Deferred.await(requested));
    const [interrupted] = await Promise.all([pick(s, 32, 16), s.loseGpu()]);
    check(
      "the replacement device has no published camera or portrait before its first draw",
      render.displayedViews.length === 0 && !render.displayedTarget(texture),
      { canvas: render.displayedViews.length, portrait: !!render.displayedTarget(texture) },
    );
    s.frame();
    const [before, available, after] = await Promise.all([
      displayed(s),
      pick(s, 32, 16),
      displayed(s),
    ]);
    const hud = [before.at(100, 6), before.at(108, 6)];
    check(
      "loss during reload retires the read and restores the current model, transparent target and HUD",
      interrupted.kind === "stale" &&
        spatial.model(source) === current &&
        available.kind === "hit" &&
        available.entity === actor &&
        available.world === world &&
        before.bytes.every((v, i) => v === after.bytes[i]) &&
        close(hud, [
          [0, 255, 0],
          [255, 0, 0],
        ]),
      { interrupted: interrupted.kind, available: available.kind, hud },
    );
    Deferred.doneUnsafe(resume, Effect.void);
    await swap(32);
    await verify("the pending reload publishes to the recovered device", 64, 32);
  } finally {
    s.dispose();
  }
}

function tricolor() {
  const path = "tricolor.glb";
  const data = new Float32Array([
    // POSITION
    -0.4, -0.4, 0, 0.4, -0.4, 0, 0, 0.4, 0,
    // TEXCOORD_0
    0, 0, 1, 0, 0.5, 1,
    // NORMAL
    0, 0, 1, 0, 0, 1, 0, 0, 1,
  ]);
  const slots = ["Left", "Middle", "Right"];
  const colors = [
    [1, 0, 0, 1],
    [1, 1, 1, 1],
    [0, 0, 1, 1],
  ];
  const descriptor: ModelDescriptor3D = {
    version: 1,
    bufferBytes: data.byteLength,
    decodedBufferBytes: data.byteLength,
    scenes: ["Main"],
    defaultScene: "Main",
    materials: slots,
    clips: [],
    nodeNames: slots,
    bounds: null,
    resources: [{ uri: "0.bin", path: path + ".parts/abcdef/0.bin" }],
    gltf: {
      asset: { version: "2.0" },
      extensionsUsed: ["KHR_materials_unlit"],
      scenes: [{ name: "Main", nodes: [0] }],
      // A mesh can parent other meshes. Batching one must never hide a descendant.
      nodes: [
        { name: "Left", mesh: 0, translation: [-1, 0, 0], children: [1] },
        { name: "Middle", mesh: 1, translation: [1, 0, 0], children: [2] },
        { name: "Right", mesh: 2, translation: [1, 0, 0] },
      ],
      meshes: slots.map((_, material) => ({
        primitives: [{ attributes: { POSITION: 0, TEXCOORD_0: 1, NORMAL: 2 }, material }],
      })),
      materials: slots.map((name, i) => ({
        name,
        doubleSided: true,
        extensions: { KHR_materials_unlit: {} },
        pbrMetallicRoughness: { baseColorFactor: colors[i] },
      })),
      accessors: [
        {
          componentType: 5126,
          type: "VEC3",
          count: 3,
          bufferView: 0,
          min: [-0.4, -0.4, 0],
          max: [0.4, 0.4, 0],
        },
        { componentType: 5126, type: "VEC2", count: 3, bufferView: 0, byteOffset: 36 },
        { componentType: 5126, type: "VEC3", count: 3, bufferView: 0, byteOffset: 60 },
      ],
      bufferViews: [{ buffer: 0, byteLength: data.byteLength }],
      buffers: [{ uri: "0.bin", byteLength: data.byteLength }],
    },
  };
  return {
    path,
    platform: {
      fetchText: () => Effect.succeed(JSON.stringify(descriptor)),
      fetchBytes: () => Effect.succeed(new Uint8Array(data.buffer)),
    },
  };
}

async function modelCutaway() {
  const { path, platform } = tricolor();
  const s = await makeApp(256, 128, { graphics3D: true, platform });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 3 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2, clearColor: 0xff00ff });
    const lamp = world.spawn();
    addTransform3D(world, lamp, { z: 2 });
    world.add(lamp, Light3D, { kind: "point", intensity: 8, range: 5 });
    const white = compileSpatialShaderSource(
      `// @spatial pbr
fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(1.0); }`,
      "scratch/white.shader.wgsl",
    );
    const actor = world.spawn();
    addTransform3D(world, actor);
    world.add(actor, Model3D, { source: assets.asset("model3d", path) });
    world.add(actor, Surface3D, { slot: "Middle", shader: surfaceHandle(white) });
    world.add(actor, Cutaway3D, { mode: "clip", feather: 0 });
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    spatial.bindUniforms({ world: "game", entity: actor }, white).commit();
    await Effect.runPromise(assets.whenLoaded());
    const view = { world: "game", entity: eye, seat: 0 } as const;
    // Draw the clipped variant first, before an unclipped draw can set a white GL attribute.
    spatial.setCutaway(view, {
      at: { x: 0, y: 0, z: -1 },
      groups: 1,
      radiusPixels: 8,
      fadeSeconds: 0,
    });
    s.frame();
    const cut = await s.pixels("display");
    shots["model-cutaway"] = cut.png;
    const opening = cut.at(128, 64);
    const edge = cut.at(128, 78);
    spatial.setCutaway(view);
    s.frame();
    const solid = await s.pixels("display");
    const center = solid.at(128, 64);
    const reference = solid.at(128, 78);
    check(
      "a lit PBR model slot without COLOR_0 keeps its white tint around a cutaway",
      center.every((value) => value > 160) &&
        reference.every((value) => value > 160) &&
        close([opening, edge], [[255, 0, 255], reference]),
      { opening, edge, center, reference },
    );
  } finally {
    s.dispose();
  }
}

async function submissionCosts() {
  const { path, platform } = tricolor();
  const s = await makeApp(480, 160, { graphics3D: true, platform });
  const { world, assets, render } = s;
  const counter = new GpuWorkCounter();
  try {
    world.remove(s.camera, Camera2D);
    const camera = (layerMask: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { z: 3 });
      world.add(id, Camera3D, { projection: "orthographic", height: 6, layerMask });
      return id;
    };
    const main = camera(3);
    const secondary = camera(1);
    world.add(secondary, RenderTarget2D, {
      texture: targetTexture(assets, "cost"),
      width: 480,
      height: 160,
      everyFrames: 0,
    });
    const source = assets.asset("model3d", path);
    const actors = [-6, -3, 0, 3, 6].map((x, i) => {
      const id = world.spawn();
      addTransform3D(world, id, { x, scaleX: i === 4 ? -1 : 1 });
      world.add(id, Model3D, { source, layer: i < 2 ? 0 : 1 });
      return id;
    });
    await Effect.runPromise(assets.whenLoaded());
    const capture = async () => {
      const handle = render.requestFrameDiagnostic();
      counter.take();
      s.frame();
      const calls = counter.take();
      const diagnostic = await measuredFrame(render, handle);
      const summary = summarizeRenderDiagnostic(diagnostic);
      const mainView = summary.spatialGroups!.find((row) => row.camera === main)!;
      const second = summary.spatialGroups!.find((row) => row.camera === secondary)!;
      return {
        mainView,
        second,
        draws: calls.draws,
        uploads: diagnostic.stats.uploadBytes,
        stats: diagnostic.stats.draws,
        timing: summary.timing.scope,
        measuredPasses: diagnostic.passes.filter((pass) => pass.gpuMs !== undefined).length,
        timer: diagnostic.spatial!.caps!.timestampQuery,
        unavailable: diagnostic.gpuUnavailable,
      };
    };
    const first = await capture();
    const steady = await capture();
    world.setField(actors[0]!, Transform3D, "x", -5.75);
    const moved = await capture();
    const still = await capture();
    const pixels = await s.pixels();
    const groups = moved.mainView.byDraws;
    const uploads = moved.mainView.byUploadedBytes;
    const total = uploads.reduce((sum, row) => sum + row.uploadedBytes, 0);
    const shared = groups.filter((row) => !row.fallback);
    const fallback = groups.filter((row) => row.fallback);
    check(
      "shared model groups follow each submitting camera and a held target has no new work",
      first.second.refreshed &&
        first.second.byDraws.length === 3 &&
        first.second.byDraws.every((row) => row.instances === 2 && row.model === path) &&
        !moved.second.refreshed &&
        !moved.second.byDraws.length &&
        !moved.second.byUploadedBytes.length &&
        shared.length === 6 &&
        shared.every((row) => row.instances === 2 && row.draws === 1 && row.model === path) &&
        fallback.length === 3 &&
        fallback.every(
          (row) =>
            row.model === path &&
            row.fallback === "reflected or singular transform" &&
            row.draws === 1,
        ) &&
        moved.timing === "shared-passes" &&
        (moved.timer ? moved.measuredPasses > 0 : moved.unavailable === "unsupported") &&
        groups.every((row) => !("gpuMs" in row)) &&
        pixels.at(240, 80)[0]! > 200,
      { first, moved },
    );
    check(
      `ranked model uploads match one moved three-part instance (${moved.draws} draws, ${moved.uploads}-${still.uploads} bytes, timed passes ${moved.measuredPasses})`,
      uploads.length === 3 &&
        uploads.every((row) => row.uploadedBytes === 64) &&
        total === moved.uploads - still.uploads &&
        !steady.mainView.byUploadedBytes.length &&
        !still.mainView.byUploadedBytes.length &&
        groups.every((row, i) => !i || groups[i - 1]!.key <= row.key) &&
        moved.draws === moved.stats &&
        moved.draws === still.draws,
      { steady, moved, still },
    );
    world.setField(actors[4]!, Model3D, "layer", 2);
    const hidden = await capture();
    for (const actor of actors.slice(0, 4)) world.setField(actor, Model3D, "layer", 2);
    const empty = await capture();
    check(
      "removing the fallback and shared groups subtracts their submitted draws",
      moved.draws - hidden.draws === fallback.length &&
        hidden.mainView.byDraws.length === shared.length &&
        moved.draws - empty.draws === groups.reduce((sum, row) => sum + row.draws, 0) &&
        !empty.mainView.byDraws.length,
      { moved, hidden, empty },
    );
  } finally {
    counter.stop();
    s.dispose();
  }
}

async function multipart() {
  const { path, platform } = tricolor();
  const s = await makeApp(480, 160, { graphics3D: true, presentationEntities: 16, platform });
  const { world, assets, render } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = () => {
      const id = world.spawn();
      addTransform3D(world, id, { z: 3 });
      world.add(id, Camera3D, { projection: "orthographic", height: 10, layerMask: 1 });
      return id;
    };
    camera();
    world.add(camera(), RenderTarget2D, {
      texture: targetTexture(assets, "tricolor"),
      width: 480,
      height: 160,
      everyFrames: 0,
    });
    const source = assets.asset("model3d", path);
    const map = assets.texture("white");
    const actors = Array.from({ length: 100 }, (_, i) => {
      const id = world.spawn();
      addTransform3D(world, id, { x: (i % 10) * 3 - 13.5, y: 4.5 - Math.floor(i / 10) });
      world.add(id, Model3D, { source });
      return id;
    });
    await Effect.runPromise(assets.whenLoaded());
    render.requestFrameDiagnostic();
    s.frame();
    const cost = render.consumeFrameDiagnostic()!.spatial!;
    const image = await s.pixels();
    shots["spatial-multipart"] = image.png;
    const rgb = [
      [255, 0, 0],
      [255, 255, 255],
      [0, 0, 255],
    ];
    const centers = [8, 24, 40];
    const complete = actors.every((_, i) =>
      close(
        centers.map((x) => image.at(x + (i % 10) * 48, 8 + Math.floor(i / 10) * 16)),
        rgb,
      ),
    );
    check(
      "each camera draws 100 nested three-part models in three submissions",
      complete &&
        cost.views.length === 2 &&
        cost.views.every(
          (v) =>
            v.instances === 300 &&
            v.triangles === 303 &&
            v.batches?.length === 3 &&
            v.batches.every((b) => !b.fallback && b.instances === 100 && b.draws === 1),
        ),
      { complete, views: cost.views.map((v) => [v.instances, v.batches?.length, v.draws]) },
    );
    const first = actors[0]!;
    world.add(first, SurfaceOverride3D, {
      slot: "Middle",
      fields: SurfaceField.Tint,
      tint: 0x00ff00,
    });
    render.requestFrameDiagnostic();
    s.frame();
    const split = render.consumeFrameDiagnostic()!.spatial!.views.find((v) => v.refreshed)!;
    const changed = await s.pixels();
    const samples = [8, 24, 40, 72].map((x) => changed.at(x, 8));
    const owners = [];
    for (const x of [8, 24, 40, 72]) {
      const hit = await pick(s, x, 8);
      owners.push(hit.kind === "hit" && hit.world === world ? hit.entity : hit.kind);
    }
    check(
      "a unique middle slot keeps its own pixels and the batched parent and child keep their owners",
      split.instances === 299 &&
        split.triangles === 303 &&
        close(samples, [rgb[0]!, [0, 255, 0], rgb[2]!, rgb[1]!]) &&
        owners.join() === [first, first, first, actors[1]].join(),
      { samples, owners, instances: split.instances },
    );
    world.setField(first, Model3D, "layer", 1);
    s.frame();
    const held = render.targetViews[0]?.view;
    if (held?.kind !== "3d" || render.spatial.kind !== "rendered")
      throw new Error("missing held model");
    const old = await render.spatial.pick(held, 40, 8);
    const live = await pick(s, 40, 8);
    check(
      "a frozen part retains its owner after the live batch loses one layer",
      old.kind === "hit" && old.entity === first && live.kind === "miss",
      { old: old.kind, live: live.kind },
    );
    world.destroyImmediate(first);
    const replacement = world.spawn();
    const stale = await render.spatial.pick(held, 40, 8);
    check(
      "a frozen batch never selects a reused slot",
      entitySlot(replacement) === entitySlot(first) && stale.kind === "stale",
      { first, replacement, result: stale.kind },
    );
    for (const id of actors.slice(1)) world.destroyImmediate(id);
    render.setQuality("medium");
    const light = world.spawn();
    addTransform3D(world, light, {
      x: -12,
      z: 12,
      qy: -Math.sin(Math.PI / 8),
      qw: Math.cos(Math.PI / 8),
    });
    world.add(light, Light3D, {
      kind: "directional",
      intensity: 3,
      castShadow: true,
      // The draw counts below measure one shadow pass per batch.
      shadowCascades: 1,
      shadowSize: 40,
    });
    const wall = world.spawn();
    addTransform3D(world, wall, { scaleX: 30, scaleY: 10 });
    world.add(wall, Primitive3D, { kind: "plane", receiveShadow: true });
    const visuals = s.app.presentation;
    const casters = [-1.5, 1.5].map((y) => {
      const id = visuals.spawn();
      addTransform3D(visuals, id, { x: -17, y, z: 3 });
      visuals.add(id, Model3D, { source, castShadow: true });
      visuals.add(id, VisibilityRange3D, { shadowFar: 28 });
      return id;
    });
    const shadows = async () => {
      render.requestFrameDiagnostic();
      s.frame();
      const view = render.consumeFrameDiagnostic()!.spatial!.views.find((v) => v.refreshed)!;
      const pixels = await s.pixels();
      return {
        samples: [56, 104].flatMap((y) => [16, 32].map((x) => pixels.at(x, y)[0]!)),
        instances: view.instances,
        draws: view.draws,
        triangles: view.triangles,
        batches: view.batches,
      };
    };
    const shaded = await shadows();
    visuals.add(casters[0]!, Surface3D, {
      slot: "Middle",
      side: "double",
      shader: surfaceHandle(TEST_PATTERN),
    });
    visuals.flush();
    render.spatial
      .bindUniforms({ world: "presentation", entity: casters[0]! }, TEST_PATTERN)
      .commit({ time: 0, map, uniforms: {} });
    // The first bind also draws the texture conversion. Compare steady shadow work.
    s.frame();
    const custom = await shadows();
    check(
      "a programmed slot casts separately while its rigid siblings stay batched",
      custom.samples.every((v) => v < 30) &&
        custom.draws === shaded.draws + 1 &&
        custom.triangles === shaded.triangles &&
        custom.instances === 0 &&
        custom.batches?.filter((b) => !b.fallback && b.instances === 2).length === 2 &&
        custom.batches.some((b) => b.fallback === "custom program" && b.draws === 1),
      custom,
    );
    for (const id of casters) visuals.setField(id, VisibilityRange3D, "shadowFar", 8);
    const lit = await shadows();
    check(
      "offscreen multipart batches cast onto a visible receiver only within shadow reach",
      shaded.instances === 0 &&
        shaded.batches?.length === 3 &&
        shaded.batches.every(
          (b) => b.instances === 2 && b.draws === 1 && b.uploadedBytes === 2 * 64,
        ) &&
        shaded.samples.every((v) => v < 30) &&
        lit.samples.every((v) => v > 150) &&
        shaded.draws === lit.draws + 3,
      { shaded, lit },
    );
  } finally {
    s.dispose();
  }
}

async function highestSlots() {
  const s = await makeApp(128, 64, {
    graphics3D: true,
    maxEntities: MAX_CAPACITY,
    presentationEntities: MAX_CAPACITY,
  });
  const { world, app } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    function last(owner: World, x: number, color: number) {
      while (owner.aliveCount < MAX_CAPACITY - 1) owner.spawn();
      const entity = owner.spawn();
      addTransform3D(owner, entity, { x });
      owner.add(entity, Primitive3D, { kind: "plane" });
      owner.add(entity, Surface3D, { kind: "basic", color });
      return entity;
    }
    const game = last(world, -1, 0xff0000);
    const shown = last(app.presentation, 1, 0x00ff00);
    s.frame();
    const image = await s.pixels();
    const before = image.all();
    const colors = [image.at(32, 32), image.at(96, 32)];
    const left = await pick(s, 32, 32);
    const right = await pick(s, 96, 32);
    check(
      "the same slot 65535 selects distinct game and presentation entities",
      entitySlot(game) === 65535 &&
        game === shown &&
        close(colors, [
          [255, 0, 0],
          [0, 255, 0],
        ]) &&
        left.kind === "hit" &&
        left.world === world &&
        left.entity === game &&
        right.kind === "hit" &&
        right.world === app.presentation &&
        right.entity === shown,
      { game, shown, colors, left: left.kind, right: right.kind },
    );
    await sameColor(s, "both World picks preserve the main picture", before);
  } finally {
    s.dispose();
  }
}

async function cutawayPicks() {
  const s = await makeApp(256, 128, { graphics3D: true, presentationEntities: 16 });
  const { world, render, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("expected spatial render");
    const camera = (seat: number, portrait = false) => {
      const id = world.spawn();
      addTransform3D(world, id, { z: 4 });
      world.add(id, Camera3D, {
        projection: "orthographic",
        height: 2,
        viewportWidth: portrait ? 1 : 0.5,
        viewportX: seat * 0.5,
      });
      if (!portrait) s.app.get(LocalCamera).setSeat(id, seat);
      return { world: "game" as const, entity: id, seat };
    };
    const left = camera(0),
      right = camera(1);
    const held = { ...camera(0, true), destination: targetTexture(assets, "held-roof") };
    world.add(held.entity, RenderTarget2D, {
      texture: held.destination,
      width: 128,
      height: 128,
      everyFrames: 0,
    });
    const plane = (z: number, color: number, scaleX = 2) => {
      const id = world.spawn();
      addTransform3D(world, id, { z, scaleX, scaleY: 2 });
      world.add(id, Primitive3D, { kind: "plane" });
      world.add(id, Surface3D, { kind: "basic", color });
      return id;
    };
    const ground = plane(0, 0x00ff00),
      wall = plane(2, 0x0000ff, 0.1);
    const visuals = s.app.presentation;
    const roof = (x: number, group: number) => {
      const id = visuals.spawn();
      addTransform3D(visuals, id, { x, z: 1, scaleY: 2 });
      visuals.add(id, Primitive3D, { kind: "plane" });
      visuals.add(id, Surface3D, { kind: "basic", color: 0xff0000 });
      visuals.add(id, Cutaway3D, { group, mode: "clip", feather: 0 });
      visuals.add(id, VisibilityRange3D);
      return id;
    };
    const west = roof(-0.5, 1),
      east = roof(0.5, 2);
    const focus = (x: number, groups: number) => ({
      at: { x, y: 0, z: 0 },
      groups,
      radiusPixels: 38,
      fadeSeconds: 0,
    });
    spatial.setCutaway(left, focus(-0.5, 1));
    spatial.setCutaway(right, focus(0.5, 2));
    spatial.setCutaway(held, focus(-0.5, 1));
    await Effect.runPromise(assets.whenLoaded([held.destination]));
    render.requestFrameDiagnostic();
    s.frame();
    const diagnostic = render.consumeFrameDiagnostic()?.spatial?.views;
    const image = await s.pixels();
    const colors = [32, 64, 96, 160, 192, 224].map((x) => image.at(x, 64));
    const red = [255, 0, 0],
      green = [0, 255, 0],
      blue = [0, 0, 255];
    check(
      "two seat-local openings preserve an unmarked wall and ordinary depth",
      close(colors, [green, blue, red, red, blue, green]) &&
        diagnostic?.every((item) => item.captures === 0) === true,
      { colors, diagnostic },
    );
    const picks = [];
    for (const x of [32, 64, 96, 160, 192, 224]) {
      const view = render.views.find((v) => v.seat === (x < 128 ? 0 : 1));
      if (view?.kind !== "3d") throw new Error("missing seat");
      const hit = await spatial.pick(view, x, 64);
      picks.push(hit.kind === "hit" ? hit.entity : hit.kind);
    }
    check(
      "displayed picks agree at every opening, wall and intact roof",
      picks.join() === [ground, wall, east, west, wall, ground].join(),
      picks,
    );
    spatial.setCutaway(held, undefined);
    spatial.setCutaway(left, undefined);
    render.requestFrameDiagnostic();
    s.frame();
    const updated = render.consumeFrameDiagnostic()?.spatial?.views;
    const portrait = render.targetViews[0]?.view;
    if (portrait?.kind !== "3d") throw new Error("missing target");
    const frozen = await spatial.pick(portrait, 32, 64),
      live = await pick(s, 32, 64);
    check(
      "the portrait keeps its opening after the canvas clears",
      diagnostic?.some((view) => view.target === held.destination && view.refreshed) === true &&
        updated?.some((view) => view.target === held.destination && !view.refreshed) === true &&
        frozen.kind === "hit" &&
        frozen.entity === ground &&
        live.kind === "hit" &&
        live.world === visuals &&
        live.entity === west,
      {
        frozen: frozen.kind === "hit" ? frozen.entity : frozen.kind,
        live: live.kind === "hit" ? live.entity : live.kind,
        ground,
        west,
        updated,
      },
    );
    // The rotated boxes touch the viewport, while both spheres lie wholly outside it.
    for (const x of [-1.6, 1.6]) {
      const id = visuals.spawn();
      addTransform3D(visuals, id, {
        x,
        z: 1,
        qz: Math.sin(Math.PI / 8),
        qw: Math.cos(Math.PI / 8),
      });
      visuals.add(id, Primitive3D, { kind: "sphere" });
      visuals.add(id, Cutaway3D, { group: x < 0 ? 4 : 8 });
      visuals.add(id, VisibilityRange3D);
    }
    spatial.setCutaway(left, focus(0.5, 2));
    spatial.setCutaway(right, undefined);
    render.requestFrameDiagnostic();
    s.frame();
    const swapped = render.consumeFrameDiagnostic()!.spatial!.views;
    const active = await pick(s, 96, 64);
    const other = render.views.find((v) => v.seat === 1);
    if (other?.kind !== "3d") throw new Error("missing second seat");
    const closed = await spatial.pick(other, 224, 64);
    const solid = await spatial.pick(portrait, 96, 64);
    const clearLeft = updated!.find((v) => v.camera === left.entity)!;
    const openRight = updated!.find((v) => v.camera === right.entity)!;
    const openLeft = swapped.find((v) => v.camera === left.entity)!;
    const clearRight = swapped.find((v) => v.camera === right.entity)!;
    check(
      "only the clear seat batches both roof groups when the opening changes seats",
      clearLeft.instances === openLeft.instances + 2 &&
        clearRight.instances === openRight.instances + 2 &&
        clearLeft.draws + 1 === openLeft.draws &&
        clearRight.draws + 1 === openRight.draws &&
        clearLeft.triangles === openLeft.triangles &&
        clearRight.triangles === openRight.triangles &&
        active.kind === "hit" &&
        active.world === world &&
        active.entity === ground &&
        closed.kind === "hit" &&
        closed.world === visuals &&
        closed.entity === east &&
        solid.kind === "hit" &&
        solid.world === visuals &&
        solid.entity === east,
      { updated, swapped, active: active.kind, closed: closed.kind, solid: solid.kind },
    );
    // A third, closer layer has its own aperture. The unmarked wall behind it still wins.
    const foreground = plane(3, 0xff00ff, 0.36);
    world.add(foreground, Cutaway3D, { group: 0x80000000, mode: "clip", feather: 0 });
    const westPoint = world.spawn();
    addTransform3D(world, westPoint, { x: -0.5 });
    const westFocus = {
      ...focus(-0.5, 1),
      at: { world: "game" as const, entity: westPoint },
      radiusPixels: 12,
    };
    const eastFocus = focus(0.5, 2);
    const frontFocus = { ...focus(0, 0x80000000), radiusPixels: 6 };
    spatial.setCutaway(left, westFocus, eastFocus, frontFocus);
    s.frame();
    const openings = await s.pixels();
    const samples = [32, 48, 64, 72, 96, 112].map((x) => openings.at(x, 64));
    const through = await pick(s, 64, 64);
    const edge = await pick(s, 72, 64);
    check(
      "three disjoint openings respect their own radii and the first surviving layer",
      close(samples, [green, red, blue, [255, 0, 255], green, green]) &&
        through.kind === "hit" &&
        through.entity === wall &&
        edge.kind === "hit" &&
        edge.entity === foreground,
      { samples, through: through.kind, edge: edge.kind },
    );
    const allOpen = openings.all();
    shots["cutaway-all"] = openings.png;
    spatial.setCutaway(left, frontFocus, westFocus, eastFocus);
    s.frame();
    await sameColor(s, "focus order preserves every pixel", allOpen);
    addTransform3D(world, westPoint, { x: -0.5, z: 2 });
    s.frame();
    const ahead = await s.pixels();
    const intact = await pick(s, 32, 64);
    check(
      "a roof behind its own focus stays solid while nearer groups open",
      close([ahead.at(32, 64), ahead.at(64, 64), ahead.at(96, 64)], [red, blue, green]) &&
        intact.kind === "hit" &&
        intact.world === visuals &&
        intact.entity === west,
      { west: ahead.at(32, 64), east: ahead.at(96, 64), pick: intact.kind },
    );
    addTransform3D(world, westPoint, { z: 6 });
    s.frame();
    const lost = await s.pixels();
    const closedWest = lost.all();
    shots["cutaway-lost"] = lost.png;
    check(
      "losing one focus closes only its opening",
      close([lost.at(32, 64), lost.at(64, 64), lost.at(96, 64)], [red, blue, green]),
      lost.at(32, 64),
    );
    addTransform3D(world, westPoint, { x: -3, z: 0 });
    s.frame();
    await sameColor(s, "a focus outside the viewport leaves the other openings intact", closedWest);
    world.destroyImmediate(westPoint);
    const replacement = world.spawn();
    addTransform3D(world, replacement, { x: -0.5 });
    s.frame();
    check("a fresh target reuses the old slot", entitySlot(replacement) === entitySlot(westPoint), {
      replacement,
      westPoint,
    });
    await sameColor(s, "recycling the target cannot reopen a stale focus", closedWest);
    spatial.setCutaway(
      left,
      { ...westFocus, at: { ...westFocus.at, entity: replacement } },
      eastFocus,
      frontFocus,
    );
    s.frame();
    await sameColor(s, "rebinding the new target restores its opening", allOpen);
    await s.loseGpu();
    s.frame();
    await sameColor(s, "all three openings survive device recovery", allOpen);
  } finally {
    s.dispose();
  }
}

async function cutawayDecalReceivers() {
  const s = await makeApp(256, 128, {
    graphics3D: true,
    presentationEntities: 16,
    textureFilter: "nearest",
  });
  const { world, assets } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const visuals = s.app.presentation;
    for (const x of [-1, 1]) {
      const id = visuals.spawn();
      addTransform3D(visuals, id, { x, z: 1 });
      visuals.add(id, Primitive3D, { kind: "plane" });
      visuals.add(id, Surface3D, { kind: "basic", color: 0xff0000 });
      visuals.add(id, Cutaway3D, { group: x < 0 ? 1 : 2 });
      visuals.add(id, VisibilityRange3D);
    }
    // Six runs on one wall and seven on the other fit independently.
    for (let i = 0; i < 13; ++i) {
      const id = world.spawn();
      addTransform3D(world, id, { x: i < 6 ? -1 : 1, y: ((i % 7) - 3) * 0.13, z: 1.1 });
      world.add(id, Decal3D, {
        texture: assets.texture(i % 2 ? "yellow" : "white"),
        width: 0.3,
        height: 0.1,
        depth: 0.2,
        order: i,
      });
    }
    // Only the lit panel in the gap can receive this normal map.
    const panel = world.spawn();
    addTransform3D(world, panel, { z: 1, scaleX: 0.75 });
    world.add(panel, Primitive3D, { kind: "plane" });
    world.add(panel, Surface3D, { kind: "standard" });
    const sun = world.spawn();
    addTransform3D(world, sun, { qy: Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8) });
    world.add(sun, Light3D, { kind: "directional", intensity: Math.PI });
    const id = world.spawn();
    addTransform3D(world, id, { z: 1.1 });
    const level = assets.texture("level");
    world.add(id, Decal3D, {
      texture: assets.texture("white"),
      normalMap: assets.texture("slopes"),
      width: 0.5,
    });
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    const image = await s.pixels();
    const colors = [64, 192].map((x) => image.at(x, 64));
    const slopes = [image.at(120, 64), image.at(136, 64)];
    check(
      "the projected normal lights opposite slopes between the cutaway groups",
      slopes[0]![0]! > 220 && slopes[1]![0]! > 100 && slopes[1]![0]! < 175,
      slopes,
    );
    shots["decal-neighbors"] = image.png;
    check(
      "each cutaway wall receives only its own decals",
      close(colors, [
        [255, 255, 0],
        [255, 255, 255],
      ]),
      colors,
    );
    world.setField(panel, Surface3D, "normalMap", assets.texture("slopes"));
    world.set(id, Decal3D, { normalMap: level, opacity: 0.5 });
    const litPanel = async () => {
      s.frame();
      const image = await s.pixels();
      return [image.at(120, 64), image.at(136, 64)];
    };
    const mixed = await litPanel();
    world.setField(id, Decal3D, "opacity", 1);
    const flat = await litPanel();
    world.setField(id, Decal3D, "opacity", 0);
    const transparent = await litPanel();
    world.destroyImmediate(id);
    const bare = await litPanel();
    check(
      "a projected normal combines with the standard receiver's own normal map",
      close(bare, transparent) &&
        close([flat[0]!], [flat[1]!]) &&
        flat[0]![0]! < mixed[0]![0]! &&
        mixed[0]![0]! < bare[0]![0]! &&
        flat[1]![0]! > mixed[1]![0]! &&
        mixed[1]![0]! > bare[1]![0]!,
      { mixed, flat, transparent, bare },
    );
  } finally {
    s.dispose();
  }
}

// A blue plane cuts through a one-metre red peak. A half-morphed peak
// clears it only at the centre. The same two rays must pick the visible color.
async function terrainMorph() {
  const heights = new Float32Array(17 * 17);
  heights[8 * 17 + 8] = 1;
  const ridge = { width: 16, depth: 16, columns: 16, rows: 16, heights };
  const s = await makeApp(256, 128, {
    graphics3D: "presentation",
    presentationEntities: 16,
    terrain: {
      ridge,
      slope: {
        width: 32,
        depth: 16,
        columns: 32,
        rows: 16,
        heights: Float32Array.from(
          { length: 33 * 17 },
          (_, i) => 0.5 * Math.sin(i % 17) + 0.01 * Math.floor(i / 17) ** 2,
        ),
      },
    },
  });
  const world = s.app.presentation;
  const { render } = s;
  try {
    s.world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const down = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
    const camera = world.spawn();
    addTransform3D(world, camera, { ...down, y: 12 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 4 });
    const sky = world.spawn();
    addTransform3D(world, sky);
    world.add(sky, Light3D, { kind: "ambient", intensity: 0.35 });
    const sun = world.spawn();
    const a = Math.atan(0.5) / 2;
    addTransform3D(world, sun, {
      qx: -Math.sin(a) * Math.SQRT1_2,
      qy: -Math.cos(a) * Math.SQRT1_2,
      qz: -Math.sin(a) * Math.SQRT1_2,
      qw: Math.cos(a) * Math.SQRT1_2,
    });
    world.add(sun, Light3D, {
      kind: "directional",
      intensity: 5,
      castShadow: true,
      shadowSize: 10,
      shadowFar: 40,
    });
    const peak = world.spawn();
    addTransform3D(world, peak);
    world.add(peak, Terrain3D, { source: "ridge", morphBand: 0.5, castShadow: true });
    world.add(peak, VisibilityRange3D, { tolerance: 12 });
    world.add(peak, Surface3D, {
      color: 0xff0000,
      side: "double",
      shader: surfaceHandle(TEST_DECAL_TERRAIN),
    });
    if (render.spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    render.spatial
      .bindUniforms({ world: "presentation", entity: peak }, TEST_DECAL_TERRAIN)
      .commit({});
    const plane = world.spawn();
    addTransform3D(world, plane, { ...down, y: 0.34, scaleX: 16, scaleY: 16 });
    world.add(plane, Primitive3D, { kind: "plane", receiveShadow: true });
    world.add(plane, Surface3D, { color: 0x0000ff });
    async function sample(height: number, expected: number[], label = "terrain-morph-" + height) {
      world.setField(camera, Camera3D, "height", height);
      s.frame();
      const image = await s.pixels();
      shots[label] = image.png;
      const points = [];
      for (const x of [128, 128 + 64 / height]) {
        const [r, , b] = image.at(x, 64);
        const hit = await pick(s, x, 64);
        points.push({
          x,
          r,
          b,
          shown: r! > b! ? peak : plane,
          picked: hit.kind === "hit" ? hit.entity : hit.kind,
        });
      }
      check(
        "terrain color, depth and displayed picks agree for " + label,
        points.every(({ shown, picked }, i) => shown === expected[i] && picked === shown),
        { points, expected },
      );
      return image.at(128 + Math.round((1.12 * 128) / height), 64)[2]!;
    }
    const shade = await sample(4, [peak, peak]);
    const half = await sample(8, [peak, plane]);
    const far = await sample(16, [plane, plane]);
    const zoom = await sample(4, [peak, peak]);
    check(
      "terrain casts its current silhouette after a level and zoom change",
      shade + 40 < half && shade + 40 < far && Math.abs(shade - zoom) < 5,
      { shade, half, far, zoom },
    );
    // Once both endpoints have been drawn, repeatedly zooming must reuse
    // their GPU state. Keep readback and picking outside this measurement.
    const counter = new GpuWorkCounter();
    try {
      for (const height of [16, 8, 4, 16, 4]) {
        world.setField(camera, Camera3D, "height", height);
        s.frame();
      }
      const work = counter.take();
      check(
        "warm terrain zooms reuse buffers, bindings and pipelines",
        work.buffers === 0 && work.bindGroups === 0 && work.pipelines === 0,
        work,
      );
    } finally {
      counter.stop();
    }

    // The closest point on the fixed tile is 11 m from the camera.
    world.setField(peak, Terrain3D, "morphBand", 0);
    world.setField(peak, VisibilityRange3D, "far", 8);
    const shadowOnly = await sample(4, [plane, plane], "terrain-shadow-only");
    world.set(peak, VisibilityRange3D, { far: 0, shadowFar: 8 });
    const colorOnly = await sample(4, [peak, peak], "terrain-color-only");
    check(
      "a fixed PBR tile casts beyond its color range until its shadow range excludes it",
      shadowOnly + 40 < colorOnly,
      { shadowOnly, colorOnly },
    );
    world.setField(peak, VisibilityRange3D, "shadowFar", 0);
    world.setField(peak, Terrain3D, "morphBand", 0.5);

    // In linear light, sRGB #80c0ff multiplied by #808040 rounds to #3d5f40.
    world.setField(peak, Surface3D, "color", 0x3d5f40);
    s.frame();
    const reference = (await s.pixels()).at(128, 64);
    world.setField(peak, Surface3D, "color", 0x80c0ff);
    const colors = new Uint32Array(heights.length).fill(0x808040);
    replaceTerrainSource(s.app, "ridge", { ...ridge, colors });
    s.frame();
    const painted = (await s.pixels()).at(128, 64);
    check("terrain paint preserves managed PBR lighting", close([painted], [reference]), {
      painted,
      reference,
    });

    const white = s.assets.texture("white");
    await Effect.runPromise(s.assets.whenLoaded([white]));
    world.set(peak, Surface3D, { shader: surfaceHandle(TEST_PATTERN), texture: white });
    render.spatial.bindUniforms({ world: "presentation", entity: peak }, TEST_PATTERN).commit({});
    s.frame();
    const unlit = (await s.pixels()).at(128, 64);
    replaceTerrainSource(s.app, "ridge", { ...ridge, heights: new Float32Array(heights.length) });
    s.frame();
    const lowered = await pick(s, 128, 64);
    replaceTerrainSource(s.app, "ridge", ridge);
    s.frame();
    const restored = (await s.pixels()).at(128, 64);
    const raised = await pick(s, 128, 64);
    check(
      "terrain edits update managed unlit color, depth and displayed picks",
      close(
        [unlit, restored],
        [
          [61, 95, 64],
          [128, 192, 255],
        ],
      ) &&
        lowered.kind === "hit" &&
        lowered.entity === plane &&
        raised.kind === "hit" &&
        raised.entity === peak,
      { unlit, restored, lowered: lowered.kind, raised: raised.kind },
    );

    world.remove(plane, Primitive3D);
    // Warm both index windows, then repaint just the middle of the same tile.
    async function terrainPixel(height: number) {
      world.setField(camera, Camera3D, "height", height);
      s.frame();
      return (await s.pixels()).at(128, 64);
    }
    replaceTerrainSource(s.app, "ridge", { ...ridge, colors });
    const beforeNear = await terrainPixel(4);
    const beforeFar = await terrainPixel(16);
    const green = colors.slice();
    for (let x = 4; x <= 12; x++) green.fill(0x00ff00, x * 17 + 4, x * 17 + 13);
    replaceTerrainSource(s.app, "ridge", { ...ridge, colors: green });
    const afterNear = await terrainPixel(4);
    const afterFar = await terrainPixel(16);
    const higher = heights.slice();
    higher[8 * 17 + 8] = 2;
    replaceTerrainSource(s.app, "ridge", { ...ridge, heights: higher, colors: green });
    const afterRaise = await terrainPixel(4);
    check(
      "terrain repaints both warm levels and retains the tint while sculpting",
      close([beforeNear, beforeFar], [unlit, unlit]) &&
        close([afterNear, afterFar, afterRaise], Array(3).fill([0, 192, 0])),
      { beforeNear, beforeFar, afterNear, afterFar, afterRaise },
    );
    world.setField(peak, Terrain3D, "visible", false);
    world.setField(camera, Camera3D, "clearColor", 0xff00ff);
    // Keep one corner coarse until the opposite tile has changed twice.
    // All four share the same non-planar field and rotated grid.
    const angle = 0.19;
    const tiles: EntityId[] = [];
    for (const [x, z] of [
      [0, 0],
      [0, 8],
      [16, 0],
      [16, 8],
    ] as const) {
      const tile = world.spawn();
      tiles.push(tile);
      addTransform3D(world, tile, { qy: Math.sin(angle), qw: Math.cos(angle) });
      world.add(tile, Terrain3D, {
        source: "slope",
        x,
        z,
        endX: x + 16,
        endZ: z + 8,
        castShadow: true,
        stride: x === 0 ? 3 : 1,
        morphBand: x === 0 ? 0 : 0.8,
      });
      world.add(tile, VisibilityRange3D, { tolerance: 6 });
      world.add(tile, Surface3D, {
        color: 0x00ff00,
        side: "double",
        shader: surfaceHandle(TEST_DECAL_TERRAIN),
      });
      render.spatial
        .bindUniforms({ world: "presentation", entity: tile }, TEST_DECAL_TERRAIN)
        .commit({});
    }
    for (const [height, shift, stride] of [
      [4, -0.25, 1],
      [8, 0, 2],
      [12, 0.25, 1],
      [8, 0, 1],
    ] as const) {
      world.setField(tiles[3]!, Terrain3D, "stride", stride);
      if (height === 8 && stride === 1) world.setField(tiles[0]!, Terrain3D, "stride", 1);
      world.setField(camera, Transform3D, "x", shift);
      world.setField(camera, Camera3D, "height", height);
      s.frame();
      const image = await s.pixels();
      shots["terrain-edge-" + height + "-" + stride] = image.png;
      let holes = 0;
      for (let y = 16; y < 112; y++)
        for (let x = 80; x < 176; x++) {
          const [r, g, b] = image.at(x, y);
          if (r! > g! || b! > g!) holes++;
        }
      const hits = [];
      const center = 128 - (shift * 128) / height;
      for (const [dx, dy] of [
        [-1, -1],
        [-1, 1],
        [1, -1],
        [1, 1],
      ] as const) {
        const hit = await pick(s, Math.floor(center + 3 * dx), 64 + 3 * dy);
        hits.push(hit.kind === "hit" ? hit.entity : hit.kind);
      }
      check(
        "four terrain tiles meet at " + height + " m span and stride " + stride,
        holes === 0 && hits.every((id, i) => id === tiles[i]),
        { holes, hits, tiles },
      );
    }
    world.set(sun, Transform3D, { ...down, qy: 0, qz: 0, y: 12 });
    world.setField(plane, Transform3D, "y", -1);
    world.add(plane, Primitive3D, { kind: "plane", receiveShadow: true });
    for (const tile of tiles) world.setField(tile, VisibilityRange3D, "shadowOnly", true);
    s.frame();
    const shaded = (await s.pixels()).all();
    world.setField(sun, Light3D, "castShadow", false);
    s.frame();
    const lit = (await s.pixels()).all();
    let leaks = 0;
    for (let y = 48; y < 80; y++)
      for (let x = 112; x < 144; x++) {
        const channel = (y * 256 + x) * 4 + 2;
        if (shaded[channel]! + 40 >= lit[channel]!) leaks++;
      }
    const center = (64 * 256 + 128) * 4 + 2;
    check(
      "four mixed-stride shadow casters cover the receiver at their shared corner",
      leaks === 0,
      { leaks, shaded: shaded[center], lit: lit[center] },
    );
  } finally {
    s.dispose();
  }
}

export const SPATIAL_MODEL_PICK_SUITES = {
  "spatial-terrain-morph": terrainMorph,
  "spatial-decals-receivers": decalReceivers,
  "spatial-decals-terrain": decalTerrain,
  "spatial-decals-views": decalViews,
  "spatial-pick-cutaway-decals": cutawayDecalReceivers,
  "spatial-pick-cutaway": cutawayPicks,
  "spatial-pick-model-fox": fox,
  "spatial-pick-model-cutaway": modelCutaway,
  "spatial-pick-model-parts": modelParts,
  "spatial-submission-costs": submissionCosts,
  "spatial-pick-model-multipart": multipart,
  "spatial-pick-model-slots": highestSlots,
};
