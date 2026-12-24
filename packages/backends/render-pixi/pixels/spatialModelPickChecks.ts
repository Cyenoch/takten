import { surfaceHandle } from "@takten/render";
import {
  Animations,
  animationPlugin,
  AnimationStateMachine,
  ANIMATION_DATA_VERSION,
  seek,
  type ModelAnimationData,
} from "@takten/animation";
import type { AssetRegistry, ModelDescriptor3D } from "@takten/assets";
import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import { MAX_CAPACITY, entitySlot, type World } from "@takten/ecs";
import {
  Cutaway3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  Primitive3D,
  Surface3D,
} from "@takten/graphics3d";
import { RenderTarget2D, targetTexture, type SurfaceProgram } from "@takten/render";
import { Sprite } from "@takten/sprite";
import { addTransform, addTransform3D } from "@takten/transform";
import { Deferred, Effect } from "effect";

import { check, close, shots } from "./report";
import { makeApp, type Scene } from "./scene";

declare const TEST_PATTERN: SurfaceProgram;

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
    world.setField(actor, Model3D, "visible", false);
    render.requestFrameDiagnostic();
    s.frame();
    const hidden = render.consumeFrameDiagnostic()!.spatial!;
    check(
      "A hidden actor costs no display pose, clone or upload",
      hidden.posedModels === 0 && hidden.skeletons === 0 && hidden.paletteUploads === 0,
      hidden,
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
    const instances = render.consumeFrameDiagnostic()?.spatial?.instances;
    check("both cameras submit two imported instances", instances === 4, instances);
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
  const s = await makeApp(256, 128, { graphics3D: true });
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
      roof = plane(1, 0xff0000),
      wall = plane(2, 0x0000ff, 0.1);
    world.add(roof, Cutaway3D, { mode: "clip", feather: 0 });
    const focus = (x: number) => ({
      at: { x, y: 0, z: 0 },
      groups: 1,
      radiusPixels: 38,
      fadeSeconds: 0,
    });
    spatial.setCutaway(left, focus(-0.5));
    spatial.setCutaway(right, focus(0.5));
    spatial.setCutaway(held, focus(-0.5));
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
      picks.join() === [ground, wall, roof, roof, wall, ground].join(),
      picks,
    );
    spatial.setCutaway(held, undefined);
    spatial.setCutaway(left, undefined);
    s.frame();
    const portrait = render.targetViews[0]?.view;
    if (portrait?.kind !== "3d") throw new Error("missing target");
    const frozen = await spatial.pick(portrait, 32, 64),
      live = await pick(s, 32, 64);
    check(
      "the portrait keeps its opening after the canvas clears",
      frozen.kind === "hit" &&
        frozen.entity === ground &&
        live.kind === "hit" &&
        live.entity === roof,
      { frozen: frozen.kind, live: live.kind },
    );
  } finally {
    s.dispose();
  }
}

export const SPATIAL_MODEL_PICK_SUITES = {
  "spatial-pick-cutaway": cutawayPicks,
  "spatial-pick-model-fox": fox,
  "spatial-pick-model-parts": modelParts,
  "spatial-pick-model-slots": highestSlots,
};
